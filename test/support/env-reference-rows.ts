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

/** A row of the #296 table: what follows a long reference, read on three trees. */
export interface FallbackRow {
  readonly label: string;
  readonly text: string;
  /** Measured on dcc2945, the parent of #293's fix: the long reference was itself the match. */
  readonly parent: Verdict;
  /** Measured on d68290e, #293's fix as merged (#295). */
  readonly merged295: Verdict;
  /** What the scanner must say now, on every surface. */
  readonly expect: Verdict;
}

const fallbackRow = (label: string, text: string, parent: Verdict, merged295: Verdict, expect: Verdict): FallbackRow => ({
  label,
  text,
  parent,
  merged295,
  expect,
});

/** 32 characters, so the reference alone was a match before #293. */
const A = `${P}.AZURE_OPENAI_API_KEY`;
const B = `${P}.OPENAI_API_KEY_FALLBACK`;
const K = `"${OPAQUE_HEX}"`;

/**
 * The old-versus-new table of #296. #293's fix exempted a long reference
 * unless one of two listed things followed it, so a hard-coded key behind
 * anything unlisted was recorded where the parent commit had refused it. The
 * `parent` and `merged295` columns were measured with `assertNoLeakedSecrets`
 * on those two commits over the six `SURFACES`; every row read the same on all
 * six. A row whose `merged295` differs from `expect` is the regression.
 */
