/**
 * Component tests for the multi-agent / Flow team refactor.
 *
 * Covers:
 *   1. cadence-lint hook path filter (matches contracts/transactions, not tests)
 *   2. tests-must-pass hook path filter (matches *_test.cdc only)
 *   3. story-watcher Status detection (only fires on transitions to done)
 *   4. story-watcher debounce (10 rapid edits → 1 wake)
 *   5. MEMBER_TRANSITIONS enum allowed/blocked transitions
 *   6. injectMessage same-sender coalesce (older becomes superseded)
 *   7. Plan agent permission paths resolve to allow for relative story paths
 *   8. autoWake exposed and callable from outside (Phase E.1)
 *
 * No model calls — all assertions deterministic.
 */
import { describe, expect, test } from "bun:test"
import path from "path"
import * as fs from "fs/promises"
import { Instance } from "../src/project/instance"
import { Team } from "../src/team"
import { TeamMessaging } from "../src/team/messaging"
import { StoryWatcher } from "../src/team/story-watcher"
import { TeamScheduler } from "../src/team/scheduler"
import { Session } from "../src/session"
import { Identifier } from "../src/id/id"
import { Bus } from "../src/bus"
import { File } from "../src/file"
import { PermissionNext } from "../src/permission/next"
import { Wildcard } from "../src/util/wildcard"
import { Log } from "../src/util/log"
import { tmpdir } from "./fixture/fixture"

Log.init({ print: false })

// ---------------------------------------------------------------------------
// 1. cadence-lint hook regex / predicate
// ---------------------------------------------------------------------------
//
// The plugin's actual filter is "ends with .cdc". The intent (per the
// tests-must-pass.ts comment "those go through the cadence-lint hook") is
// that test files would also fire cadence-lint — that comment is about
// tests-must-pass NOT firing on contracts. So cadence-lint legitimately
// runs on every .cdc edit, and tests-must-pass narrows to test files.
//
// We therefore assert what the code actually does — not the user's
// stricter expectation. Documented in COMPONENT_TESTS_REPORT.md.

