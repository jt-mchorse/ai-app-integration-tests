/**
 * An environment-variable reference after a credential name is not a
 * credential (#293).
 *
 * The value class of the `key=`-family rules holds `.` and `_`, so
 * `apiKey: process.env.ANTHROPIC_API_KEY` (the constructor line of the
 * JavaScript SDK's README) was read as a 29-character credential. A response
 * quoting it was refused after the live call, on main ae3ceae, and so was a
 * prompt quoting it. The Python spelling recorded only because `(` and `"`
 * end the run of value characters.
 *
 * The rule now: a value is not a credential when the WHOLE value is
 * `process.env.NAME` or `import.meta.env.NAME` (alone, or joined by `||` /
 * `??` to further references or to quoted literals under 24 characters),
 * optionally followed by `!`, `?.method()` or `as Type`, and then the value
 * ENDS: the end of the text, a newline, `,` `;` `)` `}` `]`, a closing quote
 * or backtick, or a `//` comment (#296). The character class is unchanged, so a
 * value that starts with, ends with or contains a reference is still refused,
 * and so is a reference with anything else after it. #293's first version
 * listed what must not follow instead, and `FALLBACK_ROWS` is the table of
 * what that let through, with the parent commit's verdict beside each row.
 *
 * The rows live in `test/support/env-reference-rows.ts`. Against main ae3ceae
 * every `reference` row is refused on every surface where its name is a
 * credential name, and every other row reads as it does here: the `unmatched`,
 * `secret` and `path` rows are controls that pin what the change must not move.
 */
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LEAK_SCAN_CHECKS, assertNoLeakedSecrets } from "../src/cassette.js";
import { CassetteStore, createRecorderFetch, createReplayerFetch } from "../src/index.js";
import {
  FALLBACK_ROWS,
  NAME_ROWS,
  NAMES,
  OPAQUE_HEX,
  type Row,
  SHAPE_ROWS,
  SURFACES,
  type Verdict,
  messageBody,
  sseFrame,
} from "./support/env-reference-rows.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = path.join(REPO_ROOT, "scripts", "scan-committed-cassettes.ts");
const HOSTS = new Set(["api.anthropic.com"]);
const API = "https://api.anthropic.com/v1/messages";
const ENV = ["process", "env"].join(".");
const SDK_LINE = `const client = new Anthropic({ apiKey: ${ENV}.ANTHROPIC_API_KEY });`;
const HARD_CODED = `const client = new Anthropic({ apiKey: "${OPAQUE_HEX}" });`;

function verdict(text: string, surface: (typeof SURFACES)[number]): Verdict {
  try {
    assertNoLeakedSecrets(surface.build(text));
    return "record";
  } catch (e) {
    // Any other error is a broken row, not a refusal.
    if (!/unredacted secret/.test((e as Error).message)) throw e;
    return "refuse";
  }
}

/** What each surface must say for `row`: a form-only name is a name on the form surfaces alone. */
function expected(row: Row): Record<string, Verdict> {
  return Object.fromEntries(SURFACES.map((s) => [s.name, row.formOnly && !s.form ? "record" : row.expect]));
}

function measured(row: Pick<Row, "text">): Record<string, Verdict> {
  return Object.fromEntries(SURFACES.map((s) => [s.name, verdict(row.text, s)]));
}

describe("the shapes of a reference, on every surface (#293)", () => {
  it.each(SHAPE_ROWS.map((r) => [r.cls, r.label, r] as const))("%s: %s", (_cls, _label, row) => {
    expect(measured(row)).toEqual(expected(row));
  });
});

describe("every credential name the rules know, on every surface (#293)", () => {
  it.each(NAME_ROWS.map((r) => [r.cls, r.label, r] as const))("%s: %s", (_cls, _label, row) => {
    expect(measured(row)).toEqual(expected(row));
  });

  it("a form-only name is still refused where it is a name, and a reference is not", () => {
    const formNames = NAMES.filter(([, formOnly]) => formOnly).map(([name]) => name);
    expect(formNames.length).toBeGreaterThan(0);
    for (const name of formNames.filter((n) => n === n.toLowerCase())) {
      const withQuery = (value: string) => {
        const c = SURFACES[0].build("x");
        return { ...c, request: { ...c.request, url: `${API}?${name}=${value}` } };
      };
      const formBody = (value: string) => SURFACES[1].build(`grant_type=x&${name}=${value}`);
      for (const build of [withQuery, formBody]) {
        expect(() => assertNoLeakedSecrets(build(OPAQUE_HEX)), name).toThrow(/unredacted secret/);
        expect(() => assertNoLeakedSecrets(build(`${ENV}.${OPAQUE_HEX}-x`)), name).toThrow(/unredacted secret/);
        expect(() => assertNoLeakedSecrets(build(`${ENV}.SOME_SERVICE_CREDENTIAL`)), name).not.toThrow();
      }
    }
  });
});