export const FALLBACK_ROWS: ReadonlyArray<FallbackRow> = [
  // The table in the issue, in its order.
  fallbackRow("|| \"key\" (refused by #293 as well)", `apiKey: ${A} || ${K}`, "refuse", "refuse", "refuse"),
  fallbackRow("?.trim() || \"key\"", `apiKey: ${A}?.trim() || ${K}`, "refuse", "record", "refuse"),
  fallbackRow("! || \"key\"", `apiKey: ${A}! || ${K}`, "refuse", "record", "refuse"),
  fallbackRow("as string || \"key\"", `apiKey: ${A} as string || ${K}`, "refuse", "record", "refuse"),
  fallbackRow("|| '' || \"key\"", `apiKey: ${A} || '' || ${K}`, "refuse", "record", "refuse"),
  fallbackRow("|| process.env[\"NAME\"] || \"key\"", `apiKey: ${A} || ${P}["LEGACY_KEY"] || ${K}`, "refuse", "record", "refuse"),
  fallbackRow("|| config.key || \"key\"", `apiKey: ${A} || config.key || ${K}`, "refuse", "record", "refuse"),
  fallbackRow("+ \"key\"", `apiKey: ${A} + ${K}`, "refuse", "record", "refuse"),
  fallbackRow("?? (ternary holding \"key\")", `apiKey: ${A} ?? (${P}.NODE_ENV === "test" ? ${K} : undefined)`, "refuse", "record", "refuse"),
  fallbackRow("||, a comment line, \"key\"", `apiKey: ${A} ||\n  // local dev\n  ${K}`, "refuse", "record", "refuse"),
  fallbackRow("control: x || \"key\", never caught on its own", `apiKey: x || ${K}`, "record", "record", "record"),
  // Their neighbours: more of an expression follows the reference, so it is not the whole value.
  fallbackRow("?.trim()?.toLowerCase() || \"key\"", `apiKey: ${A}?.trim()?.toLowerCase() || ${K}`, "refuse", "record", "refuse"),
  fallbackRow("?.trim() ?? \"key\"", `apiKey: ${A}?.trim() ?? ${K}`, "refuse", "record", "refuse"),
  fallbackRow("! ?? \"key\"", `apiKey: ${A}! ?? ${K}`, "refuse", "record", "refuse"),
  fallbackRow("as string ?? \"key\"", `apiKey: ${A} as string ?? ${K}`, "refuse", "record", "refuse"),
  fallbackRow("?.trim() || \"\"", `apiKey: ${A}?.trim() || ""`, "refuse", "record", "refuse"),
  fallbackRow("|| \"\" || \"key\"", `apiKey: ${A} || "" || ${K}`, "refuse", "record", "refuse"),
  fallbackRow("|| \"\" + \"key\"", `apiKey: ${A} || "" + ${K}`, "refuse", "record", "refuse"),
  fallbackRow("|| reference || config.key || \"key\"", `apiKey: ${A} || ${B} || config.key || ${K}`, "refuse", "record", "refuse"),
  fallbackRow("|| reference + \"key\"", `apiKey: ${A} || ${B} + ${K}`, "refuse", "record", "refuse"),
  fallbackRow("|| reference?.trim() || \"key\"", `apiKey: ${A} || ${B}?.trim() || ${K}`, "refuse", "record", "refuse"),
  fallbackRow("|| undefined || \"key\"", `apiKey: ${A} || undefined || ${K}`, "refuse", "record", "refuse"),
  fallbackRow("&& \"key\"", `apiKey: ${A} && ${K}`, "refuse", "record", "refuse"),
  fallbackRow("? ternary : \"key\"", `apiKey: ${A} ? ${A} : ${K}`, "refuse", "refuse", "refuse"),
  fallbackRow("+ \"\" + \"key\"", `apiKey: ${A} + "" + ${K}`, "refuse", "record", "refuse"),
  fallbackRow("?.replace(pattern, \"key\")", `apiKey: ${A}?.replace("x", ${K})`, "refuse", "record", "refuse"),
  fallbackRow("?.concat(\"key\")", `apiKey: ${A}?.concat(${K})`, "refuse", "record", "refuse"),
  fallbackRow("?.[0] || \"key\"", `apiKey: ${A}?.[0] || ${K}`, "refuse", "record", "refuse"),
  fallbackRow("|| a 24-character quoted literal", `apiKey: ${A} || "${OPAQUE_HEX.slice(0, 24)}"`, "refuse", "refuse", "refuse"),
  fallbackRow("||, a block comment, \"key\"", `apiKey: ${A} || /* local dev */ ${K}`, "refuse", "record", "refuse"),
  fallbackRow("a block comment, then || \"key\"", `apiKey: ${A} /* local dev */ || ${K}`, "refuse", "record", "refuse"),
  fallbackRow("newline, then || \"key\" (operator-first style)", `apiKey: ${A}\n    || ${K}`, "refuse", "refuse", "refuse"),
  fallbackRow("newline, then ?? \"key\"", `apiKey: ${A}\n    ?? ${K}`, "refuse", "refuse", "refuse"),
  fallbackRow("CRLF, then || \"key\"", `apiKey: ${A}\r\n    || ${K}`, "refuse", "refuse", "refuse"),
  fallbackRow("|| reference, newline, then || \"key\"", `apiKey: ${A} || ${B}\n    || ${K}`, "refuse", "refuse", "refuse"),
  fallbackRow("a word after the reference", `apiKey: ${A} is read at startup`, "refuse", "record", "refuse"),
  fallbackRow("a table cell bar after the reference", `apiKey: ${A} | ${K}`, "refuse", "record", "refuse"),
  fallbackRow("< after the reference", `apiKey: ${A}</code> ${K}`, "refuse", "record", "refuse"),
  // The reference is the whole value: each end the rule names, and each suffix before an end.
  fallbackRow("end of text", `apiKey: ${A}`, "refuse", "record", "record"),
  fallbackRow("newline, then another line", `apiKey: ${A}\nbaseURL: "https://example.test"`, "refuse", "record", "record"),
  fallbackRow("CRLF, then another line", `apiKey: ${A}\r\nbaseURL: "https://example.test"`, "refuse", "record", "record"),
  fallbackRow("comma", `apiKey: ${A}, timeout: 30`, "refuse", "record", "record"),
  fallbackRow("semicolon", `const apiKey = ${A}; run()`, "refuse", "record", "record"),
  fallbackRow("closing parenthesis", `configure(apiKey = ${A})`, "refuse", "record", "record"),
  fallbackRow("closing brace after a space", `{ apiKey: ${A} }`, "refuse", "record", "record"),
  fallbackRow("closing bracket", `[apiKey = ${A}]`, "refuse", "record", "record"),
  fallbackRow("closing double quote", `"apiKey": "${A}" in the config`, "refuse", "record", "record"),
  fallbackRow("closing single quote", `apiKey: '${A}' in the config`, "refuse", "record", "record"),
  fallbackRow("closing backtick", `\`apiKey: ${A}\` in the config`, "refuse", "record", "record"),
  fallbackRow("// comment", `apiKey: ${A} // set in .env.local`, "refuse", "record", "record"),
  fallbackRow("/* comment */", `apiKey: ${A} /* set in .env.local */`, "refuse", "record", "record"),
  fallbackRow("/* comment */ and a comma", `apiKey: ${A} /* set in .env.local */, timeout: 30`, "refuse", "record", "record"),
  fallbackRow("?.trim() and the end", `apiKey: ${A}?.trim()`, "refuse", "record", "record"),
  fallbackRow("?.trim(), and a comma", `apiKey: ${A}?.trim(),`, "refuse", "record", "record"),
  fallbackRow("?.trim()?.toLowerCase() and a brace", `{ apiKey: ${A}?.trim()?.toLowerCase() }`, "refuse", "record", "record"),
  fallbackRow("! and a semicolon", `const apiKey = ${A}!;`, "refuse", "record", "record"),
  fallbackRow("?.trim()! and a comma", `apiKey: ${A}?.trim()!,`, "refuse", "record", "record"),
  fallbackRow("as string and a comma", `apiKey: ${A} as string,`, "refuse", "record", "record"),
  fallbackRow("! as string and a brace", `{ apiKey: ${A}! as string }`, "refuse", "record", "record"),
  fallbackRow("|| reference?.trim() and a comma", `apiKey: ${A} || ${B}?.trim(),`, "refuse", "record", "record"),
  fallbackRow("|| \"\" and a comma", `apiKey: ${A} || "",`, "refuse", "record", "record"),
  fallbackRow("?? '' and a brace", `{ apiKey: ${A} ?? '' }`, "refuse", "record", "record"),
  fallbackRow("|| \"\" || reference", `apiKey: ${A} || "" || ${B}`, "refuse", "record", "record"),
  fallbackRow("|| a 23-character quoted literal", `apiKey: ${A} || "${OPAQUE_HEX.slice(0, 23)}"`, "refuse", "record", "record"),
  fallbackRow("||, newline, reference", `apiKey: ${A} ||\n    ${B},`, "refuse", "record", "record"),
  fallbackRow("newline, then || reference (operator-first style)", `apiKey: ${A}\n    || ${B},`, "refuse", "record", "record"),
  fallbackRow("newline, then ?? \"\" and a comma", `apiKey: ${A}\n    ?? "",`, "refuse", "record", "record"),
];

