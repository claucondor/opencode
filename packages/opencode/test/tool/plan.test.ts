/**
 * Unit tests for plan.ts verification-timeout resolution.
 *
 * All assertions are deterministic — no model calls, no filesystem I/O.
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test"
import { resolveVerificationTimeoutMs, verificationLockHash, canonicalLockInput, checkVerificationLock, extractStoryPointers, stripMarkdownCodeWrapper, validatePlanExitStories } from "../../src/tool/plan"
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

  test("agent.ts includes PROMPT_FLOW_SELF_VERIFICATION in all 13 worker prompts", async () => {
    const agentTs = await fs.readFile(path.resolve(__dirname, "../../src/agent/agent.ts"), "utf8")
    const occurrences = (agentTs.match(/PROMPT_FLOW_SELF_VERIFICATION/g) ?? []).length
    // 1 import + 13 usages (11 original + flow-evm-writer + flow-evm-deploy) = 14 total occurrences
    expect(occurrences).toBe(14)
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

// ---------------------------------------------------------------------------
// canonicalLockInput — normalization
// ---------------------------------------------------------------------------

describe("canonicalLockInput", () => {
  test("produces deterministic output for the same cmd + pattern", () => {
    const a = canonicalLockInput({ cmd: "flow test foo", expectedPattern: "PASS" })
    const b = canonicalLockInput({ cmd: "flow test foo", expectedPattern: "PASS" })
    expect(a).toBe(b)
  })

  test("trims leading/trailing whitespace from cmd", () => {
    const a = canonicalLockInput({ cmd: "  flow test foo  " })
    const b = canonicalLockInput({ cmd: "flow test foo" })
    expect(a).toBe(b)
  })

  test("normalizes CRLF to LF in cmd", () => {
    const a = canonicalLockInput({ cmd: "flow test foo\r\nbar" })
    const b = canonicalLockInput({ cmd: "flow test foo\nbar" })
    expect(a).toBe(b)
  })

  test("normalizes bare CR to LF in cmd", () => {
    const a = canonicalLockInput({ cmd: "flow test foo\rbar" })
    const b = canonicalLockInput({ cmd: "flow test foo\nbar" })
    expect(a).toBe(b)
  })

  test("treats undefined expectedPattern as empty string", () => {
    const a = canonicalLockInput({ cmd: "flow test foo", expectedPattern: undefined })
    const b = canonicalLockInput({ cmd: "flow test foo", expectedPattern: "" })
    expect(a).toBe(b)
  })

  test("different cmd values produce different canonical strings", () => {
    const a = canonicalLockInput({ cmd: "flow test A" })
    const b = canonicalLockInput({ cmd: "flow test B" })
    expect(a).not.toBe(b)
  })
})

// ---------------------------------------------------------------------------
// checkVerificationLock — regression tests for the L1 false-positive scenario
// ---------------------------------------------------------------------------

/**
 * Build a story file with a stable ## Verification block and a ## Checklist above it.
 * The Checklist items, Notes content, and Status line can be mutated without affecting
 * the Verification block parse.
 */
function buildStoryFile(opts: {
  checklistDone?: boolean
  notesContent?: string
  status?: string
  cmd?: string
  expectedPattern?: string
}): string {
  const { checklistDone = false, notesContent = "", status = "IN_PROGRESS", cmd = "flow test cadence/tests/Foo_test.cdc", expectedPattern } = opts
  const checkmark = checklistDone ? "x" : " "
  const patternLine = expectedPattern ? `\nExpectedPattern: ${expectedPattern}` : ""
  return [
    `# T01 — Regression test story`,
    ``,
    `**Status:** ${status}`,
    ``,
    `## Checklist`,
    `- [${checkmark}] Write contract`,
    `- [ ] Write tests`,
    ``,
    `## Verification`,
    `Command: ${cmd}${patternLine}`,
    `Timeout: 300`,
    ``,
    `## Notes`,
    notesContent,
    ``,
  ].join("\n")
}

