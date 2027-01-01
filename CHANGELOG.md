# Changelog

## Unreleased

- Inline local schema references that can cause Muse to omit MCP tools such as issue lookups. Only the model-facing copy changes. Recursive edges are approximated; unsupported or oversized expansions keep the original schema. See [tool schema projection](docs/DETAILS.md#tool-schema-projection).

## 0.3.1

- Steering a Muse-backed turn right after a tool call no longer loses the next tool's result. Before, Muse could replace it with “Tool call continues in the background.” and Pi stopped the turn. Pi now sends the steer first and hands back tool results only once Muse has answered it. Pi still never accepts that placeholder as a tool result.
- If Muse refuses the steer, the tool results still go through. Pi shows a notice and sends the steer once as the next turn, with the same reasoning level and limits. If the turn ends first on an abort, an error or a refusal that stops it, Pi reports the steer as undelivered. If Pi can't tell whether Muse received a steer, it warns you and never resends it.
- If passing a Muse tool call to Pi or reading back a stored tool result fails, the turn now ends with a visible error instead of waiting forever.

## 0.3.0

- Discover Muse models from Pi’s picker or with `/muse-doctor refresh`. Pi remembers the last list without launching Muse at startup. Models missing from a refresh stay marked until you confirm their removal; unavailable models or reasoning levels are refused before sending.
- `/muse-login` publishes the new model list after sign-in. Unknown API prices remain unknown in the picker and in usage records.
- Run `/tether-usage pi-muse-tether` to see the last observed allowance, or add `refresh` to ask Muse for a fresh reading. A full meter warns instead of blocking; an actual refusal from Muse still stops the request.
- Pi’s context size follows the final model step, not the sum of all steps in a reply. The usage record still shows the reply’s estimated spend across observed steps. Uses `pi-tether-core` 0.1.7.
- No sign-in or settings changes are expected when upgrading. The old `~/.cache/pi-muse-tether/catalogue.json` is left untouched and unused.

## 0.2.13

- Keep turns running when Muse 1.5.x cuts a large tool result. Pi reports which tool was cut and how much Muse showed and omitted, and keeps the full result in the session journal.
- Make the installed-package smoke test work from a fresh npm cache.

## 0.2.12

- Keep the npm description, README tagline and release card in sync with how the connector handles Pi’s prompt, tools and history. Update the shared core dependency to 0.1.4.

## 0.2.11

- Journal normalized Muse usage and send the same record to flattrace-pi when loaded. Preserve missing counters as unknown on tool-enabled turns and flag unverified client versions.

## 0.2.10

- Prompt caching now works across follow-up requests in print mode.

## 0.2.9

- Sign in to Muse Code from Pi with `/muse-login`. Open the official Meta link, check the code, and approve in your browser. Press Escape to cancel. Pi shows the plan and available models when Muse reports them.
- Make the verification instructions and `/muse-doctor` messages clearer.
- When Muse reports that it shortened a reply, Pi tells you and continues. With `PI_MUSE_TETHER_STRICT=1`, Pi stops instead.

## 0.2.7

- Opt in to Muse's native web search with `PI_MUSE_TETHER_NATIVE_SEARCH=1`. Pi announces the opt-in once per session and shows the queries and sources Muse reports. Search is off by default and refused in strict mode.
- Keep normal starts and turns quiet. Client version and fallback details are available in the request ledger and `/muse-doctor`. Pi still shows refused turns, rate and quota limits, discovery failures that leave no live models, and history replay when it starts.
- Isolated tests now tolerate unrelated live requests being appended to the ledger while still catching test writes and changes to existing rows.

## 0.2.6 — 2026-11-25

- Restore live Muse models on a cold Pi start and show discovery failures in the model list command.

## 0.2.5 — 2026-11-25

- Reuse the Muse model list across Pi starts and refresh it when needed, rather than after every run.
- Choose the default reasoning effort from the selected model’s advertised options and restore parallel tool calls on Muse Code 1.4.25.
- Stream replies on turns without tools. Stage large conversation histories across background turns when they cannot fit in one request to the Muse client.
- Run with read-only Muse data directories and avoid reporting an interrupted request during normal shutdown.
- Show the estimated API cost for the selected model and reasoning effort, separately from subscription billing. Notify Pi response hooks when Muse refuses to accept a request.

## 0.2.4 — 2026-11-24

- Tool results containing images now work with Muse Code 1.4.25, which includes image dimensions in its placeholder text.

## 0.2.3 — 2026-11-23

- Tests now refuse to write to the real request ledger, even when a test path points to it indirectly.
- Temporary rate limits no longer stop the client from retrying. Quota errors show the reset time when available, and empty usage events are ignored.
- Oversized sets of allowed values in tool schemas are rejected before sending. A response that skips required structured output now reports the failure without discarding its text, and retry messages show the cause when available.

## 0.2.2 — 2026-11-20

- A turn whose frame is over the official Muse client's 10,485,760-byte inbound limit is refused before sending instead of ending the session: the error names the measured frame size, the limit and its source, and Pi's normal overflow recovery compacts the history and retries once. Long sessions with base64 images therefore continue rather than dying mid-work.
- A retry notification with an unknown or missing vendor `errorKind` is no longer fatal: the live turn continues and its status line shows the recorded cause, system and HTTP status instead of `undefined`. Observed real Wonder Full retries sent no kind and no status at all. A retry the vendor sends with no `errorKind` is honoured when this turn already saw a 5xx.
- Pi tools have a one-hour deadline in the private Muse host instead of hitting Muse's default five-minute tool deadline. A native timeout still settles only that call, not the whole turn. Muse consumes a timeout result and continues; Pi's late result stays journaled in Pi and is never replayed to Muse. The divergence is ledger-recorded with `exactModelConsumption:false`. Approval-hold behavior for native timeouts during held approvals is unchanged.
- A failed catalogue discovery no longer replaces the working catalogue with an empty one: the turn warns with the cause, the catalogue in use is kept so `/model` keeps working, and `/muse-doctor` reports the failure.
- Add `/muse-doctor ledger`: counts live rows only, splits them by event type and requested model, and reports every excluded row with its reason (test, proof, pre-0.2.1 rows without `origin`, unreadable lines).

## 0.2.1

- Follow the official auto-updating Muse client; unknown builds run sequential Pi tools instead of refusing all turns. Parallel tools use qualification records, negotiated rawLog and runtime schema checks.
- Add per-feature typed degradation/refusal, private-prompt append fallback and actionable catalogue-disabled diagnostics.
- Add `/muse-doctor qualify [build] [--live]`, isolated conformance/explicit live suites and hash-bound qualification records.
- Isolate Vitest, node:test and native proofs from production client/state/ledger; stamp ledger origin and package version; guard full test/proof runs with before/after hashes, including qualification records.
- Wait for session-MCP readiness in official echo conformance before asserting request configuration. Run both test phases even if one fails, retaining per-test output; version-only diagnostic probes use temporary HOME/XDG roots.
- Ledger origin/version stamps distinguish isolated tests from production observations; historical fixture counts are not evidence of production failures.

## 0.2.0

- Long or redacted tool results no longer kill the turn: complete `[REDACTED]` lines and Muse's 64 KiB view truncation (including one-line results) are reconciled against Pi's original result. Unsupported vendor transformations still stop safely.
- Support qualified Muse Code 1.4.15-R8339.1 alongside 1.4.14-R7309.1, including session MCP readiness and canonical private-workspace trust paths.
- Expose the full valid provider catalogue (Ember and Spark 1.2 appear); offer contributor picker routes only for verified model recipes (Spark 1.3/1.2, Wonder, Wonder Full), without guessing support for unknown models.
- Newer Muse Code clients warn instead of disappearing from `/model`; `PI_MUSE_TETHER_STRICT_VERSION=1` refuses them. Coding still requires a qualified client build.
- After switching an existing install to 1.4.15, run one Muse turn so the client rewrites its saved model list in the new format; until then the client serves only its built-in list.

## 0.1.1

- Pi's provider hooks now fire.
- Tool results with images no longer kill the turn, including JPEG and several images at once.
- `[REDACTED]` at the start or end of a line, or across a whole line, no longer kills the turn. Any other changed text still stops it.
- Invalid tool arguments now get Pi's normal validation error, so the model can fix the call instead of stopping at an opaque denial.
- A quota refusal no longer blocks the whole account for the session.
- One bad model entry no longer blocks the others, and `/muse-doctor` reports catalog failures.
- An empty `XDG_STATE_HOME` now falls back to the home state folder.
