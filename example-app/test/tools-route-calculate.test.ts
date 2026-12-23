/**
 * What `calculate` answers for a number it cannot read one way, and for a
 * result that is not a number (#292).
 *
 * The tool evaluated its expression as a sloppy-mode function body, where
 * `010` is a legacy octal literal (8) and `08` is decimal: `010 + 1` and
 * `08 + 1` were both 9. `1/0` and `0/0` are Infinity and NaN, which
 * `JSON.stringify` writes as `null`, so the caller and the model both received
 * `value: null` with no error and HTTP 200.
 *
 * Each case drives the route with one canned `tool_use` turn and reads two
 * things: the `toolCalls[].result` in the HTTP response, and the `tool_result`
 * content the route sent back to the model on the second request.
 */
import { afterEach, describe, expect, it } from "vitest";

import { POST } from "../app/api/tools/route.js";

const ORIGINAL_FETCH = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

const msg = (content: unknown[], stop_reason: string) => ({
  id: "msg",
  type: "message",
  role: "assistant",
  model: "claude-haiku-4-5-20251001",
  content,
  stop_reason,
  stop_sequence: null,
  usage: { input_tokens: 10, output_tokens: 10 },
});

interface Outcome {
  status: number;
  /** `toolCalls[0].result` of the HTTP response. */
  result: Record<string, unknown>;
  /** The `tool_result` content the model was sent, parsed. */
  modelSaw: Record<string, unknown>;
  /** The same content as the raw string that went over the wire. */
  modelSawText: string;
}

async function calculate(expression: string): Promise<Outcome> {
  process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "sk-ant-test-not-real";
  let requests = 0;
  let modelSawText = "";
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    requests += 1;
    let body: unknown;
    if (requests === 1) {
      body = msg([{ type: "tool_use", id: "toolu_1", name: "calculate", input: { expression } }], "tool_use");
    } else {
      const sent = JSON.parse(String(init?.body)) as {
        messages: Array<{ content: Array<{ type: string; content: string }> }>;
      };
      const last = sent.messages[sent.messages.length - 1];
      modelSawText = last?.content[0]?.content ?? "";
      body = msg([{ type: "text", text: "done" }], "end_turn");
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const res = await POST(
    new Request("http://localhost/api/tools", { method: "POST", body: JSON.stringify({ query: "q" }) }),
  );
  const json = (await res.json()) as { toolCalls: Array<{ result: Record<string, unknown> }> };
  expect(requests).toBe(2);
  return {
    status: res.status,
    result: json.toolCalls[0]?.result ?? {},
    modelSaw: JSON.parse(modelSawText) as Record<string, unknown>,
    modelSawText,
  };
}

const LONG_SUM = Array.from({ length: 2000 }, () => "1").join("+");
const NESTED = "(".repeat(500) + "1" + ")".repeat(500);

describe("/api/tools calculate: a leading-zero number is refused (#292)", () => {
  it.each([
    "010",
    "010 + 1",
    "08",
    "08 + 1",
    "0100 * 2",
    "00",
    "08.5",
    "010.5",
    "00.5",
    "(010)",
    "-010",
    "1 + 07",
    "2*(3+010)",
    "1.5 + 010",
  ])("%s is an error, not a value", async (expression) => {
    const { status, result, modelSaw } = await calculate(expression);
    expect(status).toBe(200);
    expect(String(result.error)).toMatch(/leading zero/);
    expect(result).not.toHaveProperty("value");
    expect(modelSaw).toEqual(result);
  });

  it("010 + 1 and 08 + 1 no longer share an answer with each other or with 9", async () => {
    const octal = await calculate("010 + 1");
    const decimal = await calculate("08 + 1");
    expect(octal.result.value).not.toBe(9);
    expect(decimal.result.value).not.toBe(9);
    expect((await calculate("10 + 1")).result).toEqual({ expression: "10 + 1", value: 11 });
    expect((await calculate("8 + 1")).result).toEqual({ expression: "8 + 1", value: 9 });
  });

  // Controls: a zero that does not start a longer digit run is not a leading
  // zero. These are green with or without the fix; they reject a check that
  // refuses every `0`.
  it.each<[string, number]>([
    ["0", 0],
    ["0 + 0", 0],
    ["0.5", 0.5],
    [".5", 0.5],
    [".05", 0.05],
    ["5.", 5],
    ["5.05", 5.05],
    ["1.05 + 100", 101.05],
    ["100", 100],
    ["10 * 10", 100],
    ["1000 - 0", 1000],
    ["0 * 100", 0],
    ["(0)", 0],
    ["-0.5", -0.5],
  ])("control: %s is still %s", async (expression, value) => {
    const { result, modelSaw } = await calculate(expression);
    expect(result).toEqual({ expression, value });
    expect(modelSaw).toEqual(result);
  });
});

describe("/api/tools calculate: a result that is not a finite number is an error (#292)", () => {
  it.each([
    "1/0",
    "0/0",
    "-1/0",
    "1/-0",
    "1/(1-1)",
    "0*(1/0)",
    "9**9**9",
    "9".repeat(400),
    // A regular-expression literal is inside the allowed character set.
    "/1/",
    "/1/ + 1",
    "/1/ - 1",
  ])("%s is an error, not value: null", async (expression) => {
    const { status, result, modelSaw, modelSawText } = await calculate(expression);
    expect(status).toBe(200);
    expect(String(result.error)).toMatch(/finite number/);
    expect(result).not.toHaveProperty("value");
    expect(modelSaw).toEqual(result);
    expect(modelSawText).not.toContain("null");
  });

  // Controls, green with or without the fix: finite results keep their value,
  // and an expression that does not parse keeps its own error.
  it.each<[string, number]>([
    ["17 * 23", 391],
    ["(3+4) * 2", 14],
    ["0/1", 0],
    ["1/4", 0.25],
    ["-5", -5],
    ["1- -1", 2],
    ["2**3", 8],
    ["2**-1", 0.5],
    [LONG_SUM, 2000],
    [NESTED, 1],
  ])("control: %s is still %s", async (expression, value) => {
    const { result, modelSaw } = await calculate(expression);
    expect(result).toEqual({ expression, value });
    expect(modelSaw).toEqual(result);
  });

  it.each(["1 2", "0 10", "1.2.3", "1--1", "1//2", "()", "5(3)", "(1", "1 +", " "])(
    "control: %j still does not evaluate",
    async (expression) => {
      const { result, modelSaw } = await calculate(expression);
      expect(result).toEqual({ error: "expression did not evaluate" });
      expect(modelSaw).toEqual(result);
    },
  );
});
