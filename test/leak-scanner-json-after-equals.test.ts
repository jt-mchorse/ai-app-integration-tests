/**
 * The leak scanner reads the JSON that starts after an `=`, wherever the JSON
 * ends (#282).
 *
 * #280 offered a form value to the JSON parse only when it was exactly what
 * `URLSearchParams` returns for a pair. Measured on main (c770011) with the
 * recorder and `scripts/scan-committed-cassettes.ts`: rows L and AMP below,
 * and the same two with CRLF lines or a pair after the JSON, were sent live,
 * written, and the rescan exited 0.
 *
 * - L is one pair per line, the `text/plain` form encoding. `URLSearchParams`
 *   reads it as a single pair whose value starts with `1`, and the per-line
 *   candidates start with `payload=`.
 * - AMP has a raw `&` inside the JSON. `URLSearchParams` cuts the value there
 *   and neither half parses.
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
const NL = String.fromCharCode(10);
const CRLF = String.fromCharCode(13, 10);
const FORM = "application/x-www-form-urlencoded";

function cassette(body: unknown, responseBody = '{"ok":true}', contentType?: string): CassetteV1 {
  return {
    schema_version: "1",
    request_hash: "abc",
    request: {
      method: "POST",
      url: "https://hooks.example.com/services/T0/B0",
      headers: contentType === undefined ? {} : { "content-type": contentType },
      body,
      ...(typeof body === "string" ? { bodyEncoding: "raw" as const } : {}),
    },
    response: { kind: "non_streaming", status: 200, headers: {}, body: responseBody },
    recorded_at: "2026-12-09T00:00:00Z",
  };
}

/** `base` as JSON, inside `{inner: <JSON text>}` `n` times. */
function wrapped(n: number, base: unknown): string {
  let v = base;
  for (let i = 0; i < n; i++) v = { inner: JSON.stringify(v) };
  return JSON.stringify(v);
}

// `JSON.stringify` writes the newline as the two characters `\n`, which is
// what hides `sk-` from the leading `\b`.
const keyJson = (text: string): string => JSON.stringify({ text: text + NL + KEY });
const KEY_JSON = keyJson("deploy failed");
const AMP_JSON = keyJson("a & b");
const TOKEN_JSON = JSON.stringify({ context: JSON.stringify({ access_token: TOK }) });
const L = `a=1${NL}payload=${KEY_JSON}`;
const AMP = `payload=${AMP_JSON}`;

// Every row here was accepted on main.
const REFUSE: Array<[string, CassetteV1]> = [
  ["L: one pair per line, the JSON on the second line", cassette(L, undefined, FORM)],
  ["AMP: a raw & inside the JSON", cassette(AMP, undefined, FORM)],
  ["L with text/plain", cassette(L, undefined, "text/plain")],
  ["L with no content-type recorded", cassette(L)],
  ["L with CRLF line ends", cassette(`a=1${CRLF}payload=${KEY_JSON}${CRLF}`, undefined, FORM)],
  ["L with the JSON on the first line", cassette(`payload=${KEY_JSON}${NL}a=1`, undefined, FORM)],
  ["L with the JSON on a middle line", cassette(`a=1${NL}payload=${KEY_JSON}${NL}b=2`, undefined, FORM)],
  ["L holding a JSON string with an access_token", cassette(`a=1${NL}payload=${TOKEN_JSON}`, undefined, FORM)],
  ["AMP followed by another pair", cassette(`${AMP}&channel=general`, undefined, FORM)],
  ["AMP after another pair", cassette(`channel=general&${AMP}`, undefined, FORM)],
  ["AMP on its own line", cassette(`a=1${NL}${AMP}`, undefined, FORM)],
  ["two & inside the JSON", cassette(`payload=${keyJson("a & b & c")}`, undefined, FORM)],
  ["a raw & inside a JSON string literal", cassette(`note=${JSON.stringify("a & b" + NL + KEY)}`, undefined, FORM)],
  ["a raw & inside a JSON array", cassette(`items=${JSON.stringify(["a & b" + NL + KEY])}`, undefined, FORM)],
  ["a space between the = and the JSON", cassette(`payload= ${AMP_JSON}`, undefined, FORM)],
  ["text after the JSON on its line", cassette(`a=1${NL}payload=${KEY_JSON} trailing words`, undefined, FORM)],
  ["a % in an earlier pair of AMP", cassette(`note=a%20b&${AMP}`, undefined, FORM)],
  ["L echoed in a response body", cassette('{"q":1}', L)],
  ["AMP held in a JSON field", cassette({ form: AMP })],
  ["a repeated key inside AMP's JSON", cassette(`payload={"note":"a & b\\n${KEY}","note":"ok"}`, undefined, FORM)],
  ["a brace inside a string before the key", cassette(`payload=${keyJson("a & } b")}`, undefined, FORM)],
  ["an escaped quote inside a string before the key", cassette(`payload=${keyJson('a & "b"')}`, undefined, FORM)],
];

