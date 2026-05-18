/**
 * Unit tests for plan.ts verification-timeout resolution.
 *
 * All assertions are deterministic — no model calls, no filesystem I/O.
 */
import { describe, expect, test } from "bun:test"
import { resolveVerificationTimeoutMs } from "../../src/tool/plan"
import { promises as fs } from "fs"
import path from "path"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function storyWith(opts: { cmd?: string; timeout?: number }): string {
  const timeoutLine = opts.timeout !== undefined ? `\nTimeout: ${opts.timeout}` : ""
  const cmdLine = opts.cmd !== undefined ? `\nCommand: ${opts.cmd}` : ""
  return `# T01 — test story

## Checklist
- [ ] do the thing

## Output files
- some/file.cdc

## Verification${cmdLine}${timeoutLine}

## Notes
`
}

// ---------------------------------------------------------------------------
// resolveVerificationTimeoutMs — timeout resolution
// ---------------------------------------------------------------------------

describe("resolveVerificationTimeoutMs", () => {
  test("returns 300_000 when story content is empty", () => {
    expect(resolveVerificationTimeoutMs("")).toBe(300_000)
  })

  test("returns 300_000 when no Verification section is present", () => {
    const story = "# T01\n\n## Checklist\n- [ ] item\n"
    expect(resolveVerificationTimeoutMs(story)).toBe(300_000)
  })

  test("returns 300_000 when Timeout field is absent and Command has no slow-boot keyword", () => {
    const s = storyWith({ cmd: "flow test cadence/tests/Foo_test.cdc" })
    expect(resolveVerificationTimeoutMs(s)).toBe(300_000)
  })

  test("explicit Timeout: 60 returns 60_000 (explicit always wins)", () => {
    const s = storyWith({ cmd: "flow test cadence/tests/Foo_test.cdc", timeout: 60 })
    expect(resolveVerificationTimeoutMs(s)).toBe(60_000)
  })

  test("explicit Timeout: 300 returns 300_000", () => {
    const s = storyWith({ cmd: "flow test cadence/tests/Foo_test.cdc", timeout: 300 })
    expect(resolveVerificationTimeoutMs(s)).toBe(300_000)
  })

  test("explicit Timeout: 900 returns 900_000", () => {
    const s = storyWith({ cmd: "flow test cadence/tests/Foo_test.cdc", timeout: 900 })
    expect(resolveVerificationTimeoutMs(s)).toBe(900_000)
  })

  test("Command containing 'flow emulator' with no Timeout returns >= 600_000", () => {
    const s = storyWith({ cmd: "flow emulator start && curl http://localhost:8080/readyz" })
    expect(resolveVerificationTimeoutMs(s)).toBeGreaterThanOrEqual(600_000)
  })

  test("Command containing 'hardhat compile' returns >= 600_000", () => {
    const s = storyWith({ cmd: "npx hardhat compile && echo ok" })
    expect(resolveVerificationTimeoutMs(s)).toBeGreaterThanOrEqual(600_000)
  })

  test("Command containing 'hardhat' keyword alone returns >= 600_000", () => {
    const s = storyWith({ cmd: "cd contracts && hardhat test" })
    expect(resolveVerificationTimeoutMs(s)).toBeGreaterThanOrEqual(600_000)
  })

  test("Command containing 'npm install' returns >= 600_000", () => {
    const s = storyWith({ cmd: "npm install && npm run build" })
    expect(resolveVerificationTimeoutMs(s)).toBeGreaterThanOrEqual(600_000)
  })

  test("Command containing 'circom' returns >= 600_000", () => {
    const s = storyWith({ cmd: "circom circuit.circom --r1cs --wasm && snarkjs groth16 setup" })
    expect(resolveVerificationTimeoutMs(s)).toBeGreaterThanOrEqual(600_000)
  })

  test("Command containing 'forge' returns >= 600_000", () => {
    const s = storyWith({ cmd: "forge build && forge test" })
    expect(resolveVerificationTimeoutMs(s)).toBeGreaterThanOrEqual(600_000)
  })

  test("slow-boot keyword + explicit Timeout: 100 returns 100_000 (explicit beats heuristic)", () => {
    const s = storyWith({ cmd: "flow emulator start && curl http://localhost:8080/readyz", timeout: 100 })
    expect(resolveVerificationTimeoutMs(s)).toBe(100_000)
  })

  test("slow-boot keyword + explicit Timeout: 30 returns 30_000 (even smaller explicit wins)", () => {
    const s = storyWith({ cmd: "hardhat compile", timeout: 30 })
    expect(resolveVerificationTimeoutMs(s)).toBe(30_000)
  })
})