/** The two accessors of #297: the variable name is a double-quoted argument. */
export const ACCESSORS: ReadonlyArray<{ readonly name: string; readonly ref: (variable: string) => string }> = [
  { name: ".NET", ref: (v) => `${["Environment", "GetEnvironmentVariable"].join(".")}("${v}")` },
  { name: "Swift", ref: (v) => `${["ProcessInfo", "processInfo", "environment"].join(".")}["${v}"]` },
];

export interface AccessorRow {
  readonly accessor: string;
  readonly label: string;
  readonly text: string;
  /** Measured on 2b92db7, the parent of #297's fix. */
  readonly main: Verdict;
  readonly expect: Verdict;
}

/**
 * Every row of the #296 table that holds a long reference, read again with a
 * .NET or Swift accessor where `process.env.NAME` stood (#297). The verdict
 * must be the one in `FALLBACK_ROWS`: the accessor is one more spelling of a
 * reference under the same whole-value rule, not a rule of its own. On
 * 2b92db7 every one of these rows was refused on all six `SURFACES`, because
 * the accessor's own name is a run of 34 or 35 value characters.
 */
export const ACCESSOR_ROWS: ReadonlyArray<AccessorRow> = ACCESSORS.flatMap((accessor) =>
  FALLBACK_ROWS.filter((r) => r.text.includes(A)).map((r) => ({
    accessor: accessor.name,
    label: r.label,
    text: r.text.split(B).join(accessor.ref("OPENAI_API_KEY_FALLBACK")).split(A).join(accessor.ref("AZURE_OPENAI_API_KEY")),
    main: "refuse" as const,
    expect: r.expect,
  })),
);

