import { test, expect, describe } from "bun:test"
import { readFileSync } from "fs"
import { join } from "path"

const ROOT = join(import.meta.dir, "../../../src/agent/prompt")
const AGENT_SRC = join(ROOT, "../agent.ts")

function read(rel: string) {
  return readFileSync(join(ROOT, rel), "utf8")
}

function readAgentSrc() {
  return readFileSync(AGENT_SRC, "utf8")
}

// ── Shared file content ───────────────────────────────────────────────────────

describe("_shared/cleanup-before-done.txt — file presence and core content", () => {
  const SHARED = "flow/_shared/cleanup-before-done.txt"

  test("shared file exists and contains main heading", () => {
    const content = read(SHARED)
    expect(content).toContain("Cleanup before DONE (MANDATORY)")
  })

  test("shared file contains all four category labels", () => {
    const content = read(SHARED)
    expect(content).toContain("DELIVERABLE")
    expect(content).toContain("PROJECT INFRA")
    expect(content).toContain("DEBUG TEMP")
    expect(content).toContain("RUNTIME DATA")
  })

  test("shared file contains .evm-gateway-db L2 anchor", () => {
    const content = read(SHARED)
    expect(content).toContain(".evm-gateway-db")
  })

  test("shared file contains 71 MB L2 production anchor", () => {
    const content = read(SHARED)
    expect(content).toContain("71 MB")
  })

  test("shared file contains mechanical checklist anchor (git diff --stat --cached)", () => {
    const content = read(SHARED)
    expect(content).toContain("git diff --stat --cached")
  })

  test("shared file contains git status checklist item", () => {
    const content = read(SHARED)
    expect(content).toContain("git status")
  })

  test("shared file mentions force-add documentation requirement", () => {
    const content = read(SHARED)
    expect(content).toContain("git add -f")
  })

  test("shared file mentions gitignore drift audit", () => {
    const content = read(SHARED)
    expect(content).toContain(".gitignore")
  })
})

// ── agent.ts import ───────────────────────────────────────────────────────────

describe("agent.ts — import wire-up", () => {
  test("agent.ts imports PROMPT_FLOW_CLEANUP_BEFORE_DONE", () => {
    const src = readAgentSrc()
    expect(src).toContain('import PROMPT_FLOW_CLEANUP_BEFORE_DONE from "./prompt/flow/_shared/cleanup-before-done.txt"')
  })
})

// ── Writer-class agents (must include cleanup block) ─────────────────────────

const WRITER_AGENTS = [
  "PROMPT_FLOW_CADENCE_WRITER",
  "PROMPT_FLOW_EVM_WRITER",
  "PROMPT_FLOW_TEST_ARCHITECT",
  "PROMPT_FLOW_FRONTEND_DEV",
] as const

describe("writer-class agents include PROMPT_FLOW_CLEANUP_BEFORE_DONE", () => {
  for (const agent of WRITER_AGENTS) {
    test(`${agent} prompt concat includes PROMPT_FLOW_CLEANUP_BEFORE_DONE`, () => {
      const src = readAgentSrc()
      // Match prompt lines that include both the cleanup constant and the agent constant
      const regex = new RegExp(
        `PROMPT_FLOW_CLEANUP_BEFORE_DONE[^\\n]*${agent}|${agent}[^\\n]*PROMPT_FLOW_CLEANUP_BEFORE_DONE`,
      )
      expect(src).toMatch(regex)
    })

    test(`${agent} cleanup block appears between HALT and agent-specific block`, () => {
      const src = readAgentSrc()
      // Find the prompt line for this agent
      const lineMatch = src.match(new RegExp(`[^\n]*PROMPT_FLOW_HALT_ON_IMPOSSIBILITY[^\n]*${agent}[^\n]*`))
      expect(lineMatch).not.toBeNull()
      const line = lineMatch![0]
      const haltIdx = line.indexOf("PROMPT_FLOW_HALT_ON_IMPOSSIBILITY")
      const cleanupIdx = line.indexOf("PROMPT_FLOW_CLEANUP_BEFORE_DONE")
      const agentIdx = line.indexOf(agent)
      expect(haltIdx).toBeGreaterThan(-1)
      expect(cleanupIdx).toBeGreaterThan(haltIdx)
      expect(agentIdx).toBeGreaterThan(cleanupIdx)
    })
  }
})

// ── Deployer agents (must NOT include cleanup block — they get Patch B) ──────

const DEPLOYER_AGENTS = [
  "PROMPT_FLOW_CADENCE_DEPLOY",
  "PROMPT_FLOW_EVM_DEPLOY",
] as const

describe("deployer agents do NOT include PROMPT_FLOW_CLEANUP_BEFORE_DONE", () => {
  for (const agent of DEPLOYER_AGENTS) {
    test(`${agent} prompt concat does NOT include PROMPT_FLOW_CLEANUP_BEFORE_DONE`, () => {
      const src = readAgentSrc()
      const regex = new RegExp(
        `PROMPT_FLOW_CLEANUP_BEFORE_DONE[^\\n]*${agent}|${agent}[^\\n]*PROMPT_FLOW_CLEANUP_BEFORE_DONE`,
      )
      expect(src).not.toMatch(regex)
    })
  }
})

// ── Explorer agents (must NOT include cleanup block — read-only) ──────────────

const EXPLORER_AGENTS = [
  "PROMPT_FLOW_ECONOMIC_EXPLORER",
  "PROMPT_FLOW_STORAGE_EXPLORER",
  "PROMPT_FLOW_CU_EXPLORER",
  "PROMPT_FLOW_CROSS_VM_EXPLORER",
  "PROMPT_FLOW_CODEBASE_EXPLORER",
] as const

describe("explorer agents do NOT include PROMPT_FLOW_CLEANUP_BEFORE_DONE", () => {
  for (const agent of EXPLORER_AGENTS) {
    test(`${agent} prompt does NOT include PROMPT_FLOW_CLEANUP_BEFORE_DONE`, () => {
      const src = readAgentSrc()
      const regex = new RegExp(
        `PROMPT_FLOW_CLEANUP_BEFORE_DONE[^\\n]*${agent}|${agent}[^\\n]*PROMPT_FLOW_CLEANUP_BEFORE_DONE`,
      )
      expect(src).not.toMatch(regex)
    })
  }
})

// ── Auditor agents (must NOT include cleanup block — report-output only) ──────

const AUDITOR_AGENTS = [
  "PROMPT_FLOW_SECURITY_AUDITOR",
  "PROMPT_FLOW_RED_TEAM_AUDITOR",
] as const

describe("auditor agents do NOT include PROMPT_FLOW_CLEANUP_BEFORE_DONE", () => {
  for (const agent of AUDITOR_AGENTS) {
    test(`${agent} prompt does NOT include PROMPT_FLOW_CLEANUP_BEFORE_DONE`, () => {
      const src = readAgentSrc()
      const regex = new RegExp(
        `PROMPT_FLOW_CLEANUP_BEFORE_DONE[^\\n]*${agent}|${agent}[^\\n]*PROMPT_FLOW_CLEANUP_BEFORE_DONE`,
      )
      expect(src).not.toMatch(regex)
    })
  }
})
