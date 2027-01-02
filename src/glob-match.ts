/**
 * The one glob matcher of this service: branch-protection rules, CODEOWNERS
 * patterns and workflow filters all use it.
 *
 * SECURITY: users write both the patterns and the names. A backtracking RegExp
 * needs exponential time for a pattern such as `a*a*a*a*b` and stalls every
 * other request of the process meanwhile. This matcher fills a table, so its
 * time is at most pattern length × name length. A caller that compares many
 * patterns with many names also counts the steps (`GlobWork`).
 *
 * - `*`  any run of characters without `/`, also an empty one
 * - `**` any run of characters, `/` and line breaks included
 * - `?`  one character other than `/`
 * - everything else stands for itself
 *
 * A character is a Unicode code point: `?` takes a whole emoji. No pattern is
 * invalid, so a stored rule can never be skipped as unreadable.
 */
export interface GlobOptions {
  /** `**` and the `/` after it stand for zero or more directories (CODEOWNERS). */
  readonly optionalDirectories?: boolean;
}

/** A pattern that was read once, to be compared with many names. */
export type Glob = readonly number[];

/** Steps that a caller still allows, for all comparisons together. */
export interface GlobWork {
  left: number;
}

/** The allowed steps are used up; it is unknown whether the name matches. */
export class GlobWorkError extends Error {}

/**
 * A token is the code point it stands for, or one of these operators. Those
 * below ANY_ONE take a run of characters, all others exactly one.
 */
const ANY_ONE = -1;
const STAR = -2;
const GLOBSTAR = -3;
const DIRECTORIES = -4;

const SLASH = 0x2f;
const ASTERISK = 0x2a;
const QUESTION_MARK = 0x3f;

/** What a comparison costs in steps of its own, and a table in addition. */
const STEPS_PER_COMPARISON = 8;
const STEPS_PER_TABLE = 24;

export function codePoints(text: string): number[] {
  const points: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const point = text.codePointAt(i)!;
    if (point > 0xffff) i++;
    points.push(point);
  }
  return points;
}

export function compileGlob(glob: string, options: GlobOptions = {}): Glob {
  const chars = codePoints(glob);
  const tokens: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === QUESTION_MARK) {
      tokens.push(ANY_ONE);
    } else if (chars[i] !== ASTERISK) {
      tokens.push(chars[i]);
    } else if (chars[i + 1] !== ASTERISK) {
      tokens.push(STAR);
    } else if (options.optionalDirectories && chars[i + 2] === SLASH) {
      tokens.push(DIRECTORIES);
      i += 2;
    } else {
      tokens.push(GLOBSTAR);
      i += 1;
    }
  }
  return tokens;
}

export function globMatch(
  glob: string,
  value: string,
  options: GlobOptions = {},
): boolean {
  return matchesGlob(compileGlob(glob, options), codePoints(value));
}

/** `name` is the name's `codePoints`. Throws GlobWorkError when `work` runs out. */
export function matchesGlob(
  glob: Glob,
  name: readonly number[],
  work?: GlobWork,
): boolean {
  const size = glob.length;
  const length = name.length;
  // Before the first run and after the last one, every character has its place.
  let head = 0;
  while (
    head < size && head < length && glob[head] >= ANY_ONE &&
    takes(glob[head], name[head])
  ) head++;
  if (head === size || glob[head] >= ANY_ONE) {
    spend(work, STEPS_PER_COMPARISON + head);
    return head === size && head === length;
  }
  let tail = 0;
  while (
    head + tail < length && glob[size - 1 - tail] >= ANY_ONE &&
    takes(glob[size - 1 - tail], name[length - 1 - tail])
  ) tail++;
  spend(work, STEPS_PER_COMPARISON + head + tail);
  if (glob[size - 1 - tail] >= ANY_ONE) return false;

  // Between them: rest[j] is 1 when the tokens after the current one match
  // everything from character j on. Only `low` to `high` can be 1.
  spend(work, STEPS_PER_TABLE);
  const width = length - tail - head;
  let rest = new Uint8Array(width + 1);
  let current = new Uint8Array(width + 1);
  let low = width;
  let high = width;
  rest[width] = 1;
  for (let i = size - 1 - tail; i >= head; i--) {
    const token = glob[i];
    let lowest = -1;
    let highest = -1;
    let j = high;
    if (token >= ANY_ONE) {
      for (j--; j >= 0 && j + 1 >= low; j--) {
        const char = name[head + j];
        const hit = token === ANY_ONE ? char !== SLASH : char === token;
        current[j] = hit ? rest[j + 1] : 0;
        if (current[j] === 1) {
          lowest = j;
          if (highest < 0) highest = j;
        }
      }
    } else {
      // A run may be empty: every position that matched before still does.
      highest = high;
      if (token === STAR) {
        let run = 0;
        for (; j >= 0; j--) {
          if (j < high && name[head + j] === SLASH) run = 0;
          if (j >= low) run |= rest[j];
          else if (run === 0) break;
          current[j] = run;
          if (run === 1) lowest = j;
        }
      } else if (token === GLOBSTAR) {
        current.fill(1, 0, high + 1);
        lowest = 0;
        j = -1;
      } else {
        // Whole directories: some later `/` is followed by a match of the rest.
        let behind = 0;
        for (; j >= 0; j--) {
          if (behind === 0 && j + 1 < low) break;
          if (j < high && name[head + j] === SLASH && j + 1 >= low) behind |= rest[j + 1];
          current[j] = j >= low ? rest[j] | behind : behind;
          if (current[j] === 1) lowest = j;
        }
      }
    }
    spend(work, high - j + 1);
    if (lowest < 0) return false;
    low = lowest;
    high = highest;
    [rest, current] = [current, rest];
  }
  return low === 0;
}

/** Whether a token for exactly one character takes this one. */
function takes(token: number, char: number): boolean {
  return token === ANY_ONE ? char !== SLASH : char === token;
}

function spend(work: GlobWork | undefined, steps: number): void {
  if (work && (work.left -= steps) < 0) throw new GlobWorkError("glob work limit");
}