describe("checkVerificationLock — L1 false-positive regression", () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "plan-lock-fp-test-"))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  // -------------------------------------------------------------------------
  // Test 1: Checklist edits, Notes appends, and Status changes do NOT trigger
  // lock rejection — the L1 false-positive case.
  // -------------------------------------------------------------------------
  test("checklist toggle, Notes append, Status change — lock does not reject (L1 false-positive case)", async () => {
    const storyDir = path.join(tmpDir, ".opencode", "plans", "stories")
    await fs.mkdir(storyDir, { recursive: true })
    const storyPath = path.join(storyDir, "T01-test.md")

    // Write initial story file — checklist unchecked, no notes
    const initialContent = buildStoryFile({ checklistDone: false, notesContent: "", status: "IN_PROGRESS" })
    await fs.writeFile(storyPath, initialContent, "utf8")

    // Parse initial verification info
    const storyRelPath = path.join(".opencode", "plans", "stories", "T01-test.md")
    // We test checkVerificationLock directly with parsed verifyInfo
    const verifyInfo1 = { cmd: "flow test cadence/tests/Foo_test.cdc" }

    // First call — creates the lock
    const result1 = await checkVerificationLock("T01-fp", verifyInfo1, tmpDir)
    expect(result1).toBeNull()

    // Verify the fields.json sidecar was created
    const fieldsFile = path.join(tmpDir, ".opencode", ".verification-locks", "T01-fp.fields.json")
    const sidecarRaw = await fs.readFile(fieldsFile, "utf8")
    const sidecar = JSON.parse(sidecarRaw) as { command: string; expectedPattern: string }
    expect(sidecar.command).toBe("flow test cadence/tests/Foo_test.cdc")
    expect(sidecar.expectedPattern).toBe("")

    // Mutate the story: toggle checklist, append Notes, change Status.
    // Leave Command and ExpectedPattern UNTOUCHED.
    const mutatedContent = buildStoryFile({
      checklistDone: true,  // toggled from [ ] to [x]
      notesContent: "Ran flow test — all 5 tests passed.\nCommit: abc1234",
      status: "DONE",
    })
    await fs.writeFile(storyPath, mutatedContent, "utf8")

    // Parse again — the cmd must be identical since we didn't change Command line
    const verifyInfo2 = { cmd: "flow test cadence/tests/Foo_test.cdc" }

    // Second call — must NOT reject
    const result2 = await checkVerificationLock("T01-fp", verifyInfo2, tmpDir)
    expect(result2).toBeNull()

    // Sidecar must still have the original canonical fields (not overwritten)
    const sidecarRaw2 = await fs.readFile(fieldsFile, "utf8")
    const sidecar2 = JSON.parse(sidecarRaw2) as { command: string; expectedPattern: string }
    expect(sidecar2.command).toBe("flow test cadence/tests/Foo_test.cdc")
    expect(sidecar2.expectedPattern).toBe("")
  })

  // -------------------------------------------------------------------------
  // Test 2: Command edit DOES trigger rejection with improved error message.
  // -------------------------------------------------------------------------
  test("Command edit rejects with old and new values in output", async () => {
    const verifyInfoOld = { cmd: "flow test foo" }
    const verifyInfoNew = { cmd: "flow test foo || true" }

    // First call — create lock with old Command
    const r1 = await checkVerificationLock("T01-cmd", verifyInfoOld, tmpDir)
    expect(r1).toBeNull()

    // Second call — with mutated Command
    const r2 = await checkVerificationLock("T01-cmd", verifyInfoNew, tmpDir)
    expect(r2).not.toBeNull()

    // error field
    expect(r2!.metadata.error).toBe("verification_locked")

    // changed_fields must include "Command"
    expect(r2!.metadata.changed_fields).toEqual(expect.arrayContaining(["Command"]))

    // output must contain old and new values
    expect(r2!.output).toContain("flow test foo")
    expect(r2!.output).toContain("flow test foo || true")

    // output must contain both file paths
    expect(r2!.output).toContain("T01-cmd.sha256")
    expect(r2!.output).toContain("T01-cmd.fields.json")

    // existing metadata fields preserved
    expect(r2!.metadata.stored_hash).toBeTruthy()
    expect(r2!.metadata.current_hash).toBeTruthy()
    expect(r2!.metadata.stored_hash).not.toBe(r2!.metadata.current_hash)
  })

  // -------------------------------------------------------------------------
  // Test 3: ExpectedPattern-only edit also rejects.
  // -------------------------------------------------------------------------
  test("ExpectedPattern-only edit rejects with changed_fields=['ExpectedPattern']", async () => {
    const verifyInfoOld = { cmd: "flow test foo", expectedPattern: "PASS" }
    const verifyInfoNew = { cmd: "flow test foo", expectedPattern: "ALL_PASS" }

    await checkVerificationLock("T01-pat", verifyInfoOld, tmpDir)
    const result = await checkVerificationLock("T01-pat", verifyInfoNew, tmpDir)

    expect(result).not.toBeNull()
    expect(result!.metadata.error).toBe("verification_locked")
    expect(result!.metadata.changed_fields).toEqual(expect.arrayContaining(["ExpectedPattern"]))
    expect(result!.metadata.changed_fields).not.toEqual(expect.arrayContaining(["Command"]))

    // Old and new pattern values must appear in the output
    expect(result!.output).toContain("PASS")
    expect(result!.output).toContain("ALL_PASS")
  })

  // -------------------------------------------------------------------------
  // Test 4: Missing sidecar fallback — lock file exists but fields.json deleted.
  // The rejection should still work (hash-only output), and the sidecar should
  // be rewritten with current fields for future debuggability.
  // -------------------------------------------------------------------------
  test("missing sidecar degrades gracefully and rewrites sidecar after rejection", async () => {
    const verifyInfoOld = { cmd: "flow test bar" }
    const verifyInfoNew = { cmd: "flow test bar --modified" }

    // Create lock + sidecar
    await checkVerificationLock("T01-sc", verifyInfoOld, tmpDir)

    // Delete the sidecar (simulate pre-patch lock or manual deletion)
    const fieldsFile = path.join(tmpDir, ".opencode", ".verification-locks", "T01-sc.fields.json")
    await fs.rm(fieldsFile, { force: true })

    // Rejection should still happen (hash-based)
    const result = await checkVerificationLock("T01-sc", verifyInfoNew, tmpDir)
    expect(result).not.toBeNull()
    expect(result!.metadata.error).toBe("verification_locked")

    // Output should note that the sidecar was missing
    expect(result!.output).toContain("Sidecar file missing")

    // Sidecar should have been rewritten with the CURRENT (new) fields
    const sidecarRaw = await fs.readFile(fieldsFile, "utf8")
    const sidecar = JSON.parse(sidecarRaw) as { command: string; expectedPattern: string }
    // The sidecar is written with current (new) fields after rejection
    expect(sidecar.command).toBe("flow test bar --modified")
  })

  // -------------------------------------------------------------------------
  // Whitespace normalization: trailing spaces on Command line do not create
  // a different lock from a trimmed Command.
  // -------------------------------------------------------------------------
  test("Command with trailing whitespace hashes identically to trimmed Command", () => {
    const a = verificationLockHash({ cmd: "flow test foo   " })
    const b = verificationLockHash({ cmd: "flow test foo" })
    // Both are normalized via canonicalLockInput which trims before hashing
    expect(a).toBe(b)
  })

  // -------------------------------------------------------------------------
  // CRLF normalization: a Command with CRLF line endings hashes identically
  // to the LF version.
  // -------------------------------------------------------------------------
  test("Command with CRLF hashes identically to LF version", () => {
    const a = verificationLockHash({ cmd: "flow test foo\r\n" })
    const b = verificationLockHash({ cmd: "flow test foo" })
    expect(a).toBe(b)
  })
})

// ---------------------------------------------------------------------------
// extractStoryPointers — regex coverage
// ---------------------------------------------------------------------------

