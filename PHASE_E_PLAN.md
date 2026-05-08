# Phase E — Event-Driven Idle (replace `team_wait` with autoWake)

> **Status (2026-05-08)**:
> - E.1 — ✅ DONE (idle_waiting status, wake_subscriptions, story-file watcher)
> - E.2 — ✅ DONE (prompts switched to end-run pattern; team_wait deprecated)
> - E.3 — ✅ DONE (team_wait tool removed, registry/permissions/prompts scrubbed)
> - E.4 — ⏳ deferred (scheduled wakes, condition wakes)

> **Vision**: an agent does its work, ends its prompt loop, sits idle at zero
> compute cost, and is woken by external events (inbound message, story-file
> change, scheduled time). Mirror the harness model: the assistant is not
> "waiting", it is idle until input arrives.
>
> Half the mechanism already exists: `messaging.ts:autoWake` (~L295-331)
> starts a new prompt loop on an idle session when a `team_message` lands.
> Phase E generalizes that "message-only" wake into "any event the agent
> declared interest in", and removes `team_wait`'s synchronous polling.

This plan is **read-only audit + design**. No source files modified.

---

## Part 1 — Inventory of current `team_*` tools

Source: `packages/opencode/src/tool/team.ts` (16 tools, 1684 lines).
Verdict legend: **KEEP** unchanged · **MODIFY** signature/behaviour changes ·
**REMOVE** obsoleted by event-driven model.

| # | Tool | Side | Purpose | Verdict | Phase E note |
|---|---|---|---|---|---|
| 1 | `team_create` | producer | Lead creates a team | **KEEP** | No interaction with idle/wake. |
| 2 | `team_spawn` | producer | Lead spawns a member session + starts loop | **MODIFY** | Spawn prompt no longer says "after work, call `team_wait`". Spawn prompt also lets the member declare a `subscribe_to` set (story files, peers) at registration so autoWake knows when to fire. |
| 3 | `team_message` | producer | Send to peer/lead, autoWakes recipient | **KEEP** | Already the canonical Phase E wake trigger. |
| 4 | `team_broadcast` | producer | Send to all, autoWakes each | **KEEP** | Same as `team_message`. |
| 5 | `team_tasks` | producer/consumer | View/edit shared task list | **KEEP** | Pure data; not wait-related. |
| 6 | `team_claim` | producer | Atomic task claim | **KEEP** | Pure data; not wait-related. |
| 7 | `team_approve_plan` | producer | Lead approves plan, lifts deny rules, sends message | **KEEP** | Approval already arrives via autoWake (it sends a `team_message`). |
| 8 | `team_wait` | consumer (blocking) | Block up to 2min for inbox/Bus event | **REMOVE** | Replaced by ending the run + autoWake. See Part 2. |
| 9 | `team_read_inbox` | consumer (poll) | Non-blocking inbox snapshot | **MODIFY** | Survives as an explicit "what did I miss while I was running?" call. Under Phase E, inbox messages always arrive as injected user-msgs at the start of the next run, so the *common* case never needs `team_read_inbox`. Keep it for the rare in-loop case where an agent wants to peek at queued work mid-prompt without ending the turn. Tighten the description so models stop calling it as a polling substitute for `team_wait`. |
| 10 | `team_shutdown` | producer | Propose → drain → force-stop (lead only) | **KEEP** | Drain already disjoint from wait semantics. |
| 11 | `team_accept_appeal` | producer | Cancel a pending shutdown | **KEEP** | Sends `[CONTINUE]` via messaging. |
| 12 | `team_heartbeat` | producer | Member declares "next op will take Ns" | **MODIFY** | See Part 4. Survives for **mid-prompt** long ops (heartbeat = "I'm running, don't poke me"). New `idle_waiting` member status replaces heartbeat for the "idle, awaiting external event" case. Tighten description: heartbeat is for in-flight work only, never for "I'm waiting for X". |
| 13 | `team_status` | consumer | Snapshot every member + heartbeats (lead) | **MODIFY** | Add a `wake_subscriptions` field per member showing what events they are subscribed to (so the lead can audit "why isn't this agent waking?"). Behaviour otherwise unchanged. |
| 14 | `team_cleanup` | producer | Remove team config; refuses on incomplete tasks | **KEEP** | Lifecycle, not wait-related. |
| 15 | `team_abort` | producer | Honest exit when run cannot complete | **KEEP** | Lifecycle, not wait-related. |
| 16 | `team_check` | consumer (poll) | Lead reads file-system mtimes + recent tool calls + story file fields for one member | **KEEP**, optionally **MODIFY** | Still useful as the lead's "is this agent stuck mid-prompt?" forensic tool. Under Phase E, an `idle_waiting` member is *expected* to have stale activity — `team_check` should report `idle_waiting` plainly so the lead does not misread it as stuck. Add an `is_idle_waiting` boolean to the output and skip the staleness warning when set. |

