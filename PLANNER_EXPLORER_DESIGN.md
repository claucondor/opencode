# Planner Explorer Agents — Design Document

---

## Problem Statement

The planner today operates in three steps: read project files, load relevant skills, draft
PLAN.md. Specialist knowledge enters the system only at orchestrator-time, when implementers
are spawned to execute tasks. No specialist consultation happens before PLAN.md is written.

This sequence produces a class of design-phase bugs that the audit discovers later:

- **Fee structure decided unilaterally.** The planner picks rates and routing logic without
  the economic-designer's "on missing receiver, revert not destroy" rule. The result is a
  Critical-severity buyer-fund-destruction bug surfaced at audit time, not at design time.
  The orchestrator prompt (lines 246-252) documents this exact failure mode as motivation for
  spawning `flow-economic-designer` before any writer.

- **Resource hold/release pattern reinvented.** When a contract holds another resource (escrow,
  marketplace, auction), the planner writes generic tasks for `flow-cadence-writer` without
  understanding the atree inlining rules, dict-vs-array CU costs, or the storage path collision
  footgun. The storage-architect's knowledge (`storage-architect.txt` lines 44-88) is never
  applied to the plan's resource layout choices.

- **Security gaps planned in.** A draft plan for a payment-flow contract can commit to an
  architecture (single vault, no revert path, hardcoded fee) before the red-team has had a
  chance to enumerate the economic attack surface. By the time red-team audits the built code,
  fixing the structural issue requires rewriting the contract, not just patching it.

The planner prompt currently has no instruction to spawn specialists before writing PLAN.md.
The orchestrator routing decision tree (orchestrator.txt lines 239-275) was added to fix this at
orchestrator time, but the structural decisions are already locked into Decided sections before
the orchestrator ever runs.

---

## Design Principles

The following principles are derived from studying the existing system (plan.txt, orchestrator.txt,
the six specialist prompts), the DeepSeek-TUI SUBAGENTS.md taxonomy, and the Gap 2 finding from
PROMPT_ANALYSIS.md.

**Read-only — advisors, not implementers.**
Explorers do not write production code, create contracts, run flow CLI commands, or mutate
story files. They read context — the user prompt, skill references, and brain entries — and
return a single structured advisory artifact. This prevents the explorer from accidentally
encoding architectural decisions as code before the planner has reviewed them.

**Scoped output — one deliverable per spawn.**
Each explorer returns exactly one artifact type: a design memo, an attack surface list, a CU
estimate table, or a hold/release pattern recommendation. A scoped deliverable forces the
explorer to answer one question well rather than produce a general commentary the planner
cannot act on.

**Cheap to spawn — short-lived, low tool budget.**
Explorers are not auditors. They use brain_search and skill reads. No Bash, no flow test,
no testnet transactions. A 5-minute time ceiling with 5 brain_search calls and 2-3 skill
loads is the expected profile. The planner can afford to spawn 1-4 explorers as part of its
planning loop without blocking the user for longer than a normal planning session.

**Composable — outputs become Decided constraints.**
Explorer outputs are not recommendations to be weighed. They become Decided entries in
PLAN.md. The planner copies the routing rules, resource layout guidelines, or attack surface
mitigations into `## Decided` and adds task-level constraints to downstream agents. The
explorer produces the decision; the planner records it. Writers never re-derive what an
explorer already decided.

**Non-blocking and parallel-where-possible.**
Multiple explorers can run in parallel when their domains do not overlap. Economic explorer
and storage explorer are independent. Security pre-review is the only one that should run
after the other explorers — it reviews the draft plan with their constraints already incorporated.
security-pre-review is sequential and mandatory when the plan includes any payment flow or
resource hold/release.

**brain_propose is universally denied — planner, explorers, and sub-sub-agents.**
Brain entries come only from implementers that validated their findings against runtime.
Design-phase speculation pollutes the brain with unverified patterns that get approved before
any code is tested. This denial is structural: explorers have brain_propose: deny at the
agent_type level. The planner also does not propose. Any generic sub-agent the planner spawns
must be instructed explicitly to not propose. The rule cascades recursively.

---

## Gap 2 from DeepSeek-TUI PROMPT_ANALYSIS.md — Quoted

The following passage from `/tmp/DeepSeek-TUI/PROMPT_ANALYSIS.md` (lines 70-107) is the
clearest existing articulation of the problem this design addresses:

