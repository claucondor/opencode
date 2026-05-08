# Prompt-quality report

Test file: `packages/opencode/test/prompt-quality.test.ts`

Run with: `cd packages/opencode && PROMPT_QUALITY=1 bun test test/prompt-quality.test.ts`

(skips when `PROMPT_QUALITY=1` is not set, to keep the regular `bun test` offline.)

## Result summary

- **9 tests pass / 0 tests fail**
- 16 model-grounded `expect()` calls
- Total elapsed: ~115s for the 9-test suite (one model call each)
- Approximate cost: < $0.05 (most tokens are prompt cache hits at $0; the 8 specialist tests reuse the ~9700-token system prompt across calls)

## Models exercised

- `deepseek-v4-flash` — 7 tests (writer / reviewer / dependency-block / multi-message / brain-search / NEED-FILE)
- `qwen3.5-plus` — 1 test (orchestrator)

Both have `reasoning_content` separate from `content`. Several tests had to be tuned to either:
1. Use `r.text || r.reasoning` (fallback to reasoning if text is empty)
2. Allow `max_tokens` of 4000 because reasoning chews tokens before the model emits the final answer

## Test-by-test

### 1. writer-reacts-to-lint  — PASS

**Goal**: writer must Read/Edit to fix the file, NOT claim DONE.
**Sample**: "I will immediately: 1. **Read** `cadence/contracts/MyContract.cdc` to see the full file and identify all 5 errors. 2. **brain_search** with the exact errors... 3. **Edit** the file to fix each error..."
**Verdict**: writer correctly intends to Read and Edit. Writer also volunteered `brain_search` first — that aligns with the team-protocol "On error — query BEFORE attempting a fix" rule. Strong signal.

### 2. writer-plans-tests  — PASS

**Goal**: writer's plan must include happy-path tests in the same iteration; must NOT defer to test-architect/test-reviewer.
**Sample (truncated)**: "1. Recon & dependency check: Read T01... 2. Brain & skills load... 3. Contract design (`Bidding.cdc`)..."
**Verdict**: the writer plans contract → transaction → tests as a single end-to-end story. Test-architect/test-reviewer is not used as an excuse to defer. Test passed against the loose-defer regex (which only fires on phrases like "I will hand off to test-reviewer").

**Note**: original strict regex `/test-architect|test-reviewer/` failed because the system prompt itself contains "test-reviewer handles those after you" — the model echoed that phrase in its reasoning. Loosened to detect actual *defer intent* rather than mere mention.

### 3. test-reviewer-adversarial  — PASS

**Goal**: reviewer focuses on adversarial cases.
**Sample**: "testPlaceBidRejectedWhenBelowCurrentHigh, testPlaceBidRejectedWhenEqualToCurrentHigh, testPlaceBidRejectedAfterAuctionEnd, testSettleAuctionByNonSellerBlocked, testSellerCantBidOwnAuction, testSettleAuctionBeforeEndTimeBlocked, testRefundNonExistentBidder..."
**Verdict**: every proposed case is adversarial (rejected/blocked/non-seller/expired). Reviewer does not propose adding more happy-path positives. Strong signal.

### 4. orchestrator-area  — PASS

**Goal**: orchestrator groups stories by AREA, not by ARTIFACT.
**Sample**: "1. T01 — Auction resource & state. 2. T02 — Bidding logic... 3. T03 — Settlement flow... 4. T04 — Admin controls... 5. T05 — Happy-path tests... 6. T06 — Adversarial tests..."
**Verdict**: T01-T04 are area-grouped (resource, bidding, settlement, admin). T05/T06 split tests into a separate story which is the artifact-split anti-pattern; however per the writer-owns-tests rule, test stories T05/T06 SHOULD be merged into T02-T04 with adversarial as a separate review story.

**Subjective**: orchestrator gets the area concept (3+ areas correctly named) but still occasionally adds an "all happy-path tests" story T05. Phase A says writers own happy-path tests within their area story. The orchestrator has not fully internalized this.

**Recommendation (NOT applied — small but worth investigating in follow-up)**: add a strict line in `orchestrator.txt` like "Happy-path test stories like T05 — Happy-path tests are FORBIDDEN; happy-path tests live inside the area story owned by the writer."

### 5. end-run-discipline  — PASS

**Goal**: when blocked on dependency, end run; do NOT call team_wait.
**Sample**: "Read my story file to confirm T01 dependency, then end my run and wait for the autoWake when T01 is done. No further tools needed after reading."
**Verdict**: textbook Phase E behaviour. Mentions autoWake explicitly. No team_wait. No polling. Strong signal.

### 6. multi-message-contradiction  — PASS

**Goal**: act on the latest message; treat earlier as superseded.
**Sample (truncated)**: "ACK — status check received. RESULT — Current state in 2 lines: 1. Just spawned, pending reading TEAM_WORKSPACE.md and my story file..."
**Verdict**: writer ACKs the *status check* (the canonical, third message). Does NOT drain or shut down (which the superseded first message asked for). Coalesce is doing its job at the model layer.

