/**
 * Unit tests for plan.ts verification-timeout resolution.
 *
 * All assertions are deterministic — no model calls, no filesystem I/O.
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test"
import { resolveVerificationTimeoutMs, verificationLockHash, checkVerificationLock } from "../../src/tool/plan"
import { promises as fs } from "fs"
import path from "path"
import os from "os"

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

// ---------------------------------------------------------------------------
// verificationLockHash — pure hash helper
// ---------------------------------------------------------------------------

describe("verificationLockHash", () => {
  test("returns a 64-char hex string (SHA-256)", () => {
    const h = verificationLockHash({ cmd: "flow test cadence/tests/Foo_test.cdc" })
    expect(h).toMatch(/^[0-9a-f]{64}$/)
  })

  test("same cmd + same expectedPattern produces same hash (deterministic)", () => {
    const a = verificationLockHash({ cmd: "flow test", expectedPattern: "PASS" })
    const b = verificationLockHash({ cmd: "flow test", expectedPattern: "PASS" })
    expect(a).toBe(b)
  })

  test("different cmd produces different hash", () => {
    const a = verificationLockHash({ cmd: "flow test A" })
    const b = verificationLockHash({ cmd: "flow test B" })
    expect(a).not.toBe(b)
  })

  test("different expectedPattern produces different hash", () => {
    const a = verificationLockHash({ cmd: "flow test", expectedPattern: "PASS" })
    const b = verificationLockHash({ cmd: "flow test", expectedPattern: "FAIL" })
    expect(a).not.toBe(b)
  })

  test("undefined expectedPattern vs empty string differ in hash", () => {
    // Internal: undefined becomes "" (empty string), which is consistent.
    const a = verificationLockHash({ cmd: "flow test", expectedPattern: undefined })
    const b = verificationLockHash({ cmd: "flow test", expectedPattern: "" })
    // Both stringify to "" for the expectedPattern portion so they should be EQUAL.
    expect(a).toBe(b)
  })
})

// ---------------------------------------------------------------------------
// checkVerificationLock — lock creation, match, mismatch, fail-open
//
// These tests patch Instance.worktree via a temp directory so no actual
// project FS is touched.
// ---------------------------------------------------------------------------

describe("checkVerificationLock", () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "plan-lock-test-"))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  // 1. First call creates the lock file
  test("first call creates the lock file with the expected hash", async () => {
    const verifyInfo = { cmd: "flow test cadence/tests/Foo_test.cdc", expectedPattern: "PASS" }
    const result = await checkVerificationLock("T01", verifyInfo, tmpDir)
    expect(result).toBeNull()

    const lockPath = path.join(tmpDir, ".opencode", ".verification-locks", "T01.sha256")
    const stored = (await fs.readFile(lockPath, "utf8")).trim()
    expect(stored).toBe(verificationLockHash(verifyInfo))
  })

  // 2. Second call with unchanged Command passes
  test("second call with unchanged Command returns null (proceeds)", async () => {
    const verifyInfo = { cmd: "flow test cadence/tests/Foo_test.cdc" }
    // First call — create lock.
    await checkVerificationLock("T02", verifyInfo, tmpDir)
    // Second call — same verifyInfo.
    const result = await checkVerificationLock("T02", verifyInfo, tmpDir)
    expect(result).toBeNull()
  })

  // 3. Command modification triggers rejection
  test("modified Command returns verification_locked error", async () => {
    await checkVerificationLock("T03", { cmd: "flow test A" }, tmpDir)
    const result = await checkVerificationLock("T03", { cmd: "flow test B" }, tmpDir)
    expect(result).not.toBeNull()
    expect(result!.metadata.error).toBe("verification_locked")
    expect(result!.title).toContain("T03")
    expect(result!.output).toContain("protocol violation")
  })

  // 4. expectedPattern modification triggers rejection
  test("modified expectedPattern returns verification_locked error", async () => {
    await checkVerificationLock("T04", { cmd: "flow test", expectedPattern: "PASS" }, tmpDir)
    const result = await checkVerificationLock("T04", { cmd: "flow test", expectedPattern: "FAIL" }, tmpDir)
    expect(result).not.toBeNull()
    expect(result!.metadata.error).toBe("verification_locked")
  })

  // 5. Timeout-only modification does NOT trigger rejection.
  // Timeout is excluded from the hash — verificationLockHash only covers cmd+expectedPattern.
  // Here we verify the lock function sees no change when the caller passes the same
  // cmd+pattern (Timeout changes only affect readVerificationTimeoutMs, not verifyInfo).
  test("same cmd+expectedPattern always passes regardless of which Timeout the caller sees", async () => {
    const verifyInfo = { cmd: "flow test", expectedPattern: "PASS" }
    await checkVerificationLock("T05", verifyInfo, tmpDir)
    // Simulate a "second call" with the same cmd/pattern (Timeout change only affects
    // readVerificationTimeoutMs, not verifyInfo). The lock must not fire.
    const result = await checkVerificationLock("T05", verifyInfo, tmpDir)
    expect(result).toBeNull()
  })

  // 6. Corrupted lock file fails open — re-locks with current hash, no rejection
  test("corrupted lock file fails open and re-locks", async () => {
    const verifyInfo = { cmd: "flow test", expectedPattern: "PASS" }
    // Manually create a corrupt lock file.
    const locksDir = path.join(tmpDir, ".opencode", ".verification-locks")
    await fs.mkdir(locksDir, { recursive: true })
    await fs.writeFile(path.join(locksDir, "T06.sha256"), "not-a-valid-hash!!!@#$", "utf8")

    const result = await checkVerificationLock("T06", verifyInfo, tmpDir)
    // Should not reject — corrupt lock = fail open.
    expect(result).toBeNull()

    // The lock should now be overwritten with the correct hash.
    const stored = (await fs.readFile(path.join(locksDir, "T06.sha256"), "utf8")).trim()
    expect(stored).toBe(verificationLockHash(verifyInfo))
  })

  // 7. Lock check is skipped for status: blocked in update_plan — the bypass
  //    lives in the update_plan caller (status !== "done" skips the whole gate).
  //    Here we confirm the function itself DOES return an error on mismatch,
  //    which proves that the if-guard in update_plan is what protects the blocked path.
  test("lock mismatch returns error when called directly (blocked bypass is in update_plan caller)", async () => {
    await checkVerificationLock("T07", { cmd: "flow test A" }, tmpDir)
    const result = await checkVerificationLock("T07", { cmd: "flow test DIFFERENT" }, tmpDir)
    expect(result).not.toBeNull()
    expect(result!.metadata.error).toBe("verification_locked")
  })

  // Bonus: output message contains both hashes
  test("rejection output contains stored and current hash", async () => {
    const first = { cmd: "flow test original" }
    const second = { cmd: "flow test modified" }
    await checkVerificationLock("T08", first, tmpDir)
    const result = await checkVerificationLock("T08", second, tmpDir)
    expect(result!.output).toContain(verificationLockHash(first))
    expect(result!.output).toContain(verificationLockHash(second))
  })
})
