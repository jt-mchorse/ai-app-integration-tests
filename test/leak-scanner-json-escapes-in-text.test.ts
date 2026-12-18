/**
 * The leak scanner reads JSON escapes decoded wherever they stand in a text
 * (#286).
 *
 * The scan parsed JSON a string holds only where it could find the JSON's
 * start: the whole string, a line, an SSE `data:` payload, a form value, the
 * text after an `=` (#280, #282). JSON after anything else stayed raw text,
 * where a line break is the two characters `\` and `n`, and a key right after
 * it has no word boundary in front. Measured on main (ebbaca5) with the
 * recorder and `scripts/scan-committed-cassettes.ts`: the issue's five rows
 * were sent live, written, and the rescan exited 0.
 *
 * Credentials are built at runtime so no key-shaped literal is committed.
 */
import { spawnSync } from "node:child_process";
import { promises as fs, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { type CassetteV1, assertNoLeakedSecrets } from "../src/cassette.js";
import { CassetteStore, createRecorderFetch } from "../src/index.js";

const KEY = "sk-ant-" + "a1B2c3D4".repeat(5);
const TOK = "Zx9".repeat(10);
const GOOGLE = "AI" + "za" + "Sy" + "aB3".repeat(11);
const BASIC = Buffer.from("user:" + "pw9".repeat(6)).toString("base64");
const NL = String.fromCharCode(10);
const TAB = String.fromCharCode(9);
const BS = String.fromCharCode(92); // one backslash
const URL_ = "https://api.example.com/v1/messages";

interface Parts {
  body?: unknown;
  requestHeaders?: Record<string, string>;
  responseBody?: string;
  responseHeaders?: Record<string, string>;
  frames?: string[];
}

function cassette(p: Parts): CassetteV1 {
  const body = p.body === undefined ? { q: 1 } : p.body;
  return {
    schema_version: "1",
    request_hash: "abc",
    request: {
      method: "POST",
      url: URL_,
      headers: p.requestHeaders ?? {},
      body,
      ...(typeof body === "string" ? { bodyEncoding: "raw" as const } : {}),
    },
    response:
      p.frames !== undefined
        ? { kind: "sse", status: 200, headers: p.responseHeaders ?? {}, frames: p.frames }
        : { kind: "non_streaming", status: 200, headers: p.responseHeaders ?? {}, body: p.responseBody ?? '{"ok":true}' },
    recorded_at: "2026-12-18T00:00:00Z",
  };
}

/** A chat request whose user message is `text`. */
const ask = (text: string): unknown => ({ model: "m", messages: [{ role: "user", content: text }] });

/** `{note: before + <escape> + secret}` as JSON text: the escape is what hides the secret. */
const noteJson = (secret: string, before = "prod key", sep = NL): string =>
  JSON.stringify({ note: before + sep + secret });

/** `value` as JSON, then that text as a JSON string, `n` times: the backslashes double each time. */
function nested(n: number, value: unknown): string {
  let text = JSON.stringify(value);
  for (let i = 0; i < n; i++) text = JSON.stringify(text);
  return text;
}

const INNER = noteJson(KEY);
const PRETTY = JSON.stringify({ note: "prod key" + NL + KEY }, null, 2);
const BENIGN = JSON.stringify({ note: "prod key" + NL + "rotated last week" });

// The issue's five rows, as the cassette the recorder would write.
const ISSUE_ROWS: Array<[string, CassetteV1]> = [
  ["request: user text `config: ` + JSON", cassette({ body: ask("config: " + INNER) })],
  ["request: user text with pretty-printed JSON pasted in", cassette({ body: ask("here is my config:" + NL + PRETTY) })],
  ["response: text/plain `upstream said <JSON> and failed`", cassette({ responseBody: `upstream said ${INNER} and failed` })],
  ["response: JSON error whose message is `400 <JSON>`", cassette({ responseBody: JSON.stringify({ error: { message: "400 " + INNER } }) })],
  ["response: SSE `data: got <JSON>`", cassette({ frames: [`data: got ${INNER}${NL}${NL}`] })],
];

// The wider matrix. Every row here was accepted on main.
const REFUSE: Array<[string, CassetteV1]> = [
  ...ISSUE_ROWS,
  ["request: JSON after a tab", cassette({ body: ask("row 7" + TAB + INNER) })],
  ["request: JSON in single quotes", cassette({ body: ask(`curl -d '${INNER}' ${URL_}`) })],
  ["request: JSONP wrapping", cassette({ body: ask(`callback(${INNER});`) })],
  ["request: JSON after a sentence, in a raw text body", cassette({ body: "the upstream returned " + INNER })],
  ["request: an object key holding text and JSON", cassette({ body: { ["note " + INNER]: 1 } })],
  ["request: a header value holding text and JSON", cassette({ requestHeaders: { "x-debug-context": "ctx " + INNER } })],
  ["response: a header value holding text and JSON", cassette({ responseHeaders: { "x-upstream-error": "400 " + INNER } })],
  ["response: an SSE id: field", cassette({ frames: [`id: ${INNER}${NL}data: {"ok":true}${NL}${NL}`] })],
  ["response: an SSE comment line", cassette({ frames: [`: keepalive ${INNER}${NL}${NL}`] })],
  ["response: NDJSON lines with a trailing comma", cassette({ responseBody: `{"a":1},${NL}${INNER},${NL}{"b":2},` })],
  ["response: a log line with a typed-out \\n, no JSON at all", cassette({ responseBody: `stderr: export failed${BS}n${KEY}` })],
  // One row per escape that ends in a word character.
  ["escape \\t before the key", cassette({ responseBody: "got " + noteJson(KEY, "k", TAB) })],
  ["escape \\r before the key", cassette({ responseBody: "got " + noteJson(KEY, "k", String.fromCharCode(13)) })],
  ["escape \\b before the key", cassette({ responseBody: "got " + noteJson(KEY, "k", String.fromCharCode(8)) })],
  ["escape \\f before the key", cassette({ responseBody: "got " + noteJson(KEY, "k", String.fromCharCode(12)) })],
  ["escape \\u001f before the key", cassette({ responseBody: "got " + noteJson(KEY, "k", String.fromCharCode(0x1f)) })],
  ["escape \\u000A (upper-case hex) before the key", cassette({ responseBody: `got {"note":"k${BS}u000A${KEY}"}` })],
  ["the key's own first letter written as \\u0073", cassette({ responseBody: `got {"note":"k ${BS}u0073${KEY.slice(1)}"}` })],
  // The other prefix patterns, and the name rule.
  ["Bearer after an escaped line break", cassette({ responseBody: "got " + noteJson("Bearer " + TOK, "Authorization") })],
  ["a Google key after an escaped line break", cassette({ responseBody: "got " + noteJson(GOOGLE) })],
  ["Basic after an escaped line break", cassette({ responseBody: "got " + noteJson("Basic " + BASIC, "Authorization") })],
  ["an access_token in JSON nested once, after text", cassette({ responseBody: "ctx " + nested(1, { access_token: TOK }) })],
  ["a userinfo URL with escaped slashes", cassette({ responseBody: `got {"dsn":"https:${BS}/${BS}/svc:${TOK}@db.example.com${BS}/x"}` })],
  // Deeper nesting doubles the backslashes; one pass reads any run.
  ["the key in JSON nested once, after text", cassette({ responseBody: "got " + nested(1, { note: "k" + NL + KEY }) })],
  ["the key in JSON nested 2 times, after text", cassette({ responseBody: "got " + nested(2, { note: "k" + NL + KEY }) })],
  ["the key in JSON nested 6 times, after text (past the parse's cap of 4)", cassette({ responseBody: "got " + nested(6, { note: "k" + NL + KEY }) })],
  // Large inputs. No timing assertion: these only have to finish.
  ["the key after 100000 escaped line breaks", cassette({ responseBody: "got " + JSON.stringify({ note: NL.repeat(100_000) + KEY }) })],
  ["the key after an escape at the end of a run of 200001 backslashes", cassette({ responseBody: "got " + BS.repeat(200_001) + "n" + KEY })],
];

// Neighbours that were already refused on main.
const CONTROLS: Array<[string, CassetteV1]> = [
  ["request: user text `payload=` + JSON (#282)", cassette({ body: ask("payload=" + INNER) })],
  ["response: the body is the JSON itself", cassette({ responseBody: INNER })],
  ["response: SSE whose data: payload is the JSON itself", cassette({ frames: [`data: ${INNER}${NL}${NL}`] })],
  ["the key after a real space in a sentence", cassette({ responseBody: `upstream said ${KEY} and failed` })],
  ["the key after an escaped backslash, where the raw text already has a boundary", cassette({ responseBody: `got {"path":"C:${BS}${BS}${KEY}"}` })],
];

/** The message the scanner throws for `c`, which quotes the pattern that matched. */
function refusal(c: CassetteV1): string {
  try {
    assertNoLeakedSecrets(c);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected a refusal");
}

// Ordinary text with backslashes in it that has to stay accepted.
const ALLOW: Array<[string, CassetteV1]> = [
  ["the issue's rows with nothing secret: config: + JSON", cassette({ body: ask("config: " + BENIGN) })],
  ["the issue's rows with nothing secret: text/plain sentence", cassette({ responseBody: `upstream said ${BENIGN} and failed` })],
  ["the issue's rows with nothing secret: SSE data: got", cassette({ frames: [`data: got ${BENIGN}${NL}${NL}`] })],
  ["benign JSON nested 6 times after text", cassette({ responseBody: "got " + nested(6, { note: "a" + NL + "b" }) })],
  ["Windows paths", cassette({ body: ask(`open C:${BS}Users${BS}nina${BS}notes${BS}todo.txt and C:${BS}new${BS}table${BS}bin${BS}report.txt`) })],
  ["a Windows path inside JSON after text", cassette({ responseBody: "saved " + JSON.stringify({ path: `C:${BS}new${BS}table${BS}file.txt` }) })],
  ["regex source", cassette({ body: ask(`const re = /${BS}bkey${BS}b${BS}s*=${BS}s*${BS}d+${BS}n/; const t = /${BS}t+${BS}/${BS}u0041/u;`) })],
  ["LaTeX", cassette({ body: ask(`${BS}frac{a}{b} ${BS}times ${BS}beta + ${BS}nabla ${BS}theta - ${BS}rho ${BS}begin{align} x ${BS}${BS} y ${BS}end{align}`) })],
  ["source code with escapes in string literals", cassette({ responseBody: `console.log("a${BS}tb${BS}n"); printf("%s${BS}r${BS}n", key); s = "say ${BS}"hi${BS}""` })],
  ["a short sk- word after an escaped line break", cassette({ responseBody: `got {"note":"see${BS}nsk-learn docs"}` })],
  ["the word Bearer after an escaped line break", cassette({ responseBody: `got {"note":"the${BS}nBearer of bad news"}` })],
  ["an accepted name after escaped quotes: cache_key", cassette({ responseBody: "ctx " + nested(1, { cache_key: TOK }) })],
  ["a \\u escape with fewer than four hex digits", cassette({ responseBody: `bad escape ${BS}u12 and ${BS}uzzzz and ${BS}u` })],
  ["a backslash at the very end", cassette({ responseBody: `trailing ${BS}` })],
  // The refusal message quotes the pattern's source, which is full of `\b`
  // and `\s`. A test that asserts on it, or an agent that echoes it, puts
  // that message into a recorded body.
  // Each message is taken from a refusal main already made, so this table
  // loads against the unfixed scanner too.
  ["the scanner's own refusal message for an sk- key", cassette({ responseBody: refusal(cassette({ responseBody: "key " + KEY })) })],
  ["the scanner's own refusal message for a Bearer token", cassette({ body: ask(refusal(cassette({ responseBody: "Authorization: Bearer " + TOK }))) })],
  ["the scanner's own refusal message for a Google key", cassette({ responseBody: refusal(cassette({ responseBody: "key " + GOOGLE })) })],
  ["the scanner's own refusal message for Basic", cassette({ responseBody: refusal(cassette({ responseBody: "Authorization: Basic " + BASIC })) })],
  ["the scanner's own refusal message for an access_token", cassette({ responseBody: JSON.stringify({ error: refusal(cassette({ responseBody: JSON.stringify({ access_token: TOK }) })) }) })],
  // Large inputs. No timing assertion: these only have to finish.
  ["a run of 200000 backslashes that ends in no escape", cassette({ responseBody: "x" + BS.repeat(200_000) + "z" })],
  ["a run of 200000 backslashes at the end of the text", cassette({ responseBody: "x" + BS.repeat(200_000) })],
  ["a run of 200000 backslashes and an unfinished \\u", cassette({ responseBody: BS.repeat(200_000) + "u00" })],
  ["100000 escaped line breaks", cassette({ responseBody: "got " + JSON.stringify({ note: ("line" + NL).repeat(100_000) }) })],
  ["100000 \\u escapes", cassette({ responseBody: (BS + "u0041").repeat(100_000) })],
  ["100000 backslashes that each end in no escape", cassette({ responseBody: (BS + "d ").repeat(100_000) })],
  ["50000 runs of growing then repeating length", cassette({ responseBody: Array.from({ length: 50_000 }, (_, i) => BS.repeat((i % 7) + 1) + "x").join("") })],
];

describe("assertNoLeakedSecrets reads JSON escapes decoded wherever they stand (#286)", () => {
  for (const [name, c] of REFUSE) {
    it(`refuses: ${name}`, () => {
      expect(() => assertNoLeakedSecrets(c)).toThrow(/unredacted secret/);
    });
  }
  for (const [name, c] of CONTROLS) {
    it(`control, refuses: ${name}`, () => {
      expect(() => assertNoLeakedSecrets(c)).toThrow(/unredacted secret/);
    });
  }
  for (const [name, c] of ALLOW) {
    it(`accepts: ${name}`, () => {
      expect(() => assertNoLeakedSecrets(c)).not.toThrow();
    });
  }

  it("names where the secret is", () => {
    expect(() => assertNoLeakedSecrets(ISSUE_ROWS[0][1])).toThrow(/in the request body/);
    expect(() => assertNoLeakedSecrets(ISSUE_ROWS[2][1])).toThrow(/in the response;/);
    expect(() => assertNoLeakedSecrets(ISSUE_ROWS[4][1])).toThrow(/in the response;/);
  });

  it("does not count the decoded view toward the nesting cap", () => {
    // Text and then JSON nested 6 times: nothing here is parsed, so the cap
    // of 4 is not what refuses it.
    const c = cassette({ responseBody: "got " + nested(6, { note: "k" + NL + KEY }) });
    expect(() => assertNoLeakedSecrets(c)).not.toThrow(/levels deep/);
    expect(() => assertNoLeakedSecrets(c)).toThrow(/unredacted secret/);
  });
});

describe("the recorder refuses an escaped credential in JSON embedded in text (#286)", () => {
  const HOSTS = new Set(["api.example.com"]);
  let dir: string;
  let calls: number;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "aiit-jsonesc-"));
    calls = 0;
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function record(body: unknown, respond: () => Response = () => new Response('{"ok":true}', { status: 200 })): Promise<unknown> {
    const upstream = (async () => {
      calls += 1;
      return respond();
    }) as typeof fetch;
    const rec = createRecorderFetch({ upstream, store: new CassetteStore({ dir }), hosts: HOSTS });
    try {
      const res = await rec(URL_, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      await res.text();
      return null;
    } catch (err) {
      return err;
    }
  }

  const plain = (text: string) => () => new Response(text, { status: 502, headers: { "content-type": "text/plain" } });
  const json = (value: unknown) => () =>
    new Response(JSON.stringify(value), { status: 400, headers: { "content-type": "application/json" } });
  const sse = (text: string) => () => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });

  for (const [name, text] of [
    ["user text `config: ` + JSON", "config: " + INNER],
    ["user text with pretty-printed JSON pasted in", "here is my config:" + NL + PRETTY],
  ]) {
    it(`refuses a request with ${name} before the live call and writes nothing`, async () => {
      expect(String(await record(ask(text)))).toMatch(/unredacted secret/);
      expect(calls).toBe(0);
      expect(await fs.readdir(dir)).toEqual([]);
    });
  }

  for (const [name, respond] of [
    ["text/plain `upstream said <JSON> and failed`", plain(`upstream said ${INNER} and failed`)],
    ["a JSON error whose message is `400 <JSON>`", json({ error: { message: "400 " + INNER } })],
    ["SSE `data: got <JSON>`", sse(`data: got ${INNER}${NL}${NL}`)],
  ] as Array<[string, () => Response]>) {
    it(`refuses a response that is ${name} and writes nothing`, async () => {
      expect(String(await record(ask("hi"), respond))).toMatch(/unredacted secret/);
      expect(calls).toBe(1);
      expect(await fs.readdir(dir)).toEqual([]);
    });
  }

  it("control: refuses the #282 shape, user text `payload=` + JSON, before the live call", async () => {
    expect(String(await record(ask("payload=" + INNER)))).toMatch(/unredacted secret/);
    expect(calls).toBe(0);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("control: refuses a response whose body is the JSON itself", async () => {
    expect(String(await record(ask("hi"), json({ note: "prod key" + NL + KEY })))).toMatch(/unredacted secret/);
    expect(calls).toBe(1);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("control: records the same five shapes with nothing secret in them", async () => {
    expect(await record(ask("config: " + BENIGN))).toBeNull();
    expect(await record(ask("here is my config:" + NL + JSON.stringify({ note: "a" + NL + "b" }, null, 2)))).toBeNull();
    expect(await record(ask("one"), plain(`upstream said ${BENIGN} and failed`))).toBeNull();
    expect(await record(ask("two"), json({ error: { message: "400 " + BENIGN } }))).toBeNull();
    expect(await record(ask("three"), sse(`data: got ${BENIGN}${NL}${NL}`))).toBeNull();
    expect(calls).toBe(5);
    expect(await fs.readdir(dir)).toHaveLength(5);
  });

  it("control: records ordinary backslash text", async () => {
    expect(await record(ask(`open C:${BS}new${BS}table${BS}file.txt, match /${BS}bkey${BS}b/, typeset ${BS}frac{a}{b}`))).toBeNull();
    expect(calls).toBe(1);
    expect(await fs.readdir(dir)).toHaveLength(1);
  });
});

describe("scan-committed-cassettes refuses an escaped credential in JSON embedded in text (#286)", () => {
  const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
  const SCRIPT = path.join(REPO_ROOT, "scripts", "scan-committed-cassettes.ts");
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  function scan(files: Record<string, CassetteV1>) {
    const d = mkdtempSync(path.join(os.tmpdir(), "aiit-jsonesc-scan-"));
    dirs.push(d);
    for (const [name, c] of Object.entries(files)) writeFileSync(path.join(d, name), JSON.stringify(c, null, 2));
    return spawnSync("npx", ["tsx", SCRIPT, d], { cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000 });
  }

  it("refuses the issue's five rows, naming each file", () => {
    const files = Object.fromEntries(ISSUE_ROWS.map(([, c], i) => [`row-${i + 1}.json`, c]));
    const r = scan(files);
    expect(r.status).toBe(1);
    for (const f of Object.keys(files)) expect(r.stderr).toContain(f);
    expect(r.stderr).toContain("5 of 5 cassette(s)");
  }, 120_000);

  it("control: passes the same shapes with nothing secret, and ordinary backslash text", () => {
    const r = scan({
      "config.json": cassette({ body: ask("config: " + BENIGN) }),
      "plain.json": cassette({ responseBody: `upstream said ${BENIGN} and failed` }),
      "sse.json": cassette({ frames: [`data: got ${BENIGN}${NL}${NL}`] }),
      "paths.json": cassette({ body: ask(`open C:${BS}new${BS}table${BS}file.txt and match /${BS}bkey${BS}b/`) }),
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("no leaked secrets found in 4 cassette(s)");
  }, 120_000);
});
