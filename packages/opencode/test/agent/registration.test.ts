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

describe("writer config-file allowlist parity", () => {
  // Helper: extract a specific agent block from agent.ts
  function agentBlock(agentName: string): string {
    const src = readAgentSrc()
    // Match from the agent name key to the end of its object (next top-level key at same indent)
    const escaped = agentName.replace(/-/g, "\\-")
    const re = new RegExp(`"${escaped}":\\s*\\{[\\s\\S]*?mode: "subagent",\\s*native: true,\\s*\\},`)
    const match = src.match(re)
    if (!match) throw new Error(`Could not find agent block for "${agentName}" in agent.ts`)
    return match[0]
  }

  // Helper: extract a write/edit/multiedit sub-block from an agent block
  function toolSection(block: string, tool: "write" | "edit" | "multiedit"): string {
    // Match the tool block — must handle nested braces conservatively
    const re = new RegExp(`${tool}:\\s*\\{[^}]*\\}`)
    const match = block.match(re)
    if (!match) throw new Error(`Could not find ${tool} block`)
    return match[0]
  }

  // ── flow-evm-writer: 6 config files ─────────────────────────────────────

  const EVM_WRITER_FILES = [
    "hardhat.config.ts",
    "hardhat.config.js",
    "foundry.toml",
    "package.json",
    "remappings.txt",
    "tsconfig.json",
  ]

  for (const file of EVM_WRITER_FILES) {
    for (const tool of ["write", "edit", "multiedit"] as const) {
      test(`flow-evm-writer ${tool} allows "${file}"`, () => {
        const block = agentBlock("flow-evm-writer")
        const section = toolSection(block, tool)
        expect(section).toContain(`"${file}": "allow"`)
      })
    }
  }

  // ── flow-cadence-writer: flow.json + .gitignore ──────────────────────────

  const CADENCE_WRITER_FILES = ["flow.json", ".gitignore"]

  for (const file of CADENCE_WRITER_FILES) {
    for (const tool of ["write", "edit", "multiedit"] as const) {
      test(`flow-cadence-writer ${tool} allows "${file}"`, () => {
        const block = agentBlock("flow-cadence-writer")
        const section = toolSection(block, tool)
        expect(section).toContain(`"${file}": "allow"`)
      })
    }
  }

  // ── flow-evm-deploy: hardhat.config.ts ───────────────────────────────────

  for (const tool of ["write", "edit", "multiedit"] as const) {
    test(`flow-evm-deploy ${tool} allows "hardhat.config.ts"`, () => {
      const block = agentBlock("flow-evm-deploy")
      const section = toolSection(block, tool)
      expect(section).toContain(`"hardhat.config.ts": "allow"`)
    })
  }

  // ── Source-code boundary: none of the writers gain *.cdc / *.sol / contracts/** ─

  const DENIED_PATTERNS = ["*.cdc", "*.sol", "contracts/**"]

  for (const agentName of ["flow-evm-writer", "flow-cadence-writer", "flow-evm-deploy"]) {
    for (const pattern of DENIED_PATTERNS) {
      test(`${agentName} write/edit/multiedit does NOT allow "${pattern}"`, () => {
        const block = agentBlock(agentName)
        // None of the three tool sections should contain the pattern as an allow
        expect(block).not.toMatch(new RegExp(`"${pattern.replace(/\*/g, "\\*").replace(/\//g, "\\/").replace(/\./g, "\\.")}": "allow"`))
      })
    }
  }

  // ── Lockfiles: not in any writer allowlist ────────────────────────────────

  const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "bun.lockb"]

  for (const agentName of ["flow-evm-writer", "flow-cadence-writer", "flow-evm-deploy"]) {
    for (const lockfile of LOCKFILES) {
      test(`${agentName} does NOT allow "${lockfile}"`, () => {
        const block = agentBlock(agentName)
        expect(block).not.toContain(`"${lockfile}": "allow"`)
      })
    }
  }

  // ── Outcome B integration: WRITER_CONFIG_BASELINE in team/index.ts ───────

  test("team/index.ts defines WRITER_CONFIG_BASELINE with flow-evm-writer entries", () => {
    const src = readTeamSrc()
    expect(src).toContain("WRITER_CONFIG_BASELINE")
    expect(src).toContain('"flow-evm-writer"')
    // Check the 6 files appear in the team source
    for (const file of EVM_WRITER_FILES) {
      expect(src).toContain(`"${file}"`)
    }
  })

  test("team/index.ts WRITER_CONFIG_BASELINE contains flow-cadence-writer", () => {
    const src = readTeamSrc()
    expect(src).toContain('"flow-cadence-writer"')
    for (const file of CADENCE_WRITER_FILES) {
      expect(src).toContain(`"${file}"`)
    }
  })

  test("team/index.ts WRITER_CONFIG_BASELINE contains flow-evm-deploy", () => {
    const src = readTeamSrc()
    expect(src).toContain('"flow-evm-deploy"')
  })

  test("team/index.ts spawnMember pushes baseline-allow rules after story-ownership block", () => {
    const src = readTeamSrc()
    // WRITER_CONFIG_BASELINE lookup must appear in spawnMember context
    expect(src).toContain("WRITER_CONFIG_BASELINE[input.agent.name]")
    // The baseline-allow push must come before story file allow
    const baselineIdx = src.indexOf("WRITER_CONFIG_BASELINE[input.agent.name]")
    const storyGlobIdx = src.indexOf('path.join(".opencode", "plans", "stories", "*.md")')
    expect(baselineIdx).toBeGreaterThan(-1)
    expect(storyGlobIdx).toBeGreaterThan(-1)
    // baseline push should appear before storyGlob
    expect(baselineIdx).toBeLessThan(storyGlobIdx)
  })

  // ── Prompt structural tests: Bash quoting safety in all 4 prompts ─────────

  const WRITER_PROMPTS = [
    { name: "cadence-writer.txt", path: join(PROMPT_ROOT, "flow/cadence-writer.txt") },
    { name: "evm-writer.txt", path: join(PROMPT_ROOT, "flow/evm-writer.txt") },
    { name: "cadence-deploy.txt", path: join(PROMPT_ROOT, "flow/cadence-deploy.txt") },
    { name: "evm-deploy.txt", path: join(PROMPT_ROOT, "flow/evm-deploy.txt") },
  ]

  for (const { name, path: promptPath } of WRITER_PROMPTS) {
    test(`${name} contains "Bash inline-script quoting safety" section`, () => {
      const content = readFileSync(promptPath, "utf8")
      expect(content).toContain("Bash inline-script quoting safety")
    })

    test(`${name} contains the sandbox path scanner warning phrase`, () => {
      const content = readFileSync(promptPath, "utf8")
      expect(content).toContain("the sandbox path scanner can misinterpret an escaped")
    })

    test(`${name} contains bad/good contrast with \\\\\\\\$ and \\\\$`, () => {
      const content = readFileSync(promptPath, "utf8")
      // The bad example contains \\\$ (escaped dollar in double-quoted shell)
      expect(content).toContain("\\\\\\$")
      // The good example contains \$ in single-quoted context
      expect(content).toContain("/__\\$/ ")
    })
  }
})