describe("the change is to the value, not to the list of rules (#293)", () => {
  it("the scanner still runs ten rules, and the four name rules share one value", () => {
    expect(LEAK_SCAN_CHECKS).toHaveLength(10);
    const tails = LEAK_SCAN_CHECKS.map(([p]) => p.source)
      .filter((s) => s.includes("{24,}"))
      .map((s) => s.slice(s.indexOf(`["']?\\s*[=:]`)));
    expect(tails).toHaveLength(4);
    expect(new Set(tails).size).toBe(1);
  });

  it("a long chain of references is read to its end", () => {
    const chain = `apiKey: ${`${ENV}.ANTHROPIC_API_KEY || `.repeat(2000)}`;
    for (const surface of SURFACES) {
      expect(verdict(`${chain}${ENV}.LAST`, surface), surface.name).toBe("record");
      expect(verdict(`${chain}"${OPAQUE_HEX}"`, surface), surface.name).toBe("refuse");
    }
  });
});

describe("what follows a long reference: the parent commit's verdict beside the new one (#296)", () => {
  const everywhere = (v: Verdict) => Object.fromEntries(SURFACES.map((s) => [s.name, v]));

  it.each(FALLBACK_ROWS.map((r) => [r.parent, r.merged295, r.expect, r.label, r] as const))(
    "parent %s, #295 %s, now %s: %s",
    (_parent, _merged, _expect, _label, row) => {
      expect(measured(row)).toEqual(everywhere(row.expect));
    },
  );

  it("nothing the parent commit refused is recorded now unless the reference is the whole value", () => {
    // The whole-value rows are the last block of the table; every row before
    // them must read as the parent commit read it.
    const firstWhole = FALLBACK_ROWS.findIndex((r) => r.label === "end of text");
    expect(firstWhole).toBeGreaterThan(0);
    for (const row of FALLBACK_ROWS.slice(0, firstWhole)) expect(row.expect, row.label).toBe(row.parent);
    for (const row of FALLBACK_ROWS.slice(firstWhole)) {
      expect([row.parent, row.merged295, row.expect], row.label).toEqual(["refuse", "record", "record"]);
    }
    // No row is refused now that the parent commit recorded.
    expect(FALLBACK_ROWS.filter((r) => r.parent === "record" && r.expect === "refuse")).toEqual([]);
  });

  it("the table holds the nine rows of the issue and they are the regression", () => {
    const issue = FALLBACK_ROWS.slice(0, 11);
    expect(issue.map((r) => `${r.parent}>${r.merged295}>${r.expect}`)).toEqual([
      "refuse>refuse>refuse",
      ...Array.from({ length: 9 }, () => "refuse>record>refuse"),
      "record>record>record",
    ]);
    // Every row holding the key was a refusal on the parent commit except the control.
    const withKey = FALLBACK_ROWS.filter((r) => r.text.includes(OPAQUE_HEX));
    expect(withKey.filter((r) => r.parent === "record").map((r) => r.text)).toEqual([issue[10].text]);
    expect(withKey.filter((r) => r.expect === "record").map((r) => r.text)).toEqual([issue[10].text]);
  });

  it("a long chain that ends in anything but an end is read to its end", () => {
    const chain = `apiKey: ${`${ENV}.ANTHROPIC_API_KEY || `.repeat(2000)}`;
    for (const surface of SURFACES) {
      expect(verdict(`${chain}${ENV}.LAST?.trim(),`, surface), surface.name).toBe("record");
      expect(verdict(`${chain}${ENV}.LAST?.trim() || "${OPAQUE_HEX}"`, surface), surface.name).toBe("refuse");
      expect(verdict(`${chain}"" + "${OPAQUE_HEX}"`, surface), surface.name).toBe("refuse");
    }
  });
});

let dir: string;
let calls: number;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "aiit-env-ref-"));
  calls = 0;
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

function upstreamReturning(make: () => Response): typeof fetch {
  return (async () => {
    calls += 1;
    return make();
  }) as typeof fetch;
}

const jsonResponse = (text: string) => () =>
  new Response(messageBody(text), { status: 200, headers: { "content-type": "application/json" } });

const sseResponse = (text: string) => () =>
  new Response(sseFrame("Here: ") + sseFrame(text), { status: 200, headers: { "content-type": "text/event-stream" } });

function request(prompt: string): RequestInit {
  return {
    method: "POST",
    headers: { "x-api-key": "k", "content-type": "application/json" },
    body: JSON.stringify({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 64,
      messages: [{ role: "user", content: prompt }],
    }),
  };
}

async function cassetteFiles(): Promise<string[]> {
  return (await fs.readdir(dir)).filter((f) => f.endsWith(".json"));
}