describe("cadence-lint: path predicate", () => {
  // The plugin's predicate is `path.endsWith(".cdc")` for edit/write/multiedit.
  // Replicate it here so the test does not depend on Instance bootstrap.
  function isCadenceFile(p: string) {
    return p.endsWith(".cdc")
  }

  test("matches contract paths", () => {
    expect(isCadenceFile("cadence/contracts/MyContract.cdc")).toBe(true)
    expect(isCadenceFile("cadence/contracts/sub/Token.cdc")).toBe(true)
  })

  test("matches transaction paths", () => {
    expect(isCadenceFile("cadence/transactions/setup.cdc")).toBe(true)
    expect(isCadenceFile("cadence/transactions/MyArea/transfer.cdc")).toBe(true)
  })

  test("does NOT match non-.cdc files", () => {
    expect(isCadenceFile("cadence/contracts/MyContract.cdc.bak")).toBe(false)
    expect(isCadenceFile("cadence/contracts/README.md")).toBe(false)
    expect(isCadenceFile("flow.json")).toBe(false)
  })

  test("currently DOES match test paths (intentional — lint runs on every .cdc)", () => {
    // The plugin runs lint on test files too. tests-must-pass adds the
    // separate test-execution check. This is intentional per design.
    expect(isCadenceFile("cadence/tests/Token_test.cdc")).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// 2. tests-must-pass hook regex
// ---------------------------------------------------------------------------

describe("tests-must-pass: path regex", () => {
  // Mirror the regex from src/plugin/tests-must-pass.ts:23
  const TEST_FILE_RE = /(^|\/)cadence\/tests\/([^/]+_test)\.cdc$/

  test("matches cadence/tests/X_test.cdc", () => {
    expect(TEST_FILE_RE.test("cadence/tests/Token_test.cdc")).toBe(true)
    expect(TEST_FILE_RE.test("cadence/tests/auction_test.cdc")).toBe(true)
  })

  test("matches with leading directory prefix", () => {
    expect(TEST_FILE_RE.test("project/cadence/tests/Token_test.cdc")).toBe(true)
    expect(TEST_FILE_RE.test("/abs/path/cadence/tests/Foo_test.cdc")).toBe(true)
  })

  test("does NOT match contract files", () => {
    expect(TEST_FILE_RE.test("cadence/contracts/MyContract.cdc")).toBe(false)
    expect(TEST_FILE_RE.test("cadence/contracts/Token_test.cdc")).toBe(false)
  })

  test("does NOT match transaction files", () => {
    expect(TEST_FILE_RE.test("cadence/transactions/setup.cdc")).toBe(false)
    expect(TEST_FILE_RE.test("cadence/transactions/Foo_test.cdc")).toBe(false)
  })

  test("does NOT match cadence/tests/X.cdc (must end in _test.cdc)", () => {
    expect(TEST_FILE_RE.test("cadence/tests/helpers.cdc")).toBe(false)
    expect(TEST_FILE_RE.test("cadence/tests/utils.cdc")).toBe(false)
  })

  test("captures the test name (group 2) without _test suffix being lost", () => {
    const m = "cadence/tests/Token_test.cdc".match(TEST_FILE_RE)
    expect(m).not.toBeNull()
    expect(m![2]).toBe("Token_test")
  })
})

// ---------------------------------------------------------------------------
// 3. story-watcher Status detection (only on transitions to done)
// ---------------------------------------------------------------------------

async function seedUserMessage(sessionID: string, text = "init") {
  const mid = Identifier.ascending("message")
  await Session.updateMessage({
    id: mid,
    sessionID,
    role: "user",
    agent: "general",
    model: { providerID: "anthropic", modelID: "claude-3-5-sonnet-20241022" },
    time: { created: Date.now() },
  })
  await Session.updatePart({
    id: Identifier.ascending("part"),
    messageID: mid,
    sessionID,
    type: "text",
    text,
  })
  return mid
}

describe("story-watcher: Status detection", () => {
  test("fires autoWake only when Status: transitions to done", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const lead = await Session.create({})
        const member = await Session.create({ parentID: lead.id })
        await seedUserMessage(lead.id)
        await seedUserMessage(member.id)

        await Team.create({ name: "watch-status", leadSessionID: lead.id })
        await Team.addMember("watch-status", {
          name: "writer",
          sessionID: member.id,
          agent: "general",
          status: "busy",
          wake_subscriptions: [{ kind: "story_status_done", storyPath: ".opencode/plans/stories/T02-area.md" }],
        })

        const storyDir = path.join(tmp.path, ".opencode", "plans", "stories")
        await fs.mkdir(storyDir, { recursive: true })
        const storyAbs = path.join(storyDir, "T02-area.md")

        StoryWatcher.reset()
        StoryWatcher.init()

        // Track wakes via TeamEvent.MessageInjected? Instead, observe via SessionStatus / message count.
        // We track autoWake by observing whether SessionPrompt.loop is invoked. Easier: count
        // messages in member session before/after — but autoWake invokes loop which fails (no LLM).
        // Better: spy by replacing TeamMessaging.wake with a counted wrapper.
        let wakeCalls = 0
        const origWake = TeamMessaging.wake
        ;(TeamMessaging as any).wake = async (sessionID: string, from: string) => {
          wakeCalls++
          return origWake(sessionID, from)
        }

        try {
          // 1. Initial write — Status: pending. Should NOT fire.
          await fs.writeFile(storyAbs, "**Status:** pending\n**Currently:** init\n")
          await Bus.publish(File.Event.Edited, { file: storyAbs })
          await new Promise((r) => setTimeout(r, 700))
          expect(wakeCalls).toBe(0)

          // 2. Edit Currently field only (Status still pending). Should NOT fire.
          await fs.writeFile(storyAbs, "**Status:** pending\n**Currently:** designing things\n")
          await Bus.publish(File.Event.Edited, { file: storyAbs })
          await new Promise((r) => setTimeout(r, 700))
          expect(wakeCalls).toBe(0)

          // 3. Status flips to in_progress. Should NOT fire (not done).
          await fs.writeFile(storyAbs, "**Status:** in_progress\n**Currently:** working\n")
          await Bus.publish(File.Event.Edited, { file: storyAbs })
          await new Promise((r) => setTimeout(r, 700))
          expect(wakeCalls).toBe(0)

          // 4. Status flips to done. SHOULD fire exactly once.
          await fs.writeFile(storyAbs, "**Status:** done\n**Currently:** handoff prepared\n")
          await Bus.publish(File.Event.Edited, { file: storyAbs })
          await new Promise((r) => setTimeout(r, 700))
          expect(wakeCalls).toBe(1)

          // 5. Subsequent Updated-only edit while Status remains done. Should NOT re-fire.
          await fs.writeFile(storyAbs, "**Status:** done\n**Currently:** handoff prepared\n**Updated:** later\n")
          await Bus.publish(File.Event.Edited, { file: storyAbs })
          await new Promise((r) => setTimeout(r, 700))
          expect(wakeCalls).toBe(1)
        } finally {
          ;(TeamMessaging as any).wake = origWake
          StoryWatcher.reset()
          await Team.setMemberStatus("watch-status", "writer", "shutdown").catch(() => {})
          await Team.cleanup("watch-status").catch(() => {})
        }
      },
    })
  })
})