describe("Commit 2 — flow-openjanus-app-builder registration", () => {
  // ── Prompt file ───────────────────────────────────────────────────────────

  test("openjanus-app-builder.txt exists and is non-trivial (>1000 chars)", () => {
    const p = join(PROMPT_ROOT, "flow/openjanus-app-builder.txt")
    expect(existsSync(p)).toBe(true)
    const content = readFileSync(p, "utf8")
    expect(content.length).toBeGreaterThan(1000)
  })

  test("openjanus-app-builder.txt contains openjanus privacy property language", () => {
    const content = readFileSync(join(PROMPT_ROOT, "flow/openjanus-app-builder.txt"), "utf8")
    expect(content).toContain("amount-per-transfer privacy only")
    expect(content).toContain("full anonymity")  // must appear as a forbidden phrase
    expect(content).toContain("NEVER")
  })

  test("openjanus-app-builder.txt contains Step 0 TEAM_WORKSPACE.md read", () => {
    const content = readFileSync(join(PROMPT_ROOT, "flow/openjanus-app-builder.txt"), "utf8")
    expect(content).toContain("TEAM_WORKSPACE.md")
  })

  test("openjanus-app-builder.txt contains skill loads for openjanus stack", () => {
    const content = readFileSync(join(PROMPT_ROOT, "flow/openjanus-app-builder.txt"), "utf8")
    expect(content).toContain('skill("openjanus-sdk")')
    expect(content).toContain('skill("openjanus-tokens")')
    expect(content).toContain('skill("openjanus-elgamal")')
    expect(content).toContain('skill("openjanus-deploy")')
  })

  test("openjanus-app-builder.txt contains Brain query identity section", () => {
    const content = readFileSync(join(PROMPT_ROOT, "flow/openjanus-app-builder.txt"), "utf8")
    expect(content).toContain("Brain query identity")
    expect(content).toContain("openjanus-app-builder")
  })

  test("openjanus-app-builder.txt contains Stop condition section", () => {
    const content = readFileSync(join(PROMPT_ROOT, "flow/openjanus-app-builder.txt"), "utf8")
    expect(content).toContain("Stop condition")
  })

  // ── agent.ts import ───────────────────────────────────────────────────────

  test("agent.ts imports PROMPT_FLOW_OPENJANUS_APP_BUILDER", () => {
    const src = readAgentSrc()
    expect(src).toContain('import PROMPT_FLOW_OPENJANUS_APP_BUILDER from "./prompt/flow/openjanus-app-builder.txt"')
  })

  // ── agent.ts definition ───────────────────────────────────────────────────

  test('agent.ts defines flow-openjanus-app-builder with name: "flow-openjanus-app-builder"', () => {
    const src = readAgentSrc()
    expect(src).toContain('"flow-openjanus-app-builder"')
    expect(src).toContain('name: "flow-openjanus-app-builder"')
  })

  test("flow-openjanus-app-builder includes all shared blocks in its prompt", () => {
    const src = readAgentSrc()
    const re = /flow-openjanus-app-builder[^}]*PROMPT_FLOW_TEAM_PROTOCOL/s
    expect(src).toMatch(/PROMPT_FLOW_TEAM_PROTOCOL[\s\S]*?PROMPT_FLOW_OPENJANUS_APP_BUILDER|PROMPT_FLOW_OPENJANUS_APP_BUILDER[\s\S]*?PROMPT_FLOW_TEAM_PROTOCOL/)
  })

  test("flow-openjanus-app-builder includes PROMPT_FLOW_HALT_ON_IMPOSSIBILITY in its prompt", () => {
    const src = readAgentSrc()
    // Find the builder block and verify it references the shared halt block
    const re = /PROMPT_FLOW_HALT_ON_IMPOSSIBILITY[^\n]*PROMPT_FLOW_OPENJANUS_APP_BUILDER|PROMPT_FLOW_OPENJANUS_APP_BUILDER[\s\S]*?PROMPT_FLOW_HALT_ON_IMPOSSIBILITY/
    expect(src).toMatch(re)
  })

  // ── team/index.ts: ALLOWED_NAMES ──────────────────────────────────────────

  test("ALLOWED_NAMES contains flow-openjanus-app-builder with 3 slots", () => {
    const src = readTeamSrc()
    expect(src).toContain('"flow-openjanus-app-builder"')
    expect(src).toContain('"openjanus"')
    expect(src).toContain('"openjanus2"')
    expect(src).toContain('"openjanus3"')
  })

  // ── team/index.ts: OUTPUT_RESTRICTED_AGENTS ───────────────────────────────

  test("OUTPUT_RESTRICTED_AGENTS contains flow-openjanus-app-builder", () => {
    const src = readTeamSrc()
    const restrictedSection = src.match(/const OUTPUT_RESTRICTED_AGENTS = new Set\(\[([\s\S]*?)\]\)/)
    expect(restrictedSection).toBeTruthy()
    expect(restrictedSection![1]).toContain('"flow-openjanus-app-builder"')
  })

  // ── agent.ts orchestrator team_spawn allowlist ────────────────────────────

  test("orchestrator team_spawn allowlist contains flow-openjanus-app-builder", () => {
    const src = readAgentSrc()
    expect(src).toContain('"flow-openjanus-app-builder": "allow"')
  })
})

