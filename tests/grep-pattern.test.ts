import { describe, it, expect } from "bun:test";

import {
  compileGrepPattern,
  GrepPatternError,
} from "../lib/core/grep-pattern.js";
import type { GrepPatternOptions } from "../lib/core/grep-pattern.js";

function source(
  pattern: string | string[],
  options: GrepPatternOptions = {}
): string {
  const c = compileGrepPattern(pattern, options);
  if (c.kind !== "regex") {
    throw new Error(`expected a regex, got literal ${c.text}`);
  }
  return c.source;
}

const bre = (p: string) => source(p, { syntax: "basic" });
const ere = (p: string) => source(p, { syntax: "extended" });

describe("compileGrepPattern", () => {
  it("keeps plain text as a literal, in every syntax", () => {
    expect(compileGrepPattern("getUser(id)", { syntax: "basic" })).toEqual({
      kind: "literal",
      text: "getUser(id)",
      indexable: true,
    });
    expect(compileGrepPattern("a.b", { syntax: "fixed" })).toMatchObject({
      kind: "literal",
      text: "a.b",
    });
    expect(compileGrepPattern("hello world", { syntax: "extended" }).kind).toBe(
      "literal"
    );
    expect(compileGrepPattern("a+b", { syntax: "extended" }).kind).toBe(
      "regex"
    );
  });

  it("reads BRE operators as the escaped forms and the bare ones as literals", () => {
    expect(bre("\\(a\\|b\\)\\+")).toBe("(a|b)+");
    expect(bre("x\\{2,3\\}")).toBe("x{2,3}");
    expect(bre("a|b(c).")).toBe("a\\|b\\(c\\).");
    expect(bre("a+?.")).toBe("a\\+\\?.");
    expect(bre("a*")).toBe("a*");
  });

  it("anchors ^ and $ in a BRE only at the ends", () => {
    expect(bre("^a^b$c$")).toBe("^a\\^b\\$c$");
    expect(bre("\\(^a\\)")).toBe("(^a)");
    expect(bre("a$\\|b")).toBe("a$|b");
  });

  it("reads ERE operators as ARE does", () => {
    expect(ere("(a|b)+c?d{2}")).toBe("(a|b)+c?d{2}");
    expect(ere("\\(a\\)")).toBe("\\(a\\)");
    expect(ere("^a$")).toBe("^a$");
  });

  it("reads a leading repetition operator as GNU does", () => {
    // A literal in a BRE (POSIX); ignored in an ERE (GNU grep 3.12).
    expect(bre("*a")).toBe("\\*a");
    expect(bre("\\(*a\\)")).toBe("(\\*a)");
    expect(bre("^*a")).toBe("^\\*a");
    expect(ere("*a")).toBe("a");
    expect(ere("+a")).toBe("a");
    expect(ere("a|*b")).toBe("a|b");
    expect(ere("(*a)")).toBe("(a)");
    expect(ere("^*a")).toBe("^a");
    expect(ere("{1}a")).toBe("a");
  });

  it("applies a stacked quantifier to the quantified atom, as GNU does", () => {
    // ARE would read +? as a non-greedy + (one a at least) and refuse **.
    expect(ere("a+?")).toBe("(?:a+)?");
    expect(ere("a**")).toBe("(?:a*)*");
    expect(ere("a{1}{2}")).toBe("(?:a{1}){2}");
    expect(ere("(ab)*+")).toBe("(?:(ab)*)+");
    expect(bre("a*\\{2\\}")).toBe("(?:a*){2}");
  });

  it("lets an anchor take a quantifier through a group", () => {
    expect(ere("$*")).toBe("(?:$)*");
    expect(ere("a\\<*b")).toBe("a(?:\\m)*b");
  });

  it("reads intervals as GNU does", () => {
    // ERE: a brace that opens no valid interval is a literal.
    expect(ere("a{")).toBe("a\\{");
    expect(ere("a{x}")).toBe("a\\{x\\}");
    expect(ere("a{1,x}")).toBe("a\\{1\\,x\\}");
    // GNU's empty minimum.
    expect(ere("a{,2}")).toBe("a{0,2}");
    expect(ere("a{,}")).toBe("a{0,}");
    expect(bre("a\\{,2\\}")).toBe("a{0,2}");
    for (const p of ["a{}", "a{3,1}"]) {
      expect(() => ere(p)).toThrow(GrepPatternError);
    }
    // BRE: an interval that is not valid is an error.
    for (const p of ["a\\{1", "a\\{1a\\}", "a\\{\\}", "a\\{1,x\\}"]) {
      expect(() => bre(p)).toThrow(GrepPatternError);
    }
  });

  it("maps GNU's word escapes onto ARE's", () => {
    expect(ere("\\<foo\\>")).toBe("\\mfoo\\M");
    expect(ere("\\bfoo\\B")).toBe("\\yfoo\\Y");
    // \s, \W, \D and newline-holding brackets kept to one line: under (?n)
    // ARE lets them match a newline.
    expect(ere("\\w+\\s\\d")).toBe("\\w+(?:(?!\\n)\\s)\\d");
    expect(ere("\\W\\D")).toBe("[^[:alnum:]_][^[:digit:]]");
    expect(ere("[[:space:]x][^[:space:]][a-z]")).toBe(
      "(?:(?!\\n)[[:space:]x])[^[:space:]][a-z]"
    );
  });

  it("keeps backslashes literal inside brackets", () => {
    expect(ere("[\\n]")).toBe("[\\\\n]");
    expect(ere("[]a]")).toBe("[\\]a]");
    expect(ere("[^]a]")).toBe("[^\\]a]");
    expect(ere("[[:digit:]x]+")).toBe("[[:digit:]x]+");
  });

  it("escapes every punctuation char of a fixed string, and no letter", () => {
    expect(source(["a.b", "c*d"], { syntax: "fixed" })).toBe(
      "(?:a\\.b)|(?:c\\*d)"
    );
    expect(source("é.x", { syntax: "fixed", wordMatch: true })).toContain(
      "é\\.x"
    );
  });

  it("wraps for -x and -w", () => {
    expect(source("ab", { lineMatch: true })).toBe("^(?:ab)$");
    expect(source("ab", { wordMatch: true })).toBe(
      "(?<![[:alnum:]_])(?:ab)(?![[:alnum:]_])"
    );
  });

  it("rejects malformed patterns", () => {
    for (const p of ["a[b", "[[:alpha:", "a\\"]) {
      expect(() => ere(p)).toThrow(GrepPatternError);
    }
    expect(() => ere("(a")).toThrow(GrepPatternError);
    // GNU: an unmatched ) is a literal in an ERE
    expect(ere("a)")).toBe("a\\)");
    expect(() => bre("a\\)")).toThrow(GrepPatternError);
    expect(() => bre("\\(a")).toThrow(GrepPatternError);
    expect(() => compileGrepPattern([])).toThrow(GrepPatternError);
    expect(() => compileGrepPattern("a\nb")).toThrow(GrepPatternError);
  });

  describe("indexable: every match holds three letters or digits in a row", () => {
    const indexable = (
      p: string | string[],
      o: GrepPatternOptions = { syntax: "extended" }
    ) => compileGrepPattern(p, o).indexable;

    it("judges literals by their longest alphanumeric run", () => {
      expect(indexable("abc")).toBe(true);
      expect(indexable("ab")).toBe(false);
      expect(indexable("a.b.c", { syntax: "fixed" })).toBe(false);
      expect(indexable("$5 (a.k.a.", { syntax: "fixed" })).toBe(false);
      expect(indexable("x_total", { syntax: "fixed" })).toBe(true);
    });

    it("counts only the text every match must contain", () => {
      expect(indexable("foo.*bar")).toBe(true);
      expect(indexable("fo.o")).toBe(false);
      expect(indexable("abc?")).toBe(false);
      expect(indexable("abcd?")).toBe(true);
      expect(indexable("ab+c")).toBe(false);
      expect(indexable("abc+")).toBe(true);
      expect(indexable("x(abc)y")).toBe(true);
      expect(indexable("x(abc)?y")).toBe(false);
      expect(indexable("[abc]def")).toBe(true);
      expect(indexable("\\w+abc")).toBe(true);
      expect(indexable("^ka")).toBe(false);
    });

    it("needs every alternative to qualify", () => {
      expect(indexable("foo|bar")).toBe(true);
      expect(indexable("foo|b")).toBe(false);
      expect(indexable(["foo", "bar"])).toBe(true);
      expect(indexable(["foo", "ba"])).toBe(false);
      expect(indexable("x(foo|bar)")).toBe(true);
      expect(indexable("x(foo|ba)")).toBe(false);
    });

    it("ignores the -w and -x wrappers", () => {
      expect(indexable("foo", { syntax: "extended", wordMatch: true })).toBe(
        true
      );
      expect(indexable("fo", { syntax: "extended", lineMatch: true })).toBe(
        false
      );
    });
  });
});