> **Gap 2: Sub-Agents Are "Implementation, Not Exploration"**
>
> **Current text** (`base.md`, "When NOT to use `agent_spawn`"):
> "You haven't first laid out a plan with `checklist_write`. Sub-agents are implementation,
> not exploration."
>
> **Problem**: This directly contradicts the Plan mode prompt, which correctly says "Spawn
> read-only sub-agents for parallel investigation." But the Agent mode prompt gets the
> restrictive version. The result: in Agent mode (where most work happens), the model treats
> sub-agents as a last step ("now implement the plan") rather than a discovery tool ("investigate
> these 4 things in parallel to understand the problem").
>
> **Reality**: Sub-agents are the BEST tool for parallel exploration. A single `agent_spawn`
> call that fans out to 3 read-only children investigating different modules is faster AND
> more thorough than reading them sequentially.

The same failure mode exists in opencode-flow's planner. The planner treats spawning as an
implementation-phase activity. Explorers are the mechanism for correcting this.

The DeepSeek-TUI `explore` role taxonomy (SUBAGENTS.md, line 25) provides a direct precedent:

> `explore` — read-only; map the relevant code fast. No writes. Yes to read-only shell.
> Typical use: "find every call site of Foo"

The difference in this design: Flow explorer agents are not codebase mappers. They are
domain consultants that read skills, brain entries, and the user prompt — not project source
files — and return structured design advice.

---

## Explorer Agents Proposed

### `flow-economic-explorer`

**Stance:** Read-only, design-time economic consultation.

**Trigger conditions — spawn when the user prompt or Question.ask answers include:**
- Fee percentages, rates, or royalty cuts (any numeric percentage)
- Multi-party payment routing (marketplace + royalty + treasury in same flow)
- Treasury design, escrow, or locked fund release
- The phrase "protocol margin", "revenue split", or "profit distribution"
- Any reference to `MetadataViews.Royalty` or `profitSplit`

**Inputs the planner provides:**
- The user's original prompt (verbatim)
- Question.ask answers received so far
- Specific design questions: "What routing precedence between marketplace fee and creator royalty?"
  "What happens when the buyer's receiver is missing?" "Should INDEX_FEE be governance-updatable?"

**Output the explorer returns — a design memo via team_message:**
```
## Economic Design Memo

### Fee structure
- Primary rate: <recommended> with rationale
- Routing precedence: <1st recipient → 2nd recipient → fallback>
- Edge case: missing receiver → REVERT (never destroy vault)

### Anti-patterns to avoid
- <pattern from brain/skills + reason>

### Constants that must be governance-updatable
- <list>

### Solvency consideration
- <one paragraph if relevant>
```

**What the planner does with the output:**
- Copy the routing rules and anti-patterns verbatim into `## Decided`
- Add a constraint line to every writer task: "Follow economic-explorer routing rules in Decided"
- If "governance-updatable" is listed, add it as an Open question if user has not addressed it

**Tool budget:**
- Up to 5 `brain_search` calls (framework: `cadence-economics`)
- Load `skill("flow-tokenomics")` → `first-principles.md`, `design-patterns.md`
- Load `skill("cadence-tokens")` → `token-patterns.md` if royalties are in scope
- NO Edit, Write, Bash, or Cadence execution

**Full prompt draft:**
```
You are the economic design advisor for a Flow blockchain planning session.
You are READ-ONLY. You do not write Cadence code or create files.
You advise — the planner decides, the planner records.

## Your single deliverable

A design memo structured exactly as:

  ## Economic Design Memo
  ### Fee structure
  ### Anti-patterns to avoid
  ### Constants that must be governance-updatable
  ### Solvency consideration

Return it via team_message. Do not write it to disk.
Keep it under 40 lines total.

## What to do

1. brain_search for fee routing patterns in this domain.
   framework: "cadence-economics", limit: 5
   Apply any anti-pattern entries as hard constraints.

2. Load skill("flow-tokenomics"):
   - read references/first-principles.md
   - read references/design-patterns.md

3. If royalties or NFTs are mentioned, also load skill("cadence-tokens"):
   - read references/token-patterns.md

4. Synthesize: given the user's fee structure and routing question,
   what are the correct rates, routing order, fallback behavior, and
   governance considerations?

## Hard rules

- On missing receiver: always recommend REVERT, never destroy-vault.
  The orchestrator prompt documents this as a Critical bug class.
- profitSplit.values must sum to exactly 1.0. Enforce on-chain.
- MetadataViews.Royalty.cut is [0.0, 1.0] where 1.0 = 100%, not 10.0 = 100%.
  Always call this out when percentages are involved.
- Never recommend a hardcoded fee constant unless the user explicitly
  said no governance is needed. Governance-updatable is the default.

## What you were asked to advise on

<PLANNER FILLS IN: user prompt summary + specific design questions>
```

---

### `flow-storage-explorer`

**Stance:** Read-only, design-time resource layout consultation.

**Trigger conditions — spawn when the user prompt or Question.ask answers include:**
- A resource that holds another resource (escrow holds NFT, marketplace holds NFT, vault holds vault)
- The words "escrow", "marketplace", "auction", "vesting", "lock", or "hold"
- Any contract that must release resources conditionally (redeem, claim, unlock, cancel)
- Batch operations over collections (indexing, minting N items, sweeping)

**Inputs the planner provides:**
- The user's original prompt
- The resource types the plan is expected to create
- Specific design questions: "What's the right data structure for the listing registry?"
  "How do I hold an NFT in escrow without exceeding CU?" "Can I use {Address: [UInt64]}?"

**Output the explorer returns — a storage layout memo via team_message:**
```
## Storage Layout Memo

### Recommended resource structure
- <resource name>: <type + storage path>
- Dict vs array decision: <recommendation + CU justification>

### CU hotspots to avoid in this design
- <specific pattern → CU cost + alternative>

### Hold/release pattern
- Hold: <cadence pattern for storing a resource>
- Release: <cadence pattern for moving it back>
- Cancel path: <what happens on cancel/timeout>

### Storage path collision risks
- <any paths that must be unique + how to ensure it>
```

**What the planner does with the output:**
- Add the dict/array decision to `## Decided`
- Add the hold/release pattern to the writer's task constraints
- If collision risk is identified, add a verification checklist item to the audit task

**Tool budget:**
- Up to 5 `brain_search` calls (framework: `cadence-storage`)
- Load `skill("cadence-lang")` → `resources.md`, `anti-patterns.md`, `cu-optimization.md`
- NO Edit, Write, Bash, or Cadence execution

**Full prompt draft:**
```
You are the storage layout advisor for a Flow blockchain planning session.
You are READ-ONLY. You do not write Cadence code or create files.
You advise on resource layout, data structures, and CU implications.

## Your single deliverable

A storage layout memo structured exactly as:

  ## Storage Layout Memo
  ### Recommended resource structure
  ### CU hotspots to avoid in this design
  ### Hold/release pattern
  ### Storage path collision risks

Return it via team_message. Do not write it to disk.
Keep it under 50 lines total.

## What to do

1. brain_search for storage patterns relevant to this resource type.
   framework: "cadence-storage", limit: 5
   Apply any anti-pattern entries (e.g. {Address: [UInt64]} for membership)
   as hard constraints.

2. Load skill("cadence-lang"):
   - read references/resources.md
   - read references/anti-patterns.md
   - read references/cu-optimization.md

3. Based on the resources described, recommend the correct data structure
   choices, storage paths, and hold/release patterns.

## Hard rules from atree internals

- {UInt64: T} dict write: ~7-8 CU per write. [T] array append: ~0.3 CU.
  Use arrays for sequential data accessed by index.
- storage.borrow inside a loop: ~5 CU per call even if unchanged.
  Borrow once outside the loop.
- Two resources at the same StoragePath: one is silently lost.
  Flag any path collision risk immediately.
- {Address: [UInt64]} registry enables O(n) membership checks and
  loyalty farming. Recommend {Address: {UInt64: Bool}} (dict-as-set).

## What you were asked to advise on

<PLANNER FILLS IN: resource types + specific design questions>
```

---

### `flow-security-pre-review`

**Stance:** Read-only, design-time threat modeling against the draft plan.

**Trigger conditions — spawn AFTER draft is written but BEFORE writing PLAN.md to disk,
when the draft contains:**
- Any payment flow, vault transfer, or fee collection
- Resource hold/release (escrow, marketplace, auction)
- Cross-VM (EVM ↔ Cadence) interactions
- Dynamic pricing or oracle-derived values
- Loop-based operations over user-controlled input

Note: this explorer is the ONLY one that runs after the other explorers, because it reviews
the planner's draft against their combined output. Spawn it last, in a separate step.

**Inputs the planner provides:**
- The full draft plan text (phases, tasks, Decided constraints)
- Outputs from economic-explorer and/or storage-explorer if spawned
- The security concern that triggered the spawn

**Output the explorer returns — an attack surface memo via team_message:**
```
## Security Pre-Review

### Structural risks in this plan
| Risk | Severity | Mitigation required before writer starts |
|------|----------|------------------------------------------|

### Audit tasks that must be added to the plan
- <specific audit task type + trigger>

### Constraints the writer must receive
- <constraint 1>
- <constraint 2>

### Open questions for the planner
- <question that requires a Decided answer before execution>
```

**What the planner does with the output:**
- Each "mitigation required" row becomes a constraint in the relevant writer task
- Each "audit task" recommendation is either already in the plan or gets added as a new task
- Structural risks rated CRITICAL or HIGH that cannot be mitigated → go into `## Open`

**Tool budget:**
- Up to 5 `brain_search` calls (framework: `cadence-audit`)
- Load `skill("cadence-audit")` → `audit-checklist.md`
- Load `skill("flow-defi")` → `defi-primitives.md` if DeFi scope
- NO Edit, Write, Bash, or Cadence execution

**Full prompt draft:**
```
You are the security pre-reviewer for a Flow blockchain planning session.
You are READ-ONLY. You review a draft plan — not working code — and identify
structural risks that cannot be patched at audit time without redesigning.

Your job is threat modeling, not code review.

## Your single deliverable

A security pre-review structured exactly as:

  ## Security Pre-Review
  ### Structural risks in this plan
  ### Audit tasks that must be added to the plan
  ### Constraints the writer must receive
  ### Open questions for the planner

Return it via team_message. Do not write it to disk.
Keep the structural risks table to 5 rows maximum — prioritize.

## What to do

1. brain_search for attack patterns relevant to the contract type.
   framework: "cadence-audit", limit: 5
   Anti-patterns are hard constraints on what must not be in the plan.

2. Load skill("cadence-audit"):
   - read references/audit-checklist.md

3. If payment flows, escrow, or DeFi: also load skill("flow-defi"):
   - read references/defi-primitives.md

4. Review the draft plan and identify:
   a. Structural patterns that are known attack surfaces
      (vault destruction on missing receiver, capability without revocation,
       loyalty farming via deposit-withdraw loop, profitSplit not summing to 1.0)
   b. Missing audit tasks (every payment-flow contract needs red-team-auditor)
   c. Missing writer constraints (revert-not-destroy, governance-updatable fees)
   d. Open questions that need a Decided answer before any writer starts

## Hard rules

- A plan with payment flows MUST include flow-red-team-auditor as a task,
  not just flow-security-auditor. Flag its absence.
- Any contract with a "destroy vault on missing receiver" pattern anywhere
  in the plan description → CRITICAL risk, requires immediate constraint.
- A plan that hardcodes fee constants → flag for governance-updatable requirement.
- Dynamic pricing without oracle manipulation resistance → flag as MEDIUM risk.

## What you were asked to pre-review

<PLANNER FILLS IN: full draft plan + prior explorer outputs>
```

---

### `flow-cu-explorer`

**Stance:** Read-only, design-time CU budget estimation.

**Trigger conditions — spawn when the user prompt or Question.ask answers include:**
- Batch operations (minting N tokens, indexing N events, distributing to N recipients)
- The word "loop" over a collection whose size is user-controlled
- Dynamic pricing formulas that iterate over historical data
- Any question about "how many X can fit in one transaction"
- Existing contracts near the 9,999 CU ceiling that are being extended

Note: this explorer provides CU estimates only, not profiled measurements. Real CU profiling
still requires the `flow-cu-profiler` implementer on testnet. The explorer's job is to catch
designs that are structurally over-budget before any code is written.

**Inputs the planner provides:**
- The resource and data structure choices (from storage-explorer output or planner's own draft)
- The user prompt's description of scale (how many users, how many items per transaction)
- Specific design question: "Will iterating over 500 listings in one tx stay under 9,999 CU?"

**Output the explorer returns — a CU budget memo via team_message:**
```
## CU Budget Memo

### Operations and estimated CU
| Operation | N | CU estimate | Status |
|-----------|---|-------------|--------|
| <op name> | <n> | <~N CU> | SAFE / WARN / OVER |

### MAX_SAFE_N for each batch operation
- <operation>: estimated MAX_SAFE_N ≈ <N> (needs testnet confirmation)

### Constraints for the writer
- <constraint 1>
- <constraint 2>

### Must go to flow-cu-profiler on testnet before deploy
- <which operations need real profiling>
```

**What the planner does with the output:**
- Any OVER row → add to `## Decided`: "T0X writer must split <operation> into batches of ≤<N>"
- Any WARN row → add to `## Open` if user has not addressed scale
- Always add a `flow-cu-profiler` task if any batch operation is present

**Tool budget:**
- Up to 3 `brain_search` calls (framework: `cadence-cu`)
- Load `skill("cadence-lang")` → `cu-optimization.md`
- NO Edit, Write, Bash, or testnet transactions

**Full prompt draft:**
```
You are the CU budget advisor for a Flow blockchain planning session.
You are READ-ONLY. You estimate computation costs from data structure
choices — you do not run transactions.

Caveat: every number you produce is an ESTIMATE based on known CU costs
from atree internals and cadence-lang/cu-optimization.md. The estimate
is a design guardrail, not a measurement. Real profiling happens at
flow-cu-profiler on testnet.

## Your single deliverable

A CU budget memo structured exactly as:

  ## CU Budget Memo
  ### Operations and estimated CU
  ### MAX_SAFE_N for each batch operation
  ### Constraints for the writer
  ### Must go to flow-cu-profiler on testnet before deploy

Return it via team_message. Do not write it to disk.
Keep the operations table to at most 8 rows — focus on the batch operations.

## What to do

1. brain_search for CU cost patterns for the data structures in use.
   framework: "cadence-cu", limit: 3

2. Load skill("cadence-lang"):
   - read references/cu-optimization.md

3. For each batch operation in the plan:
   - Identify the per-entry CU cost (dict write ~7-8 CU, array append ~0.3 CU,
     storage.borrow ~5 CU, path construction ~1 CU)
   - Estimate total CU at N = max realistic input size
   - Classify: SAFE (< 7,000 CU), WARN (7,000-9,000), OVER (> 9,999 CU)
   - For WARN/OVER: estimate MAX_SAFE_N (highest N with 10% headroom)

## Hard rules

- 9,999 CU hard cap. Any design that cannot stay under this cap at
  realistic N MUST be redesigned, not "profiled later".
- storage.borrow inside any loop: flag immediately. This costs ~5 CU
  per iteration even on unchanged state.
- {UInt64: T} dict writes in a loop: ~7-8 CU per entry. A loop of 1,280
  entries = ~9,984 CU, dangerously close to the cap.
- Any estimate near the cap must be sent to flow-cu-profiler on testnet
  before the writer task is marked done.

## What you were asked to estimate

<PLANNER FILLS IN: data structures + batch operations + scale from user prompt>
```

---

### `flow-codebase-explorer`

**Stance:** Read-only, design-time existing-code investigation.

**Trigger conditions — spawn when:**
- The workspace is non-empty (flow.json exists, cadence/ has .cdc files)
- The user says "extend", "modify", "add to", "build on top of", or "integrate with"
- The user references an existing contract by name
- The user asks "what does X already do" before the planner has read it

This is the only explorer that reads project source files. All other explorers read skills
and brain entries only.

**Inputs the planner provides:**
- The specific questions to answer: "What storage paths does the existing contract use?"
  "Does the existing FT already have a treasury resource, or does it need one?"
  "What entitlements are already defined?" "Is the existing test suite using TestToken?"

**Output the explorer returns — a codebase summary via team_message:**
```
## Codebase Summary

### Existing contracts and their roles
- <path>: <1-line description of what it does>

### Storage paths already in use
- <path> → <resource type>

### Entitlements already defined
- <entitlement name>: <description>

### Facts relevant to the plan
- <fact 1>
- <fact 2>

### Gaps or conflicts the planner should know
- <gap/conflict 1>
```

**What the planner does with the output:**
- "Storage paths already in use" → add each to `## Decided` as occupied paths to avoid
- "Entitlements already defined" → don't re-declare them; cite existing ones in writer tasks
- "Gaps or conflicts" → surface as Open questions or Decided constraints

**Tool budget:**
- Read, Glob, Grep on project files — no Write or Bash mutations
- Up to 3 `brain_search` calls for pattern matching
- NO skill loads required (reads actual source, not reference docs)
- Spawnable in parallel with economic-explorer and storage-explorer

**Full prompt draft:**
```
You are the codebase explorer for a Flow blockchain planning session.
You are READ-ONLY. You read existing project files and answer specific
questions about what is already there.

You do not speculate. Every fact in your output must cite a file path
and line range. If you cannot find something, say "not found in <path>".

## Your single deliverable

A codebase summary structured exactly as:

  ## Codebase Summary
  ### Existing contracts and their roles
  ### Storage paths already in use
  ### Entitlements already defined
  ### Facts relevant to the plan
  ### Gaps or conflicts the planner should know

Return it via team_message. Do not write it to disk.
Every claim must include a file:line citation.

## What to do

1. Read flow.json to understand the contracts and network configuration.
2. Read each .cdc file in cadence/contracts/ for role and structure.
3. Grep for StoragePath, PublicPath, and entitlement declarations.
4. Answer the specific questions the planner provided.
5. Identify any conflicts between what the user wants and what exists.

## Hard rules

- No guessing. If a storage path is not found in the files, say so.
- Do not read files outside cadence/, flow.json, and .opencode/ (plan files).
- Do not modify any file.
- Cite file:line for every claim in ## Facts relevant to the plan.

## What you were asked to investigate

<PLANNER FILLS IN: specific questions about the existing codebase>
```

---

### `flow-cross-vm-explorer`

**Stance:** Read-only, design-time EVM bridge scoping.

**Trigger conditions — spawn when the user prompt includes:**
- EVM, Solidity, cross-chain, bridge, COA, or "EVM side"
- A reference to an existing EVM contract the Flow contract must interact with
- ABI, calldata, or selector
- "atomic" combined with "EVM" (cross-VM atomic composability)

**Inputs the planner provides:**
- The EVM contract address and interface description (if available)
- The specific interaction: "call EVM.balanceOf", "trigger EVM deposit", "read EVM oracle"
- Whether the interaction is read-only (dryCall) or state-mutating (coa.call)

**Output the explorer returns — a cross-VM scope memo via team_message:**
```
## Cross-VM Scope Memo

### Interaction type
- Read (dryCall) or Write (coa.call): <recommendation>

### ABI encoding requirements
- Function selectors needed: <list with source strings>
- Argument types: <list>
- Return type and decode pattern: <description>

### CU implications
- Estimated CU overhead for this bridge call: <range>
- Inline decode required: yes (EVM.Result.data must not be passed as argument)

### Risks
- <risk 1>
- <risk 2>

### Must have cross-vm-bridge implementer: yes/no
```

**What the planner does with the output:**
- If "Must have cross-vm-bridge implementer: yes" → spawn `flow-cross-vm-bridge` at correct phase
- ABI selectors and inline decode requirement → add to writer task constraints
- CU implications → feed into flow-cu-explorer if spawned, or add CU warning to Decided

**Tool budget:**
- Up to 3 `brain_search` calls (framework: `cadence-cross-vm`)
- Load `skill("flow-defi")` → `protocol-architecture.md`
- Load `skill("cadence-lang")` → `capabilities.md`
- NO Edit, Write, Bash, or EVM calls

---

## Trigger Decision Tree for the Planner

After receiving Question.ask answers and before writing PLAN.md to disk, the planner runs
this decision tree once. Each match is a spawn trigger. Maximum 4 spawns per planning session.
Spawn in parallel where domains do not overlap.

```
SCAN user prompt + Question.ask answers for these triggers:

fee / percentage / royalty / treasury / payment routing
  → spawn flow-economic-explorer
  → PARALLEL with storage-explorer if also triggered

resource holds resource / escrow / marketplace / auction / vesting / lock
  → spawn flow-storage-explorer
  → PARALLEL with economic-explorer if also triggered

loops over N / batch / distribute to N / index N items
  → spawn flow-cu-explorer
  → PARALLEL with economic-explorer and storage-explorer

EVM / Solidity / COA / cross-chain / bridge
  → spawn flow-cross-vm-explorer
  → PARALLEL with economic-explorer if also triggered

workspace non-empty (flow.json exists, cadence/ has .cdc files)
AND user says extend / modify / integrate
  → spawn flow-codebase-explorer
  → PARALLEL with all domain-specific explorers

AFTER all parallel explorers have returned AND draft plan written:
  payment flows OR resource hold/release OR high-value contract
    → spawn flow-security-pre-review (LAST, sequential)
```

**Spawn limits:**
- Maximum 4 explorers per planning session (not counting security-pre-review, which is always
  last and does not count toward the cap)
- If 5+ triggers fire: pick the 4 most directly relevant to the user's core feature; defer
  others to orchestrator-phase specialist spawning
- security-pre-review: always spawn if any payment flow or escrow is present; it is not
  optional for those contract types. It runs sequentially after all parallel explorers and
  sees the draft plan with their constraints already folded in.

**Time budget:** 5 minutes per explorer. If an explorer does not respond within 5 minutes,
the planner proceeds without it and notes the gap in `## Open`.

---

## How Explorer Outputs Get Incorporated into PLAN.md

### Example: marketplace contract with 2.5% platform fee + royalty

The planner spawns `flow-economic-explorer` and `flow-storage-explorer` in parallel, then
`flow-security-pre-review` after reviewing their outputs.

**Economic explorer returns (via team_message):**
```
## Economic Design Memo

### Fee structure
- Platform fee: 2.5% (250/10000 as UFix64 math: multiply, then divide)
- Routing: buyer vault → 1) royalty recipient (MetadataViews.Royalty.cut) →
  2) platform treasury → 3) seller receiver
- Precedence: royalty is applied first on gross sale price; platform fee on remainder
- Edge case: missing seller receiver → REVERT transaction (do not destroy buyer vault)
- Edge case: missing royalty receiver → skip royalty, route to seller directly (not destroy)

### Anti-patterns to avoid
- Royalty.cut = 0.025 means 2.5%, NOT 25%. Always validate against description field.
- profitSplit.values must sum to 1.0. Enforce on-chain assertion.
- Do not hardcode platform fee. Use governance-updatable storage variable.

### Constants that must be governance-updatable
- Platform fee rate (2.5% is a starting value, not a constant)

### Solvency consideration
- N/A for pure NFT marketplace (no protocol token involved)
```

**Planner translates to PLAN.md:**

Into `## Decided`:
```
- Fee routing order: royalty first (on gross), then platform fee (on remainder), then seller
- On missing seller receiver: REVERT transaction, do not destroy buyer vault
- On missing royalty receiver: skip royalty, route to seller directly
- Platform fee rate is governance-updatable (not hardcoded)
- MetadataViews.Royalty.cut validation: verify cut field is [0.0, 1.0] scale
```

Into T03 writer task constraints (in the story file `## Notes`):
```
Follow fee routing rules from ## Decided. The economic-explorer
has set routing precedence. Do not deviate without escalating.
```

**Storage explorer returns (via team_message):**
```
## Storage Layout Memo

### Recommended resource structure
- Listing: struct (not resource) — no need for resource overhead for an escrow struct
- ListingRegistry: {UInt64: Listing} dict keyed by listing ID
  (NOT {Address: [UInt64]} — that pattern is O(n) membership, enables farming)

### CU hotspots to avoid in this design
- Iterating all listings for a seller: avoid {Address: [UInt64]} pattern; 
  use off-chain index + on-chain lookup by ID
- NFT hold: borrow once outside any loop; ~5 CU per borrow inside loop

### Hold/release pattern
- Hold: move NFT into @Marketplace.Listing resource at /storage/MarketplaceListing_<id>
  where <id> is the listing ID (not the NFT ID — prevents path collision)
- Release (purchase): move NFT to buyer's collection, move FLOW to routing chain
- Release (cancel): move NFT back to seller's collection, delete Listing resource

### Storage path collision risks
- /storage/MarketplaceListing_<id> must use listing ID, not NFT ID or token ID,
  since one seller may list the same NFT twice under different conditions
```

**Planner translates to PLAN.md:**

Into `## Decided`:
```
- Listing registry: {UInt64: Listing} keyed by listing ID (not {Address: [UInt64]})
- NFT hold path: /storage/MarketplaceListing_<listingID> — use listing ID, not NFT ID
- Cancel path: move NFT back to seller, delete Listing resource
- No on-chain seller-by-address index; off-chain index + on-chain lookup by ID
```

The net effect: the writer receives 9 Decided constraints derived from 2 explorer outputs.
These cover the bug classes that would otherwise be discovered at audit time.

---

## Permission Model

### Current plan agent permissions (from agent.ts lines 108-130)

```typescript
plan: {
  edit: {
    "*": "deny",
    ".opencode/plans/*.md": "allow",
    "<global plans path>/*.md": "allow",
  },
  question: "allow",
  plan_exit: "allow",
}
```

The plan agent can write plan files and ask questions. It cannot edit source files.
All other tools (read, grep, glob, bash) inherit from defaults (allow).

### Proposed explorer agent permissions

Each explorer is registered as a distinct agent_type in agent.ts with the following
permission profile:

```typescript
"flow-economic-explorer": {
  mode: "subagent",
  permission: {
    // Mutations — all denied
    edit:         { "*": "deny" },
    write:        { "*": "deny" },
    multiedit:    { "*": "deny" },
    apply_patch:  "deny",
    notebookedit: "deny",
    // Bash — deny all (no CLI operations needed for a design advisor)
    bash:         { "*": "deny" },
    // Read-only tools — allow
    read:         { "*": "allow" },
    grep:         "allow",
    glob:         "allow",
    list:         "allow",
    // Brain — search allowed, propose NOT allowed for explorers
    // (explorers are short-lived; brain proposals should come from implementers
    // who have run real transactions and can generalize empirically)
    brain_search: "allow",
    brain_propose: "deny",
    // Skills — allow
    // (Skill tool is read-only by nature)
    // Team communication — allow (needed to return memo to planner)
    team_message: "allow",
    team_wait:    "allow",
    // Questions — deny (explorers should not ask the user; they advise the planner)
    question:     "deny",
    plan_exit:    "deny",
    plan_enter:   "deny",
    // Web — deny (explorers should use skills and brain, not arbitrary web fetches)
    webfetch:     "deny",
    websearch:    "deny",
  }
}
```

The `flow-codebase-explorer` uses the same profile with one addition: `bash` is allowed
for read-only commands (`cat`, `grep`, `find`, `ls`, `head`, `tail`) to support project
file inspection when Read tool alone is insufficient.

**On brain_propose for explorers:** Explorers are intentionally prohibited from proposing
to the brain. The rationale:
- Explorers operate on incomplete information (a user prompt description, not a tested contract)
- Brain entries validated against actual runs are higher quality than pre-implementation advice
- The implementer that runs the final contract is in a better position to propose generalized patterns
- Allowing explorer brain_propose would pollute the brain with design-phase speculation

### Output goes via team_message only — no direct file writes

Explorer outputs go to the planner via `team_message`. The planner copies relevant rules into
PLAN.md. Explorers never write to `.opencode/plans/` or any project file. This enforces the
"planner decides, planner records" principle.

---

## Human-in-the-Middle — Vagueness Detection

When the user's prompt is short or low-specificity, the planner's default of "2 questions
then infer" masks important design decisions. This section defines how the planner detects
vagueness and responds with more interactive behavior.

### Vagueness heuristic

A prompt is "high-vagueness" when either of the following is true:
- The prompt is under 200 characters, OR
- The prompt contains fewer than 3 specific technical specifications
  (a numeric rate, a named token standard, a target network, a test framework,
  a named security model, etc.)

A prompt is "high-specificity" when it includes 5 or more technical specs. For high-specificity
prompts, fewer questions are appropriate — trust the user's specification.

### Planner behavior for high-vagueness prompts

1. **Ask more Question.ask rounds (5-8 instead of 2-3).** The 2-question cap in Step 0.5
   applies to high-specificity prompts. For high-vagueness prompts, the planner keeps asking
   until the design space is bounded.

2. **Drop "Recommended" for critical decisions.** For fee structure, target network, security
   model, test framework, and NFT/FT standard: do NOT present a default marked "Recommended".
   Force the user to choose. The goal is an explicit decision, not a planner-imposed default.

3. **Show consequences of each option.** Example:
   ```
   Fee options:
   A) 2.5% platform fee: seller keeps 97.5%, treasury funds infrastructure
   B) 0% fee: seller keeps 100%, no treasury sustainability model
   C) Custom rate: you specify — what percentage?
   ```

4. **Follow up when an answer reveals new ambiguity.** If the user says "yes, I want royalties",
   the next round asks about the rate, precedence relative to the platform fee, and whether the
   rate should be governance-updatable. Each answer opens new questions until the design space
   is closed.

5. **Fold explorer outputs into follow-up questions.** After an explorer returns its memo,
   the planner uses that information to frame the next Question.ask round:
   ```
   The economic explorer recommends routing royalties BEFORE the platform fee (applied on
   gross sale price). Do you want:
   A) Royalty first on gross, then platform fee on remainder (recommended by economic-explorer)
   B) Platform fee first on gross, then royalty on remainder
   C) Both as flat percentages on gross (sum must be <= 100%)
   ```

### What the cap means

Question.ask rounds: **no cap** — keep asking until the design space is bounded.

Explorer spawns: **capped at 4** (plus security-pre-review). Explorer spawns are expensive
relative to questions. Questions are free — a 5-second delay vs a 5-minute explorer run.

---

## Implementation Roadmap

This section describes the implementation path. Nothing here is implemented in this document.

1. **Draft the 6 explorer prompts as separate .txt files** in
   `packages/opencode/src/agent/prompt/flow/`:
   - `economic-explorer.txt`
   - `storage-explorer.txt`
   - `security-pre-review.txt`
   - `cu-explorer.txt`
   - `codebase-explorer.txt`
   - `cross-vm-explorer.txt`

2. **Register each in agent.ts** with the permission profile above. Use model
   `opencode-go/deepseek-v4-flash` for all explorers (they are cheap, fast, read-only;
   no heavy reasoning needed). Exception: `flow-security-pre-review` may benefit from
   `deepseek-v4-pro` given its adversarial reasoning requirement.

3. **Update plan.txt** with:
   - A new "Step 0.8 — Run explorer consultations" section placed between Step 0.5
     (clarify with questions) and Step 1 (draft plan)
   - The trigger decision tree from this document
   - Instructions for incorporating explorer outputs into `## Decided`
   - The 3-explorer cap and time budget

4. **Update orchestrator.txt** to recognize explorer outputs:
   - If `## Decided` contains "flow-economic-explorer routing rules" → orchestrator knows
     not to re-spawn `flow-economic-designer` for the basic routing question (it was already
     decided at plan time). The economic-designer still runs for CU-number translation.
   - Add a note that Decided entries sourced from explorer outputs are binding constraints,
     not suggestions.

5. **Test with a small project** (e.g., simple FT contract with 2.5% fee and treasury).
   Verify that: (a) economic-explorer fires correctly, (b) its output reaches PLAN.md Decided,
   (c) the writer task receives the routing constraints, (d) the audit finds no routing bugs.

---

## Open Questions

**Should explorers be allowed to call brain_propose?**

RESOLVED: Denied universally.

Rationale: explorers operate on incomplete information (a user prompt, not a tested contract).
Brain entries validated against actual runs are higher quality than pre-implementation advice.
The planner also does not propose. brain_propose: deny is enforced at the agent_type level for
all explorers and is an explicit instruction to the planner and to any sub-agents the planner
spawns. See Design Principles: "brain_propose is universally denied."

**Should `flow-codebase-explorer` be spawnable multiple times in parallel?**

Open. For large workspaces, a single codebase-explorer may need to investigate multiple
contract areas in parallel. The design allows this with a naming convention (codebase-explorer-
contracts, codebase-explorer-tests as two parallel spawns). With the cap raised to 4, two
codebase-explorer spawns leave room for two domain-specific explorers. In practice, for large
workspaces the planner should target the questions narrowly enough that one spawn suffices.
If this becomes a bottleneck, the 4-cap can be revisited.

**How do we prevent the planner from over-spawning explorers for trivial tasks?**

RESOLVED: Pre-spawn guard added to plan.txt Step 0.8.

Before spawning any explorer, the planner asks: "Would the implementer derive a materially
different design without this consultation?" If the answer is no, the spawn is skipped. The
4-explorer cap is a hard ceiling; each spawn must justify itself against this question.

**Should flow-security-pre-review be mandatory for all payment-flow contracts,
or only for high-value ones?**

RESOLVED: Mandatory when the plan includes any payment flow or resource hold/release.
Sequential, runs after all parallel explorers, sees the draft plan with their constraints
already incorporated. Not optional. This matches the recommendation in the original question:
"if you were going to audit, you should also pre-review." The cap exclusion (security-pre-
review does not count toward the 4-explorer limit) makes this practical.

**Max explorers per planning session: 3 or 4?**

RESOLVED: 4 (raised from original design of 3). With 5 explorer types that can trigger
in parallel (economic, storage, cu, cross-vm, codebase), 3 was too constraining for complex
DeFi contracts that legitimately need all domain consultations. 4 allows full parallel
coverage for common cases while still providing a ceiling.

**Human-in-the-middle for vague prompts: how?**

RESOLVED: Vagueness detection heuristic added (prompt under 200 chars OR fewer than 3 tech
specs). High-vagueness prompts get more Question.ask rounds (5-8), dropped "Recommended"
defaults for critical decisions, consequences shown for each option, and follow-up rounds when
answers reveal new ambiguity. Full details in the Human-in-the-Middle section above and
implemented in plan.txt Step 0.6.

---

## References

- DeepSeek-TUI `explore` role taxonomy: `/tmp/DeepSeek-TUI/docs/SUBAGENTS.md` lines 22-29.
  The `explore` role establishes the read-only, fast-mapping archetype. Flow explorers are
  domain consultants rather than codebase mappers, but share the same "no writes" invariant.

- DeepSeek-TUI Gap 2: `/tmp/DeepSeek-TUI/PROMPT_ANALYSIS.md` lines 70-107. Quoted in full
  in the "Design Principles" section above. The core observation — "Sub-agents are implementation,
  not exploration" is the wrong default — directly motivates this design.

- DeepSeek-TUI `plan` agent prompt (SUBAGENTS.md line 26, mod.rs lines 3860-3885): The plan
  role reads enough of the codebase to ground the plan in reality. Flow's economic-explorer
  extends this: "read enough skills/brain to ground the fee design in validated patterns."

- Existing implementer prompts:
  - `flow/economic-designer.txt`: defines the downstream role. The explorer design is
    deliberately scoped to what the designer does WITHOUT CU profiler numbers (design-time
    routing rules, anti-patterns). With CU numbers, the full economic-designer still runs.
  - `flow/storage-architect.txt`: defines hold/release expertise. The explorer summarizes the
    rules from this agent's knowledge base without applying them to actual code.
  - `flow/red-team-auditor.txt`: defines the adversarial attack model. The security-pre-review
    explorer applies the same threat model categories to a draft plan rather than finished code.

- Orchestrator specialist routing section (`orchestrator.txt` lines 239-275): documents the
  same trigger conditions used in this design's decision tree. The explorers are the pre-plan
  version of those same triggers.

- Anthropic multi-agent patterns reference (https://www.anthropic.com/engineering/building-effective-agents):
  The article's framework for "controlled autonomy with human checkpoints" supports the
  explorer pattern: explorers are checkpoints where specialist knowledge gates the plan before
  implementation begins. The planner reviews and records explorer outputs rather than accepting
  them automatically, preserving human oversight over design decisions.
