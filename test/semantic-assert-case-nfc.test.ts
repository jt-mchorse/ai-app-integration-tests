// The upper- and lower-case spellings of a word are one token (#287).
//
// tokenize normalized to NFC and then lower-cased. Some letters have a
// precomposed lower case and no precomposed upper case: the upper case of
// U+01F0 (j with caron) is J + U+030C, and the upper case of U+0390 (iota with
// dialytika and tonos) is U+0399 + U+0308 + U+0301. NFC cannot compose those,
// and lower-casing them left j + U+030C and U+03CA + U+0301, which are not NFC
// and are not the tokens the lower-case spellings give. Measured on `main`
// before the fix, upper-case inputs from String.prototype.toUpperCase():
//   tokenize(U+01F0 + "an")              -> [U+01F0 a n]
//   tokenize(upper case of the same)     -> [j U+030C a n]      similarity 0
//   expectSemanticallySimilar on the Greek word and its upper case threw at 0.000
//
// Which letters are affected depends on the Unicode version the runtime ships,
// so nothing here hard-codes a list or a count. The sweep walks every code
// point and takes the letters whose upper-case spelling lower-cases back to
// them. On Node 20.9 (Unicode 15.0), 22.19 (16.0) and 25.5 (17.0) the unfixed
// code got 23 of them wrong.
//
// Inputs are built from code points: the characters do not survive as literals.
import { describe, expect, it } from "vitest";

import { expectSemanticallySimilar, jaccardSimilarity, tokenize } from "../src/support/semantic-assert";

