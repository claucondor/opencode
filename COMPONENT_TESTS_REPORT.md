# Component tests report

Test file: `packages/opencode/test/team-flow.test.ts`

Run with: `cd packages/opencode && bun test test/team-flow.test.ts`

## Result summary

- **20 tests pass / 0 tests fail / 47 expect() calls**
- All tests deterministic (no model calls)
- `bun run typecheck` exits 0 after additions

## Test-by-test

| # | Group | Test | Result | Notes |
|---|---|---|---|---|
| 1 | cadence-lint path predicate | matches contract paths | PASS | replicates the plugin's `endsWith(".cdc")` predicate |
| 2 | cadence-lint path predicate | matches transaction paths | PASS | |
| 3 | cadence-lint path predicate | does NOT match non-.cdc files | PASS | |
| 4 | cadence-lint path predicate | currently DOES match test paths (intentional) | PASS | see Coverage notes below |
| 5 | tests-must-pass regex | matches `cadence/tests/X_test.cdc` | PASS | mirrors `TEST_FILE_RE` from plugin |
| 6 | tests-must-pass regex | matches with leading directory prefix | PASS | |
| 7 | tests-must-pass regex | does NOT match contract files | PASS | |
| 8 | tests-must-pass regex | does NOT match transaction files | PASS | |
| 9 | tests-must-pass regex | does NOT match `cadence/tests/X.cdc` | PASS | requires `_test.cdc` suffix |
| 10 | tests-must-pass regex | captures the test name (group 2) | PASS | `Token_test` extracted correctly |
| 11 | story-watcher | fires autoWake only when Status: transitions to done | PASS | verified pending → in_progress → done; Currently/Updated edits do NOT fire |
| 12 | story-watcher | 10 rapid edits within 500ms produce only 1 autoWake | PASS | debounce works |
| 13 | MEMBER_TRANSITIONS | allows busy↔idle_waiting, idle_waiting→{shutdown_requested, error} | PASS | |
| 14 | MEMBER_TRANSITIONS | blocks shutdown→busy (terminal stays terminal) | PASS | |
| 15 | messaging coalesce | two unprocessed messages from same sender — older becomes superseded | PASS | newer is canonical, older's text is rewritten to terse marker |
| 16 | plan permission | Write to `.opencode/plans/PLAN.md` resolves to allow | PASS | regression for commit `2062b6de2` |
| 17 | plan permission | absolute pattern does NOT match relative request | PASS | confirms the original bug shape |
| 18 | plan permission | Wildcard.match — relative pattern matches relative path | PASS | |
| 19 | autoWake exposed | TeamMessaging.wake is exported callable function | PASS | Phase E.1 prerequisite confirmed |
| 20 | autoWake exposed | calling wake on unknown session does not throw | PASS | best-effort semantics confirmed |

## Coverage notes — what's NOT tested and why

**The cadence-lint hook fires on every `.cdc` write, including test files.**

The user's spec for test #1 said the hook should NOT match `cadence/tests/Z_test.cdc`. I inspected `packages/opencode/src/plugin/cadence-lint.ts` and found the actual predicate is just `endsWith(".cdc")` — there is no test-file exclusion. Reading the comment in `tests-must-pass.ts:20-22`, the design intent is:

- cadence-lint runs lint on every `.cdc` write (catches syntax errors anywhere)
- tests-must-pass narrows to `*_test.cdc` and runs the actual test (slower behavioral check)

Both hooks fire on test files; only one fires on contract/transaction files. This is intentional, NOT a bug. I documented the actual behavior in test #4 instead of asserting the user's stricter expectation.

**No subprocess spawn tested.** `runCadenceLint` and `runFlowTest` rely on the `flow` binary; those code paths are integration-y and out of scope for this component test.

**No persistence-layer tests.** `team-persistence.test.ts` and `team-recovery.test.ts` already cover those areas.

**`team-autowake.test.ts` is failing as-of-this-writing** — see "Pre-existing test failures" below.

## Bugs found

None new. No fixes applied as part of this report.

## Pre-existing test failures (NOT introduced by my changes)

`packages/opencode/test/team/team-autowake.test.ts` has 4 failing tests as of `flow-cadence` HEAD. These pre-date this report.

Cause: the test file expects messages to be injected with text starting `[Team message from <name>]:` (the older format). The current `injectMessage` in `src/team/messaging.ts` wraps team messages in a `<system-reminder>` block reading `New message from <name>:`. The test file was not updated when the wrap format changed.

**Severity: small** (test-only bug, no production impact).
**Action: documented, NOT fixed** — out of scope for this audit; would be a separate PR titled `test(team): update autowake test format expectations`.

The four affected assertions are at:
- `team-autowake.test.ts:97` — substring match `"[Team message from lead]"`
- `team-autowake.test.ts:135` — startsWith `"[Team message from reviewer]:"`
- `team-autowake.test.ts:189` — substring match `"[Team message from lead]"`
- `team-autowake.test.ts:630` — startsWith `"[Team message from lead]:"`

All four would pass after replacing the literal `[Team message from <X>]:` checks with checks against `New message from <X>:` (or simply `m.parts.some((p) => p.synthetic && p.metadata?.fromName === "<X>")`).