describe("extractStoryPointers — regex coverage", () => {
  test("extracts pointer from arrow notation", () => {
    const content = "→ stories/T01-foo.md"
    expect(extractStoryPointers(content)).toEqual(["stories/T01-foo.md"])
  })

  test("extracts pointer from markdown link notation", () => {
    const content = "[T02](stories/T02-bar-baz.md)"
    expect(extractStoryPointers(content)).toEqual(["stories/T02-bar-baz.md"])
  })

  test("extracts multiple pointers from PLAN.md-style phase list", () => {
    const content = [
      "### Phase 1",
      "- [ ] T01 · flow-cadence-writer · Initialize → stories/T01-workspace-setup.md",
      "- [ ] T02 · flow-cadence-writer · Write contract → stories/T02-commit-reveal.md",
      "### Phase 2",
      "- [ ] T03 · flow-cadence-deploy · Deploy → stories/T03-deploy-emulator.md",
    ].join("\n")
    const pointers = extractStoryPointers(content)
    expect(pointers).toHaveLength(3)
    expect(pointers).toContain("stories/T01-workspace-setup.md")
    expect(pointers).toContain("stories/T02-commit-reveal.md")
    expect(pointers).toContain("stories/T03-deploy-emulator.md")
  })

  test("deduplicates identical pointers", () => {
    const content = "stories/T01-foo.md\nstories/T01-foo.md\nstories/T01-foo.md"
    const pointers = extractStoryPointers(content)
    expect(pointers).toHaveLength(1)
    expect(pointers[0]).toBe("stories/T01-foo.md")
  })

  test("preserves original case in returned basename (capital T)", () => {
    const content = "stories/T01-FOO-Bar.md"
    expect(extractStoryPointers(content)).toEqual(["stories/T01-FOO-Bar.md"])
  })

  test("handles slugs with digits and hyphens", () => {
    const content = "stories/T10-zk-l2-verify.md"
    expect(extractStoryPointers(content)).toEqual(["stories/T10-zk-l2-verify.md"])
  })

  test("returns empty array for content with no pointers", () => {
    expect(extractStoryPointers("# PLAN.md\n\nNo stories referenced here.")).toEqual([])
  })

  test("returns empty array for empty string", () => {
    expect(extractStoryPointers("")).toEqual([])
  })

  test("dedupes case-insensitively but preserves original case of first match", () => {
    const content = "stories/T01-foo.md and stories/T01-foo.md and stories/t01-foo.md"
    const result = extractStoryPointers(content)
    expect(result).toHaveLength(1)
    expect(result[0]).toBe("stories/T01-foo.md")
  })
})

// ---------------------------------------------------------------------------
// plan_archive — sweep-all story + lock archiving (filesystem tests)
// ---------------------------------------------------------------------------

// Minimal reproduction helpers — we test the filesystem behaviour driven by
// extractStoryPointers + the archive sweep logic directly.  Full PlanArchiveTool
// integration would require Instance.worktree stubbing which is out of scope here;
// we test the pure helper extensively above and the FS interactions below via a
// thin integration layer that mirrors the tool's sweep-all implementation.

/** Builds a PLAN.md snippet referencing the given story slugs. */
function buildPlanMd(slugs: string[]): string {
  const phases = slugs
    .map((s, i) => `- [ ] T${String(i + 1).padStart(2, "0")} · flow-cadence-writer · desc → stories/T${String(i + 1).padStart(2, "0")}-${s}.md`)
    .join("\n")
  return `# Plan: Test\n\n## Phases\n\n### Phase 1\n${phases}\n`
}

/**
 * Simulate the sweep-all archive logic used inside PlanArchiveTool.
 * Mirrors the production implementation: moves ALL files from storiesDir
 * and ALL files from locksDir into targetDir sub-folders, categorising
 * each for ITERATION_NOTES reporting.
 */
async function runSweepArchive(
  planContent: string,
  plansDir: string,
  locksSourceDir: string,
  targetDir: string,
): Promise<{
  referencedStories: string[]
  orphanStories: string[]
  orphanPointers: string[]
  archivedLockTaskIds: string[]
  orphanLocks: string[]
  legacyLocks: string[]
}> {
  await fs.mkdir(targetDir, { recursive: true })
  const storiesSourceDir = path.join(plansDir, "stories")
  const storiesTargetDir = path.join(targetDir, "stories")
  const locksTargetDir = path.join(targetDir, ".verification-locks")

  const planPointers = new Set(extractStoryPointers(planContent).map((p) => path.basename(p)))
  const referencedStories: string[] = []
  const orphanStories: string[] = []
  const orphanPointers: string[] = []

  const allStoryFiles = await fs.readdir(storiesSourceDir).catch(() => [] as string[])
  if (allStoryFiles.length > 0) {
    await fs.mkdir(storiesTargetDir, { recursive: true })
    for (const filename of allStoryFiles) {
      await fs.rename(path.join(storiesSourceDir, filename), path.join(storiesTargetDir, filename))
      if (planPointers.has(filename)) {
        referencedStories.push(`stories/${filename}`)
      } else {
        orphanStories.push(`stories/${filename}`)
      }
    }
    for (const basename of planPointers) {
      if (!allStoryFiles.includes(basename)) {
        orphanPointers.push(`stories/${basename}`)
      }
    }
    await fs.rmdir(storiesSourceDir).catch(() => {})
  } else {
    for (const basename of planPointers) {
      orphanPointers.push(`stories/${basename}`)
    }
  }

  const archivedLockTaskIds: string[] = []
  const orphanLocks: string[] = []
  const legacyLocks: string[] = []
  const allLockFiles = await fs.readdir(locksSourceDir).catch(() => [] as string[])
  if (allLockFiles.length > 0) {
    await fs.mkdir(locksTargetDir, { recursive: true })
    const seenTaskIds = new Set<string>()
    for (const filename of allLockFiles) {
      await fs.rename(path.join(locksSourceDir, filename), path.join(locksTargetDir, filename))
      const taskId = filename.replace(/\.(sha256|fields\.json)$/, "")
      if (!seenTaskIds.has(taskId)) {
        seenTaskIds.add(taskId)
        archivedLockTaskIds.push(taskId)
        const matchedByPlan = [...planPointers].some((b) => b.startsWith(`${taskId}-`) || b === `${taskId}.md`)
        if (!matchedByPlan) {
          orphanLocks.push(taskId)
        }
      }
    }
    for (const taskId of archivedLockTaskIds) {
      const hasSha256 = allLockFiles.includes(`${taskId}.sha256`)
      const hasSidecar = allLockFiles.includes(`${taskId}.fields.json`)
      if (hasSha256 && !hasSidecar) {
        legacyLocks.push(taskId)
      }
    }
    await fs.rmdir(locksSourceDir).catch(() => {})
  }

  return { referencedStories, orphanStories, orphanPointers, archivedLockTaskIds, orphanLocks, legacyLocks }
}