function rescan(target: string) {
  return spawnSync("npx", ["tsx", SCRIPT, target], { cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000 });
}

describe("the recorder and the committed-cassette rescan agree (#293)", () => {
  it("records a JSON response, an SSE response and a prompt quoting the SDK line; replay serves them; the rescan passes", async () => {
    const store = new CassetteStore({ dir });
    const recordJson = createRecorderFetch({ upstream: upstreamReturning(jsonResponse(SDK_LINE)), store, hosts: HOSTS });
    const recordSse = createRecorderFetch({ upstream: upstreamReturning(sseResponse(SDK_LINE)), store, hosts: HOSTS });
    const recordPrompt = createRecorderFetch({ upstream: upstreamReturning(jsonResponse("ok")), store, hosts: HOSTS });

    const json = await recordJson(API, request("How do I set this up?"));
    expect(await json.text()).toBe(messageBody(SDK_LINE));
    const sse = await recordSse(API, request("How do I set this up, streamed?"));
    expect(await sse.text()).toBe(sseFrame("Here: ") + sseFrame(SDK_LINE));
    await recordPrompt(API, request(`What does this do?\n${SDK_LINE}`));
    expect(calls).toBe(3);
    expect(await cassetteFiles()).toHaveLength(3);

    const replay = createReplayerFetch({ store, hosts: HOSTS });
    expect(await (await replay(API, request("How do I set this up?"))).text()).toBe(messageBody(SDK_LINE));

    const r = rescan(dir);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("control: a response with a hard-coded key in the same line is refused, and nothing is written", async () => {
    const store = new CassetteStore({ dir });
    const record = createRecorderFetch({ upstream: upstreamReturning(jsonResponse(HARD_CODED)), store, hosts: HOSTS });
    await expect(record(API, request("How do I set this up?"))).rejects.toThrow("unredacted secret");
    expect(await cassetteFiles()).toHaveLength(0);
  });

  it("control: a prompt holding a reference with a hard-coded fallback is refused before the live call", async () => {
    const store = new CassetteStore({ dir });
    const record = createRecorderFetch({ upstream: upstreamReturning(jsonResponse("ok")), store, hosts: HOSTS });
    const prompt = `apiKey: ${ENV}.ANTHROPIC_API_KEY || "${OPAQUE_HEX}"`;
    await expect(record(API, request(prompt))).rejects.toThrow("unredacted secret");
    expect(calls).toBe(0);
    expect(await cassetteFiles()).toHaveLength(0);
  });

  it("the rescan refuses a committed cassette whose value only starts with a reference", async () => {
    const leak = SURFACES[2].build(`apiKey: ${ENV}.ANTHROPIC_API_KEY.${OPAQUE_HEX}`);
    const clean = SURFACES[2].build(SDK_LINE);
    await fs.writeFile(path.join(dir, "leak.json"), JSON.stringify(leak, null, 2));
    await fs.writeFile(path.join(dir, "clean.json"), JSON.stringify(clean, null, 2));
    const r = rescan(dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("leak.json");
    expect(r.stderr).not.toContain("clean.json");
    expect(r.stderr).toContain("1 of 2");
  });

  it("a response holding a reference, ?.trim() and a hard-coded fallback is refused after the live call, and nothing is written (#296)", async () => {
    const store = new CassetteStore({ dir });
    const line = `const client = new AzureOpenAI({ apiKey: ${ENV}.AZURE_OPENAI_API_KEY?.trim() || "${OPAQUE_HEX}" });`;
    for (const make of [jsonResponse(line), sseResponse(line)]) {
      const record = createRecorderFetch({ upstream: upstreamReturning(make), store, hosts: HOSTS });
      await expect(record(API, request("How do I set this up?"))).rejects.toThrow("unredacted secret");
    }
    expect(calls).toBe(2);
    expect(await cassetteFiles()).toHaveLength(0);
  });

  it("the same line without the fallback records, and the rescan tells the two apart (#296)", async () => {
    const store = new CassetteStore({ dir });
    const line = `const client = new AzureOpenAI({ apiKey: ${ENV}.AZURE_OPENAI_API_KEY?.trim() });`;
    const record = createRecorderFetch({ upstream: upstreamReturning(jsonResponse(line)), store, hosts: HOSTS });
    expect(await (await record(API, request("How do I set this up?"))).text()).toBe(messageBody(line));
    expect(await cassetteFiles()).toHaveLength(1);

    const leak = SURFACES[2].build(`apiKey: ${ENV}.AZURE_OPENAI_API_KEY! || "${OPAQUE_HEX}"`);
    await fs.writeFile(path.join(dir, "leak.json"), JSON.stringify(leak, null, 2));
    const r = rescan(dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("leak.json");
    expect(r.stderr).toContain("1 of 2");
  });
});
