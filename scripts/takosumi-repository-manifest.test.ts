import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const text = await readFile(new URL(".well-known/takosumi.json", root), "utf8");
const manifest = JSON.parse(text) as RepositoryManifest;
const options = JSON.parse(
  await readFile(new URL("install-options.json", root), "utf8"),
) as { options: Array<{ source: { path: string } }> };
const moduleSources: Record<string, string> = {
  "deploy/takoform-v1": await readFile(
    new URL("deploy/takoform-v1/main.tf", root),
    "utf8",
  ),
  "deploy/takoform-edge-v2": await readFile(
    new URL("deploy/takoform-edge-v2/variables.tf", root),
    "utf8",
  ),
  ".": await readFile(new URL("main.tf", root), "utf8"),
  "deploy/takoform": await readFile(
    new URL("deploy/takoform/main.tf", root),
    "utf8",
  ),
};
const edgeOutputsSource = await readFile(
  new URL("deploy/takoform-edge-v2/outputs.tf", root),
  "utf8",
);
const edgeWorkerManifestBytes = await readFile(
  new URL("deploy/takoform-edge-v2/artifacts/worker-manifest.json", root),
);
const edgeWorkerBytes = await readFile(
  new URL("deploy/takoform-edge-v2/artifacts/worker.js", root),
);
const tcs = JSON.parse(
  await readFile(new URL(".well-known/tcs.json", root), "utf8"),
) as {
  schemaVersion: string;
  id: string;
  modulePath: string;
  kind: string;
  surface: string;
  provider: string;
  iconUrl: string;
};

function readPinnedRawBlob(url: string): Buffer {
  const parsed = new URL(url);
  const [, owner, repo, commit, ...path] = parsed.pathname.split("/");
  expect(parsed.origin).toBe("https://raw.githubusercontent.com");
  expect(owner).toBe("takos-inc");
  expect(repo).toBe("takos-git");
  expect(commit).toMatch(/^[0-9a-f]{40}$/u);
  return execFileSync("git", ["show", `${commit}:${path.join("/")}`], {
    cwd: fileURLToPath(root),
    maxBuffer: 64 * 1024 * 1024,
  });
}

test("Takos Git publishes a closed Repository manifest", () => {
  expect(Object.keys(manifest).sort()).toEqual([
    "apiVersion",
    "install",
    "kind",
  ]);
  expect(manifest.apiVersion).toBe("takosumi.com/v2.6");
  expect(manifest.kind).toBe("Repository");
  expect(Object.keys(manifest.install)).toEqual(["modules"]);
  expect(manifest.install.defaultModule).toBeUndefined();
  expect(options.options.some((option) => option.source.path === ".")).toBe(
    true,
  );
  expect(Object.keys(manifest.install.modules)).toEqual([
    ".",
    "deploy/takoform",
    "deploy/takoform-v1",
    "deploy/takoform-edge-v2",
  ]);
  for (const option of options.options) {
    expect(manifest.install.modules[option.source.path]).toBeDefined();
  }
});

test("both module paths declare noneditable current app context data", () => {
  for (const path of [".", "deploy/takoform"]) {
    const module = manifest.install.modules[path]!;
    const contextInputs = module.inputs.filter(
      (input) =>
        input.source.kind === "workspace_id" ||
        input.source.kind === "capsule_id",
    );
    expect(
      contextInputs.map((input) => [input.name, input.source.kind, input.type]),
    ).toEqual([
      ["app_workspace_id", "workspace_id", "string"],
      ["app_capsule_id", "capsule_id", "string"],
    ]);
    for (const input of contextInputs) {
      expect(Object.keys(input).sort()).toEqual([
        "label",
        "name",
        "source",
        "type",
      ]);
      expect(Object.keys(input.source)).toEqual(["kind"]);
      expect(variableBlock(moduleSources[path]!, input.name)).toMatch(
        /\n\s+type\s+=\s+string\b/,
      );
      expect(
        module.inputs
          .filter((entry) => entry.source.kind === "user")
          .map((entry) => entry.name),
      ).not.toContain(input.name);
    }
  }
});

test("portable install declares Git and agent MCP Interfaces", () => {
  const interfaces =
    manifest.install.modules["deploy/takoform"]?.interfaces ?? [];
  expect(interfaces.map((entry) => entry.spec.type)).toEqual([
    "source.git.smart_http",
    "mcp.server",
  ]);
  const mcp = interfaces.find((entry) => entry.spec.type === "mcp.server");
  expect(mcp?.spec.version).toBe("2025-11-25");
  expect(mcp?.spec.inputs.endpoint?.outputName).toBe("mcp_url");
  expect(mcp?.bindingRequests).toEqual([
    {
      key: "installer",
      subject: { source: "installing_principal" },
      permissions: ["mcp.invoke"],
      delivery: { type: "oauth2" },
    },
  ]);
});