describe("Commit 3 — openjanus skills wired into 4 existing roles", () => {
  function readPrompt(name: string) {
    return readFileSync(join(PROMPT_ROOT, `flow/${name}`), "utf8")
  }

  // ── cadence-writer.txt ────────────────────────────────────────────────────

  test("cadence-writer.txt contains openjanus-tokens conditional load", () => {
    const content = readPrompt("cadence-writer.txt")
    expect(content).toContain('skill("openjanus-tokens")')
  })

  test("cadence-writer.txt references creating-custom-instances.md", () => {
    const content = readPrompt("cadence-writer.txt")
    expect(content).toContain("creating-custom-instances.md")
  })

  test("cadence-writer.txt openjanus block is gated on context (conditional)", () => {
    const content = readPrompt("cadence-writer.txt")
    expect(content).toContain("If the task touches openjanus contracts")
  })

  // ── evm-writer.txt ────────────────────────────────────────────────────────

  test("evm-writer.txt contains openjanus-primitives conditional load", () => {
    const content = readPrompt("evm-writer.txt")
    expect(content).toContain('skill("openjanus-primitives")')
  })

  test("evm-writer.txt references groth16.md", () => {
    const content = readPrompt("evm-writer.txt")
    expect(content).toContain("docs/primitives/groth16.md")
  })

  test("evm-writer.txt references pi-b-fp2-swap.md", () => {
    const content = readPrompt("evm-writer.txt")
    expect(content).toContain("docs/gotchas/pi-b-fp2-swap.md")
  })

  test("evm-writer.txt openjanus block is gated on context (Groth16)", () => {
    const content = readPrompt("evm-writer.txt")
    expect(content).toContain("If the task involves Groth16 verifier deployment")
  })

  // ── cadence-deploy.txt ────────────────────────────────────────────────────

  test("cadence-deploy.txt contains openjanus-deploy conditional load", () => {
    const content = readPrompt("cadence-deploy.txt")
    expect(content).toContain('skill("openjanus-deploy")')
  })

  test("cadence-deploy.txt references canonical-addresses.md", () => {
    const content = readPrompt("cadence-deploy.txt")
    expect(content).toContain("docs/deployments/canonical-addresses.md")
  })

  test("cadence-deploy.txt references deploying-wrapper-instance.md", () => {
    const content = readPrompt("cadence-deploy.txt")
    expect(content).toContain("docs/patterns/deploying-wrapper-instance.md")
  })

  test("cadence-deploy.txt openjanus block is gated on context (deploying instances)", () => {
    const content = readPrompt("cadence-deploy.txt")
    expect(content).toContain("If deploying openjanus instances")
  })

  // ── security-auditor.txt ──────────────────────────────────────────────────

  test("security-auditor.txt contains openjanus-elgamal conditional load", () => {
    const content = readPrompt("security-auditor.txt")
    expect(content).toContain('skill("openjanus-elgamal")')
  })

  test("security-auditor.txt contains openjanus-primitives conditional load", () => {
    const content = readPrompt("security-auditor.txt")
    expect(content).toContain('skill("openjanus-primitives")')
  })

  test("security-auditor.txt references pedersen.md (Pedersen non-homomorphism)", () => {
    const content = readPrompt("security-auditor.txt")
    expect(content).toContain("docs/primitives/pedersen.md")
  })

  test("security-auditor.txt references pi-b-fp2-swap.md", () => {
    const content = readPrompt("security-auditor.txt")
    expect(content).toContain("docs/gotchas/pi-b-fp2-swap.md")
  })

  test("security-auditor.txt openjanus block is gated on context (auditing privacy stack)", () => {
    const content = readPrompt("security-auditor.txt")
    expect(content).toContain("If auditing the openjanus privacy stack")
  })

  // ── decision-tree fallback present in all four prompts ────────────────────

  for (const name of ["cadence-writer.txt", "evm-writer.txt", "cadence-deploy.txt", "security-auditor.txt"]) {
    test(`${name} contains decision-tree fallback (which-primitive.md)`, () => {
      const content = readPrompt(name)
      expect(content).toContain("docs/decision-trees/which-primitive.md")
    })
  }
})
