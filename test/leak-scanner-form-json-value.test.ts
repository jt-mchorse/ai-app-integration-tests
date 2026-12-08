/**
 * The leak scanner reads JSON held in a plain `name={json}` form value (#280).
 *
 * `scanTexts` read a form-urlencoded value as its own text only when the form
 * string held a `%` or a `+`, on the reasoning that otherwise "the decoding is
 * the string itself". True for the patterns, not for the JSON parse: the whole
 * string starts with `payload=`, so the JSON in the value was never parsed and
 * a credential behind a JSON escape stayed hidden. Measured on main (b16a7b1)
 * with the recorder and `scripts/scan-committed-cassettes.ts`: rows A and B
 * below were sent live, written, and the rescan exited 0, while the same body
 * with one unrelated `+` or `%20` in it, or the same JSON as the whole body,
 * was refused before the live call.
 *
 * `payload=<json>` is the Slack-style webhook form. It needs a hand-built
 * string body: `URLSearchParams` percent-encodes the JSON, which was caught.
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
    recorded_at: "2026-12-07T00:00:00Z",
  };
}

/** `base` as JSON, inside `{inner: <JSON text>}` `n` times. */
function wrapped(n: number, base: unknown): string {
  let v = base;
  for (let i = 0; i < n; i++) v = { inner: JSON.stringify(v) };
  return JSON.stringify(v);
}

// The issue's two bodies. `JSON.stringify` writes the newline as the two
// characters `\n`, which is what hides `sk-` from the leading `\b`.
const KEY_JSON = JSON.stringify({ text: "deploy failed" + NL + KEY });
const TOKEN_JSON = JSON.stringify({ context: JSON.stringify({ access_token: TOK }) });
const A = `payload=${KEY_JSON}`;
const B = `payload=${TOKEN_JSON}`;

// Every row here was accepted on main: no `%` and no `+` anywhere in the string.
const REFUSE: Array<[string, CassetteV1]> = [
  ["A: payload={json}, sk- after an escaped newline", cassette(A, undefined, FORM)],
  ["B: payload={json} holding a JSON string with an access_token", cassette(B, undefined, FORM)],
  ["A with no content-type recorded", cassette(A)],
  ["the JSON in a later pair", cassette(`channel=general&${A}`, undefined, FORM)],
  ["the JSON in an earlier pair", cassette(`${A}&channel=general`, undefined, FORM)],
  ["a JSON string literal as the value", cassette(`note=${JSON.stringify("see" + NL + KEY)}`, undefined, FORM)],
  ["a JSON array as the value", cassette(`items=${JSON.stringify(["see" + NL + KEY])}`, undefined, FORM)],
  ["a space between the = and the JSON", cassette(`payload= ${KEY_JSON}`, undefined, FORM)],
  ["an empty name", cassette(`=${KEY_JSON}`, undefined, FORM)],
  ["a raw line break in another value", cassette(`note=line one${NL}line two&${A}`, undefined, FORM)],
  ["the form echoed in a response body", cassette('{"q":1}', A)],
  ["the form held in a JSON field", cassette({ form: A })],
  ["a repeated key inside the value", cassette(`payload={"note":"see\\n${KEY}","note":"ok"}`, undefined, FORM)],
];

// The neighbours the issue measured as refused on main.
const CONTROLS: Array<[string, CassetteV1]> = [
  ["A': A plus an unrelated pair with a +", cassette(`channel=a+b&${A}`, undefined, FORM)],
  ["B': B plus an unrelated pair with %20", cassette(`note=a%20b&${B}`, undefined, FORM)],
  ["C: B's JSON as the whole body", cassette(TOKEN_JSON, undefined, FORM)],
  ["A built by URLSearchParams", cassette(new URLSearchParams({ payload: KEY_JSON }).toString(), undefined, FORM)],
  ["the key in the value as plain text", cassette(`note=see ${KEY}`, undefined, FORM)],
];

