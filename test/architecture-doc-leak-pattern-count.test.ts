// The "Body scan" paragraph of docs/architecture.md states how many regexes
// `assertNoLeakedSecrets` runs. This file compares that number with the list
// the scanner iterates (#288).
//
// The paragraph said "three regexes" when the scanner ran six (#66). That was
// fixed by editing the word, with nothing watching it, and by #288 it said
// "six" against ten: the `key=`-family rule (#113), its camelCase join (#251)
// and the two form-surface rules (#256) had each been added without it. A
// reader deciding whether a value would be caught was told that a prefix-less
// credential is not looked for.
//
// Two locks:
//
//   1. The three numbers in the paragraph (total, the rules that read every
//      text, the rules that read only form surfaces) equal the lengths taken
//      from `LEAK_SCAN_CHECKS`, the one list the scanner loops over. A count
//      spelled as a word ("six") is not read as a number, and that is a
//      failure rather than a skip.
//   2. Each rule is named in the paragraph. `FAMILIES` holds one row per rule,
//      in the scanner's order: a phrase the paragraph must contain and a
//      sample that rule must match. A rule added to the scanner makes the
//      table one row short, so the count cannot be bumped without also
//      describing the new rule.
//
// The samples are built at run time so that no credential-shaped literal is
// committed in this file.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { LEAK_SCAN_CHECKS } from "../src/cassette.js";

const ARCH_PATH = resolve(__dirname, "..", "docs/architecture.md");

/** The "Body scan" list item, from its marker to the next blank line, with
 *  line wrapping collapsed to single spaces. Null when the item is gone. */
function bodyScanParagraph(md: string): string | null {
  const start = md.indexOf("**Body scan.**");
  if (start === -1) return null;
  const rest = md.slice(start);
  const end = rest.search(/\r?\n[ \t]*\r?\n/);
  return (end === -1 ? rest : rest.slice(0, end)).replace(/\s+/g, " ");
}

interface DocCounts {
  readonly total: number;
  readonly all: number;
  readonly form: number;
}

/** The three counts the paragraph states, or null when it does not state all
 *  three as numerals in the expected sentences. */
function docCounts(paragraph: string): DocCounts | null {
  const total = /rejects on (\d+) regexes\b/.exec(paragraph);
  const all = /\b(\d+) read every text\b/.exec(paragraph);
  const form = /\b(\d+) read only the form surfaces\b/.exec(paragraph);
  if (!total || !all || !form) return null;
  return { total: Number(total[1]), all: Number(all[1]), form: Number(form[1]) };
}

function scannerCounts(): DocCounts {
  return {
    total: LEAK_SCAN_CHECKS.length,
    all: LEAK_SCAN_CHECKS.filter(([, surface]) => surface === "all").length,
    form: LEAK_SCAN_CHECKS.filter(([, surface]) => surface === "form").length,
  };
}

const FILL = "a";
const value = (n: number): string => FILL.repeat(n);

// One row per scanner rule, in the scanner's order:
// [phrase the paragraph must contain, the surface the rule reads, a sample it matches].
const FAMILIES: ReadonlyArray<readonly [string, "all" | "form", string]> = [
  ["`sk-...`", "all", "sk-" + value(32)],
  ["`sk-ant-...`", "all", "sk-" + "ant-" + value(32)],
  ["`Bearer <token>`", "all", "Bearer " + value(20)],
  ["`AIza...`", "all", "AI" + "za" + value(35)],
  ["`Basic ...`", "all", "Basic " + value(16)],
  ["`//user:pass@`", "all", "redis://user:" + value(4) + "@host"],
  ["`key=`-family name", "all", "api-key=" + value(24)],
  ["joined in camelCase to a longer one (#251)", "all", "openai" + "ApiKey=" + value(24)],
  ["a bare `token` or `assertion`", "form", "token=" + value(24)],
  ["camelCase join of `assertion`", "form", "last" + "Assertion=" + value(24)],
];