const NET = ACCESSORS[0].ref;
const SWIFT = ACCESSORS[1].ref;
const accessorRow = (label: string, text: string, main: Verdict, expect: Verdict): AccessorRow => ({
  accessor: "issue",
  label,
  text,
  main,
  expect,
});

/** The rows of issue #297 and the shapes of the accessor itself. `main` was measured on 2b92db7. */
export const ACCESSOR_SHAPE_ROWS: ReadonlyArray<AccessorRow> = [
  // The five rows of the issue, in its order.
  accessorRow(".NET, end of text", `apiKey: ${NET("ANTHROPIC_API_KEY")}`, "refuse", "record"),
  accessorRow(
    ".NET, the ChatClient constructor line",
    `ChatClient client = new(model: "gpt-4o", apiKey: ${NET("OPENAI_API_KEY")});`,
    "refuse",
    "record",
  ),
  accessorRow("Swift, let", `let apiKey = ${SWIFT("ANTHROPIC_API_KEY")}`, "refuse", "record"),
  accessorRow("control: System.getenv", `apiKey: System.getenv("ANTHROPIC_API_KEY")`, "record", "record"),
  accessorRow("control: os.environ.get", `api_key=os.environ.get("ANTHROPIC_API_KEY")`, "record", "record"),
  // The idioms of the two languages around the accessor.
  accessorRow(".NET, ?? \"\"", `var apiKey = ${NET("ANTHROPIC_API_KEY")} ?? "";`, "refuse", "record"),
  accessorRow(".NET, null-forgiving !", `string apiKey = ${NET("ANTHROPIC_API_KEY")}!;`, "refuse", "record"),
  accessorRow("Swift, ?? \"\"", `let apiKey = ${SWIFT("ANTHROPIC_API_KEY")} ?? ""`, "refuse", "record"),
  accessorRow("Swift, force unwrap", `let apiKey = ${SWIFT("ANTHROPIC_API_KEY")}!`, "refuse", "record"),
  accessorRow("Swift, in a call", `Client(apiKey: ${SWIFT("ANTHROPIC_API_KEY")})`, "refuse", "record"),
  accessorRow("lower-case variable name", `apiKey: ${NET("anthropic_api_key")}`, "refuse", "record"),
  accessorRow("process.env.NAME || .NET accessor", `apiKey: ${A} || ${NET("ANTHROPIC_API_KEY")}`, "refuse", "record"),
  // A fallback literal after it.
  accessorRow(".NET, ?? \"key\"", `var apiKey = ${NET("ANTHROPIC_API_KEY")} ?? ${K};`, "refuse", "refuse"),
  accessorRow(".NET, ! ?? \"key\"", `var apiKey = ${NET("ANTHROPIC_API_KEY")}! ?? ${K};`, "refuse", "refuse"),
  accessorRow("Swift, ?? \"key\"", `let apiKey = ${SWIFT("ANTHROPIC_API_KEY")} ?? ${K}`, "refuse", "refuse"),
  accessorRow("Swift, ! + \"key\"", `let apiKey = ${SWIFT("ANTHROPIC_API_KEY")}! + ${K}`, "refuse", "refuse"),
  accessorRow("Swift, ?? \"\" ?? \"key\"", `let apiKey = ${SWIFT("ANTHROPIC_API_KEY")} ?? "" ?? ${K}`, "refuse", "refuse"),
  // Not the accessor with one quoted identifier inside: nothing is exempt.
  accessorRow(".NET, the key as the argument", `apiKey: ${NET(OPAQUE_HEX)}`, "refuse", "refuse"),
  accessorRow("Swift, the key as the subscript", `apiKey: ${SWIFT(OPAQUE_HEX)}`, "refuse", "refuse"),
  accessorRow(".NET, a second argument", `apiKey: ${NET("ANTHROPIC_API_KEY").slice(0, -1)}, EnvironmentVariableTarget.Machine)`, "refuse", "refuse"),
  accessorRow(".NET, a second argument holding the key", `apiKey: ${NET("ANTHROPIC_API_KEY").slice(0, -1)}, ${K})`, "refuse", "refuse"),
  accessorRow(".NET, an unquoted argument", `apiKey: ${NET("X").replace('"X"', "name")}`, "refuse", "refuse"),
  accessorRow(".NET, a single-quoted argument", `apiKey: ${NET("X").replace('"X"', "'ANTHROPIC_API_KEY'")}`, "refuse", "refuse"),
  accessorRow(".NET, an empty argument", `apiKey: ${NET("")}`, "refuse", "refuse"),
  accessorRow(".NET, a space inside the parentheses", `apiKey: ${NET("X").replace('"X"', ' "ANTHROPIC_API_KEY" ')}`, "refuse", "refuse"),
  accessorRow(".NET, no closing parenthesis", `apiKey: ${NET("ANTHROPIC_API_KEY").slice(0, -1)}`, "refuse", "refuse"),
  accessorRow(".NET, a member after the call", `apiKey: ${NET("ANTHROPIC_API_KEY")}.Trim()`, "refuse", "refuse"),
  accessorRow(".NET, the key joined to the call", `apiKey: ${NET("ANTHROPIC_API_KEY")}${OPAQUE_HEX}`, "refuse", "refuse"),
  accessorRow("Swift, an unquoted subscript", `apiKey: ${SWIFT("X").replace('"X"', "name")}`, "refuse", "refuse"),
  accessorRow("Swift, no subscript", `apiKey: ${SWIFT("X").replace('["X"]', "")}`, "refuse", "refuse"),
  accessorRow("Swift, a member after the subscript", `apiKey: ${SWIFT("ANTHROPIC_API_KEY")}.${OPAQUE_HEX}`, "refuse", "refuse"),
  accessorRow("one character before the accessor", `apiKey: x${NET("ANTHROPIC_API_KEY")}`, "refuse", "refuse"),
  accessorRow("System. before the accessor", `apiKey: System.${NET("ANTHROPIC_API_KEY")}`, "refuse", "refuse"),
];