**Tally**: 9 KEEP · 6 MODIFY · 1 REMOVE.

### Tool-by-tool justification for the non-trivial verdicts

- **`team_wait` (REMOVE)** — primary target. `team_wait` exists *only* because
  agents had no way to "end the turn and resume on event". Phase E gives them
  exactly that: end the prompt loop, the session enters `idle`, autoWake
  resumes it on the next subscribed event. The blocking 2-min wait, the
  10-second polling fallback, and the in-tool inbox re-check all become
  unnecessary. Recommend deletion (not deprecation alias) once Phase E.3
  ships — the tool surface is already cluttered, leaving a vestigial
  `team_wait` tempts the model to keep using it.

- **`team_heartbeat` (MODIFY)** — the lead's "is this agent stuck?" detection
  today is a function of heartbeat decay + filesystem mtime. Under Phase E
  the *idle* case (`status: idle_waiting`) becomes legitimate and noticeable
  via member status, while heartbeat survives for its original purpose:
  "I am compute-busy for >30s, do not poke me." Distinct concepts, distinct
  signals.

- **`team_read_inbox` (MODIFY)** — survives as a *peek* tool. The dominant
  delivery path is autoWake injection, so the common case never reads inbox
  explicitly. A minority of agents may want to drain queued messages
  mid-prompt without ending the turn (e.g. lead in a long planning step
  pulls pending acks before deciding next spawn). Keep, retitle in
  description, drop "use this when you don't want to block" framing —
  Phase E has no blocking call, so the comparison is moot.

- **`team_status` (MODIFY)** — add `wake_subscriptions` to make the lead's
  mental model match reality. Without it, a lead seeing 5 `idle_waiting`
  members has no way to tell whether those agents are waiting on the same
  event (ok) or 5 different events (likely a bug).

---

## Part 2 — `team_wait` usages in prompts

Searched: `packages/opencode/src/agent/prompt/**/*.txt`. **27 occurrences**
across 13 files. Categorised below.

### Bucket A — "Waiting for handoff from a dependency I declared" (10 sites)

10 specialist prompt files all share the identical line:

> "If your `Depends on:` list is non-empty: read those stories first. If any
> are not `Status: done`, call `team_wait` until you receive a Handoff Block
> from the responsible agent."

Files: `flow/cadence-writer.txt:200`, `flow/cadence-deploy.txt:103`,
`flow/cross-vm-bridge.txt:110`, `flow/cu-profiler.txt:84`,
`flow/economic-designer.txt:129`, `flow/frontend-dev.txt:45`,
`flow/red-team-auditor.txt:139`, `flow/security-auditor.txt:111`,
`flow/storage-architect.txt:101`, `flow/test-architect.txt:250`.

**Phase E replacement** — agent ends the run after declaring a subscription:

> "If your `Depends on:` list is non-empty: read those stories first. If any
> are not `Status: done`, end your turn now (no `team_wait`, no idle loop).
> The system will wake you when the dependency story flips to
> `Status: done`, or when the responsible agent sends you a Handoff Block."

Implementation: registering the dependency at spawn-time as a story-file
subscription (Part 3). The agent does not need a new tool call — the
spawn prompt encodes the dependency, and the system installs the watcher
automatically.

### Bucket B — "Waiting for lead's reply to my question" (5 sites)

`team-protocol.txt:204` (cross-boundary CONFLICT path),
`team-protocol.txt:217` (commentary on anxiety pattern),
`team-protocol.txt:257` (NEED-FILE → wait for lead confirmation),
`team-protocol.txt:271` (good-pattern example),
`flow/storage-architect.txt`-pattern handoff.

