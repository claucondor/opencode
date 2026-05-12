import { describe, expect, test } from "bun:test"
import path from "path"
import fs from "fs/promises"
import { Instance } from "../../src/project/instance"
import { Team, ALLOWED_NAMES } from "../../src/team"
import { Env } from "../../src/env"
import { Log } from "../../src/util/log"

Log.init({ print: false })

/**
 * Coverage for the spawn-error UX fixes:
 *   - "Already exists" includes the free-slot list (or the "all occupied"
 *     wording when every slot is taken)
 *   - "Invalid teammate name" surfaces both the canonical allowed list and
 *     the currently-free subset (loaded via Team.get from team state)
 *   - Slot quota bumps end-to-end (writer4 / writer5 spawn into addMember)
 *   - Graceful fallback when team state isn't loadable from spawnMember
 *
 * These tests exercise addMember and the validation block at the top of
 * spawnMember directly. They do NOT spin up the full session/prompt machinery
 * (that lives in larger e2e tests under team-recovery-e2e and team-flow);
 * the error wording fires before any session is created.
 */
describe("Team spawn errors surface free slots", () => {
  test("ALLOWED_NAMES exposes the widened quotas", () => {
    expect(ALLOWED_NAMES["flow-cadence-writer"]).toEqual([
      "writer",
      "writer2",
      "writer3",
      "writer4",
      "writer5",
    ])
    expect(ALLOWED_NAMES["flow-test-architect"]).toEqual([
      "tester",
      "tester2",
      "tester3",
      "tester4",
    ])
    expect(ALLOWED_NAMES["flow-security-auditor"]).toEqual([
      "auditor",
      "auditor2",
      "auditor3",
      "auditor4",
    ])
    expect(ALLOWED_NAMES["flow-red-team-auditor"]).toEqual(["redteam", "redteam2"])
    expect(ALLOWED_NAMES["flow-cu-profiler"]).toEqual(["profiler", "profiler2"])
    expect(ALLOWED_NAMES["flow-economic-designer"]).toEqual(["economist", "economist2"])
    expect(ALLOWED_NAMES["flow-storage-architect"]).toEqual(["storage", "storage2"])
    expect(ALLOWED_NAMES["flow-cross-vm-bridge"]).toEqual(["bridge", "bridge2"])
    expect(ALLOWED_NAMES["flow-frontend-dev"]).toEqual(["frontend", "frontend2", "frontend3"])
    // Singletons preserved
    expect(ALLOWED_NAMES["flow-workspace-setup"]).toEqual(["workspace"])
    expect(ALLOWED_NAMES["flow-cadence-deploy"]).toEqual(["deployer"])
  })

  test("addMember collision surfaces the free-slot list inline", async () => {
    const dir = await fs.mkdtemp(path.join(import.meta.dir, ".tmp-spawn-err-"))
    try {
      await Instance.provide({
        directory: dir,
        init: async () => Env.set("ANTHROPIC_API_KEY", "test-key"),
        fn: async () => {
          await Team.create({ name: "build-1", leadSessionID: "ses_lead_1" })
          await Team.addMember("build-1", {
            name: "writer",
            sessionID: "ses_w_1",
            agent: "flow-cadence-writer",
            status: "busy",
            prompt: "p",
            model: "test/test",
            planApproval: "none",
          })

          let err: Error | undefined
          try {
            await Team.addMember("build-1", {
              name: "writer",
              sessionID: "ses_w_dup",
              agent: "flow-cadence-writer",
              status: "busy",
              prompt: "p",
              model: "test/test",
              planApproval: "none",
            })
          } catch (e) {
            err = e as Error
          }
          expect(err).toBeDefined()
          const msg = err!.message
          expect(msg).toContain('Teammate "writer" already exists in team "build-1"')
          expect(msg).toContain("(status: busy)")
          expect(msg).toContain('Free slots for role "flow-cadence-writer"')
          expect(msg).toContain("writer2")
          expect(msg).toContain("writer3")
          expect(msg).toContain("writer4")
          expect(msg).toContain("writer5")
          expect(msg).toContain("team_wait")

          await Team.setMemberStatus("build-1", "writer", "shutdown")
          await Team.cleanup("build-1")
        },
      })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  test("addMember collision with all slots occupied uses the 'all occupied' wording", async () => {
    const dir = await fs.mkdtemp(path.join(import.meta.dir, ".tmp-spawn-err-"))
    try {
      await Instance.provide({
        directory: dir,
        init: async () => Env.set("ANTHROPIC_API_KEY", "test-key"),
        fn: async () => {
          await Team.create({ name: "full-team", leadSessionID: "ses_lead_full" })
          // Saturate every redteam slot (only 2 in the new quota).
          for (const n of ALLOWED_NAMES["flow-red-team-auditor"]) {
            await Team.addMember("full-team", {
              name: n,
              sessionID: `ses_${n}`,
              agent: "flow-red-team-auditor",
              status: "busy",
              prompt: "p",
              model: "test/test",
              planApproval: "none",
            })
          }

          let err: Error | undefined
          try {
            await Team.addMember("full-team", {
              name: "redteam",
              sessionID: "ses_redteam_dup",
              agent: "flow-red-team-auditor",
              status: "busy",
              prompt: "p",
              model: "test/test",
              planApproval: "none",
            })
          } catch (e) {
            err = e as Error
          }
          expect(err).toBeDefined()
          const msg = err!.message
          expect(msg).toContain('All slots for role "flow-red-team-auditor" are occupied')
          expect(msg).toContain("team_wait")
          expect(msg).not.toContain("Free slots for role")

          for (const n of ALLOWED_NAMES["flow-red-team-auditor"]) {
            await Team.setMemberStatus("full-team", n, "shutdown")
          }
          await Team.cleanup("full-team")
        },
      })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  test("addMember collision for an unknown agent type still throws (no whitelist hint)", async () => {
    const dir = await fs.mkdtemp(path.join(import.meta.dir, ".tmp-spawn-err-"))
    try {
      await Instance.provide({
        directory: dir,
        init: async () => Env.set("ANTHROPIC_API_KEY", "test-key"),
        fn: async () => {
          await Team.create({ name: "free-team", leadSessionID: "ses_lead_free" })
          await Team.addMember("free-team", {
            name: "worker-a",
            sessionID: "ses_wa_1",
            agent: "general",
            status: "busy",
            prompt: "p",
            model: "test/test",
            planApproval: "none",
          })

          let err: Error | undefined
          try {
            await Team.addMember("free-team", {
              name: "worker-a",
              sessionID: "ses_wa_dup",
              agent: "general",
              status: "busy",
              prompt: "p",
              model: "test/test",
              planApproval: "none",
            })
          } catch (e) {
            err = e as Error
          }
          expect(err).toBeDefined()
          const msg = err!.message
          expect(msg).toContain('Teammate "worker-a" already exists')
          // No ALLOWED_NAMES entry for "general" -> no Free slots / All occupied line
          expect(msg).not.toContain("Free slots for role")
          expect(msg).not.toContain("All slots for role")

          await Team.setMemberStatus("free-team", "worker-a", "shutdown")
          await Team.cleanup("free-team")
        },
      })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  test("spawnMember's invalid-name error includes Allowed and Currently free lines", async () => {
    const dir = await fs.mkdtemp(path.join(import.meta.dir, ".tmp-spawn-err-"))
    try {
      await Instance.provide({
        directory: dir,
        init: async () => Env.set("ANTHROPIC_API_KEY", "test-key"),
        fn: async () => {
          await Team.create({ name: "invalid-name-team", leadSessionID: "ses_lead_invalid" })
          await Team.addMember("invalid-name-team", {
            name: "writer",
            sessionID: "ses_writer_in",
            agent: "flow-cadence-writer",
            status: "busy",
            prompt: "p",
            model: "test/test",
            planApproval: "none",
          })

          let err: Error | undefined
          try {
            await Team.spawnMember({
              teamName: "invalid-name-team",
              name: "writer-fix", // invalid — not in allowed list
              parentSessionID: "ses_lead_invalid",
              agent: { name: "flow-cadence-writer" },
              model: { providerID: "test", modelID: "test" },
              prompt: "do thing",
              planApproval: false,
            })
          } catch (e) {
            err = e as Error
          }
          expect(err).toBeDefined()
          const msg = err!.message
          expect(msg).toContain('Invalid teammate name "writer-fix"')
          expect(msg).toContain('Allowed names for this role:')
          expect(msg).toContain("writer, writer2, writer3, writer4, writer5")
          expect(msg).toContain("Currently free:")
          // writer is taken, the rest are free
          expect(msg).toContain("writer2")
          expect(msg).toContain("writer5")

          await Team.setMemberStatus("invalid-name-team", "writer", "shutdown")
          await Team.cleanup("invalid-name-team")
        },
      })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  test("spawnMember's invalid-name with all slots occupied falls back to the 'all occupied' wording", async () => {
    const dir = await fs.mkdtemp(path.join(import.meta.dir, ".tmp-spawn-err-"))
    try {
      await Instance.provide({
        directory: dir,
        init: async () => Env.set("ANTHROPIC_API_KEY", "test-key"),
        fn: async () => {
          await Team.create({ name: "saturated-team", leadSessionID: "ses_lead_sat" })
          // Saturate every deploy slot — singleton, so one member fills it.
          await Team.addMember("saturated-team", {
            name: "deployer",
            sessionID: "ses_dep",
            agent: "flow-cadence-deploy",
            status: "busy",
            prompt: "p",
            model: "test/test",
            planApproval: "none",
          })

          let err: Error | undefined
          try {
            await Team.spawnMember({
              teamName: "saturated-team",
              name: "deployer-2", // invalid name + slot saturated
              parentSessionID: "ses_lead_sat",
              agent: { name: "flow-cadence-deploy" },
              model: { providerID: "test", modelID: "test" },
              prompt: "deploy",
              planApproval: false,
            })
          } catch (e) {
            err = e as Error
          }
          expect(err).toBeDefined()
          const msg = err!.message
          expect(msg).toContain('Invalid teammate name "deployer-2"')
          expect(msg).toContain('All slots for role "flow-cadence-deploy" are occupied')

          await Team.setMemberStatus("saturated-team", "deployer", "shutdown")
          await Team.cleanup("saturated-team")
        },
      })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  test("spawnMember invalid-name falls back gracefully when team isn't loadable", async () => {
    const dir = await fs.mkdtemp(path.join(import.meta.dir, ".tmp-spawn-err-"))
    try {
      await Instance.provide({
        directory: dir,
        init: async () => Env.set("ANTHROPIC_API_KEY", "test-key"),
        fn: async () => {
          // No team created — Team.get returns undefined, the free-slot block
          // is skipped, and the canonical message still includes the allowed
          // list. This pins the graceful-fallback contract.
          let err: Error | undefined
          try {
            await Team.spawnMember({
              teamName: "does-not-exist",
              name: "writer-fix",
              parentSessionID: "ses_lead_missing",
              agent: { name: "flow-cadence-writer" },
              model: { providerID: "test", modelID: "test" },
              prompt: "p",
              planApproval: false,
            })
          } catch (e) {
            err = e as Error
          }
          expect(err).toBeDefined()
          const msg = err!.message
          expect(msg).toContain('Invalid teammate name "writer-fix"')
          expect(msg).toContain("Allowed names for this role:")
          expect(msg).toContain("writer, writer2, writer3, writer4, writer5")
          // No team state -> no Currently free / All slots clause
          expect(msg).not.toContain("Currently free:")
          expect(msg).not.toContain("All slots for role")
        },
      })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  test("widened quotas: writer4 and writer5 spawn cleanly via addMember", async () => {
    const dir = await fs.mkdtemp(path.join(import.meta.dir, ".tmp-spawn-err-"))
    try {
      await Instance.provide({
        directory: dir,
        init: async () => Env.set("ANTHROPIC_API_KEY", "test-key"),
        fn: async () => {
          await Team.create({ name: "quota-team", leadSessionID: "ses_lead_q" })
          for (const n of ["writer", "writer2", "writer3", "writer4", "writer5"]) {
            await Team.addMember("quota-team", {
              name: n,
              sessionID: `ses_${n}`,
              agent: "flow-cadence-writer",
              status: "busy",
              prompt: "p",
              model: "test/test",
              planApproval: "none",
            })
          }
          const team = await Team.get("quota-team")
          expect(team!.members.map((m) => m.name).sort()).toEqual([
            "writer",
            "writer2",
            "writer3",
            "writer4",
            "writer5",
          ])

          // tester3 / tester4 likewise
          await Team.addMember("quota-team", {
            name: "tester3",
            sessionID: "ses_t3",
            agent: "flow-test-architect",
            status: "busy",
            prompt: "p",
            model: "test/test",
            planApproval: "none",
          })
          await Team.addMember("quota-team", {
            name: "tester4",
            sessionID: "ses_t4",
            agent: "flow-test-architect",
            status: "busy",
            prompt: "p",
            model: "test/test",
            planApproval: "none",
          })

          for (const n of ["writer", "writer2", "writer3", "writer4", "writer5", "tester3", "tester4"]) {
            await Team.setMemberStatus("quota-team", n, "shutdown")
          }
          await Team.cleanup("quota-team")
        },
      })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  test("a shutdown teammate frees the slot (stale-index path) and the next add succeeds", async () => {
    const dir = await fs.mkdtemp(path.join(import.meta.dir, ".tmp-spawn-err-"))
    try {
      await Instance.provide({
        directory: dir,
        init: async () => Env.set("ANTHROPIC_API_KEY", "test-key"),
        fn: async () => {
          await Team.create({ name: "stale-team", leadSessionID: "ses_lead_stale" })
          await Team.addMember("stale-team", {
            name: "writer",
            sessionID: "ses_writer_stale_1",
            agent: "flow-cadence-writer",
            status: "busy",
            prompt: "p",
            model: "test/test",
            planApproval: "none",
          })
          await Team.setMemberStatus("stale-team", "writer", "shutdown")

          // Re-spawning the same name after shutdown must succeed (slot reuse).
          await Team.addMember("stale-team", {
            name: "writer",
            sessionID: "ses_writer_stale_2",
            agent: "flow-cadence-writer",
            status: "busy",
            prompt: "p",
            model: "test/test",
            planApproval: "none",
          })
          const team = await Team.get("stale-team")
          expect(team!.members.find((m) => m.name === "writer")?.sessionID).toBe("ses_writer_stale_2")

          await Team.setMemberStatus("stale-team", "writer", "shutdown")
          await Team.cleanup("stale-team")
        },
      })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
