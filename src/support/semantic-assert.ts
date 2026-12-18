// Semantic similarity assertion for AI text outputs.
//
// LLM outputs vary across runs even with temperature=0 — token ties,
// model upgrades, prompt-cache reads vs writes. Exact-match assertions
// flake; relaxed assertions ("response contains 'refund'") false-negative
// on genuine drift. The middle path is **Jaccard similarity over
// normalized tokens**: cheap to compute, threshold-tunable, dep-free,
// and stable across minor wording changes.
//
// Not a replacement for an LLM-judge eval — that's `llm-eval-harness`'s
// job. This is the test-runtime smoke check: "the output is at least
// approximately the right thing", with a clear failure message when
// it isn't.

import { renderComparison } from "./render-comparison.js";

const DEFAULT_THRESHOLD = 0.6;

// A small, English-language stopword seed. Callers customize via
// `opts.stopwords` for non-English or domain-specific corpora.
const DEFAULT_STOPWORDS = new Set<string>([
  "a", "an", "and", "are", "as", "at", "be", "been", "but", "by", "do",
  "for", "from", "had", "has", "have", "he", "her", "here", "his", "i",
  "if", "in", "into", "is", "it", "its", "of", "on", "or", "our", "she",
  "so", "than", "that", "the", "their", "them", "there", "they", "this",
  "to", "was", "we", "were", "what", "when", "where", "which", "who",
  "will", "with", "you", "your",
]);

export interface SemanticAssertOptions {
  // Minimum Jaccard similarity for the assertion to pass.
  // Default 0.6 — empirically the threshold where two paraphrases of the
  // same sentence agree and two semantically-different sentences don't.
  threshold?: number;
  stopwords?: ReadonlySet<string>;
  // Override for the failure-message label.
  label?: string;
}

// Pure tokenizer: NFC-normalize, lowercase, strip punctuation, split on
// whitespace, drop stopwords. Exposed so callers can apply the same
// normalization when computing their own diagnostics.
//
// Combining marks (\p{M}) are part of a word, not punctuation (#165). The
// class used to be [^\p{L}\p{N}\s], which turned every mark into a space: in
// Devanagari the vowel signs are marks, so "किताब" (book) and "कातिब" (scribe)
// both became ["क", "त", "ब"] and scored a perfect 1.0, a false pass. And
// NFC first, so the two encodings of one rendered word are one token:
// "café" (NFC) and "cafe\u0301" (NFD) scored 0.5 and failed at the default 0.6.
//
// Format characters (\p{Cf}) are deleted, not spaced (#199). They were the
// other category inside a word that the punctuation class caught: a soft
// hyphen (U+00AD), ZWNJ/ZWJ (U+200C/D), a word joiner (U+2060), a bidi mark.
// None renders, so "re\u00ADfund window" printed as "refund window" and scored
// 0.25 against it. Deleted BEFORE NFC, so a ZWJ between a letter and its mark
// cannot block composition. U+200B ZERO WIDTH SPACE is the exception and stays
// a separator: it is a word break, and how Thai and Khmer text marks words.
const FORMAT_CHARS = /(?!\u200B)\p{Cf}/gu;

export function tokenize(text: string, stopwords?: ReadonlySet<string>): string[] {
  const tokens = splitTokens(text);
  if (stopwords === undefined) return tokens.filter((tok) => !DEFAULT_STOPWORDS.has(tok));
  const { words, phrases } = normalizedStopwords(stopwords);
  if (phrases.length === 0) return tokens.filter((tok) => !words.has(tok));
  // Phrases are matched against the split sequence before single words are
  // dropped, leftmost first and longest first at a position (#239).
  const out: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const hit = phrases.find((ph) => ph.every((piece, k) => tokens[i + k] === piece));
    if (hit !== undefined) {
      i += hit.length;
      continue;
    }
    if (!words.has(tokens[i])) out.push(tokens[i]);
    i++;
  }
  return out;
}

// Every step of tokenizing except the stopword filter, applied to text and
// caller stopwords alike (#239).
//
// A mark is part of a word only when a letter or digit comes before it (#281).
// An emoji's variation selector U+FE0F is a mark, and the emoji it follows is
// punctuation, so the selector was left behind as a token of its own: a red
// heart and a warning sign, each with its selector, both tokenized to [U+FE0F]
// and scored 1.0, and a leading warning sign took "Refund approved" from 1.0 to
// 0.667 against the same words. Leading marks are stripped from each piece, and
// a piece that was only marks is dropped. A keycap is untouched, because its
// marks follow a digit: "1" + U+FE0F + U+20E3 stays one token distinct from "1".
const LEADING_MARKS = /^\p{M}+/u;

function splitTokens(text: string): string[] {
  return normalizeText(text)
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .map((tok) => tok.replace(LEADING_MARKS, ""))
    .filter((tok) => tok.length > 0);
}

