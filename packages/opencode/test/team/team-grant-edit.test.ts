/**
 * Tests for the team_grant_edit tool.
 *
 * team_grant_edit lets the team lead grant a teammate edit/write/multiedit
 * access on specific file paths in-flight (no re-spawn). It appends allow
 * rules to the teammate's session.permission ruleset and sends a
 * [GRANTED-PROCEED] team_message.
 *
 * Cases:
 *   1. Lead grants writer access to flow.json → session.permission contains
 *      new allow rules; PermissionNext.evaluate("edit", "flow.json", merged)
 *      returns allow.
 *   2. Non-lead caller → tool returns error (only lead can grant).
 *   3. Unknown teammate name → tool returns error listing valid members.
 *   4. Multiple paths in one grant → every path gets edit/write/multiedit rules.
 *   5. team_message notification sent → teammate's inbox contains
 *      [GRANTED-PROCEED] with the granted paths.
 */
import { describe, expect, test } from "bun:test"
import { Instance } from "../../src/project/instance"
import { Team } from "../../src/team"
import { Session } from "../../src/session"
import { Identifier } from "../../src/id/id"
import { Inbox } from "../../src/team/inbox"
import { PermissionNext } from "../../src/permission/next"
import { TeamGrantEditTool } from "../../src/tool/team"
import { Log } from "../../src/util/log"
import { tmpdir } from "../fixture/fixture"

Log.init({ print: false })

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

function makeCtx(sessionID: string) {
  return {
    sessionID,
    messageID: "",
    callID: "",
    agent: "orchestrator",
    abort: AbortSignal.any([]),
    messages: [],
    metadata: () => {},
    ask: async () => {},
  } as any
}

// ---------------------------------------------------------------------------
// 1. Successful grant: writer gets edit access on flow.json
// ---------------------------------------------------------------------------

describe("team_grant_edit: lead grants edit access on a path", () => {
  test("appends allow rules and evaluate returns allow", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const lead = await Session.create({})
        const member = await Session.create({ parentID: lead.id })
        await seedUserMessage(lead.id)
        await seedUserMessage(member.id)

        await Team.create({ name: "grant-1", leadSessionID: lead.id })
        await Team.addMember("grant-1", {
          name: "writer",
          sessionID: member.id,
          agent: "flow-cadence-writer",
          status: "busy",
        })

        // Seed the writer's session permission with a deny on flow.json so
        // we can prove the allow appended later actually changes evaluation.
        await Session.update(member.id, (draft) => {
          draft.permission = [
            { permission: "edit", pattern: "*", action: "deny" },
            { permission: "write", pattern: "*", action: "deny" },
            { permission: "multiedit", pattern: "*", action: "deny" },
          ]
        })

        const tool = await TeamGrantEditTool.init()
        const result = await tool.execute(
          { teammate: "writer", paths: ["flow.json"], reason: "register Crowdfunding contract" },
          makeCtx(lead.id),
        )

        expect(result.title.toLowerCase()).toContain("granted")
        expect(result.metadata.teammate).toBe("writer")
        expect(result.metadata.paths).toEqual(["flow.json"])

        const updated = await Session.get(member.id)
        const rules = updated.permission ?? []
        // Original deny rules still present.
        expect(rules.some((r) => r.permission === "edit" && r.pattern === "*" && r.action === "deny")).toBe(true)
        // New allow rules appended for each (edit, write, multiedit).
        for (const perm of ["edit", "write", "multiedit"]) {
          expect(
            rules.some(
              (r) => r.permission === perm && r.pattern === "flow.json" && r.action === "allow",
            ),
          ).toBe(true)
        }

        // PermissionNext.evaluate must return allow for edit on flow.json now.
        const decision = PermissionNext.evaluate("edit", "flow.json", rules)
        expect(decision.action).toBe("allow")

        // But other paths are still denied (last match wins, and the deny
        // catch-all is still the last applicable rule for them).
        const otherDecision = PermissionNext.evaluate("edit", "src/other.ts", rules)
        expect(otherDecision.action).toBe("deny")

        await Team.setMemberStatus("grant-1", "writer", "shutdown").catch(() => {})
        await Team.cleanup("grant-1").catch(() => {})
      },
    })
  })
})

// ---------------------------------------------------------------------------
// 2. Non-lead caller rejected
// ---------------------------------------------------------------------------

describe("team_grant_edit: non-lead caller", () => {
  test("returns error when called from a member session", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const lead = await Session.create({})
        const member = await Session.create({ parentID: lead.id })
        await seedUserMessage(lead.id)
        await seedUserMessage(member.id)

        await Team.create({ name: "grant-2", leadSessionID: lead.id })
        await Team.addMember("grant-2", {
          name: "writer",
          sessionID: member.id,
          agent: "flow-cadence-writer",
          status: "busy",
        })

        const tool = await TeamGrantEditTool.init()
        const result = await tool.execute(
          { teammate: "writer", paths: ["flow.json"] },
          makeCtx(member.id),
        )

        expect(result.title).toBe("Error")
        expect(result.output.toLowerCase()).toContain("only the team lead")

        // No rules added.
        const updated = await Session.get(member.id)
        expect(updated.permission ?? []).toEqual([])

        await Team.setMemberStatus("grant-2", "writer", "shutdown").catch(() => {})
        await Team.cleanup("grant-2").catch(() => {})
      },
    })
  })

  test("returns error when caller is not in any team", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const stray = await Session.create({})
        await seedUserMessage(stray.id)

        const tool = await TeamGrantEditTool.init()
        const result = await tool.execute(
          { teammate: "writer", paths: ["flow.json"] },
          makeCtx(stray.id),
        )

        expect(result.title).toBe("Error")
        expect(result.output.toLowerCase()).toContain("only the team lead")
      },
    })
  })
})