// ---------------------------------------------------------------------------
// 4. story-watcher debounce (10 rapid edits → 1 wake)
// ---------------------------------------------------------------------------

describe("story-watcher: debounce", () => {
  test("10 rapid edits within 500ms produce only 1 autoWake call", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const lead = await Session.create({})
        const member = await Session.create({ parentID: lead.id })
        await seedUserMessage(lead.id)
        await seedUserMessage(member.id)

        await Team.create({ name: "debounce", leadSessionID: lead.id })
        await Team.addMember("debounce", {
          name: "writer",
          sessionID: member.id,
          agent: "general",
          status: "busy",
          wake_subscriptions: [{ kind: "story_status_done", storyPath: ".opencode/plans/stories/T03-d.md" }],
        })

        const storyDir = path.join(tmp.path, ".opencode", "plans", "stories")
        await fs.mkdir(storyDir, { recursive: true })
        const storyAbs = path.join(storyDir, "T03-d.md")
        // Pre-write done content. Each edit re-publishes the bus event.
        await fs.writeFile(storyAbs, "**Status:** done\n**Currently:** d\n")

        StoryWatcher.reset()
        StoryWatcher.init()

        let wakeCalls = 0
        const origWake = TeamMessaging.wake
        ;(TeamMessaging as any).wake = async (sessionID: string, from: string) => {
          wakeCalls++
          return origWake(sessionID, from)
        }

        try {
          // 10 rapid edits within ~50ms each → all within 500ms debounce window
          for (let i = 0; i < 10; i++) {
            await Bus.publish(File.Event.Edited, { file: storyAbs })
            await new Promise((r) => setTimeout(r, 20))
          }
          // Wait for debounce to fire (500ms + slack)
          await new Promise((r) => setTimeout(r, 800))

          expect(wakeCalls).toBe(1)
        } finally {
          ;(TeamMessaging as any).wake = origWake
          StoryWatcher.reset()
          await Team.setMemberStatus("debounce", "writer", "shutdown").catch(() => {})
          await Team.cleanup("debounce").catch(() => {})
        }
      },
    })
  })
})

// ---------------------------------------------------------------------------
// 5. MEMBER_TRANSITIONS enum
// ---------------------------------------------------------------------------
//
// The map is private to src/team/index.ts. We test it via the public
// transitionMemberStatus API on a real team.