// The character-level half of tokenizing.
//
// NFC again after lower-casing (#287). Some letters have a precomposed lower
// case and no precomposed upper case, so their upper-case spelling is a base
// letter plus marks that the first NFC cannot compose: J + U+030C for U+01F0,
// and the Greek iota or upsilon with dialytika and tonos. Lower-casing that
// left j + U+030C, a different token from U+01F0, and the two case spellings
// of one word scored 0.0.
function normalizeText(text: string): string {
  return text.replace(FORMAT_CHARS, "").normalize("NFC").toLowerCase().normalize("NFC");
}

// A caller's stopwords, normalized the way tokens are (#221). The set was used
// as given, so "Claude" never equalled the token "claude" and an NFD "café"
// never equalled the NFC token: a stopword silently dropped nothing. Rebuilt
// per call rather than cached: stopword sets are small, and a cache keyed on
// the set would serve stale entries after the caller mutates it.
//
// #221 applied only the character-level half, but tokens ALSO have punctuation
// turned into spaces, so a stopword carrying punctuation still never equalled a
// token (#239): {"don't"} left "don't stop" as ["don", "t", "stop"], and a
// French set spelled with its elisions, {"l'", "d'"}, scored "L'heure
// d'ouverture est 9h" against "Ouverture: 9h" at 0.400 where {"l", "d"} scored
// 0.667. Each stopword now goes through the same split as text, and the number
// of pieces decides:
//
//   one piece   "l'" -> "l", "Claude." -> "claude": a word. Text splits
//               "l'heure" into "l" and "heure", so this is exactly the token
//               meant.
//   2+ pieces   "don't" -> "don" + "t", "e-mail", "thank you": a phrase, dropped
//               only as that adjacent run, in order. Dropping each piece
//               anywhere would also drop a standalone "mail" or "don", and
//               rejecting it would break every standard English list, which
//               carries "don't", "isn't", "won't".
//   no pieces   "", "'", "-": nothing to add. The tokenizer already strips
//               those characters, so the stopword's intent holds.
interface NormalizedStopwords {
  words: ReadonlySet<string>;
  // Longest first, so "thank you very much" wins over "thank you".
  phrases: readonly (readonly string[])[];
}

function normalizedStopwords(stopwords: ReadonlySet<string>): NormalizedStopwords {
  const words = new Set<string>();
  const phrases: string[][] = [];
  for (const stop of stopwords) {
    const pieces = splitTokens(stop);
    if (pieces.length === 1) words.add(pieces[0]);
    else if (pieces.length > 1) phrases.push(pieces);
  }
  phrases.sort((a, b) => b.length - a.length);
  return { words, phrases };
}

// Jaccard similarity ∈ [0, 1] over token sets. Two empty token sets
// agree perfectly (1.0) — they're both "no informative content" — and
// the convention matches `set.equals` semantics; documented here
// because the implicit choice would otherwise confuse callers.
export function jaccardSimilarity(a: string[], b: string[]): number {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size === 0 && setB.size === 0) return 1.0;
  let intersection = 0;
  for (const tok of setA) if (setB.has(tok)) intersection++;
  const union = setA.size + setB.size - intersection;
  if (union === 0) return 0.0;
  return intersection / union;
}

export class SemanticMismatchError extends Error {
  similarity: number;
  threshold: number;
  actual: string;
  expected: string;
  constructor(
    actual: string,
    expected: string,
    similarity: number,
    threshold: number,
    label: string | undefined,
  ) {
    const labelPart = label ? `${label}: ` : "";
    // Both sides through `renderComparison` (#125). The gate is `similarity <
    // threshold` at full precision while this message rendered the two sides at
    // *different* fixed widths -- `toFixed(3)` against `toFixed(2)` -- so at
    // `similarity = 0.7449` and `threshold = 0.745` it printed "0.745 below
    // threshold 0.74", naming the larger number as the smaller one. Starting
    // width is 3, the similarity's existing precision: matching the widths must
    // not be done by narrowing to 2.
    // `exactOther`: `threshold` is `opts.threshold` as the test author wrote it
    // (#127). At three places a gate of 0.85004 printed "below threshold 0.850",
    // and this message is the one a developer copies a number back out of.
    const [renderedSimilarity, renderedThreshold] = renderComparison(
      similarity,
      threshold,
      3,
      { exactOther: true },
    );
    super(
      `${labelPart}semantic similarity ${renderedSimilarity} below threshold ${renderedThreshold}.\n` +
        `  actual:   ${actual}\n` +
        `  expected: ${expected}`,
    );
    this.name = "SemanticMismatchError";
    this.similarity = similarity;
    this.threshold = threshold;
    this.actual = actual;
    this.expected = expected;
  }
}