// Neighbours that were already refused on main.
const CONTROLS: Array<[string, CassetteV1]> = [
  ["#280's A: payload={json} as the whole body", cassette(`payload=${KEY_JSON}`, undefined, FORM)],
  ["L with a + in the first pair", cassette(`a=x+y${NL}payload=${KEY_JSON}`, undefined, FORM)],
  ["AMP's JSON as the whole body", cassette(AMP_JSON, undefined, FORM)],
  ["the key on its own line as plain text", cassette(`a=1${NL}note=see ${KEY}`, undefined, FORM)],
];

// Ordinary `=`-carrying text that has to stay accepted.
const ALLOW: Array<[string, CassetteV1]> = [
  ["L with nothing secret", cassette(`a=1${NL}payload={"text":"deploy failed"}`, undefined, FORM)],
  ["AMP with nothing secret", cassette('payload={"text":"a & b"}&channel=general', undefined, FORM)],
  ["a value that starts like JSON and never closes", cassette(`filter={"status":"open"${NL}sort=["newest"`)],
  ["source code in a response", cassette(null, `const a = { b: 1, c: [2, 3] };${NL}let s = "it's = here";${NL}if (a == {}) x = [`)],
  ["a config file in a response", cassette(null, `name = "service"${NL}ports = [8080, 8081]${NL}labels = {"tier": "web"}`)],
  ["an HTML attribute in a response", cassette(null, '<a href="https://example.com/a?b=1&c=2" class="x">link</a>')],
  [
    // #256: a logprobs `token` field is not a form field, also when the JSON
    // holding it is followed by more text.
    "a response sentence holding = and then a logprobs token of 32 dashes, then more text",
    cassette('{"q":1}', `the first choice: data=${JSON.stringify({ token: "-".repeat(32), logprob: -0.1 })} & so on`),
  ],
  ["benign JSON wrapped 2 times after an = on its own line", cassette(`a=1${NL}payload=${wrapped(2, { e: "a & b" })}`)],
  ["padded base64 strings in a JSON array", cassette(null, JSON.stringify(["cm93IDEgb2YgZGF0YQ==", "cm93IDI="]))],
  [
    // #280's row: visiting each value again overflowed the stack here.
    "8000 lines of assignments in a response",
    cassette(null, Array.from({ length: 8000 }, (_, i) => `x_${i} = ${i}`).join(NL)),
  ],
  [
    // One JSON value per line: 8000 candidates, each parsed once.
    "8000 lines of name = \"value\" in a response",
    cassette(null, Array.from({ length: 8000 }, (_, i) => `name_${i} = "value ${i}"`).join(NL)),
  ],
  [
    // Each `=` opens a bracket that is never closed.
    "8000 lines of x = { in a response",
    cassette(null, Array.from({ length: 8000 }, (_, i) => `x_${i} = {"a": ${i},`).join(NL)),
  ],
  ["20000 nested =[ on one line", cassette(null, "=[".repeat(20000) + "]".repeat(20000))],
];

