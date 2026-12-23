/**
 * The variant table for #293: what stands where a credential value would be,
 * after a credential name, and whether the leak scanner must record or refuse
 * it. One module so `test/leak-scanner-env-reference.test.ts` and a matrix
 * printed against two source trees read the same rows.
 *
 * Every value is built from parts at run time, so no credential-shaped literal
 * is committed here. None has an `sk-`, `Bearer`, `AIza` or `Basic` prefix:
 * only the name rule can refuse it, which is the rule under test.
 */
import type { CassetteV1 } from "../../src/cassette.js";

export type Verdict = "record" | "refuse";

export interface Row {
  /** `reference`: an environment reference and nothing else. `unmatched`: a
   *  spelling the rule never matched. `secret`: a real-looking value. `path`:
   *  another identifier path, which shape cannot tell from an opaque token. */
  readonly cls: "reference" | "unmatched" | "secret" | "path";
  readonly label: string;
  readonly text: string;
  readonly expect: Verdict;
  /** The name is a credential name on the form surfaces only (#256). */
  readonly formOnly?: boolean;
}

const P = ["process", "env"].join(".");
const M = ["import", "meta", "env"].join(".");
const REF = `${P}.SOME_SERVICE_CREDENTIAL`;
const META_REF = `${M}.VITE_SERVICE_CREDENTIAL`;

/** 32 hex characters: the shape of an Azure OpenAI key. */
export const OPAQUE_HEX = ["0f1e2d3c", "4b5a6978", "8796a5b4", "c3d2e1f0"].join("");
/** A dashed vendor-style key with no prefix any other rule knows. */
const OPAQUE_DASHED = ["zq", "live", "api03", "Qm9k", "x7Rt2LpW8nVc4HsJ6dFg"].join("-");
/** 40 base64 characters with `+`, `/` and `=`. */
const OPAQUE_BASE64 = ["wJalrXUtnFEMI", "K7MDENG", "bPxRfiCYEXAMPLEKEY"].join("/").replace("K7", "+7") + "=";

/** Every spelling of a credential name the scanner's four name rules know. */
export const NAMES: ReadonlyArray<readonly [string, boolean]> = [
  ["api_key", false],
  ["api-key", false],
  ["apikey", false],
  ["apiKey", false],
  ["api_token", false],
  ["api_secret", false],
  ["access_token", false],
  ["access_key", false],
  ["auth_token", false],
  ["subscription_key", false],
  ["client_secret", false],
  ["refresh_token", false],
  ["id_token", false],
  ["subject_token", false],
  ["actor_token", false],
  ["private_token", false],
  ["session_token", false],
  ["security_token", false],
  ["secret_key", false],
  ["password", false],
  ["client_assertion", false],
  ["key", false],
  ["secret", false],
  // The camelCase join (#251).
  ["openaiApiKey", false],
  ["userAccessToken", false],
  ["dbPassword", false],
  // Form surfaces only (#256).
  ["token", true],
  ["assertion", true],
  ["lastAssertion", true],
];

/** The values swept under every name: two references, four secrets. */
const NAME_SWEEP: ReadonlyArray<readonly [Row["cls"], string, string, Verdict]> = [
  ["reference", "process.env.NAME", REF, "record"],
  ["reference", "import.meta.env.NAME", META_REF, "record"],
  ["secret", "plain opaque value", OPAQUE_HEX, "refuse"],
  ["secret", "process.env. + dashed key", `${P}.${OPAQUE_DASHED}`, "refuse"],
  ["secret", "process.env.NAME. + key", `${REF}.${OPAQUE_HEX}`, "refuse"],
  ["secret", "process.env. + base64", `${P}.${OPAQUE_BASE64}`, "refuse"],
];

export const NAME_ROWS: ReadonlyArray<Row> = NAMES.flatMap(([name, formOnly]) =>
  NAME_SWEEP.map(([cls, label, value, expect]) => ({
    cls,
    label: `${name}: ${label}`,
    text: `${name}: ${value}`,
    expect,
    formOnly,
  })),
);

const row = (cls: Row["cls"], label: string, text: string, expect: Verdict): Row => ({ cls, label, text, expect });