**Phase E replacement** — agent sends the question, ends the turn. Lead's
reply is a `team_message` which already autoWakes the agent today. Lift the
"call team_wait" line, replace with "end your turn — the lead's reply will
wake you".

### Bucket C — "Waiting for plan approval" (implicit, several sites)

The `require_plan_approval` flow already pushes a message on
`team_approve_plan` (see `team.ts:700-707`). The agent today does not
explicitly call `team_wait` here, but the spawn context message
(`team/index.ts:789`) tells them "Wait for the lead to approve". Today
that "wait" is implemented by whatever the agent does — usually
`team_wait`.

**Phase E replacement** — agent ends the turn after sending the plan.
Approval message autoWakes them. No prompt-text change needed beyond
removing the implicit `team_wait` that pretrains the expectation.

### Bucket D — Lead-side: "I have nothing to do, wait for any teammate" (8 sites)

Mostly in `orchestrator.txt` (5 sites: L160, L174, L180, L216, L227, L261,
L358, L372, L378) — the lead's loop after spawning members.

**Phase E replacement** — lead ends the run after spawning. The first
inbound `team_message` from any teammate autoWakes the lead. The
"PLAN.md sync watchdog" instruction (L261) which says "after every
team_wait return, run `grep -c Status:done`" becomes "**every time you
wake up**, run `grep -c Status:done`" — the trigger semantics are
identical from the model's perspective.

### Bucket E — Heartbeat-driven "your push is enough, no wait" (2 sites)

