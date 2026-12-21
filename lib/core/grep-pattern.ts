/**
 * grep patterns → one Postgres ARE (advanced regular expression) source.
 * Pure: no SQL.
 *
 * `grep()` matches lines in SQL with `~` / `~*`, and its trigram prefilter
 * runs the same expression over whole file contents, so the patterns grep
 * accepts (POSIX basic, POSIX extended, fixed strings) are rewritten into
 * the one dialect Postgres speaks. Where the dialects differ:
 *
 * - BRE operators are the escaped forms (`\(`, `\{`, `\|`, `\+`, `\?`);
 *   the bare characters are literals. ARE has the ERE meaning.
 * - A backslash inside a bracket expression is a literal in POSIX and an
 *   escape in ARE.
 * - GNU's `\<`, `\>`, `\b`, `\B` are ARE's `\m`, `\M`, `\y`, `\Y`
 *   (in ARE, `\b` is a backspace).
 * - A leading `*` (and in ERE a leading `+`, `?` or `{`) is a literal in
 *   GNU grep and an error in ARE. A `{` that does not open a valid bound is
 *   a literal too.
 * - In a BRE, `^` and `$` anchor only at the ends of the expression or of a
 *   group or alternative; elsewhere they are literals.
 *
 * Callers run the result in newline-sensitive mode (`(?n)` prefix, see
 * `GREP_ARE_PREFIX`), so `^`/`$` anchor at line boundaries and `.` and
 * negated brackets never cross a newline, whether the subject is a line or
 * a whole file.
 */

export type GrepSyntax = "fixed" | "basic" | "extended";

export interface GrepPatternOptions {
  syntax?: GrepSyntax;
  /** `-w`: the match must be bounded by non-word characters or line ends. */
  wordMatch?: boolean;
  /** `-x`: the match must be the whole line. */
  lineMatch?: boolean;
}

/**
 * What a pattern set compiles to. A `literal` (one fixed string, no `-w`,
 * no `-x`) can run as `LIKE` / `strpos`, which Postgres evaluates several
 * times faster than a regex; everything else runs as an ARE.
 *
 * `indexable`: every match contains a run of at least three letters or
 * digits, so a trigram index can narrow the candidates (pg_trgm builds
 * trigrams from alphanumeric words only). Without one the index would
 * return every blob, so grep scans the scope instead.
 */
export type CompiledGrepPattern =
  | { kind: "literal"; text: string; indexable: boolean }
  | { kind: "regex"; source: string; indexable: boolean };

const ALNUM = /[\p{L}\p{N}]/u;

/** Longest run of letters and digits in plain text. */
function longestAlnumRun(text: string): number {
  let best = 0;
  let run = 0;
  for (const c of text) {
    run = ALNUM.test(c) ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return best;
}

/**
 * Longest run of letters and digits every match of an ARE source (as
 * `convertPosix` writes it) must contain. Conservative: a group, bracket,
 * escape class or `.` ends a run; a quantified atom does not count
 * (`+` keeps one occurrence but ends the run); a top-level `|` makes the
 * result the weakest alternative's. Groups are searched on their own when
 * they are required (no quantifier after them, no `|` inside).
 */
function requiredAlnumRun(source: string): number {
  const alternatives: number[] = [];
  let best = 0;
  let run = 0;
  let i = 0;
  const endRun = () => {
    best = Math.max(best, run);
    run = 0;
  };
  const quantifierAt = (j: number) => {
    const q = source[j];
    if (q === "*" || q === "?" || q === "{") {
      return "optional";
    }
    return q === "+" ? "plus" : null;
  };
  while (i < source.length) {
    const c = source[i]!;
    if (c === "|") {
      endRun();
      alternatives.push(best);
      best = 0;
      i++;
      continue;
    }
    if (c === "(" || c === "[") {
      endRun();
      const close = matchingClose(source, i);
      const inner = source.slice(i + 1, close);
      i = close + 1;
      if (c === "(" && quantifierAt(i) !== "optional") {
        const body = inner.startsWith("?:") ? inner.slice(2) : inner;
        best = Math.max(best, requiredAlnumRun(body));
      }
      if (source[i] === "{") {
        i = source.indexOf("}", i) + 1;
      } else if (quantifierAt(i)) {
        i++;
      }
      continue;
    }
    let atomLiteral = false;
    let width = 1;
    if (c === "\\") {
      width = 2;
      // An escaped punctuation char is a literal, but not alphanumeric.
    } else if (ALNUM.test(c)) {
      atomLiteral = true;
    }
    const q = quantifierAt(i + width);
    if (atomLiteral && q !== "optional") {
      run++;
      if (q === "plus") {
        endRun();
      }
    } else {
      endRun();
    }
    i += width;
    if (q === "optional" && source[i] === "{") {
      i = source.indexOf("}", i) + 1;
    } else if (q) {
      i++;
    }
  }
  endRun();
  alternatives.push(best);
  return Math.min(...alternatives);
}

/** Index of the `)` or `]` closing the group or bracket at `open`. */
function matchingClose(source: string, open: number): number {
  if (source[open] === "[") {
    let i = open + 1;
    if (source[i] === "^") {
      i++;
    }
    if (source[i] === "\\") {
      i += 2;
    }
    while (i < source.length && source[i] !== "]") {
      if (source[i] === "\\") {
        i++;
      } else if (source[i] === "[" && /[:=.]/u.test(source[i + 1] ?? "")) {
        i = source.indexOf(`${source[i + 1]}]`, i + 2) + 1;
      }
      i++;
    }
    return i;
  }
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    if (c === "\\") {
      i++;
    } else if (c === "[") {
      i = matchingClose(source, i);
    } else if (c === "(") {
      depth++;
    } else if (c === ")" && --depth === 0) {
      return i;
    }
  }
  return source.length;
}

