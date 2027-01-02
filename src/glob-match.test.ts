import { describe, expect, test } from "bun:test";

import { codePoints, compileGlob, globMatch, GlobWorkError, matchesGlob } from "./glob-match.ts";

/**
 * The expressions that branch rules and CODEOWNERS used before they shared this
 * matcher, kept only to prove that existing rules keep their meaning.
 */
function formerExpression(pattern: string, optionalDirectories: boolean): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*" && pattern[index + 1] === "*") {
      if (optionalDirectories && pattern[index + 2] === "/") {
        source += "(?:.*/)?";
        index += 2;
      } else {
        source += ".*";
        index += 1;
      }
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  }
  return new RegExp(`^${source}$`, "u");
}

function words(alphabet: readonly string[], length: number): string[] {
  const all = [""];
  for (let from = 0, n = 0; n < length; n += 1) {
    const to = all.length;
    for (let i = from; i < to; i += 1) for (const char of alphabet) all.push(all[i] + char);
    from = to;
  }
  return all;
}

const LINE_BREAK = /[\n\r\u2028\u2029]/u;

/** Differences to the former expressions, except `**` over a line break. */
function differences(
  patterns: readonly string[],
  names: readonly string[],
  optionalDirectories: boolean,
): { compared: number; changed: string[]; lost: string[]; gained: number } {
  const changed: string[] = [];
  const lost: string[] = [];
  let compared = 0, gained = 0;
  for (const pattern of patterns) {
    const former = formerExpression(pattern, optionalDirectories);
    for (const name of names) {
      compared += 1;
      const before = former.test(name);
      const now = globMatch(pattern, name, { optionalDirectories });
      if (before === now) continue;
      const pair = JSON.stringify([pattern, name]);
      if (before) lost.push(pair);
      else if (pattern.includes("**") && LINE_BREAK.test(name)) gained += 1;
      else changed.push(pair);
    }
  }
  return { compared, changed, lost, gained };
}

describe("globMatch", () => {
  test("keeps the meaning of every small pattern and never stops matching a name", () => {
    // The two halves of a surrogate pair, whole and apart, a line break, and
    // characters that are operators in an expression.
    const patterns = words(["a", "/", "*", "?", ".", "\u{1F680}", "\ud83d", "\u2028"], 4);
    const names = words(["a", "/", ".", "\u{1F680}", "\ud83d", "\ude80", "\u2028"], 3);
    for (const optionalDirectories of [false, true]) {
      const result = differences(patterns, names, optionalDirectories);
      expect(result.compared).toBe(4681 * 400);
      expect(result.lost).toEqual([]);
      expect(result.changed).toEqual([]);
      // Only a name with a line break under `**` is matched in addition.
      expect(result.gained).toBeGreaterThan(0);
    }
  }, 180_000);

  test("keeps the meaning of longer patterns with several operators", () => {
    let seed = 20270102;
    const next = (bound: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor(seed / 2 ** 32 * bound);
    };
    const word = (alphabet: readonly string[], length: number) =>
      Array.from({ length }, () => alphabet[next(alphabet.length)]).join("");
    for (const optionalDirectories of [false, true]) {
      const patterns = Array.from({ length: 1_500 }, () => word(["a", "b", "/", "*", "**", "**/", "?", "+", "$"], 2 + next(8)));
      const names = Array.from({ length: 150 }, () => word(["a", "a", "b", "b", "/", "+", "$"], next(12)));
      const result = differences(patterns, names, optionalDirectories);
      expect([result.lost, result.changed, result.gained]).toEqual([[], [], 0]);
    }
  }, 180_000);

  test("a character is a code point, and `**` takes everything", () => {
    expect(globMatch("?", "\u{1F680}")).toBe(true);
    expect(globMatch("??", "\u{1F680}")).toBe(false);
    expect(globMatch("?", "/")).toBe(false);
    expect(globMatch("*", "a/b")).toBe(false);
    expect(globMatch("release/**", "release/a\nb/\u2028")).toBe(true);
    expect(globMatch("**/a", "a")).toBe(false);
    expect(globMatch("**/a", "a", { optionalDirectories: true })).toBe(true);
    expect(globMatch("", "")).toBe(true);
    expect(globMatch("", "a")).toBe(false);
  });

  test("counts its steps, and throws instead of guessing when they run out", () => {
    for (const [pattern, name, matches] of [
      ["docs/index.md", "docs/index.md", true],
      ["docs/index.md", "src/index.ts", false],
      ["docs/**", "docs/a/b.md", true],
      ["**/b/*.ts", "a/b/c/d.ts", false],
      [`*b${"*a".repeat(40)}*`, "a".repeat(100), false],
    ] as const) {
      const glob = compileGlob(pattern, { optionalDirectories: true });
      const points = codePoints(name);
      const counted = { left: 1_000_000 };
      expect(matchesGlob(glob, points, counted)).toBe(matches);
      const steps = 1_000_000 - counted.left;
      expect(steps).toBeGreaterThan(0);

      const exact = { left: steps };
      expect(matchesGlob(glob, points, exact)).toBe(matches);
      expect(exact.left).toBe(0);
      expect(() => matchesGlob(glob, points, { left: steps - 1 })).toThrow(GlobWorkError);
    }
  });

  test("takes time in proportion to the lengths for hostile patterns", () => {
    const started = performance.now();
    // The longest rule (255) and the longest branch name (1013) that are accepted.
    for (const unit of ["a*", "*a", "**a", "?*", "a**/"]) {
      const pattern = unit.repeat(Math.floor(254 / unit.length));
      for (const optionalDirectories of [false, true]) {
        expect(globMatch(`${pattern}b`, `${"a".repeat(1012)}c`, { optionalDirectories })).toBe(false);
        expect(globMatch(`x${pattern}`, "a".repeat(1013), { optionalDirectories })).toBe(false);
      }
    }
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});
