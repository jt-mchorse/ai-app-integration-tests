# Session History (human-readable)

Chronological log of work sessions. Most recent first below the divider.

---

## 2026-05-15 — Issue #1: deterministic Anthropic API replay
**Duration:** ~60 min · **Branch:** `session/2026-05-15-1207-issue-01`

- Shipped the toolkit end-to-end: `src/cassette.ts` (schema, normalization, hashing, redaction), `src/io.ts` (CassetteStore), `src/fetch-recorder.ts` (recorder + replayer wrappers around fetch), `src/install.ts` (`installFromEnv()` switching on `ANTHROPIC_TEST_MODE`), `src/index.ts` (public API).
- 24 hermetic vitest tests across three files: 17 unit tests on hashing/normalization/redaction, 6 end-to-end record-then-replay round-trips (non-streaming + SSE), 1 demo replaying a committed Anthropic-shaped cassette.
- Locked four cookbook decisions: D-002 (fetch monkey-patch over MSW), D-003 (hash on method+url+body, exclude headers), D-004 (mandatory redaction + CI rescan), D-005 (missing cassette throws).
- CI: `npm ci → lint → typecheck → test → build` plus a `no-leaked-secrets` job that re-scans every committed cassette against `sk-`/`sk-ant-`/`Bearer` regexes.
- Committed `fixtures/a154fc0b65d0d40c779b713bd7b65138.json` — a real Anthropic `/v1/messages` response shape, redacted, used by `test/demo.test.ts`.
- Backfilled README and `docs/architecture.md` with the request-flow diagram and the rationale for picking fetch-patch over MSW.

