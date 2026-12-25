import { createHash } from "node:crypto";

import { duplicateKey, parseKeepingDuplicates } from "./json-text.js";

/**
 * Cassette schema (v1).
 *
 * One file per recorded request/response pair, named `<requestHash>.json`.
 * The file is the source of truth for replay; nothing else is consulted.
 */
export interface CassetteV1 {
  schema_version: "1";
  /** Hash that names the file. Recomputed on read to guard against rename drift. */
  request_hash: string;
  request: NormalizedRequest;
  response: RecordedResponse;
  /** ISO-8601 wall clock when the recording was made. Informational only. */
  recorded_at: string;
}

export interface NormalizedRequest {
  method: string;
  /** URL with query parameters sorted (so `?a=1&b=2` and `?b=2&a=1` hash equal). */
  url: string;
  /** Headers AFTER redaction (D-004). Sorted by name. */
  headers: Record<string, string>;
  /** Body AFTER normalization (sorted keys recursively). null for GET/HEAD. */
  body: unknown;
  /**
   * How `body` was derived from the wire bytes (#57). A JSON body is stored as
   * its parsed+canonicalized value; a non-JSON body is stored as its plain
   * text. Those two value spaces overlap — a raw body `foo` and a JSON string
   * `"foo"`, or (under the old `{__raw_body__: text}` wrapper) a raw `foo` and a
   * literal JSON `{"__raw_body__":"foo"}`, canonicalize to identical `body` and
   * so hash-collide. This sibling discriminator lives OUTSIDE `body`, so no
   * caller-supplied JSON can forge it. Omitted when there is no body. "json" is
   * informational; only "raw" is folded into the request hash (see
   * `hashRequest`) so existing JSON-body and no-body cassette hashes are
   * unchanged. "base64" marks a body whose bytes are not valid UTF-8, stored
   * as their base64 and folded into the hash like "raw" (#147, D-015).
   */
  bodyEncoding?: "json" | "raw" | "base64";
}

export type RecordedResponse =
  | {
      kind: "non_streaming";
      status: number;
      headers: Record<string, string>;
      body: string;
      /**
       * Present only when the response bytes are not valid UTF-8: `body` is
       * then their base64, and the replayer decodes it back to bytes (#173).
       * Omitted for every UTF-8 body, which is stored as its text exactly as
       * before -- the response-side twin of the request's D-015 rule.
       */
      bodyEncoding?: "base64";
    }
  | {
      kind: "sse";
      status: number;
      headers: Record<string, string>;
      /**
       * The raw event sequence as it left the wire. Each element is the text
       * of one SSE frame including its terminating `\n\n`.
       */
      frames: string[];
    };

/* ------------------------------------------------------------------ */
/* Normalization + hashing                                            */
/* ------------------------------------------------------------------ */

/**
 * Locale-independent, code-unit string comparison. Mirrors the ordering of
 * the default `Array.prototype.sort()` (used by `canonicalize` on body keys),
 * so URL params and body keys canonicalize identically. Must NOT use
 * `localeCompare` — its result depends on the runtime's default ICU locale,
 * which differs across dev machines and CI runners and would make the request
 * hash non-reproducible across environments (silent replay miss). See #50.
 */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Recursively sort object keys so two semantically-equivalent JSON bodies
 * produce identical bytes. Arrays preserve order (sequence matters in
 * `messages: [...]`); only object keys are sorted.
 */
export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === "object") {
    // Null-prototype accumulator: a body key literally named `__proto__` is a
    // real own-enumerable key after `JSON.parse`, but assigning `out["__proto__"]`
    // on a plain `{}` hits the prototype *setter* — it mutates `out`'s prototype
    // instead of creating an own property, and `JSON.stringify` then omits it. The
    // field would vanish, so a body with `__proto__` canonicalizes identically to
    // the same body without it: two different requests hash-collide and replay
    // serves the wrong cassette (#75; same invariant as #57/#70). `Object.create(null)`
    // has no `__proto__` accessor, so the assignment creates an own property and
    // the field is hashed. `Object.keys`/`.sort()`/`JSON.stringify` are unchanged
    // on null-prototype objects, so every other body is byte-identical.
    const out: Record<string, unknown> = Object.create(null);
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalize((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

export function normalizeUrl(url: string): string {
  const u = new URL(url);
  // Sort by key, then break ties by value. Comparing keys only left repeated
  // same-key params (`?tag=a&tag=b`) in input order — JS sort is stable — so
  // `?tag=a&tag=b` and `?tag=b&tag=a` produced different hashes and a replay
  // miss (D-005 throws, no silent fallback). Tie-breaking by value canonicalizes
  // them, consistent with the by-key sort and `canonicalize`'s body-key sort.
  //
  // Code-unit comparison, NOT localeCompare (#50): localeCompare's ordering is
  // locale-dependent, so a cassette recorded under one ICU locale would hash a
  // different param order than the same request normalized under another —
  // breaking cross-environment replay and diverging from `canonicalize`'s
  // default `.sort()` on body keys. `compareCodeUnits` is locale-independent
  // and matches that body-key ordering exactly.
  //
  // Each pair is serialized from its BYTES (#265). `searchParams` decodes a
  // non-UTF-8 escape to U+FFFD and `append` re-encodes that as `%EF%BF%BD`, so
  // `?s=%FF`, `?s=%FE` and `?s=%EF%BF%BD` were one cassette, and replay served
  // whichever was recorded last. A pair that is valid UTF-8 is still written by
  // `URLSearchParams`, so its bytes and every existing hash are unchanged. The
  // lenient decode is still the sort key; the written pair breaks ties.
  const params = queryPairs(u.search).sort(
    (a, b) =>
      compareCodeUnits(a.name, b.name) ||
      compareCodeUnits(a.value, b.value) ||
      compareCodeUnits(a.written, b.written),
  );
  u.search = "";
  // Drop the fragment: per RFC 3986 §3.5 / the WHATWG fetch spec it is a
  // client-side-only construct never sent to the server, so two requests that
  // differ only by `#...` are wire-identical and must hash the same. Leaving it
  // in produced a replay miss (MissingCassetteError) for a request recorded
  // with a fragment and replayed without one — the same canonicalization class
  // as the query-param ordering fix (#42/#51), one field over. See #56.
  u.hash = "";
  // Drop userinfo (RFC 3986 §3.2.1): a `user:pass@host` credential must never be
  // committed in cleartext. fetch turns `user:pass@` into an `Authorization:
  // Basic …` header, which `redactHeaders` already redacts — but as URL userinfo
  // the same credential slips both layers (no API_KEY_PATTERN matched it). It is
  // also non-wire-distinguishing for hashing (the server sees the header, not the
  // URL userinfo), so two requests differing only by credentials hash the same —
  // the same canonicalization class as the fragment strip above (#56). See #64.
  u.username = "";
  u.password = "";
  u.search = params.map((p) => p.written).join("&");
  return u.toString();
}

const LENIENT_UTF8 = new TextDecoder("utf-8", { ignoreBOM: true });
const STRICT_UTF8 = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });

/**
 * The query's pairs as the form-urlencoded parser reads them (split on `&`,
 * skip empty pieces, split on the first `=`, `+` is a space, percent-decode).
 * `name`/`value` are its lenient UTF-8 decode, which is what `searchParams`
 * yields; `written` is the pair as `normalizeUrl` writes it (#265).
 */
function queryPairs(search: string): Array<{ name: string; value: string; written: string }> {
  const out: Array<{ name: string; value: string; written: string }> = [];
  for (const piece of search.replace(/^\?/, "").split("&")) {
    if (piece === "") continue;
    const eq = piece.indexOf("=");
    const nameBytes = formDecodeBytes(eq === -1 ? piece : piece.slice(0, eq));
    const valueBytes = formDecodeBytes(eq === -1 ? "" : piece.slice(eq + 1));
    const name = LENIENT_UTF8.decode(nameBytes);
    const value = LENIENT_UTF8.decode(valueBytes);
    let written: string;
    try {
      STRICT_UTF8.decode(nameBytes);
      STRICT_UTF8.decode(valueBytes);
      written = new URLSearchParams([[name, value]]).toString();
    } catch {
      written = `${formEncodeBytes(nameBytes)}=${formEncodeBytes(valueBytes)}`;
    }
    out.push({ name, value, written });
  }
  return out;
}

/** `+` to a space, then percent-decode; a `%` without two hex digits is itself. */
function formDecodeBytes(text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text.replace(/\+/g, " "));
  const out: number[] = [];
  const isHex = (b: number | undefined) =>
    b !== undefined && ((b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66));
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x25 && isHex(bytes[i + 1]) && isHex(bytes[i + 2])) {
      out.push(parseInt(String.fromCharCode(bytes[i + 1], bytes[i + 2]), 16));
      i += 2;
    } else {
      out.push(bytes[i]);
    }
  }
  return Uint8Array.from(out);
}