/** A variable name long enough that a dotted path holding it is a 24+ character run. */
export const LONG_VARIABLE = "ANTHROPIC_API_KEY_FROM_VAULT";

/**
 * Every spelling of an environment read the scanner's comment names, with the
 * verdict of `apiKey: <spelling>` when `NAME` is `LONG_VARIABLE` (#297).
 * `reference` and `unmatched` record, `refused` is refused. The list in the
 * JSDoc above `NOT_ONLY_AN_ENV_REFERENCE` in `src/cassette.ts` is compared
 * with this one, line for line.
 */
export const SPELLINGS: ReadonlyArray<readonly ["reference" | "unmatched" | "refused", string]> = [
  ["reference", `${P}.NAME`],
  ["reference", `${M}.NAME`],
  ["reference", NET("NAME")],
  ["reference", SWIFT("NAME")],
  ["unmatched", `${P}["NAME"]`],
  ["unmatched", `Deno.env.get("NAME")`],
  ["unmatched", `os.environ["NAME"]`],
  ["unmatched", `os.environ.get("NAME")`],
  ["unmatched", `os.getenv("NAME")`],
  ["unmatched", `System.getenv("NAME")`],
  ["unmatched", `ENV["NAME"]`],
  ["unmatched", "${NAME}"],
  ["unmatched", "$NAME"],
  ["refused", "Bun.env.NAME"],
  ["refused", `globalThis.${P}.NAME`],
  ["refused", `System.${NET("NAME")}`],
  ["refused", "settings.NAME"],
  ["refused", "env.NAME"],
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