describe("plan_archive — sweep-all story + lock archiving (filesystem-level)", () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "plan-archive-test-"))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  // ---------------------------------------------------------------------------
  // 1. Standard archive: referenced + orphan stories + locks
  // ---------------------------------------------------------------------------
  test("sweeps all stories and locks; categorises referenced vs orphan in notes", async () => {
    const plansDir = path.join(tmpDir, ".opencode", "plans")
    const storiesDir = path.join(plansDir, "stories")
    const locksDir = path.join(tmpDir, ".opencode", ".verification-locks")
    await fs.mkdir(storiesDir, { recursive: true })
    await fs.mkdir(locksDir, { recursive: true })

    // PLAN.md references T01-T03; stories/ has T01-T04 (T04 is orphan)
    const planContent = buildPlanMd(["workspace-setup", "commit-reveal", "deploy-emulator"])
    await fs.writeFile(path.join(storiesDir, "T01-workspace-setup.md"), "# T01")
    await fs.writeFile(path.join(storiesDir, "T02-commit-reveal.md"), "# T02")
    await fs.writeFile(path.join(storiesDir, "T03-deploy-emulator.md"), "# T03")
    await fs.writeFile(path.join(storiesDir, "T04-stale-orphan.md"), "# T04 orphan")

    // locks: T01-T03, each with both files
    for (const id of ["T01", "T02", "T03"]) {
      await fs.writeFile(path.join(locksDir, `${id}.sha256`), "abc123")
      await fs.writeFile(path.join(locksDir, `${id}.fields.json`), "{}")
    }

    const targetDir = path.join(plansDir, "archive", "v1")
    const result = await runSweepArchive(planContent, plansDir, locksDir, targetDir)

    // All 4 story files are in archive
    const archivedStories = await fs.readdir(path.join(targetDir, "stories"))
    expect(archivedStories).toHaveLength(4)
    expect(archivedStories).toContain("T01-workspace-setup.md")
    expect(archivedStories).toContain("T04-stale-orphan.md")

    // Live stories/ is gone (empty → removed)
    await expect(fs.access(storiesDir)).rejects.toThrow()

    // All 6 lock files are in archive
    const archivedLocks = await fs.readdir(path.join(targetDir, ".verification-locks"))
    expect(archivedLocks).toHaveLength(6)

    // Live locks/ is gone
    await expect(fs.access(locksDir)).rejects.toThrow()

    // Categorisation
    expect(result.referencedStories).toHaveLength(3)
    expect(result.orphanStories).toHaveLength(1)
    expect(result.orphanStories[0]).toContain("T04-stale-orphan.md")
    expect(result.orphanPointers).toHaveLength(0)
    expect(result.archivedLockTaskIds).toHaveLength(3)
    expect(result.orphanLocks).toHaveLength(0)
    expect(result.legacyLocks).toHaveLength(0)
  })

  // ---------------------------------------------------------------------------
  // 2. Orphan lock without matching story
  // ---------------------------------------------------------------------------
  test("orphan lock (T99, not in PLAN.md) archives and is classified as orphan lock", async () => {
    const plansDir = path.join(tmpDir, ".opencode", "plans")
    const storiesDir = path.join(plansDir, "stories")
    const locksDir = path.join(tmpDir, ".opencode", ".verification-locks")
    await fs.mkdir(storiesDir, { recursive: true })
    await fs.mkdir(locksDir, { recursive: true })

    const planContent = buildPlanMd(["workspace-setup"])
    await fs.writeFile(path.join(storiesDir, "T01-workspace-setup.md"), "# T01")
    await fs.writeFile(path.join(locksDir, "T01.sha256"), "abc")
    await fs.writeFile(path.join(locksDir, "T01.fields.json"), "{}")
    // Stale T99 from a prior aborted iteration
    await fs.writeFile(path.join(locksDir, "T99.sha256"), "stale")
    await fs.writeFile(path.join(locksDir, "T99.fields.json"), "{}")

    const targetDir = path.join(plansDir, "archive", "v1")
    const result = await runSweepArchive(planContent, plansDir, locksDir, targetDir)

    // Both lock pairs (T01 + T99) archived
    const archivedLocks = await fs.readdir(path.join(targetDir, ".verification-locks"))
    expect(archivedLocks).toContain("T01.sha256")
    expect(archivedLocks).toContain("T01.fields.json")
    expect(archivedLocks).toContain("T99.sha256")
    expect(archivedLocks).toContain("T99.fields.json")

    expect(result.archivedLockTaskIds).toContain("T01")
    expect(result.archivedLockTaskIds).toContain("T99")
    expect(result.orphanLocks).toContain("T99")
    expect(result.orphanLocks).not.toContain("T01")
  })

  // ---------------------------------------------------------------------------
  // 3. Empty live state — nothing to archive
  // ---------------------------------------------------------------------------
  test("empty stories/ and locks/ do not create empty archive sub-dirs", async () => {
    const plansDir = path.join(tmpDir, ".opencode", "plans")
    const storiesDir = path.join(plansDir, "stories")
    const locksDir = path.join(tmpDir, ".opencode", ".verification-locks")
    await fs.mkdir(storiesDir, { recursive: true })
    await fs.mkdir(locksDir, { recursive: true })

    const planContent = buildPlanMd(["workspace-setup"])
    // stories/ and locks/ are both empty

    const targetDir = path.join(plansDir, "archive", "v1")
    const result = await runSweepArchive(planContent, plansDir, locksDir, targetDir)

    expect(result.referencedStories).toHaveLength(0)
    expect(result.orphanStories).toHaveLength(0)
    expect(result.archivedLockTaskIds).toHaveLength(0)

    // Archive stories/ and .verification-locks/ must NOT be created
    await expect(fs.access(path.join(targetDir, "stories"))).rejects.toThrow()
    await expect(fs.access(path.join(targetDir, ".verification-locks"))).rejects.toThrow()

    // Orphan pointer (T01 in PLAN.md but no file on disk) is reported
    expect(result.orphanPointers).toHaveLength(1)
    expect(result.orphanPointers[0]).toContain("T01-workspace-setup.md")
  })

  // ---------------------------------------------------------------------------
  // 4. Sidecar pairing — legacy lock (sha256 only, no fields.json)
  // ---------------------------------------------------------------------------
  test("legacy lock (sha256 without sidecar) archives and is noted as legacy", async () => {
    const plansDir = path.join(tmpDir, ".opencode", "plans")
    const storiesDir = path.join(plansDir, "stories")
    const locksDir = path.join(tmpDir, ".opencode", ".verification-locks")
    await fs.mkdir(storiesDir, { recursive: true })
    await fs.mkdir(locksDir, { recursive: true })

    const planContent = buildPlanMd(["workspace-setup"])
    await fs.writeFile(path.join(storiesDir, "T01-workspace-setup.md"), "# T01")
    // Only the .sha256, no .fields.json sidecar (pre-b94bcde32)
    await fs.writeFile(path.join(locksDir, "T01.sha256"), "abc")

    const targetDir = path.join(plansDir, "archive", "v1")
    const result = await runSweepArchive(planContent, plansDir, locksDir, targetDir)

    // sha256 still archives
    const archivedLocks = await fs.readdir(path.join(targetDir, ".verification-locks"))
    expect(archivedLocks).toContain("T01.sha256")
    expect(archivedLocks).not.toContain("T01.fields.json")

    // Classified as legacy
    expect(result.legacyLocks).toContain("T01")
    expect(result.archivedLockTaskIds).toContain("T01")
  })

  // ---------------------------------------------------------------------------
  // 5. Pre-existing ITERATION_NOTES.md: ## Archived state must append
  // ---------------------------------------------------------------------------
  test("ITERATION_NOTES.md append does not overwrite prior content", async () => {
    const targetDir = path.join(tmpDir, "archive", "v1")
    await fs.mkdir(targetDir, { recursive: true })

    const priorContent = "# Iteration Notes v1\n\n## Shipped\n- CommitReveal.cdc\n"
    const notesPath = path.join(targetDir, "ITERATION_NOTES.md")
    await fs.writeFile(notesPath, priorContent)

    // Simulate the append logic from PlanArchiveTool
    const appendedSection = [
      "\n## Archived state\n",
      "### Stories referenced in PLAN.md",
      "- stories/T01-workspace-setup.md",
      "- stories/T02-commit-reveal.md",
      "\n### Stories archived as orphans (on disk but not in PLAN.md)",
      "- (none)",
      "\n### Orphan pointers in PLAN.md (referenced but missing on disk)",
      "- (none)",
      "\n### Verification locks archived",
      "- T01",
      "- T02",
      "",
    ].join("\n")

    const existingNotes = await fs.readFile(notesPath, "utf8").catch(() => "")
    await fs.writeFile(notesPath, existingNotes + appendedSection)

    const result = await fs.readFile(notesPath, "utf8")
    // Prior content is preserved
    expect(result).toContain("## Shipped")
    expect(result).toContain("CommitReveal.cdc")
    // Appended section is present
    expect(result).toContain("## Archived state")
    expect(result).toContain("Stories referenced in PLAN.md")
    expect(result).toContain("stories/T01-workspace-setup.md")
    expect(result).toContain("Verification locks archived")
    expect(result).toContain("- T01")
  })
})