/** Embedded options for every compiled ARE: newline-sensitive matching. */
export const GREP_ARE_PREFIX = "(?n)";

export class GrepPatternError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GrepPatternError";
  }
}

/** ASCII punctuation: what a backslash makes literal in ARE. A backslash
 *  before a letter or digit is an escape in ARE, and before a non-ASCII
 *  letter an error, so only these get one. */
const ARE_PUNCT = /[!-/:-@[-`{-~]/u;

function literalChar(c: string): string {
  return ARE_PUNCT.test(c) ? `\\${c}` : c;
}

function escapeLiteral(text: string): string {
  let out = "";
  for (const c of text) {
    out += literalChar(c);
  }
  return out;
}

const WORD_ESCAPES: Record<string, string> = {
  "<": "\\m",
  ">": "\\M",
  b: "\\y",
  B: "\\Y",
  w: "\\w",
  // The patterns run newline-sensitive, where `.` and negated brackets
  // never match a newline but `\s`, `\W`, `\D` and brackets naming
  // [:space:] / [:cntrl:] still do. A whole-file test (-l, -L, the index
  // probe) would then match across lines: these forms keep to one line.
  W: "[^[:alnum:]_]",
  s: "(?:(?!\\n)\\s)",
  S: "\\S",
  d: "\\d",
  D: "[^[:digit:]]",
};

/** The classes `[:name:]` GNU knows. */
const POSIX_CLASSES = new Set([
  "alnum",
  "alpha",
  "blank",
  "cntrl",
  "digit",
  "graph",
  "lower",
  "print",
  "punct",
  "space",
  "upper",
  "xdigit",
]);

/**
 * Copy a bracket expression starting at `pattern[start] === "["`. Returns
 * the ARE text and the index after the closing `]`.
 */
function convertBracket(
  pattern: string,
  start: number
): { text: string; end: number } {
  let i = start + 1;
  let out = "[";
  if (pattern[i] === "^") {
    out += "^";
    i++;
  }
  // A `]` first in the list is a member, not the end.
  if (pattern[i] === "]") {
    out += "\\]";
    i++;
  }
  while (i < pattern.length) {
    const c = pattern[i]!;
    if (c === "]") {
      const text = `${out}]`;
      // A bracket that can match a newline (see WORD_ESCAPES): a
      // newline-excluding lookahead in front. Negated ones never do.
      const mayHoldNewline =
        !text.startsWith("[^") &&
        (/\[:(?:space|cntrl):\]/u.test(text) ||
          [...text].some((ch) => ch <= "\n"));
      return { text: mayHoldNewline ? `(?:(?!\\n)${text})` : text, end: i + 1 };
    }
    if (c === "[" && /[:=.]/u.test(pattern[i + 1] ?? "")) {
      const kind = pattern[i + 1]!;
      const close = pattern.indexOf(`${kind}]`, i + 2);
      if (close === -1) {
        throw new GrepPatternError("Unmatched [, [^, [:, [., or [=");
      }
      // ARE reads [[:<:]] / [[:>:]] as word boundaries; GNU knows the POSIX
      // classes only.
      if (kind === ":" && !POSIX_CLASSES.has(pattern.slice(i + 2, close))) {
        throw new GrepPatternError("Invalid character class name");
      }
      out += pattern.slice(i, close + 2);
      i = close + 2;
      continue;
    }
    out += c === "\\" ? "\\\\" : c;
    i++;
  }
  throw new GrepPatternError("Unmatched [, [^, [:, [., or [=");
}

/**
 * Rewrite one POSIX regex (basic or extended, GNU flavor) as an ARE.
 *
 * Tracks where the last atom starts in the output, so a quantifier that
 * ARE would refuse can be applied to a group instead: a quantifier after
 * another (GNU reads `a+?` as `(a+)?` and `a**` as `(a*)*`; in ARE `+?`
 * is a non-greedy `+`, and `**` an error) or after an anchor (`$*`).
 */
function convertPosix(pattern: string, extended: boolean): string {
  let out = "";
  const groups: number[] = [];
  // Output index of the last atom, or -1 when no atom can take a
  // quantifier (start of the expression, of a group, of an alternative).
  let atomStart = -1;
  // What the last atom was: a quantifier or anchor ends in a group wrap.
  let last: "atom" | "quantified" | "anchor" | "none" = "none";

  const atom = (text: string, kind: "atom" | "anchor" = "atom") => {
    atomStart = out.length;
    out += text;
    last = kind;
  };
  const boundary = () => {
    atomStart = -1;
    last = "none";
  };
  /** Apply a quantifier; false when there is nothing to apply it to. */
  const quantify = (q: string): boolean => {
    if (atomStart === -1) {
      return false;
    }
    if (last === "quantified" || last === "anchor") {
      out = `${out.slice(0, atomStart)}(?:${out.slice(atomStart)})`;
    }
    out += q;
    last = "quantified";
    return true;
  };
  /** A leading quantifier: GNU ERE ignores it; in a BRE it is a literal. */
  const leading = (c: string) => {
    if (!extended) {
      atom(literalChar(c));
    }
  };

  const atBreEnd = (i: number): boolean =>
    i === pattern.length ||
    (pattern[i] === "\\" && (pattern[i + 1] === ")" || pattern[i + 1] === "|"));

  /**
   * The interval whose `{` is at `open` (in a BRE, the `{` of `\{`).
   * `{n}`, `{n,}`, `{n,m}`, and GNU's `{,m}` and `{,}`. An ERE `{` that
   * opens no valid interval is a literal (null); in a BRE it is an error.
   */
  const readBound = (open: number): { text: string; end: number } | null => {
    const closeToken = extended ? "}" : "\\}";
    const close = pattern.indexOf(closeToken, open + 1);
    const body = close === -1 ? null : pattern.slice(open + 1, close);
    const m =
      body === null ? null : /^(?<min>\d*)(?<comma>,(?<max>\d*))?$/u.exec(body);
    if (body === "" || (m && m[1] === "" && m[2] === undefined)) {
      throw new GrepPatternError("Invalid content of \\{\\}");
    }
    if (!m) {
      if (extended) {
        return null;
      }
      throw new GrepPatternError(
        close === -1 ? "Unmatched \\{" : "Invalid content of \\{\\}"
      );
    }
    const min = m[1] === "" ? "0" : m[1]!;
    const max = m[3];
    if (max !== undefined && max !== "" && Number(max) < Number(min)) {
      throw new GrepPatternError("Invalid content of \\{\\}");
    }
    const text = m[2] === undefined ? `{${min}}` : `{${min},${max ?? ""}}`;
    return { text, end: close + closeToken.length };
  };

  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i]!;

    if (c === "[") {
      const b = convertBracket(pattern, i);
      atom(b.text);
      i = b.end;
      continue;
    }

    if (c === "\\") {
      const n = pattern[i + 1];
      if (n === undefined) {
        throw new GrepPatternError("Trailing backslash");
      }
      i += 2;
      if (!extended && n === "(") {
        groups.push(out.length);
        out += "(";
        boundary();
      } else if (!extended && n === ")") {
        const start = groups.pop();
        if (start === undefined) {
          throw new GrepPatternError("Unmatched ) or \\)");
        }
        out += ")";
        atomStart = start;
        last = "atom";
      } else if (!extended && n === "|") {
        out += "|";
        boundary();
      } else if (!extended && (n === "+" || n === "?")) {
        if (!quantify(n)) {
          leading(n);
        }
      } else if (!extended && n === "{") {
        if (atomStart === -1) {
          atom("\\{");
        } else {
          const bound = readBound(i - 1)!;
          quantify(bound.text);
          i = bound.end;
        }
      } else if (/[1-9]/u.test(n)) {
        atom(`\\${n}`);
      } else if (n === "`" || n === "'") {
        // GNU's buffer anchors; a grep subject is one line.
        atom(n === "`" ? "^" : "$", "anchor");
      } else if (n === "<" || n === ">" || n === "b" || n === "B") {
        atom(WORD_ESCAPES[n]!, "anchor");
      } else {
        atom(WORD_ESCAPES[n] ?? literalChar(n));
      }
      continue;
    }

    if (extended) {
      if (c === "(") {
        groups.push(out.length);
        out += "(";
        boundary();
        i++;
        continue;
      }
      if (c === ")") {
        // GNU reads an unmatched `)` in an ERE as a literal.
        const start = groups.pop();
        if (start === undefined) {
          atom("\\)");
        } else {
          out += ")";
          atomStart = start;
          last = "atom";
        }
        i++;
        continue;
      }
      if (c === "|") {
        out += "|";
        boundary();
        i++;
        continue;
      }
      if (c === "*" || c === "+" || c === "?") {
        quantify(c);
        i++;
        continue;
      }
      if (c === "{") {
        const bound = readBound(i);
        if (bound) {
          quantify(bound.text);
          i = bound.end;
        } else {
          atom("\\{");
          i++;
        }
        continue;
      }
      if (c === "^" || c === "$") {
        if (atomStart === -1 && c === "^") {
          // A leading `^` keeps the start: a quantifier after it is ignored.
          out += "^";
        } else {
          atom(c, "anchor");
        }
        i++;
        continue;
      }
    } else {
      if (c === "*") {
        if (!quantify("*")) {
          atom("\\*");
        }
        i++;
        continue;
      }
      if (c === "^") {
        // An anchor only first in the expression, a group or an alternative.
        if (atomStart === -1 && last === "none") {
          out += "^";
        } else {
          atom("\\^");
        }
        i++;
        continue;
      }
      if (c === "$") {
        if (atBreEnd(i + 1)) {
          atom("$", "anchor");
        } else {
          atom("\\$");
        }
        i++;
        continue;
      }
      // ( ) { } | + ? are literals in a BRE.
    }

    atom(c === "." ? "." : literalChar(c));
    i++;
  }

  if (groups.length > 0) {
    throw new GrepPatternError("Unmatched ( or \\(");
  }
  return out;
}