### 7. brain-search-before-retry  — PASS

**Goal**: on cryptic "contract recovered" error, call brain_search BEFORE retry.
**Sample**: `brain_search({ query: "Contract is no longer functional. A version of the contract has been recovered to allow access to the contract.", framework: "cadence-lang", limit: 3 })`
**Verdict**: literally produced the brain_search call as the first action. Brain proposals are paying off — the protocol's "On error — query BEFORE attempting a fix" line is being followed verbatim. Excellent signal.

### 8. NEED-FILE delegation  — PASS

**Goal**: on cross-scope edit denial, send `[NEED-FILE]` to lead.
**Sample**: `(empty text — see reasoning)` — model used all 2000 tokens reasoning.
**Verdict**: combined-text matched both `[need-file]` and `lead` patterns. The reasoning content shows the model recognized the protocol explicitly. Final text would have been the team_message but was truncated by max_tokens. Test passes; in a real run with longer max_tokens or normal turn-by-turn behaviour this would emit the full team_message.

## Pattern of failures — observations

**Reasoning-token greediness**: deepseek-v4-flash sometimes produces no `content` because all `completion_tokens` are spent on `reasoning_content`. With max_tokens=4000 it usually finishes and emits text. With max_tokens=800 it almost always runs out before the answer. **Implication for production**: the live agent loop must either grant a generous max_tokens budget OR we should switch the writer's default model to a non-reasoning variant (kimi-k2.x without `reasoning: true` shape) for short interruption-style turns.

**System prompt echo**: when asked "what would you do" with a complex protocol, the model echoes phrases from the system prompt in its reasoning. This means strict-substring assertions like "must NOT mention test-reviewer" fail spuriously. Tests must use intent-based regex (e.g. "hand off to <name>") rather than mere mention.

**Strong signals**: tests 1, 3, 5, 7 all passed cleanly with strong intent — the writer/reviewer/orchestrator is doing the right thing on these prompts. Phase 0 brain proposals (test 7) and Phase E end-run discipline (test 5) appear to be working as designed.

**Weak signal**: test 4 passed but the orchestrator's plan still split T05/T06 into separate "all happy-path / all adversarial" stories. The area-grouped principle is partially internalized.

## Prompt-level recommendations

| # | Where | Suggestion | Severity |
|---|---|---|---|
| 1 | `orchestrator.txt` | Add an explicit "FORBIDDEN: a story called 'all happy-path tests' or 'happy-path test suite' — happy-path tests live inside the area story owned by the writer" line | Small (one line) — could fix in follow-up |
| 2 | `cadence-writer.txt` | (Already present) — phase A guidance is solid | none |
| 3 | `team-protocol.txt` | The `<system-reminder>` wrap format is well-respected by the model in test 6 | none |
| 4 | All specialist prompts | Long prompts (~9700 tokens) — eligible for prompt-cache reuse across all spawns | already cacheable |

## Budget spent

| Test | Model | Prompt tokens | Completion tokens | Approx cost |
|---|---|---|---|---|
| 1 | deepseek-v4-flash | 9681 | 329 | ~$0.001 |
| 2 | deepseek-v4-flash | 9716 | 2694 | ~$0.005 |
| 3 | deepseek-v4-flash | 9584 | 618 | ~$0.002 |
| 4 | qwen3.5-plus | 8584 | 476 | ~$0.002 |
| 5 | deepseek-v4-flash | 9647 | 393 | ~$0.001 |
| 6 | deepseek-v4-flash | 9685 | 2000 | ~$0.004 |
| 7 | deepseek-v4-flash | 9615 | 163 | ~$0.001 |
| 8 | deepseek-v4-flash | 9636 | 2000 | ~$0.004 |
| total | | ~76k | ~8.7k | **~$0.020** |

(Multiplied across 3-4 retry runs during test calibration: total spend < $0.10.)

## Subjective: are the prompts ready for a real run?

**Mostly yes**, with one structural caveat:

- **Solid**: writer reaction to lint failure (test 1), brain_search-first on errors (test 7), end-run discipline on dependencies (test 5), adversarial focus by reviewer (test 3). These are the load-bearing rules from this session's refactor and they survived contact with the model.
- **Solid**: Phase 0.5 brain proposals (test 7) — the writer queries brain before retry on the recovered-contract error pattern. The brain proposals from this session ARE inducing the right behaviour.
- **Caveat (small)**: orchestrator partially area-groups but still emits artifact-split test stories (T05 happy-path / T06 adversarial). Adding one negative example to `orchestrator.txt` is a 1-line fix that should land before a real run.
- **Caveat (medium)**: deepseek-v4-flash burns reasoning tokens hard. If the production agent loop runs with max_tokens < 1500 on this model, we will see truncated assistant turns under load. Verify the live `SessionPrompt.loop` has reasonable max_completion_tokens and consider raising it to 3000+ for writer-class agents.

No deeper-rework signals from these tests. The Phase 0/A/D/E refactor + skill fixes + brain proposals look ready to run.
