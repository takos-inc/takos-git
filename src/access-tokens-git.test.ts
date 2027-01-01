// takos-secret-scan: synthetic — disposable issuer, sessions and bearers.
/**
 * Personal access tokens with the real Git client, as a person uses them: the
 * clone address from the app, the login as user name, the token as password.
 */

import { afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TestSite } from "./access-tokens-testkit.ts";
import { TEST_APP_URL } from "./features/repos/testkit.ts";

const NULL_FILE = process.platform === "win32" ? "NUL" : "/dev/null";
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

beforeAll(() => {
  expect(Bun.spawnSync(["git", "--version"]).exitCode).toBe(0);
});

interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** A person's computer: its own folder, its own credentials, no global config. */
class Computer {
  readonly root = mkdtempSync(join(tmpdir(), "takos-git-token-"));
  token = "";

  constructor(readonly address: string) {
    cleanups.push(() => rmSync(this.root, { recursive: true, force: true }));
  }

  async try(cwd: string, ...args: string[]): Promise<GitResult> {
    const environment: Record<string, string> = {
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: NULL_FILE, GIT_CONFIG_GLOBAL: NULL_FILE,
      GIT_TERMINAL_PROMPT: "0", LANG: "C", LC_ALL: "C", TEST_GIT_PASSWORD: this.token,
    };
    for (const key of ["PATH", "PATHEXT", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "TMPDIR", "TMP", "TEMP"]) {
      if (process.env[key] !== undefined) environment[key] = process.env[key]!;
    }
    const child = Bun.spawn([
      "git", "-c", "http.proxy=", "-c", `core.hooksPath=${NULL_FILE}`,
      "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false",
      "-c", "user.name=Person", "-c", "user.email=person@example.test",
      // What a person types when Git asks.
      "-c", "credential.helper=!f() { test \"$1\" = get && echo username=alice && echo \"password=$TEST_GIT_PASSWORD\"; }; f",
      ...args,
    ], { cwd: join(this.root, cwd), env: environment, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { code, stdout: stdout.trim(), stderr };
  }

  async git(cwd: string, ...args: string[]): Promise<string> {
    const result = await this.try(cwd, ...args);
    expect(result.code, `git ${args[0]}: ${result.stderr}`).toBe(0);
    return result.stdout;
  }

  async commit(cwd: string, file: string, content: string): Promise<string> {
    writeFileSync(join(this.root, cwd, file), content);
    await this.git(cwd, "add", file);
    await this.git(cwd, "commit", "-q", "-m", `write ${file}`);
    return this.git(cwd, "rev-parse", "HEAD");
  }

  read(path: string): string {
    return readFileSync(join(this.root, path), "utf8");
  }
}

async function siteWithRepository() {
  const site = new TestSite();
  const alice = await site.signUp("alice");
  await site.createRepository(alice, "alice/secret");
  const { repository } = (await (await alice.api("GET", "/api/v1/repos/alice/secret")).json()) as {
    repository: { cloneUrl: string };
  };
  expect(repository.cloneUrl).toBe(`${TEST_APP_URL}/git/alice/secret.git`);
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, maxRequestBodySize: 64 * 1024 * 1024,
    // Git speaks plain HTTP to the loopback; the Worker sees the public address.
    fetch(request) {
      const url = new URL(request.url);
      return site.fetch(new Request(`${TEST_APP_URL}${url.pathname}${url.search}`, request));
    },
  });
  cleanups.push(() => server.stop(true));
  return {
    site, alice,
    address: repository.cloneUrl.replace(TEST_APP_URL, `http://127.0.0.1:${server.port}`),
  };
}

test("a person clones, pushes, pulls and fetches a private repository", async () => {
  const { alice, address } = await siteWithRepository();
  const laptop = new Computer(address);
  const anonymous = await laptop.try(".", "clone", "-q", address, "denied");
  expect(anonymous.code).not.toBe(0);

  laptop.token = (await alice.createToken("write")).value;
  await laptop.git(".", "clone", "-q", address, "work");
  await laptop.git("work", "symbolic-ref", "HEAD", "refs/heads/main");
  const first = await laptop.commit("work", "README.md", "first\n");
  for (let index = 0; index < 20; index += 1) {
    await laptop.git("work", "commit", "-q", "--allow-empty", "-m", `step ${index}`);
  }
  await laptop.git("work", "push", "-q", "-u", "origin", "main");

  const desktop = new Computer(address);
  desktop.token = (await alice.createToken("read")).value;
  await desktop.git(".", "clone", "-q", address, "copy");
  expect(desktop.read("copy/README.md")).toBe("first\n");

  // Larger than Git's 1 MiB buffer, so this push is sent in chunks.
  const big = Buffer.alloc(3 * 1024 * 1024);
  for (let offset = 0; offset < big.length; offset += 65_536) {
    crypto.getRandomValues(big.subarray(offset, offset + 65_536));
  }
  writeFileSync(join(laptop.root, "work", "big.bin"), big);
  await laptop.git("work", "add", "big.bin");
  const second = await laptop.commit("work", "README.md", "second\n");
  await laptop.git("work", "tag", "-a", "v1", "-m", "release");
  await laptop.git("work", "push", "-q", "origin", "main", "v1");

  await desktop.git("copy", "pull", "-q", "--ff-only");
  expect(desktop.read("copy/README.md")).toBe("second\n");
  expect(readFileSync(join(desktop.root, "copy", "big.bin")).equals(big)).toBe(true);
  await desktop.git("copy", "fetch", "-q", "--tags");
  expect(await desktop.git("copy", "rev-parse", "v1^{}")).toBe(second);
  expect(await desktop.git("copy", "merge-base", "HEAD", first)).toBe(first);

  // The app shows the push, as that person sees it.
  const branches = await (await alice.api("GET", "/api/v1/repos/alice/secret/branches")).text();
  expect(branches).toContain(second);
}, 180_000);