describe("assertNoLeakedSecrets reads the JSON after an = wherever it ends (#282)", () => {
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

  it("names the request body as where the secret is", () => {
    expect(() => assertNoLeakedSecrets(cassette(L, undefined, FORM))).toThrow(/in the request body/);
    expect(() => assertNoLeakedSecrets(cassette(AMP, undefined, FORM))).toThrow(/in the request body/);
  });

  it("counts the JSON after an = toward the nesting cap, which fails closed", () => {
    // The value's own parse is one level, so three wraps reach the cap of 4.
    const c = cassette(`a=1${NL}payload=${wrapped(3, { e: JSON.stringify({ x: "a & b" }) })}`, undefined, FORM);
    expect(() => assertNoLeakedSecrets(c)).toThrow(/nested inside strings more than 4 levels deep/);
  });
});

describe("the recorder refuses a credential in the JSON after an = (#282)", () => {
  const HOSTS = new Set(["hooks.example.com"]);
  let dir: string;
  let calls: number;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "aiit-jsoneq-"));
    calls = 0;
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function record(body: string): Promise<unknown> {
    const upstream = (async () => {
      calls += 1;
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const rec = createRecorderFetch({ upstream, store: new CassetteStore({ dir }), hosts: HOSTS });
    try {
      const res = await rec("https://hooks.example.com/services/T0/B0", {
        method: "POST",
        headers: { "content-type": FORM },
        body,
      });
      await res.text();
      return null;
    } catch (err) {
      return err;
    }
  }

  for (const [name, body] of [
    ["L", L],
    ["AMP", AMP],
    ["AMP followed by another pair", `${AMP}&channel=general`],
  ]) {
    it(`refuses row ${name} before the live call and writes nothing`, async () => {
      expect(String(await record(body))).toMatch(/unredacted secret/);
      expect(calls).toBe(0);
      expect(await fs.readdir(dir)).toEqual([]);
    });
  }

  it("control: refuses #280's row A before the live call", async () => {
    expect(String(await record(`payload=${KEY_JSON}`))).toMatch(/unredacted secret/);
    expect(calls).toBe(0);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("control: records rows L and AMP with nothing secret in them", async () => {
    expect(await record(`a=1${NL}payload={"text":"deploy failed"}`)).toBeNull();
    expect(await record('payload={"text":"a & b"}')).toBeNull();
    expect(calls).toBe(2);
    expect(await fs.readdir(dir)).toHaveLength(2);
  });
});

describe("scan-committed-cassettes refuses a credential in the JSON after an = (#282)", () => {
  const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
  const SCRIPT = path.join(REPO_ROOT, "scripts", "scan-committed-cassettes.ts");
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  function scan(files: Record<string, CassetteV1>) {
    const d = mkdtempSync(path.join(os.tmpdir(), "aiit-jsoneq-scan-"));
    dirs.push(d);
    for (const [name, c] of Object.entries(files)) writeFileSync(path.join(d, name), JSON.stringify(c, null, 2));
    return spawnSync("npx", ["tsx", SCRIPT, d], { cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000 });
  }

  it("refuses rows L and AMP, naming each file", () => {
    const r = scan({ "l.json": cassette(L, undefined, FORM), "amp.json": cassette(AMP, undefined, FORM) });
    expect(r.status).toBe(1);
    for (const f of ["l.json", "amp.json"]) expect(r.stderr).toContain(f);
    expect(r.stderr).toContain("2 of 2 cassette(s)");
  }, 120_000);

  it("control: passes rows L and AMP with nothing secret in them", () => {
    const r = scan({
      "l.json": cassette(`a=1${NL}payload={"text":"deploy failed"}`, undefined, FORM),
      "amp.json": cassette('payload={"text":"a & b"}', undefined, FORM),
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("no leaked secrets found in 2 cassette(s)");
  }, 120_000);
});