// ---------------------------------------------------------------------------
// Prompt content assertions
// ---------------------------------------------------------------------------

const PROMPT_DIR = path.resolve(__dirname, "../../src/agent/prompt")
const ORCHESTRATOR_PATH = path.join(PROMPT_DIR, "orchestrator.txt")
const SELF_VERIFICATION_PATH = path.join(PROMPT_DIR, "flow/_shared/self-verification.txt")
const FLOW_DIR = path.join(PROMPT_DIR, "flow")

const WORKER_PROMPTS = [
  "workspace-setup.txt",
  "cadence-writer.txt",
  "cadence-deploy.txt",
  "test-architect.txt",
  "security-auditor.txt",
  "red-team-auditor.txt",
  "cu-profiler.txt",
  "economic-designer.txt",
  "storage-architect.txt",
  "cross-vm-bridge.txt",
  "frontend-dev.txt",
]

describe("orchestrator prompt — Verification immutability assertions", () => {
  test("contains the acceptance contract immutability phrase", async () => {
    const content = await fs.readFile(ORCHESTRATOR_PATH, "utf8")
    expect(content).toContain("Verification section of any story is the acceptance contract")
  })

  test("contains 'is immutable from your side'", async () => {
    const content = await fs.readFile(ORCHESTRATOR_PATH, "utf8")
    expect(content).toContain("is immutable from your side")
  })
})

describe("_shared/self-verification.txt — required section content", () => {
  test("contains the Self-verification heading", async () => {
    const content = await fs.readFile(SELF_VERIFICATION_PATH, "utf8")
    expect(content).toContain("Self-verification — required before Status: DONE")
  })
})

describe("worker prompts — self-verification shared file is imported via agent.ts", () => {
  // The self-verification section is prepended by agent.ts (PROMPT_FLOW_SELF_VERIFICATION),
  // not inlined into each worker .txt file.  We verify the shared file exists and
  // that agent.ts imports it — both are already covered above and by TypeScript compilation.
  // Here we additionally assert that each worker .txt file EXISTS (guards against renames).
  for (const filename of WORKER_PROMPTS) {
    test(`worker prompt ${filename} exists`, async () => {
      const content = await fs.readFile(path.join(FLOW_DIR, filename), "utf8")
      expect(content.length).toBeGreaterThan(0)
    })
  }
})

describe("agent.ts — self-verification import", () => {
  test("agent.ts imports self-verification.txt", async () => {
    const agentTs = await fs.readFile(path.resolve(__dirname, "../../src/agent/agent.ts"), "utf8")
    expect(agentTs).toContain("self-verification.txt")
    expect(agentTs).toContain("PROMPT_FLOW_SELF_VERIFICATION")
  })

  test("agent.ts includes PROMPT_FLOW_SELF_VERIFICATION in all 11 worker prompts", async () => {
    const agentTs = await fs.readFile(path.resolve(__dirname, "../../src/agent/agent.ts"), "utf8")
    const occurrences = (agentTs.match(/PROMPT_FLOW_SELF_VERIFICATION/g) ?? []).length
    // 1 import + 11 usages = 12 total occurrences
    expect(occurrences).toBe(12)
  })
})