`team-protocol.txt:116` ("After sending, you can call team_wait to yield
your turn"), `team-protocol.txt:298` ("Do NOT call team_wait — the lead
is moving on"). Both sites are *already* downplaying `team_wait`: the
first mentions it as optional, the second forbids it. Replace
"can call team_wait to yield" with "end your turn now — they will reply
quickly and you will be woken". The forbidding line stays as-is in spirit
but loses the team_wait reference.

### Canonical replacement pattern (for all buckets)

```
Old:   send_message → team_wait → handle_reply → ...
New:   send_message → END_TURN → (autoWake on reply) → handle_reply → ...

Old:   if dep not done: team_wait
New:   if dep not done: END_TURN  (system already subscribed you to the dep at spawn)
```

The key insight: an LLM "ending the turn" is *exactly* what happens when
its assistant message contains no tool calls. We need no new primitive —
we just need to (a) stop telling the model to call `team_wait`, and
(b) ensure the wake mechanism fires on the events the model was
implicitly waiting for.

---

## Part 3 — autoWake extension design

Today: `messaging.ts:autoWake(sessionID, from)` (L295-331) starts a new
`SessionPrompt.loop` on a session whose `SessionStatus.get(sessionID)` is
`{type: "idle"}`. Triggers: `team_message`, `team_broadcast`, message-read
receipts. Skips: `shutdown` members. Hardens: idempotent shutdown
transition on auto-woken loop end.

### Phase E adds two trigger sources, one is mandatory

| Trigger | What fires it | Mandatory for E? | Sketch |
|---|---|---|---|
| **Story-file watcher** | An Edit/Write tool call lands inside `.opencode/plans/stories/T*.md` whose `Status:` field changed | **YES** | Hook into the existing `Edit`/`Write` tool exec or the `StoryValidator` (already runs on story edits). When status flips to `done` or `blocked`, look up subscribers, call `autoWake(sub.sessionID, "story:" + taskId)`. |
| **Scheduled wake** | Wall-clock timer ("wake me in 60s") | **NO** — defer to E.4 | Small in-memory map `sessionID → setTimeout`. Reset on session end. Rare use case until we have long-running watcher agents. |
| **Condition wake** | A predicate evaluated against world state ("wake when no member is `busy`") | **NO** — defer to E.4 | Polling worst case. Most concrete conditions reduce to story-file or message wakes; build only if a real run needs it. |

Mandatory for the basic Phase E: **story-file watcher** (Bucket A — 10 of
27 sites). Message-arrival is already done (Buckets B, C, D, E).

### Subscription data structure

A lightweight `idle_waiting` member status carrying its own subscription
list:

```ts
// add to TeamMember in team/events.ts
idleWaiting?: {
  enteredAt: number              // ms, for lead's "how long idle" view
  subscriptions: Array<
    | { type: "message"; from?: string }       // any inbound from this sender
    | { type: "story"; taskId: string;         // story flip
        when?: { status?: string[] } }
    | { type: "scheduled"; wakeAtMs: number }  // E.4
  >
}
```

Storage: piggy-back on the existing `TeamInfo` JSON record (single source
of truth, already replicated across processes). No new watch table.

Lookup path for the watcher:

1. `Edit`/`Write` tool intercept on `.opencode/plans/stories/T*.md`.
2. Parse new `Status:` field.
3. Iterate every team's members, collect those whose
   `idleWaiting.subscriptions` includes a matching `story` entry.
4. For each match, call `autoWake(member.sessionID, "story:" + taskId)`
   and clear `idleWaiting` (re-arm only if the agent re-subscribes on
   its next run).

### How an agent declares interest

Two paths. Both are implicit — the agent does not call any new tool.

- **At spawn** — `Team.spawnMember` already receives `prompt` and parses
  the story path (`extractStoryPath`). Extend it to also parse the
  `Depends on:` list and pre-populate
  `idleWaiting.subscriptions = [...story subscribers]`. The member
  starts with `status: "busy"`, then on its first turn-end transitions
  to `idle_waiting` if the deps are not yet done.
- **At end-of-turn** — when the LLM's last assistant message has no
  tool calls and the loop ends naturally, the spawn `.then()` handler
  (`team/index.ts:914`) decides between `ready` (pre-Phase-E
  semantics) and `idle_waiting`. Heuristic:
  if there are unsatisfied story dependencies OR the agent has an
  outstanding `team_message` to a peer awaiting reply (last message
  to peer postdates last reply from peer) → `idle_waiting`.
  Otherwise → `ready` as today.

### Race conditions worth calling out

- **Spawn / immediate event** — agent A spawns, declares story-T05
  subscription, T05 had already flipped to `done` 100ms before. Today
  this is the "race condition: recipient may not be registered yet"
  case (`messaging.ts:59`). Phase E mirrors the same fix: after
  registering the subscription, immediately re-evaluate the world
  state and autoWake if the condition is already met.
- **Status flips during loop run** — the watcher must not autoWake an
  already-running session. `SessionStatus.get(sessionID).type !== "idle"`
  short-circuit already handles this (`messaging.ts:298`).

---

## Part 4 — Heartbeat under event-driven idle

### The two failure modes today

1. Lead's "is this agent stuck?" detector fires on heartbeat decay +
   filesystem mtime. Under Phase E `idle_waiting` agents have *zero*
   filesystem activity by definition — the detector would scream "stuck"
   on every legitimately idle agent.
2. The current spawn context message tells members to call
   `team_heartbeat` before any >30s op. Models trained on that text
   sometimes call heartbeat speculatively before *waiting* (not before
   work). That misuse becomes worse under Phase E because waiting no
   longer involves a tool call at all.

### Recommendation

Heartbeat **survives** for in-flight long operations. The semantics
narrow to: "I am inside a tool call or compute step that will take >Ns
before the next assistant message; do not interrupt." Under Phase E:

- Idle ≠ stuck. The lead reads `member.status === "idle_waiting"` and
  does not raise alarm regardless of mtime age.
- Stuck = `member.status === "busy"` AND no heartbeat AND no recent
  tool-call activity for >5min. Same detector, narrower input set.
- Tighten `team_heartbeat` description: "Use only mid-task before a
  long compute op. NEVER call before *waiting* — under Phase E waiting
  is implicit (end your turn) and the system tracks it via member
  status, not heartbeat."

### Member status enum delta

Today (`team/events.ts:4-14`):

```
ready · busy · shutdown_requested · shutdown_proposed · shutdown
error · draining · shutdown_forced · shutdown_drained
```

Phase E adds **one** state:

```
+ idle_waiting   // agent ended its turn, subscribed to wake events,
                 // zero compute, lead should not interrupt
```

Transitions:

- `busy → idle_waiting` (loop ends naturally with unsatisfied deps or
  outstanding peer reply)
- `idle_waiting → busy` (autoWake fires from any subscribed event)
- `idle_waiting → shutdown_requested` (lead-initiated; same propose →
  drain machinery still applies, just operates on a session that is
  already idle)
- `idle_waiting → ready` is intentionally absent. `ready` today means
  "loop ended, no further events expected" — that is the post-task
  state, not the idle-waiting state.

Update the `MEMBER_TRANSITIONS` table in `team/index.ts:218-228` to
include these. Add `idle_waiting` to `ACTIVITY_CLEARING_STATUSES`
(L35) so any lingering heartbeat is wiped on entry.

---

## Part 5 — Migration phasing

Phase E is medium-large (touching messaging, team, prompts, watcher,
member-status enum, the core spawn context). Split into 4 sub-phases
each independently shippable and reversible.

### E.1 — Backbone: idle_waiting status + story watcher

**Goal**: the new wake mechanism exists and works, but no agent
behavior changes yet. Existing `team_wait` calls keep working; the
new `idle_waiting` status is reachable only via a deliberate test
hook (e.g. a hidden `team_idle_test` tool gated behind a flag).

**Files touched**:
- `packages/opencode/src/team/events.ts` — add `idle_waiting` to
  enum + `idleWaiting` field on `TeamMember`
- `packages/opencode/src/team/index.ts` — transition table, status
  helpers, story-watcher subscriber registration
- `packages/opencode/src/team/messaging.ts:autoWake` — add `from`
  union with story-event sources
- new: `packages/opencode/src/team/watcher.ts` — story file Edit/Write
  intercept that calls `autoWake` when a subscribed story flips
- `packages/opencode/src/tool/team.ts` — extend `team_status` output
  to include `wake_subscriptions`

**Real-run validation**: dummy 2-agent team, agent B subscribed to
agent A's story T01. Manually trigger A → status: done. Verify B's
session loop restarts within 2s, B's first new message acknowledges
the wake, no `team_wait` involvement.

**Reversibility**: enum addition is additive. Watcher is gated by
a feature flag; if disabled it never fires. Full revert = remove
the watcher hook + the new tool field, no data migration.

### E.2 — Replace team_wait in shared protocol (soft cut)

**Goal**: agents stop calling `team_wait` in the dominant case
(Buckets A + D above). `team_wait` itself remains as a legacy alias
that immediately ends the turn instead of blocking — a one-prompt-cycle
delay at most.

**Files touched**:
- `packages/opencode/src/agent/prompt/flow/_shared/team-protocol.txt`
  — replace 6 `team_wait` mentions with end-the-turn guidance
- `packages/opencode/src/agent/prompt/orchestrator.txt` — replace
  9 `team_wait` mentions with autoWake-aware guidance
- 10 specialist prompt files — replace the shared "Depends on:" line
  with the Bucket A replacement
- `packages/opencode/src/team/index.ts:spawnMember` context message —
  replace the "team_wait" mention in the 4-level inbox table
- `packages/opencode/src/tool/team.ts:TeamWaitTool` — change `execute`
  to: enter `idle_waiting`, return immediately with a "your turn ends
  here, system will wake you" message. No more `setInterval` polling,
  no more `Bus.subscribe` blocking.

**Real-run validation**: real auction or tipping run completes with
zero `team_wait` calls in any session log. Lead spends <10% of total
runtime in `busy` after spawns (proxy: ratio of busy-ms to wall-clock).

**Reversibility**: prompt diffs are reversible by `git revert`.
`team_wait` legacy stub keeps old sessions functional.

### E.3 — Deprecate team_wait

**Goal**: delete the tool. Anyone still calling it gets an error
that points at the new pattern.

**Files touched**:
- `packages/opencode/src/tool/team.ts` — delete `TeamWaitTool`
- index/registry that exposes it — drop the export
- residual references in prompts — final scrub via grep

**Real-run validation**: full Cadence dapp build (one of the harder
real flows in this repo) completes end-to-end with no team_wait
calls and no agent-side errors.

**Reversibility**: keep the deletion isolated to one commit so a
single `git revert` restores the tool if a real run regresses.

### E.4 — Refine: scheduled wakes, condition wakes, polling-interval tuning

**Goal**: enable the long-tail use cases (security-guard agent that
wakes on any contract Edit; scheduled agent that wakes at 14:30 UTC).

**Files touched**:
- `packages/opencode/src/team/watcher.ts` — add scheduled timer
  registry, condition predicate evaluator
- `packages/opencode/src/tool/team.ts` — optional new `team_subscribe`
  tool if the spawn-time-only mechanism turns out too rigid

**Real-run validation**: deferred — only ship when a real flow needs it.

**Reversibility**: additive. Defer until real demand.

---

## Part 6 — Risks

| # | Risk | Mitigation |
|---|---|---|
| 1 | **Deadlock** — agent goes `idle_waiting` on a story or message that never arrives. | Lead-side watchdog: scan `idle_waiting` members every 30s; for any whose `enteredAt` exceeds the agent's task budget cap (Part 5 of orchestrator: 10/15/20 min), force-shutdown with a reason. Independently, `team_status` surfaces every `idle_waiting` member to the lead so manual nudge is always one tool call away. |
| 2 | **Lost wake** — message lands or story flips, autoWake fires, but the new prompt loop fails to start (race, exception in `SessionPrompt.loop`). | Reuse the existing fallback that today saves `team_wait`: a low-frequency reconciliation tick (every 60s, NOT 10s) per `idle_waiting` member that re-evaluates subscriptions. Cheap because there is no model traffic — just a status read + condition check. Acts as a safety net, not a primary path. |
| 3 | **Storm** — story file edited 10 times in 5s by the same agent (e.g. `Currently:` updates), each Edit triggers a watcher pass. | Debounce per (sessionID, storyPath) at 1s. Watcher only fires when the specific *subscribed* field (`Status`) changes value, not on any Edit. Comparing pre/post `Status:` regex match in the intercept costs O(few hundred bytes) and prevents storms. |
| 4 | **Mid-shutdown** — agent transitions to `idle_waiting` while a shutdown proposal is in flight. | Reuse existing pattern from `messaging.ts:autoWake` L304-307 ("don't wake a teammate that's fully shut down"). Extend: don't transition to `idle_waiting` if `status === "shutdown_requested" or "shutdown_proposed" or "draining"` — go straight to `ready` and let the existing drain machinery handle it. Guard rail in `transitionMemberStatus`. |
| 5 | **Backward compat** — sessions in flight using `team_wait` when E.2 lands. | E.2 turns `team_wait` into a no-op alias that returns "OK, ending turn" without blocking. Old prompts keep working with an extra prompt cycle of overhead. E.3 is the breaking change, gated on E.2 being stable for a release window. |
| 6 | **Subscription drift** — agent's stored `idleWaiting.subscriptions` references a story that was renamed/deleted. | Watcher is forgiving: if the story file no longer exists or its task ID changed, log + skip + clear the orphaned subscription on next reconciliation. Never throws into the loop. |
| 7 | **Lead-as-member symmetry** — the lead also goes `idle_waiting` after spawning. If the watchdog above is also lead-side, who watches the watcher? | The lead is special: lead `idle_waiting` is bounded only by user input and messages from members. No watchdog needed for the lead session itself; the user can `Esc` / cancel to interrupt. (Same as today — the lead's `team_wait` already times out after 2 min and just calls itself again.) |
| 8 | **Tool model still emits team_wait after E.3** — fine-tuned Cadence specialists may have memorized "call team_wait". | E.2 keeps the alias for 1 release; E.3 ships only after metrics show <1% team_wait calls per run. If post-E.3 a model still emits it, the stub returns a clear error pointing at the new pattern; the model retries on next turn. |

---

## Part 7 — What this enables (future work, optional)

- **True N-way parallelism** with zero polling cost. 5 writers in 5
  story files = 5 idle sessions, ~0 ongoing token spend during deep
  work; lead is also idle until any of them finishes.
- **Long-lived watcher agents**. A `flow-security-guard` agent with
  a wake-on-any-contract-edit subscription becomes feasible. It wakes,
  audits the diff, posts findings, ends turn. Costs nothing between
  edits.
- **Scheduled agents**. A `flow-emulator-restarter` that wakes every
  30 minutes to recycle the emulator without anyone holding a
  blocking session.
- **Resource savings**. Idle agents = $0 token cost during waits.
  Today every `team_wait` cycle still pays for the `team_wait` tool
  call, the resulting tool-result message, and the next assistant
  prompt that eventually calls team_wait again. Multiply by 5+
  members and a 30-min run and the savings are non-trivial.
- **User patience symmetry**. Today an idle agent burns tokens. Phase
  E makes "user steps away from terminal for 20 min" cheap on lead
  *and* members. Aligns the cost model with the harness (zero spend
  while waiting for input).