// Assert that `actual` is semantically similar to `expected`. Returns
// the computed similarity on success so callers can log it; throws
// `SemanticMismatchError` with both texts + the score on failure.
export function expectSemanticallySimilar(
  actual: string,
  expected: string,
  opts?: SemanticAssertOptions,
): number {
  const threshold = opts?.threshold ?? DEFAULT_THRESHOLD;
  // Finiteness guard. Pre-#24 the sign-range check `< 0 || > 1` was both
  // false for NaN — NaN comparisons are always false — so threshold = NaN
  // was accepted. Then `similarity < NaN` is also false, so the assertion
  // *always passed regardless of input* — silently vacuous, the worst kind
  // of degraded test guarantee.
  //
  // `threshold = 0` is the third route to that same vacuous pass, through the
  // operand the paragraph above already names (#109). It was inside the
  // accepted range, and `jaccardSimilarity` returns a value in [0, 1] **by
  // construction**, so `similarity < 0` can never be true. Measured, all
  // passing at `threshold: 0`:
  //
  //   "the sky is blue"               vs "refund window is 30 days"  -> 0.000  PASSES
  //   ""                              vs "refund window is 30 days"  -> 0.000  PASSES
  //   "ERROR: model returned nothing" vs "your refund was processed" -> 0.000  PASSES
  //
  // Not merely "the caller asked for it": `0` is what a *missing*
  // configuration coerces to, and the finiteness guard catches the noisy
  // sibling while admitting the silent one —
  //
  //   Number("")   === 0      parseFloat("") === NaN   -> rejected
  //   Number(" ")  === 0      Number("abc")  === NaN   -> rejected
  //   Number(null) === 0
  //
  // so `threshold: Number(process.env.SEMANTIC_THRESHOLD)` rejects a typo and
  // silently disables every semantic assertion in the suite when the variable
  // is simply unset.
  //
  // The upper end is NOT the mirror problem and must keep working: two
  // identical token sets score exactly 1.0, so `threshold: 1` is the strictest
  // real gate rather than an always-fail. Hence `(0, 1]`, the same half-open
  // shape `prompt-regression-suite`'s snapshot `tolerance` uses for the same
  // `>=`-style comparison.
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new RangeError(
      `threshold must be a finite number in (0, 1], got ${threshold}` +
        (threshold === 0
          ? ". Jaccard similarity is bounded below by 0, so a threshold of 0 makes " +
            "`similarity < threshold` unfalsifiable: the assertion would pass for " +
            "every actual, including an empty response. Note Number(\"\") and " +
            "Number(null) are both 0, so an unset config value lands here. If you " +
            "want no assertion, do not call one."
          : ""),
    );
  }
  const tokensA = tokenize(actual, opts?.stopwords);
  const tokensB = tokenize(expected, opts?.stopwords);
  // The threshold guard above covers ONE operand. The token sets are the other,
  // and they reach the same vacuous pass the comment there warns about (#99).
  //
  // `jaccardSimilarity` returns 1.0 for two empty sets — documented, and correct
  // as set semantics. But an `expected` with no informative tokens cannot
  // discriminate between ANY two inputs, so every comparison against it agrees.
  // Measured, all passing before this guard:
  //
  //   ""        vs "it is what it is"  -> [] vs []  -> 1.000  PASSES
  //   "..."     vs "the and of"        -> [] vs []  -> 1.000  PASSES
  //   "🎉🎉🎉"   vs "here we are"        -> [] vs []  -> 1.000  PASSES
  //   "  \n\t " vs "and so it was"     -> [] vs []  -> 1.000  PASSES
  //
  // An empty response from the model is exactly the failure a streaming-UI test
  // exists to catch, and it passed.
  //
  // The second route is sharper, because the `stopwords` option invites it —
  // "callers customize for non-English or domain-specific corpora". A caller
  // set that happens to cover both texts made "the sky is blue" and "refund
  // window is 30 days" compare equal. Two sentences with no words in common.
  //
  // Both routes run through an empty `tokensB`, so one rule closes both. This
  // is an authoring error like a NaN threshold, not a mismatch, so it throws a
  // distinct error rather than a `SemanticMismatchError` — there is no
  // meaningful similarity score to report.
  //
  // Deliberately NOT symmetric: an empty `tokensA` against a real `tokensB`
  // already yields 0.0 and fails with the score in the message, which is a
  // better diagnostic than this would be.
  if (tokensB.length === 0) {
    const cause =
      opts?.stopwords !== undefined
        ? "every token was dropped by the caller-supplied `stopwords` set"
        : "it contains only stopwords and/or non-letter characters";
    throw new RangeError(
      `expected text has no informative tokens (${cause}), so the assertion ` +
        `cannot discriminate between any two inputs and would pass for every ` +
        `actual — including an empty response. Give \`expected\` at least one ` +
        `content word, or narrow \`stopwords\`. expected: ${JSON.stringify(expected)}`,
    );
  }
  const similarity = jaccardSimilarity(tokensA, tokensB);
  if (similarity < threshold) {
    throw new SemanticMismatchError(actual, expected, similarity, threshold, opts?.label);
  }
  return similarity;
}