/** The form-urlencoded byte serializer `URLSearchParams` applies after UTF-8 encoding. */
function formEncodeBytes(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) {
    const c = String.fromCharCode(b);
    if (b === 0x20) s += "+";
    else if (/[A-Za-z0-9*\-._]/.test(c)) s += c;
    else s += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return s;
}

export function hashRequest(req: NormalizedRequest): string {
  // Fold `bodyEncoding` into the hash for raw bodies (#57) AND for a present
  // body that canonicalizes to `null` (#70). A raw body is stored as its plain
  // text, indistinguishable from a JSON value of the same canonical shape once
  // normalized — the collision between raw `foo` and JSON `{"__raw_body__":
  // "foo"}` (old wrapper), or raw `foo` and JSON `"foo"`. Separately, a JSON
  // literal `null` body canonicalizes to `body:null`, byte-identical to a
  // *no-body* request (`body:null`, no encoding tag): without the tag the two
  // hash the same, the recorder overwrites one cassette with the other, and
  // replay serves the wrong response. Folding the tag only in these two cases
  // (raw, or present-but-null) keeps every non-null JSON-body and no-body hash
  // byte-identical, so already-recorded cassettes still replay.
  // "base64" (#147) is folded for the same reason as "raw": the base64 string
  // is otherwise indistinguishable from a text body spelling it.
  const foldEncoding =
    req.bodyEncoding === "raw" ||
    req.bodyEncoding === "base64" ||
    (req.bodyEncoding !== undefined && req.body === null);
  const payload = JSON.stringify({
    method: req.method,
    url: req.url,
    body: req.body,
    ...(foldEncoding ? { bodyEncoding: req.bodyEncoding } : {}),
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 32);
}

/* ------------------------------------------------------------------ */
/* Redaction (D-004)                                                  */
/* ------------------------------------------------------------------ */

/**
 * Strip credentials from headers before write. The recorder runs this and
 * also asserts the result against API-key shapes (sk-…, anything matching
 * `[A-Za-z0-9_-]{32,}` in a sensitive header).
 */
const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  // `proxy-authorization` (RFC 7235) carries proxy credentials — typically a
  // `Basic …` value the prefix-based scanner below does not catch. Without this
  // entry a cassette recorded through an authenticating proxy committed the
  // credential verbatim (#54).
  "proxy-authorization",
  "x-api-key",
  // Azure OpenAI authenticates with a bare `api-key` header whose value is a
  // prefix-less 32-hex string — invisible to the `sk-`/`Bearer`/`AIza`
  // patterns below, so redaction-by-name is the only thing that catches it (#54).
  "api-key",
  "anthropic-api-key",
  "openai-api-key",
  // `x-goog-api-key` is the canonical header for Google Gemini / Vertex AI
  // and the official Anthropic-via-Vertex SDK paths. Without this entry a
  // cassette recorded against a Google API committed the key value.
  "x-goog-api-key",
  "x-amz-security-token",
  "cookie",
  "set-cookie",
]);

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  // Both accumulators below are `Object.create(null)` for the reason
  // `canonicalize` states one screen up (#75), applied to the population that
  // reasoning actually describes (#115): every `out[k] = v` on an object
  // literal, not only the body one. A `__proto__` header assigned on a plain
  // `{}` hits the prototype setter and vanishes — and it reaches here as a real
  // own-enumerable key, both from `collectHeaders` and from `JSON.parse` of a
  // committed cassette, so a re-record drops a header the previous recording
  // had and the file changes without the request changing.
  //
  // `Object.keys`/`.sort()`/`JSON.stringify` are unchanged on null-prototype
  // objects, so every other cassette stays byte-identical — the same argument
  // #75's comment makes, and `test/cassette-proto-header.test.ts` runs it
  // against the committed fixtures rather than restating it.
  const out: Record<string, string> = Object.create(null);
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if (SENSITIVE_HEADER_NAMES.has(key)) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = v;
    }
  }
  // Sort headers by name for stable output.
  const sorted: Record<string, string> = Object.create(null);
  for (const k of Object.keys(out).sort()) sorted[k] = out[k];
  return sorted;
}

/**
 * The compound credential names of the `key=`-family pattern below (#113,
 * #246, #250), in one place so its `/i` form and its case-sensitive camelCase
 * form (#251) cannot drift apart. Letters, `[-_]?` and groups only: `anyCase`
 * relies on that.
 */
const CREDENTIAL_NAMES =
  "api[-_]?(?:key|token|secret)|access[-_]?(?:token|key)|auth[-_]?token|subscription[-_]?key|" +
  "client[-_]?secret|refresh[-_]?token|id[-_]?token|subject[-_]?token|actor[-_]?token|" +
  "private[-_]?token|session[-_]?token|security[-_]?token|secret[-_]?key|password|client[-_]?assertion";

/**
 * What follows a credential name: `=` or `:`, optional quotes, a 24+ char value.
 *
 * `~` is in the class (#261): it is in RFC 6750's `b64token` and RFC 3986's
 * unreserved set, and every Microsoft Entra ID client secret has one at
 * position 5 (`xxxNQ~…`). Without it a `~` in the first 24 characters ended the
 * match, so the request went out live, the secret was written to the cassette,
 * and the committed-cassette rescan passed it.
 */
const CREDENTIAL_VALUE_CLASS = String.raw`[A-Za-z0-9_\-.+/=~]`;

/** Each letter `x` as `[xX]`: a case-insensitive name in a case-sensitive pattern (#251). */
function anyCase(source: string): string {
  return source.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
}

/**
 * A reference to an environment variable in source code (#293, #297):
 * `process.env.NAME` or `import.meta.env.NAME`, `NAME` an identifier, or one
 * of the two accessors that take the name as a double-quoted argument,
 * `Environment.GetEnvironmentVariable("NAME")` (.NET) and
 * `ProcessInfo.processInfo.environment["NAME"]` (Swift). The accessor is read
 * to its closing `)` or `]`: with no quoted identifier inside, with a second
 * argument or with a space inside the brackets it is not a reference. The
 * quotes may carry backslashes, because a body is also read before its JSON
 * escapes are decoded (#286).
 * `anyCase` because this is used both in `/i` patterns and in the
 * case-sensitive camelCase ones, and one text must read the same in both.
 */
