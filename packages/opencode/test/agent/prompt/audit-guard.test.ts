import { test, expect, describe } from "bun:test"
import { readFileSync } from "fs"
import { join } from "path"

const ROOT = join(import.meta.dir, "../../../src/agent/prompt")

function read(rel: string) {
  return readFileSync(join(ROOT, rel), "utf8")
}

describe("audit-guard structural tests", () => {
  // ── plan.txt ──────────────────────────────────────────────────────────────

  test("plan.txt contains Step 0.7 heading", () => {
    const plan = read("plan.txt")
    expect(plan).toContain("Step 0.7 — Validate brief against domain knowledge")
  })

  test("plan.txt contains INTENT claims and MECHANISM claims framing", () => {
    const plan = read("plan.txt")
    expect(plan).toContain("Intent claims")
    expect(plan).toContain("Mechanism claims")
  })

  test("plan.txt contains Validation checklist heading", () => {
    const plan = read("plan.txt")
    expect(plan).toContain("Validation checklist")
  })

  test("plan.txt checklist mentions all 6 required items", () => {
    const plan = read("plan.txt")
    expect(plan).toContain("Cryptographic constructions")
    expect(plan).toContain("Timing constraints")
    expect(plan).toContain("System contract availability")
    expect(plan).toContain("Access control")
    expect(plan).toContain("Test framework limitations")
    expect(plan).toContain("Environment version drift")
  })

  test("plan.txt mentions v2.17.1 in Step 0.7 context", () => {
    const plan = read("plan.txt")
    expect(plan).toContain("v2.17.1")
  })

  // ── halt-on-impossibility.txt ─────────────────────────────────────────────

  test("_shared/halt-on-impossibility.txt exists and contains required content", () => {
    const halt = read("flow/_shared/halt-on-impossibility.txt")
    expect(halt).toContain("Status: BLOCKED")
    expect(halt).toContain("Reason: brief contradicts domain knowledge")
  })

  // ── agent.ts — flow worker coverage ───────────────────────────────────────

  const AGENT_SRC = join(ROOT, "../agent.ts")

  function readAgentSrc() {
    return readFileSync(AGENT_SRC, "utf8")
  }

  const FLOW_WORKERS = [
    "PROMPT_FLOW_WORKSPACE_SETUP",
    "PROMPT_FLOW_CADENCE_WRITER",
    "PROMPT_FLOW_SECURITY_AUDITOR",
    "PROMPT_FLOW_RED_TEAM_AUDITOR",
    "PROMPT_FLOW_TEST_ARCHITECT",
    "PROMPT_FLOW_CADENCE_DEPLOY",
    "PROMPT_FLOW_CROSS_VM_BRIDGE",
    "PROMPT_FLOW_CU_PROFILER",
    "PROMPT_FLOW_ECONOMIC_DESIGNER",
    "PROMPT_FLOW_STORAGE_ARCHITECT",
    "PROMPT_FLOW_FRONTEND_DEV",
  ]

  test("all 11 flow worker agents include PROMPT_FLOW_HALT_ON_IMPOSSIBILITY in their prompt", () => {
    const src = readAgentSrc()
    for (const worker of FLOW_WORKERS) {
      // Each worker prompt line should have both the worker constant and the halt guard
      const regex = new RegExp(
        `PROMPT_FLOW_HALT_ON_IMPOSSIBILITY[^\\n]*${worker}|${worker}[^\\n]*PROMPT_FLOW_HALT_ON_IMPOSSIBILITY`,
      )
      expect(src).toMatch(regex)
    }
  })

  test("PROMPT_FLOW_HALT_ON_IMPOSSIBILITY is imported in agent.ts", () => {
    const src = readAgentSrc()
    expect(src).toContain('import PROMPT_FLOW_HALT_ON_IMPOSSIBILITY from "./prompt/flow/_shared/halt-on-impossibility.txt"')
  })

  // ── agent.ts — explorer agents must NOT have the halt guard ───────────────

  const FLOW_EXPLORERS = [
    "PROMPT_FLOW_ECONOMIC_EXPLORER",
    "PROMPT_FLOW_STORAGE_EXPLORER",
    "PROMPT_FLOW_CU_EXPLORER",
    "PROMPT_FLOW_CROSS_VM_EXPLORER",
    "PROMPT_FLOW_CODEBASE_EXPLORER",
  ]

  test("explorer agents do NOT include PROMPT_FLOW_HALT_ON_IMPOSSIBILITY in their prompt", () => {
    const src = readAgentSrc()
    for (const explorer of FLOW_EXPLORERS) {
      // The explorer prompt line should NOT contain the halt guard alongside it
      const regex = new RegExp(
        `PROMPT_FLOW_HALT_ON_IMPOSSIBILITY[^\\n]*${explorer}|${explorer}[^\\n]*PROMPT_FLOW_HALT_ON_IMPOSSIBILITY`,
      )
      expect(src).not.toMatch(regex)
    }
  })

  // ── orchestrator.txt ──────────────────────────────────────────────────────

  test("orchestrator.txt contains both BLOCKED reason flavors", () => {
    const orch = read("orchestrator.txt")
    expect(orch).toContain("Reason: brief contradicts domain knowledge")
    expect(orch).toContain("Reason: technical failure")
  })

  test("orchestrator.txt contains the Distinguishing BLOCKED reasons section", () => {
    const orch = read("orchestrator.txt")
    expect(orch).toContain("Distinguishing BLOCKED reasons")
  })

  // ── Patch B — Registry validation in plan.txt ─────────────────────────────

  test("plan.txt contains Registry validation heading", () => {
    const plan = read("plan.txt")
    expect(plan).toContain("Registry validation — after drafting PLAN.md")
  })

  test("plan.txt mentions flow-evm-writer in canonical agent list", () => {
    const plan = read("plan.txt")
    expect(plan).toContain("flow-evm-writer")
  })

  test("plan.txt mentions flow-evm-deploy in canonical agent list", () => {
    const plan = read("plan.txt")
    expect(plan).toContain("flow-evm-deploy")
  })

  test("plan.txt contains HALT directive in registry validation", () => {
    const plan = read("plan.txt")
    expect(plan).toContain("HALT. Do not call `plan_exit`")
  })

  test("plan.txt contains question tool call directive for registry mismatch", () => {
    const plan = read("plan.txt")
    expect(plan).toContain("question")
    // Verify the question tool call is in the registry validation context
    const idx = plan.indexOf("Registry validation — after drafting PLAN.md")
    const section = plan.slice(idx, idx + 2000)
    expect(section).toContain("question")
  })

  // ── Patch C — Spawning failure escalation in orchestrator.txt ────────────

  test("orchestrator.txt contains Spawning failure escalation section", () => {
    const orch = read("orchestrator.txt")
    expect(orch).toContain("Spawning failure escalation (MANDATORY)")
  })

  test("orchestrator.txt mentions Unknown agent type failure mode", () => {
    const orch = read("orchestrator.txt")
    expect(orch).toContain("Unknown agent type")
  })

  test("orchestrator.txt mentions Authorization denied failure mode", () => {
    const orch = read("orchestrator.txt")
    expect(orch).toContain("Authorization denied")
  })

  test("orchestrator.txt mentions Resource exhaustion failure mode", () => {
    const orch = read("orchestrator.txt")
    expect(orch).toContain("Resource exhaustion")
  })

  test("orchestrator.txt contains do NOT improvise the work yourself directive", () => {
    const orch = read("orchestrator.txt")
    expect(orch).toContain("do NOT improvise the work yourself")
  })
})
