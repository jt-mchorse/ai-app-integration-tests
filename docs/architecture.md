# Architecture

The toolkit is a small TypeScript package that intercepts Node's global
`fetch` and routes calls to a recorder (writes cassette to disk) or a
replayer (reads cassette from disk). One package, one interception
point — no per-test plumbing, no MSW worker bootstrap. That deterministic
Anthropic-replay substrate is the core deliverable from `#1`, with the
fetch-monkey-patch posture chosen over MSW per `D-002`.

```
ai-app-integration-tests/
├── src/
│   ├── cassette.ts                       ← schema, normalization, hashing, redaction
│   ├── io.ts                             ← CassetteStore (read/write JSON files)
│   ├── fetch-recorder.ts                 ← wraps fetch: recorder + replayer
│   ├── install.ts                        ← installFromEnv() + uninstall()
│   ├── index.ts                          ← public exports
│   └── support/                          ← flake-reduction helpers
│       ├── retry-budget.ts               ← bounded-retry primitive
│       ├── semantic-assert.ts            ← LLM-output-shaped equality
│       ├── wait-for.ts                   ← polling helper with timeout
│       └── index.ts                      ← public re-exports
├── test/
│   ├── cassette.test.ts                  ← src/cassette.ts unit tests
│   ├── record-replay.test.ts             ← end-to-end record→replay round-trip
│   ├── demo.test.ts                      ← Anthropic-shaped fixture replay
│   ├── support.test.ts                   ← src/support/* unit tests
│   ├── demo-flake-patterns.test.ts       ← src/support helpers in action
│   ├── public-surface.test.ts            ← exports + dist build target snapshot
│   ├── readme-snapshot.test.ts           ← README ↔ filesystem path lock
│   └── capture-demo-smoke.test.ts        ← scripts/capture_demo.sh smoke test
├── fixtures/
│   └── <hash>.json                       ← one file per recorded request
├── scripts/
│   ├── capture_demo.sh                   ← three-surface demo driver (D-011)
│   └── missing_cassette_demo.ts          ← inline helper for surface 2
└── example-app/                          ← Next.js 15 app under test (#4, peer subproject)
    ├── app/
    │   ├── page.tsx                      ← home / nav
    │   ├── streaming/                    ← SSE token streaming UI
    │   ├── tools/                        ← tool-use UI (get_weather + calculate)
    │   ├── error/                        ← error-path UI (validation/upstream/shape)
    │   └── api/                          ← route handlers (streaming, tools, error)
    ├── test/                             ← vitest suites (route handlers)
    │   ├── streaming-route.test.ts
    │   ├── tools-route.test.ts
    │   └── error-route.test.ts
    └── e2e/                              ← Playwright tests on streaming UI (#2)
        └── streaming.spec.ts
```

## Three modes

```mermaid
flowchart LR
  ENV{ANTHROPIC_TEST_MODE}
  ENV -- live --> LIVE[pass-through to upstream]
  ENV -- record --> REC[recorder fetch]
  ENV -- replay --> REP[replayer fetch]

  REC --> UP[upstream API]
  UP --> CAS[(cassette write)]
  REP --> CAS_R[(cassette read)]
  CAS_R --> RESP[fake Response]
```

- **live** — `installFromEnv()` does nothing; tests hit the real API.
- **record** — recorder wraps `globalThis.fetch`. On every intercepted
  call it (a) re-issues the request to upstream, (b) captures the
  response (including SSE frames byte-for-byte), (c) redacts headers
  + scans for unredacted secrets, (d) writes
  `fixtures/<request-hash>.json`. The original caller sees the live
  response.
- **replay** — replayer wraps `globalThis.fetch`. On every intercepted
  call it computes the same request hash, reads the cassette, and
  rebuilds a `Response` (or a `Response` with a `ReadableStream` for
  SSE). Missing cassette throws `MissingCassetteError`.

Default mode is **replay** so CI never accidentally hits the live API.

## Request hashing (D-003)