// The paragraph as it stood on main before #288, for the arm that shows a
// count spelled as a word is not accepted.
const PARAGRAPH_BEFORE_288 =
  "**Body scan.** `assertNoLeakedSecrets()` serializes the entire cassette and rejects on six regexes: " +
  "`sk-...`, `sk-ant-...`, `Bearer <token>`, Google `AIza...` keys (#22), HTTP `Basic ...` credentials (#54) " +
  "-- both auth schemes in any case (#201) -- and URL userinfo `//user:pass@` (#64).";

describe("docs/architecture.md states the leak scanner's rule count as the scanner has it (#288)", () => {
  const md = readFileSync(ARCH_PATH, "utf8");
  const paragraph = bodyScanParagraph(md);

  it("the Body scan paragraph is present", () => {
    expect(paragraph).not.toBeNull();
    expect(paragraph).toContain("assertNoLeakedSecrets()");
  });

  it("the scanner's list is not empty and holds both kinds of rule", () => {
    const counts = scannerCounts();
    expect(counts.all).toBeGreaterThan(0);
    expect(counts.form).toBeGreaterThan(0);
    expect(counts.all + counts.form).toBe(counts.total);
  });

  it("the paragraph states the three counts as numerals", () => {
    expect(docCounts(paragraph ?? "")).not.toBeNull();
  });

  it("the stated counts equal the lengths of the list the scanner iterates", () => {
    expect(docCounts(paragraph ?? "")).toEqual(scannerCounts());
  });

  it("the stated total is the sum of the two stated parts", () => {
    const counts = docCounts(paragraph ?? "");
    expect(counts).not.toBeNull();
    expect((counts?.all ?? 0) + (counts?.form ?? 0)).toBe(counts?.total);
  });

  it("a count spelled as a word, as the paragraph had it before #288, is not read as a number", () => {
    expect(docCounts(PARAGRAPH_BEFORE_288)).toBeNull();
  });

  it("a paragraph whose numerals are one short of the scanner is reported as different", () => {
    const real = scannerCounts();
    const stale =
      `**Body scan.** rejects on ${real.total - 1} regexes. ${real.all - 1} read every text: ... ` +
      `${real.form} read only the form surfaces ...`;
    const counts = docCounts(stale);
    expect(counts).not.toBeNull();
    expect(counts).not.toEqual(real);
  });

  it("a document without the Body scan item yields no paragraph", () => {
    expect(bodyScanParagraph("## Redaction (D-004)\n\nTwo checks run.\n")).toBeNull();
  });
});

describe("docs/architecture.md names every rule the leak scanner runs (#288)", () => {
  const paragraph = bodyScanParagraph(readFileSync(ARCH_PATH, "utf8")) ?? "";

  it("FAMILIES has one row per scanner rule", () => {
    expect(FAMILIES.length).toBe(LEAK_SCAN_CHECKS.length);
  });

  it("no two rows share a phrase", () => {
    expect(new Set(FAMILIES.map(([phrase]) => phrase)).size).toBe(FAMILIES.length);
  });

  it.each(FAMILIES.map((row, index) => [index, ...row] as const))(
    "rule %i is named in the paragraph as %s",
    (_index, phrase) => {
      expect(paragraph).toContain(phrase);
    },
  );

  it.each(FAMILIES.map((row, index) => [index, ...row] as const))(
    "rule %i (%s) reads the %s texts and matches its row's sample",
    (index, _phrase, surface, sample) => {
      const check = LEAK_SCAN_CHECKS[index];
      expect(check).toBeDefined();
      expect(check[1]).toBe(surface);
      expect(check[0].test(sample)).toBe(true);
    },
  );

  it("each prefix-less sample is matched by its own rule and by none of the six prefix rules", () => {
    // The six rules the paragraph listed before #288 are rows 0-5. Rows 6-9
    // are the ones it left out; their samples carry no `sk-`, `Bearer`,
    // `AIza`, `Basic` or userinfo shape, so a reader of the old paragraph
    // would have expected them to be recorded.
    for (const [, , sample] of FAMILIES.slice(6)) {
      const matching = LEAK_SCAN_CHECKS.map(([pattern], i) => (pattern.test(sample) ? i : -1)).filter((i) => i >= 0);
      expect(matching.length).toBeGreaterThan(0);
      expect(matching.every((i) => i >= 6)).toBe(true);
    }
  });
});