/** Shapes around one name: how a reference is written, and what must not pass as one. */
export const SHAPE_ROWS: ReadonlyArray<Row> = [
  // References, and nothing else in the run of value characters.
  row("reference", "the SDK constructor line", `const client = new Anthropic({ apiKey: ${P}.ANTHROPIC_API_KEY });`, "record"),
  row("reference", "object member, trailing comma", `password: ${P}.DATABASE_PASSWORD,`, "record"),
  row("reference", "assignment, =", `api_key=${P}.ANTHROPIC_API_KEY`, "record"),
  row("reference", "JSON-quoted name and value", `"api_key": "${P}.ANTHROPIC_API_KEY"`, "record"),
  row("reference", "single-quoted value", `apiKey: '${P}.ANTHROPIC_API_KEY'`, "record"),
  row("reference", "TypeScript non-null !", `apiKey: ${P}.ANTHROPIC_API_KEY!,`, "record"),
  row("reference", "as string", `apiKey: ${P}.ANTHROPIC_API_KEY as string`, "record"),
  row("reference", "import.meta.env", `apiKey: ${M}.VITE_ANTHROPIC_KEY`, "record"),
  row("reference", "lower-case variable name", `apiKey: ${P}.anthropic_api_key_value`, "record"),
  row("reference", "|| another reference", `apiKey: ${P}.ANTHROPIC_API_KEY || ${P}.CLAUDE_API_KEY_FALLBACK`, "record"),
  row("reference", "?? a short reference", `apiKey: ${P}.ANTHROPIC_API_KEY ?? ${P}.KEY`, "record"),
  row("reference", '|| ""', `apiKey: ${P}.ANTHROPIC_API_KEY || ""`, "record"),
  row("reference", "?? a short literal", `apiKey: ${P}.ANTHROPIC_API_KEY ?? "changeme"`, "record"),
  row("reference", "bare key name", `key = ${P}.ENCRYPTION_KEY_BASE64;`, "record"),
  row("reference", "bare secret name", `secret: ${P}.WEBHOOK_SIGNING_SECRET`, "record"),
  row("reference", "camelCase name", `openaiApiKey: ${P}.OPENAI_API_KEY_PROD`, "record"),
  // Spellings the rule never matched: a bracket, quote or `$` ends the run early.
  row("unmatched", "short process.env.NAME (under 24)", `apiKey: ${P}.API_KEY`, "record"),
  row("unmatched", 'process.env["NAME"]', `apiKey: ${P}["ANTHROPIC_API_KEY"]`, "record"),
  row("unmatched", 'Deno.env.get("NAME")', `apiKey: Deno.env.get("ANTHROPIC_API_KEY")`, "record"),
  row("unmatched", 'os.environ["NAME"]', `api_key=os.environ["ANTHROPIC_API_KEY"]`, "record"),
  row("unmatched", 'os.environ.get("NAME")', `api_key=os.environ.get("ANTHROPIC_API_KEY")`, "record"),
  row("unmatched", 'os.getenv("NAME")', `api_key=os.getenv("ANTHROPIC_API_KEY")`, "record"),
  row("unmatched", 'ENV["NAME"]', `api_key: ENV["ANTHROPIC_API_KEY"]`, "record"),
  row("unmatched", "${NAME}", "api_key=${ANTHROPIC_API_KEY_FROM_VAULT}", "record"),
  row("unmatched", "$NAME", "api_key=$ANTHROPIC_API_KEY_FROM_VAULT", "record"),
  // Real-looking values that start with, end with or contain a reference.
  row("secret", "plain opaque value", `apiKey: ${OPAQUE_HEX}`, "refuse"),
  row("secret", "process.env. + dashed key", `apiKey: ${P}.${OPAQUE_DASHED}`, "refuse"),
  row("secret", "process.env.NAME. + key", `apiKey: ${P}.ANTHROPIC_API_KEY.${OPAQUE_DASHED}`, "refuse"),
  row("secret", "process.env.NAME- + key", `apiKey: ${P}.ANTHROPIC_API_KEY-${OPAQUE_HEX}`, "refuse"),
  row("secret", "process.env.NAME= + key", `apiKey: ${P}.ANTHROPIC_API_KEY=${OPAQUE_HEX}`, "refuse"),
  row("secret", "process.env.NAME/ + key", `apiKey: ${P}.ANTHROPIC_API_KEY/${OPAQUE_HEX}`, "refuse"),
  row("secret", "process.env.NAME~ + key", `apiKey: ${P}.ANTHROPIC_API_KEY~${OPAQUE_HEX}`, "refuse"),
  row("secret", "process.env. + base64", `apiKey: ${P}.${OPAQUE_BASE64}`, "refuse"),
  row("secret", "import.meta.env. + base64", `apiKey: ${M}.${OPAQUE_BASE64}`, "refuse"),
  row("secret", "key + .process.env.NAME", `apiKey: ${OPAQUE_HEX}.${P}.ANTHROPIC_API_KEY`, "refuse"),
  row("secret", "one character before the reference", `apiKey: x${P}.ANTHROPIC_API_KEY_VALUE`, "refuse"),
  row("secret", "name starting with a digit", `apiKey: ${P}.0${OPAQUE_HEX}`, "refuse"),
  row("secret", "two dots before the name", `apiKey: ${P}..ANTHROPIC_API_KEY_VALUE`, "refuse"),
  row("secret", "no dot before the name", `apiKey: ${P}ANTHROPIC_API_KEY_VALUE_X`, "refuse"),
  row("secret", "process_env, not process.env", `apiKey: process_env.ANTHROPIC_API_KEY_VALUE`, "refuse"),
  row("secret", "a trailing dot in the run", `apiKey: ${P}.ANTHROPIC_API_KEY.`, "refuse"),
  row("secret", "a member after the name", `apiKey: ${P}.ANTHROPIC_API_KEY.trim()`, "refuse"),
  // A long reference with a hard-coded fallback: refused before because of the
  // reference's length, and the fallback is the real value.
  row("secret", '|| "key"', `apiKey: ${P}.ANTHROPIC_API_KEY || "${OPAQUE_HEX}"`, "refuse"),
  row("secret", "?? 'key'", `apiKey: ${P}.ANTHROPIC_API_KEY ?? '${OPAQUE_HEX}'`, "refuse"),
  row("secret", "|| `key`", `apiKey: ${P}.ANTHROPIC_API_KEY || \`${OPAQUE_HEX}\``, "refuse"),
  row("secret", "|| unquoted key", `apiKey: ${P}.ANTHROPIC_API_KEY || ${OPAQUE_DASHED}`, "refuse"),
  row("secret", '||("key"), no spaces', `apiKey: ${P}.ANTHROPIC_API_KEY||("${OPAQUE_HEX}")`, "refuse"),
  row("secret", '|| short reference || "key"', `apiKey: ${P}.ANTHROPIC_API_KEY || ${P}.KEY || "${OPAQUE_HEX}"`, "refuse"),
  row("secret", '|| long reference ?? "key"', `apiKey: ${P}.ANTHROPIC_API_KEY || ${M}.VITE_ANTHROPIC_KEY ?? "${OPAQUE_HEX}"`, "refuse"),
  // Another identifier path: not an environment reference, still refused (out of scope).
  row("path", "settings.NAME", `api_key=settings.ANTHROPIC_API_KEY_VALUE`, "refuse"),
  row("path", "env.NAME (no process.)", `apiKey: env.ANTHROPIC_API_KEY_FOR_WORKERS`, "refuse"),
];