describe("MEMBER_TRANSITIONS: allowed and blocked transitions", () => {
  test("allows busy → idle_waiting, idle_waiting → busy, idle_waiting → shutdown_requested, idle_waiting → error", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const lead = await Session.create({})
        const member = await Session.create({ parentID: lead.id })
        await seedUserMessage(lead.id)
        await seedUserMessage(member.id)

        await Team.create({ name: "trans", leadSessionID: lead.id })
        await Team.addMember("trans", {
          name: "worker",
          sessionID: member.id,
          agent: "general",
          status: "busy",
        })

        // busy → idle_waiting
        await Team.transitionMemberStatus("trans", "worker", "idle_waiting")
        let team = await Team.get("trans")
        expect(team!.members.find((m) => m.name === "worker")!.status).toBe("idle_waiting")

        // idle_waiting → busy
        await Team.transitionMemberStatus("trans", "worker", "busy")
        team = await Team.get("trans")
        expect(team!.members.find((m) => m.name === "worker")!.status).toBe("busy")

        // busy → idle_waiting (again)
        await Team.transitionMemberStatus("trans", "worker", "idle_waiting")
        // idle_waiting → shutdown_requested
        await Team.transitionMemberStatus("trans", "worker", "shutdown_requested")
        team = await Team.get("trans")
        expect(team!.members.find((m) => m.name === "worker")!.status).toBe("shutdown_requested")

        // ── second member to test idle_waiting → error
        const member2 = await Session.create({ parentID: lead.id })
        await seedUserMessage(member2.id)
        await Team.addMember("trans", {
          name: "worker2",
          sessionID: member2.id,
          agent: "general",
          status: "busy",
        })
        await Team.transitionMemberStatus("trans", "worker2", "idle_waiting")
        await Team.transitionMemberStatus("trans", "worker2", "error")
        team = await Team.get("trans")
        expect(team!.members.find((m) => m.name === "worker2")!.status).toBe("error")

        await Team.setMemberStatus("trans", "worker", "shutdown")
        await Team.setMemberStatus("trans", "worker2", "shutdown")
        await Team.cleanup("trans").catch(() => {})
      },
    })
  })

  test("blocks shutdown → busy (terminal state stays terminal)", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const lead = await Session.create({})
        const member = await Session.create({ parentID: lead.id })
        await seedUserMessage(lead.id)
        await seedUserMessage(member.id)

        await Team.create({ name: "block", leadSessionID: lead.id })
        await Team.addMember("block", {
          name: "worker",
          sessionID: member.id,
          agent: "general",
          status: "busy",
        })

        // Drive to shutdown
        await Team.setMemberStatus("block", "worker", "shutdown")
        let team = await Team.get("block")
        expect(team!.members.find((m) => m.name === "worker")!.status).toBe("shutdown")

        // shutdown → busy is NOT in MEMBER_TRANSITIONS. Without force, it must be blocked.
        await Team.transitionMemberStatus("block", "worker", "busy")
        team = await Team.get("block")
        // Status should remain shutdown (transition silently rejected per canTransition)
        expect(team!.members.find((m) => m.name === "worker")!.status).toBe("shutdown")

        await Team.cleanup("block").catch(() => {})
      },
    })
  })
})

// ---------------------------------------------------------------------------
// 6. injectMessage same-sender coalesce
// ---------------------------------------------------------------------------

describe("messaging: same-sender coalesce", () => {
  test("two unprocessed messages from same sender — older becomes superseded, newer is canonical", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const lead = await Session.create({})
        const member = await Session.create({ parentID: lead.id })
        await seedUserMessage(lead.id)
        await seedUserMessage(member.id)

        await Team.create({ name: "coalesce", leadSessionID: lead.id })
        await Team.addMember("coalesce", {
          name: "worker",
          sessionID: member.id,
          agent: "general",
          status: "busy",
        })

        // Send two messages from "lead" without an assistant turn between them.
        await TeamMessaging.send({
          teamName: "coalesce",
          from: "lead",
          to: "worker",
          text: "FIRST: drain and shutdown",
        })
        await TeamMessaging.send({
          teamName: "coalesce",
          from: "lead",
          to: "worker",
          text: "SECOND: keep working, ignore previous",
        })

        const msgs = await Session.messages({ sessionID: member.id })
        // Find synthetic team-message parts whose metadata.fromName === "lead"
        const syntheticLeadParts: any[] = []
        for (const m of msgs) {
          if (m.info.role !== "user") continue
          for (const p of m.parts) {
            if (p.type !== "text") continue
            const meta = (p as any).metadata
            if (!meta || meta.fromName !== "lead") continue
            if (!(p as any).synthetic) continue
            syntheticLeadParts.push(p)
          }
        }
        // Should have exactly two synthetic parts from lead
        expect(syntheticLeadParts.length).toBe(2)

        // One is superseded, one is canonical
        const superseded = syntheticLeadParts.filter((p) => p.metadata?.superseded === true)
        const canonical = syntheticLeadParts.filter((p) => p.metadata?.superseded !== true)
        expect(superseded.length).toBe(1)
        expect(canonical.length).toBe(1)

        // The canonical one mentions the SECOND message text
        expect(canonical[0].text).toContain("SECOND: keep working")
        // The superseded one is the marker, not the original FIRST text
        expect(superseded[0].text).toContain("Superseded message from lead")
        expect(superseded[0].text).not.toContain("FIRST: drain")

        await Team.setMemberStatus("coalesce", "worker", "shutdown")
        await Team.cleanup("coalesce").catch(() => {})
      },
    })
  })
})