test("advertised direct module delivers the complete public OIDC grant", () => {
  const module = manifest.install.modules["."]!;
  const oidc = module.requires?.find((entry) => entry.kind === "identity.oidc");
  expect(oidc?.deliver.variables).toEqual({
    accountsUrl: "takosumi_accounts_url",
    issuerUrl: "takosumi_accounts_issuer_url",
    clientId: "takosumi_accounts_client_id",
    redirectUri: "takosumi_accounts_redirect_uri",
  });
  expect(oidc?.callbackPath).toBe("/api/auth/callback");
  expect(new Set(Object.values(oidc?.deliver.variables ?? {})).size).toBe(4);
  const endpoint = module.requires?.find(
    (entry) => entry.kind === "http.endpoint",
  );
  expect(endpoint?.deliver.variables?.url).toBe("public_url");
});

test("direct Cloudflare deployment exposes its existing opt-ins without enabling them by default", () => {
  const module = manifest.install.modules["."]!;
  for (const name of [
    "enable_cloudflare_resources",
    "enable_cloudflare_worker_script",
    "manage_browser_session",
    "enable_metadata",
  ]) {
    const input = module.inputs.find((entry) => entry.name === name);
    expect(input?.source.kind).toBe("user");
    expect(input?.type).toBe("boolean");
    expect(input?.advanced).toBe(true);
    expect(input?.required).toBe(false);
    expect(variableBlock(moduleSources["."]!, name)).toMatch(
      /\n\s+type\s+=\s+bool(?:\s|$)/,
    );
    expect(variableBlock(moduleSources["."]!, name)).toMatch(
      /\n\s+default\s+=\s+false(?:\s|$)/,
    );
    expect(
      manifest.install.modules["deploy/takoform"]!.inputs.some(
        (entry) => entry.name === name,
      ),
    ).toBe(false);
  }
});

test("declared modules reference real variables and no secret or host authority", () => {
  for (const [path, module] of Object.entries(manifest.install.modules)) {
    const source = moduleSources[path];
    expect(source).toBeDefined();
    const variables = new Set(
      Array.from(
        source.matchAll(/variable\s+"([^"]+)"\s*\{/g),
        (match) => match[1],
      ),
    );
    for (const name of referencedVariables(module)) {
      expect(variables.has(name)).toBe(true);
    }
    for (const input of module.inputs) {
      expect(input.secret).toBeUndefined();
      if (input.source.kind === "module_default") {
        expect(variableBlock(source, input.name)).toMatch(/\n\s+default\s+=/);
      }
    }
  }
  for (const forbidden of [
    "cloudflare_account_id",
    "app_session_secret",
    "webhook_secret_key",
    "published_mcp_auth_token",
    "actions_runner_secret",
    "actions_secrets_key",
    '"env"',
    "credential",
  ]) {
    expect(text).not.toContain(forbidden);
  }
});

function variableBlock(source: string, name: string): string {
  const start = source.indexOf(`variable "${name}" {`);
  const next = source.indexOf("\nvariable ", start + 1);
  return source.slice(start, next < 0 ? undefined : next);
}

function referencedVariables(module: RepositoryModule): Set<string> {
  const names = new Set(module.inputs.map((input) => input.name));
  for (const requirement of module.requires ?? []) {
    for (const name of Object.values(requirement.deliver.variables ?? {})) {
      names.add(name);
    }
  }
  for (const projection of module.installExperience?.projections ?? []) {
    if (projection.variable) names.add(projection.variable);
    for (const value of Object.values(projection.variables ?? {})) {
      names.add(value);
    }
  }
  return names;
}

interface RepositoryManifest {
  apiVersion: string;
  kind: string;
  install: {
    defaultModule?: string;
    modules: Record<string, RepositoryModule>;
  };
}

interface RepositoryModule {
  requires?: Array<{
    kind: string;
    callbackPath?: string;
    originOutput?: string;
    deliver: {
      variables?: Record<string, string>;
      bindings?: Record<string, string>;
    };
  }>;
  inputs: Array<{
    name: string;
    source: { kind: string };
    type?: string;
    secret?: boolean;
    advanced?: boolean;
    required?: boolean;
  }>;
  installExperience?: {
    projections: Array<{
      variable?: string;
      variables?: Record<string, string>;
    }>;
  };
  interfaces?: Array<{
    spec: {
      type: string;
      version: string;
      inputs: Record<string, { outputName?: string }>;
    };
    bindingRequests?: Array<Record<string, unknown>>;
  }>;
}