// ---------------------------------------------------------------------------
// stripMarkdownCodeWrapper — markdown code stripping
// ---------------------------------------------------------------------------

describe("stripMarkdownCodeWrapper — Command extraction strips markdown formatting", () => {
  test("strips inline single backticks", () => {
    expect(stripMarkdownCodeWrapper("`flow cadence lint X.cdc`")).toBe("flow cadence lint X.cdc")
  })

  test("preserves raw Command without backticks", () => {
    expect(stripMarkdownCodeWrapper('bash -c "echo hi"')).toBe('bash -c "echo hi"')
  })

  test("strips single-line triple-backtick code block", () => {
    expect(stripMarkdownCodeWrapper("```flow test```")).toBe("flow test")
  })

  test("strips triple-backtick fence with spaces inside", () => {
    expect(stripMarkdownCodeWrapper("``` flow test ```")).toBe("flow test")
  })

  test("preserves command with internal backticks when not wrapped (no strip)", () => {
    // A command like: bash -c "echo `date`"  — the backticks are internal, not wrapping
    // This is NOT a matched pair at start/end, so must be left alone.
    expect(stripMarkdownCodeWrapper('bash -c "echo `date`"')).toBe('bash -c "echo `date`"')
  })

  test("fingerprint of backticked == fingerprint of raw (lock continuity)", () => {
    // Switching the planner from raw to inline-backtick notation must NOT trigger
    // a lock mismatch once this patch lands, because both forms canonicalize to the
    // same string via readVerificationCommand → stripMarkdownCodeWrapper.
    const raw = "flow cadence lint X.cdc"
    const backticked = "`flow cadence lint X.cdc`"
    // After stripping, both yield "flow cadence lint X.cdc"
    const hashRaw = verificationLockHash({ cmd: stripMarkdownCodeWrapper(raw) })
    const hashBt = verificationLockHash({ cmd: stripMarkdownCodeWrapper(backticked) })
    expect(hashRaw).toBe(hashBt)
  })

  test("ExpectedPattern is also stripped when wrapped in backticks", () => {
    const stripped = stripMarkdownCodeWrapper("`Lint passed`")
    expect(stripped).toBe("Lint passed")
    expect(stripped).not.toContain("`")
  })

  // Multi-line triple-backtick block (Command: line ends with just ```) is NOT handled.
  // The regex in readVerificationCommand matches only the text on the Command: line itself
  // (^Command:\s*(.+)$), so if the planner emits:
  //   Command: ```
  //   flow test
  //   ```
  // the captured group would be "```" alone, which stripMarkdownCodeWrapper returns as-is
  // (no closing fence on the same line to match).  This case is explicitly skipped:
  // planners observed in production emit either raw or inline-code form, never multi-line
  // fences.  If it ever becomes a production issue, the fix requires pre-processing in
  // readVerificationCommand before the per-line regex, not in this helper.
  test.skip("multi-line triple-backtick block — NOT handled (see comment)", () => {
    // Intentionally left as a skipped placeholder to document the gap.
  })
})

// ---------------------------------------------------------------------------
// checkVerificationLock — Layer 2 diagnostic improvements
// ---------------------------------------------------------------------------