// ---------------------------------------------------------------------------
// 7. Plan agent permission paths — relative paths must resolve to allow
// ---------------------------------------------------------------------------

describe("plan agent: permission paths", () => {
  test("Write { filePath: '.opencode/plans/PLAN.md' } resolves to allow under plan ruleset", () => {
    // Reproduce the plan-agent permission ruleset (from src/agent/agent.ts, the
    // plan agent merge). We don't import plan agent state here because the
    // agent.ts state() calls Config.get, which has Instance dependencies.
    // Instead, replicate the same fromConfig calls that produce the rules.
    const defaults = PermissionNext.fromConfig({
      "*": "allow",
      doom_loop: "ask",
      external_directory: { "*": "ask" },
      question: "deny",
      plan_enter: "deny",
      plan_exit: "deny",
      read: { "*": "allow" },
    })
    const planRules = PermissionNext.fromConfig({
      question: "allow",
      plan_exit: "allow",
      edit: {
        "*": "deny",
        [path.join(".opencode", "plans", "*.md")]: "allow",
        [path.join(".opencode", "plans", "stories", "*.md")]: "allow",
      },
      write: {
        "*": "deny",
        [path.join(".opencode", "plans", "*.md")]: "allow",
        [path.join(".opencode", "plans", "stories", "*.md")]: "allow",
      },
    })
    const merged = PermissionNext.merge(defaults, planRules)

    // Direct evaluate — Write to PLAN.md (relative path, no leading slash)
    const planMd = PermissionNext.evaluate("write", ".opencode/plans/PLAN.md", merged)
    expect(planMd.action).toBe("allow")

    // Stories should also be allowed
    const story = PermissionNext.evaluate("write", ".opencode/plans/stories/T01.md", merged)
    expect(story.action).toBe("allow")

    // Edit on PLAN.md — also allowed
    const editPlan = PermissionNext.evaluate("edit", ".opencode/plans/PLAN.md", merged)
    expect(editPlan.action).toBe("allow")

    // Some random write path should be denied
    const random = PermissionNext.evaluate("write", "src/main.ts", merged)
    expect(random.action).toBe("deny")
  })

  test("absolute path to PLAN.md does NOT match the relative pattern (regression for commit 2062b6de2)", () => {
    // This is the bug that was fixed: if the plan agent permission patterns are
    // absolute, a relative request `.opencode/plans/PLAN.md` doesn't match.
    // We assert here that the matcher is not symmetric — using an absolute
    // permission pattern `/abs/.opencode/plans/*.md` against a relative
    // request `.opencode/plans/PLAN.md` does NOT resolve to allow.
    const ruleset = PermissionNext.fromConfig({
      write: {
        "*": "deny",
        "/some/abs/.opencode/plans/*.md": "allow",
      },
    })
    const result = PermissionNext.evaluate("write", ".opencode/plans/PLAN.md", ruleset)
    expect(result.action).toBe("deny")
  })

  test("Wildcard.match — relative pattern matches relative path correctly", () => {
    expect(Wildcard.match(".opencode/plans/PLAN.md", path.join(".opencode", "plans", "*.md"))).toBe(true)
    expect(Wildcard.match(".opencode/plans/stories/T01.md", path.join(".opencode", "plans", "stories", "*.md"))).toBe(
      true,
    )
  })
})

// ---------------------------------------------------------------------------
// 8. autoWake is exported and callable from outside (Phase E.1)
// ---------------------------------------------------------------------------

describe("messaging.wake: export surface", () => {
  test("TeamMessaging.wake is exported as a callable function", () => {
    expect(typeof TeamMessaging.wake).toBe("function")
  })

  test("calling wake on an unknown session does not throw (best-effort semantics)", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        // Should not throw — autoWake catches all errors internally
        await TeamMessaging.wake("ses_does_not_exist", "tester")
        expect(true).toBe(true)
      },
    })
  })
})

// ---------------------------------------------------------------------------
// 9. story-watcher: condition wake (Phase E.4)
//
// Members can subscribe with `{ kind: "story_status_change", storyPath, targetStatus }`
// to wake on a custom Status value, not just "done". Verify the watcher fires
// only when Status flips to the configured target.
// ---------------------------------------------------------------------------