The hash is `sha256(JSON.stringify({ method, url, body }))[:32]`, where:
- `method` is normalized the way `fetch` normalizes it: DELETE, GET,
  HEAD, OPTIONS, POST and PUT are upper-cased in any spelling, and any
  other method is kept as written, which is also what the recorder sends
  upstream (#205).
- `url` has its query parameters sorted (so `?a=1&b=2` and `?b=2&a=1`
  hash equal).
- `body` is `canonicalize(parse(rawBody))` — JSON parsed, then keys
  sorted recursively. Arrays preserve order (sequence matters in
  `messages`).
- Headers are intentionally NOT in the hash. Header values vary across
  runs (timestamps, request IDs, key rotation) and would defeat
  cassette reuse.

This means two semantically-equivalent requests reuse the same cassette
even when the JSON shape differs in encoding (`{a:1,b:2}` vs `{b:2,a:1}`).

**Every keyed accumulator is null-prototype (#75, #115).** Assigning
`out[k] = v` on a plain `{}` where `k` is `__proto__` hits the prototype
*setter*: it mutates `out`'s prototype instead of creating an own
property, and the entry disappears from `Object.keys` and
`JSON.stringify`. `__proto__` is a legal HTTP field name (`_` is a
`tchar` under RFC 7230) and a real own-enumerable key after
`JSON.parse`, so it reaches these maps from a live request, from a
response, and from re-reading a committed cassette. #75 fixed
`canonicalize` and scoped its reasoning to body keys; #115 applied the
same mechanism to the header accumulators. The lock in
`test/proto-key-accumulators.test.ts` **discovers** the accumulators
from the source with the TypeScript AST rather than listing them —
which is how it found a fourth site the issue had not named,
`headersToObject` on the *response* path, where a dropped header is
replayed missing to the application under test. `Object.keys`,
`.sort()` and `JSON.stringify` behave identically on null-prototype
objects, so every existing cassette is byte-identical.

It discovered the accumulators *within* a file and hand-scoped the set
of files: the directory read returned one level, and `src/support/`
exists (#117). Measured with the same accumulator planted twice — one
copy inside `src/support/` left the lock fully green, an identical copy
directly in `src/` turned it red. The recursive walk was already three
files away in `test/architecture-doc.test.ts`; it now lives once, in
`test/support/source-files.ts`, and both locks import it. A second
correct copy is what produced the gap, and two locks whose populations
can quietly disagree is the same shape one level up from the thing they
check. Sharing is a no-op for the architecture-doc lock — it walked
recursively already, and its tests are unchanged, which is asserted
rather than assumed.

## Redaction (D-004)

Two checks run before any cassette is written:

1. **Header allowlist scrub.** `redactHeaders()` lower-cases every header
   name and replaces values for a denylist (`x-api-key`, `authorization`,
   `anthropic-api-key`, `openai-api-key`, `cookie`, etc.) with the
   string `[REDACTED]`.
2. **Body scan.** `assertNoLeakedSecrets()` serializes the entire
   cassette and rejects on 10 regexes. 8 read every text: `sk-...`,
   `sk-ant-...`, `Bearer <token>`, Google `AIza...` keys (#22), HTTP
   `Basic ...` credentials (#54) -- both auth schemes in any case (#201) --
   URL userinfo `//user:pass@` (#64), a credential-shaped value after a
   `key=`-family name such as `api-key`, `access_token` or `client_secret`
   (#113), and the same names joined in camelCase to a longer one (#251).
   2 read only the form surfaces (the URL, the request headers and form
   bodies), where a bare `token` or `assertion` is a credential name (#256):
   one for the plain names and one for the camelCase join of `assertion`.
   The three numbers are compared with the list the scanner iterates by
   `test/architecture-doc-leak-pattern-count.test.ts` (#288). The check
   is intentionally broad — a false positive in something the test wrote
   is recoverable (rename the variable in your test); false negatives
   commit a credential to git. A response is not something the test
   wrote, so one refused after the live call has no such recovery. For
   that reason the name rules do not read an environment-variable
   reference standing alone as the value (`process.env.NAME`,
   `import.meta.env.NAME`, and from #297 the standard .NET call and
   Swift subscript that take the variable name as a quoted argument,
   read to the closing bracket; the comment on the rule in
   `src/cassette.ts` lists every spelling and a test compares that list
   with the table it runs) as a credential (#293). Alone means the
   reference is the whole value (#296): after it comes the end of the
   text, a newline, one of `,` `;` `)` `}` `]`, a closing quote or
   backtick, or a `//` comment. Before that end it may carry `!`, a
   `?.method()` call with no arguments or `as Type`, and it may be
   joined by `||` / `??` to further references or to quoted literals
   under 24 characters. A reference with anything else after it, such
   as `?.trim() || "<key>"`, `+ "<key>"` or a ternary, is refused as
   it was before #293, and so is a value that only starts with or
   contains one.

The CI job `no-leaked-secrets` re-runs the body scan against every
committed cassette so a new leak in any future cassette fails the build.
It imports the scanner rather than restating it
(`scripts/scan-committed-cassettes.ts`, #171): it used to be two `grep`
lines covering 2 of the patterns, and an `AIza`, `Basic`, userinfo or
`?api-key=` cassette passed it.

## Missing cassette = loud failure (D-005)

In replay mode, a missing cassette throws `MissingCassetteError` with
the request hash and URL in the message. This is deliberate — the
alternative (silent fall-through to live) is worse:
- It hides test changes (someone tweaked a prompt; the cassette is
  stale; tests now hit the API and run a different assertion).
- It hides credential leaks (CI suddenly needs `ANTHROPIC_API_KEY`
  and the operator notices only when billing rises).

Loud failure means a test author who changes a prompt sees the test
fail with the new request hash and re-records:

```
ANTHROPIC_TEST_MODE=record ANTHROPIC_API_KEY=sk-... npm test -- demo
git add fixtures/<new-hash>.json
git rm fixtures/<old-hash>.json
```

## Why fetch-monkey-patch instead of MSW (D-002)

MSW is the canonical Node HTTP-interception library and is great when
you have multiple providers or arbitrary HTTP shapes. This repo
intercepts exactly one provider's API surface (Anthropic) and the
required behavior is small: hash, write, look up, replay, with SSE
support. Owning ~300 lines of fetch wrapper is cheaper than carrying
the MSW dep and the worker-vs-node split.

If a second provider lands, swapping to MSW is a one-file change inside
`fetch-recorder.ts` — the public API (`installRecorder` /
`installReplayer` / `installFromEnv` / `uninstall`) doesn't change.

`createRecorderFetch` / `createReplayerFetch` carry factory-layer
entry validation (#34) that mirrors `installRecorder`'s installer-
layer `validateHosts` (#26). Direct factory-layer callers (custom
embed, alternative install paths) get the same loud failure on bad
options — empty hosts Set, missing store, empty-string host entries —
that the installer-layer caller already got. The harm class being
closed is the silent pass-through where `hosts: new Set()` degraded
the recorder to "every fetch hits upstream, no cassette written" —
tests pass green while actually hitting live APIs, the worst shape
for this repo's purpose.

## Example app under test (#4)

`example-app/` is a peer Next.js 15 (app router, React 19, **D-007**)
subproject — its own `package.json`, its own `node_modules`, so the
toolkit's runtime stays dep-clean per **D-006**. Three pages each backed
by a small route handler:

| Route          | What it does                                                                 |
| -------------- | ---------------------------------------------------------------------------- |
| `/streaming`   | Streams tokens via SSE; UI transitions `loading → first-token → done`.      |
| `/tools`       | Two tools (`get_weather`, `calculate`); UI renders tool calls + final answer.|
| `/error`       | Three failure kinds (`validation`, `upstream`, `shape`); UI renders envelope.|

The pages are client components driving `fetch` against their sibling
`/api/*` route handler, which uses the Anthropic SDK. Route handlers
are exported functions — tests import them directly and call with a
synthetic `Request`, no Next.js server needed.

Twelve vitest suites in `example-app/test/`:

- **`error-route.test.ts`** — no Anthropic call at all (validation +
  synthetic `shape` paths return early). 4 tests.
- **`error-route-upstream-type.test.ts`** — the `upstream` case through a
  stubbed `globalThis.fetch`: a 404 / 429 / 500 envelope reports the SDK error
  class as `type` and the API's own type as `api_error_type` (#187), by
  `instanceof` so a minified production build still names it (#211). 6 tests.
- **`streaming-route.test.ts`** — monkey-patches `globalThis.fetch` with
  a canned Anthropic SSE response (`message_start` →
  `content_block_delta`+ → `message_stop`); asserts the route emits one
  `data` frame per text delta plus a terminal `done` frame. 5 tests.
- **`streaming-route-terminal.test.ts`** — the terminal frame is `done` only
  when the upstream finished: a `max_tokens`/`refusal`/`pause_turn` stop, or a
  body that ends before `message_stop`, ends in `event: error` naming the
  cause (#177). 8 tests.
- **`tools-route.test.ts`** — sequences two canned responses (turn 1:
  `tool_use`, turn 2: final `text`); asserts both tool-routing paths
  (`calculate` for math, `get_weather` for cities) and the deterministic
  sandbox (`calculate` rejects non-arithmetic characters). 5 tests.
- **`tools-route-stop-reason.test.ts`** — the route answers only when the
  model finished: a `max_tokens` turn (no tool runs from it), a `refusal` or
  `pause_turn`, or a model still calling tools after the last turn is a 502
  naming why (#179). 7 tests.
- **`tools-route-calculate.test.ts`** — `calculate` refuses a number written
  with a leading zero (`010 + 1` and `08 + 1` were both 9) and a result that is
  not a finite number (`1/0` was `value: null`), as a tool error in both the
  HTTP response and the `tool_result` the model is sent (#292). 60 tests.
- **`api-key.test.ts`** — an empty or whitespace `ANTHROPIC_API_KEY`
  falls back to the placeholder in all three routes instead of reaching the
  SDK as `""` (#102). 15 tests.
- **`instrumentation-mode.test.ts`** — the instrumentation hook refuses an
  `ANTHROPIC_TEST_MODE` outside the three-mode domain instead of silently
  running against the live SDK (#101). 24 tests.
- **`route-body-shape.test.ts`** — every route answers a non-object JSON
  body with its own 400, not a 500 (#135). 25 tests.
- **`retry-sdk-connection.test.ts`** — the harness's `withRetryBudget`
  around the real Anthropic SDK, with its own retries off: a refused port and a
  server that never answers are retried to the budget, a 400 is not (#163).
  3 tests.
- **`stub-non-streaming.test.ts`** — the replay stub answers a non-streaming
  call with JSON, so `/api/tools` runs a tool to a final answer and `/api/error`
  -> `upstream` reports a 404 `not_found_error` under
  `ANTHROPIC_TEST_MODE=replay`; a `stream: true` call still gets the canned SSE
  (#209), and a `calculate` error reaches the final answer (#292). 8 tests.

Run locally:

```bash
npm run example:install     # one-time: install example-app deps
ANTHROPIC_TEST_MODE=replay npm run example:dev   # http://localhost:3000, no API key (as the README, #131)
npm run example:test        # route-handler vitest suites, no real API needed
```

Playwright streaming-UI tests ship today under `example-app/e2e/streaming.spec.ts`
([#2]), driving the `/streaming` page against the same install function
this substrate exposes. The substrate makes the upstream Anthropic call
deterministic; the Playwright run drives the UI on top of it. In the
browser context, where this toolkit's fetch-monkey-patch can't reach,
the deterministic stream is supplied by a small Anthropic stub mounted
via Next's `instrumentation.ts` hook rather than the cassette layer
(**D-008** — prompt-keyword routing is simpler than cassette-hash
matching against drifting SDK request bodies for three deterministic
streams).

[#2]: https://github.com/jt-mchorse/ai-app-integration-tests/issues/2

## Flake-reduction helpers (#3, D-009)

`src/support/` ships three small primitives — `retry-budget.ts`,
`semantic-assert.ts`, `wait-for.ts` — that callers compose into their
own test code. The retry budget is the load-bearing piece: it accepts
a caller-supplied `classify` callback that decides whether a thrown
error counts as a flake or as a hard failure (**D-009**). The default
classifier treats the universal network families plus HTTP 429/5xx as
flake and everything else as hard, so the common case needs zero
configuration; callers with their own conventions (custom error
hierarchies, library-specific timeout markers) pass their own
`classify` and the budget machinery is unchanged.

## SSE frame capture (#104, D-012)

`captureSse` splits the recorded stream on a blank line, and the WHATWG
SSE spec spells a line ending three ways (`\r\n`, `\n`, `\r`). Scanning
for `"\n\n"` alone meant a CRLF- or CR-framed upstream recorded **one
frame instead of N** — no bytes lost, because the trailing tail push
swept the whole stream into a single element and `frames.join("")` still
reassembled it, but the chunk boundaries gone. The replayer enqueues one
chunk per frame, so a three-event stream replayed as a single chunk and
a test asserting progressive rendering behaved differently against the
cassette than against the live API.

Frames are split on any of the three forms and stored **verbatim**
(D-012): the split restores the count, and keeping the bytes untouched
preserves `frames.join("") === the wire`, which is what makes a replayed
test byte-faithful. An LF stream is unaffected either way, so no
committed cassette changes and no request hash moves.

Same class as `nextjs-streaming-ai-patterns#95`/`#106`, found by
sweeping this portfolio for that pattern.

## CI runtime (#5, D-010)

The CI workflow keeps the full toolkit suite plus the example-app's
route-handler suite under five minutes wall-clock by relying on
GitHub Actions' built-in caching (`actions/cache` + `setup-node`'s
npm cache) — no third-party tooling. Cache keys are invalidated by
the lockfile plus the source hashes that affect the relevant build,
which is the right granularity for a small repo (**D-010**).
Per-job timing summaries make the under-five-minute goal observable
in the Actions UI without scrolling logs or shelling out to `jq`.

## What this layer is NOT

- **Not a hosted recording service.** Cassettes live on disk in
  `fixtures/`; checked into the repo, reviewed in PRs. No central
  store, no per-developer accounts, no replay-as-a-service. Hosted
  cassette stores pull the toolkit into deployment-infra territory
  the cookbook deliberately avoids.
- **Not a generic HTTP recorder for arbitrary providers.** The
  toolkit intercepts exactly one provider surface (Anthropic) and
  knows the SSE shape, the streaming token framing, and the
  redaction rules (D-004) for that specific API. A second provider
  is a one-file swap (`fetch-recorder.ts`) — but the public API is
  pinned to "Anthropic SDK call deterministic," not "any fetch
  deterministic." MSW remains the right tool for the generic case.

## Rendering a decided comparison (#125, D-013)

`expectSemanticallySimilar` decides at full precision —
`similarity < threshold` — and `SemanticMismatchError` explained the
decision at two *different* fixed widths, `similarity.toFixed(3)`
against `threshold.toFixed(2)`. A mismatch is worse than a collision: at
a similarity of `0.7449` against a threshold of `0.745`, the threshold's
two places truncate `0.745` to `0.74`, so the message read `semantic
similarity 0.745 below threshold 0.74` — naming the larger number as the
smaller one. At `0.74999` against `0.75` it read `0.750 below threshold
0.75`, the milder form where the two look equal.

No test could have caught it. The gate is correct in every colliding
case, so nothing asserting on pass/fail can fire; the only thing wrong
was that the sentence disagreed with itself. The claim it falsified was
in `semantic-assert.ts`'s own header, which calls this the test-runtime
smoke check "with a clear failure message when it isn't."

`src/support/render-comparison.ts` holds `renderComparison`, which
widens from the caller's width only while the two values render
identically, always returns both sides at the same width, and never
narrows. `places` is a required parameter rather than a default,
because matching the two widths must not be done by narrowing the
similarity to the threshold's two places — that trades one wrong
message for a less precise one, and it is the regression
`llm-eval-harness#252` shipped and its own published-values lock caught.
This repo has no equivalent lock over that message, so an arm stands in
for one.

The rule is on the rendered strings rather than on a width, because a
wider fixed width relocates the collision instead of removing it:
`toFixed(6)` on both sides still collides at `0.7499999995`. The arms
sweep **both** orientations — the similarity carrying the extra digits
and the threshold carrying them — because a one-orientation sweep passes
the widen-one-side neighbour, which is the shipped shape generalised.

`SemanticMismatchError.similarity` and `.threshold` stay at full
precision. The data was never wrong, only the prose, and an arm pins
that so a later change cannot "fix" the message by rounding the fields.

Duplicated from `prompt-regression-suite` (D-012), `llm-eval-harness`
(D-026) and `rag-production-kit#225` rather than shared: four separate
distributions with no dependency between them, and a new shared package
for a twelve-line formatter is the worse trade.

### Marking a configured operand (#127, D-014)

D-013 made the ordering readable. It says nothing about whether either
number is the one in force — and `threshold` is caller-supplied
(`opts?.threshold ?? DEFAULT_THRESHOLD`), so
`{ threshold: 0.85004 }` produced *"below threshold 0.8500"*: a gate the
assertion was not run at, in the message a developer copies a number back
out of while tuning.

Not the inversion #125 fixed. That one is two *different* widths naming
the larger number as the smaller; here both sides share a width and the
ordering reads correctly, so nothing asserting on the ordering can see it.
Invisible while the threshold is round, which `DEFAULT_THRESHOLD` is.

`renderComparison` takes `{ exactValue?, exactOther? }`. A marked operand
widens the pair until it reads back as itself, still at one shared width —
widening only the marked side is the pre-#125 shape (13 red).

**Both flags, though only `other` is configured at today's one call
site.** `llm-eval-harness` D-029 shipped a single flag because "value is
the measured side at all six call sites" — true of that repo, promoted to
a contract, and falsified the same day by `prompt-regression-suite`#181,
whose tolerance note compares two configured numbers.
`vector-search-at-scale`#152 then took both. A symmetric signature makes
no claim a later caller can disprove.

An options object rather than two positional booleans: `places` is already
a required third positional by D-013, and `renderComparison(v, o, 3, true,
false)` is unreadable at the call site.

**How this repo was missed.** The portfolio sweep that found the class in
three sibling repos piped `grep -rn renderComparison` through
`grep -v test` to drop test files — and every path here contains `test`,
because it is in the repo name. The sweep reported zero sites and this
repo was recorded clean. A population filter keyed on a substring of the
*full path* is untrustworthy when that substring can appear in the repo or
directory name; filter on the basename or on a path segment.

### Binary bodies hash as tagged base64 (#147, D-015)

Every byte-container body (ArrayBuffer, any view, Blob, a `Request` clone, a
FormData file) was decoded with a lenient `TextDecoder`, which maps each invalid
UTF-8 byte to U+FFFD, so two different binary bodies decoded to one string,
recorded one cassette, and replay served the other request's response. A fatal
decoder now decides: valid UTF-8 keeps its text and its hash (eight hashes are
pinned against the previous code), and anything else hashes as its base64 under
`bodyEncoding: "base64"`, folded into the hash like `"raw"` so no text or JSON
body spelling the same base64 can collide. Only non-UTF-8 binary cassettes are
re-keyed, and those were already ambiguous.

The response side had the same decode (#173): a non-streaming response was
read with `.text()`, so a binary download reached the record-mode caller with
U+FFFD in place of every invalid byte, and every replay served that. The caller
now gets the upstream's bytes, and the cassette stores a UTF-8 body as its text
(unchanged, BOM kept) or anything else as base64 under
`response.bodyEncoding: "base64"`, which the replayer decodes back to bytes.
Nothing is hashed from a response, so no cassette is re-keyed.

The leak scanner reads both base64 bodies as the bytes they encode (#175). It
scanned the stored text, which for these bodies is base64, so a key inside a
non-UTF-8 request or response body was written to the cassette and passed the
committed-cassette rescan. `assertNoLeakedSecrets` now scans a view in which
each `bodyEncoding: "base64"` body is decoded one character per byte (latin1),
so an ASCII credential in the bytes appears verbatim to every pattern.

### FormData records are in their wire form (#233, D-016)

Since #231, FormData sent as a Request is parsed back and hashed by the same
entry records as FormData sent as `init.body`. The multipart wire form rewrites
two things, and a Request can only be read back in that form. Every bare CR or
LF in a string value becomes CRLF, and a file with an empty type goes out as
`application/octet-stream`. So `init.body` recorded `"a\nb"` and `""` where
the Request recorded `"a\r\nb"` and `application/octet-stream`. That gave two
cassettes for one wire request, and replay across the two shapes missed. Both
shapes now record values and file types in the wire form. The conversion is
idempotent, so the Request side does not change, and file bytes are never
rewritten. The caller's FormData still goes upstream as it was. The hash moves
only for an `init.body` FormData that has a bare CR or LF in a value, or an
untyped file. Those cassettes miss loudly (D-005) and are re-recorded. Seven
FormData hashes captured from the previous code are pinned to show the other
bodies do not move.

Field names and filenames are left as they are. The wire percent-escapes them
(`%0D%0A`, `%0A`, `%22`), and Node 20's parser reads the escape back literally,
where Node 22 and later decode it. So the record a Request gives for such a
name depends on the runtime, and choosing a canonical form for names is still
open on #233.

### Numbers `JSON.parse` loses hash as their text (#264)

`JSON.parse` reads every JSON number as a double. So the integer
9007199254740993 hashed as 9007199254740992, and `1e400` became Infinity,
which serializes as `null`. Each pair recorded one cassette, and replay served
the other request's response, even though an int64 server reads the two as
different values. A body that `JSON.parse` accepts but that holds such a
literal now hashes as its text under `bodyEncoding: "raw"`. That covers an
integer literal (no fraction or exponent) whose exact value is not its
double, and any literal that overflows to Infinity. A raw scan finds these,
skipping string literals, because Node 20 has no reviver `context.source`.
Every other raw body is text `JSON.parse` refuses, and the folded tag keeps
these bodies apart from every JSON body, so no new discriminator is needed.
Everything else keeps double semantics and its hash: `1.0` and `1`, `1e2` and
`100`, `-0` and `0` still share a cassette. Thirty-three hashes captured from
the previous code are pinned. Because the hash is the text, a reordered body
with such a number misses loudly (D-005) instead of matching.

### A body with a repeated key hashes as its text (#270)

`JSON.parse` keeps the last value of a repeated key, so
`{"model":"a","model":"b"}` hashed as `{"model":"b"}` and replay served one
request's response for the other. Many servers keep the last value too, but a
strict parser keeps the first or refuses the body, and there the replay is
wrong. This is the loss #216 names for committed cassettes, so the
scanner's `duplicateKey` moved to `src/json-text.ts` and both use it. A JSON
body with a key repeated inside one object, at any depth and compared after
unescaping (`"a"` repeats `"a"`), hashes as its text under
`bodyEncoding: "raw"`, the same rule #264 applies to a lost number. One key in
two different objects is not a repeat, and every other body keeps its hash:
#267's 33 pins and 14 more bodies are pinned. Because the text is now in the
cassette, a credential the parse used to drop is seen by the leak scan and the
request is refused before the live call.

### The leak scan reads every value of a repeated key (#273)

`scanTexts` scans the parse of any JSON a string holds, and the parse keeps
only the last value of a repeated key. An earlier value was never read
decoded, and the raw text misses it when an escape sits before the
credential (`\nsk-…`, the #183 case). Since #271 stores such a request body
as its text, a key behind `\n` in the first of two `note` values reached
the cassette and the committed-cassette rescan passed it; a response body
had the same gap before.
When a JSON text repeats a key, `scanTexts` now also scans
`parseKeepingDuplicates` from `src/json-text.ts`, which reads an object that
repeats a key as the list of its members, each a one-member object. A value
keeps its key beside it, so the `key=` patterns see a 32-hex `api_key` whose
key was spelled with an escape. One site covers request bodies, response
bodies and SSE payloads, for the recorder and the rescan alike.

### The leak scan decodes a JSON string, and its nesting cap fails closed (#275)

`scanTexts` parsed only a candidate starting with a brace or a bracket. A
JSON string literal is JSON too, and its escapes were never decoded: a string
response body, an SSE data payload that is a string, a string NDJSON line,
and a double-encoded body (a proxy that stringifies JSON). A key after an
escaped newline, or an `access_token` whose quotes were escaped, was written
and the committed-cassette rescan passed it. A candidate starting with a
quote is now parsed as well; its parse is a string, visited one level down,
so double encoding unwraps through the same recursion.
`MAX_NESTED_JSON_DEPTH` stopped the scan silently, so a key wrapped four or
more times in a JSON-in-a-string object was written. At the cap, a candidate
that still parses as JSON now refuses the cassette, the way invalid JSON and a
repeated key already do. The URL-decode and multipart passes, which the old
early return also skipped, run at the cap too.

### The leak scan reads JSON escapes decoded wherever they stand (#286)

`scanTexts` parses the JSON a string holds only where it can find the JSON's
start: the whole string, a line, an SSE `data:` payload, a form value, the
text after an `=` (#280, #282). JSON after anything else was scanned as raw
text only: `config: {...}` in a prompt, pretty-printed JSON pasted into one,
`upstream said {...} and failed`, an error message `400 {...}`, an SSE
`data: got {...}` or `id:` line, a header value. In raw text an escaped line
break is the two characters `\` and `n`, so a key right after it has a word
character in front and the leading `\b` of the `sk-`, `Bearer`, `AIza` and
`Basic` patterns never fires; escaped quotes keep the `key=` family off an
`access_token`, and escaped slashes hide a userinfo URL. Each was sent live,
written, and passed the committed-cassette rescan.

Listing more prefixes does not end, so the scan no longer has to find the
JSON. For every string that holds a backslash, `scanTexts` also pushes a
second view with the JSON escapes decoded where they stand (`\n`, `\r`, `\t`,
`\b`, `\f`, `\"`, `\/`, and `\u` with four hex digits), next to the raw string. Both are
scanned, so nothing the raw text matches is lost. The decoded view is text
for the patterns only: it is not parsed, not counted toward
`MAX_NESTED_JSON_DEPTH`, and not added to the form surfaces.

A run of backslashes before an escape character is read as one escape,
however long the run. JSON nested in a JSON string doubles the backslashes at
each level, so one pass reads every depth. The cost is an over-read where
the run is itself an escaped backslash: `C:\\new` in JSON is the path
`C:\new`, and the decoded view reads it as `C:`, a line break and `ew`. That
can only add a refusal, and only when what follows the run is
credential-shaped. A run that ends in anything else (`\d`, `\s`, `\x41`, a
path separator) is left alone, so Windows paths, regex source, LaTeX and the
scanner's own refusal message (which quotes a pattern full of `\b`) still
record. Escapes of other grammars (`\x41`, `\'`, HTML entities) are not
decoded here.

The decoder is one forward loop with no regular expression over the
backslash runs, so its cost is linear in the string.
`test/leak-scanner-json-escapes-in-text.test.ts` pins the refuse and accept
tables, through the recorder and through
`scripts/scan-committed-cassettes.ts`, including large inputs.