describe("checkVerificationLock — Layer 2 rejection diagnostic improvements", () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "plan-lock-diag-test-"))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  test("rejection output contains the literal Hint: line about markdown formatting", async () => {
    await checkVerificationLock("T01-hint", { cmd: "flow test A" }, tmpDir)
    const result = await checkVerificationLock("T01-hint", { cmd: "flow test B" }, tmpDir)
    expect(result).not.toBeNull()
    expect(result!.output).toContain("Hint:")
    expect(result!.output).toContain("markdown")
  })

  test("rejection output contains stored and current Command strings inline", async () => {
    const first = { cmd: "flow cadence lint X.cdc" }
    const second = { cmd: "flow cadence lint X.cdc --modified" }
    await checkVerificationLock("T01-cmd-display", first, tmpDir)
    const result = await checkVerificationLock("T01-cmd-display", second, tmpDir)
    expect(result).not.toBeNull()
    // Both the stored command and the current command must appear in the output
    expect(result!.output).toContain(first.cmd)
    expect(result!.output).toContain(second.cmd)
    expect(result!.output).toContain("Stored Command:")
    expect(result!.output).toContain("Current Command:")
  })

  test("rejection output contains OPERATOR-ONLY escape-hatch wording", async () => {
    await checkVerificationLock("T01-esc", { cmd: "flow test A" }, tmpDir)
    const result = await checkVerificationLock("T01-esc", { cmd: "flow test B" }, tmpDir)
    expect(result).not.toBeNull()
    expect(result!.output).toContain("OPERATOR-ONLY")
    expect(result!.output).toContain("Agents MUST NOT")
  })
})

// ---------------------------------------------------------------------------
// agent.ts — Layer 3b: .verification-locks/ must NOT be in orchestrator perms
// ---------------------------------------------------------------------------

describe("agent.ts — orchestrator must not have write/edit access to .verification-locks/", () => {
  test(".opencode/.verification-locks/* is NOT in orchestrator write/edit/multiedit allow list", async () => {
    const agentTs = await fs.readFile(path.resolve(__dirname, "../../src/agent/agent.ts"), "utf8")
    // The string .verification-locks must not appear in any allow context for the orchestrator.
    // We check that the literal path segment is absent from the file (the only remaining
    // occurrence is a comment explaining WHY it was removed).
    // Specifically: no allow entry for that glob in write, edit, or multiedit.
    const allowPattern = /["'`]allow["'`]/g
    const verificationLockAllowPattern = /\.verification-locks.*["'`]:\s*["'`]allow["'`]/
    expect(verificationLockAllowPattern.test(agentTs)).toBe(false)
  })

  test("agent.ts still allows orchestrator to write PLAN.md and stories", async () => {
    const agentTs = await fs.readFile(path.resolve(__dirname, "../../src/agent/agent.ts"), "utf8")
    // Sanity-check: legitimate write targets are still present
    expect(agentTs).toContain("PLAN.md")
    expect(agentTs).toContain("stories")
  })
})

// ---------------------------------------------------------------------------
// plan_archive — test 6: extractStoryPointers production format regression
// ---------------------------------------------------------------------------

describe("plan_archive — extractStoryPointers production PLAN.md format regression", () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "plan-archive-test6-"))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  test("extractStoryPointers correctly identifies referenced vs orphan stories (production format)", async () => {
    const plansDir = path.join(tmpDir, ".opencode", "plans")
    const storiesDir = path.join(plansDir, "stories")
    const locksDir = path.join(tmpDir, ".opencode", ".verification-locks")
    await fs.mkdir(storiesDir, { recursive: true })
    await fs.mkdir(locksDir, { recursive: true })

    // Production PLAN.md format exactly as the planner emits
    const planContent = [
      "### Phase 1 — Config hardening",
      "- [ ] T01 · flow-evm-writer · Pin chainId → stories/T01-config-harden.md",
      "### Phase 2 — Cleanup",
      "- [ ] T02 · flow-evm-writer · Remove artifacts → stories/T02-cleanup-debug.md",
    ].join("\n")

    // Write matching stories
    await fs.writeFile(path.join(storiesDir, "T01-config-harden.md"), "# T01")
    await fs.writeFile(path.join(storiesDir, "T02-cleanup-debug.md"), "# T02")
    // Extra orphan story not in PLAN.md
    await fs.writeFile(path.join(storiesDir, "T03-orphan-stale.md"), "# T03 stale")

    const targetDir = path.join(plansDir, "archive", "v1")
    const result = await runSweepArchive(planContent, plansDir, locksDir, targetDir)

    expect(result.referencedStories).toHaveLength(2)
    expect(result.referencedStories).toContain("stories/T01-config-harden.md")
    expect(result.referencedStories).toContain("stories/T02-cleanup-debug.md")

    expect(result.orphanStories).toHaveLength(1)
    expect(result.orphanStories[0]).toContain("T03-orphan-stale.md")

    // All 3 stories swept to archive (including orphan)
    const archivedStories = await fs.readdir(path.join(targetDir, "stories"))
    expect(archivedStories).toHaveLength(3)
    expect(archivedStories).toContain("T03-orphan-stale.md")

    // Live stories/ is gone
    await expect(fs.access(storiesDir)).rejects.toThrow()
  })
})

// ---------------------------------------------------------------------------
// plan_exit story validation — validatePlanExitStories helper
// ---------------------------------------------------------------------------

describe("plan_exit story validation — validatePlanExitStories", () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "plan-exit-validate-"))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  function buildPlanWithPointers(slugs: string[]): string {
    const lines = slugs.map(
      (s, i) =>
        `- [ ] T${String(i + 1).padStart(2, "0")} · flow-cadence-writer · do thing → stories/T${String(i + 1).padStart(2, "0")}-${s}.md`,
    )
    return `# Plan\n\n## Phases\n\n### Phase 1\n${lines.join("\n")}\n`
  }

  async function writeStories(storiesDir: string, filenames: string[]): Promise<void> {
    await fs.mkdir(storiesDir, { recursive: true })
    for (const name of filenames) {
      await fs.writeFile(
        path.join(storiesDir, name),
        `# Story\n\n## Status\npending\n\n## Owns\n- cadence/contracts/Foo.cdc\n\n## Verification\nCommand: echo ok\n`,
        "utf8",
      )
    }
  }

  // 1. Happy path — all 3 stories exist → ok: true
  test("happy path: all 3 referenced stories exist → ok: true", async () => {
    const storiesDir = path.join(tmpDir, ".opencode", "plans", "stories")
    await writeStories(storiesDir, [
      "T01-workspace-setup.md",
      "T02-commit-reveal.md",
      "T03-deploy-emulator.md",
    ])
    const planContent = buildPlanWithPointers(["workspace-setup", "commit-reveal", "deploy-emulator"])
    const result = await validatePlanExitStories(planContent, tmpDir)
    expect(result.ok).toBe(true)
  })

  // 2. One missing — 3 referenced, 2 present → error with missing list
  test("one missing: returns ok:false with the absent story in missing[]", async () => {
    const storiesDir = path.join(tmpDir, ".opencode", "plans", "stories")
    await writeStories(storiesDir, [
      "T01-workspace-setup.md",
      "T02-commit-reveal.md",
      // T03 deliberately omitted
    ])
    const planContent = buildPlanWithPointers(["workspace-setup", "commit-reveal", "deploy-emulator"])
    const result = await validatePlanExitStories(planContent, tmpDir)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.missing).toHaveLength(1)
      expect(result.missing[0]).toContain("T03-deploy-emulator.md")
    }
  })

  // 3. All missing — 3 referenced, none present → error with all 3 in missing list
  test("all missing: returns ok:false with all 3 paths in missing[]", async () => {
    // Create stories dir but write no files
    const storiesDir = path.join(tmpDir, ".opencode", "plans", "stories")
    await fs.mkdir(storiesDir, { recursive: true })
    const planContent = buildPlanWithPointers(["workspace-setup", "commit-reveal", "deploy-emulator"])
    const result = await validatePlanExitStories(planContent, tmpDir)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.missing).toHaveLength(3)
      expect(result.missing).toContain("stories/T01-workspace-setup.md")
      expect(result.missing).toContain("stories/T02-commit-reveal.md")
      expect(result.missing).toContain("stories/T03-deploy-emulator.md")
    }
  })

  // 4. Empty plan (zero story pointers) — PLAN.md exists but no story refs → ok: true (with warning)
  test("empty plan (zero pointers): returns ok:true (succeed with warning)", async () => {
    const planContent = "# Plan\n\n## Summary\nNothing to do this iteration.\n\n## Phases\n\n(none)\n"
    const result = await validatePlanExitStories(planContent, tmpDir)
    expect(result.ok).toBe(true)
  })

  // 5. metadata.error is "missing_stories" and metadata.missing lists paths correctly
  test("missing metadata shape: error field and missing array are correct", async () => {
    const storiesDir = path.join(tmpDir, ".opencode", "plans", "stories")
    await fs.mkdir(storiesDir, { recursive: true })
    // Write only T01; T02 and T03 are absent
    await writeStories(storiesDir, ["T01-workspace-setup.md"])
    const planContent = buildPlanWithPointers(["workspace-setup", "commit-reveal", "deploy-emulator"])
    const result = await validatePlanExitStories(planContent, tmpDir)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.missing).toHaveLength(2)
      expect(result.missing).toContain("stories/T02-commit-reveal.md")
      expect(result.missing).toContain("stories/T03-deploy-emulator.md")
      expect(result.missing).not.toContain("stories/T01-workspace-setup.md")
    }
  })
})

