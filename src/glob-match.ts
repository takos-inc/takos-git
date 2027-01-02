/**
 * The one glob matcher of this service: branch-protection rules, CODEOWNERS
 * patterns and workflow filters all use it.
 *
 * SECURITY: users write both the patterns and the names. A backtracking RegExp
 * needs exponential time for a pattern such as `a*a*a*a*b` and stalls every
 * other request of the process meanwhile. This matcher fills a table, so its
 * time is at most pattern length × name length.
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

/** A token is the code point it stands for, or one of these operators. */
const ANY_ONE = -1;
const STAR = -2;
const GLOBSTAR = -3;
const DIRECTORIES = -4;

const SLASH = 0x2f;
const ASTERISK = 0x2a;
const QUESTION_MARK = 0x3f;

function codePoints(text: string): number[] {
  return Array.from(text, (char) => char.codePointAt(0)!);
}

function tokenize(glob: string, optionalDirectories: boolean): number[] {
  const chars = codePoints(glob);
  const tokens: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === QUESTION_MARK) {
      tokens.push(ANY_ONE);
    } else if (chars[i] !== ASTERISK) {
      tokens.push(chars[i]);
    } else if (chars[i + 1] !== ASTERISK) {
      tokens.push(STAR);
    } else if (optionalDirectories && chars[i + 2] === SLASH) {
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
  const tokens = tokenize(glob, options.optionalDirectories === true);
  const chars = codePoints(value);
  const end = chars.length;
  // rest[j] is 1 when the tokens after the current one match chars[j..].
  let rest = new Uint8Array(end + 1);
  rest[end] = 1;
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i];
    const current = new Uint8Array(end + 1);
    let any = 0;
    // For DIRECTORIES: a `/` at or after j is followed by a match of the rest.
    let afterDirectory = 0;
    for (let j = end; j >= 0; j--) {
      const inside = j < end;
      let matched: number;
      if (token === STAR) {
        matched = rest[j] | (inside && chars[j] !== SLASH ? current[j + 1] : 0);
      } else if (token === GLOBSTAR) {
        matched = rest[j] | (inside ? current[j + 1] : 0);
      } else if (token === DIRECTORIES) {
        if (inside && chars[j] === SLASH) afterDirectory |= rest[j + 1];
        matched = rest[j] | afterDirectory;
      } else if (token === ANY_ONE) {
        matched = inside && chars[j] !== SLASH ? rest[j + 1] : 0;
      } else {
        matched = inside && chars[j] === token ? rest[j + 1] : 0;
      }
      current[j] = matched;
      any |= matched;
    }
    // No position matches the tail of the pattern: nothing before it can help.
    if (any === 0) return false;
    rest = current;
  }
  return rest[0] === 1;
}
