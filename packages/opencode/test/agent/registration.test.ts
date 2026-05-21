import { test, expect, describe } from "bun:test"
import { readFileSync, existsSync } from "fs"
import { join } from "path"

const PROMPT_ROOT = join(import.meta.dir, "../../src/agent/prompt")
const AGENT_SRC = join(import.meta.dir, "../../src/agent/agent.ts")
const TEAM_SRC = join(import.meta.dir, "../../src/team/index.ts")

function readAgentSrc() {
  return readFileSync(AGENT_SRC, "utf8")
}

function readTeamSrc() {
  return readFileSync(TEAM_SRC, "utf8")
}

describe("Patch A — flow-evm-writer and flow-evm-deploy registration", () => {
  // ── A.1: Prompt files exist and are non-trivial ───────────────────────────

  test("evm-writer.txt exists and is non-trivial (>1000 chars)", () => {
    const p = join(PROMPT_ROOT, "flow/evm-writer.txt")
    expect(existsSync(p)).toBe(true)
    const content = readFileSync(p, "utf8")
    expect(content.length).toBeGreaterThan(1000)
  })

  test("evm-deploy.txt exists and is non-trivial (>1000 chars)", () => {
    const p = join(PROMPT_ROOT, "flow/evm-deploy.txt")
    expect(existsSync(p)).toBe(true)
    const content = readFileSync(p, "utf8")
    expect(content.length).toBeGreaterThan(1000)
  })

  // ── A.1: Required section headings in evm-writer.txt ─────────────────────

  test("evm-writer.txt contains Self-verification heading", () => {
    const content = readFileSync(join(PROMPT_ROOT, "flow/evm-writer.txt"), "utf8")
    expect(content).toContain("Self-verification before reporting DONE")
  })

  test("evm-writer.txt contains halt-on-impossibility heading", () => {
    const content = readFileSync(join(PROMPT_ROOT, "flow/evm-writer.txt"), "utf8")
    expect(content).toContain("halt-on-impossibility")
  })

  test("evm-writer.txt contains Constraints heading", () => {
    const content = readFileSync(join(PROMPT_ROOT, "flow/evm-writer.txt"), "utf8")
    expect(content).toContain("Constraints")
  })

  test("evm-writer.txt contains Brain query identity section", () => {
    const content = readFileSync(join(PROMPT_ROOT, "flow/evm-writer.txt"), "utf8")
    expect(content).toContain("Brain query identity")
  })

  // ── A.1: Required section headings in evm-deploy.txt ─────────────────────

  test("evm-deploy.txt contains Post-deploy verification section", () => {
    const content = readFileSync(join(PROMPT_ROOT, "flow/evm-deploy.txt"), "utf8")
    expect(content).toContain("Post-deploy verification")
  })

  test("evm-deploy.txt contains Output format section", () => {
    const content = readFileSync(join(PROMPT_ROOT, "flow/evm-deploy.txt"), "utf8")
    expect(content).toContain("Output format")
  })

  test("evm-deploy.txt contains Constraints heading", () => {
    const content = readFileSync(join(PROMPT_ROOT, "flow/evm-deploy.txt"), "utf8")
    expect(content).toContain("Constraints")
  })

  test("evm-deploy.txt contains Brain query identity section", () => {
    const content = readFileSync(join(PROMPT_ROOT, "flow/evm-deploy.txt"), "utf8")
    expect(content).toContain("Brain query identity")
  })

  // ── A.2: agent.ts imports ─────────────────────────────────────────────────

  test("agent.ts imports PROMPT_FLOW_EVM_WRITER", () => {
    const src = readAgentSrc()
    expect(src).toContain('import PROMPT_FLOW_EVM_WRITER from "./prompt/flow/evm-writer.txt"')
  })

  test("agent.ts imports PROMPT_FLOW_EVM_DEPLOY", () => {
    const src = readAgentSrc()
    expect(src).toContain('import PROMPT_FLOW_EVM_DEPLOY from "./prompt/flow/evm-deploy.txt"')
  })

  // ── A.3: Agent definitions in agent.ts ────────────────────────────────────

  test('agent.ts defines flow-evm-writer agent with name: "flow-evm-writer"', () => {
    const src = readAgentSrc()
    expect(src).toContain('"flow-evm-writer"')
    expect(src).toContain('name: "flow-evm-writer"')
  })

  test('agent.ts defines flow-evm-deploy agent with name: "flow-evm-deploy"', () => {
    const src = readAgentSrc()
    expect(src).toContain('"flow-evm-deploy"')
    expect(src).toContain('name: "flow-evm-deploy"')
  })

  test("flow-evm-writer includes PROMPT_FLOW_HALT_ON_IMPOSSIBILITY in its prompt", () => {
    const src = readAgentSrc()
    const regex = /PROMPT_FLOW_HALT_ON_IMPOSSIBILITY[^\n]*PROMPT_FLOW_EVM_WRITER|PROMPT_FLOW_EVM_WRITER[^\n]*PROMPT_FLOW_HALT_ON_IMPOSSIBILITY/
    expect(src).toMatch(regex)
  })

  test("flow-evm-deploy includes PROMPT_FLOW_HALT_ON_IMPOSSIBILITY in its prompt", () => {
    const src = readAgentSrc()
    const regex = /PROMPT_FLOW_HALT_ON_IMPOSSIBILITY[^\n]*PROMPT_FLOW_EVM_DEPLOY|PROMPT_FLOW_EVM_DEPLOY[^\n]*PROMPT_FLOW_HALT_ON_IMPOSSIBILITY/
    expect(src).toMatch(regex)
  })

  // ── A.4: Orchestrator team_spawn allowlist ────────────────────────────────

  test("orchestrator team_spawn allowlist contains flow-evm-writer", () => {
    const src = readAgentSrc()
    // Look for the team_spawn block which contains the allowlist
    expect(src).toContain('"flow-evm-writer": "allow"')
  })

  test("orchestrator team_spawn allowlist contains flow-evm-deploy", () => {
    const src = readAgentSrc()
    expect(src).toContain('"flow-evm-deploy": "allow"')
  })

  // ── A.5: ALLOWED_NAMES in team/index.ts ──────────────────────────────────

  test("ALLOWED_NAMES contains flow-evm-writer with 4 slots", () => {
    const src = readTeamSrc()
    expect(src).toContain('"flow-evm-writer"')
    expect(src).toContain('"evm-writer"')
    expect(src).toContain('"evm-writer2"')
    expect(src).toContain('"evm-writer3"')
    expect(src).toContain('"evm-writer4"')
  })

  test("ALLOWED_NAMES contains flow-evm-deploy with evm-deployer slot", () => {
    const src = readTeamSrc()
    expect(src).toContain('"flow-evm-deploy"')
    expect(src).toContain('"evm-deployer"')
  })

  // ── A.6: OUTPUT_RESTRICTED_AGENTS in team/index.ts ───────────────────────

  test("OUTPUT_RESTRICTED_AGENTS contains flow-evm-writer", () => {
    const src = readTeamSrc()
    // Verify the Set contains the new agents
    const restrictedSection = src.match(/const OUTPUT_RESTRICTED_AGENTS = new Set\(\[([\s\S]*?)\]\)/)
    expect(restrictedSection).toBeTruthy()
    expect(restrictedSection![1]).toContain('"flow-evm-writer"')
  })

  test("OUTPUT_RESTRICTED_AGENTS contains flow-evm-deploy", () => {
    const src = readTeamSrc()
    const restrictedSection = src.match(/const OUTPUT_RESTRICTED_AGENTS = new Set\(\[([\s\S]*?)\]\)/)
    expect(restrictedSection).toBeTruthy()
    expect(restrictedSection![1]).toContain('"flow-evm-deploy"')
  })

  // ── A.8: Writer vs deploy bash whitelist separation ───────────────────────

  test("flow-evm-writer bash whitelist contains npx hardhat", () => {
    const src = readAgentSrc()
    // Find the evm-writer block and check its bash whitelist
    const writerBlock = src.match(/"flow-evm-writer":\s*\{[\s\S]*?"flow-evm-deploy"/)
    expect(writerBlock).toBeTruthy()
    const block = writerBlock![0]
    expect(block).toContain('"npx hardhat *"')
  })

  test("flow-evm-writer bash whitelist contains circom", () => {
    const src = readAgentSrc()
    const writerBlock = src.match(/"flow-evm-writer":\s*\{[\s\S]*?"flow-evm-deploy"/)
    expect(writerBlock).toBeTruthy()
    const block = writerBlock![0]
    expect(block).toContain('"circom *"')
  })

  test("flow-evm-deploy bash whitelist does NOT contain circom", () => {
    const src = readAgentSrc()
    // Extract just the evm-deploy block (between "flow-evm-deploy" and "flow-cu-profiler")
    const deployBlock = src.match(/"flow-evm-deploy":\s*\{[\s\S]*?"flow-cu-profiler"/)
    expect(deployBlock).toBeTruthy()
    const block = deployBlock![0]
    expect(block).not.toContain('"circom *"')
    expect(block).not.toContain('"snarkjs *"')
  })
})

describe("Patch C — orchestrator write/edit restriction and spawn failure escalation", () => {
  function readAgentSrc() {
    return readFileSync(AGENT_SRC, "utf8")
  }

  // ── C.1: agent.ts orchestrator permission deny-defaults ──────────────────

  test("orchestrator write block has deny-default", () => {
    const src = readAgentSrc()
    // The orchestrator write block should start with "*": "deny"
    // Find the orchestrator block and check for deny
    const orchBlock = src.match(/orchestrator:\s*\{[\s\S]*?mode: "primary",\s*native: true,\s*\},/)
    expect(orchBlock).toBeTruthy()
    const block = orchBlock![0]
    // Check write deny
    expect(block).toContain('"*": "deny"')
    // And the write key should be present before edit
    const writeIdx = block.indexOf('write:')
    const editIdx = block.indexOf('edit:')
    expect(writeIdx).toBeGreaterThan(-1)
    expect(editIdx).toBeGreaterThan(-1)
  })

  test("orchestrator write block allows .opencode/TEAM_WORKSPACE.md", () => {
    const src = readAgentSrc()
    expect(src).toContain('".opencode", "TEAM_WORKSPACE.md"')
  })

  test("orchestrator write/edit block does NOT allow .opencode/.verification-locks/* (Layer 3b: hard-blocked)", () => {
    const src = readAgentSrc()
    // .verification-locks/ was intentionally removed from write/edit/multiedit in fix(verify).
    // update_plan writes locks via direct fs calls that bypass the permission system entirely;
    // no legitimate orchestrator path should touch lock files via Write/Edit.
    const verificationLockAllowPattern = /\.verification-locks.*["'`]:\s*["'`]allow["'`]/
    expect(verificationLockAllowPattern.test(src)).toBe(false)
  })

  test("orchestrator multiedit block has deny-default", () => {
    const src = readAgentSrc()
    // multiedit: { "*": "deny", ... }
    expect(src).toContain('multiedit:')
    // Check that multiedit block has deny (the orchestrator block has this)
    const orchBlock = src.match(/orchestrator:\s*\{[\s\S]*?mode: "primary",\s*native: true,\s*\},/)
    expect(orchBlock).toBeTruthy()
    const block = orchBlock![0]
    const multieditSection = block.match(/multiedit:\s*\{[\s\S]*?\}/)
    expect(multieditSection).toBeTruthy()
    expect(multieditSection![0]).toContain('"deny"')
  })

  // ── C.2: orchestrator.txt spawning failure escalation ────────────────────

  test("orchestrator.txt contains Spawning failure escalation section", () => {
    const content = readFileSync(join(PROMPT_ROOT, "orchestrator.txt"), "utf8")
    expect(content).toContain("Spawning failure escalation (MANDATORY)")
  })

  test("orchestrator.txt mentions all three failure modes", () => {
    const content = readFileSync(join(PROMPT_ROOT, "orchestrator.txt"), "utf8")
    expect(content).toContain("Unknown agent type")
    expect(content).toContain("Authorization denied")
    expect(content).toContain("Resource exhaustion")
  })

  test("orchestrator.txt forbids improvising the writer's work", () => {
    const content = readFileSync(join(PROMPT_ROOT, "orchestrator.txt"), "utf8")
    expect(content).toContain("do NOT improvise the work yourself")
  })
})

describe("orchestrator project-root config allowlist", () => {
  function readAgentSrc() {
    return readFileSync(AGENT_SRC, "utf8")
  }

  // Helper: extract the orchestrator permission block from agent.ts
  function orchBlock() {
    const src = readAgentSrc()
    const match = src.match(/orchestrator:\s*\{[\s\S]*?mode: "primary",\s*native: true,\s*\},/)
    if (!match) throw new Error("Could not find orchestrator block in agent.ts")
    return match[0]
  }

  const CONFIG_FILES = [
    "flow.json",
    ".gitignore",
    "hardhat.config.ts",
    "hardhat.config.js",
    "package.json",
    "README.md",
  ]

  // ── 1: Each config file is allowed in write, edit, AND multiedit ─────────

  for (const file of CONFIG_FILES) {
    test(`write allows "${file}"`, () => {
      const block = orchBlock()
      const writeSection = block.match(/write:\s*\{[\s\S]*?\},/)
      expect(writeSection).toBeTruthy()
      expect(writeSection![0]).toContain(`"${file}": "allow"`)
    })

    test(`edit allows "${file}"`, () => {
      const block = orchBlock()
      const editSection = block.match(/edit:\s*\{[\s\S]*?\},/)
      expect(editSection).toBeTruthy()
      expect(editSection![0]).toContain(`"${file}": "allow"`)
    })

    test(`multiedit allows "${file}"`, () => {
      const block = orchBlock()
      const multieditSection = block.match(/multiedit:\s*\{[\s\S]*?\},/)
      expect(multieditSection).toBeTruthy()
      expect(multieditSection![0]).toContain(`"${file}": "allow"`)
    })
  }

  // ── 2 & 3: Source code patterns are NOT in any allow list ────────────────

  for (const tool of ["write", "edit", "multiedit"]) {
    test(`${tool} block does NOT contain "*.cdc" allow`, () => {
      const block = orchBlock()
      const toolSection = block.match(new RegExp(`${tool}:\\s*\\{[\\s\\S]*?\\},`))
      expect(toolSection).toBeTruthy()
      expect(toolSection![0]).not.toMatch(/".*\*\.cdc.*":\s*"allow"/)
    })

    test(`${tool} block does NOT contain "*.sol" allow`, () => {
      const block = orchBlock()
      const toolSection = block.match(new RegExp(`${tool}:\\s*\\{[\\s\\S]*?\\},`))
      expect(toolSection).toBeTruthy()
      expect(toolSection![0]).not.toMatch(/".*\*\.sol.*":\s*"allow"/)
    })
  }

  // ── 4: Lockfiles are NOT in any allow list ────────────────────────────────

  const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "bun.lockb"]

  for (const lockfile of LOCKFILES) {
    test(`orchestrator write/edit/multiedit does NOT allow "${lockfile}"`, () => {
      const block = orchBlock()
      // Check none of the three tool blocks allow lockfiles
      expect(block).not.toContain(`"${lockfile}": "allow"`)
    })
  }

  // ── 5: Subdirectory paths fall through to deny-default ───────────────────

  test("orchestrator write block contains no contracts/** or cadence/** pattern allow", () => {
    const block = orchBlock()
    const writeSection = block.match(/write:\s*\{[\s\S]*?\},/)
    expect(writeSection).toBeTruthy()
    expect(writeSection![0]).not.toMatch(/"contracts\/[\s\S]*?":\s*"allow"/)
    expect(writeSection![0]).not.toMatch(/"cadence\/[\s\S]*?":\s*"allow"/)
  })

  // ── 6: Deny-default "*": "deny" present in all three blocks ─────────────

  test("orchestrator write block has deny-default", () => {
    const block = orchBlock()
    const writeSection = block.match(/write:\s*\{[\s\S]*?\},/)
    expect(writeSection).toBeTruthy()
    expect(writeSection![0]).toContain('"*": "deny"')
  })

  test("orchestrator edit block has deny-default", () => {
    const block = orchBlock()
    const editSection = block.match(/edit:\s*\{[\s\S]*?\},/)
    expect(editSection).toBeTruthy()
    expect(editSection![0]).toContain('"*": "deny"')
  })

  test("orchestrator multiedit block has deny-default", () => {
    const block = orchBlock()
    const multieditSection = block.match(/multiedit:\s*\{[\s\S]*?\},/)
    expect(multieditSection).toBeTruthy()
    expect(multieditSection![0]).toContain('"*": "deny"')
  })

  // ── 7-9: orchestrator.txt documents the new boundary ─────────────────────

  test("orchestrator.txt mentions flow.json as a writable config file", () => {
    const content = readFileSync(join(PROMPT_ROOT, "orchestrator.txt"), "utf8")
    expect(content).toContain("flow.json")
  })

  test('orchestrator.txt contains "you coordinate, you do not implement"', () => {
    const content = readFileSync(join(PROMPT_ROOT, "orchestrator.txt"), "utf8")
    expect(content).toContain("you coordinate, you do not implement")
  })

  test("orchestrator.txt states that *.cdc and *.sol source remains writer territory", () => {
    const content = readFileSync(join(PROMPT_ROOT, "orchestrator.txt"), "utf8")
    // Both source types must be mentioned as writer-only
    expect(content).toMatch(/\*\.cdc.*writer|writer.*\*\.cdc/s)
    expect(content).toMatch(/\*\.sol.*writer|writer.*\*\.sol/s)
  })
})