test("current Host module requests private registration and a source-built Suite launcher", () => {
  const module = manifest.install.modules["deploy/takoform-v1"]!;
  expect(
    options.options.some(
      (option) => option.source.path === "deploy/takoform-v1",
    ),
  ).toBe(true);
  expect(
    module.requires?.find((entry) => entry.kind === "identity.oidc")?.deliver
      .bindings,
  ).toEqual({
    issuerUrl: "OIDC_ISSUER_URL",
    clientId: "OIDC_CLIENT_ID",
    ownerSubject: "OIDC_OWNER_SUB",
    redirectUri: "OIDC_REDIRECT_URI",
  });
  expect(module.interfaces?.map((entry) => entry.spec.type)).toEqual([
    "interface.ui.surface",
    "source.git.smart_http",
    "mcp.server",
  ]);
});

test("Pure-Edge module declares v2.6 OIDC, ordinary outputs, pinned manifest SHA-256, and TCS catalog metadata", async () => {
  const { createHash } = await import("node:crypto");
  const module = manifest.install.modules["deploy/takoform-edge-v2"]!;
  expect(
    options.options.some(
      (option) => option.source.path === "deploy/takoform-edge-v2",
    ),
  ).toBe(true);
  const oidc = module.requires?.find((entry) => entry.kind === "identity.oidc");
  expect(oidc?.callbackPath).toBe("/api/auth/callback");
  expect(oidc?.originOutput).toBe("launch_url");
  expect(oidc?.deliver.variables).toEqual({
    issuerUrl: "takosumi_accounts_issuer_url",
    clientId: "takosumi_accounts_client_id",
    ownerSubject: "takosumi_accounts_owner_sub",
  });
  expect(module.interfaces?.map((entry) => entry.spec.type)).toEqual([
    "interface.ui.surface",
    "source.git.smart_http",
    "mcp.server",
  ]);
  const outputs = new Set(
    Array.from(
      edgeOutputsSource.matchAll(/output\s+"([^"]+)"\s*\{/g),
      (match) => match[1],
    ),
  );
  expect(outputs.has("launch_url")).toBe(true);
  for (const entry of module.interfaces ?? []) {
    for (const input of Object.values(entry.spec.inputs)) {
      expect(input.outputName).toBeDefined();
      expect(outputs.has(input.outputName!)).toBe(true);
    }
  }
  const manifestBytes = await readFile(
    new URL("deploy/takoform-edge-v2/artifacts/worker-manifest.json", root),
  );
  const manifestSha256 = createHash("sha256")
    .update(manifestBytes)
    .digest("hex");
  const workerManifest = JSON.parse(
    edgeWorkerManifestBytes.toString("utf8"),
  ) as {
    files: Array<{
      path: string;
      url: string;
      sha256: string;
      moduleType: string;
    }>;
  };
  expect(workerManifest.files).toEqual([
    expect.objectContaining({
      path: "worker.js",
      sha256: createHash("sha256").update(edgeWorkerBytes).digest("hex"),
      moduleType: "esm",
      url: expect.stringMatching(
        /^https:\/\/raw\.githubusercontent\.com\/takos-inc\/takos-git\/[0-9a-f]{40}\/deploy\/takoform-edge-v2\/artifacts\/worker\.js$/u,
      ),
    }),
  ]);
  expect(
    createHash("sha256")
      .update(readPinnedRawBlob(workerManifest.files[0]!.url))
      .digest("hex"),
  ).toBe(workerManifest.files[0]!.sha256);
  expect(moduleSources["deploy/takoform-edge-v2"]).toContain(
    `default     = "${manifestSha256}"`,
  );
  expect(moduleSources["deploy/takoform-edge-v2"]).toMatch(
    /default\s+=\s+"https:\/\/raw\.githubusercontent\.com\/takos-inc\/takos-git\/[0-9a-f]{40}\/deploy\/takoform-edge-v2\/artifacts\/worker-manifest\.json"/u,
  );
  const workerManifestUrl = moduleSources["deploy/takoform-edge-v2"].match(
    /variable "worker_manifest_url" \{[\s\S]*?default\s+=\s+"([^"]+)"/u,
  )?.[1];
  expect(workerManifestUrl).toBeDefined();
  expect(
    createHash("sha256")
      .update(readPinnedRawBlob(workerManifestUrl!))
      .digest("hex"),
  ).toBe(manifestSha256);
  expect(tcs.schemaVersion).toBe("tcs.repo/v1");
  expect(tcs.id).toBe("takos-git");
  expect(tcs.kind).toBe("worker");
  expect(tcs.modulePath).toBe("deploy/takoform-edge-v2");
  expect(tcs.provider).toBe("edge");
  expect(await Bun.file(new URL(tcs.iconUrl, root)).exists()).toBe(true);
});