**Why this work, this session:** Every other test in this repo (#2 Playwright streaming tests, #4 example app) needs a way to call the Anthropic API deterministically without burning credits or flaking on rate limits. Issue #1 is that foundation; locking the four decisions now keeps subsequent issues from re-litigating the same tradeoffs.

**Open questions / blockers:** None. `npm audit` reports 7 moderate severity advisories from transitive dev-deps; not blocking, will revisit if a real exploit lands.

**Next session:** Issue #2 (Playwright tests for streaming UI states) — install the replayer in Playwright's `globalSetup`, exercise short / long / error stream paths against the example app from #4 once it lands.

## 2026-05-16 — Issue #4: Example Next.js 15 app under test
**Duration:** ~55 min · **Branch:** `session/2026-05-16-0346-issue-4`

- Shipped a Next.js 15 (App Router, React 19) example app under `example-app/` as a peer subproject (D-006) with its own `package.json` / `node_modules` / `tsconfig.json`. Toolkit root deps unchanged — no Next.js, no React, no Anthropic SDK leaked into the library install surface.
- Three LLM-driven screens, each backed by a tiny route handler under `app/api/*/route.ts`:
  - **`/streaming`** — POST a prompt; the route opens `client.messages.stream()` and forwards `text_delta` events as SSE frames. Client component renders tokens as they arrive with a deterministic phase indicator (`loading → first-token → streaming → done`).
  - **`/tools`** — POST a query; the route runs a two-turn loop with two tools (`get_weather` returning canned weather, `calculate` evaluating a sandboxed arithmetic expression — regex-gated against anything but digits/operators/parens so the tool stays deterministic). UI renders each tool call with input + result, then the final text answer.
  - **`/error`** — POST `{ kind: "validation"|"upstream"|"shape" }`; the route returns a structured error envelope. `validation` and `shape` paths return early without an upstream call; `upstream` triggers a real SDK error by pointing at a deliberately invalid model id. UI renders an error card with `type`, `status`, and `details`.
- 14 vitest tests under `example-app/test/`: 5 for streaming (route returns SSE; one data frame per text_delta in order; terminal `done` frame with `ms`; 400 on missing prompt / bad JSON), 5 for tools (calculate routing + math result, weather routing, sandbox rejection of non-arithmetic, 400 paths), 4 for error (validation envelope, shape envelope, unknown-kind rejection, invalid JSON). Tests call the route handlers directly with synthetic `Request`s — no Next.js server boot.
- Root `package.json` got `example:install`, `example:dev`, `example:build`, `example:test`, and `test:all` scripts that proxy into the subproject. CI gained an `example-app` job parallel to the existing `toolkit` job: `npm install` → `next build` → vitest. Toolkit job unchanged.
- Architecture doc gets a new "Example app under test (#4)" section documenting the route table, the test-handler-in-process pattern, and the quickstart commands. README "What this is" updated.
- D-007 — Next.js 15 App Router (not Pages) — documented for consistency with `nextjs-streaming-ai-patterns`.

**Why this work, this session:** Issue #2 (Playwright streaming tests) can't ship without an app to point at; without #4 it sits blocked indefinitely. The toolkit's replay layer (issue #1) is the right substrate for #2's tests to layer on top of, but it needs *something* under test that exercises the three failure modes the spec calls out (streaming, tool use, error). #4 is that substrate.

**Open questions / blockers:** None. The selection rule strictly picked #2 (lower number) but #2's first AC is "Tests cover three streams against the UI" — without the UI, #2 is vapor. Deviation documented in the plan comment and matches the previous session's #4-over-#3 deviation pattern. `npm audit` reports moderate-severity advisories in transitive Next.js deps; not blocking.

**Next session:** Issue #2 (Playwright tests) is now unblocked. Spin up the example app in Playwright's `webServer` config, install the replayer in `globalSetup`, run the three stream-state assertions against the screens this PR shipped.

## 2026-05-16 — Issue #2: Playwright tests for streaming UI states
**Duration:** ~45 min · **Branch:** `session/2026-05-16-1537-issue-2`

- Shipped three Playwright tests for the example-app's `/streaming` page covering the deterministic UI state machine: **short** (`idle → loading → first-token → done`, both canned chunks visible), **long** (32-chunk stream that exercises the `streaming` phase across many SSE frames; asserted text landmarks at `token-00`, `token-15`, `token-31`), and **error** (`phase: error` reached, error-card visible). Local: 3 passed in ~5 s — well under the 60 s acceptance budget.
- Backed by a Next.js `instrumentation.ts` hook (Next 15 standard) that runs once per server boot. Scoped to `ANTHROPIC_TEST_MODE=replay`; production behavior is unchanged when the env var is unset. The hook dynamic-imports `example-app/instrumentation-stub.ts`, which intercepts `globalThis.fetch` calls to `api.anthropic.com` and routes by keyword in the user prompt to one of three canned SSE streams. Uses the minimum SSE event sequence the `@anthropic-ai/sdk` needs (`message_start` → `content_block_start` → repeated `content_block_delta` → `content_block_stop` → `message_stop`); inter-frame delay is real (`await setTimeout`) so the client phase machine observes the same transition shape it would against a live model.
- D-008: chose the prompt-keyword stub over the toolkit's cassette layer for this issue. Hand-authoring a cassette requires matching the SDK's exact request body hash, which drifts on every SDK upgrade. The stub is ~150 lines and hash-drift-free; the cassette layer keeps its own scope (in-process vitest route tests + recorder mode). Reversible — a future Playwright issue that needs real recorded conversations can switch the instrumentation hook to `installFromEnv()` in four lines.
- CI: new `playwright` job alongside `toolkit` / `example-app`. Caches `~/.cache/ms-playwright` keyed on `@playwright/test` version so post-cache runs skip the ~100 MB Chromium download. Builds Next.js in production mode (`next build` then `next start -p 3100`) and runs `playwright test` against it. Failed runs upload `test-results/` as a 7-day artifact.
- 38 existing tests (24 root vitest + 14 example-app vitest) stay green; typecheck and lint clean.
- README "Patterns" section gets a "Playwright tests for streaming UI (#2)" subsection documenting the three-stream pattern, the `instrumentation.ts` hook, and the local run command.

**Why this work, this session:** Issue #2 was the only `priority:high` open in this repo; the example-app substrate (#4) had landed last session, so the Playwright layer was the next unblocked deliverable. Closing it lets the cookbook-style examples in #1 (test patterns) point to a concrete, green-on-CI Playwright suite instead of a placeholder.

**Open questions / blockers:** None blocking. Cross-browser coverage (Firefox / WebKit) is a deliberate follow-up — the issue is scoped to "stable on ubuntu-latest" and chromium-only meets that. Tools-route and error-route Playwright tests are separate issues that would build on the same `instrumentation.ts` / stub pattern.

**Next session:** No more `priority:high` open in this repo. Either a `priority:med` here (test pattern docs, additional route coverage) or another repo per the multi-issue loop.

## 2026-05-17 — Issue #3: Flake-reduction patterns
**Duration:** ~35 min · **Branch:** `session/2026-05-17-2333-issue-3`

- Shipped three composable test-runtime helpers under `src/support/`:
  - **`withRetryBudget(fn, policy)`** — bounded retries with a caller-supplied `classify` callback. Default classifier treats `AbortError` + `TimeoutError` + `ECONNRESET/REFUSED/TIMEDOUT/ENOTFOUND` + `"fetch failed"` + HTTP 429 + 5xx as flake; everything else hard. Hard errors short-circuit; flake errors consume the budget. Exhaustion throws `RetryBudgetExhaustedError` carrying the last underlying error and attempt count. Backoff = `backoffMs × multiplier^(attempt-1)`; multiplier defaults to 2.0. `sleep` is pluggable so unit tests drive it synchronously. `onAttempt` observer surfaces every failure for diagnostics.
  - **`waitFor(predicate, options)`** — time-bounded polling. Resolves with the predicate's first truthy value; on timeout throws `WaitTimeoutError` with the elapsed time, an operator-supplied `label`, and the last predicate value attached. The final sleep interval is capped to the remaining budget so the deadline fires at the documented moment, not `intervalMs` past it. Both `sleep` and `now` injectable.
  - **`expectSemanticallySimilar(actual, expected, opts)`** — Jaccard similarity over normalized tokens (lowercase, strip punctuation, drop stopwords). Default threshold 0.6 (tight; "approximately the same answer"). Throws `SemanticMismatchError` with both texts + the computed similarity + the threshold on mismatch. Custom stopwords accepted; pure-TS, no embedding dependency.
- Recorded D-009: flake classification is a caller-supplied callback rather than a thrown-class hierarchy. Same single-method-protocol seam pattern as the rest of the portfolio. Reversibility: cheap.
- `docs/patterns.md` — per-helper writeup (failure mode, API, behavior, when-not-to-use) plus a composition rule section and a calibration note for the semantic-assertion threshold. `test/demo-flake-patterns.test.ts` is the executable version of the composition example: flaky LLM (503 twice then succeeds) → retry budget recovers → semantic assertion on the paraphrased response → `waitFor` polls a delayed UI surface.
- 25 new tests in `test/support.test.ts` covering: retry budget returns on first success, retries flake then succeeds, hard errors short-circuit, exhaustion wraps with `RetryBudgetExhaustedError`, backoff multiplier grows the sleep, caller classifier overrides default, onAttempt observer is called for every failure, invalid policy rejected; default classifier categorizations across network/429/5xx/other; waitFor resolves on first truthy, throws with last value on timeout, awaits async predicates, caps the final sleep, rejects invalid timing options; semantic-assert passes on near-duplicate text, fails on unrelated text, error carries metadata, threshold knob raises/lowers the bar, invalid thresholds rejected, tokenize lowercase/strip/dropstops, custom stopwords replace default, Jaccard returns 1 for two empty bags, 1 for identical bags, intersection/union math. Plus the 1-test integration demo. Suite total 49 vitest (was 24), Playwright unchanged. Typecheck + lint clean.
- Public surface widened: root `src/index.ts` re-exports all three helpers + their error classes + types.
- README adds a `Flake-reduction patterns (#3)` section with a short code snippet showing all three composed; points at `docs/patterns.md` for the full writeup.

**Why this work, this session:** Issue #3 is a tightly-scoped 60-min issue that complements the existing cassette-based determinism layer — together they cover "deterministic when you can record, robust when you can't." With it shipped, the repo gains the test-runtime tools the example app (and any downstream caller) needs for non-cassette flows; the remaining `priority:med` issue (#5 CI tuning) requires actual CI metrics, which this session deliberately didn't tackle.

**Open questions / blockers:** None. The composition rule (retry → assert → wait) is documented + demoed; the calibration exercise for the semantic threshold is documented inline. A follow-up could add a stemming option to the tokenizer, but that's a polish item, not a blocker.

**Next session:** Issue #5 (sub-5-min CI) is the last `priority:med` open. Or loop to a different repo per the multi-issue prompt.

## 2026-05-18 — Issue #5: CI suite under 5 minutes total
**Duration:** ~25 min · **Branch:** `session/2026-05-18-issue-05` · **PR:** #10

- Restructured `.github/workflows/ci.yml` for sub-5-minute warm-cache wall time: added npm cache to the previously-uncached `example-app` job (the biggest single win), cached `example-app/.next/cache` on both Next-building jobs keyed on the lockfile + every file under `app/`, `lib/`, `components/` with `restore-keys` fallback, swapped every `npm install` for `npm ci`, and added a workflow-level `concurrency` group that cancels stale push-on-push runs.
- Each job ends with a per-job timing step that emits a duration `::notice` and writes a `**job:** Ns` row to `$GITHUB_STEP_SUMMARY`. The playwright row also reports `pw-cache-hit=true|false`. The "under 5 min" goal is now visible in the run's Summary tab — no log scrolling.
- New `docs/ci-timing.md` documents each cache, its key, what it skips, the expected warm-hit savings, and the invalidation rules of thumb. README gets a one-line `CI wall-time target: < 5 min on warm-cache runs` next to the existing CI badge, linked to the timing doc.
- D-010 records the GitHub-Actions-built-ins-only posture and the per-job-summary-row visibility decision.

**Why this work, this session:** #5 was the only remaining med-priority issue in the repo and a natural fit for a contained session. The "5 consecutive runs under 5 min" acceptance is post-merge — the PR is the *instrumentation* that makes verification cheap.

**Open questions / blockers:** The PR body explicitly flags that the 5-runs-under-5-min acceptance can't be closed inside the PR. JT (or the next session) should watch the Step Summary on the next 5 runs after merge and close the issue when the data lands.

**Next session:** Loop is at 4 shipped issues (plus one blocked-on-data skip). Budget allows for more — likely targets: nextjs-streaming-ai-patterns #5 (error recovery mid-stream) or a smaller cookbook issue. Will pick from build sequence next.

## 2026-05-18 — Issue #11: README truth pass + count-drift guard

**Duration:** ~20 min · **Branch:** `session/2026-05-18-2330-issue-11`

- Removed three stale fragments. "What this is" still framed #4 as "this layer" (PR-relative wording); rewritten as past tense describing today's full shipped set (toolkit + cassette, Playwright streaming tests, flake-reduction helpers, example app, sub-5-min CI). Quickstart had `# 24 tests pass — fully hermetic` hard-coded; real count drifted to 49 already; replaced with `# full hermetic vitest suite passes — no API key needed`. Demo section claimed the 60s capture was "pending the example app (#4)" — #4 closed; reframed to describe today's two-command runnable demo (`npm test` + Playwright e2e against the deterministic Anthropic stub) and tracked the captured asset as low-priority #12.
- Added `test/readme-snapshot.test.ts` (6 tests). Three invariants: every example-app / src / test path the README cites exists on disk, every `npm run <name>` invocation resolves to a real script in the appropriate `package.json`, and no bash code fence contains a `# <N> tests` comment. The third is the drift-mode-specific guard — the failure path was verified by reverting the Quickstart comment to a count-bearing form and watching the test fire with `bash fence contains a hard-coded test-count comment: # 24 tests`.
- 49 → 55 tests. `npm test`, `npm run typecheck`, `npm run lint`, `npm run build` all clean.

**Why this work, this session:** Closing the loop on today's portfolio-wide README hygiene pass — five other repos (`llm-cost-optimizer`, `prompt-regression-suite`, `rag-production-kit`, `nextjs-streaming-ai-patterns`, `agent-orchestration-platform`, `mcp-server-cookbook`) had matching drift modes fixed earlier in the day with similar snapshot/check tests. Catching the test-count drift in a dedicated guard means the future cleanup pass for *this* repo won't need to re-litigate the same lesson.

**Open questions / blockers:** Captured 60s asset still pending — owned by #12. Best done with screen-capture tooling rather than in an autonomous session.

**Next session:** Substantive feature work for this repo is done. Open issues are now #12 (low) only.

## 2026-05-20 — Issue #14: lock public surface (TS variant, library shape with `exports` field)
**Duration:** ~15 min · **Branch:** `session/2026-05-20-0351-issue-14`

- Added `test/public-surface.test.ts` (vitest, 4 test definitions → 8 test items after `it.each` over 5 README names). Third TS variant of the portfolio-wide hygiene pattern. This repo is shape-equivalent to `agent-orchestration-platform` (library with `src/index.ts` + dist build target), so the template was largely copy-paste; the only swap is `package.json#exports["."].import` instead of `package.json#bin` as the dist source-of-truth. Four axes: pkg version semver, every value export from `src/index.ts` defined and non-null at runtime, 5 README-quoted import names resolve (`installFromEnv`, `uninstall`, `expectSemanticallySimilar`, `waitFor`, `withRetryBudget`), exports field maps to `src/index.ts` via tsconfig `rootDir=src`/`outDir=dist`.
- Tamper-verified three axes: bad version, drop `installFromEnv,` line from `src/index.ts` re-exports (fires both value-exports and README-quickstart tests), bad exports target (`./dist/index-renamed.js`).
- Full suite 63/63 (was 55; +8 new), typecheck + lint clean.

**Why this work, this session:** Twelfth strike of the portfolio-wide public-surface hygiene pattern (9 Python + 3 TS). Completes coverage of every Python and TypeScript package surface in the portfolio.

**Open questions / blockers:** None — PR ready for review.

**Next session:** The TypeScript servers in `mcp-server-cookbook` (3 TS MCP servers) would need a separate pattern (`tsd` or `tsc --noEmit` snapshot) and are the only remaining un-locked TS surface; that's a follow-up effort.

## 2026-05-21 — Issue #12: 60-second walkthrough capture (script + smoke test; binary deferred to #16)
**Duration:** ~25 min · **Branch:** `session/2026-05-21-2323-issue-12` · **PR:** to be opened

- Added `scripts/capture_demo.sh` — bash driver, three surfaces. (1) `npx vitest run test/demo.test.ts test/record-replay.test.ts` shows the cassette replay flow + record→replay round-trip without recursing with the smoke test. (2) `scripts/missing_cassette_demo.ts` (invoked via `npx tsx`) installs the replayer against an empty fixtures dir and fetches `/v1/messages`, catches the real `MissingCassetteError` from `src/fetch-recorder.ts`, prints its message — D-005 is *demonstrated*, not just claimed. (3) `npm run test:e2e --prefix example-app` runs the Playwright streaming suite against the deterministic Anthropic stub (D-008); auto-skipped with a clear banner when chromium isn't installed locally, so the toolkit CI job can run the script.
- Added `test/capture-demo-smoke.test.ts` — 6 vitest tests. `spawnSync` the bash script with `CAPTURE_PACE_SECONDS=0 CAPTURE_SKIP_E2E=1`, assert exit 0, assert each surface's banner + distinctive output line. Surface 2 assertions pin both the helper's "caught MissingCassetteError" line AND the "no cassette found" / "In replay mode this is fatal" substrings from the error message — drift in either fires the test. Surface 3 assertion pins the explicit skip line. Tamper-verified: changing the surface 1 banner fires the matching assertion; reverted clean.
- Added `tsx` as a root devDep so surface 2's helper runs on Node 20 (CI) and Node 25 (local) alike without depending on a pre-built `dist/`. Extended `eslint.config.js` to include `scripts/**/*.ts` so the helper's type assertion parses.
- README "Demo" section: replaced the "pending" paragraph with the `bash scripts/capture_demo.sh` walkthrough explaining all three surfaces, the mode-pill / chromium prerequisite, and the binary-commit split to #16. `readme-snapshot.test.ts` still passes — the new `npm run test:e2e --prefix example-app` reference resolves to a real script in `example-app/package.json`, and the new bash fence carries no hard-coded test-count comment.
- Filed follow-up #16 — "run the script, ffmpeg-optimize the output, commit `docs/demo.{webm,mp4,gif}`, embed in README." Estimated 30 min, ridden by D-011.
- New core decision **D-011** — capture-via-deterministic-script-binary-deferred-to-followup. Mirrors D-012 in `nextjs-streaming-ai-patterns` and equivalent decisions in 5 sister repos earlier today. Full suite 69/69, typecheck + lint clean.

**Why this work, this session:** Seventh and last repo to land the `scripts/capture_demo.*` pattern today. Closes the script side of this repo's "Demo" quality-bar item. After this, every portfolio repo has the same capture-script pattern as the canonical answer to the README "Demo" placeholder, with binary recordings tracked as a per-repo low-priority follow-up.

**Open questions / blockers:** None for the engineering. #16 is a 30-min operational task gated on local Playwright chromium + ffmpeg.

**Next session:** Portfolio's v0.1 engineering quality bar is now essentially complete; remaining open issues across all 12 repos are the per-repo binary-recording follow-ups. The next autonomous session should either (a) consolidate the seven binary follow-ups into a single recording sweep, (b) start v0.2-style improvements driven by trending intake, or (c) survey the repos for under-documented decisions and write up the missing `core_decisions_human.md` entries.

## 2026-05-22 — docs/architecture.md claimed Playwright + flake-reduction were out of scope; both shipped weeks ago (#18)

**Duration:** ~30 min. **Issue:** [#18](https://github.com/jt-mchorse/ai-app-integration-tests/issues/18). **PR:** [#19](https://github.com/jt-mchorse/ai-app-integration-tests/pull/19).

The architecture doc was committed at the substrate-only PR and never reframed when Playwright tests (#2 CLOSED) and the `src/support/` flake-reduction helpers shipped. Four drift sites: directory diagram listed `src/` as 5 files and `test/` as 3 (reality: 6 and 8); the Example-app section said "Playwright is #2's scope, this PR ships the substrate" (Playwright shipped); "What this layer is NOT" listed Playwright and flake-reduction as out-of-scope (both shipped); an `# 14 tests` count-comment rot trap.

Rewrote the directory diagram to enumerate `src/support/`, all 8 test files, `example-app/e2e/`, and `scripts/`. Replaced the "Playwright is #2's scope" paragraph with the actual shipped split. Replaced "What this layer is NOT" with the genuinely-not bullets (not a hosted recording service; not a generic HTTP recorder) — both still accurate scope boundaries. Replaced `# 14 tests` with count-free phrasing.

Lock-against-drift: `test/architecture-doc.test.ts` (vitest, parallel to existing `readme-snapshot.test.ts`). Five invariants — path tokens resolve, four banned phrases absent, banned phrases hard-pinned, doc references at least one `src/support/` path, doc references at least one `example-app/e2e/` path. Tamper-verified.

Third architecture-doc-freeze fix this session, after `mcp-server-cookbook` #22 and `nextjs-streaming-ai-patterns` #18; all three same shape (arch doc commits at first PR and is never reframed when subsequent scope lands). Fifth drift fix of the session; thirteenth in the portfolio pattern. Open questions / blockers: none.


## 2026-05-23 — Architecture-doc lock gains active-decision-range + shipped-issue axes; backfills four D-NNNs and three issue refs (#20)

**Duration:** ~35 min. **Issue:** [#20](https://github.com/jt-mchorse/ai-app-integration-tests/issues/20). **PR:** TBD (this session).

`ai-app-integration-tests` is the **last of twelve repos** to gain the active-decision-range upper-bound axis on its architecture-doc lock — the pattern shipped first in `llm-eval-harness` (#32 just merged) and rolled out across the portfolio over the past two sessions. With this PR landed, all twelve portfolio repos carry the full upper-bound axis.

Two new invariants on `test/architecture-doc.test.ts`:

1. **Active-decision coverage.** Every non-superseded `D-NNN >= MIN_ACTIVE_DECISION_ID (= 2)` in `MEMORY/core_decisions_ai.md` must be cited at least once in `docs/architecture.md`. Regex parser (no YAML dep). `D-7`/`D-07`/`D-007` normalize to id 7.

2. **Closed-feature-issue coverage.** Every entry in `KNOWN_SHIPPED_ISSUES = [1, 2, 3, 4, 5]` (the five core deliverables per handoff §2: deterministic Anthropic replay, Playwright streaming tests, flake reduction, example-app, CI under 5 min) must be referenced. A sixth deliverable would require bumping the array; the hard-pin makes that unmissable.

Both `MIN_ACTIVE_DECISION_ID` and `KNOWN_SHIPPED_ISSUES` got their own hard-pin `it()` blocks so a loose edit can't widen the floor silently.

**Real drift caught on first run.** Four `D-NNN`s and three `#NN`s were missing from the doc:

- **D-007** (Next 15 App Router not Pages) — was implicit in the "Next.js 15 (app router, React 19)" prose; added `**D-007**` parenthetical.
- **D-008** (Playwright Anthropic stub via Next instrumentation hook, not the cassette layer) — the Playwright paragraph never explained *how* the deterministic stream gets into the browser context; backfilled the rationale.
- **D-009** (caller-supplied `classify` callback for flake classification) — the doc had `src/support/` paths in the directory diagram but no prose explaining the helpers; new "Flake-reduction helpers" section.
- **D-010** (CI caching, sub-five-minute goal) — the doc had no CI discussion at all; new "CI runtime" section.
- **#1** (deterministic Anthropic replay) — implicit throughout but never annotated; added to opening prose alongside D-002.
- **#3** (flake-reduction) — added in the new flake-helpers section.
- **#5** (CI under 5 min) — added in the new CI-runtime section.

Tamper-verified two ways: synthetic `D-099 superseded_by: null` appended to the decisions file → axis 4 fires naming `D-099`; `sed -i.bak 's/#1[^0-9]/_X/g'` stripping `#1` → axis 5 fires naming `#1`. A BSD-sed gotcha — `\b` word-boundary isn't supported — surfaced when the first attempt silently changed nothing; switched to the explicit `[^0-9]` look-behind shape.

Full vitest: 81/81 green (was 77 — gained 4 from the new axes). eslint clean. `tsc --noEmit` clean.

**Why this work, this session:** Second of two issues in this DAY session (first was `mcp-server-cookbook` PR #26, same axis pattern). Closes the last gap in the portfolio-wide active-decision-range upper-bound axis. With this and #26 merged, all twelve repos carry the full lock shape.

**Open questions / blockers:** None — PR ready for review.

**Next session:** The architecture-doc lock pattern is complete across the portfolio. Next sessions can pivot to other hygiene gaps, or wait for JT to direct (the only remaining open issues across all twelve repos are the seven priority:low operator-supplied 60-second demo GIFs — outside Cowork's reach).

## 2026-05-24 — Issue #22: `withRetryBudget` validates `backoffMultiplier`; `x-goog-api-key` joins the redaction allowlist

**Duration:** ~10 min. **Issue:** [#22](https://github.com/jt-mchorse/ai-app-integration-tests/issues/22). **Branch:** `session/2026-05-24-1548-issue-22`.

Two small parity / defensive gaps in the test-support modules. `withRetryBudget` was validating `maxAttempts >= 1` and `backoffMs >= 0` at function entry but not `backoffMultiplier` — a caller passing `0` zeroed-out exponential backoff after the first attempt, and a negative or non-finite multiplier produced alternating-sign / NaN backoffs via `Math.pow` that then poisoned the `sleep()` call. The undefined-default path (→ 2.0) is unchanged; only user-supplied values are validated, so callers that don't pass the field see no behavior change.

Separately, `SENSITIVE_HEADER_NAMES` was missing `x-goog-api-key` — the canonical header for Google Gemini / Vertex AI and Anthropic-via-Vertex SDK flows. A cassette recorded against a Google API today would have committed the key value. The redaction set now covers the four major AI provider header conventions: Anthropic native, OpenAI, AWS Bedrock (`x-amz-security-token`), and Google.

Three new tests: two on the multiplier guard (zero/negative reject; sub-1.0 valid because the guard is `> 0` not `>= 1.0`, so deliberate decay is supported); one on the redactor (mixed-case `X-Goog-Api-Key` redacts via the existing case-insensitive lower-key contract).

**Why this work, this session:** Eighth Phase B+C target of a 180-min day session — second TS frontend target after `nextjs-streaming-ai-patterns` #23. Same pattern as the day's earlier work: a previously-shipped capability didn't extend a small inch further than it should have. The session as a whole has been a sweep of these inch-gaps across the portfolio.

**Open questions / blockers:** none — PR ready for review.

**Next session:** Wrap. Remaining repos for the loop (if continuing): `rag-production-kit`, `chunking-strategies-lab`, `vector-search-at-scale`, `llm-cost-optimizer` — all touched in Phase A this morning so the natural-rotation candidates are spent for now.

## 2026-05-25 — Issue #24: support/ range validators extended to finiteness
**Duration:** ~30 min · **Branch:** `session/2026-05-24-issue-24`

- Three existing range validators in `src/support/` checked sign-direction only. NaN and ±Infinity slipped past every guard, silently degrading test guarantees. The worst case was `expectSemanticallySimilar` with `threshold = NaN` — the check `threshold < 0 || threshold > 1` fails both arms (NaN comparisons are always false), so threshold passes, then `similarity < NaN` is also false, so the assertion *always passes regardless of input* — silently vacuous. A test author passing a NaN (from a config-derived value, a bad division, an empty env var) ends up with an assertion that looks fine until a real regression slips through review.
- `waitFor` with `timeoutMs = NaN` made the polling loop never time out; `+Infinity` hung `setTimeout` until CI's outer timeout. `withRetryBudget` with `maxAttempts = NaN` made the for-loop never execute and threw `RetryBudgetExhaustedError(NaN, undefined)`; with NaN backoffs poisoned `Math.pow` into NaN, then `setTimeout(NaN)` coerced to 0 and silently abandoned the schedule. Also `maxAttempts = 2.5` was accepted and silently rounded by the integer attempt counter.
- Tightened each callsite to require `Number.isFinite` (plus `Number.isInteger` for `maxAttempts`). Error messages updated from "must be >= 0" / "in [0, 1]" to "must be a finite number ..." so callers can grep the new contract. Public surface unchanged for valid inputs — every prior accepted value remains accepted.
- 19 new tests in `test/support.test.ts` under an issue-`#24` block: `test.each` over per-field bad-value tables (NaN, +Infinity, -Infinity, fractional for `maxAttempts`); boundary acceptance regressions per validator. Full suite 103/103 (was 84). Typecheck + ESLint clean.

**Why this work, this session:** Fifth (and final unvisited-tonight) Phase B+C target in the 360-min night session. All five repos that hadn't received attention earlier today now have a contract-tightening PR. Follow-up to #22 which added the sign-only validation; extending to finiteness is the natural next move and lines up with eleven sister PRs across the portfolio.

**Open questions / blockers:** none — PR ready for review.

**Next session:** All five originally-unvisited-tonight repos closed; the loop can now deepen on already-touched repos (each picked up one issue tonight) for more contract-tightening or pivot to a different harm class. Many candidates remain — cassette layer numerics, fetch-recorder limits, eslint rule add for "no sign-only finite checks."

## 2026-05-26 — Issue #26: installRecorder/installReplayer hosts validation closes the install-layer silent-degradation gap
**Duration:** ~25 min · **Branch:** `session/2026-05-26-0020-issue-26`

- `installRecorder({ hosts: [] })` and `installReplayer({ hosts: [] })` previously silently degraded to pass-through. `?? DEFAULT_HOSTS` short-circuits only on `undefined`, not on empty arrays. The resulting `new Set([])` had no entries; `shouldIntercept` returned `false` for every URL; **every fetch fell through to the real upstream**. Tests pass green while actually hitting live APIs in CI. Same harm class as D-005 (missing-cassette-is-fatal) but at the install layer above.
- Added a `validateHosts(hosts, fnName)` helper to `src/install.ts`. Skips when `hosts === undefined` (default path preserved). Throws with the function name on `length === 0`; throws with the function name + element index on any element that isn't a non-empty string. Element validation closes the TypeScript-escape cases — `[null]`, `[42]`, `["api.x.com", ""]` etc.
- `installRecorder` and `installReplayer` call `validateHosts` as their **first** statement, before the `originalFetch` capture. The ordering matters: rejection must not leave `globalThis.fetch` in a broken state. An explicit ordering pin in tests asserts `globalThis.fetch` is unchanged after a rejected install.
- New `test/install.test.ts` (23 tests): symmetric reject/accept matrices for both install functions (covering `[]`, `[""]`, `["...", ""]`, `[null]`, `[42]`, `[true]`, `[undefined]`; acceptance over 1-3 valid hosts; undefined-default preservation; explicit-undefined preservation), plus the ordering pin block. Full suite 103 → 126. Typecheck clean.

**Why this work, this session:** Ninth Phase B+C target in the 360-min night session. Different harm class than the #24 finiteness sweep on this repo — closes an install-layer silent-degradation path. Picked via build-sequence #12 (the last repo); completes the validation-sweep loop — every portfolio repo now has either a Phase A merge (4) or a Phase B+C PR (8) tonight.

**Open questions / blockers:** none — PR ready for review.

**Next session:** The validation-sweep arc has comprehensively touched all 12 repos this night session. Next-session candidates: a portfolio-ops MEMORY update reflecting this session's scope, or a pivot away from validation (the prior session memory called this out as the next direction).

## 2026-05-26 — Issue #28: Atomic CassetteStore.write closes the cassette-corruption blind spot
**Duration:** ~20 min · **Branch:** `session/2026-05-26-1537-issue-28`

- `CassetteStore.write` (src/io.ts:18) used `fs.promises.writeFile` directly. A SIGINT/OOM/disk-full mid-record leaves the cassette JSON zero-length or partial. The harm class extends D-005 (`missing-cassette-is-fatal`): the existing replay guard catches filename-vs-contents mismatches, but a partial-write where the truncation lands *after* `schema_version` and `request_hash` were already written will parse, return a partial object with missing message bodies, and **silently serve garbage** at replay time. That mode escapes the existing integrity check.
- Added a private `atomicWriteFile(target, data)` helper at the bottom of `src/io.ts` — same shape as `mcp-server-cookbook/servers/filesystem-sandbox/src/atomic_write.ts` (#36) and the four Python helpers landed earlier this session. Private placement keeps the public surface tight.
- Routed `CassetteStore.write` through it. Dropped the now-redundant `fs.mkdir(opts.dir, ...)` — the helper handles parent dir creation.
- 6 new tests in `test/atomic_cassette_write.test.ts`. The load-bearing one is `rename failure during overwrite preserves the pre-existing cassette bitwise`: write a cassette, capture bytes, simulate `fs.rename` failure on a re-record, assert (a) on-disk content is bitwise identical via `Buffer.equals` and (b) `store.read` returns the ORIGINAL response body (not the MUTATED). Two independent checks proving the same property — corrupting an old cassette during a re-record (the natural operator Ctrl+C path) cannot lose test coverage silently. Full vitest suite 126 → 132 passing. Typecheck clean. ESLint clean.

**Why this work, this session:** Sixth Phase B+C target in today's 180-min DAY session, second TypeScript implementation in the atomicity arc. Cassettes are the test repo's analogue of the cost-bench artifacts / eval JSONs / snapshot YAMLs that the four Python PRs closed earlier — same harm class, same fix shape.

**Open questions / blockers:** none — PR ready for review.

**Next session:** Atomicity arc now spans six repos (four Python, two TypeScript). Two TypeScript repos with plausible candidates remain — `agent-orchestration-platform` (trace artifacts to disk if any) and `nextjs-streaming-ai-patterns` (probably no writes, SSR-only). Worth a quick survey to determine if they're actually candidates before committing to a 7th PR. Otherwise pivot to a different harm class.

## 2026-05-26 — Issue #30: README decision-range upper-bound lock (final)
**Duration:** ~6 min · **Branch:** `session/2026-05-26-2341-issue-30`

- Added `test/readme-decision-range.test.ts`.
- Added `D-002…D-011` citation under `## Architecture`.

**Why this work, this session:** Completes the portfolio at 12 of 12 repos — the drift class that surfaced in python-async-llm-pipelines PR #39 (D-011 landed without README range bump) can no longer recur silently anywhere.

**Open questions / blockers:** none.
**Next session:** Portfolio invariants saturated again; pivot.

## 2026-05-27 — Issue #32: CONTRIBUTING.md cadence-wording propagation
**Duration:** ~3 min · **PR:** #33

- Replaced pre-D-008 `~60-minute session cap` line with D-008 (180/360 min, multi-issue loop) and D-004 (Phase A PR auto-merge) wording, matching the bootstrap template post-portfolio-ops#3.

**Why this work, this session:** Iteration in the autonomous NIGHT session propagation arc for portfolio-ops#3.

**Open questions / blockers:** none.

**Next session:** continue portfolio propagation.

## 2026-06-02 — Issue #34: validateRecorderOptions + validateReplayerOptions (factory-layer parity)
**Duration:** ~22 min · **Branch:** `session/2026-06-02-0342-issue-34`

- Added `validateRecorderOptions(opts)` and `validateReplayerOptions(opts)` in `src/fetch-recorder.ts`, invoked at the top of `createRecorderFetch` / `createReplayerFetch`. Mirrors the installer-layer `validateHosts` shipped in #26 — extends the silent-pass-through harm-class closure one layer down to the factories that direct callers (custom embed, alternative install paths) reach. The harm class: `createRecorderFetch({ store, hosts: new Set() })` silently makes every fetch pass through to upstream because `shouldIntercept` returns false on an empty Set — **no cassettes are ever written, tests pass green while actually hitting live APIs**. Worst shape for the repo's purpose. The error message names the harm directly so operators reading the throw understand the *why*.
- Store check is duck-typed (`isStoreLike` checks `read` + `write` are functions) so the factory doesn't have to import `CassetteStore` for an `instanceof` — keeps the factory's concrete-class footprint at zero and lets test fakes satisfy the contract without subclassing.
- Layered defense: the installer-layer #26 gate fires first on the `installRecorder({ hosts: [] })` path with its own message; the factory-layer #34 gate is the backstop. Tests explicitly assert the installer-layer error message is still seen on the installer path, so the two layers don't collide on the same call site.
- 20 new vitest cases in `test/fetch-recorder-validation.test.ts`: 4 store checks (recorder), 6 hosts checks (recorder), 3 replayer reuses (covers the same per-field surface as a sanity check that the second factory has identical posture), 2 construction-time gates (recorder + replayer), 3 installer round-trip acceptance regressions. Full suite 153/153 pass (was 133).
- `docs/architecture.md` "fetch-recorder" paragraph gains a bullet citing #34 and #26 alongside. `KNOWN_SHIPPED_ISSUES` arch-doc pin unchanged at (1,2,3,4,5) because #34 is a parity propagation, not a new core deliverable. No new `D-NNN` — pure extension of the established posture to the layer below.

**Why this work, this session:** Iteration 4 of the night session loop. `ai-app-integration-tests` was the last untouched-since-2026-05-27 candidate (position 12 in build sequence). The #26 silent-pass-through closure is one of the load-bearing safety invariants in this repo — its factory-layer counterpart was the only direct-caller surface that could still produce the harm. Closing it saturates the protection.

**Open questions / blockers:** none — ready for review.

**Next session:** All four untouched-since-2026-05-27 repos (vector-search-at-scale, mcp-server-cookbook, nextjs-streaming-ai-patterns, ai-app-integration-tests) closed this run. Future iterations: pivot back to the recently-touched repos for any next-tier parity opportunities, or pick from the existing low-priority demo-capture issues if operator unblocks them.

## 2026-06-17 — Issue #36: Workflow YAML-parseability lock
**Duration:** ~6 min · **Branch:** `session/2026-06-17-1934-issue-36`

Added `test/workflows-yaml-parseable.test.ts` (vitest, 3 tests for
`ci.yml`) and pulled `js-yaml` + `@types/js-yaml` into
`devDependencies`. Mirrors `agent-orchestration-platform#42` and
`nextjs-streaming-ai-patterns#34`.

**Why this work, this session:** Twelfth and final hop of the
`portfolio-ops#30` propagation arc — every portfolio repo now carries
the lock.

**Open questions / blockers:** none — PR #37 open.

**Next session:** with the propagation arc complete, future sessions
return to per-repo feature work. The lock test grows naturally as new
workflow files are added.

## 2026-06-18 — Issue #38: timeout-minutes guard + lock test
**Duration:** ~15 min · **Branch:** `session/2026-06-18-0339-issue-38`

- Added `timeout-minutes` to every job in `ci.yml`: `toolkit` 15, `example-app` 20, `playwright` 25, `no-leaked-secrets` 15, `memory-check` 15. `playwright` is the heaviest (Chromium install + production Next.js build + multi-test e2e).
- Added `test/workflows-timeout-minutes.test.ts` — 16 new tests (1 smoke + 5 jobs × 3 invariants).

**Why this work, this session:** tenth hop in the portfolio-wide timeout-minutes propagation arc; fourth Vitest hop. After this lands, only `portfolio-ops` itself remains.

**Open questions / blockers:** none.

**Next session:** the last hop — propagate the lock to `portfolio-ops` itself.

## 2026-06-18 — Issue #40: workflows-concurrency lock (final hop, 13/13)
**Duration:** ~15 min · **Branch:** session/2026-06-18-1917-issue-40

- Added `test/workflows-concurrency.test.ts` mirroring the canonical
  TS shape from `nextjs-streaming-ai-patterns`: vitest + js-yaml,
  parametrized over `.github/workflows/*.yml`, three per-file
  invariants (block exists, `group` is non-empty string,
  `cancel-in-progress` is the YAML bool `true`), plus a smoke-discovery
  boundary that fails loudly on an empty fixture set.
- vitest run: 172 → 176 tests, no regressions.

**Why this work, this session:** This repo's `ci.yml` already had the
concurrency block from an earlier session, so the runtime behavior was
correct, but the lock test that would catch removal in a future PR
was the only gap in the 13/13 portfolio-wide concurrency-lock arc.
Surfaced during the 2026-06-18 day session's Phase A review pass when
the 12 propagation PRs from `llm-eval-harness#64` landed across the
other 12 repos.

**Open questions / blockers:** none. Test count 172 → 176.

**Next session:** the portfolio-wide PR-time silent-rot prevention arc
is now at 13/13 for all three invariants (yaml-parseable, timeout-
minutes, concurrency). Future work should pivot away from lock
propagation onto either real product features in priority-tier repos
or a new fingerprint shape if one is identified.

## 2026-06-22 — Issue #42: normalizeUrl — canonicalize repeated same-key query params
**Duration:** ~25 min · **Branch:** `session/2026-06-22-1931-issue-42`

- Found via a Phase A Explore-subagent sweep over the toolkit (cassette/fetch-recorder/io/install/retry-budget/semantic-assert/wait-for) — the only open issue (#16) is a `priority:low` demo-capture binary not doable headless, so the dogfood pattern surfaced real work instead. `normalizeUrl` sorted query params by key only; since JS sort is stable, repeated same-key params (`?tag=a&tag=b`) kept their input order, so that and `?tag=b&tag=a` normalized and hashed differently — a replay miss that throws `MissingCassetteError` under D-005 (no silent fallback), violating the canonicalization contract on `NormalizedRequest.url`.
- Fix: break the key-sort tie by value, consistent with the existing by-key sort and `canonicalize`'s recursive body-key sort. The existing "preserves repeated query params" test only checked value *presence*, not order — so the gap was unguarded. Tightened it to assert canonical order and added `normalizeUrl` order-equivalence + `hashRequest` hash-equality tests across the two orderings. Both fail pre-fix. Suite 176 → 178, tsc + eslint clean. PR #43 ready.

**Why this work, this session:** the repo's only open issue is a headless-impossible demo capture; a dogfood sweep found a real replay-correctness bug in the cassette matching contract — strictly higher value than no work.

**Open questions / blockers:** none.

**Next session:** the URL canonicalization is now order-complete for both cross-key and same-key params. No further `normalizeUrl` lead; broader URL canonicalization (trailing-slash, default-port, percent-encoding case) is not a known failure mode and was deliberately deferred.

## 2026-06-22 — Issue #44: fetch-recorder — captureSse never flushed the streaming TextDecoder
**Duration:** ~15 min · **Branch:** `session/2026-06-22-2343-issue-44`

- Found via a Phase A dogfood Explore agent over the cassette layer, then verified with a Node TextDecoder repro. `captureSse` decoded the SSE body with `decoder.decode(value, { stream: true })` in the read loop but never called the final `decoder.decode()` flush. With `stream: true`, an incomplete trailing multibyte UTF-8 sequence stays buffered inside the decoder; without the flush it was silently dropped from the recorded body when a stream ended mid-character (a truncated/aborted recording). Cross-chunk multibyte splits were already handled; only the end-of-stream case lost bytes.
- Fix: add the standard final `buf += decoder.decode()` flush after the loop so buffered bytes surface as U+FFFD instead of vanishing. Regression test ends an SSE stream on an incomplete multibyte chunk and asserts the recorded + replayed body preserve the replacement char; it fails pre-fix. Suite 178 → 179, tsc + eslint clean. PR #45 ready.

**Why this work, this session:** the portfolio is saturated; a dogfood sweep of the cassette recorder surfaced a real silent-data-loss gap (the textbook streaming-decoder flush omission). Low reachability (only a truncated stream ends mid-character) so filed priority:low, but a genuine correctness fix with a clean standard-pattern resolution.

**Open questions / blockers:** none.

**Next session:** no further `fetch-recorder` lead; the decoder is now flushed at end-of-stream. URL canonicalization (from #42) and the demo-capture binary (#16) remain the only open items.

## 2026-06-23 — Issue #46: secret scanner missed Google (AIza…) API keys
**Duration:** ~15 min · **Branch:** `session/2026-06-23-0401-issue-46`

- Closed a consistency gap in `assertNoLeakedSecrets`. It scans the whole serialized cassette but only knew the `sk-`/`sk-ant-`/`Bearer` shapes. Issue #22 had already brought Google keys into the redaction scope (`x-goog-api-key`), yet a Gemini/Vertex key (`AIza…`) leaking through a non-redacted channel — e.g. a 400 error body echoing the submitted key — passed the scanner and would be committed into a cassette.
- Added the `AIza…` pattern (open-ended length, matching the `sk-…{32,}` style). Added a response-body leak test mirroring the existing `sk-ant` one. Red pre-fix, green post-fix. Suite 179 → 180, tsc + eslint clean.

**Why this work, this session:** found by a different-angle second pass in the night session's Phase A dogfood wave (first pass on this repo was clean). A real silent secret-leak-into-VCS gap on a security-critical guard.

**Open questions / blockers:** none.

**Next session:** trailing-dot FQDN gap in `shouldIntercept` is too low-reachability (no SDK emits trailing dots, fails loudly in replay) to file.

## 2026-06-23 — Issue #48: fetch-recorder host matching was case-sensitive
**Duration:** ~20 min · **Branch:** `session/2026-06-23-1950-issue-48`

- A Phase A dogfood sweep of the fetch-recorder path found that `shouldIntercept` compared the always-lower-cased `URL.hostname` against a hosts Set taken verbatim from the caller. A mixed-/upper-case host entry never matched, so the recorder silently degraded to pass-through (tests green, live API hit, no cassette) — the same harm class the existing `validateHosts` guards prevent.
- Added a `normalizeHosts` helper and lower-cased the host set once in each factory (`createRecorderFetch`/`createReplayerFetch`), covering both the install helpers and direct callers. Added recorder + replayer tests with mixed-case hosts. Suite 180 → 182, eslint + tsc clean.

**Why this work, this session:** sixth dogfood find of the DAY session, on a TypeScript repo whose surface the night-session Python waves hadn't deeply probed.

**Open questions / blockers:** none.

**Next session:** none specific to this issue.

---
## 2026-06-25 — Issue #50: query-param sort used localeCompare → non-reproducible cassette hash
**Duration:** ~25 min · **Branch:** `session/2026-06-25-1525-issue-50`

- `normalizeUrl` (in `src/cassette.ts`) sorted query parameters with `String.prototype.localeCompare`, whose ordering depends on the runtime's default ICU locale. The request hash (`hashRequest` over `{method,url,body}`) was therefore not stable across environments — a cassette recorded under one locale could normalize the same URL to a different param order under another, hash differently, and fail replay with `MissingCassetteError`. It also diverged from `canonicalize`, which sorts body keys with the default code-unit `.sort()`.
- Replaced `localeCompare` with a locale-independent `compareCodeUnits` helper for both the key sort and the same-key value tie-break, matching `canonicalize`'s ordering. Existing `normalizeUrl` tests used only lowercase ASCII keys (where the two orderings agree), so the bug was invisible — added two mixed-case regression tests (exact code-unit output; param order equals `canonicalize` body-key order). Red-without / green-with on this en-US runtime; suite 182 → 184, eslint + tsc clean.

**Why this work, this session:** ai-app-integration-tests was the earliest repo in build sequence among those >36h stale (priority tier all <18h fresh after this run's earlier work; mcp-server-cookbook #54/#55 human-blocked decision-revisit, skipped per D-007; this repo's only open issue #16 is a human-blocked demo-binary capture). The recorder's determinism is the repo's core promise, and this was a real cross-locale hash-stability gap in it.

**Open questions / blockers:** none.

**Next session:** URL fragment / default-port / non-JSON-body (`URLSearchParams`) normalization are separate, lower-value matching edge cases if the recorder's matching surface is revisited.

## 2026-06-27 — Issue #54: proxy-authorization / api-key credentials leak into cassettes
**Duration:** ~20 min · **Branch:** `session/2026-06-27-0026-issue-54`

- `SENSITIVE_HEADER_NAMES` redacted `authorization` but not `proxy-authorization` (RFC 7235 proxy creds, typically a prefix-less `Basic …` value) or the bare `api-key` header (Azure OpenAI's prefix-less 32-hex key). `redactHeaders` redacts by exact name and the `assertNoLeakedSecrets` scanner only matches prefixed shapes (sk-/Bearer/AIza), so a Basic proxy credential or an Azure key passed through **both** layers and was written verbatim to a committed cassette — defeating D-004 (committed cassettes never carry credentials). Reproduced through both layers.
- Fixed by adding `proxy-authorization` and `api-key` to `SENSITIVE_HEADER_NAMES`, plus a prefix-less `Basic` pattern to `API_KEY_PATTERNS` so a Basic credential leaking through any un-redacted channel (e.g. an echoed proxy-407 error body) still trips the scanner. 3 regression tests; suite 186 → 189, typecheck + eslint clean.

**Why this work, this session:** eighth issue of a multi-issue DAY run. The three preceding non-tier dogfoods (embedding-model-shootout, python-async-llm-pipelines, agent-orchestration-platform) all came back clean — healthy, mature repos with no fabricated work — so this real, security-relevant finding in ai-app-integration-tests was the payoff of the final pass.

**Open questions / blockers:** none. Saturation signal — 3 of 4 non-tier repos dogfooded this run were clean; the non-tier set is mature and marginal bug yield is dropping.

**Next session:** mcp-server-cookbook #54/#55 remain JT-decision-blocked (D-007); broader prefix-less-key scanning (generic 32+ hex) was deliberately deferred here for false-positive risk.

## 2026-06-27 — Issue #56: normalizeUrl leaks the URL fragment into the request key
**Duration:** ~20 min · **Branch:** `session/2026-06-27-0352-issue-56`

- `normalizeUrl` canonicalized query-param order but left the URL fragment (`#...`) in the returned string, which feeds `hashRequest`. The fragment is never sent to the server (RFC 3986 §3.5 / WHATWG fetch), so two requests differing only by fragment are wire-identical yet hashed differently — a cassette recorded with a fragment misses on replay (`MissingCassetteError`, D-005 throws). Same canonicalization class as the query-param ordering fix (#42/#51), one field over.
- Fixed by adding `u.hash = ""` next to the existing `u.search = ""` (one line). Added a normalizeUrl unit test and a record-with-fragment / replay-without round-trip test. npm test 189 → 191, tsc + eslint clean. Filed the secondary `__raw_body__` sentinel-collision finding as low-priority #57 (file-and-defer).

**Why this work, this session:** eighth issue of a multi-issue NIGHT run; a clean one-line request-keying fix surfaced by a parallel dogfood agent.

**Open questions / blockers:** none.

**Next session:** request normalization now ignores the fragment; the `__raw_body__` sentinel collision (#57) remains open as low-priority.

## 2026-06-27 — Issue #57: raw-body vs JSON-body cassette hash collision
**Duration:** ~25 min · **Branch:** `session/2026-06-27-2312-issue-57`

- A non-JSON request body was wrapped as `{"__raw_body__": <text>}` before canonicalization, so a raw `foo` hashed the same as a real JSON `{"__raw_body__":"foo"}` — the second recording overwrote the first and replay served the wrong response.
- Fixed by storing raw bodies as plain text and adding a `bodyEncoding: "json" | "raw"` discriminator on `NormalizedRequest`, a sibling field no caller JSON can forge. `hashRequest` folds it in only for raw bodies, so existing JSON/no-body cassette hashes are unchanged (no re-record needed).
- Added 3 tests (hash split + hash stability + record→replay two-cassette round trip). Suite 191 → 194, typecheck + lint clean.

**Why this work, this session:** It was the only pre-triaged, autonomously-fixable bug — all `priority:high` issues across the portfolio are `decision-revisit` items needing JT input, and the demo issues need video capture.

**Open questions / blockers:** none for this issue. The literal-`null`-body edge is deferred (pre-existing, more contrived).

**Next session:** Portfolio is saturated for autonomous high-priority work; continue dogfood→file→fix on priority-tier repos.

## 2026-06-28 — Issue #60: secret scanner missed credentials ending in a non-word char
**Duration:** ~20 min · **Branch:** `session/2026-06-28-0356-issue-60`

- Every `API_KEY_PATTERNS` regex ended in `\b`, but the charclasses can end in non-word chars (`=` base64 padding, `+`/`/`/`-`/`.`). `\b` can't anchor between two non-word chars, so a credential ending in such a char — when short enough that the trailing char is needed to hit `{N,}` — slipped the scanner and leaked into a committed cassette. Reproduced with `Basic YWJjOmRlZmdoaWo=` (base64 of `abc:defghij`): `assertNoLeakedSecrets` did not throw.
- Fixed by removing the trailing `\b` from all five patterns; leading `\b<prefix>` + `{N,}` still bound the match start/length, and dropping the trailing anchor only widens coverage — the safe direction for the D-004 leak guard. +3 tests; full toolkit (197) green, lint + typecheck clean.
- Found via the third Phase A dogfood wave (security-relevant; HIGH).

**Why this work, this session:** a HIGH-severity credential-leak gap in the belt-and-suspenders guard whose whole job is to keep secrets out of git.

**Open questions / blockers:** none.

**Next session:** —

## 2026-06-28 — Issue #62: read() crashed with a TypeError on a null-content cassette
**Duration:** ~20 min · **Branch:** `session/2026-06-28-1628-issue-62`

- `CassetteStore.read` cast `JSON.parse(raw)` to `CassetteV1` and dereferenced `.schema_version` with no null/object guard. A cassette file whose top-level JSON is `null` (a plausible partial-write/hand-edit artifact) made `JSON.parse` return `null`, so `null.schema_version` threw `TypeError: Cannot read properties of null` — the exact cryptic crash the integrity guards exist to replace. Array/string/number top-levels already got a (misleading) `schema_version undefined` error; only `null` crashed. And since `read` returns `CassetteV1 | null` where `null` means ENOENT ("no cassette"), a corrupt `null` file must fail loudly, not be mistaken for missing.
- Fixed by guarding the parse result before the integrity checks: `null` / non-object / array now throw a clean `Error` naming the actual kind, which also upgrades the array/string/number cases to the accurate "did not parse to a cassette object" message. Added a parametrized regression test (null/array/string/number → clean Error, not TypeError) plus a happy-path round-trip; the 4 cases were proven to fail pre-fix. Full toolkit 202 passed, typecheck + lint clean.

**Why this work, this session:** seventh substantive issue of a multi-issue DAY run and the final repo dogfooded — completing a sweep of all 13 portfolio repos this session (5 of which yielded a real bug; the rest were verified clean or appropriately deferred). A genuine robustness defect: the load-bearing replay loader crashed cryptically on corruption it was meant to surface cleanly.

**Open questions / blockers:** none.

**Next session:** continue the loop if time remains.

## 2026-06-28 — Issue #64: URL userinfo credentials leaked into cassettes in cleartext
**Duration:** ~22 min · **Branch:** `session/2026-06-28-2344-issue-64`

- `normalizeUrl` stripped the fragment but left URL **userinfo** (`user:pass@host`) intact, so a credentialed request URL was written to the cassette in cleartext and committed to git. The same Basic credential sent as an `Authorization`/`proxy-authorization` header is redacted — but as URL userinfo it slipped both layers (no `API_KEY_PATTERN` matched a `user:pass@` shape), so `assertNoLeakedSecrets` never threw. A direct violation of D-004's two-layer no-leaked-credential guarantee.
- Fixed primarily by stripping `username`/`password` in `normalizeUrl` (fail closed, mirroring the fragment strip; userinfo is non-wire-distinguishing so replay parity is preserved). Added a tightly-anchored `scheme://user:pass@` pattern to `assertNoLeakedSecrets` as the belt-and-suspenders second layer, anchored on `//` to avoid false-positives on JSON emails/timestamps. 3 tests (strip + replay parity; scanner catch; no false positive). Toolkit 202 → 205, typecheck + lint clean.

**Why this work, this session:** fourth issue of a multi-issue DAY run. With priority-tier autonomous work exhausted, a third non-tier dogfood round found prompt-regression-suite clean and surfaced this credential-leak parity gap in ai-app-integration-tests.

**Open questions / blockers:** none.

**Next session:** continue the loop if time remains. Secondary low-confidence note (not filed): `hashRequest` collides a no-body request with one whose body is the literal JSON `null` — same class as #57, only reachable for the unusual literal-`null` body.

## 2026-06-29 — Issue #66: architecture.md said three redaction regexes, but six ship
**Duration:** ~9 min · **Branch:** `session/2026-06-29-0403-arch-redaction-regex-count`

- `docs/architecture.md` said the cassette body scan rejects on "three regexes" (sk-/sk-ant-/Bearer), but `API_KEY_PATTERNS` is six — AIza (#22), Basic (#54), and URL userinfo (#64) were added later without updating the doc. Enumerated all six. The matching phrasing in `core_decisions_human.md` is append-only decision history (the patterns extended D-004), left as-is.

**Why this work, this session:** eleventh issue of the night run, from the second parallel doc-contract subagent batch.

**Open questions / blockers:** none.

**Next session:** the documented redaction-regex count matches the shipped `API_KEY_PATTERNS`.

## 2026-06-29 — Issue #68: recorder/replayer crashed on null-body statuses (204/205/304)
**Duration:** ~25 min · **Branch:** `session/2026-06-29-2353-issue-68`

- Per the Fetch spec, a null-body status (204 No Content, 205 Reset Content, 304 Not Modified) forbids any response body — `new Response` throws a `TypeError` even for an empty-string body, only `null` is accepted. The recorder and replayer built `new Response(body, { status })` with `body === ""` for these statuses, so a valid 204 (e.g. a `DELETE`) crashed with a raw `TypeError` from inside `globalThis.fetch` instead of round-tripping. Every existing test used status 200, so the class was never exercised.
- Reproduced both the record and replay crashes firsthand end-to-end, then fixed with a `NULL_BODY_STATUSES` set + `bodyForStatus(status, body)` helper returning `null` for those statuses, applied at all four `new Response(...)` sites (non-streaming record, SSE record, non-streaming replay, SSE replay). 3 lock tests (record+replay for 204/205/304), all confirmed failing pre-fix. Suite 205 → 208, tsc + eslint clean.

**Why this work, this session:** fifth substantive issue of a multi-issue DAY run. Priority tier was exhausted, so rotated through non-tier repos; a dogfood hunter surfaced this spec-conformance crash, verified firsthand before acting.

**Open questions / blockers:** none.

**Next session:** continue the loop; this run's sweep found the portfolio otherwise deeply saturated (6 of 8 hunted repos clean).

## 2026-07-01 — Issue #70: JSON-null request body collided with a no-body request (wrong replay)
**Duration:** ~25 min · **Branch:** `session/2026-07-01-1928-issue-70`

- `hashRequest` folded the `bodyEncoding` tag into the request hash only for *raw* bodies. A `POST` whose body is the JSON literal `null` normalizes to `{ body: null, bodyEncoding: "json" }`, and a request with no body normalizes to `{ body: null }` with no tag — both canonicalize to `body:null`, so dropping the `"json"` tag made them hash identically. The recorder then overwrote one cassette with the other and the replayer served the wrong response. It's the exact #57 raw-vs-JSON collision class, one value over: every *other* JSON body is non-null so can't collide with no-body, but a literal `null` slips through. Reproduced firsthand end-to-end (only one cassette written; the null-body request replayed the no-body response).
- Fixed by widening the fold condition to also cover a present body that canonicalizes to `null` (`bodyEncoding !== undefined && body === null`). Only the buggy json-null hashes change; every non-null JSON-body, no-body, and raw hash stays byte-identical, so already-recorded cassettes still replay (the #57 backward-compat lock is preserved). +3 tests (hash-level, raw-hash-stable, end-to-end record+replay); suite 208 → 211, typecheck/build/eslint clean. Inverse safety net confirmed via `git stash`.

**Why this work, this session:** second issue of the DAY run. `ai-app-integration-tests` was the stalest repo overall (40h, over the 36h floor) with only a binary-asset demo issue open, so a dogfood hunt drove the work. Of two parallel hunters, the support/flake-reduction modules came back clean and the recording core surfaced this genuine collision.

**Open questions / blockers:** none — PR #71 ready for review.

**Next session:** empty-string body (`""`) is currently treated as no-body (a length-0 guard in `normalizeRequest`); whether an empty POST body should be wire-distinct from no body is a separate, more debatable semantic — left unfiled. Continue the loop.

## 2026-07-04 — Issue #72: architecture-doc symbol-resolution lock (TS side of portfolio-ops #55)
**Duration:** ~35 min · **Branch:** `session/2026-07-04-0326-issue-72` · **PR:** #73

- Added a symbol-resolution invariant to `test/architecture-doc.test.ts` — the last of portfolio-ops #55's three TS repos (siblings: nextjs #76, mcp-server-cookbook #82). The doc names its code surface concretely (`installFromEnv`, `redactHeaders`, `MissingCassetteError`, `createRecorderFetch`, `canonicalize`, …); nothing verified those symbols existed, so a rename would leave the doc stale with CI green. Since this doc is CamelCase-rich, it took the nextjs #76 resolver shape (not mcp #82's tool-name shape): multi-word camel/Pascal inline-code identifiers resolved against a static scan of all top-level declarations in `src/` (exported or internal), with hard-pinned `EXTERNAL_SYMBOLS` (`ReadableStream`, `globalThis`) and `DOC_ILLUSTRATIVE` (`rawBody` — a pseudo-code local in the hashing prose, verified absent from src). Inverse-drift test guards against vacuous green; negative-controlled by renaming a live symbol.
- All twelve current candidates classify (nine declarations, two external, one illustrative) — no live drift. Suite 213 → 220; tsc + eslint clean.

**Why this work, this session:** third and final issue of the NIGHT loop, completing #55's TS-side propagation. Worked in build-sequence order after nextjs #76 (#11) and mcp-server-cookbook (#10); ai-app-integration-tests is #12.

**Open questions / blockers:** none — ready for review. Noted a pre-existing untracked local file `test/bug_hunt.test.ts` (not on origin/main) with an unused-var lint error; left it alone (not mine), scoped the commit to only the test file so it's absent from the PR/CI.

**Next session:** portfolio-ops #55 can be closed once nextjs #77 / mcp #83 / ai-app #73 merge (Python side already done). Portfolio remains saturated; remaining open issues are JT-blocked decision-revisits and operator-visual demo captures.

## 2026-07-04 — Issue #74: example-app tool-name resolution (folded into PR #73)
**Duration:** ~20 min · **Branch:** `session/2026-07-04-0326-issue-72` · **PR:** #73 (also closes #72)

- The #72 CamelCase resolver excludes snake_case, so the doc's example-app tool claims (`/tools` — "Two tools (`get_weather`, `calculate`)") were still unlocked. Added an example-app tool-name invariant using the mcp-server-cookbook #82 approach: tool names from the doc's `N tools (…)` syntax resolved against `name: "…"` registrations scanned in `example-app/app/api/` (scan root hard-pinned). Both tools resolve; inverse-drift and a manual negative control (renamed `get_weather`) confirm the lock bites. Suite → 224 green; tsc + eslint clean.
- **Folded into PR #73 rather than a separate PR** because both touch `test/architecture-doc.test.ts` and #73 isn't merged yet — two concurrent same-file PRs against main would guarantee the documented sibling-append conflict. #73 was unreviewed, so broadening it to close both #72 and #74 is the clean one-file/one-theme outcome.

**Why this work, this session:** fourth iteration; closes the snake_case tool gap the #72 resolver left, keeping the whole architecture doc symbol-accurate.

**Open questions / blockers:** none. Deferred: error-kind (`validation`/`upstream`/`shape`) resolution — a union-type shape, separate concern.

---

## 2026-07-09 — Issue #75: canonicalize drops a __proto__ body key (wrong-cassette replay)
**Duration:** ~25 min · **Branch:** `session/2026-07-09-0402-issue-75` · **PR:** #76

- `canonicalize` rebuilt each object into a plain `{}` and assigned `out[k] = ...`. A body key literally named `__proto__` (a real own key after `JSON.parse`) hit the prototype setter, mutated `out`'s prototype, and was omitted by `JSON.stringify`. Two bodies (one with `__proto__`, one without) then canonicalized to identical bytes and hash-collided — the recorder overwrote one cassette with the other and replay served the wrong response.
- Fix: build the accumulator with `Object.create(null)` so `__proto__` is stored as an own property and folds into the hash. Every non-`__proto__` body is byte-identical (Object.keys/.sort()/JSON.stringify are unchanged on null-proto objects); the cassette round-trip stays safe. Regression tests for top-level + nested `__proto__` and distinct `hashRequest`.
- Reproduced firsthand on clean main; full suite 225 passed, eslint + tsc clean. Found by a parallel dogfood agent (request-hashing lens), verified firsthand.

**Why this work, this session:** Static queue globally exhausted; ai-app-integration-tests hadn't been worked in ~4 days. Upholds the cassette-hash invariant (#57/#70 lineage) — two different requests must not hash the same.

**Open questions / blockers:** none.

**Next session:** prototype-pollution-adjacent key handling — check other repos' canonicalizers / dedup maps / key-by-key object builders for the same dropped-`__proto__`/`constructor` special-key class.

## 2026-07-10 — Issue #77: validate the nested cassette response shape (~22 min, night)

**What got done.** `CassetteStore.read` (#62) guarded only the top-level container type — a top-level `null`/array/primitive is rejected cleanly — but returned the object without validating the nested `response`, and `rebuildResponse` then dereferenced `response.headers` (`Object.entries`), `response.kind`, and `response.frames` (`for...of`). A present-but-wrong-typed `response`/`headers`/`frames` (a partial-write or hand-edit artifact) passed every guard and threw a raw `TypeError` at replay — the exact failure mode #62 set out to eliminate, one seam over.

Added `assertValidResponse` in `io.ts` (called after the `request_hash` check): `response` must be a non-null object, `response.headers` a non-null object, and — by the `kind` discriminant — a `non_streaming` response has a string `body` while an `sse` response has an array `frames`; an unknown/absent `kind` is rejected. It fails with the same clean `refusing to use it` Error as the top-level guard, never a raw `TypeError`. Seven malformed-response `it.each` cases + a well-formed sse round-trip. Reproduced firsthand via `tsx` driving `createReplayerFetch` (discovering the request hash from `MissingCassetteError`), before and after.

**Gotcha.** The `fakeCassette` test helper omitted `kind` (casting `as CassetteV1`), but the real recorder always writes `kind` and a kind-less response can't replay (falls to the SSE branch, `frames` undefined → crash), so I corrected the fixture to carry `kind: "non_streaming"`. Also: `createReplayerFetch`'s `hosts` option must be a `Set`, not an array. Full suite green (233 passed); eslint + typecheck clean.

**Why prioritized.** Static priority:high queue globally exhausted; found via the sibling-incomplete-fix meta-lens (JSON-loader nested field-type guard, sibling of #62).

**Open questions / blockers.** None — PR ready for review.
## 2026-07-11 — Issue #79: validate response.status in cassette read() (~18 min, night)

**What got done.** `assertValidResponse` (#77/#78) guarded the nested recorded response's `headers`/`kind`/`body`/`frames` but skipped `status` — the one `RecordedResponse` field `rebuildResponse` *also* dereferences, feeding it to `new Response(..., { status })`, which throws a raw `RangeError` outside integer 200–599. So `read()` certified a cassette with an out-of-range / non-integer / non-number status as valid and the crash landed deep in `rebuildResponse` at replay, one seam over from the fields #77 did guard. `status` isn't caller-controlled at replay — it comes from the committed cassette file (hand-edit, partial write, merge artifact, unclamped upstream).

Added a `status` check to `assertValidResponse` (integer in 200–599, the constructor's accepted range) with the same "malformed response" message, so `read()` rejects cleanly. Tests: `read()` rejects status `0`/`999`/`100`/`200.5`/`"200"`/`null`/absent as a clean `Error` (not TypeError/RangeError); valid `200`/`204`/`599` still round-trip. Full suite (243), eslint, tsc green. Verified every link firsthand (assertValidResponse never read status; rebuildResponse feeds it to `new Response`; `new Response(null,{status:999})` throws RangeError).

**Why prioritized.** Static priority:high queue globally exhausted; found via the sibling-incomplete-fix meta-lens on the 8 PRs merged in this run's Phase A (sibling of #77/#78). Confirmed the nested `request` shape is NOT a gap (never dereferenced on the replay/matching path after `read()`), so no churn PR there.

**Open questions / blockers.** None — PR #80 ready for review.

## Session 2026-07-13 (night) — issue #82: validate cassette header entries at read()

`assertValidResponse` checked that a cassette's `response.headers` is an object, but never validated its entries. On replay, `rebuildResponse` feeds each entry to `Headers.set(k, v)`, which throws a raw `TypeError` for an invalid header name (a key with a space or empty string) or a non-string / control-character value (`\n`, `\x00`). So a hand-edited / partial-write / merge-artifact cassette passed `read()` validation and then crashed deep in `rebuildResponse`, one seam over — the same "raw error at replay" mode the #77 nested-shape guard and #80 status-field guard were written to prevent.

The fix iterates the header entries after the is-an-object check: it rejects any non-string value and probes each `(k, v)` against a throwaway `new Headers()` in a try/catch, `bad(...)`-ing anything `Headers.set` would reject. `read()` now fails with the clean "malformed response ... refusing to use it" Error. Reproduced firsthand against the built `dist/` (read() accepts a `{"content type": "x"}` cassette, replay throws) before fixing. Added five malformed-header rows to the #77 `it.each` plus a well-formed round-trip guard against over-blocking; full suite green (249 tests), lint + typecheck clean.

**Why this work, this session:** Sixth hit of the night run, surfaced by the sibling-incomplete-fix dogfood hunt on ai-app-integration-tests and verified firsthand.

**Open questions / blockers:** none — PR #83 ready for review.

**Next session:** Phase A merge PR for #82.

## 2026-07-13 (night) — Issue #84: empty-string body collides with no-body request
**Duration:** ~20 min · **Branch:** `session/2026-07-13-1139-issue-84` · **PR:** #85

`normalizeRequest` (`fetch-recorder.ts:43`) tagged a request body only when `bodyText !== null && bodyText.length > 0`. An explicit empty-string body (`fetch(url, { method: "POST", body: "" })`) failed the `length > 0` guard, so it was left untagged (`body:null`, no `bodyEncoding`) — byte-identical to a no-body request. The two hash-collided, so a never-recorded no-body request silently replayed the empty-body cassette (and vice-versa). This is the exact wrong-cassette-replay class that #57 (raw-vs-JSON) and #70/#71 (JSON-null-vs-no-body) exist to prevent; an empty-string body is a *present* body (a POST with Content-Length: 0), and #70's `bodyEncoding` fold couldn't fire because the empty body never reached the tagging block. Fixed by tagging an empty string as `raw` (it isn't valid JSON), keeping it distinct from no-body. Verified firsthand via the public recorder/replayer API: pre-fix the no-body replay served the empty-body cassette; post-fix it correctly misses, and no-body/JSON-body hashes are unchanged so existing cassettes still replay. One end-to-end lock test; full suite (250) green, typecheck + lint clean.

**Why this work, this session:** Fourth hit of the night run — the only non-empty result of a diverse-lens wave (lco aliasing, rag collision, leh aliasing/parity, aop all EMPTY) — surfaced by the ai-app sibling-incomplete-fix hunt and verified firsthand end-to-end before filing.

**Open questions / blockers:** none — PR #85 ready for review.

**Next session:** Phase A merge PR for #84.

## 2026-07-13 (night) — Issue #86: URLSearchParams body dropped to null → form-POST collision
**Duration:** ~15 min · **Branch:** `session/2026-07-13-1151-issue-86` · **PR:** #87

`readBodyAsText` decoded only `string`/`Uint8Array`/`ArrayBuffer` bodies; a `URLSearchParams` body (a standard `BodyInit` that `fetch` serializes as `application/x-www-form-urlencoded`) fell through to `null`, so every form POST looked like a no-body request. Two distinct form bodies (`foo=1` vs `bar=2`) hash-collided and one silently replayed the other's cassette (a false test pass — the repo's core failure mode); a form POST also collided with a no-body POST. Fixed by decoding via `body.toString()` (the exact wire bytes), so `normalizeRequest` tags it `raw` and folds it into the hash. `Blob`/`FormData`/`ReadableStream` stay a documented `null`-drop limitation (genuinely un-canonicalizable). This is the same body-discriminator collision class as #57 (raw-vs-JSON), #70/#71 (JSON-null-vs-no-body), and #84 (empty-string) — one body-type over. Verified firsthand end-to-end. One lock test; full suite (250) green, typecheck + lint clean.

**Why this work, this session:** Fifth (and final) hit of the night run — a second-order self-hunt on this run's own #84 empty-string fix, hunting the remaining body-normalization edge cases and verified firsthand before filing.

**Open questions / blockers:** none — PR #87 ready for review. (Independent of PR #85; trivial serial rebase at Phase-A merge time.)

**Next session:** Phase A merge PR for #86 (after #84's PR #85).

## 2026-07-14 (night) — Issue #88: non-Uint8Array typed-array bodies dropped to null → cassette collision
**Duration:** ~20 min · **Branch:** `session/2026-07-14-0516-issue-88` · **PR:** #89

`readBodyAsText` (`fetch-recorder.ts`) decoded only `Uint8Array` and `ArrayBuffer` bodies; every other `ArrayBufferView` — `DataView`, `Int8Array`, `Uint16Array`/`Int16Array`, `Float32Array`/`Float64Array`, a Node `Buffer`, etc. — fell through to `null`, byte-identical to a no-body request. Two distinct `Int16Array` bodies hash-collided and one replayed the other's cassette (the repo's core wrong-replay failure mode), and a view-body POST collided with a no-body POST. All of these are standard `BodyInit`s that `fetch` sends as their exact deterministic bytes, so — unlike `Blob`/`FormData`/`ReadableStream` (the documented un-canonicalizable out-of-scope limitation) — they can and should be hashed. Fixed by decoding any `ArrayBuffer.isView(body)` via `TextDecoder` (honoring the view's `byteOffset`/`byteLength`), so `normalizeRequest` tags it `raw` and folds it into the hash. This is the same body-discriminator collision class as #57 (raw-vs-JSON), #70/#71 (JSON-null), #84 (empty-string), and #86 (URLSearchParams) — one body-type over. Verified firsthand via a `tsx` repro: pre-fix two distinct `Int16Array` bodies wrote one cassette and replay served the wrong response; post-fix each records/replays its own and a no-body request correctly misses. One lock test; full suite (252) green, typecheck + lint clean.

**Why this work, this session:** First hit of the night run — surfaced by the ai-app body-collision sibling hunt on this run's own #84/#86 fixes and verified firsthand end-to-end before filing.

**Open questions / blockers:** none — PR #89 ready for review.

**Next session:** Phase A merge PR for #88.

## 2026-07-14 (night, issue #90) — Blob request bodies collide (sibling of #86/#88)

`readBodyAsText` in `src/fetch-recorder.ts` lumped `Blob` in with `ReadableStream`/`FormData` and dropped it to `null`, so a Blob request body never entered the request hash. That was wrong: a `Blob` is a fixed, deterministic byte container (no random multipart boundary — that's a FormData concept — and, unlike a stream, not single-read). `fetch` serializes it to its exact bytes and `await body.text()` reads them deterministically. Dropping to `null` made every Blob POST byte-identical to a no-body request, so two distinct Blob bodies hash-collided (one replayed the other's cassette) and a Blob POST collided with a no-body POST — the same collision class as #84 (empty-string), #86 (URLSearchParams), and #88 (typed-array views).

Fix: decode `Blob` bodies via `await body.text()`, mirroring the URLSearchParams/ArrayBufferView branches, so they're tagged `bodyEncoding:"raw"` and folded into the hash. `File extends Blob`, so File bodies ride the same branch. This also corrects the #88 memory note, which had assumed Blob was "by design" out of scope — only `ReadableStream` (single-read) and `FormData` (random multipart boundary) genuinely remain un-canonicalizable.

Verified firsthand with a Node ESM repro against `dist/`: pre-fix, 3 distinct requests wrote 1 cassette and a no-body replay served a Blob's response; post-fix, each distinct Blob records its own cassette, a no-body POST and a different Blob both raise `MissingCassetteError`, and the same Blob hits. Added a regression test; full suite (253), typecheck, and lint green. Shipped as PR #91.

## 2026-08-04 — Issues #92 and #93: a value computed for one job, used for another

Two defects on adjacent lines of `createRecorderFetch`. The second is why the
first couldn't ship on its own, and it's the more interesting of the two.

**#92.** A `FormData` body dropped to `null` in `readBodyAsText`, so it never
entered the request hash. Recording `field=ALPHA` and then replaying
`field=BETA` served the ALPHA cassette; so did a no-body POST. Silent
wrong-replay, this repo's core failure mode.

The skip comment justified excluding FormData with its "random multipart
boundary". The boundary is real — and irrelevant. It's a property of the
*serialized bytes*, and the hash never uses serialized bytes; it canonicalizes
the logical body. That's exactly why `URLSearchParams` is hashed via
`toString()` rather than by capturing what `fetch` framed onto the wire.
FormData's logical body is `[...entries()]`: deterministic, ordered,
duplicate-preserving, re-readable.

So the comment gave a reason that holds for `ReadableStream` and had been
extended to `FormData`, where it doesn't. That is the *same* correction #90 made
for `Blob` on this *same sentence*, which is worth noticing: one sentence
covering three things, correct about one of them, and it took three separate
issues to unpick. The comment is now narrowed to `ReadableStream` alone.

**#93.** I found this verifying #92's acceptance criterion that hashing must not
consume the body. The upstream re-issue read:

```ts
body: bodyText ?? init?.body ?? undefined,
```

`bodyText` wins whenever it exists. Captured from the upstream `fetch`:

```
Blob(png bytes)      sent upstream as String: "�PNG"
Uint8Array(binary)   sent upstream as String: "�PNG��"
```

`TextDecoder` replaced every non-UTF-8 byte with `U+FFFD`, and that lossy string
went on the wire. Recording a binary upload sends a corrupted request to the live
API, and the cassette then faithfully records the response to a request the
caller never made. Replay looks perfect.

The root cause is one variable doing two jobs. `bodyText` is the *hash* input; it
was also made the *upstream payload*. The comment justified that with "the body
might have been consumed above" — but nothing in the `init.body` branches
consumes anything. The only consuming path is `input.clone().text()` for a
`Request` input, where `init.body` is undefined anyway. `bodyText` was exactly
the right fallback and exactly the wrong default.

And it got worse over time without anyone touching that line. While only string
bodies were decoded, `bodyText === init.body` and this was invisible. #86, #88
and #90 each taught the decoder a new type and each silently widened the blast
radius. The lens I want to keep: **when a fix teaches a normalizer to understand
a new input type, check every other consumer of that normalizer's output.** A
value computed for one purpose and reused for a second becomes wrong for the
second as soon as the first gets better at its job.

One test-writing note. `git stash` doesn't work as an anti-vacuous check when the
new tests append to a *tracked* file — it removes them too, and the suite goes
green for the wrong reason. Reverting only `src/fetch-recorder.ts` with `git
checkout main --` fails 8 of the 14, which is the check I wanted.

267 passed. Shipped as PR #94.

## 2026-08-12 — half a normalization (#95)

`normalizeHosts` lower-cased caller-supplied hostnames. It didn't trim them. So
`" api.anthropic.com "` never matched the padding-free `URL.hostname`, the
recorder passed the call straight through to the real upstream, wrote no
cassette, and said nothing. Measured: one upstream hit, zero cassettes, no
error — exactly what `install.ts`'s own `validateHosts` docstring describes as
the thing to prevent, "tests pass green but were actually hitting live APIs".

The argument for the fix was already written in the function being fixed. Its
docstring explains that an upper-case entry "would never match the lower-cased
`u.hostname` and silently degrade the recorder to pass-through". Every word of
that is true of whitespace.

So the lens: **a normalizer that handles one axis of operator sloppiness
usually carries, in its own comment, the argument for the others.** A
`.toLowerCase()` without a `.trim()` — or the reverse — is a half-done
normalization worth asking about. mcp-server-cookbook#52 was the same shape in
a sibling repo, where a padded `MCP_FS_SANDBOX_READ_ONLY` silently failed
*open* to write mode.

A process note I want to keep. My first probe said the install path was fine
and the factory path was broken — a contradiction, since one calls the other.
The probe was wrong: it treated *any* throw from the replayer as "intercepted",
and the replayer throws two different errors, `MissingCassetteError` when it
does intercept and "non-intercepted host" when it doesn't. When two probes of
the same property disagree, the probe is wrong before the code is. Re-probing
the recorder and asserting on the cassette file settled it immediately.

That's also why every test here asserts a cassette exists on disk rather than a
boolean: the broken path returned a perfectly ordinary 200. And two of the ten
are negative controls, because the risk of adding a trim is widening matching
too far — an unlisted host must still pass through, and `"   "` must not become
an entry that looks configured and matches nothing.

## 2026-08-19 — a guard rejecting Infinity for a reason that isn't true (#97)

I went into `retry-budget.ts` looking for the "guard the input but not the
derived value" shape, and found it: `backoff = backoffMs *
Math.pow(multiplier, attempt - 1)` is computed from three validated inputs and
checked by none of them. But the thing that made the issue sharp was a comment
making a checkable claim:

> `NaN` → `setTimeout(NaN)` coerces to 0 (silent abandonment of the backoff
> schedule); `Infinity` → `setTimeout(Infinity)` hangs the test.

So I ran it.

```
setTimeout(Infinity) resolved after 2 ms
  TimeoutOverflowWarning: Infinity does not fit into a 32-bit signed integer.
  Timeout duration was set to 1.
```

`setTimeout(Infinity)` does not hang. Node clamps *any* delay above `2**31 - 1`
to 1 ms. So `Infinity` has the **same** harm as `NaN` — "silent abandonment of
the backoff schedule", the guard's own phrase — not the opposite one.

That reframing is the whole finding. If the real harm is "silently collapses to
1 ms", then every value in `(2147483647, ∞)` has it, and the guard caught
exactly one point of that interval:

```
backoffMs=2147483647  -> real sleep 2147483647 ms
backoffMs=2147483648  -> real sleep 1 ms  (CLAMPED)
backoffMs=3600000000  -> real sleep 1 ms  (CLAMPED)
```

And the computed schedule had the same gap. With ordinary inputs
(`backoffMs: 1000`, `multiplier: 2`), attempt 22 sleeps 2,097,152,000 ms and
attempt 23 sleeps 1 ms — an exponential schedule silently becoming a tight
loop. The module's own opening comment says it exists to prevent "a real bug
masked by a silently-unbounded retry"; a collapsed backoff is the pacing-side
version of that.

Both checks go at the boundary, computed from the already-validated inputs.
Two choices worth recording. **Not mid-loop:** rejecting halfway through a
retry would be worse than the bug, turning a flake into a hard failure inside a
budget the caller had committed to. **Not clamped to the limit:** clamping
silently changes the schedule the caller asked for, which is the same class of
silent degradation being closed — rejecting lets them pick a real number.

The first test calls the real `setTimeout` and measures the elapsed time rather
than trusting my description, because the harm is a runtime behaviour of Node's
timer. Reverting the guards turns 8 of 17 red, two of them by *timing out at
10 s* because the pre-fix schedule genuinely runs. A loud regression signal is
the right outcome there.

One thread for a future session: the `agent-orchestration-platform` sibling
(`withRetry` / `validatePolicy`) was recorded as hunted-empty on 2026-08-13.
Worth re-checking for this same clamp gap — that sweep was over the *numeric
domain*, and the bad value here is finite and positive, so it would not have
been caught.

## 2026-08-20 — an assertion that cannot discriminate was passing silently (#99)

`expectSemanticallySimilar` already guards its `threshold` against NaN, and its
comment says exactly why: `similarity < NaN` is false, so "the assertion always
passed regardless of input — silently vacuous, the worst kind of degraded test
guarantee."

That is a statement about a *harm*, not about NaN. The useful question is what
else reaches it — and the token sets did, by two routes.

`tokenize` strips everything that isn't a letter, digit or whitespace and then
drops stopwords, so `""`, `"..."`, emoji and whitespace all produce `[]`.
Against an all-stopword `expected` like "it is what it is", both sets are empty,
`jaccardSimilarity` returns 1.0, and the assertion passed. An empty response
from the model is precisely what a streaming-UI test exists to catch.

The second route is sharper, because the option invites it: the docstring says
callers customize `stopwords` for non-English or domain-specific corpora, and a
caller set that happens to cover both texts made "the sky is blue" and "refund
window is 30 days" compare equal. Two sentences with no words in common. When
an option lets a caller widen a filter, ask what happens when the filter eats
everything.

Choosing the fix *boundary* mattered more than the fix. `jaccardSimilarity([],
[])` returning 1.0 is not the bug — it's documented, defensible as set
semantics, and an exported pure helper someone may use directly. The defect is
at the assertion boundary, where the test guarantee lives. Same shape as
embedding-model-shootout#123 earlier in this run, where the comparator was
correct and the coordinate handed to it was wrong.

The guard is deliberately not symmetric. An empty `actual` against a real
`expected` already fails with `SemanticMismatchError` carrying similarity 0, and
the new error would lose the score the message carries. Only `expected` being
empty makes the assertion undiscriminating. That asymmetry is pinned as a test
so it reads as a decision rather than an oversight.

It throws a `RangeError` rather than a `SemanticMismatchError`, because this is
an authoring error like a NaN threshold and there is no meaningful similarity to
report — and the message distinguishes the two causes, so the operator knows
which knob to turn.

No core decision governs this module, but D-005 is the nearest and argues for
it: a missing cassette in replay mode throws rather than silently falling back
to live. Same posture, one module over.

**Why this work, this session:** the static `priority:high` queue was globally
empty. `cassette.ts` turned out to be saturated on its hashing and redaction
axes, so I moved to the support helpers.

**Open questions / blockers:** none.

**Next session:** don't re-sweep the redaction-coverage axis —
`assertNoLeakedSecrets` serializes the whole cassette so bodies are covered, and
both request and response headers go through `redactHeaders`.

---

## 2026-08-24 — Issue #101: two readers of one env var, disagreeing toward the live API

**How it was found.** Straight after shipping `nextjs-streaming-ai-patterns#104`
— where `process.env.X ?? "default"` failed to default a set-but-empty string —
I grepped all four TypeScript repos for the same expression. That grep landed
here. It is the third run in a row where sweeping the portfolio for a
just-shipped pattern produced a whole issue rather than a footnote.

**But the finding was bigger than the grep.** The empty string was one row. The
real defect was that *two* functions read `ANTHROPIC_TEST_MODE` and disagreed
about what an unrecognized value means. `src/install.ts::installFromEnv`
validates with a `switch` whose `default:` throws.
`example-app/instrumentation.ts::register` re-derived the rule as
`if (mode !== "replay") return;` — so a typo, a stray space out of a CI YAML
block, or a set-but-empty variable silently meant "no stub installed, run
against the real Anthropic API".

Running both over the same 13 values, side by side:

```
value          instrumentation.register     installFromEnv
""             no-op -> LIVE SDK            THROWS          <<<
"  "           no-op -> LIVE SDK            THROWS          <<<
" replay"      no-op -> LIVE SDK            THROWS          <<<
"replay "      no-op -> LIVE SDK            THROWS          <<<
"repaly"       no-op -> LIVE SDK            THROWS          <<<
"1" "true" "stub"
               no-op -> LIVE SDK            THROWS          <<<
"replay"       installs stub                installReplayer
"record"       no-op -> LIVE SDK            installRecorder
"live"         no-op -> LIVE SDK            pass-through
```

**8 of 13 disagree, and every disagreement is in the unsafe direction.** The
differential probe is what made it unarguable; reading either side alone would
have produced a much weaker issue.

**And the README forbids it in prose.** "Silent fall-through to live is
forbidden", and "defaulting to `replay` so CI never accidentally hits the real
API". Both sentences were true of the toolkit and false of the hook. A README
guarantee is a test case for *every* implementation, not just the one its author
had in mind.

The hook's own docstring was accurate and *incomplete*: "when
`ANTHROPIC_TEST_MODE` is unset or set to `live` the hook is a no-op" — true, and
it omits that it is also a no-op for every other value. An accurate but partial
enumeration is harder to spot than a false one.

**The defaults differ, and that is correct.** `installFromEnv` defaults to
`replay` because it is a test tool; the hook defaults to `live` because it runs
on *every* production Next.js server boot, where installing a stub would be far
worse. I preserved the asymmetry and wrote down why, so a future reader doesn't
"fix" it. Separating the part that must agree from the part that must not was
most of the design work here.

**The package boundary forced a mirror.** `example-app/` has its own
`package.json` and does not depend on the toolkit, so the rule cannot be
imported. It lives once per package, and `test/test-mode-parity.test.ts` locks
the two by **executing both** over a 24-value matrix — a differential test, not
a text comparison, so a copy spelled differently but behaving identically passes,
while one edited in only one place fails. Verified by deleting `"live"` from the
mirror's domain: 4 of 26 parity tests failed. The lock carries its own
anti-vacuous guard too, since a parity assertion over a tiny matrix proves
nothing.

**Neither reader had a test.** `installFromEnv`'s mode switch was only ever
reached incidentally through `demo.test.ts`, and `example-app/instrumentation.ts`
had no test at all — while `example-app/test/` covered all three routes. The
untested file was the one that decides whether the suite is hermetic.

**Filed separately:** #102 — the same `??` shape on `ANTHROPIC_API_KEY` in the
three routes, at `priority:low` because the harm there is a worse diagnostic
rather than a wrong result, and I said so rather than inflating it.

**Tests.** 50 new (26 parity + 24 hook). Reverting the hook's expression fails 13
of 24; the toolkit suite goes 312 → 338 and the example-app suite 14 → 38, both
green, `tsc` and `eslint` clean.

## 2026-08-25 — a CRLF stream recorded as one frame instead of three (#104, D-012)

**What got done.** `captureSse` scanned for `"\n\n"` alone. The WHATWG SSE spec
ends a line with any of `\r\n`, `\n`, or `\r`, so a CRLF- or CR-framed upstream
never matched, the whole stream accumulated, and the trailing
`if (buf.length > 0) frames.push(buf)` swept it into a single element. Measured
on one three-event stream: LF recorded 3 frames, CRLF and CR recorded 1. Frames
are now split on any of the three forms and stored verbatim.

**How it was found.** By sweeping the portfolio for a pattern fixed earlier in
the same session. `nextjs-streaming-ai-patterns#106` was the fourth issue of this
run; this is the tenth, in a different repo, from the identical single-form
separator scan. That method — after shipping a fix, grep the portfolio for the
pattern — keeps being the highest-yield one, and it works across repos and not
only within one.

**The symptom was the opposite of its sibling's.** `nextjs` *dropped* the stream
(zero frames); this repo *merged* it (one frame). The difference is a single
trailing line. A transferred pattern does not have to present the same way.

**And the merged form is much harder to see,** because no bytes are lost:
`frames.join("")` still equals the wire, so every content assertion a test makes
still passes. Only the chunk count is wrong — and for a harness whose product is
*replaying a stream faithfully*, the chunk boundaries are the thing, not the
bytes. The replayer enqueues one chunk per frame with no synthetic delay, so a
three-event stream replayed as one chunk and a test asserting progressive
rendering behaved differently against the cassette than against the live API.

**The design call worth reusing.** Normalizing the stored frames would have fixed
the count by breaking the one property that survived the old scan. Both are
obtainable: scan a normalized view, slice out of the original buffer. When a fix
looks like it trades one fidelity for another, look for the form that keeps both.

**Open questions.** None. An LF stream splits identically either way, so no
committed cassette changes and no request hash moves.

**Tests.** 44 new, across LF/CRLF/CR/mixed/unterminated at read chunk sizes 1, 3,
7 and 4096 — size 1 puts every separator byte in its own read, which is the only
way to exercise the held-back `\r`. Narrowing the terminator list back to LF
turns 8 of 44 red while every LF control row stays green. Suite 338 → 382 green,
eslint and tsc clean.

## 2026-08-26 — the fallback I wrote is not the fallback that runs (#102)

**What got done.** All three example-app routes read
`process.env.ANTHROPIC_API_KEY ?? "test-key"`. `??` fires on `null`/`undefined`
only, so `ANTHROPIC_API_KEY=` reached the SDK as `""`. `example-app/api-key.ts`
now gives the three routes one reader that treats empty and whitespace-only as
unset.

**Third filed-but-unworked followup tonight,** after `nextjs#107` and `mcp#146`.
All three were `priority:low` or `med`, and all three were real. The followup
list is where a previous run already paid the measurement cost.

**The issue argued its own low severity honestly, and I kept that framing.**
Under `ANTHROPIC_TEST_MODE=replay` the stub intercepts `fetch` and the key is
never used; outside it, `""` and `"test-key"` both fail to authenticate, so only
the error text differs. A fix worth shipping can still be worth describing as
small. The real argument for doing it is "the fallback I wrote is not the
fallback that runs", repeated in three files — a maintenance claim, not a
severity claim, and enough.

**A design asymmetry worth keeping, and asserting.** `parseTestMode` *throws* on
an unrecognized value, because it could mean a silent live run, which the README
forbids. `readApiKey` does not, because an unset key is the ordinary
local-development state the placeholder exists to serve. Two env readers in one
package can correctly disagree about strictness, and there is a test saying why.

**A table self-guard worth reusing.** One case recomputes the old `??`
expression and asserts it disagrees on *exactly* the six blank rows — so a future
edit cannot make every parametrized case pass while proving nothing. Same shape
as the meta-test in `nextjs#107` earlier tonight.

**And a source-level assertion for the "share one reader" criterion.** The test
reads all three `route.ts` files and asserts neither that
`process.env.ANTHROPIC_API_KEY` appears nor that `readApiKey` is missing, so a
fourth route copy-pasting the old form fails there. When the acceptance criterion
is about code shape, assert the code shape.

**Tests.** 15 new; none of the three routes' key handling was covered before.
Reverting `readApiKey` to the old expression turns 10 of 15 red. example-app
suite 24 → 39 green, root suite 382 green, tsc clean in both packages.

## 2026-08-26 — a path alias that only one tool could resolve (#102, correction)

**What happened.** I imported the new shared reader as `@/api-key`.
`tsconfig.json` maps `@/* -> ./*`, so `tsc --noEmit` was clean — but
`example-app/vitest.config.ts` configures no `resolve.alias` and no
tsconfig-paths plugin, so vitest never resolved it and the three route suites
failed to *load*, on CI and locally alike.

**A path alias is configured per tool, and a green typecheck proves only the tool
that read that config.**

**I reached for the alias only because I miscounted the relative depth** —
`../../../../`, four levels, when `app/api/<route>/route.ts` needs three. The
alias looked like the fix for a broken import and was really a *second* broken
import that one tool happened to accept. When an import fails, count the
directories; don't switch resolution strategies.

**The verification mistake is the one to remember.** I read
`npx vitest run | tail -4` as a pass. It printed `Tests 39 passed` without the
`Test Files 3 failed` line just above it. A test-count line is not a
suite-status line — and a suite that fails to *load* contributes zero tests, so
the count silently shrinks instead of going red. My "24 → 39" baseline in the PR
body was measured through the same truncation; the real numbers are 38 → 53.
Grep for `Test Files`, not just `Tests`.

**And the repro that actually proved the fix:** `rsync` the package to a temp
dir *excluding* `node_modules`, then `npm ci`, then vitest. My first attempt
cherry-picked files with `cp` and produced a fake failure from the files I forgot
to copy. Copy everything and exclude, rather than enumerate what to copy.

## 2026-08-31 — Issue #107: the demo fixtures guard refuses a blank value, and trims
**Duration:** ~1 session block · **Branch:** `session/2026-08-31-0817-issue-107`

- `scripts/missing_cassette_demo.ts` guarded with `!fixturesDir`, false for `"  "`, so a whitespace-only value reached `installFromEnv` as a fixtures directory named two spaces. Unset and `""` were both correctly refused — which is why it survived: the two cases anyone tries by hand behave.
- `src/env.ts` holds the rule `parseTestMode` (#101) already settled, and returns the **trimmed** value. Rejecting blanks while passing the raw string on would have fixed the rejection and kept the broken path.
- **Declined the issue's own suggestion, with a reason.** It asked for a shared helper so `src/` and `scripts/` cannot drift. `parseTestMode` deliberately does not import it: `src/test-mode.ts` and `example-app/test-mode.ts` are a mirrored pair the example app structurally cannot break out of, and the existing parity test holds two hand-written copies to one behaviour. The intent is met instead with the same instrument — a differential test running both implementations over one matrix.
- **A test in this PR passed against the un-fixed script, and catching that was the most useful moment.** "A padded but valid tempdir is accepted" asserted exit 0, which an *untrimmed* directory also produces, because a directory named `"  /tmp/x  "` has no cassettes in it either. It now plants a cassette for the exact request the demo issues — hash read off the script's own output rather than hard-coded — so trimmed and untrimmed produce opposite exit codes.
- 42 new tests, 382 → 424 green. Restoring the bare `!` guard turns 6 red.

**Why this work, this session:** it was the repo's only open issue that wasn't a decision-revisit or a demo capture.

**Open questions / blockers:** none.

**Next session:** #81 (decision-revisit) and #16 (demo capture) remain.

## 2026-09-01 — Issue #109: the threshold that could never fire
**Branch:** `session/2026-09-01-0819-issue-109`

- The semantic assertion compares `similarity < threshold`, and it has been
  hardened twice against that comparison becoming unfalsifiable — once for a
  NaN threshold, once for an expected text with no informative tokens. A
  threshold of `0` was still inside the accepted range, and since the similarity
  score is bounded below by zero by construction, the gate could never fire.
  Two sentences with no words in common passed. So did an empty response.
- What makes it worth a guard rather than a footnote is where a zero comes from.
  `Number("")`, `Number(" ")` and `Number(null)` are all zero, while
  `Number("abc")` is NaN — so the existing guard rejected a *typo'd* config
  value and accepted a *missing* one. Reading a threshold from an unset
  environment variable silently disabled every semantic assertion in a suite.
- The upper end is deliberately not symmetric and now has tests saying why: two
  identical token sets score exactly 1.0, so a threshold of 1 is the strictest
  real gate rather than an always-fail. Over-tightening the range to exclude it —
  the obvious next overcorrection — turns exactly those two tests red.

**Why this work, this session:** the repo's open issues are a decision revisit
and a demo capture, so the session hunted. Ranking modules by issue traffic put
`semantic-assert.ts` and `wait-for.ts` last, with three mentions each across the
repo's entire issue history.

**Open questions / blockers:** none. `waitFor` accepts `timeoutMs = 0`, which is
the same shape with the opposite consequence — it fails fast rather than passing
vacuously — and should stay.

**Next session:** #81 needs a decision from JT; #16 is the demo capture.

## 2026-09-02 — #111: the bounded path wasn't the only path

`atomicWriteFile` built its temp filename from the full target basename, and
the affixes come to base + 25 bytes in the worst case. So a destination
basename near the 255-byte NAME_MAX pushed the temp name over and the write
failed `ENAMETOOLONG` — for a target a plain `fs.writeFile` accepts.

**This one is reachable, and finding that out required asking a different
question than I started with.** `hashRequest` returns
`sha256(...).slice(0, 32)`, so the recorder can only ever produce 37-byte
basenames. That made it look unreachable, the same as the
`agent-orchestration-platform` sibling where every basename is a timestamp or a
fixed doc name. But `CassetteStore` is exported from `src/index.ts`, and
`write(cassette)` takes the basename from `cassette.request_hash` — a plain
string on a public type that nothing on the write path constrains. Measured
with a 240-character hash: the plain write of the identical filename succeeds
and `CassetteStore.write` raises `ENAMETOOLONG`.

The lesson is the question: **who else can set the field**, not just who
generates it. A bounded generator says nothing about a public setter one seam
over. A fixture generator or a migration script that rewrites hashes builds a
`CassetteV1` by hand, and that is usage this library exists to support.

**The docstring named the family that already had the fix.** It positions
itself against `mcp-server-cookbook`'s `filesystem-sandbox/src/atomic_write.ts`
and the four Python `atomic_write_text` helpers (leh#48, lco#42, prs#39,
rag#44). All five carry a cap; this one did not, because the cap landed in
mcp#96 and rag#128 *after* these ports were copied. The leader even records the
reason it was written — "since `write_file` takes a client-supplied path, that
spurious failure is reachable" — and that reason holds here too, just not
through the path anyone was looking at.

The tests drive the reachable road end to end: a 240-character `request_hash`
through `write()` and back through `read()`, asserting a *usable cassette*
rather than an absent exception. The threshold table is stated as a relation
between two calls — any basename the host's own plain `fs.writeFile` accepts
must go through the atomic path too, and a host that refuses the plain write
skips that row rather than failing — so nothing asserts something only one
machine believes. Plus a 120×"é" hash (240 bytes, comfortably under budget in
*characters*) that a byte-slice would split mid-codepoint, and a maximality
assertion, because a cap returning `""` satisfies every length check.

**One thing I deliberately didn't do:** validate `request_hash`'s shape on
write. A 240-character hash is nobody's real hash and the guard is tempting —
but it is a contract narrowing on a public type with its own blast radius,
`read()` already enforces the filename/field agreement that matters for replay,
and the cap is correct regardless of what the field is allowed to hold. A
tempting adjacent tightening inside a fix looks like part of the fix, and it
isn't.

Reverting the cap turns 4 of the 8 red and leaves the short-name rows green.
Suite 451 → 459; `eslint` and `tsc --noEmit` clean.

**Why this work, this session:** the last member of a portfolio-wide
atomic-write sweep that closed the same class in nine Python repos and one
other TypeScript port earlier in the run. This repo's other open issues (#81,
#16) are a decision-revisit and a demo capture.

**Open questions / blockers:** none.

**Next session:** #81 (the `/api/tools` raw-500 vs `/api/error`'s 502 envelope)
still needs a JT decision.

## 2026-09-03 — #113: the scanner documented a pattern it did not have

`assertNoLeakedSecrets` is D-004's belt-and-suspenders guard. Its docstring
stated the heuristic as "32+ chars ... immediately preceded by `sk-`, **`key=`**,
`Bearer `, etc." — and `API_KEY_PATTERNS` has six entries, none of which is
`key=`. Reading the docstring as a spec and diffing it against the list is the
whole finding.

Five credential shapes went through: `?key=`, `?api-key=`, `?access_token=` in
the URL, `{"api_key": ...}` in a body, and an echoed error body carrying
`api-key=`. All five existing patterns fired correctly on their own shapes, so
the guard looked healthy.

**The URL rows are guaranteed, not speculative.** The `AIza`, `Basic` and
userinfo patterns are all justified by a hypothetical "echoed error body". The
query-string case needs no such luck: `normalizeUrl` strips the fragment (#56)
and userinfo (#64) and *preserves* the query string, so a request to an API
that authenticates by query parameter writes its key into the committed
cassette every single time. Azure OpenAI, Google, OAuth and Azure SAS all do
that. It is the same field and the same harm #64 fixed one component over,
whose comment says a credential "must never be committed in cleartext".

**The file named its own gap.** The `api-key` header entry's comment says Azure's
bare 32-hex key is "invisible to the `sk-`/`Bearer`/`AIza` patterns below, so
redaction-by-name is the only thing that catches it". Every word true — and
therefore: the same value in any position that is *not* a header name is caught
by nothing. A sentence explaining why one layer is load-bearing is a map of
where the other layers are blind.

Every existing pattern keys off the credential's own *prefix*, and the
credentials that matter here have none. So the new pattern anchors on the
**name** instead, which is also what lets the length bound relax from 32 to 24
without going noisy: the anchor carries the specificity.

**The negative arm is as load-bearing as the positive.** A leak guard that
refuses a `model=` name, a request id or a base64 image chunk is a guard
somebody switches off, and that is the real failure mode. The over-broad
length-only neighbour passes every positive row and dies on the innocuous ones.
The leading `\b` earned its place the same way — without it `monkey=` matches on
its trailing "key", which I only found because the row was in the table before
the regex was written.

**What I deferred.** Redacting credential query params in `normalizeUrl` is the
symmetric completion of #64, but it changes `hashRequest` output — only for URLs
already carrying a credential, i.e. cassettes already leaking and needing
re-recording — so it is a behaviour change to a public function and goes to JT.
The consequence of shipping only the scanner is worth stating plainly rather
than hiding: recording against a query-authenticated API now *fails* instead of
leaking. That is the correct direction for D-004 and a worse experience than
redacting, which is exactly why the second half exists.

**Next session:** #113's half 2 and #81 are both open for JT.

## 2026-09-08 — Issue #115: the lock found a site the issue had not named
**Duration:** ~25 min · **Branch:** `session/2026-09-08-1500-issue-115`

- #75 fixed the `__proto__`-key hazard in `canonicalize` and scoped its
  reasoning to *body* keys. The mechanism it states is not about bodies — it is
  about `out[k] = v` on an object literal — and there were three more of them.
  Measured on the shipped `redactHeaders`: `{"__proto__": "evil",
  "content-type": "..."}` goes in with two own keys and comes out with one.
- **The lock discovers the population instead of listing it, and paid on its
  first run.** This class had been found three times (#57/#70 body encoding,
  #75 body keys, #115 headers) and each time the population was scoped to the
  axis in hand. A TypeScript AST walk that finds every object-shaped `const`
  later used as `x[expr] = ...` immediately named a fourth site the issue had
  not: `headersToObject` in `fetch-recorder.ts`.
- **The fourth site has a bigger consequence than the three.** It is on the
  *response* path, so a dropped header is replayed **missing** to the
  application under test — one step past the issue's own harm analysis, which
  concluded the damage was request-side fidelity only. Reachability asserted
  rather than argued: `new Headers().set("__proto__", "evil")` is accepted by
  the WHATWG implementation, and the shipped loop produced zero own keys from a
  one-header response.
- **The partial fixes are caught only by the lock.** Fixing two of four, or the
  three the issue named, leaves the entire behavioural suite green — the tests
  exercise `redactHeaders` and never call `collectHeaders` or `headersToObject`
  directly. Three neighbours built and run: all four back to plain `{}` (4 red),
  two of four (1 red), the issue's three (1 red).
- The lock carries its own anti-vacuous floor — at least four accumulators
  across at least two files — because a walk that matched nothing would satisfy
  "no plain object literal among them" on an empty set.
- Committed fixtures verified byte-identical, rather than repeating #75's claim.
  Suite 480 → 490.

**Why this work, this session:** ai-app-integration-tests had not been touched
since 2026-09-02 and #115 was its oldest actionable issue.

**Open questions / blockers:** none.

**Next session:** whether a `__proto__` header should be *rejected* rather than
recorded is a policy question, not this fix — it is a legal field name and
`NormalizedRequest.headers` documents fidelity.

## 2026-09-09 — Issue #117: the lock discovered accumulators and hand-scoped the files
**Branch:** `session/2026-09-09-0902-issue-117`

`test/proto-key-accumulators.test.ts` shipped one session ago, and its docstring
explains that it discovers accumulators from the TypeScript AST rather than
listing them — "because a list is how the population got scoped the first three
times". It discovers accumulators *within* a file. It found the files one level
deep, and `src/support/` exists.

The same accumulator planted twice: inside `src/support/` the lock stayed fully
green; directly in `src/` it went red. One directory level apart, identical
hazard.

The recursive walk was already three files away, private to
`test/architecture-doc.test.ts`. This is the second repo today with exactly that
shape — `nextjs-streaming-ai-patterns` was the first — and the lesson is the
same: grep the repo for the same job done properly before writing a walk. It now
lives once, in `test/support/source-files.ts`, and both locks import it.

I checked that sharing is a no-op for the existing caller rather than assuming
it: 23 tests before, 23 after. When a private helper becomes a shared one, the
first caller's result set is the thing to verify, not just that it compiles.

The gap is latent — `src/support/` holds no keyed accumulator today and all five
sites are already null-prototype. The count is pinned at five so the widening
reads as a population change and not a silent behaviour one; a wider walk that
found *fewer* sites would be a regression wearing a fix's clothes.

Two process notes worth keeping. I committed on a grep that matched output
rather than on the result — `vitest run | grep "Tests "` succeeds when grep finds
a line, including `2 failed | 490 passed`, so the `&&` chain continued and the
commit landed red. And the two failures were the architecture-doc lock catching
my own prose: I had cited two throwaway probe paths that do not exist on disk
and named a Node global that resolves to no declaration in `src/`. Both rules
were right and the prose was wrong. A doc lock that reads your explanation of a
fix is working.

**Why this work, this session:** the repo's two open issues are low-priority
decision-revisits, so the hunt was the work, and the surface was the lock shipped
in the PR this run merged during Phase A.

**Next session:** `Object.assign(target, untrusted)` has the same `[[Set]]`
semantics and would be a real second hazard; every use here is
`Object.assign(new Error(...), {literal})` in tests, so it is noted rather than
built for.

---

## 2026-09-10 — the Benchmarks section was off by a factor of ten (#119)

**Focus:** `README.md`'s "Benchmarks / Results" claim, and the unit a lock for
it has to use.

**What got done.** The README said "49 vitest tests run in ~340 ms locally with
zero network access". There were 492 — 503 once this change's own tests landed.
Off by a factor of ten, in the section a reader goes to for numbers, and it had
drifted across every session that added a test.

Nothing was watching, and that is the interesting part: this repo has *two*
README locks and neither covers a number. `readme-snapshot.test.ts` pins that
quoted paths exist on disk; `readme-decision-range.test.ts` pins the `D-NNN`
upper bound. Worth asking of every README lock which *kinds* of claim it covers
and which it does not.

The Playwright half of the same paragraph is correct — exactly 3 `test(` cases
and ~5 s — and it is untouched. Saying precisely which half was wrong is worth
more than a bigger claim about the whole section.

**The unit is the trap, and it is live here.** Static `it(`/`test(`
occurrences in `test/` come to 292; the runtime executed count is 503. A
200-case gap from `it.each` parametrization. So a lock written against the
static count — the obvious spelling, a grep — would pin 292 and report green,
which is exactly how five README counts in `mcp-server-cookbook` stayed green on
wrong numbers for months. The arm that matters is therefore that the static
count is *strictly less* than the pinned one: equality of the two units is the
bug, and a lock that only checked "the README matches some recorded number"
would happily re-freeze the wrong one.

The model is lifted from that sibling repo's `check-test-count.mjs`, which had
already settled the unit, the report source and the exit-code contract.
`--reporter=json --outputFile` are extra flags on the run CI already performs,
so nothing executes twice and no new job was needed.

The duration is deliberately not locked — it is host-dependent, and asserting a
wall-clock figure is the host-environment-assertion mistake. The sentence now
gives an order of magnitude and names the host.

**Two things worth carrying forward.** A test-count lock is self-referential by
construction: this change's own 11 tests moved the number from 492 to 503, and
that friction is the point. And the checker exits 2, not 0, on a missing or
unparseable report — a check that returns success when it could not measure
anything is the quietest way to stop checking, so it has its own named row.

**The gotcha.** Restoring the third falsification arm with
`git checkout tools/check-readme-test-count.mjs` did nothing and reported no
error, because the file is *untracked*. The neighbour's edit survived into a
"restored" run that came back one red, and I read it as a real failure for a
moment. Copy to `/tmp` before every probe, including for files git does not know
about yet — this is the fifth `git checkout` incident in my notes and the first
of this shape.

**Why this was prioritized.** The repo's open issues are a demo capture needing
a recorded video and a JT-gated decision-revisit, so the surface was the
published artifact.

**Open questions / blockers:** none. Noted, not swept in:
`architecture-doc.test.ts` keeps a private recursive walk over
`example-app/app/api/`, a different tree from the `src/` the shared
`sourceFiles()` covers. It is already recursive, so it has neither the flat-walk
bug #117 fixed nor an obvious sharing story, and it excludes `*.test.ts` where
the shared walk does not.

## 2026-09-11 — #119 pinned one of three numbers in the sentence it fixed (#121)

**What got done.** #119 landed this morning and its reasoning was about numbers
generically: the existing README locks pin quoted paths and the `D-NNN` range, and
"neither covers a number". It then pinned one of the three numbers in the paragraph it
repaired — the test count — leaving the file count (29) and the Playwright count (3)
unchecked in the same breath. The README even names its deliberate omission, "the
duration is deliberately not pinned", which covers the two timings and says nothing
about the other two counts. All three were correct, so this was a coverage gap rather
than live drift, and both are as host-independent as the test count.

The file count has a near-miss worth keeping: `numTotalTestSuites` is the plausible
field and it reads 113, because it counts `describe` blocks rather than files. A check
that used it would have been green on a wrong number, which is #119's own lesson, so
there is now a test asserting the two differ. The Playwright count comes from
Playwright's own listing rather than a grep for `test(` — a grep cannot see a
`test.skip` or a project matrix running one spec twice — and it exits 2 rather than 0
on an empty listing, because matching zero against zero would be green while the e2e
suite ran nothing.

**Two corrections to my own work, both before pushing.** My first CI step ended in
`|| true`, which would have made the new lock gate nothing — the same "checker that
gates nothing" fingerprint I fixed in `mcp-server-cookbook#172` earlier in this very
session, reached by a different route. There is now an arm asserting no invocation of
this checker is neutralised that way. And that step referenced a vitest report the
`playwright` job never produces, which is why the Playwright claim has its own
`--playwright` entry point: folding it in as an optional argument and letting the root
job pass nothing would make "optional" mean "never checked".

**A third number nobody claimed.** CI runs two vitest suites — 518 tests in 29 files at
the root, and 53 in 5 files inside `example-app`. I did not merge them: 518 is the
harness library's coverage and `example-app` is the application the harness is pointed
at, so a combined 571 would overstate the harness. The README now says which suite each
number describes and states the second suite's numbers, so that suite exists somewhere
a drift check can see it.

The headline moved from 503 to 518 because this change adds 15 tests — the lock working
on its own diff.

**Why this was prioritized.** This repo's two open issues are an operator-only demo
capture and a JT-gated decision-revisit, so the work came from hunting, and the change
merged two hours earlier in this run was the freshest surface.

**Open questions / blockers:** none.

## 2026-09-22 — Issue #123: the sentence that said a check existed
**Duration:** see the issue's plan/close comment timestamps · **Branch:** `session/2026-09-22-0827-issue-123`

#122 added two numbers to the Benchmarks paragraph — the example-app suite's
"53 tests in 5 files" — and a sentence saying they were "stated here so the
suite exists somewhere a drift check can see, which it previously did not". One
grep settled it: nothing under `tools/` mentioned `example-app` at all, and both
invocations of the checker in `ci.yml` read the root suite's artifacts. A
sentence that claims coverage is checkable in one command.

So the paragraph had gone from three numbers to five while its lock count went
from one to three. #119 pinned the first number, #121 pinned the other two, and
#122 added two more in the act of closing the gap. A fix that adds a claim while
closing a claim gap is worth re-counting.

The numbers are correct today, so this was coverage rather than drift — the same
framing #121 used for its own finding. Deleting the sentence would have been
cheaper and wrong: #121's conclusion was "state the second suite's numbers **so
it exists where a check can see it**", and only the stating half had landed.

The sharpest thing here is that my own wiring arm was wrong in exactly the way
the defect it guards is. #121's recorded trap is a CI step that "referenced a
report its job never produces", so I asserted that the producing and consuming
commands name the same path — and it *passed* against a neighbour that pointed
the example-app check at `/tmp/vitest-report.json`, a real file produced by the
root job and carrying the wrong suite's numbers. Jobs do not share `/tmp`, so a
path written by another job is exactly as absent as one written by nobody. The
unit of that trap is the **job**, not the file. Scoped to the job, the neighbour
goes two arms red.

That is the third time today that a non-vacuity or wiring arm of mine walked a
wider population than the property actually discriminates — `llm-eval-harness`
#248 guarded on golden-emptiness instead of candidate mass, and
`python-async-llm-pipelines` #113's dropped-flag perturbation turned out to be a
no-op. The standing move is to build the neighbour *first* and keep the arm only
if the neighbour reddens it.

One thing that needed no work: #121 wrote the `|| true` arm as a *discovery* —
it scans `ci.yml` for the checker's filename rather than listing known steps —
so the new step was covered the moment it landed. Wiring arms written as
discoveries cover the steps that do not exist yet.

The README's root count moved 519 → 532 because this change adds thirteen tests
to the suite that count pins. That is the #119 lock working, and the second time
this repo has done it to me; the file count (29) and the example-app numbers (53
and 5) did not move.

Suite 519 → 532, lint and typecheck clean. No decision recorded: this completes
the half of #121's own stated conclusion that did not land.

**Open questions:** none.

## 2026-09-24 — Issue #125: the mismatch message rendered the two sides at different widths
**Duration:** ~5 min · **Branch:** `session/2026-09-24-0809-issue-125` · **Decision:** D-013

- `SemanticMismatchError` rendered the similarity at three places and the threshold at two. A mismatch is worse than a collision: at a similarity of `0.7449` against a threshold of `0.745`, the threshold's two places truncate to `0.74`, so the message read `semantic similarity 0.745 below threshold 0.74` — it named the larger number as the smaller one. A collision *looks* wrong; a mismatch looks fine and says the reverse.
- The claim it falsified is in the file's own header, which calls this the test-runtime smoke check "with a clear failure message when it isn't". The near-threshold case is the one where that mattered most.
- `renderComparison` widens from the caller's width only while the two render identically, always returns both sides at the same width, and never narrows. `places` is required rather than defaulted, carrying forward the narrowing regression `llm-eval-harness#252` shipped earlier in this same run — caught there only by a published-values lock this repo does not have, so an arm stands in for one.
- Arms sweep both orientations from the start, because `prompt-regression-suite#175` measured that a value-long-only sweep passes the widen-one-side neighbour. Here that neighbour is 16 arms red rather than 0.

**Why this work, this session:** hunted. The first portfolio sweep for this class searched for `:.Nf`, which is Python-only, so all four TypeScript repos came back empty; a second sweep for `toFixed` found this immediately.

**Open questions / blockers:** none.

**Next session:** the transferable note is that a cross-repo sweep's pattern can be language-specific, and half this portfolio is TypeScript. Also: three locks fired in sequence here and all three were right, including a meta-lock pinning the doc-symbol allowlist itself — budget four lock fixes into any new module in this repo.

## 2026-09-29 — #127: the mismatch message named a threshold nobody configured (~20 min)

Fourth repo in this class today, and the one I had already recorded as clean.

`renderComparison`'s loop stops as soon as the two rendered strings differ —
D-013's contract, right for an ordering, silent about whether either number is
the one in force. `threshold` is caller-supplied, so
`{ threshold: 0.85004 }` produced *"below threshold 0.8500"*: a gate the assertion
was not run at, in the message a developer copies a number back out of while
tuning. Not #125's inversion — both sides share a width and the ordering reads
correctly, which is why no existing arm could see it.

**The lesson is about my own sweep.** The grep that found this class in
`llm-eval-harness`, `prompt-regression-suite` and `vector-search-at-scale` piped
through `grep -v test` to drop test files — and every path in this repo contains
`test`, because it is in the repo name. The sweep reported zero sites and I
recorded the repo clean. A population filter keyed on a substring of the *full
path* cannot be trusted when that substring can appear in the repo or directory
name. And the false negative is silent: a repo with zero hits looks exactly like a
clean repo.

Four repos, four signatures: leh took one flag plus a standalone helper, prs took
two because one site compares two configured numbers, vsas took two composed with
a pre-existing `render_exact`, and this one takes two as an options object because
`places` is already a required positional. The class is one thing; the remedy is
not. leh's one-flag scoping claim — "value is the measured side at all six call
sites" — was true when written and falsified in a sibling repo the same day, which
is now the standing argument for a symmetric signature.

Reverts: the call-site marking 5 red, both flags inert 12 red. Three neighbours:
widen-only-the-marked-side 13 red, `toFixed(6)` 11 red, `String(other)` 16 red.
The ordinary message is byte-identical. `check:readme-test-count` fired on its own
diff for the fourth time (572 → 595). Recorded as D-014.

## 2026-09-30 — Issue #129: the README stops restating the test count
**Duration:** ~0 min · **Branch:** session/2026-09-30-0902-issue-129

- "532 is the harness's coverage" restated the root test count two lines below the pinned 595 and had gone stale. The sentence no longer restates it, and an arm limits that paragraph's integers to the pinned example-app numbers and issue refs.

**Why this work, this session:** found scanning README test-count claims across the portfolio.

**Open questions / blockers:** none.

**Next session:** none.

## 2026-09-30 — Issue #131: the documented local run paths work on a fresh Mac
**Duration:** ~1 min · **Branch:** session/2026-09-30-0907-issue-131

- The README's local e2e run and `capture_demo.sh` surface 3 now build first (`next start` needs a build); chromium detection covers macOS and `PLAYWRIGHT_BROWSERS_PATH`; the README says how to run the example app without a key. Surface 3 ran and passed on a Mac for the first time.

**Why this work, this session:** found by the fresh-clone Quickstart audit.

**Open questions / blockers:** #130 edits the same README count line (597 there, 600 here; 602 once both merge).

**Next session:** none.

## 2026-09-30T09:54:05Z — #133: added .env.example

The portfolio handoff asks every repo for a `.env.example`; this one had none. Two
variables are real operator settings: `ANTHROPIC_TEST_MODE` and
`ANTHROPIC_API_KEY`. The mode defaults to `replay` in the library and to `live`
in the example app's server, which is deliberate, and the file explains both. The
portfolio-ops#80 table also listed `RECORD_HOSTS` and `SEMANTIC_THRESHOLD` for
this repo, but those appear only in code comments as examples, and nothing reads
them. So the new test strips comments before deriving names, and a probe showed it
fails without that step. README test count is now 599 across 31 files.

## 2026-10-01 — Issue #135: the example app gets the two fixes just shipped in nextjs-streaming-ai-patterns
**Duration:** ~7 min · **Branch:** session/2026-10-01-0820-issue-135

- All three API routes threw a TypeError on a `null` JSON body, which became a 500 instead of their 400. They now refuse any non-object body with their own 400 envelope.
- The streaming page stayed at `streaming` with Run disabled when the body ended without a `done` or `error` event. It now lands in `error`, and a rejected read is caught. Three Playwright cases serve such bodies with `page.route`.
- 25 vitest and 3 Playwright tests added. README counts were recomputed from the runtime reports. Both revert probes went red.

**Why this work, this session:** a post-fix portfolio sweep after nextjs #139/#141.

**Open questions / blockers:** none.

**Next session:** none queued.

## 2026-10-01T08:52Z — #137: cassettes keep the umask and an existing file's mode

`CassetteStore.write` goes through a private `atomicWriteFile` that opened its
temp file with an explicit `0o600`, and `fs.rename` carried that mode onto the
cassette. So every recorded cassette was owner-only regardless of umask, and
re-recording over a 0644 cassette made it 0600. The temp is now opened `0o666`,
so the kernel applies the umask, and it is chmodded to an existing cassette's
mode before the rename. Six new tests, all through the public API: umask 022 and
077, overwrites of 0644/0600/0640, and a recorder-fetch run. Restoring the
original file turns 4 of them red. Part of portfolio-ops#81. README count is now
612 across 33 files. #136 edits the same README line (the Playwright count), so
whichever PR merges second needs a rebase.

## 2026-10-02 — the e2e and suite counts in the docs are right, and checked (#141)

Directly under the documented e2e command, the README said "3 passed", but
Playwright runs 6 tests. The count checker read only the first Playwright
claim in the README, and that one was correct, so it never saw the stale
line. The architecture doc said three example-app test suites, and there are
six. Both are fixed. The checker now compares every Playwright count the README
states, and a new test locks the suite count and the suite names against the
test directory. 5 new tests.

## 2026-10-02 — the recorder handles a GET passed as a Request object (#143)

`fetch(new Request(url))` under the recorder crashed. A body-less request read
back as an empty string, which the recorder then re-sent as a body on a GET,
and fetch rejects that. The same request also hashed differently from
`fetch(url)`, so it missed its cassette on replay. A request with no body is
now treated as having no body. 5 new tests against a real local server.

## 2026-10-05 — binary request bodies reach the API intact (#145)

When a request was passed as a `Request` object carrying binary data, the
recorder re-sent it to the real API as a decoded string. Every byte that isn't
valid text became a replacement character, so the API received corrupted data,
and the cassette saved the answer to a request nobody made. An earlier fix
(#93) had handled this for the other way of passing a body and believed this
path was safe. The recorder now lets the `Request` carry its own unread body.
One older test had a fake upstream that only looked where the bug put the body,
so it was changed to read what a real `fetch` sends.

## 2026-10-05 — different binary uploads no longer share a cassette (#147, D-015)

Binary request bodies were turned into text before being hashed, and every
byte that isn't valid text became the same replacement character. So two
different binary uploads could produce the same cassette, and replaying one
returned the other's response. The recorder now checks whether the bytes are
valid UTF-8. If they are, nothing changes. Eight hashes are pinned against the
old code to prove that existing cassettes still match. If they aren't, the
body is hashed as tagged base64. Only cassettes for non-text binary bodies get
new keys, and those were already unreliable.

## 2026-10-05 — the demo script works on a fresh clone (#149)

`scripts/capture_demo.sh` checks whether Playwright's browser is installed
before running its third surface. It also counted a browser installed for any
other project, so on such a machine it tried to build the example app without
installing its dependencies and failed with "next: command not found". It now
installs them first when they're missing, and its "how to install" hint
includes that step. A test runs the real script with fake npm commands to
check the order. The architecture doc's dev-server command also gained the
replay setting it needs to run without an API key.

## 2026-10-05 — the leak scanner says where the secret is (#151)

When the recorder refuses to save a cassette containing a credential, it told
you to update `redactHeaders()`. That only helps for headers, and only if you
edit the library. A key in the URL or request body stayed put no matter what.
The message now says whether the key is in the URL, headers, body or response,
and what to change for that case: for a URL key, send it as a header instead.

## 2026-10-06 — the demo script is hermetic whatever the shell exports (#153)

The demo script promises no API key, no network and no changes to committed
files. Its first section runs a test that picks its mode from the
`ANTHROPIC_TEST_MODE` variable, and that test's own comments tell people to
export the variable when re-recording. With "record" left exported, running
the demo overwrote the committed recording it replays; with "live" it called
the real API. The first section now forces replay mode, the same way the second
section already did. The third section now refuses to run when another server
is already on its port, because Playwright would have tested that server
instead of the stubbed one.

## 2026-10-06 — the streaming e2e test records what it checks (#155)

The long-stream browser test checked that the page showed its "streaming"
state by polling for that text. The state is visible for about 0.4 seconds,
and Playwright's polling looks only every half second after the first few
checks, so the test passed only because the state happened to appear early.
Adding 0.3 seconds of server latency made it fail. The test now records every
state the page shows from before the click and checks the recorded order
afterwards. It passed at every latency I tried, and it still fails when the
page skips the streaming state.

## 2026-10-06 — waitFor's deadline covers a predicate that never answers (#157)

`waitFor` checked its deadline only between polls. A check that never
finished, such as Playwright waiting for an element that never appears, which
is the toolkit's own documented example, never produced the promised timeout
error, and a slow check overran the deadline by its own length. A pending
check now races the deadline, and the timeout error still carries the last
value a check returned.

## 2026-10-06 — the recorder refuses a leaked key before calling the API (#159)

The recorder refuses to save a recording that contains an API key. When the
key was in the request itself (in the URL, a header or the body), it still
made the real API call first, then refused, and did so again on every retry.
The request is now checked before anything is sent; keys that only show up
in the response are still caught afterwards.

## 2026-10-06 — re-recording the demo uses your key (#161)

The documented way to re-record the demo recording is to run the demo test
with `ANTHROPIC_TEST_MODE=record` and your API key. The test ignored the key
and always sent a placeholder, so the real API answered "unauthorized" and
that answer was saved over the committed recording, breaking the test until
the file was restored from git. The test now sends the key from the
environment when one is set; normal replay runs are unaffected.

## 2026-10-07 — the retry helper retries the Anthropic SDK's connection errors (#163)

`withRetryBudget`'s default rules were supposed to retry network flakes, but
the Anthropic SDK wraps them (the real cause sits one level down), so a
refused connection or a timeout was treated as a hard failure and never
retried. The rules now look through the wrapped causes and recognise the SDK's
connection-error class. A new test drives the real SDK against a refused port
and a silent server and sees all three budgeted attempts.
## 2026-10-07 — the similarity check handles accents and Indic scripts (#165)

The semantic-similarity assertion treated accent and vowel marks as
punctuation. Two unrelated Hindi words ("book" and "scribe") came out as the
same three consonants and scored a perfect match, and an accented word typed
two ways that look identical scored only 0.5. Marks now stay part of their
word, and text is normalised first, so both cases behave correctly.

## 2026-10-08 — very long waitFor timeouts no longer fire immediately (#167)

Since #157, `waitFor` stops an async check that takes too long by setting a
timer for the remaining time. Node cannot set a timer longer than about 24.8
days; anything longer silently becomes 1 millisecond. So passing a huge
timeout (for example `Number.MAX_SAFE_INTEGER`, meaning "let the test runner
decide") made every async check fail instantly with "timed out after 1ms".
The timer is now set in pieces of at most 24.8 days, so the timeout means
what it says.

## 2026-10-08 — the README test-count check can no longer pass by not running (#169)

The script that checks the README's test count only ran its checks when it
recognised itself as the program being run, and it did that by comparing two
different spellings of its own path. When the repository sat under a folder
with a space in its name, or was reached through a symlink (macOS's `/tmp` is
one), the spellings differed, the script did nothing at all, and it reported
success even for a report file that did not exist. It now compares the real
file paths, so it always runs.

## 2026-10-08 — the CI leak check runs the real scanner (#171)

The README promises that a CI job re-checks every committed recording for
leaked API keys. That job was two hand-written search patterns covering only
two of the seven key shapes the recorder refuses, and both still had the
end-of-match quirk fixed in the recorder back in #60. A recording containing a
Google key, HTTP Basic credentials, a `user:pass@` URL or an `?api-key=` query
string passed CI. The job now runs the recorder's own scanner over every
committed recording, so the two checks cannot drift apart again.

## 2026-10-08 — binary responses survive recording (#173)

The recorder promised to replay responses byte-for-byte, but it read every
non-streaming response as text. Any byte that was not valid UTF-8, such as in
an image or file download, was replaced with a placeholder character. Both the
caller during recording and every later replay got the damaged bytes. The
recorder now keeps the bytes: text responses are saved exactly as before, and
anything else is saved as base64 and turned back into the original bytes on
replay. This mirrors the fix made to request bodies in October (#147).

## 2026-10-09 — The secret scanner reads binary bodies too (#175)

Recently, request and response bodies that are not ordinary text started being
stored in the cassette in an encoded form (base64), so that their exact bytes
replay. The check that refuses to save a cassette containing an API key only
looked at that encoded text, not at the bytes behind it. A key inside a binary
body was therefore saved, and the CI re-check let it through. The scanner now
decodes those bodies before checking them.

## 2026-10-09 — The example app reports a cut-off stream as an error (#177)

The demo app's streaming endpoint always ended with a "done" message, even
when the model's answer had been cut off by its 256-token limit (likely for
any real prompt) or the connection dropped mid-answer. It now checks how the
model's stream ended and sends an error naming the cause unless the answer
actually finished. This is the same fix made in the Next.js streaming repo
earlier in this run.

## 2026-10-09 — The example tools route answers only when the model finished (#179)

The demo app's tool route makes up to two model calls and returns the final
text. It never checked why the model stopped. An answer cut off by the token
limit was returned as if complete. A tool call cut off mid-way still ran the
tool on partial input. A model that wanted yet another tool got an empty
"answer" with a success status. All three are now errors that name the cause.

## 2026-10-09 — Re-recording a symlinked cassette updates the shared file (#181)

If a cassette in the fixtures folder was a symbolic link to a shared file,
reading it followed the link, but recording replaced the link with a private
copy. The shared file then went stale. The writer now follows the link and
updates the file it points to, the same fix made in the Python repos yesterday.

## 2026-10-12 — The cassette leak scanner sees secrets inside text fields (#183)

The scanner that stops API keys being saved into test recordings checked the
recording's JSON text. Response bodies and streaming frames are stored as
strings, and inside a string every quote and newline gets escaped. That hid the
very patterns the scanner looks for, so a token echoed back by an API was saved
and the CI check passed it. The scanner now also reads each text field as
itself, and any JSON inside it. Eight shapes that slipped through are now
refused, and ordinary traffic still passes.

## 2026-10-12 — `waitFor` reports its last value accurately (#185)

When `waitFor` gives up, its error message says what the condition last
returned, which is always a "falsy" value such as false, 0 or an empty string.
Four of these printed as something else: NaN showed as `null`, `-0` and `0n`
as `0`, and an empty string as nothing. NaN usually means something failed to
parse, so that is exactly the clue the message should give. Each value now
prints as itself.

## 2026-10-12 — The example app's error demo names the real error (#187)

The demo's "upstream error" endpoint is meant to show what kind of error the
Anthropic SDK raised. It read the error's `name`, which the SDK sets to
"Error" for every failure, so the demo always said "Error". It now reports the
SDK's error class (for example `NotFoundError` or `RateLimitError`) and the
API's own error type, and a new test covers it.

## 2026-10-12 — Cassettes that would replay the wrong bytes are refused (#189)

Reading a recorded cassette checks its shape before replaying it. It checked
that a streaming response's frames were a list, but not that each frame was
text. It checked that an encoded body said "base64", but not that it actually
was base64. Either kind of hand edit or corruption replayed different bytes
than were recorded, without any error. Both are now refused when the cassette
is read.

## 2026-10-13 — The leak scanner reads streaming events however their lines end (#191)

Yesterday's fix made the scanner look inside each streaming event's data. It
found that data by splitting on newlines, but a stream may also end its lines
with a bare carriage return, and the recorder already handles that. For such a
stream, or for an event whose data is spread over several lines, the data was
never read, so an echoed key was saved and the CI check passed it. The scanner
now splits lines the same way the recorder does and joins multi-line data
before reading it.

## 2026-10-13 — A key in a mislabelled body no longer slips past the leak check (#193)

When a recording marks a body as base64, the leak scanner reads the decoded
bytes instead of the stored text. If the body was not really base64, for example
after a hand edit, decoding quietly dropped most of it, and a key written in
plain text in the file was never seen. The CI check passed such a file. The
scanner now also reads the stored text whenever it is not genuine base64.
Recordings made by the recorder are unaffected.

## 2026-10-13 — A byte order mark no longer merges two recordings (#195)

When a request body is sent as raw bytes, the recorder turns those bytes into
text to decide which cassette the request belongs to. That conversion quietly
dropped a leading byte order mark (three invisible bytes some editors put at
the start of a file), so a body with one and the same body without one were
filed as the same request, and replay could hand back the other one's
response. The mark is now kept, so the two are separate recordings, and a
body sent as text or as its bytes is matched the same way.

## 2026-10-13 — Streams are recognised whatever the capitalisation (#196)

The recorder decides a response is a live stream by its content type. It only
recognised the lower-case spelling `text/event-stream`, though the standard
says capitalisation does not matter. A server or proxy writing
`Text/Event-Stream` got its stream saved as one block, and replay then handed
the app the whole stream at once instead of event by event, which is the very
behaviour these tests exist to check. Any capitalisation is now recognised.

## 2026-10-13 — Invisible characters no longer split a word in the similarity check (#199)

The text-similarity check broke words apart at invisible formatting
characters, such as the soft hyphen web pages use as a hyphenation hint or
the joiner characters that are part of normal Persian and Hindi spelling.
Two texts that look exactly the same on screen scored 0.25 and failed, and
the error message showed them as two identical lines. These characters are
now removed before comparing, so such texts match. The zero width space,
which Thai and Khmer use to separate words, still separates them.

## 2026-10-14 — The leak check spots "bearer" and "basic" credentials in any case (#201)

Before a recording is saved, the leak check looks for credentials such as a
`Bearer` token or a `Basic` username and password. It only recognised those two
words with a capital first letter. The standard says the case doesn't matter,
so a token sent as `bearer ...` or `BASIC ...` in a custom header, a request
body or an echoed error message was saved to the cassette, and the CI check
passed it. Both words are now matched in any case. Ordinary lowercase text such
as "the basic plan" still passes.

## 2026-10-14 — The CI leak check reads symlinked cassettes (#203)

The CI job that re-checks every committed cassette for leaked keys walked the
fixtures folder and silently skipped anything that was a shortcut (symlink): a
linked cassette, a linked folder of cassettes, or a broken link. Replay follows
those links, and recording writes through them since #181, so a shared-fixtures
setup was used by the tests but never checked. The job reported "0 cassettes"
and passed. It now follows links, walks a linked folder once (so a loop can't
hang it), and fails on a broken link.

## 2026-10-14 — The recorder sends the request method exactly as the app wrote it (#205)

The recorder capitalised every request method before sending it on, but the
standard only capitalises six common ones (GET, POST and so on); any other
method is sent exactly as written. So an app calling `patch` in lower case had
`PATCH` sent for it while recording. The real server would have rejected the
lower-case call, but the recording saved a success, and every later replay
passed even though the same code fails against the real API. The two spellings
also shared one recording. The recorder now treats methods the way `fetch`
does, so the recording matches what the app really sends; existing recordings
are unaffected.

## 2026-10-14 — The streaming demo's Run button stays off until the answer finishes (#207)

The demo page turns its Run button off while an answer is streaming in, but
the check named only two of the three in-progress states. Right after the
first word arrived, Run came back on. Clicking it then started a second answer
on top of the first: the words from both were mixed into one reply, and the
page said "done" while the second answer was still arriving. The button now
stays off from the click until the answer finishes or fails, and a new browser
test feeds the stream one piece at a time to check it at each step.

## 2026-10-15 — The tool-use and error screens work without an API key (#209)

The README says all three example-app screens run with
`ANTHROPIC_TEST_MODE=replay` and no API key, using the built-in stand-in for
the Anthropic API. Only the streaming screen did. The stand-in answered every
request as a stream, including the ordinary one-shot requests the tool-use
and error screens make, so the tool-use screen failed on every question and
the error screen's "upstream" case showed the message meant for an upstream
that did not fail. One-shot requests now get the reply the real API would
give: a tool call and then an answer, or a "model not found" error for the
error screen's deliberately wrong model. Streaming requests are answered
exactly as before.

## 2026-10-15 — A hosts list containing only spaces is refused instead of silently going live (#213)

The recorder and replayer refuse an empty hostname, because a hostname that
matches nothing makes every call go to the real API with nothing recorded.
But a hostname made only of spaces (or a tab or newline), which is what a
blank `.env` value split on commas gives you, got past that check: matching
trims spaces off first, so it became empty after the check had already
passed. Every call went live and no recording was written, with no error. An
old test even had a title saying this case was refused while checking that it
wasn't. Both checks now trim before judging, so a blank entry fails at setup
with a message saying why; a real hostname with stray spaces still works.

## 2026-10-15 — The error screen names the right error in the built app (#211)

The error screen's "upstream" case shows which kind of API error occurred,
such as "NotFoundError". It read that name from the error's class, and the
production build shortens class names to save space, so the served app
showed `u` instead. The test suite runs the unshortened code and never saw
the problem. The name now comes from comparing the error against the SDK's
own error types, which works the same in tests and in the built app.

## 2026-10-15 — The CI secret check now refuses a recording with a repeated field (#216)

CI re-checks every committed recording for leaked API keys, but it checked the
recording as read by the standard JSON reader, which keeps only the last copy
of a field that appears twice. So a file where someone "redacted" a key by
adding a second, blanked-out line below the real one looked clean to the check
while the real key was still in the file going into git. The old grep-based
check, replaced on 10-08, read the raw file and would have caught it. The check
now fails on any recording with a repeated field, naming the field; the
recorder never writes one, so real recordings are unaffected.

## 2026-10-16 — A hosts entry with a port or a scheme is refused instead of silently recording nothing (#219)

The recorder only intercepts requests whose hostname matches an entry in
`hosts`. An entry written as `"127.0.0.1:8080"` or `"https://api.anthropic.com"`
looked configured but never matched, so record mode called the real API and
saved nothing, and replay then asked the user to add a host they had already
added. Such entries are now refused when the recorder or replayer is created,
and the error suggests the hostname to use instead.

## 2026-10-19 — the Playwright CI job is pinned to Ubuntu 24.04 (#227)

GitHub started running `ubuntu-latest` jobs on Ubuntu 26.04 this morning, and
the Playwright version this repo uses (1.60.0) refuses to install a browser
there. Every pull request's `playwright` job failed before running a test, and
main would have gone red on its next push with nothing changed in the repo. The
job is now pinned to `ubuntu-24.04`. A small test ties the pin to the
Playwright version, so upgrading Playwright forces the question of whether the
pin can go. 3 new tests.

## 2026-10-16 — Custom stopwords match however they are capitalized or encoded (#221)

The text-similarity helper lowercases and Unicode-normalizes every word before
comparing, but it checked custom stopwords exactly as the caller wrote them. A
stopword like "Claude" or a decomposed "café" therefore never matched anything.
Custom stopwords now go through the same normalization as the words they are
meant to remove.

## 2026-10-19 — An API key in a form upload or a multi-line JSON body is now caught (#223)

The recorder refuses to save a recording that contains an API key, and CI
re-checks committed recordings the same way. Neither check worked for a form
upload (`FormData`), which the recorder saves as one small JSON line per
field, or for a body made of several JSON lines. A field called `api_key`
holding a plain key was sent to the real API and saved to the recording, and
the CI check passed it. The check now reads each line on its own and sees a
form field's name next to its value, so these are refused before any real
request is made, the same as the equivalent JSON or URL-encoded body.

## 2026-10-19 — A wildcard hosts entry is refused instead of silently recording nothing (#225)

The recorder matches a request's hostname against `hosts` exactly. An entry
like `"*.anthropic.com"` or `"*"` looked like it covered every subdomain, but
it matched nothing, so record mode called the real API and saved no recording.
The check added for #219 did not catch it because the URL parser accepts `*`
in a hostname. Any entry containing `*` is now refused, and the error says
wildcards are not supported and each hostname has to be listed.

## 2026-10-20 — An API key inside a binary form-upload file is now caught (#229)

When a form upload (`FormData`) includes a file that is not valid text, the
recorder saves that file as base64. The leak check only decoded base64 when
the whole request body was stored that way, which a form upload never is. A
key inside such a file was therefore sent to the real API and saved to the
recording, and the CI check of committed recordings passed it, even though the
same bytes sent any other way were refused. The check now decodes that file
too, using the same rule it already used for base64 bodies, so the request is
refused before any real call is made. 11 new tests.

## 2026-10-20 — A form upload sent as a Request object now records and replays (#231)

A form upload (`FormData`) wrapped in a `Request` object was hashed from the
bytes actually sent, and those bytes contain a random separator that changes
every time. Each run therefore wrote a new recording that replay could never
find. An API key in such a form also slipped past the leak check, because the
check did not recognize a key in that format, so the key was sent to the real
API and saved. The recorder now reads the form back into its fields and
treats it exactly like a form passed the usual way: one recording for both
styles, and the key is refused before any real call. 13 new tests. Two rare
cases (a line break inside a field, a file with no type) still differ between
the two styles; that is #233.

## 2026-10-21 — An API key in a query string, a form body, or a JSON key is now caught (#237, #238)

When a request put an API key in the URL's query string or in a form body, the
recorder saved it in the web's encoded form, where `+` becomes `%2B`, `/`
becomes `%2F` and a space becomes `+`. The leak check read that encoded text,
so a key containing one of those characters, or a `Bearer` token, was sent to
the real API and saved, and the CI check of committed recordings passed it.
The check now also reads the decoded form, so those requests are refused
before any real call. In the same change, the check now also reads JSON object
keys, not only values. A key hidden in a JSON key (for example after a line
break) used to slip through. 28 new tests.

## 2026-10-21 — Stopwords with an apostrophe or hyphen now work or fail loudly (#239)

The text-similarity check strips punctuation from the text it compares, but
caller-supplied stopwords were not stripped the same way. A French stopword
like `l'` or `d'` therefore never matched anything, and two French sentences
scored 0.40 instead of 0.67. A stopword whose punctuation leaves a single word
(`l'` becomes `l`) now works. One that breaks into several words (`don't`,
`e-mail`, `thank you`) is treated as a phrase: its words are removed only when
they appear together and in order, so a lone `mail` is kept. A first version
raised an error instead; that was changed before merge because standard
English stopword lists contain `don't`, `isn't` and similar. 26 new tests.

## 2026-10-22 — FormData with a line break in a value, or an untyped file, is one recording again (#233)

A form upload sent as a `Request` and the same upload sent as a plain fetch
body were saved as two different recordings when a text field contained a bare
line break, or when a file had no type. On the wire, line breaks are rewritten
to CRLF and a missing type becomes `application/octet-stream`, and a `Request`
can only be read back in that rewritten form. Both shapes now record values
and file types the way the wire carries them, so they match. Only recordings of
those specific bodies change their key, and they fail loudly and re-record.
Field names were left alone: Node 20, which CI uses, reads back a field name's
escaped line break differently from newer Node versions, so which form to
record is written up on #233 for a decision. While testing, I found that a form
upload containing a file with an empty filename skips the leak check and sends
an API key to the real service (#243). 18 new tests.

## 2026-10-22 — A credential in a form upload the recorder keeps as raw bytes is refused before it is sent (#243)

A form upload sent as a `Request` with a file whose filename was empty skipped
the leak check: the recorder kept its raw multipart bytes, where an `api_key`
field is a header line, a blank line and the value, a shape the leak patterns
never matched. The key was sent to the real service and saved in the
recording. The leak scanner now reads each part of a multipart body as
`name=value`, so the existing check refuses it before the call. That also
covers other ways a body ends up as raw bytes: Node 20 (which CI uses) reorders
fields when a file comes before them, and hand-built multipart bodies were
never parsed at all. Recordings of such uploads still get a new name on every
run, because the random boundary is part of the key; the options for that are
written up on #243 for a decision. 13 new tests.

## 2026-10-22 — A credential sent under a name like `x_api_key` or `subscription_key` is refused before it is sent (#246)

The leak check recognised `api_key` and `x-api-key` but not `x_api_key`,
`openai_api_key`, `x_access_token` or `subscription_key`. The pattern began with
a word-boundary test, and an underscore counts as part of a word, so a name
with an underscore-joined prefix never matched. The key was sent to the real
service and saved in the recording, and the CI check of committed recordings
passed it too. Credential names like `api_key` and `access_token` now match
whatever is joined in front of them, and `subscription_key` (Azure's name) was
added. A plain `key` keeps the old rule so `monkey` and `cache_key` are not
mistaken for credentials; that table is pinned by the tests. 16 new tests.

## 2026-10-23 — A credential in a multipart part is refused however its `Content-Disposition` header spells the name (#247)

The #243 fix read each multipart part as `name=value`, but only when the
header said `form-data; name="..."` exactly: the name in double quotes and
first. An unquoted `name=api_key`, a `filename` before the name, a space
before the `;`, single quotes, a header folded onto a second line and the
encoded `name*=utf-8''api_key` form all got past it. The key was sent to the
real service and saved in the recording, and Node's own parser reads the first
two as a field called `api_key`, so a real server would have received it. The
scanner now reads the header's parameters properly and finds the name in any of
those spellings. A `;` inside a quoted filename doesn't split the list, and an
apostrophe in an unquoted filename doesn't hide the name after it. 22 new
tests.

## 2026-10-26 — OAuth secrets and credential headers like `x-api-token` are refused before they are sent (#250)

The leak check knew four credential names: `api_key`, `access_token`,
`auth_token` and `subscription_key`. An ordinary OAuth token request carries
`client_secret`, `refresh_token` or `password` instead, and each of those was
sent to the real service and saved in the recording; so were headers like
`x-api-token`, GitLab's `private-token` and `x-client-secret`. The list is now
taken from the OAuth specs and common vendor header names rather than from
memory. `token` and `secret` on their own follow the same rule as `key`, so
`x-vault-token` is refused while a pagination name like `next_page_token` still
records. OAuth's `code` was left out on purpose because ordinary error replies
use a `code` field. 28 new tests.

## 2026-10-26 — A credential sent under a camelCase name like `openaiApiKey` is refused before it is sent (#251)

The #246 fix made credential names match whatever was joined in front of them
with `-` or `_`, but any letter in front still blocked the match. That meant
camelCase names, the normal style in JavaScript request bodies, slipped
through: `openaiApiKey`, LangChain's `openAIApiKey`, `xApiKey` and
`userAccessToken` were sent to the real service and saved in the recording.
A credential name that starts with a capital letter right after another
letter or digit now counts as joined. All-lowercase glue like `myapikey` still
does not, and `cacheKey` and `nextPageToken` still record, like `cache_key`.
The fix the issue sketched (a lowercase letter before the capital) would have
missed `openAIApiKey`, and a test pins that. Header names are lower-cased before
the check, so a camelCase header name isn't covered by this fix. 22 new tests.

## 2026-10-26 — A multipart field hidden behind a filename ending in a backslash is refused (#252)

The #247 reader treated a backslash inside a quoted filename as escaping the
quote after it, the way the HTTP spec and Node 20 do. Node 25 treats the
backslash as an ordinary character instead. So in a hand-built body with
`filename="a\"; name="api_key"`, Node 25 sees a field called `api_key`, while
the leak check saw one long filename and no field name, and the key was sent
and saved. The check now reads the header both ways and refuses the request if
either reading names a credential. Ordinary filenames with an escaped quote
still record. 5 new tests.

## 2026-10-26 — OpenAI responses with token probabilities can be recorded again (#256)

The #250 fix made the plain names `token` and `assertion` count as credential
names everywhere in a recording. With `logprobs` turned on, OpenAI returns every
generated token under a field called `token`. Some real tokens are long runs of
dashes or equals signs, or long code identifiers, and those look exactly like
a credential value, so the recording was refused after the real call had
already been made. Eval results with an `assertion` field were refused the
same way. The plain names now count only where the OAuth specs actually put
them: the URL query, request headers, and form bodies. Compound names like
`access_token`, `refresh_token` and `client_assertion` are still refused
everywhere. 45 new tests use real tokenizer tokens.

## 2026-10-27 — A hand-built OAuth form body is refused again (#258)

The #256 fix limited the plain names `token` and `assertion` to form bodies,
the URL and headers. But it only counted a body as a form if it looked exactly
like what `URLSearchParams` produces. A body with a trailing `&`, a space in a
value, a trailing newline, a byte-order mark or a bare flag like `verbose` is
still parsed as a form by Node, undici and Python, so the server got the token.
The leak check did not see a form, so the token was sent and saved. The check
now accepts the same shapes those parsers accept. A body sent with a
form-urlencoded content-type counts as a form whatever it looks like. OpenAI
token-probability responses still record. 79 new tests.

## 2026-10-28 — Secrets containing "~" are no longer recorded (#261)

The recorder refuses to save anything that looks like an API key or token. Its
pattern for a token's characters did not include `~`. Every Microsoft Entra
ID (Azure AD) client secret contains one, so a standard sign-in request was
sent live and saved with the secret in it, and the CI check that rescans saved
recordings let it through. `~` is now included, and such a request is refused
before anything is sent. PR #262.

## 2026-10-29 — Redis/AMQP passwords with no username are no longer recorded (#263)

The leak check catches connection strings like `postgres://user:password@host`,
but it needed a username before the colon. Redis and AMQP normally write a
password with no user as `redis://:password@host`, and those passwords are
often too short for the separate `password` name rule, so such a URL in a
request body was sent and saved. The username can now be empty, and the
password still has to be present, so `ssh://git@github.com` and
`redis://user:@host` still record. 21 new tests. PR #266.

## 2026-10-29 — Large JSON integers and 1e400 get their own recordings (#264)

The recorder decided which saved recording matches a request by reading its
JSON body first, and JavaScript rounds every number to a double. So the IDs
9007199254740993 and 9007199254740992 looked like the same request, and
`1e400` looked like `null`. The second recording overwrote the first, and
replay returned the other request's response. A body with an integer too big
to hold exactly, or a number that overflows, is now matched by its exact text.
Every other request matches exactly as before, which 33 recorded hashes prove,
and `1.0` still matches `1`. 50 new tests. PR #267.

## 2026-10-29 — Query strings that are not UTF-8 no longer share a recording (#265)

The recorder files each request under its URL with the query parameters
sorted. To sort them it decoded each parameter as text. A percent-escape that
is not valid UTF-8, such as `%FF`, became the replacement character `�`, so
`?s=%FF` and `?s=%FE` were saved as the same recording and replay could
return the wrong response. Each parameter is now kept as its exact bytes.
Every ordinary URL is written exactly as before, and the hashes of 28 such
URLs are pinned. 42 new tests. PR #268.

## 2026-10-30 — A JSON body with a repeated key gets its own recording (#270)

JavaScript keeps only the last value when a JSON object repeats a key. So the
recorder read `{"model":"a","model":"b"}` as `{"model":"b"}`, saved both
under one recording, and replay returned the other request's response. A
server that keeps the first value, or rejects the body, treats them
differently. A body with a repeated key is now matched by its exact text, the
same rule #267 uses for numbers JavaScript cannot hold exactly. The check
already existed in the committed-recording scanner, so it moved into `src/`
and both use it. As a side effect, a credential hidden under a repeated key is
now caught before the request goes out. 47 recorded hashes prove every other
request matches exactly as before. 69 new tests. PR #271.

## 2026-10-30 — The committed-recording scanner's report is no longer cut short (#269)

The scanner that checks committed recordings for leaked secrets printed one
line per bad file and a summary, then exited immediately. On a Mac, output to
a pipe is written in the background, and exiting immediately throws away
whatever has not been written yet. A reader that fell behind received only 49
of 1000 lines and no summary. The scanner still failed, but the report did
not say which files. This caused an intermittent local test failure. The
scanner now sets its exit code and finishes normally, so everything is written
first. Two other scripts that printed and then exited get the same change.
6 new tests. PR #272.

## 2026-10-30 — The leak scan reads every value of a repeated key (#273)

The leak scanner reads JSON stored inside a recording by parsing it, and
JavaScript keeps only the last value when a JSON object repeats a key. A key
placed in an earlier value, right after a `\n`, was never seen: neither the
parse nor the raw text showed it. Since #271 such a request is stored as its
exact text, so the key was written to the recording, and the scanner that
checks committed recordings passed it. Error responses from a server had the
same gap. When a JSON text repeats a key, the scanner now also reads every
value, each next to its own key. Both the recorder and the committed-recording
scanner now refuse these recordings, and the request is refused before it is
sent. 23 new tests. PR #274.

## 2026-10-30 — The leak scan decodes a JSON string, and its nesting cap fails closed (#275)

The leak scanner read JSON stored inside a recording only when it began with
a brace or a bracket. A JSON value can also be just a quoted string, and those
were never decoded. That covers a server response that is a bare string, a
streaming event whose payload is a string, and a "double-encoded" response
where a proxy turned JSON into a string. A key hidden behind an escape in one
of these was written to the recording, and the scanner for committed
recordings passed it. The scanner now decodes quoted strings too, and a
double-encoded body is unwrapped layer by layer. Separately, the scanner
stopped silently after four layers of JSON-inside-a-string, so a key wrapped
deeper was never read. It now refuses a recording that is still nested at
that depth. 33 new tests. PR #276.

## 2026-12-01 — Both lockfiles refreshed to clear published advisories (#277)

The two committed lockfiles pinned package versions that have published
security advisories. In the example app five of them were packages the app
runs with, including a critical one in Next.js. Running `npm audit fix`
without `--force` in each directory moved them to fixed releases inside the
ranges `package.json` already allowed: Next.js 15.5.18 to 15.5.29, sharp
0.34.5 to 0.35.6, and a handful of smaller ones. Only the two lockfiles
changed. The example app's production audit went from 5 findings (1 critical)
to 2, and the root's development-only audit from 18 to 6. Every CI gate was
run locally on the new lockfiles, including the Playwright suite, and all
passed with the same test counts as before; no recording was touched. What is
left needs a major upgrade and is a decision for JT, filed as #278: Next.js 15
depends on an old PostCSS that only Next.js 16 replaces, and the Vitest 2
development chain is fixed only by Vitest 4. No test was added, because the
change is lockfile data. PR #279.

## 2026-12-08 — The leak scan parses JSON held in a plain form value (#280)

The scanner that refuses to record a credential read the values of a web
form only when the form text held a `%` or a `+`. A body built by hand in the
Slack webhook style, `payload=` followed by JSON, has neither, so the JSON was
never parsed and a key written after an escaped newline inside it stayed
hidden: the request was sent live, the recording was written, and the scanner
for committed recordings passed it. Adding one unrelated `+` anywhere in the
body made the same request be refused. The scanner now offers each form value
to its JSON parse. The fix the issue suggested, visiting every value again,
was built and run first; it crashed with a stack overflow on an ordinary
response of 8000 lines of assignments, so the values are parsed without that
recursion. One test row inherited from the interrupted session expected a
form-shaped text holding a `token` field of 32 dashes to be accepted; it is
refused on `main` as well, so the row was rewritten to a sentence that is not
a form. 34 new tests; with the source change reverted 18 fail and 16 controls
pass. Two shapes are still recorded, one pair per line and JSON with a raw
`&` inside it, filed as #282. PR #283.

## 2026-12-09 — A mark with no letter before it is not a word (#281)

The text comparison in `src/support/semantic-assert.ts` splits text into
words and keeps combining marks as part of a word, which is right for an
accent on a letter. An emoji such as a red heart or a warning sign is often
followed by an invisible mark, the variation selector U+FE0F. The emoji is
punctuation and was removed; the selector was left behind and counted as a
word of its own. So an expected text of a heart and an actual text of a
warning sign each became the same single word and scored 1.0, a pass, and a
warning sign in front of "Refund approved" lowered its score against the same
two words to 0.667. The split now strips marks from the front of each piece
and drops a piece that was only marks. A heart alone has no words, so the
existing "no informative tokens" error is raised instead of a pass, and the
leading warning sign no longer changes the score. A keycap (a digit followed
by two marks) is left exactly as it was and pinned by a test, because its
marks follow a digit; treating it as the plain digit would be a second change
and was not needed here. 19 new tests; with the source change reverted 12
fail and 7 controls pass. The suite went from 1585 to 1604 tests. The code was
pushed on 2026-12-08 by a session that was interrupted before writing this
entry; the figures here were measured again on 2026-12-09. PR #284.

## 2026-12-09 — The leak scan parses the JSON after an `=` wherever it ends (#282)

After #280 the scanner read the JSON in a web-form value only when the value
was exactly what the standard form parser returns for a pair. Two hand-built
bodies fell outside that. With one pair per line, the parser sees a single
pair whose value starts with the first line. With a raw `&` inside the JSON,
the parser cuts the value at the `&` and neither half is JSON. In both, a key
written after an escaped newline inside the JSON was sent live, written to
the recording, and passed the scanner for committed recordings. The scanner
now walks forward from each `=` that is followed by `{`, `[` or `"`, matching
brackets and quotes until the value closes, and hands that slice to the JSON
parse it already had. So the value is read whether it ends at the end of the
line, at the end of the text, or before more text such as `&channel=general`.
The walk gives up at the first character that JSON cannot hold at that point,
which keeps the work proportional to the length of the text: a response of
32000 lines took about four times as long as one of 8000 lines in every shape
measured. 48 new tests; with the source change reverted 28 fail and 20
controls pass. The suite went from 1604 to 1652 tests. A test that asserted
on the timing ratio was written and removed, because it measures the machine
it runs on. PR #285.

## 2026-12-18 — The leak scan reads JSON escapes decoded wherever they stand (#286)

The scanner parsed JSON held inside a string only where it could find the
JSON's start: the whole string, a line, an SSE `data:` payload, a form value,
or the text after an `=`. JSON after anything else was read as raw text:
`config: {...}` in a prompt, pretty-printed JSON pasted into one, an upstream
error such as `upstream said {...} and failed` or `400 {...}`, an SSE line
`data: got {...}`. In raw text an escaped line break is a backslash and the
letter `n`, so a key written right after it has a letter in front of it and
the key patterns, which need a word boundary there, do not match. Each of
those five shapes was sent live, written to the recording, and passed the
scanner for committed recordings. Adding one more prefix to look for is what
#280 and #282 did, and the list has no end. So the scanner now also reads
every string that holds a backslash a second time with its JSON escapes
decoded in place, beside the raw string, and does not need to find the JSON
at all. A run of backslashes before an escape letter counts as one escape,
which covers JSON nested inside JSON at any depth in a single pass. The cost
is that an escaped backslash followed by `n` (a Windows path written inside
JSON) is read as a line break; that can only cause an extra refusal, and only
when what follows looks like a credential. Windows paths, regex source, LaTeX
and the scanner's own refusal message still record. The decoder is a plain
forward loop, so its work is proportional to the length of the text. The
worktree had been left by a session that was cut off on 2026-12-16 with an
uncommitted draft and no tests; the draft's regex-based decoder was replaced
by the loop and everything was measured again. 77 new tests; with the source
change reverted 41 fail and 36 controls pass. The suite went from 1652 to
1729 tests on Node 25.5 and Node 20.9. PR #289.

## 2026-12-18 — The architecture doc's leak-rule count is compared with the scanner (#288)

`docs/architecture.md` said the body scan "rejects on six regexes" and listed
six. The scanner runs ten: the rule for a credential-shaped value after a
`key=`-family name (#113), the camelCase join of those names (#251), and the
two rules that read a bare `token` or `assertion` on form surfaces (#256) were
each added without the paragraph being touched. The same paragraph had said
"three" when there were six (#66), and that was fixed by changing the word, so
nothing stopped it drifting a second time. The paragraph now gives the count
as numerals (10 in total, 8 that read every text, 2 that read only the form
surfaces) and names every rule. The list the scanner loops over used to be
built inside `assertNoLeakedSecrets` on each call; it is now one constant,
`LEAK_SCAN_CHECKS`, exported from `src/cassette.ts` but not from the package
entry point, and the function iterates it. A new test reads the three numbers
from the paragraph and compares them with that list, and treats a count
written as a word as a failure. The test also keeps one row per rule, with a
phrase the paragraph must contain and a sample the rule must match, and
requires as many rows as there are rules, so a new rule fails the test until
the paragraph describes it. No pattern and no scanning behaviour changed.
31 new tests; with the doc restored from main 7 fail and 24 controls pass, and
with an eleventh pattern added to the scanner 4 fail. The suite went from 1729
to 1760 tests on Node 25.5 and Node 20.9. PR #290.

## 2026-12-18 — Both case spellings of a word are one token (#287)

`tokenize` normalized text to NFC and then lower-cased it. A few letters have
a single lower-case code point but no single upper-case one: the upper case
of `ǰ` is `J` followed by a combining caron, and the upper case of `ΐ` is
three code points. NFC cannot compose those, and lower-casing them left a
base letter plus marks, which is not NFC and is not the token the lower-case
spelling gives. A word containing such a letter and the same word in upper
case shared no token and scored 0.0. A sweep of every code point found 23
such letters, the same 23 on Node 20.9 (Unicode 15.0), Node 22.19 (16.0) and
Node 25.5 (17.0). The fix is one line: normalize to NFC a second time, after
lower-casing. The first NFC is kept, and caller stopwords go through the same
function. After the fix the sweep finds none. The new tests run the sweep at
test time and hard-code neither the list nor the count, because both depend
on the Unicode version Node ships; they also check that every token is NFC
and that a token tokenizes to itself. Pairs where upper-casing loses
information, such as `ß` and `SS`, and locale casing are left as they were.
The change stays inside `normalizeText`, away from `jaccardSimilarity`, which
the open PR #140 edits. 18 new tests; with the source change reverted 10 fail
and 8 controls pass. The suite went from 1729 to 1747 tests on Node 25.5 and
Node 20.9. PR #291.

## 2026-12-23 — `calculate` refuses a leading-zero number and a non-finite result (#292)

The example app's `calculate` tool evaluated its expression with
`new Function`, whose body is sloppy-mode JavaScript. There `010` is a legacy
octal literal and `08` is decimal, so `010 + 1` and `08 + 1` were both 9.
`1/0` and `0/0` are Infinity and NaN, which JSON writes as `null`, so the
caller and the model both received `value: null` with no error. A number
written with a leading zero is now refused with the tool's existing error
shape rather than read as decimal: it has two defensible readings, and an
error that names the problem lets the model resend the number. The refusal is
a check on the text plus `"use strict"` in the evaluated body; a brute-force
comparison over 1,111,110 short strings found nothing strict mode refuses
that the text check accepts. A result that is not a finite number is an
error as well, and that check also covers a regular-expression literal, which
fits inside the allowed characters and used to come back as `{}`. Of 80
expressions run before and after, 24 changed, all still at HTTP 200 with the
same object in the response and in the tool result sent to the model. Left
as they were and listed in the PR: integers above the safe-integer limit
lose precision, `**` is accepted, and `1)//2` evaluates to 1 because the
comment swallows the closing parenthesis. 62 new example-app tests; with the
route restored from main 28 of the 68 tests in the two touched files fail
and 40 pass (6 older tests and 34 controls). The `"use strict"` line has no
test of its own. The example-app suite went from 108 tests in 11 files to
170 in 12; the root suite is 1778 on Node 25.5 and Node 20.9. PR #294.

## 2026-12-23 — An environment-variable reference is not a credential (#293)

The leak scanner's name rules read the 24 or more characters after a
credential name as a value, and the value class holds `.` and `_`. So
`apiKey: process.env.ANTHROPIC_API_KEY`, the constructor line of the
JavaScript SDK's README, was a 29-character credential. A response quoting
it was refused after the live call, and a response is not something the test
wrote, so there was nothing to rename. The fix adds one negative lookahead to
the shared `CREDENTIAL_VALUE`: a value is exempt only when the whole run of
value characters is `process.env.NAME` or `import.meta.env.NAME`, alone or
joined to further references by `||` or `??`. The class is not narrowed. A
value that starts with or contains a reference is still refused, and so is a
long reference followed by a hard-coded fallback literal. Spellings that a
bracket, quote or `$` cuts short (`process.env["NAME"]`, `os.environ[...]`,
`os.getenv(...)`, `Deno.env.get(...)`, `ENV[...]`, `${NAME}`, `$NAME`) never
matched and got no exemption. All four name rules are built from the one
constant, and the recorder and the committed-cassette rescan both call the
same function, so they agree; the rule count is still 10. On a 51-row shape
table over six surfaces, all 156 secret and identifier-path cells that main
refuses are still refused, and the 96 reference cells now record. 232 new
tests; with the source reverted 78 fail and 154 controls pass. Dropping `.`
from the value class instead fails 114 of the new tests and none of the 1778
existing ones, which means nothing pinned that character before. The suite
went from 1778 to 2010 tests on Node 25.5 and Node 20.9. PR #295.

## 2026-12-25 — An environment reference is exempt only when it is the whole value (#296)

The fix for #293 exempted `apiKey: process.env.NAME` from the name rules
by listing what must not follow the reference: another value character, or
a `||` / `??` and a literal of 24 or more characters. Anything it did not
list was exempt. So a response holding a hard-coded key behind
`process.env.NAME?.trim() || "<key>"`, `NAME! ||`, `NAME as string ||`, a
middle operand, `+`, a ternary or a comment between the operator and the
literal was written to the cassette, where the commit before that fix had
refused it because of the long reference. The lookahead is now a positive
statement. A value is exempt only when it is a reference, then any number
of `||` / `??` fallbacks that are each another reference or a quoted
literal of at most 23 characters, then optionally `!`, a `?.method()` call
with no arguments and `as Type`, and then the end of the value: the end of
the text, a newline, one of `,` `;` `)` `}` `]`, a closing quote or
backtick, or a `//` comment. A block comment before the end is skipped. A
newline is not an end when the next line starts with `||` or `??`.
Anything else reads as it did before #293, which means a long reference
followed by prose on the same line is refused again. The table of 67 rows
is kept in `test/support/env-reference-rows.ts` with the verdict of the
parent commit and of the #293 fix written beside each expected verdict;
30 rows are the regression, 29 are rows where the reference is the whole
value and still record, 7 were refused throughout and 1 is a control. All
rows read the same on the six surfaces on all three trees. With the source
reverted 33 of the 72 new tests fail and 39 controls pass. Still recorded,
as on main: a reference, a `//` comment and a fallback key on the next
line, and a reference with `+ "<key>"` on the next line. The suite went
from 2010 to 2082 tests on Node 25.5 and Node 20.9. PR #298.

## 2026-12-25 — The .NET and Swift environment accessors are a reference too (#297)

A response quoting `apiKey: Environment.GetEnvironmentVariable("NAME")` or
`let apiKey = ProcessInfo.processInfo.environment["NAME"]` was refused by
the leak scan after the live call. The variable name was never the
problem: the accessor's own name is 34 or 35 value characters, which is a
credential by the name rules. Both are now spellings of a reference in the
rule #296 wrote, read to the closing `)` or `]` with one double-quoted
identifier inside, so everything that rule says about what may follow a
reference applies to them unchanged. The call or subscript as the whole
value records; with `?? "<key>"` or anything else after it, it is refused.
A second argument, an unquoted, single-quoted or empty argument, and
`System.` in front are not the accessor and stay refused, as do
`Bun.env.NAME` and `globalThis.process.env.NAME`. The 66 rows of the #296
table that hold a long reference are read again with each accessor in
place of `process.env.NAME`, and each must have the verdict that table
gives it; 33 more rows cover the issue and the shapes around the accessor.
All 165 rows were measured on main first: 163 refused, 2 controls
recorded. The comment on the rule used to list spellings in a sentence
that nothing checked, which is how these two were missed. It is now a
list of 18 lines marked reference, unmatched or refused, and a test
compares it with the `SPELLINGS` table in both directions and runs each
line's verdict; removing a line from either side turns it red. The
architecture document describes the two accessors in words because its
symbol check reads a backticked name as a declaration in `src/`. With the
source reverted 72 of the 187 new tests fail and 115 controls pass. The
suite went from 2082 to 2269 tests on Node 25.5 and Node 20.9. PR #300.
