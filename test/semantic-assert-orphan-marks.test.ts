// A combining mark with no letter or digit before it is not a word (#281).
//
// tokenize keeps \p{M} as word characters (#165), and an emoji's variation
// selector U+FE0F is a mark. The emoji itself is punctuation and becomes a
// space, so the selector was left standing as a token of its own. Measured on
// `main` before the fix:
//   tokenize("<heart><FE0F>")                          -> [U+FE0F]
//   expected "<heart><FE0F>" vs actual "<warning><FE0F>" -> 1.0, passes at 0.6
//   "<warning><FE0F> Refund approved" vs "Refund approved" -> 0.667
//   tokenize("ok.<U+0301> fine")                        -> [ok, U+0301, fine]
// Inputs are built from code points: the characters do not survive as literals.
import { describe, expect, it } from "vitest";

import { expectSemanticallySimilar, tokenize } from "../src/support/semantic-assert";

const ch = (...cps: number[]): string => String.fromCodePoint(...cps);
const VS16 = ch(0xfe0f);
const ACUTE = ch(0x301);
const HEART = ch(0x2764) + VS16;
const WARNING = ch(0x26a0) + VS16;
const CHECK = ch(0x2714) + VS16;
const WHITE_CHECK = ch(0x2705); // carries no variation selector
const PARTY = ch(0x1f389);
const KEYCAP_1 = ch(0x31, 0xfe0f, 0x20e3);

describe("tokenize and marks with no base (#281)", () => {
  it.each([
    ["a variation-selector emoji", HEART],
    ["two of them", `${CHECK} ${CHECK}`],
    ["a lone variation selector", VS16],
    ["a lone combining accent", ACUTE],
    ["an enclosing keycap mark alone", ch(0x20e3)],
  ])("%s has no tokens", (_name, text) => {
    expect(tokenize(text)).toEqual([]);
  });

  it("a leading emoji adds no token to a sentence", () => {
    expect(tokenize(`${WARNING} Refund window is 30 days`)).toEqual([
      "refund",
      "window",
      "30",
      "days",
    ]);
  });

  it("a mark after punctuation is dropped and the words around it stay", () => {
    expect(tokenize(`ok.${ACUTE} fine`)).toEqual(["ok", "fine"]);
  });

  it("an emoji glued to the next word strips only the selector, not the word", () => {
    expect(tokenize(`${WARNING}approved`)).toEqual(["approved"]);
    expect(tokenize(`refund${WARNING}approved`)).toEqual(["refund", "approved"]);
  });

  it("several leading marks are all stripped", () => {
    expect(tokenize(`${VS16}${ACUTE}refund`)).toEqual(["refund"]);
  });
});

describe("expectSemanticallySimilar and marks with no base (#281)", () => {
  it("an emoji-only expected is refused like any other text with no words", () => {
    expect(() => expectSemanticallySimilar(WARNING, HEART)).toThrow(RangeError);
    expect(() => expectSemanticallySimilar(WARNING, HEART)).toThrow(/no informative tokens/);
  });

  it("two emoji in expected do not match an error message at 0.5", () => {
    expect(() =>
      expectSemanticallySimilar(`ERROR ${WARNING}`, `${CHECK} ${CHECK}`, { threshold: 0.5 }),
    ).toThrow(/no informative tokens/);
  });

  it("a leading variation-selector emoji does not lower a match", () => {
    expect(
      expectSemanticallySimilar(`${WARNING} Refund approved`, "Refund approved", { threshold: 1 }),
    ).toBe(1);
  });

  it("a caller stopword that is only an emoji adds nothing and drops nothing", () => {
    const stopwords = new Set([HEART]);
    expect(tokenize(`${WARNING} refund approved`, stopwords)).toEqual(["refund", "approved"]);
  });
});

describe("controls: what the rule must leave alone (#281)", () => {
  it("an emoji with no variation selector already had no tokens", () => {
    expect(tokenize(`${PARTY}${PARTY}${PARTY}`)).toEqual([]);
    expect(
      expectSemanticallySimilar(`Refund approved ${WHITE_CHECK}`, "Refund approved", {
        threshold: 1,
      }),
    ).toBe(1);
  });

  it("a keycap stays one token, distinct from its digit", () => {
    expect(tokenize(KEYCAP_1)).toEqual([KEYCAP_1]);
    expect(tokenize(KEYCAP_1)).not.toEqual(tokenize("1"));
  });

  it("Devanagari vowel signs still distinguish two words (#165)", () => {
    expect(tokenize("किताब")).toEqual(["किताब"]);
    expect(tokenize("किताब")).not.toEqual(tokenize("कातिब"));
  });

  it("NFC and NFD spellings are still one token (#165)", () => {
    expect(tokenize(`cafe${ACUTE}`)).toEqual(tokenize(ch(0x63, 0x61, 0x66, 0xe9)));
  });

  it("a mark with no precomposed form stays on its letter", () => {
    const xAcute = `x${ACUTE}`;
    expect(tokenize(`${xAcute} axis`)).toEqual([xAcute, "axis"]);
  });

  it("a mark after a digit stays on the digit", () => {
    expect(tokenize(`3${ACUTE}`)).toEqual([`3${ACUTE}`]);
  });
});