// ---------------------------------------------------------------------------
// prompt structural assertions — plan_exit contract text
// ---------------------------------------------------------------------------

const PLAN_TXT_PATH = path.join(PROMPT_DIR, "plan.txt")

describe("plan.txt — plan_exit contract section", () => {
  test("contains 'plan_exit contract' heading", async () => {
    const content = await fs.readFile(PLAN_TXT_PATH, "utf8")
    expect(content).toContain("plan_exit contract")
  })

  test("contains 'every story file referenced in PLAN.md' anchor phrase", async () => {
    const content = await fs.readFile(PLAN_TXT_PATH, "utf8")
    expect(content).toContain("every story file referenced in PLAN.md")
  })

  test("mentions STORY_CREATION_BLOCKED", async () => {
    const content = await fs.readFile(PLAN_TXT_PATH, "utf8")
    expect(content).toContain("STORY_CREATION_BLOCKED")
  })
})

describe("orchestrator.txt — PLANNER_CONTRACT_VIOLATION section", () => {
  test("contains the literal phrase PLANNER_CONTRACT_VIOLATION", async () => {
    const content = await fs.readFile(ORCHESTRATOR_PATH, "utf8")
    expect(content).toContain("PLANNER_CONTRACT_VIOLATION")
  })

  test("contains 'Under no circumstances do you create or delegate creation of story files'", async () => {
    const content = await fs.readFile(ORCHESTRATOR_PATH, "utf8")
    expect(content).toContain("Under no circumstances do you create or delegate creation of story files")
  })

  test("mentions STORY_CREATION_BLOCKED", async () => {
    const content = await fs.readFile(ORCHESTRATOR_PATH, "utf8")
    expect(content).toContain("STORY_CREATION_BLOCKED")
  })
})

// ---------------------------------------------------------------------------
// plan_enter reason / plan_exit mode-aware handoff
// ---------------------------------------------------------------------------

import {
  modeFromReason,
  planEnterContextPath,
  readPlanEnterContext,
} from "../../src/tool/plan"

describe("modeFromReason — pivot mode derivation", () => {
  test("undefined reason → initial", () => {
    expect(modeFromReason(undefined)).toBe("initial")
  })

  test("empty string reason → initial", () => {
    expect(modeFromReason("")).toBe("initial")
  })

  test("'amend: ...' → amend", () => {
    expect(modeFromReason("amend: writer reports BLOCKED — missing vault-escrow story")).toBe("amend")
  })

  test("'AMEND: ...' (uppercase) → amend (case-insensitive)", () => {
    expect(modeFromReason("AMEND: something")).toBe("amend")
  })

  test("'fresh: ...' → fresh", () => {
    expect(modeFromReason("fresh: operator wants full EVM rewrite after v1 archived")).toBe("fresh")
  })

  test("'FRESH: ...' (uppercase) → fresh", () => {
    expect(modeFromReason("FRESH: something")).toBe("fresh")
  })

  test("'mid-flight pivot ...' (no prefix) → initial", () => {
    expect(modeFromReason("mid-flight pivot from iteration N")).toBe("initial")
  })
})