// Ordinary `=`-carrying traffic that has to stay accepted.
const ALLOW: Array<[string, CassetteV1]> = [
  ["payload={json} with nothing secret", cassette('payload={"text":"deploy failed"}', undefined, FORM)],
  ["a JSON string value with nothing secret", cassette('note="quoted" words', undefined, FORM)],
  ["a value that starts like JSON and is not", cassette("filter={status:open&sort=[newest", undefined, FORM)],
  ["plain pairs", cassette("grant_type=client_credentials&scope=read", undefined, FORM)],
  [
    // #256: a logprobs `token` field is not a form field. The sentence is not a
    // form (its first name holds a space and a `:`), so the JSON after its `=`
    // is parsed here and must not be read as a form surface.
    "a response sentence holding = and then a logprobs token of 32 dashes",
    cassette('{"q":1}', `the first choice: data=${JSON.stringify({ token: "-".repeat(32), logprob: -0.1 })}`),
  ],
  ["benign JSON wrapped 2 times in a value", cassette(`payload=${wrapped(2, { e: "hello" })}`, undefined, FORM)],
  ["padded base64 strings in a JSON array", cassette(null, JSON.stringify(["cm93IDEgb2YgZGF0YQ==", "cm93IDI="]))],
  [
    // One long text with an `=` on every line. Visiting each value again, the
    // neighbouring fix, re-splits the remainder once per `=` and overflowed
    // the stack on this row (RangeError), refusing an ordinary response.
    "8000 lines of assignments in a response",
    cassette(null, Array.from({ length: 8000 }, (_, i) => `x_${i} = ${i}`).join(NL)),
  ],
];

describe("assertNoLeakedSecrets reads JSON in a plain form value (#280)", () => {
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
    expect(() => assertNoLeakedSecrets(cassette(A, undefined, FORM))).toThrow(/in the request body/);
  });

  it("counts a form value's JSON toward the nesting cap, which fails closed", () => {
    // The value's own parse is one level, so three wraps reach the cap of 4.
    const c = cassette(`payload=${wrapped(3, { e: JSON.stringify({ x: "hello" }) })}`, undefined, FORM);
    expect(() => assertNoLeakedSecrets(c)).toThrow(/nested inside strings more than 4 levels deep/);
  });
});

describe("the recorder refuses a credential in a plain form value's JSON (#280)", () => {
  const HOSTS = new Set(["hooks.example.com"]);
  let dir: string;
  let calls: number;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "aiit-formjson-"));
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
    ["A", A],
    ["B", B],
  ]) {
    it(`refuses row ${name} before the live call and writes nothing`, async () => {
      expect(String(await record(body))).toMatch(/unredacted secret/);
      expect(calls).toBe(0);
      expect(await fs.readdir(dir)).toEqual([]);
    });
  }

  it("control: refuses A' (an unrelated + in the body) before the live call", async () => {
    expect(String(await record(`channel=a+b&${A}`))).toMatch(/unredacted secret/);
    expect(calls).toBe(0);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("control: records a payload={json} body with nothing secret", async () => {
    expect(await record('payload={"text":"deploy failed"}')).toBeNull();
    expect(calls).toBe(1);
    expect(await fs.readdir(dir)).toHaveLength(1);
  });
});

describe("scan-committed-cassettes refuses a credential in a plain form value's JSON (#280)", () => {
  const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
  const SCRIPT = path.join(REPO_ROOT, "scripts", "scan-committed-cassettes.ts");
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  function scan(files: Record<string, CassetteV1>) {
    const d = mkdtempSync(path.join(os.tmpdir(), "aiit-formjson-scan-"));
    dirs.push(d);
    for (const [name, c] of Object.entries(files)) writeFileSync(path.join(d, name), JSON.stringify(c, null, 2));
    return spawnSync("npx", ["tsx", SCRIPT, d], { cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000 });
  }

  it("refuses rows A and B, naming each file", () => {
    const r = scan({ "a.json": cassette(A, undefined, FORM), "b.json": cassette(B, undefined, FORM) });
    expect(r.status).toBe(1);
    for (const f of ["a.json", "b.json"]) expect(r.stderr).toContain(f);
    expect(r.stderr).toContain("2 of 2 cassette(s)");
  }, 120_000);

  it("control: passes a payload={json} cassette with nothing secret", () => {
    const r = scan({ "benign.json": cassette('payload={"text":"deploy failed"}', undefined, FORM) });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("no leaked secrets found in 1 cassette(s)");
  }, 120_000);
});