const ch = (...cps: number[]): string => String.fromCodePoint(...cps);
const hex = (s: string): string =>
  [...s].map((c) => "U+" + (c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")).join(" ");
const NO_STOPWORDS: ReadonlySet<string> = new Set<string>();
const nfc = (s: string): string => s.normalize("NFC");

const J_CARON = ch(0x1f0); // lower case; its upper case is J + U+030C
const IOTA_DIALYTIKA_TONOS = ch(0x390); // lower case; its upper case is three code points
const E_ACUTE = ch(0xe9);
const J_WORD = `${J_CARON}an`;
const GREEK_WORD = ch(0x3c4, 0x3b1, 0x390, 0x3b6, 0x3c9);

/** Every code point that is not a surrogate. */
function* codePoints(): Generator<number> {
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    yield cp;
  }
}

// The letters this file is about: `c` has an upper-case spelling other than
// itself, and that spelling lower-cases back to `c`. This leaves out lossy
// pairs such as U+00DF (its upper case "SS" lower-cases to "ss"), where the two
// spellings really are different text.
const CASE_PAIRS: ReadonlyArray<readonly [number, string, string]> = [...codePoints()]
  .map((cp) => {
    const c = ch(cp);
    return [cp, c, c.toUpperCase()] as const;
  })
  .filter(([, c, up]) => up !== c && nfc(up.toLowerCase()) === nfc(c));

// The pairs where NFC-then-lower-case, the order `main` used, does not give an
// NFC string. Computed from the runtime, with the old order written out here.
const HARD_PAIRS = CASE_PAIRS.filter(([, , up]) => {
  const old = nfc(up).toLowerCase();
  return old !== nfc(old);
});

describe("the sweep covers the letters #287 is about", () => {
  it("finds case pairs, including an ordinary one and the two named in the issue", () => {
    const swept = new Set(CASE_PAIRS.map(([cp]) => cp));
    expect(swept.has(0xe9)).toBe(true);
    expect(swept.has(0x1f0)).toBe(true);
    expect(swept.has(0x390)).toBe(true);
  });

  it("finds letters whose upper case does not lower-case to an NFC string", () => {
    const hard = new Set(HARD_PAIRS.map(([cp]) => cp));
    expect(hard.size).toBeGreaterThan(0);
    expect(hard.has(0x1f0)).toBe(true);
    expect(hard.has(0x390)).toBe(true);
    expect(hard.has(0xe9)).toBe(false);
  });

  it("leaves out a lossy pair", () => {
    expect(CASE_PAIRS.some(([cp]) => cp === 0xdf)).toBe(false);
  });
});

describe("tokenize: a letter and its upper-case spelling are one token (#287)", () => {
  it("for every case pair, alone", () => {
    const different = CASE_PAIRS.filter(
      ([, c, up]) => JSON.stringify(tokenize(c, NO_STOPWORDS)) !== JSON.stringify(tokenize(up, NO_STOPWORDS)),
    ).map(([, c]) => hex(c));
    expect(different).toEqual([]);
  });

  it("for every case pair, inside a word", () => {
    const different = CASE_PAIRS.filter(([, c]) => {
      const word = `a${c}b`;
      return (
        JSON.stringify(tokenize(word, NO_STOPWORDS)) !== JSON.stringify(tokenize(word.toUpperCase(), NO_STOPWORDS))
      );
    }).map(([, c]) => hex(c));
    expect(different).toEqual([]);
  });

  it("for every hard pair, the upper-case spelling gives the precomposed lower-case letter", () => {
    const wrong = HARD_PAIRS.filter(([, c, up]) => {
      const tokens = tokenize(up, NO_STOPWORDS);
      return tokens.length !== 1 || tokens[0] !== nfc(c);
    }).map(([, c]) => hex(c));
    expect(wrong).toEqual([]);
  });
});

describe("tokenize: every token is NFC and re-tokenizes to itself (#287)", () => {
  it("for every code point, and for its upper-case and lower-case spellings", () => {
    const notNfc: string[] = [];
    const notStable: string[] = [];
    for (const cp of codePoints()) {
      const c = ch(cp);
      const spellings = new Set([c, c.toUpperCase(), c.toLowerCase()]);
      for (const text of spellings) {
        for (const token of tokenize(text, NO_STOPWORDS)) {
          if (token !== nfc(token)) notNfc.push(hex(text));
          const again = tokenize(token, NO_STOPWORDS);
          if (again.length !== 1 || again[0] !== token) notStable.push(hex(text));
        }
      }
    }
    expect(notNfc).toEqual([]);
    expect(notStable).toEqual([]);
  });
});

describe("the two words from #287", () => {
  it.each([
    ["j with caron + an", J_WORD],
    ["the Greek word with iota, dialytika and tonos", GREEK_WORD],
  ])("%s: the upper-case spelling is the same single token", (_name, word) => {
    const upper = word.toUpperCase();
    expect(upper).not.toBe(word);
    expect(tokenize(word, NO_STOPWORDS)).toEqual([word]);
    expect(tokenize(upper, NO_STOPWORDS)).toEqual([word]);
    expect(jaccardSimilarity(tokenize(upper, NO_STOPWORDS), tokenize(word, NO_STOPWORDS))).toBe(1);
  });

  it.each([
    ["j with caron + an", J_WORD],
    ["the Greek word with iota, dialytika and tonos", GREEK_WORD],
  ])("%s: expectSemanticallySimilar passes at threshold 1 in both directions", (_name, word) => {
    const upper = word.toUpperCase();
    expect(expectSemanticallySimilar(upper, word, { threshold: 1 })).toBe(1);
    expect(expectSemanticallySimilar(word, upper, { threshold: 1 })).toBe(1);
  });

  it("the upper case written as separate code points, not through toUpperCase, is the same token", () => {
    expect(tokenize(`J${ch(0x30c)}AN`, NO_STOPWORDS)).toEqual([J_WORD]);
    expect(tokenize(ch(0x399, 0x308, 0x301), NO_STOPWORDS)).toEqual([IOTA_DIALYTIKA_TONOS]);
  });

  it("a caller stopword in either case drops the word in either case", () => {
    const upper = J_WORD.toUpperCase();
    expect(tokenize(`${J_WORD} refund`, new Set([upper]))).toEqual(["refund"]);
    expect(tokenize(`${upper} refund`, new Set([J_WORD]))).toEqual(["refund"]);
    expect(tokenize(`${upper} refund`, new Set([upper]))).toEqual(["refund"]);
  });
});

describe("unchanged by #287", () => {
  it("an ordinary accented word and its upper case are one token", () => {
    const word = `caf${E_ACUTE}`;
    expect(tokenize(word.toUpperCase(), NO_STOPWORDS)).toEqual([word]);
  });

  it("the NFD spelling of a word is the NFC token (#165)", () => {
    expect(tokenize(`cafe${ch(0x301)}`, NO_STOPWORDS)).toEqual([`caf${E_ACUTE}`]);
  });

  it("a keycap stays one token distinct from its digit (#281)", () => {
    const keycap = ch(0x31, 0xfe0f, 0x20e3);
    expect(tokenize(keycap, NO_STOPWORDS)).toEqual([keycap]);
  });

  it("a mark that cannot compose with its letter stays on it", () => {
    const word = `x${ch(0x30c)}y`;
    expect(tokenize(word.toUpperCase(), NO_STOPWORDS)).toEqual([word]);
  });

  it("words that differ only in a combining vowel sign stay different (#165)", () => {
    const book = ch(0x915, 0x93f, 0x924, 0x93e, 0x92c);
    const scribe = ch(0x915, 0x93e, 0x924, 0x93f, 0x92c);
    expect(jaccardSimilarity(tokenize(book, NO_STOPWORDS), tokenize(scribe, NO_STOPWORDS))).toBe(0);
  });
});