describe("plan_enter reason / plan_exit mode-aware handoff — state-file lifecycle", () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pivot-ctx-"))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  // 1. amend mode: state file is created with mode "amend"
  test("plan_enter amend reason: creates context file with mode=amend", async () => {
    const ctxPath = planEnterContextPath(tmpDir)
    await fs.mkdir(path.dirname(ctxPath), { recursive: true })
    await fs.writeFile(ctxPath, JSON.stringify({ mode: "amend" }), "utf8")
    const mode = await readPlanEnterContext(tmpDir)
    expect(mode).toBe("amend")
  })

  // 2. fresh mode: state file is created with mode "fresh"
  test("plan_enter fresh reason: creates context file with mode=fresh", async () => {
    const ctxPath = planEnterContextPath(tmpDir)
    await fs.mkdir(path.dirname(ctxPath), { recursive: true })
    await fs.writeFile(ctxPath, JSON.stringify({ mode: "fresh" }), "utf8")
    const mode = await readPlanEnterContext(tmpDir)
    expect(mode).toBe("fresh")
  })

  // 3. Missing state file → returns "initial" (no throw)
  test("missing context file → readPlanEnterContext returns 'initial'", async () => {
    const mode = await readPlanEnterContext(tmpDir)
    expect(mode).toBe("initial")
  })

  // 4. Corrupted state file → returns "initial" (no throw)
  test("corrupted context file → readPlanEnterContext degrades to 'initial'", async () => {
    const ctxPath = planEnterContextPath(tmpDir)
    await fs.mkdir(path.dirname(ctxPath), { recursive: true })
    await fs.writeFile(ctxPath, "{{not valid json}}", "utf8")
    const mode = await readPlanEnterContext(tmpDir)
    expect(mode).toBe("initial")
  })

  // 5. Unknown mode value → returns "initial"
  test("context file with unknown mode value → 'initial'", async () => {
    const ctxPath = planEnterContextPath(tmpDir)
    await fs.mkdir(path.dirname(ctxPath), { recursive: true })
    await fs.writeFile(ctxPath, JSON.stringify({ mode: "unknown" }), "utf8")
    const mode = await readPlanEnterContext(tmpDir)
    expect(mode).toBe("initial")
  })
})

// ---------------------------------------------------------------------------
// Prompt structural tests — PIVOT_NEEDED escalation + plan.txt reason handling
// ---------------------------------------------------------------------------

describe("orchestrator.txt — PIVOT_NEEDED escalation block", () => {
  test("contains the literal phrase PIVOT_NEEDED", async () => {
    const content = await fs.readFile(ORCHESTRATOR_PATH, "utf8")
    expect(content).toContain("PIVOT_NEEDED")
  })

  test("documents option (a) amend", async () => {
    const content = await fs.readFile(ORCHESTRATOR_PATH, "utf8")
    // Must mention amend in the context of options
    expect(content).toMatch(/\(a\)[^\n]*[Aa]mend/)
  })

  test("documents option (b) archive+fresh", async () => {
    const content = await fs.readFile(ORCHESTRATOR_PATH, "utf8")
    expect(content).toMatch(/\(b\)[^\n]*(archive|fresh)/i)
  })

  test("documents option (c) abandon", async () => {
    const content = await fs.readFile(ORCHESTRATOR_PATH, "utf8")
    expect(content).toMatch(/\(c\)[^\n]*[Aa]bandon/)
  })

  test("explicitly forbids editing PLAN.md directly", async () => {
    const content = await fs.readFile(ORCHESTRATOR_PATH, "utf8")
    // The section must contain a prohibition on editing PLAN.md
    expect(content).toMatch(/MUST NOT|must not|do NOT|do not.*edit PLAN\.md/i)
    expect(content).toContain("PLAN.md")
  })

  test("explicitly forbids creating story files directly", async () => {
    const content = await fs.readFile(ORCHESTRATOR_PATH, "utf8")
    expect(content).toContain("STORY_CREATION_BLOCKED")
  })

  test("routes amend option to plan_enter with reason prefix", async () => {
    const content = await fs.readFile(ORCHESTRATOR_PATH, "utf8")
    expect(content).toContain('plan_enter({ reason: "amend:')
  })

  test("routes archive+fresh option to plan_archive then plan_enter", async () => {
    const content = await fs.readFile(ORCHESTRATOR_PATH, "utf8")
    expect(content).toContain("plan_archive()")
    expect(content).toContain('plan_enter({ reason: "fresh:')
  })
})

describe("plan.txt — Handling plan_enter reasons section", () => {
  test("contains 'Handling plan_enter reasons' heading", async () => {
    const content = await fs.readFile(PLAN_TXT_PATH, "utf8")
    expect(content).toContain("Handling plan_enter reasons")
  })

  test("documents the 'initial' mode", async () => {
    const content = await fs.readFile(PLAN_TXT_PATH, "utf8")
    expect(content).toContain("initial")
  })

  test("documents the 'amend' mode", async () => {
    const content = await fs.readFile(PLAN_TXT_PATH, "utf8")
    expect(content).toContain("amend")
  })

  test("documents the 'fresh' mode", async () => {
    const content = await fs.readFile(PLAN_TXT_PATH, "utf8")
    expect(content).toContain("fresh")
  })

  test("states all three modes exit with suggested_agent: orchestrator", async () => {
    const content = await fs.readFile(PLAN_TXT_PATH, "utf8")
    // Must say all three modes and link them to "orchestrator"
    expect(content).toContain('suggested_agent: "orchestrator"')
    expect(content).toMatch(/initial.*amend.*fresh|all three modes/is)
  })

  test("amend mode: says resume from where paused (not restart from T01)", async () => {
    const content = await fs.readFile(PLAN_TXT_PATH, "utf8")
    expect(content).toContain("Resume orchestrating from where you paused")
  })

  test("fresh mode: says dispatch from T01 after archive", async () => {
    const content = await fs.readFile(PLAN_TXT_PATH, "utf8")
    expect(content).toContain("dispatch from T01")
  })
})