const ENV_NAME = String.raw`[A-Za-z_][A-Za-z0-9_]*`;
const ENV_QUOTED_NAME = String.raw`\\*"` + ENV_NAME + String.raw`\\*"`;
const ENV_REFERENCE =
  `(?:(?:${anyCase(String.raw`process\.env|import\.meta\.env`)})${String.raw`\.`}${ENV_NAME}` +
  `|${anyCase(String.raw`environment\.getenvironmentvariable`)}${String.raw`\(`}${ENV_QUOTED_NAME}${String.raw`\)`}` +
  `|${anyCase(String.raw`processinfo\.processinfo\.environment`)}${String.raw`\[`}${ENV_QUOTED_NAME}${String.raw`\]`})`;

/**
 * Fails where the value that starts here is an environment-variable reference
 * and nothing else (#293, #296, #297).
 *
 * `.` and `_` are value characters, so `apiKey: process.env.ANTHROPIC_API_KEY`,
 * the constructor line of the JavaScript SDK's README, was a 29-character
 * credential. A model that quotes that line could not be recorded: the refusal
 * comes after the live call, and a response is not something the test wrote,
 * so there was nothing to rename. The Python spelling recorded only because
 * `(` and `"` end the run.
 *
 * The exemption is a positive statement about the WHOLE value, and the class
 * is not narrowed. A value is exempt only when it reads, from its first
 * character:
 *   1. a reference;
 *   2. then any number of `||` / `??` fallbacks, each one another reference or
 *      a quoted literal of at most 23 characters (`|| ""`, `?? "changeme"`);
 *   3. then, optionally, `!`, `?.method()` with no arguments, and `as Type`;
 *   4. then the END of the value: the end of the text, a newline, one of
 *      `,` `;` `)` `}` `]`, a closing quote or backtick, or a `//` comment
 *      after whitespace. One block comment may stand before the end.
 * Anything else is read as it was before #293, so a long reference is refused
 * wherever more of an expression follows it. The first version of this
 * lookahead (#293) listed what must NOT follow the reference: a value
 * character, or a `||` / `??` and a 24+ character literal. Everything it did
 * not list was exempt, and a hard-coded key was recorded behind
 * `process.env.NAME?.trim() || "<key>"`, `NAME! ||`, `NAME as string ||`,
 * `NAME || '' ||`, `NAME || config.key ||`, `NAME + "<key>"`, a ternary and a
 * comment between the operator and the literal (#296). Requiring the end
 * leaves nothing unlisted.
 *
 * Details that the tests pin:
 *   - the suffixes of step 3 are read once, after the last operand, and only
 *     an end may follow them: `process.env.NAME?.trim() || ""` is refused;
 *   - a newline is not an end when the next line starts with `||` or `??`
 *     and what follows is not step 2's operand;
 *   - a block comment is not an end, it is skipped: a reference, a block
 *     comment and then `|| "<key>"` is refused, and a reference, a block
 *     comment and then `,` is exempt;
 *   - a quote, a newline and a tab may be written as JSON escapes with any
 *     number of backslashes, because the scanner also reads a body before
 *     its escapes are decoded (#286);
 *   - `process.env.NAME.trim()`, `process.env.NAME.` and
 *     `process.env.NAME-<key>` continue the run with a value character and
 *     are refused, as in #293.
 *
 * The spellings, one to a line. `reference` is exempt under the rule above.
 * `unmatched` never matched, because a bracket, quote or `$` ends the run of
 * value characters before it is 24 long, and needs nothing. `refused` is a
 * dotted path that shape cannot tell from an opaque dotted token, or a
 * longer spelling of an accessor, and is still read as a credential when it
 * is 24 or more characters long. `Environment.GetEnvironmentVariable` (34
 * characters) and `ProcessInfo.processInfo.environment` (35) were refused for
 * the accessor's own name until #297; they can be told apart because the
 * variable name is a quoted argument. The test file named below compares
 * this list with `SPELLINGS` in `test/support/env-reference-rows.ts`, where
 * each line has a verdict that is run, and fails when a line is in one and
 * not in the other:
 *   - reference: `process.env.NAME`
 *   - reference: `import.meta.env.NAME`
 *   - reference: `Environment.GetEnvironmentVariable("NAME")`
 *   - reference: `ProcessInfo.processInfo.environment["NAME"]`
 *   - unmatched: `process.env["NAME"]`
 *   - unmatched: `Deno.env.get("NAME")`
 *   - unmatched: `os.environ["NAME"]`
 *   - unmatched: `os.environ.get("NAME")`
 *   - unmatched: `os.getenv("NAME")`
 *   - unmatched: `System.getenv("NAME")`
 *   - unmatched: `ENV["NAME"]`
 *   - unmatched: `${NAME}`
 *   - unmatched: `$NAME`
 *   - refused: `Bun.env.NAME`
 *   - refused: `globalThis.process.env.NAME`
 *   - refused: `System.Environment.GetEnvironmentVariable("NAME")`
 *   - refused: `settings.NAME`
 *   - refused: `env.NAME`
 * A reference under 24 characters never matched either, so nothing here
 * applies to it, with or without a fallback.
 * `test/leak-scanner-env-reference.test.ts` pins the tables.
 */
