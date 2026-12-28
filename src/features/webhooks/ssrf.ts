/**
 * SSRF destination validation for outbound webhook URLs and resolved IPs.
 *
 * Pure and runtime-free (no Node built-ins), so the same validation runs inside
 * Cloudflare Workers AND self-hosted Bun/Docker runtimes. Blocks loopback,
 * RFC 1918 private networks, CGNAT, link-local / cloud metadata endpoints,
 * IPv6 ULA / link-local / IPv4-mapped literals, embedded credentials,
 * localhost, internal suffixes, and single-label internal hostnames.
 */

const MAX_WEBHOOK_URL_LENGTH = 2048;

const BLOCKED_HOST_EXACT = new Set([
  "localhost",
  "metadata.goog",
  "metadata.google.internal",
  "instance-data",
]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".lan",
  ".home.arpa",
  ".intranet",
  ".corp",
  ".private",
] as const;

/** Sentinel error thrown when a webhook target is blocked by SSRF policy. */
export class WebhookTargetBlockedError extends Error {
  constructor(message = "destination is not allowed") {
    super(message);
    this.name = "WebhookTargetBlockedError";
  }
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/u.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isDisallowedIpv4Octets([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (6to4 relay)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6Groups(raw: string): Uint16Array | null {
  const host = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (!host.includes(":") || host.includes("%")) return null;

  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (side === "") return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        // Embedded IPv4 tail is only legal as the final token.
        if (i !== tokens.length - 1) return null;
        const ipv4 = parseIpv4Octets(token);
        if (!ipv4) return null;
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/u.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0]!);
    if (!groups || groups.length !== 8) return null;
    return Uint16Array.from(groups);
  }

  const left = parseSide(doubleColonParts[0]!);
  const right = parseSide(doubleColonParts[1]!);
  if (!left || !right) return null;
  const fill = 8 - (left.length + right.length);
  if (fill < 1) return null;
  const result = new Uint16Array(8);
  for (let i = 0; i < left.length; i += 1) result[i] = left[i]!;
  for (let i = 0; i < right.length; i += 1) result[left.length + fill + i] = right[i]!;
  return result;
}

function isDisallowedIpv6Groups(groups: Uint16Array): boolean {
  const first = groups[0]!;
  const second = groups[1]!;
  const third = groups[2]!;
  // Only permit global unicast 2000::/3. This automatically rejects ::/128,
  // ::1/128, ::ffff:0:0/96 (IPv4-mapped), 64:ff9b::/96 (NAT64), 100::/64,
  // fc00::/7 (ULA), fe80::/10 (link-local), fec0::/10, and ff00::/8 (multicast).
  if ((first & 0xe000) !== 0x2000) return true;
  // Special-purpose allocations within 2000::/3.
  if (first === 0x2001 && second === 0x0000) return true; // Teredo 2001::/32
  if (first === 0x2001 && second === 0x0002 && third === 0x0000) return true; // Benchmarking 2001:2::/48
  if (first === 0x2001 && (second & 0xfff0) === 0x0010) return true; // ORCHID 2001:10::/28
  if (first === 0x2001 && (second & 0xfff0) === 0x0020) return true; // ORCHIDv2 2001:20::/28
  if (first === 0x2001 && second === 0x0db8) return true; // Documentation 2001:db8::/32
  if (first === 0x2002) return true; // 6to4 2002::/16
  return false;
}

/** True when `raw` parses as an IPv4 or IPv6 literal (with or without brackets). */
export function isIpLiteral(raw: string): boolean {
  const unwrapped = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  return parseIpv4Octets(unwrapped) !== null || parseIpv6Groups(unwrapped) !== null;
}

/**
 * True ONLY when `raw` is a syntactically valid public unicast IPv4 or IPv6
 * address. Rejects private, loopback, link-local, metadata, CGNAT, ULA,
 * multicast, IPv4-mapped IPv6, zone-scoped, and unparseable values.
 */
export function isPublicIpLiteral(raw: string): boolean {
  const unwrapped = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (unwrapped.includes("%")) return false;
  const ipv4 = parseIpv4Octets(unwrapped);
  if (ipv4) return !isDisallowedIpv4Octets(ipv4);
  const ipv6 = parseIpv6Groups(unwrapped);
  if (ipv6) return !isDisallowedIpv6Groups(ipv6);
  return false;
}

export type WebhookUrlValidation =
  | { readonly ok: true; readonly url: URL }
  | { readonly ok: false; readonly reason: string };

/**
 * Validate a webhook target URL for registration and immediately before
 * outbound delivery.
 */
export function validateWebhookUrl(value: unknown): WebhookUrlValidation {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_WEBHOOK_URL_LENGTH ||
    /[\x00-\x1f\x7f]/u.test(value)
  ) {
    return { ok: false, reason: "invalid_url" };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "unsupported_protocol" };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, reason: "credentials_not_allowed" };
  }

  const rawHost = url.hostname.toLowerCase();
  if (rawHost === "") return { ok: false, reason: "empty_host" };

  // Bracketed IPv6 literal or dotted-quad IPv4 literal.
  const unwrapped =
    rawHost.startsWith("[") && rawHost.endsWith("]")
      ? rawHost.slice(1, -1)
      : rawHost;
  const hostNoDot = unwrapped.replace(/\.+$/u, "");
  if (hostNoDot === "") return { ok: false, reason: "empty_host" };

  if (rawHost.startsWith("[") || unwrapped.includes(":") || isIpLiteral(hostNoDot)) {
    if (!isPublicIpLiteral(hostNoDot)) {
      return { ok: false, reason: "disallowed_ip" };
    }
    return { ok: true, url };
  }

  // Reject single-label hostnames (e.g. `localhost`, `actions-runner`, `redis`)
  // and reserved internal DNS suffixes.
  if (!hostNoDot.includes(".")) {
    return { ok: false, reason: "internal_hostname" };
  }
  if (BLOCKED_HOST_EXACT.has(hostNoDot)) {
    return { ok: false, reason: "internal_hostname" };
  }
  for (const suffix of BLOCKED_HOST_SUFFIXES) {
    if (hostNoDot.endsWith(suffix)) {
      return { ok: false, reason: "internal_hostname" };
    }
  }
  const labels = hostNoDot.split(".");
  if (labels.some((label) => label.length === 0)) {
    return { ok: false, reason: "invalid_hostname" };
  }

  return { ok: true, url };
}