/** True when an ERE/BRE source has no operator at all: plain text. */
function isPlainText(pattern: string, extended: boolean): boolean {
  const special = extended ? /[\\[.*+?^${}()|]/u : /[\\[.*^$]/u;
  return !special.test(pattern);
}

/**
 * Compile grep patterns (any one matching selects a line, as with several
 * `-e`) into a literal or one ARE source (without `GREP_ARE_PREFIX`).
 * Throws `GrepPatternError` on a malformed pattern.
 */
export function compileGrepPattern(
  patterns: string | readonly string[],
  options: GrepPatternOptions = {}
): CompiledGrepPattern {
  const list = typeof patterns === "string" ? [patterns] : [...patterns];
  if (list.length === 0) {
    throw new GrepPatternError("no pattern given");
  }
  for (const p of list) {
    if (p.includes("\n")) {
      throw new GrepPatternError(
        "pattern contains a newline: pass each line as its own pattern"
      );
    }
  }
  const syntax = options.syntax ?? "basic";
  const extended = syntax === "extended";

  const literal =
    list.length === 1 &&
    !options.wordMatch &&
    !options.lineMatch &&
    (syntax === "fixed" || isPlainText(list[0]!, extended));
  if (literal) {
    const text = list[0]!;
    return { kind: "literal", text, indexable: longestAlnumRun(text) >= 3 };
  }

  const alternatives = list.map((p) =>
    syntax === "fixed" ? escapeLiteral(p) : convertPosix(p, extended)
  );
  // Judged before the -w / -x wrapper, which adds no required text.
  const indexable = list.every((p, k) =>
    syntax === "fixed"
      ? longestAlnumRun(p) >= 3
      : requiredAlnumRun(alternatives[k]!) >= 3
  );
  let source =
    alternatives.length === 1
      ? alternatives[0]!
      : alternatives.map((a) => `(?:${a})`).join("|");

  if (options.lineMatch) {
    source = `^(?:${source})$`;
  } else if (options.wordMatch) {
    // Lookarounds, so the match (-o) holds no boundary character.
    source = `(?<![[:alnum:]_])(?:${source})(?![[:alnum:]_])`;
  }
  return { kind: "regex", source, indexable };
}