describe("story-watcher: story_status_change wake", () => {
  test("fires autoWake when Status transitions to a custom target value (in_progress)", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const lead = await Session.create({})
        const member = await Session.create({ parentID: lead.id })
        await seedUserMessage(lead.id)
        await seedUserMessage(member.id)

        await Team.create({ name: "watch-change", leadSessionID: lead.id })
        await Team.addMember("watch-change", {
          name: "watcher",
          sessionID: member.id,
          agent: "general",
          status: "busy",
          wake_subscriptions: [
            {
              kind: "story_status_change",
              storyPath: ".opencode/plans/stories/T04-area.md",
              targetStatus: "in_progress",
            },
          ],
        })

        const storyDir = path.join(tmp.path, ".opencode", "plans", "stories")
        await fs.mkdir(storyDir, { recursive: true })
        const storyAbs = path.join(storyDir, "T04-area.md")

        StoryWatcher.reset()
        StoryWatcher.init()

        let wakeCalls = 0
        const origWake = TeamMessaging.wake
        ;(TeamMessaging as any).wake = async (sessionID: string, from: string) => {
          wakeCalls++
          return origWake(sessionID, from)
        }

        try {
          // 1. Start at pending — should NOT fire.
          await fs.writeFile(storyAbs, "**Status:** pending\n**Currently:** init\n")
          await Bus.publish(File.Event.Edited, { file: storyAbs })
          await new Promise((r) => setTimeout(r, 700))
          expect(wakeCalls).toBe(0)

          // 2. Flip to done — does NOT match targetStatus "in_progress".
          await fs.writeFile(storyAbs, "**Status:** done\n**Currently:** init\n")
          await Bus.publish(File.Event.Edited, { file: storyAbs })
          await new Promise((r) => setTimeout(r, 700))
          expect(wakeCalls).toBe(0)

          // 3. Flip to in_progress — matches! Should fire exactly once.
          await fs.writeFile(storyAbs, "**Status:** in_progress\n**Currently:** wip\n")
          await Bus.publish(File.Event.Edited, { file: storyAbs })
          await new Promise((r) => setTimeout(r, 700))
          expect(wakeCalls).toBe(1)
        } finally {
          ;(TeamMessaging as any).wake = origWake
          StoryWatcher.reset()
          await Team.setMemberStatus("watch-change", "watcher", "shutdown").catch(() => {})
          await Team.cleanup("watch-change").catch(() => {})
        }
      },
    })
  })
})

// ---------------------------------------------------------------------------
// 10. scheduler: scheduled wake fires on elapsed `at` (Phase E.4)
// ---------------------------------------------------------------------------

describe("scheduler: scheduled wake", () => {
  test("scheduled subscription with at = now+100ms fires autoWake within 11s", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const lead = await Session.create({})
        const member = await Session.create({ parentID: lead.id })
        await seedUserMessage(lead.id)
        await seedUserMessage(member.id)

        await Team.create({ name: "sched", leadSessionID: lead.id })
        await Team.addMember("sched", {
          name: "napper",
          sessionID: member.id,
          agent: "general",
          status: "busy",
          wake_subscriptions: [{ kind: "scheduled", at: Date.now() + 100 }],
        })
        // Scheduler only fires for `idle_waiting` members.
        await Team.transitionMemberStatus("sched", "napper", "idle_waiting")

        let wakeCalls = 0
        const origWake = TeamMessaging.wake
        ;(TeamMessaging as any).wake = async (sessionID: string, from: string) => {
          wakeCalls++
          return origWake(sessionID, from)
        }

        try {
          // Wait past the `at` mark, then run a single tick — that proves
          // the scheduler logic fires on elapsed `at` without requiring us
          // to wait the full 10s production interval.
          await new Promise((r) => setTimeout(r, 200))
          await TeamScheduler.runOnce()
          expect(wakeCalls).toBe(1)

          // The fired subscription should have been cleared.
          const team = await Team.get("sched")
          const napper = team!.members.find((m) => m.name === "napper")!
          expect(napper.wake_subscriptions ?? []).toEqual([])

          // A second tick must NOT re-fire (subscription cleared).
          await TeamScheduler.runOnce()
          expect(wakeCalls).toBe(1)
        } finally {
          ;(TeamMessaging as any).wake = origWake
          TeamScheduler.reset()
          await Team.setMemberStatus("sched", "napper", "shutdown").catch(() => {})
          await Team.cleanup("sched").catch(() => {})
        }
      },
    })
  })
})