function cassette(over: {
  url?: string;
  headers?: Record<string, string>;
  body?: unknown;
  bodyEncoding?: "json" | "raw";
  response?: CassetteV1["response"];
}): CassetteV1 {
  return {
    schema_version: "1",
    request_hash: "0".repeat(32),
    request: {
      method: "POST",
      url: over.url ?? "https://api.anthropic.com/v1/messages",
      headers: over.headers ?? {},
      body: over.body ?? null,
      ...(over.bodyEncoding ? { bodyEncoding: over.bodyEncoding } : {}),
    },
    response: over.response ?? { kind: "non_streaming", status: 200, headers: {}, body: "{}" },
    recorded_at: "2026-12-23T00:00:00Z",
  } as CassetteV1;
}

/** A non-streaming Messages API response whose assistant text is `text`. */
export function messageBody(text: string): string {
  return JSON.stringify({
    id: "msg_1",
    type: "message",
    role: "assistant",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
  });
}

/** One SSE frame carrying `text` as a text delta. */
export function sseFrame(text: string): string {
  const data = JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
  return `event: content_block_delta\ndata: ${data}\n\n`;
}

/**
 * Where the text sits in the cassette. `form` says whether the bare
 * `token` / `assertion` names are credential names there (#256).
 */
export const SURFACES: ReadonlyArray<{
  readonly name: string;
  readonly form: boolean;
  readonly build: (text: string) => CassetteV1;
}> = [
  {
    name: "request body (JSON)",
    form: false,
    build: (t) => cassette({ body: { messages: [{ role: "user", content: t }] }, bodyEncoding: "json" }),
  },
  { name: "request body (raw text)", form: false, build: (t) => cassette({ body: t, bodyEncoding: "raw" }) },
  {
    name: "response body",
    form: false,
    build: (t) => cassette({ response: { kind: "non_streaming", status: 200, headers: {}, body: messageBody(t) } }),
  },
  {
    name: "response body (JSON-escaped twice)",
    form: false,
    build: (t) =>
      cassette({
        response: {
          kind: "non_streaming",
          status: 200,
          headers: {},
          body: messageBody(JSON.stringify({ file: "client.ts", source: t })),
        },
      }),
  },
  { name: "header value", form: true, build: (t) => cassette({ headers: { "x-note": t } }) },
  {
    name: "SSE frame",
    form: false,
    build: (t) =>
      cassette({ response: { kind: "sse", status: 200, headers: {}, frames: [sseFrame("Here: "), sseFrame(t)] } }),
  },
];