test("Git tells the person why it stopped", async () => {
  const { site, alice, address } = await siteWithRepository();
  const laptop = new Computer(address);
  const read = await alice.createToken("read");
  laptop.token = (await alice.createToken("write")).value;
  await laptop.git(".", "clone", "-q", address, "work");
  await laptop.git("work", "symbolic-ref", "HEAD", "refs/heads/main");
  const first = await laptop.commit("work", "README.md", "first\n");
  await laptop.git("work", "push", "-q", "origin", "main");
  await laptop.commit("work", "README.md", "second\n");

  laptop.token = read.value;
  const readOnly = await laptop.try("work", "push", "origin", "main");
  expect(readOnly.code).not.toBe(0);
  expect(readOnly.stderr).toContain("remote: This access token can only read.");
  expect(await laptop.git("work", "ls-remote", "origin", "refs/heads/main")).toContain(first);

  await alice.api("DELETE", `/api/v1/access-tokens/${read.id}`);
  const revoked = await laptop.try("work", "fetch", "origin");
  expect(revoked.code).not.toBe(0);
  expect(revoked.stderr).toContain("remote: This access token does not work.");
  expect(revoked.stderr).toContain(`${TEST_APP_URL}/access-tokens`);
  expect(revoked.stderr).toContain("Authentication failed");
  expect(revoked.stderr).not.toContain(read.value.slice(4));

  const bob = await site.signUp("bob");
  laptop.token = (await bob.createToken("write")).value;
  const stranger = await laptop.try("work", "fetch", "origin");
  expect(stranger.code).not.toBe(0);
  expect(stranger.stderr).toContain("remote: This repository does not exist, or you do not have access to it.");
}, 180_000);

test("a role removed between two pushes stops the second", async () => {
  const { site, alice, address } = await siteWithRepository();
  const bob = await site.signUp("bob");
  const role = (name: string) =>
    alice.api("PUT", "/api/v1/repos/alice/secret/collaborators/bob", { role: name });
  expect((await role("writer")).status).toBe(200);
  const laptop = new Computer(address);
  laptop.token = (await bob.createToken("write")).value;
  await laptop.git(".", "clone", "-q", address, "work");
  await laptop.git("work", "symbolic-ref", "HEAD", "refs/heads/main");
  const first = await laptop.commit("work", "README.md", "first\n");
  await laptop.git("work", "push", "-q", "origin", "main");

  expect((await alice.api("DELETE", "/api/v1/repos/alice/secret/collaborators/bob")).status).toBe(200);
  await laptop.commit("work", "README.md", "second\n");
  expect((await laptop.try("work", "push", "origin", "main")).code).not.toBe(0);
  const branches = async () =>
    (await alice.api("GET", "/api/v1/repos/alice/secret/branches")).text();
  expect(await branches()).toContain(first);

  expect((await role("reader")).status).toBe(200);
  await laptop.git("work", "fetch", "-q", "origin");
  expect((await laptop.try("work", "push", "origin", "main")).code).not.toBe(0);
  expect(await branches()).toContain(first);
}, 180_000);

test("branch protection holds for a token as for the person", async () => {
  const { site, alice, address } = await siteWithRepository();
  const bob = await site.signUp("bob");
  await alice.api("PUT", "/api/v1/repos/alice/secret/collaborators/bob", { role: "writer" });
  const laptop = new Computer(address);
  laptop.token = (await bob.createToken("write")).value;
  await laptop.git(".", "clone", "-q", address, "work");
  await laptop.git("work", "symbolic-ref", "HEAD", "refs/heads/main");
  const first = await laptop.commit("work", "README.md", "first\n");
  await laptop.git("work", "push", "-q", "origin", "main");
  const protect = (rule: Record<string, unknown>) =>
    alice.api("PUT", "/api/v1/repos/alice/secret/branch-protection/main", rule);

  await laptop.commit("work", "README.md", "second\n");
  for (const rule of [
    { restrictPush: true, pushAllowlist: [] },
    { requiredReviews: 1 },
    { requireCodeOwner: true },
  ]) {
    const saved = await protect(rule);
    expect(saved.status, await saved.text()).toBeLessThan(300);
    const refused = await laptop.try("work", "push", "origin", "main");
    expect(refused.code, JSON.stringify(rule)).not.toBe(0);
    expect(refused.stderr).toContain("protected ref");
    expect(await laptop.git("work", "ls-remote", "origin", "refs/heads/main")).toContain(first);
  }
  // Other branches stay open, and the owner passes unless the rule includes them.
  await laptop.git("work", "push", "-q", "origin", "main:topic");
  laptop.token = (await alice.createToken("write")).value;
  const enforced = await protect({ requiredReviews: 1, enforceAdmins: true });
  expect(enforced.status).toBeLessThan(300);
  expect((await laptop.try("work", "push", "origin", "main")).code).not.toBe(0);
  expect((await protect({ requiredReviews: 1, enforceAdmins: false })).status).toBeLessThan(300);
  await laptop.git("work", "push", "-q", "origin", "main");
  // Even for the owner, history is never rewritten without the rule that allows it.
  await laptop.git("work", "reset", "-q", "--hard", first);
  expect((await laptop.try("work", "push", "--force", "origin", "main")).code).not.toBe(0);
}, 180_000);
