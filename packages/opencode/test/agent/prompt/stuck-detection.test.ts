import { test, expect, describe } from "bun:test"
import { readFileSync } from "fs"
import { join } from "path"

const ROOT = join(import.meta.dir, "../../../src/agent/prompt")

function read(rel: string) {
  return readFileSync(join(ROOT, rel), "utf8")
}

const WRITER_DEPLOY_PROMPTS = [
  "flow/cadence-writer.txt",
  "flow/cadence-deploy.txt",
  "flow/evm-writer.txt",
  "flow/evm-deploy.txt",
] as const

describe("stuck-detection brain_search rule — writer/deployer prompts", () => {
  for (const promptPath of WRITER_DEPLOY_PROMPTS) {
    test(`${promptPath} contains stuck-detection section heading`, () => {
      const content = read(promptPath)
      expect(content).toContain("Stuck-detection brain_search rule (MANDATORY)")
    })

    test(`${promptPath} contains repeated-error trigger (anchor phrase)`, () => {
      const content = read(promptPath)
      expect(content).toContain("Same error appears 2 times in a row")
    })

    test(`${promptPath} contains brain_propose closing-loop directive`, () => {
      const content = read(promptPath)
      expect(content).toContain("brain_propose")
    })

    test(`${promptPath} contains ">15 minutes" debug loop trigger`, () => {
      const content = read(promptPath)
      expect(content).toContain("15 minutes")
    })

    test(`${promptPath} stuck-detection section appears after Skills section`, () => {
      const content = read(promptPath)
      const skillsIdx = content.indexOf("Skills")
      const stuckIdx = content.indexOf("Stuck-detection brain_search rule (MANDATORY)")
      expect(skillsIdx).toBeGreaterThan(-1)
      expect(stuckIdx).toBeGreaterThan(skillsIdx)
    })
  }
})

describe("plan.txt Step 0.7 narrowing directive", () => {
  test("plan.txt contains When Step 0.7 validation surfaces uncertainty", () => {
    const plan = read("plan.txt")
    expect(plan).toContain("When Step 0.7 validation surfaces uncertainty")
  })

  test("plan.txt contains re-call brain_search with a NARROWER query", () => {
    const plan = read("plan.txt")
    expect(plan).toContain("re-call brain_search with a NARROWER query")
  })

  test("plan.txt narrowing directive appears within Step 0.7 region", () => {
    const plan = read("plan.txt")
    const step07Idx = plan.indexOf("Step 0.7 — Validate brief against domain knowledge")
    const narrowIdx = plan.indexOf("When Step 0.7 validation surfaces uncertainty")
    const step05Idx = plan.indexOf("Step 0.5 — Confirm understanding before drafting PLAN.md")
    expect(step07Idx).toBeGreaterThan(-1)
    expect(narrowIdx).toBeGreaterThan(step07Idx)
    expect(narrowIdx).toBeLessThan(step05Idx)
  })

  test("plan.txt narrowing directive contains the commit-reveal drill-down example", () => {
    const plan = read("plan.txt")
    expect(plan).toContain("commit-reveal where commit hash includes future beacon value")
  })

  test("plan.txt narrowing directive mentions committing to ## Decided", () => {
    const plan = read("plan.txt")
    expect(plan).toContain("## Decided")
  })
})

describe("team-protocol.txt DONE-gate brain-propose enforcement", () => {
  const PROTOCOL = "flow/_shared/team-protocol.txt"

  test("team-protocol.txt contains Brain-propose pass heading", () => {
    const content = read(PROTOCOL)
    expect(content).toContain("Brain-propose pass")
  })

  test("team-protocol.txt contains BEFORE sending the handoff anchor", () => {
    const content = read(PROTOCOL)
    expect(content).toContain("BEFORE sending the handoff")
  })

  test("team-protocol.txt contains all four bullet triggers", () => {
    const content = read(PROTOCOL)
    expect(content).toContain("hit and solved an unexpected error")
    expect(content).toContain("non-obvious pattern, anti-pattern, or workaround")
    expect(content).toContain("tool/library behaved contrary to its documentation")
    expect(content).toContain("any other finding the next agent would benefit from knowing")
  })

  test("team-protocol.txt contains dual failure mode framing with commit reference", () => {
    const content = read(PROTOCOL)
    expect(content).toContain("dual failure mode")
  })

  test("team-protocol.txt send-handoff step is now numbered 6 and starts with Only AFTER", () => {
    const content = read(PROTOCOL)
    expect(content).toMatch(/6\.\s+Only AFTER/)
  })

  test("team-protocol.txt MANDATORY STOP-GATE now has 6 numbered steps", () => {
    // Extract the stop-gate section between the heading and the paragraph that follows
    const content = read(PROTOCOL)
    const gateStart = content.indexOf("### MANDATORY STOP-GATE before DONE handoff")
    const gateEnd = content.indexOf("\nIf you cannot complete a checklist item", gateStart)
    expect(gateStart).toBeGreaterThan(-1)
    expect(gateEnd).toBeGreaterThan(gateStart)
    const gateSection = content.slice(gateStart, gateEnd)
    // Count lines that begin a numbered step: "^N." pattern
    const stepMatches = gateSection.match(/^\d+\./gm)
    expect(stepMatches).not.toBeNull()
    expect(stepMatches!.length).toBe(6)
  })
})

describe("_shared/halt-on-impossibility.txt final brain_search extension", () => {
  test("halt-on-impossibility.txt contains Before halting: one more brain_search", () => {
    const halt = read("flow/_shared/halt-on-impossibility.txt")
    expect(halt).toContain("Before halting: one more brain_search")
  })

  test("halt-on-impossibility.txt contains mention it in your escalation", () => {
    const halt = read("flow/_shared/halt-on-impossibility.txt")
    expect(halt).toContain("mention it in your escalation")
  })

  test("halt-on-impossibility.txt extension references brain memory id pattern", () => {
    const halt = read("flow/_shared/halt-on-impossibility.txt")
    expect(halt).toContain("brain memory <id> suggests")
  })

  test("halt-on-impossibility.txt extension covers both outcomes (nothing vs workaround)", () => {
    const halt = read("flow/_shared/halt-on-impossibility.txt")
    expect(halt).toContain("Brain returns nothing → your halt is justified")
    expect(halt).toContain("Brain returns a workaround")
  })

  test("halt-on-impossibility.txt extension appears after the existing BLOCKED template", () => {
    const halt = read("flow/_shared/halt-on-impossibility.txt")
    const blockedIdx = halt.indexOf("Status: BLOCKED")
    const beforeHaltIdx = halt.indexOf("Before halting: one more brain_search")
    expect(blockedIdx).toBeGreaterThan(-1)
    expect(beforeHaltIdx).toBeGreaterThan(blockedIdx)
  })
})