const ENV_SPACE = String.raw`(?:\s|\\+[nNrRtT])*`;
const ENV_QUOTE = String.raw`\\*["'` + "`]";
const ENV_SHORT_LITERAL = `${ENV_QUOTE}${String.raw`[^"'\\\r\n` + "`]{0,23}"}${ENV_QUOTE}`;
const ENV_FALLBACK = `${ENV_SPACE}${String.raw`(?:\|\||\?\?)`}${ENV_SPACE}(?:${ENV_REFERENCE}|${ENV_SHORT_LITERAL})`;
const ENV_SUFFIX =
  String.raw`(?:!|\?\.[A-Za-z_$][A-Za-z0-9_$]*\(\))*` + `(?:${String.raw`\s+`}${anyCase("as")}${String.raw`\s+[A-Za-z_][A-Za-z0-9_]*`})?`;
const ENV_BLOCK_COMMENT = String.raw`(?:[ \t]+/\*[^*]*\*/)?`;
const ENV_VALUE_END =
  String.raw`(?:[ \t]+//|[ \t]*(?:$|[,;)}\]]|${ENV_QUOTE}|(?:\r?\n|\\+[nNrR])(?!${ENV_SPACE}(?:\|\||\?\?))))`;
const NOT_ONLY_AN_ENV_REFERENCE = `(?!${ENV_REFERENCE}(?:${ENV_FALLBACK})*${ENV_SUFFIX}${ENV_BLOCK_COMMENT}${ENV_VALUE_END})`;

/** `=` or `:` with optional quotes, then a 24+ character value that is not only an environment reference. */
const CREDENTIAL_VALUE =
  String.raw`["']?\s*[=:]\s*["']?` + `${NOT_ONLY_AN_ENV_REFERENCE}(${CREDENTIAL_VALUE_CLASS}{24,})`;

/**
 * Belt-and-suspenders check (D-004): scan the entire serialized cassette for
 * anything that *looks* like an API key. Throws if any candidate is found so
 * a leaking cassette never gets committed.
 *
 * Heuristic: a credential-shaped value behind a recognised prefix — `sk-`,
 * `Bearer `, `AIza`, `Basic `, URL userinfo, or a `key=`-family name. The
 * `[REDACTED]` placeholder is exempted because it's the redaction marker, not
 * a leaked key.
 *
 * This used to say "in a header VALUE", and to list `key=` among the prefixes
 * when no such pattern existed (#113). Both were wrong in the same direction:
 * the scan runs over the WHOLE serialized cassette precisely because the URL
 * and the body are where a credential escapes header redaction, and `key=` is
 * the shape those two carry.
 *
 * NOTE (#60): none of these patterns ends in a trailing `\b`. Each charclass can
 * end in a NON-word char (`=` base64 padding, `+` `/` `-` `.`), and a `\b` only
 * anchors at a word↔non-word transition — so a credential ending in such a char
 * (when it's short enough that the trailing char is needed to satisfy `{N,}`)
 * would slip the scanner and leak into a committed cassette. The leading
 * `\b<prefix>` already anchors the start; dropping the trailing anchor only ever
 * widens what we catch, which is the safe direction for a leak guard (D-004).
 */
const API_KEY_PATTERNS: Array<RegExp> = [
  /\bsk-[A-Za-z0-9_-]{32,}/,
  /\bsk-ant-[A-Za-z0-9_-]{32,}/,
  // `i` on both auth-scheme patterns (#201): a scheme name is case-insensitive
  // (RFC 9110 §11.1), and these two exist for the un-redacted channels -- a
  // custom header, a body, an echoed error -- where the spelling is whatever the
  // sender chose. Without it `bearer <token>` and `BASIC <base64>` were written
  // to the cassette. The credential classes already hold both cases, so the
  // flag changes only how the scheme word matches.
  // `~` as for `CREDENTIAL_VALUE`: RFC 6750's `b64token` allows it (#261).
  /\bBearer\s+[A-Za-z0-9_.\-/+=~]{20,}/i,
  // Google / Gemini / Vertex AI keys (`AIza` + 35+ url-safe chars; real keys
  // are 39 chars total). The `x-goog-api-key` header is already redacted (#22);
  // this catches the same key class leaking through an un-redacted channel —
  // e.g. an upstream 400 error body that echoes the submitted key. Open-ended
  // length matches the `sk-…{32,}` style above and avoids brittleness.
  /\bAIza[A-Za-z0-9_-]{35,}/,
  // HTTP Basic credentials (`Basic ` + base64). `proxy-authorization` is now
  // redacted by name (#54), but a Basic value can still surface through an
  // un-redacted channel (an echoed error body, a custom auth header), and the
  // prefix-based patterns above would miss it. 16+ base64 chars ≈ an 8+ byte
  // `user:pass`, well clear of incidental short tokens.
  /\bBasic\s+[A-Za-z0-9+/=]{16,}/i,
  // URL userinfo credentials (`scheme://user:pass@host`, RFC 3986 §3.2.1).
  // `normalizeUrl` now strips userinfo before write (#64), but a userinfo URL
  // can still surface through an un-redacted channel — an echoed error body, a
  // request body carrying a connection string. Anchored on `//` + a username +
  // `:` + non-empty password + `@` so it matches the `scheme://u:p@` shape
  // specifically; the `//` and the no-`@`/no-space charclasses keep it off
  // incidental JSON `:`/`@` (timestamps like `12:30`, emails like `a@b.com`,
  // which have no preceding `//`). Catches the credential leaking either way (D-004).
  //
  // The username may be EMPTY (#263). RFC 3986 lets either side of the `:` be
  // empty, and `redis://:password@host` is the ordinary Redis/AMQP form for a
  // password with no user. Requiring a username passed it, and such passwords
  // are often under the 24 characters the `password` name rule needs, so it was
  // written. The password stays non-empty: `redis://user:@host` carries nothing.
  // A token as the username with no `:` (`https://<token>@github.com`) is not
  // matched, because `ssh://git@github.com` has the same shape and must record.
  /\/\/[^/@\s:]*:[^/@\s]+@/,
  // A `key=`-family name followed by a credential-shaped value. The docstring
  // above promised this prefix for a long time and no pattern implemented it
  // (#113); these are the shapes the other six structurally cannot see. Five of
  // them key off the credential's own PREFIX (`sk-`, `Bearer `, `AIza`,
  // `Basic `) and these credentials have none — Azure OpenAI's `api-key` is a
  // bare 32-hex string, an OAuth `access_token` is opaque. The sixth, userinfo,
  // keys off URL STRUCTURE rather than a prefix, and so misses them for the
  // different reason that they are not in a `//u:p@` position. The `api-key` header entry's own comment says
  // "redaction-by-name is the only thing that catches it", which is exactly why
  // the same value in any position that is not a header name was caught by
  // nothing.
  //
  // The URL case is not hypothetical the way the "echoed error body" rationale
  // above it is: `normalizeUrl` strips the fragment (#56) and userinfo (#64)
  // and PRESERVES the query string, so `?api-key=<key>` is written into the
  // committed cassette every time. Azure OpenAI, Google (`?key=`), OAuth
  // (`?access_token=`) and Azure SAS all put credentials there.
  //
  // Matches both `name=value` (query string) and `"name": "value"` (JSON body).
  // `\b` before the alternation is load-bearing: without it `monkey=...` matches
  // on its trailing "key". 24+ chars rather than 32+ because an opaque OAuth
  // token is routinely shorter than an API key, and this pattern is anchored on
  // a name that means "credential" — the anchor carries the specificity, so the
  // length bound does not have to. A leak guard that also refuses a `model=`
  // name or a base64 image chunk gets switched off, so the negative rows in
  // `test/cassette-leak-scanner.test.ts` are as load-bearing as the positive.
  //
  // The compound names take a `(?<![A-Za-z0-9])` rather than that `\b` (#246).
  // `_` is a word character, so `\b` refused `x-api-key` and passed `x_api_key`,
  // `openai_api_key` and `x_access_token` even though the name itself already
  // treats `-` and `_` alike (`[-_]?`). A compound name is a credential whatever
  // is joined in front of it, so only a letter or digit (`myapikey`) blocks it.
  // `subscription[-_]?key` is Azure API Management's name, and was refused
  // as `subscription-key` but passed as `subscription_key` for the same reason.
  // Bare `key` keeps the `\b`, because it is the part that stops `monkey=`:
  // `cache_key` / `idempotency_key` stay accepted and `cache-key` /
  // `idempotency-key` stay refused. `test/leak-scanner-snake-case-prefix.test.ts`
  // pins that table.
  //
  // The name list is enumerated from the specs and vendor docs, not from memory
  // (#250): it held four names, so an ordinary OAuth token request carrying
  // `client_secret`, `refresh_token` or `password` went live and was written.
  //   - RFC 6749: `client_secret` (§2.3.1), `password` (§4.3.2), `access_token`
  //     and `refresh_token` (§5.1, §6); OIDC Core adds `id_token`.
  //   - RFC 7521/7523: `assertion`, `client_assertion`.
  //   - RFC 8693: `subject_token`, `actor_token`. RFC 7009/7662: bare `token`.
  //   - Vendor names: `api_token` / `x-api-token`, `private-token` (GitLab),
  //     `session_token` / `security_token` (AWS STS, `X-Amz-Security-Token=`),
  //     `access_key` / `secret_key` / `aws_secret_access_key`, `api_secret`,
  //     `x-client-secret`, and `<vendor>-token` headers (`x-vault-token`).
  // `password` means a credential whatever is joined in front (`db_password`),
  // so it takes the lookbehind. `secret` is a generic noun like `key` and takes
  // its `\b`. RFC 6749's `code` is left out: it is the error-code field of
  // every JSON error body, single-use, and a name rule on it would refuse
  // ordinary responses. Bare `token` and `assertion` are left out of this
  // pattern for the same reason, and refused on the form surfaces only
  // (`FORM_SURFACE_PATTERNS`, #256).
  new RegExp(String.raw`(?:(?<![A-Za-z0-9])(?:${CREDENTIAL_NAMES})|\b(?:key|secret))${CREDENTIAL_VALUE}`, "i"),
  // The camelCase join (#251). #248's lookbehind blocks every letter in front
  // of a compound name, so `openaiApiKey`, `xApiKey` and `userAccessToken` (the
  // usual join in a JS/TS JSON body) went live and were written while `apiKey`
  // and `openai_api_key` were refused. A camelCase join is the name's first
  // letter in UPPERCASE after a letter or digit, which needs a case-sensitive
  // pattern: under `/i` the `[A-Z]` would match any letter and refuse the pinned
  // `myapikey`. The uppercase letter is the name's own, not the one before it,
  // so LangChain's `openAIApiKey` (`I` then `Api`) matches too. The rest of the
  // name is matched in any case (`APIKey`, `ApiKey`). `key`, `token` and
  // `secret` get no camelCase join, as they get no `_` join: `cacheKey` and
  // `nextPageToken` still record, like `cache_key`. A header name reaches the
  // scanner lower-cased, so this covers the URL, body and response only.
  // `test/leak-scanner-camel-case-prefix.test.ts` pins the table.
  new RegExp(String.raw`(?<=[A-Za-z0-9])(?=[A-Z])(?:${anyCase(CREDENTIAL_NAMES)})${CREDENTIAL_VALUE}`),
];

/**
 * Names that are a credential only where the specs put them (#256): the URL
 * query, a request header, and a form body (form-urlencoded, multipart, or a
 * FormData record). `assertNoLeakedSecrets` applies these to the texts
 * `scanTexts` collects from those surfaces, and to nothing else.
 *
 * #253 added bare `token` (RFC 7009/7662) and `assertion` (RFC 7521) to the
 * pattern above, which reads every text in the cassette. An OpenAI logprobs
 * response carries every output token as `{"token": "<text>", ...}`, in a
 * JSON body and in each SSE `data:` chunk, and tokenizers have single tokens
 * of 24+ value-class characters: cl100k_base has 71 (32 dashes, 32 `=`,
 * `.translatesAutoresizingMaskIntoConstraints`, ...), o200k_base 45. Such a
 * response was refused after the live call. `{"assertion": ...}` and
 * `{"lastAssertion": ...}` are eval-shaped JSON in the same way. RFC 7009 and
 * 7521 send both names form-urlencoded, and `x-vault-token`-style headers put
 * `token` in a header name, so those surfaces keep the rule. Compound names
 * (`access_token`, `refresh_token`, `client_assertion`, ...) are in the pattern
 * above and are refused everywhere. `test/leak-scanner-logprobs-token.test.ts`
 * pins the table.
 */
const FORM_SURFACE_PATTERNS: Array<RegExp> = [
  new RegExp(String.raw`(?:(?<![A-Za-z0-9])assertion|\btoken)${CREDENTIAL_VALUE}`, "i"),
  new RegExp(String.raw`(?<=[A-Za-z0-9])(?=[A-Z])${anyCase("assertion")}${CREDENTIAL_VALUE}`),
];

/**
 * Every regex `assertNoLeakedSecrets` runs, in the order it runs them, each
 * with the texts it reads: `"all"` is every text in the cassette, `"form"` the
 * form surfaces only. This is the one list the scanner iterates, so its length
 * is the number of rules. Exported from this module (not from `src/index.ts`)
 * so `test/architecture-doc-leak-pattern-count.test.ts` can compare that
 * number with the one `docs/architecture.md` states (#288): the doc said
 * "three regexes" when there were six (#66) and "six" when there were ten.
 */
export const LEAK_SCAN_CHECKS: ReadonlyArray<readonly [RegExp, "all" | "form"]> = [
  ...API_KEY_PATTERNS.map((p) => [p, "all"] as const),
  ...FORM_SURFACE_PATTERNS.map((p) => [p, "form"] as const),
];

/**
 * A whole string in `application/x-www-form-urlencoded` shape (#256): one or
 * more `name=value` pairs joined by `&`, a name of URL-safe characters, and no
 * whitespace anywhere. A JSON text or an SSE frame never has this shape (`{`,
 * `"` or a space), so a JSON field named `token` is not read as a form field.
 */
const FORM_URLENCODED = /^[A-Za-z0-9_.~*%+\-[\]]+=[^&\s]*(?:&[A-Za-z0-9_.~*%+\-[\]]+=[^&\s]*)*$/;

/**
 * The form shape that form parsers accept (#258). URLSearchParams, undici's
 * `Response.formData()` and Python's `parse_qsl` all read `token` out of a
 * body with a trailing or doubled `&`, a raw space or tab in a value, a
 * trailing newline, a leading BOM, a bare flag (`verbose&token=...`) or an
 * empty name (`=x&token=...`). `FORM_URLENCODED` refused every one of them,
 * so a revocation body built by hand lost the bare `token` rule: the token
 * was sent live and written. So: the ends are trimmed (`trim` also strips a
 * BOM), an empty segment or a name without `=` is a pair, a name may start
 * with a space or BOM, and a value runs to the next `&` or line end. The
 * name's URL-safe characters are what still tell a form from JSON (`{`,
 * `"`), an SSE line (`data:`, a space) and a URL (`:`, `/`, `?`), and an
 * interior line break still ends the form. A request whose recorded
 * `content-type` says form-urlencoded is a form whatever its shape
 * (`FORM_CONTENT_TYPE`).
 */
const FORM_PAIR = String.raw`[ \t\uFEFF]*[A-Za-z0-9_.~*%+\-[\]]*(?:=[^&\r\n]*)?`;
const FORM_PARSED = new RegExp(`^${FORM_PAIR}(?:&${FORM_PAIR})*$`);

/** The two characters form-urlencoding decodes: without one, a pair decodes to itself. */
const FORM_ENCODED_CHAR = /[%+]/;

/** An `=` followed by the first character of a JSON object, array or string (#280). */
const FORM_JSON_VALUE = /=\s*[{["]/;

/**
 * The index just past the JSON object, array or string literal that starts at
 * `s[start]`, or -1 when the text there cannot be one (#282).
 *
 * One forward pass that only matches brackets and quotes; `JSON.parse` decides
 * whether the slice really is JSON. It stops at the first character no JSON
 * text can hold where it stands: outside a string anything but brackets,
 * `,`, `:`, JSON whitespace and what a number or literal is spelled with, and
 * inside a string a raw control character. So an `=` is passed only inside a
 * string, which is what keeps `jsonAfterEquals` linear.
 */
function jsonValueEnd(s: string, start: number): number {
  const open: number[] = [];
  let i = start;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 0x22) {
      for (i += 1; ; i += 1) {
        if (i >= s.length) return -1;
        const ch = s.charCodeAt(i);
        if (ch === 0x22) break;
        if (ch < 0x20) return -1;
        if (ch === 0x5c) i += 1;
      }
    } else if (c === 0x7b || c === 0x5b) {
      open.push(c + 2); // `{` + 2 is `}`, `[` + 2 is `]`
    } else if (c === 0x7d || c === 0x5d) {
      if (open.pop() !== c) return -1;
    } else if (open.length === 0 || !JSON_BETWEEN_BRACKETS.test(s[i])) {
      return -1;
    }
    i += 1;
    if (open.length === 0) return i;
  }
  return -1;
}

/** Outside a string, inside a JSON object or array: separators, whitespace, numbers, `true`/`false`/`null`. */
const JSON_BETWEEN_BRACKETS = /[,: \t\n\r0-9a-zA-Z+\-.]/;

/**
 * Each JSON object, array or string literal that starts right after an `=` in
 * `v`, wherever it ends (#282).
 *
 * #280 read a form value as JSON only when it was exactly what
 * `URLSearchParams` returns for a pair. That leaves out one pair per line (the
 * `text/plain` form encoding, where the whole text is a single pair whose
 * value starts with the first line), JSON holding a raw `&` (the value is cut
 * there and neither half parses), and both again with text after the JSON. In
 * each, an escaped `\nsk-...` in the JSON was sent live, written, and passed
 * the committed-cassette rescan.
 *
 * Linear in `v`, with no recursion (visiting each value again overflowed the
 * stack on 8000 assignment lines, #280). A pass started at one `=` goes past a
 * later `=` only when that one is inside a string for it; the pass started at
 * the later `=` then begins outside a string, so the two disagree about every
 * following quote and no third `=` is inside a string for both. Each `=` is
 * therefore passed by at most one earlier pass, and each stretch between two
 * `=` is read at most twice.
 */
function jsonAfterEquals(v: string): string[] {
  const found: string[] = [];
  for (let eq = v.indexOf("="); eq >= 0; eq = v.indexOf("=", eq + 1)) {
    let start = eq + 1;
    while (start < v.length && /\s/.test(v[start])) start += 1;
    const end = jsonValueEnd(v, start);
    if (end > 0) found.push(v.slice(start, end));
  }
  return found;
}

/** What each single-character JSON escape stands for (#286). */
const JSON_ESCAPE_CHARS = new Map<string, string>([
  ['"', '"'],
  ["/", "/"],
  ["b", String.fromCharCode(8)],
  ["f", String.fromCharCode(12)],
  ["n", String.fromCharCode(10)],
  ["r", String.fromCharCode(13)],
  ["t", String.fromCharCode(9)],
]);

/** The four hex digits of a `\uXXXX` escape. */
const FOUR_HEX = /^[0-9a-fA-F]{4}$/;

/**
 * `v` with its JSON escapes decoded, wherever they are (#286).
 *
 * The scan parsed JSON only where it could find the JSON's start: a whole
 * string, a line, an SSE `data:` payload, a form value, the text after an `=`
 * (#280, #282). JSON after anything else (`config: {...}`, `400 {...}`, a
 * sentence, pretty-printed JSON pasted into a prompt, an SSE `id:` field, a
 * header value) was read as raw text only, where `\n` is the two characters
 * `\` and `n`. A key right after it has a word character in front, so the
 * leading `\b` of `sk-`, `Bearer`, `AIza` and `Basic` never fires, and `\"`
 * around a name keeps the `key=` family off an `access_token`. Each was sent
 * live, written, and passed the committed-cassette rescan. Listing prefixes
 * does not end, so this view does not look for the JSON at all: it decodes
 * the escapes where they stand, and the patterns read the credential with
 * its real neighbour.
 *
 * A run of backslashes before an escape character is read as one escape,
 * however long the run. JSON nested in a JSON string doubles the backslashes
 * at each level (`\\n`, `\\\"`), so one pass covers every depth and needs no
 * cap. That over-reads text where the run is itself escaped (`C:\\new` in
 * JSON is the path `C:\new`, and is read here as `C:` and a line break): a
 * leak guard may refuse too much there, and the caller scans the raw string
 * as well, so nothing the raw text shows is lost. A run that ends in anything
 * else (`\d`, `\s`, `\x41`, a path separator) is left as it is.
 *
 * One forward pass, written as a loop so there is no pattern to backtrack:
 * each backslash run is walked once and the search resumes after it.
 */
function jsonEscapesDecoded(v: string): string {
  const parts: string[] = [];
  let copied = 0; // `v` before this index is already in `parts`
  for (let run = v.indexOf("\\"); run >= 0; ) {
    let end = run + 1;
    while (end < v.length && v.charCodeAt(end) === 0x5c) end += 1;
    // `end` is the first character after the run.
    let decoded: string | undefined;
    let next = end;
    if (end < v.length) {
      const hex = v[end] === "u" ? v.slice(end + 1, end + 5) : "";
      if (FOUR_HEX.test(hex)) {
        decoded = String.fromCharCode(parseInt(hex, 16));
        next = end + 5;
      } else {
        decoded = JSON_ESCAPE_CHARS.get(v[end]);
        if (decoded !== undefined) next = end + 1;
      }
    }
    if (decoded !== undefined) {
      parts.push(v.slice(copied, run), decoded);
      copied = next;
    }
    run = v.indexOf("\\", next);
  }
  if (copied === 0) return v;
  parts.push(v.slice(copied));
  return parts.join("");
}

/**
 * Whether `v` is a form. A string decoded out of a NON-form string (the
 * remainder of a JSON text after its first `=`, #237) keeps #256's strict
 * shape: under the parsers' shape a remainder such as `===...","top_logprobs":
 * [{"token":"===...` is one pair with an empty name, and the logprobs `token`
 * field inside it would be read as a form field.
 */
function isForm(v: string, strict: boolean): boolean {
  if (strict) return FORM_URLENCODED.test(v);
  return v.includes("=") && FORM_PARSED.test(v.trim());
}

/** A `content-type` header value that says form-urlencoded (#258). */
const FORM_CONTENT_TYPE = /^\s*application\/x-www-form-urlencoded\s*(?:;|$)/i;

/** Whether `headers` (any name case) declare a form-urlencoded body (#258). */
function declaresForm(headers: Record<string, string> | undefined): boolean {
  return Object.entries(headers ?? {}).some(
    ([name, value]) => name.toLowerCase() === "content-type" && FORM_CONTENT_TYPE.test(String(value)),
  );
}

// Where a match was found, and what will actually remove it from there (#151).
// The message used to say "Update redactHeaders() and re-record" for every
// match, but `redactHeaders` only ever sees header NAMES in a fixed list callers
// cannot extend, while #113's pattern exists for the URL and body, which
// `normalizeUrl` and the body canonicalizer record as-is.
//
// The last field says whether every text of that part is a form surface for
// `FORM_SURFACE_PATTERNS` (#256): the URL (its query) and the request headers
// (their names) are; a body or response is one when its recorded
// `content-type` says form-urlencoded (#258), and otherwise only where
// `scanTexts` finds a form inside it.
const LEAK_LOCATIONS: ReadonlyArray<[string, (c: CassetteV1) => unknown, string, (c: CassetteV1) => boolean]> = [
  [
    "the request URL",
    (c) => c.request.url,
    "the query string is recorded as-is; send the credential as a header " +
      "(e.g. `x-goog-api-key`, `api-key`, `authorization`) so redaction strips it",
    () => true,
  ],
  [
    "the request headers",
    (c) => c.request.headers,
    "that header's name is not in the redaction list (SENSITIVE_HEADER_NAMES in " +
      "src/cassette.ts); send the credential under a name it lists, or add the name there",
    () => true,
  ],
  [
    "the request body",
    (c) => c.request.body,
    "the body is recorded verbatim; keep the credential out of it, e.g. in a header",
    (c) => declaresForm(c.request.headers),
  ],
  [
    "the response",
    (c) => c.response,
    "the upstream echoed a credential; record against an endpoint or key that does not",
    (c) => c.response.kind === "non_streaming" && declaresForm(c.response.headers),
  ],
];

/**
 * A base64-stored text as the scanner must read it (#175): its bytes, one
 * character per byte (latin1), so an ASCII credential inside them is visible to
 * the patterns verbatim.
 *
 * Text that is not canonical base64 is kept alongside its decoding (#193).
 * Node's decoder skips every character outside the alphabet, so decoding a
 * hand-edited body marked "base64" discards the text the file actually holds
 * -- a cleartext key included -- and the committed-cassette rescan passed it.
 * Canonical base64 still reads as its bytes only: there the text is just an
 * encoding, and scanning it would refuse bytes whose base64 merely LOOKS like a
 * key. One function for both callers (#229), so the body decode and the
 * FormData `fb` decode cannot drift apart on that rule.
 */
function decodeForScan(b64: string): string {
  const bytes = Buffer.from(b64, "base64");
  const decoded = bytes.toString("latin1");
  return bytes.toString("base64") === b64 ? decoded : `${b64}\n${decoded}`;
}

/**
 * The cassette as the scanner must read it (#175): every base64-stored body
 * decoded by `decodeForScan`. #147 and #173 store a body that is not valid
 * UTF-8 as base64, and the scanner read only that text: a key in such a request
 * or response body was written to the cassette, and the committed-cassette
 * rescan, which calls this function, passed it too.
 */
function scanView(cassette: CassetteV1): CassetteV1 {
  const decode = (b64: unknown): unknown => (typeof b64 === "string" ? decodeForScan(b64) : b64);
  let view = cassette;
  if (cassette.request.bodyEncoding === "base64") {
    view = { ...view, request: { ...view.request, body: decode(view.request.body) } };
  }
  const response = cassette.response;
  if (response.kind === "non_streaming" && response.bodyEncoding === "base64") {
    view = { ...view, response: { ...response, body: decode(response.body) as string } };
  }
  return view;
}

/**
 * How deep `scanTexts` follows JSON nested inside a string (#183). A text that
 * still parses at this depth is refused, not skipped (#275): it may hold
 * anything, so the scan fails closed there as it does on invalid JSON.
 */
const MAX_NESTED_JSON_DEPTH = 4;

/**
 * One multipart part (#243): its `Content-Disposition: form-data` parameters
 * (#247: the whole list, folded continuation lines included), any further
 * header lines, the blank line, and the value up to the next delimiter line
 * (or the end of a truncated body). CRLF or bare LF, as a hand-built body may
 * use either.
 */
const MULTIPART_PART =
  /Content-Disposition:[ \t]*form-data((?:[^\r\n]|\r?\n[ \t])*)\r?\n(?:[^\r\n]+\r?\n)*?\r?\n([\s\S]*?)(?=\r?\n--|$)/gi;

/**
 * Every field name a `Content-Disposition` parameter list gives its part
 * (#247). #245 matched only `form-data; name="..."`: the name quoted and
 * first. An unquoted `name=api_key`, a `filename` before `name`, a space
 * before the `;`, a single-quoted name, a folded header line and RFC 2231
 * `name*=utf-8''api_key` all passed, and Node's own parser reads the first two
 * as a field named `api_key`: the key was sent live and written. So split on
 * `;` outside quotes, take `name` and `name*` wherever they appear, strip a
 * double or single quote pair, and percent-decode `name*` after its
 * `charset'lang'` prefix. A `'` opens a quote only right after `=`, so an
 * apostrophe in an unquoted filename does not swallow the rest.
 *
 * A backslash inside `"…"` is read both ways (#252). RFC 7230's quoted-pair
 * makes `\"` an escaped quote, and Node 20's parser agrees, but Node 25's
 * undici reads the backslash literally: `filename="a\"; name="api_key"` is a
 * field named `api_key` to Node 25 and a filename running to the end to this
 * reader, so the key was sent live and written. The scanner only adds texts,
 * so the names from both readings are kept.
 */
function dispositionNames(params: string): string[] {
  return [...new Set([...readDispositionNames(params, true), ...readDispositionNames(params, false)])];
}

/** `dispositionNames` under one reading of a backslash inside `"…"` (#252). */
function readDispositionNames(params: string, backslashEscapes: boolean): string[] {
  const parts: string[] = [];
  let current = "";
  let quote = "";
  for (let i = 0; i < params.length; i++) {
    const c = params[i];
    if (quote) {
      if (backslashEscapes && c === "\\" && quote === '"' && i + 1 < params.length) current += c + params[++i];
      else {
        if (c === quote) quote = "";
        current += c;
      }
    } else if (c === ";") {
      parts.push(current);
      current = "";
    } else {
      if (c === '"' || (c === "'" && /=\s*$/.test(current))) quote = c;
      current += c;
    }
  }
  parts.push(current);
  const names: string[] = [];
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    if (key !== "name" && key !== "name*") continue;
    let value = part.slice(eq + 1).trim();
    const q = value[0];
    if ((q === '"' || q === "'") && value.length >= 2 && value.endsWith(q)) {
      value = value.slice(1, -1);
      if (q === '"' && backslashEscapes) value = value.replace(/\\(.)/g, "$1");
    }
    if (key === "name*") {
      const encoded = value.replace(/^[^']*'[^']*'/, "");
      try {
        value = decodeURIComponent(encoded);
      } catch {
        // A non-UTF-8 charset (`iso-8859-1''%E9`): one byte per escape.
        value = encoded.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      }
    }
    names.push(value);
  }
  return names;
}

/**
 * Every text the patterns must see in `value` (#183): its serialisation, every
 * string inside it as the string itself, and the same again for any JSON a
 * string holds (a JSON response body, each SSE `data:` payload). JSON that
 * starts somewhere the scan does not look is still read with its escapes
 * decoded (`jsonEscapesDecoded`, #286).
 *
 * Scanning only `JSON.stringify(view)` read a string field the way it is
 * escaped, not what it says. Inside a response body, an SSE frame or a raw
 * request body, `{"access_token":"..."}` serialises as `access_token\":\"...`
 * and the `key=` family allows only an optional quote before the `:`. A
 * newline before `sk-` serialises as `\nsk-`, where the leading `\b` never
 * fires. Both passed: a recorded upstream that echoed a token was written to
 * the cassette and the committed-cassette rescan reported it clean.
 */
function isFormDataRecord(v: unknown[]): boolean {
  const tag = v[0];
  const arity = tag === "s" ? 3 : tag === "f" || tag === "fb" ? 5 : 0;
  return v.length === arity && v.every((item) => typeof item === "string");
}

/**
 * `form` collects the texts that come from a form inside `value` (#256): a
 * string in form-urlencoded shape and its decoded pairs, each multipart part
 * and each FormData record, as `name=value`. Only those, plus the URL and the
 * request headers, are read by `FORM_SURFACE_PATTERNS`.
 */
function scanTexts(value: unknown, form: string[] = [], depth = 0): string[] {
  const out = [JSON.stringify(value) ?? ""];
  const visit = (v: unknown, strict = false): void => {
    if (typeof v === "string") {
      out.push(v);
      // And as it reads with its JSON escapes decoded (#286), for JSON that
      // none of the candidates below starts at. Not offered to the parse or
      // to `form`: it is text for the patterns, and the raw `v` stays beside
      // it.
      if (v.includes("\\")) {
        const decoded = jsonEscapesDecoded(v);
        if (decoded !== v) out.push(decoded);
      }
      const formShaped = isForm(v, strict);
      if (formShaped) form.push(v);
      // An SSE line ends at ANY of `\r\n`, `\r` or `\n`, the three forms
      // `captureSse` splits frames on (D-012), and an event's `data:` lines are
      // joined with `\n` (#191). Splitting on `\r?\n` alone left a CR-framed
      // event as one line starting with `event:`, so its payload was never
      // parsed, and each line of a multi-line `data` field failed to parse alone.
      const candidates = [v];
      const data: string[] = [];
      const lines = v.split(/\r\n|\r|\n/);
      for (const line of lines) {
        // Each line of a multi-line string is also a candidate (#223): an NDJSON
        // body, and a FormData body, which the recorder stores as one JSON
        // record per entry joined with `\n`. With two or more lines the whole
        // string is not JSON, so without this a record's escaped value was
        // never read as what it says.
        if (lines.length > 1) candidates.push(line);
        if (!line.startsWith("data:")) continue;
        candidates.push(line.slice(5).trim());
        data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
      }
      if (data.length > 1) candidates.push(data.join("\n"));
      // A form value is a candidate too (#280). With no `%` or `+` in `v` the
      // decoding below is skipped, because a decoded pair is then the text
      // already in `v`. That holds for every pattern and not for the JSON
      // parse: in `payload={"text":"...\nsk-..."}`, the Slack-style webhook
      // form, `v` starts with `payload=` and is never parsed, so the escape
      // hid the key, it was sent live and written, and the rescan passed it
      // (while one unrelated `+` in the body refused it). One value per `&`
      // segment and no recursion, so this stays linear in `v`; visiting each
      // value instead re-splits it at its next `=`, once per `=` in the string.
      // Only when some `=` is followed by what can start a JSON text, which is
      // the one thing the loop below does with a candidate.
      if (FORM_JSON_VALUE.test(v) && !FORM_ENCODED_CHAR.test(v)) {
        for (const [, formValue] of new URLSearchParams(v)) candidates.push(formValue);
      }
      // And the JSON after an `=` when the value does not end where
      // `URLSearchParams` ends it (#282): a pair on its own line, a raw `&`
      // inside the JSON, text after it. Whether or not `v` holds a `%` or `+`:
      // the decoding below reads `a=1\npayload={...}` as one pair as well.
      // A value both rules found is parsed once.
      if (FORM_JSON_VALUE.test(v)) for (const json of jsonAfterEquals(v)) candidates.push(json);
      for (const text of new Set(candidates)) {
        const t = text.trim();
        // A JSON string literal too (#275): a `"…"` body, an SSE `data: "…"`
        // payload, and a double-encoded body (a proxy that stringifies JSON),
        // which is one. Its escapes were never decoded, so `\nsk-…` and
        // `access_token\":\"…` were written and the rescan passed them. Its
        // parse is a string, visited one level down, so double encoding
        // unwraps through this same recursion.
        if (!(t.startsWith("{") || t.startsWith("[") || t.startsWith('"'))) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(t);
        } catch {
          continue; // Not JSON: the string itself was already pushed.
        }
        // The cap fails closed (#275). It returned silently, so a key wrapped
        // in `{inner: JSON.stringify(...)}` four times was written. Outside the
        // `try` above, so a refusal from a deeper level is not read as "not
        // JSON" on the way up.
        if (depth >= MAX_NESTED_JSON_DEPTH) {
          throw new Error(
            `cassette holds JSON nested inside strings more than ${MAX_NESTED_JSON_DEPTH} levels deep, ` +
              `which the secret scan does not read; refusing to write. Store the inner value decoded, then re-record.`,
          );
        }
        out.push(...scanTexts(parsed, form, depth + 1));
        // A key repeated in one object (#273): the parse kept only its last
        // value, and an escape hides an earlier one from the raw text
        // (`\nsk-…`), so the recorder wrote it and the rescan passed it. Since
        // #271 such a request body is stored as its text. Read every member.
        if (duplicateKey(t) !== null) out.push(...scanTexts(parseKeepingDuplicates(t), form, depth + 1));
      }
      // A form-urlencoded string is also read as what it says (#237): a URL,
      // whose query `normalizeUrl` writes form-urlencoded, and a
      // `URLSearchParams` body, stored as its `toString()`. Both encode `/` as
      // `%2F`, `+` as `%2B`, `=` as `%3D` and a space as `+`, so the `key=`
      // family stopped at the first `%` and `Bearer\s+` never matched
      // `Bearer+`: the key was written and the committed-cassette rescan passed
      // it. #183 decoded JSON escapes and never this one. Shape, not
      // content-type: the recorder does not keep the content-type fetch sets
      // for a `URLSearchParams` body, and decoding only adds texts. Without a
      // `%` or `+` each decoded pair is text `v` already holds, and its values
      // were read as JSON candidates above (#280). Each value is visited, so
      // a `Bearer`/`Basic` value or encoded JSON is read too; it is shorter than
      // `v`, so this ends.
      if (v.includes("=") && FORM_ENCODED_CHAR.test(v)) {
        for (const [name, decoded] of new URLSearchParams(v)) {
          out.push(`${name}=${decoded}`);
          if (formShaped) form.push(`${name}=${decoded}`);
          visit(decoded, !formShaped);
        }
      }
      // A multipart body is also read part by part (#243). The recorder parses
      // undici's own FormData serialization into records (#231), but a body
      // whose parse does not round-trip -- a File with an empty filename, a
      // field name holding a literal `%0A`, Node 20's parser moving string
      // fields ahead of files -- keeps its wire bytes (#235), as does every
      // hand-built multipart body. There a field reads `name="api_key"`, a
      // blank line and the value, which the `key=` family never matches: the
      // key was sent live and written. Emit `name=value` per part, by shape as
      // above; it only adds texts, and each value is shorter than `v`. Every
      // name the parameter list gives, in any spelling (#247).
      if (/form-data/i.test(v)) {
        for (const [, params, value] of v.matchAll(MULTIPART_PART)) {
          for (const name of dispositionNames(params)) {
            out.push(`${name}=${value}`);
            form.push(`${name}=${value}`);
          }
          visit(value);
        }
      }
    } else if (Array.isArray(v)) {
      // A FormData record (#223), `["s", name, value]` or
      // `["f"|"fb", name, filename, type, text]`, puts `","` between the field
      // name and its value, which the `key=` family never matches. A bare
      // 32-hex or opaque token has no prefix for any other pattern, so an
      // `api_key` field was written to the cassette. Also emit `name=value`.
      if (isFormDataRecord(v)) {
        out.push(`${v[1]}=${v[v.length - 1]}`);
        form.push(`${v[1]}=${v[v.length - 1]}`);
      }
      // An `fb` record's last field is base64 (#147): a FormData file that is
      // not valid UTF-8. Its body is `json` (one entry) or `raw` (several), never
      // `base64`, so `scanView` never decoded it, and a key in such a file was
      // sent live, written, and passed the committed-cassette rescan -- while
      // the same bytes as a Uint8Array or Blob body were refused (#229). Read it
      // as its bytes, by the rule `scanView` uses. No `name=bytes` as well: the
      // `name=base64` above already matches the `key=` family for any payload
      // of 18+ bytes, and a 24-char token is longer than that.
      if (isFormDataRecord(v) && v[0] === "fb") out.push(decodeForScan(v[4] as string));
      for (const item of v) visit(item);
    } else if (v !== null && typeof v === "object") {
      // Keys too (#238): a key was read only through `JSON.stringify`, where an
      // escape such as `\n` before `sk-` kills the leading `\b` -- the gap #183
      // closed for values. A map keyed by free text puts a credential there.
      for (const [key, item] of Object.entries(v)) {
        visit(key);
        visit(item);
      }
    }
  };
  visit(value);
  return out;
}

/**
 * `value`'s texts, and the subset `FORM_SURFACE_PATTERNS` may read (#256):
 * all of them when `value` is itself a form surface (the URL, the request
 * headers, a body declared form-urlencoded), otherwise the forms `scanTexts`
 * finds inside it.
 */
function surfaceTexts(value: unknown, isFormSurface: boolean): { all: string[]; form: string[] } {
  const form: string[] = [];
  const all = scanTexts(value, form);
  return { all, form: isFormSurface ? all : form };
}

export function assertNoLeakedSecrets(cassette: CassetteV1): void {
  const view = scanView(cassette);
  const whole = surfaceTexts(view, false);
  const form = [...whole.form];
  for (const [, part, , isFormSurface] of LEAK_LOCATIONS) if (isFormSurface(view)) form.push(...scanTexts(part(view)));
  for (const [pattern, surface] of LEAK_SCAN_CHECKS) {
    if (!(surface === "all" ? whole.all : form).some((t) => pattern.test(t))) continue;
    const found = LEAK_LOCATIONS.find(([, part, , isFormSurface]) =>
      surfaceTexts(part(view), isFormSurface(view))[surface].some((t) => pattern.test(t)),
    );
    const where = found ? ` in ${found[0]}` : "";
    const advice = found ? ` ${found[2]}, then re-record.` : " Remove it, then re-record.";
    throw new Error(
      `cassette appears to contain an unredacted secret matching ${pattern.source}${where}; ` +
        `refusing to write.${advice}`,
    );
  }
}