// ---------------------------------------------------------------------------
// 3. Unknown teammate name → error with list of valid members
// ---------------------------------------------------------------------------

describe("team_grant_edit: unknown teammate", () => {
  test("returns error listing valid members", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const lead = await Session.create({})
        const m1 = await Session.create({ parentID: lead.id })
        const m2 = await Session.create({ parentID: lead.id })
        await seedUserMessage(lead.id)
        await seedUserMessage(m1.id)
        await seedUserMessage(m2.id)

        await Team.create({ name: "grant-3", leadSessionID: lead.id })
        await Team.addMember("grant-3", {
          name: "writer",
          sessionID: m1.id,
          agent: "flow-cadence-writer",
          status: "busy",
        })
        await Team.addMember("grant-3", {
          name: "tester",
          sessionID: m2.id,
          agent: "flow-test-architect",
          status: "busy",
        })

        const tool = await TeamGrantEditTool.init()
        const result = await tool.execute(
          { teammate: "ghost", paths: ["flow.json"] },
          makeCtx(lead.id),
        )

        expect(result.title).toBe("Error")
        expect(result.output).toContain('"ghost"')
        // Lists valid members in some order.
        expect(result.output).toContain("writer")
        expect(result.output).toContain("tester")

        await Team.setMemberStatus("grant-3", "writer", "shutdown").catch(() => {})
        await Team.setMemberStatus("grant-3", "tester", "shutdown").catch(() => {})
        await Team.cleanup("grant-3").catch(() => {})
      },
    })
  })
})

// ---------------------------------------------------------------------------
// 4. Multi-path grant: every path gets edit/write/multiedit rules
// ---------------------------------------------------------------------------

describe("team_grant_edit: multiple paths", () => {
  test("appends edit/write/multiedit allow rules for each path", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const lead = await Session.create({})
        const member = await Session.create({ parentID: lead.id })
        await seedUserMessage(lead.id)
        await seedUserMessage(member.id)

        await Team.create({ name: "grant-4", leadSessionID: lead.id })
        await Team.addMember("grant-4", {
          name: "writer",
          sessionID: member.id,
          agent: "flow-cadence-writer",
          status: "busy",
        })

        const tool = await TeamGrantEditTool.init()
        const paths = ["flow.json", "cadence/contracts/Helper.cdc", "scripts/setup.cdc"]
        const result = await tool.execute(
          { teammate: "writer", paths, reason: "multi-path test" },
          makeCtx(lead.id),
        )

        expect(result.metadata.paths).toEqual(paths)

        const updated = await Session.get(member.id)
        const rules = updated.permission ?? []
        // 3 paths × 3 permissions = 9 new allow rules.
        const newAllowRules = rules.filter(
          (r) => r.action === "allow" && paths.includes(r.pattern),
        )
        expect(newAllowRules.length).toBe(9)

        for (const p of paths) {
          for (const perm of ["edit", "write", "multiedit"]) {
            expect(
              rules.some((r) => r.permission === perm && r.pattern === p && r.action === "allow"),
            ).toBe(true)
          }
        }

        await Team.setMemberStatus("grant-4", "writer", "shutdown").catch(() => {})
        await Team.cleanup("grant-4").catch(() => {})
      },
    })
  })
})

// ---------------------------------------------------------------------------
// 5. Notification: teammate's inbox contains [GRANTED-PROCEED]
// ---------------------------------------------------------------------------

describe("team_grant_edit: notification sent", () => {
  test("teammate's inbox contains [GRANTED-PROCEED] with granted paths", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const lead = await Session.create({})
        const member = await Session.create({ parentID: lead.id })
        await seedUserMessage(lead.id)
        await seedUserMessage(member.id)

        await Team.create({ name: "grant-5", leadSessionID: lead.id })
        await Team.addMember("grant-5", {
          name: "writer",
          sessionID: member.id,
          agent: "flow-cadence-writer",
          status: "busy",
        })

        const tool = await TeamGrantEditTool.init()
        await tool.execute(
          { teammate: "writer", paths: ["flow.json"], reason: "register Crowdfunding" },
          makeCtx(lead.id),
        )

        const pending = await Inbox.unread("grant-5", "writer")
        const granted = pending.find((m) => m.text.includes("[GRANTED-PROCEED]"))
        expect(granted).toBeDefined()
        expect(granted!.from).toBe("lead")
        expect(granted!.text).toContain("flow.json")
        expect(granted!.text).toContain("register Crowdfunding")

        await Team.setMemberStatus("grant-5", "writer", "shutdown").catch(() => {})
        await Team.cleanup("grant-5").catch(() => {})
      },
    })
  })
})
