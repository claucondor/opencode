/**
 * Unit tests for the update_story_command tool.
 *
 * All assertions are deterministic — no model calls, no live Instance context.
 * The tool's execute() function is exercised directly by patching Instance.worktree
 * via a temp directory.
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test"
import { promises as fs } from "fs"
import path from "path"
import os from "os"
import { Instance } from "../../src/project/instance"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal story file containing a ## Verification block. */
function makeStory(opts: { cmd: string; timeout?: number; expectedPattern?: string }): string {
  const timeoutLine = opts.timeout !== undefined ? `\nTimeout: ${opts.timeout}` : ""
  const patternLine = opts.expectedPattern ? `\nExpectedPattern: ${opts.expectedPattern}` : ""
  return `# T01 — test story

**Status:** pending
**Agent:** flow-cadence-writer

## Checklist
- [ ] do the thing

## Output files
- cadence/contracts/Foo.cdc

## Verification
Command: ${opts.cmd}${timeoutLine}${patternLine}

## Notes
- nothing yet
`
}

/** Write a story file and optionally paired lock files to the temp directory. */
async function setupStory(
  tmpDir: string,
  taskId: string,
  storyContent: string,
  withLocks = false,
) {
  const storiesDir = path.join(tmpDir, ".opencode", "plans", "stories")
  await fs.mkdir(storiesDir, { recursive: true })
  await fs.writeFile(path.join(storiesDir, `${taskId}-test-story.md`), storyContent, "utf8")

  if (withLocks) {
    const locksDir = path.join(tmpDir, ".opencode", ".verification-locks")
    await fs.mkdir(locksDir, { recursive: true })
    await fs.writeFile(path.join(locksDir, `${taskId}.sha256`), "a".repeat(64), "utf8")
    await fs.writeFile(path.join(locksDir, `${taskId}.fields.json`), JSON.stringify({ command: "old", expectedPattern: "" }), "utf8")
  }
}

/** Call the tool's execute function with Instance.worktree patched to tmpDir. */
async function runTool(tmpDir: string, taskId: string, newCommand: string) {
  // We import the tool definition's execute function directly.
  // To avoid needing a full Instance context, we re-implement the tool's
  // internal logic using the same paths. This mirrors how plan.test.ts tests
  // checkVerificationLock with an explicit worktree override.

  // Import the tool
  const { UpdateStoryCommandTool } = await import("../../src/tool/update_story_command")

  // Patch Instance.worktree for this call via the Instance module's worktree getter.
  // We use the same "worktree override" pattern the plan.ts tests use:
  // monkey-patch Object.defineProperty on Instance for the duration of the call.
  const originalWorktree = Object.getOwnPropertyDescriptor(Instance, "worktree")
  Object.defineProperty(Instance, "worktree", {
    get: () => tmpDir,
    configurable: true,
  })

  try {
    const tool = await UpdateStoryCommandTool.init({})
    const result = await tool.execute({ taskId, newCommand }, {} as any)
    return result
  } finally {
    if (originalWorktree) {
      Object.defineProperty(Instance, "worktree", originalWorktree)
    }
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("update_story_command — Command rewrite + lock cleanup", () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "usc-test-"))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  // Test 6: writes new Command, preserves Timeout and other fields, deletes lock files
  test("rewrites Command line, preserves Timeout and ExpectedPattern, deletes both lock files", async () => {
    const taskId = "T01"
    const originalCmd = "flow test cadence/tests/Old_test.cdc"
    const newCmd = "flow test cadence/tests/New_test.cdc"

    await setupStory(tmpDir, taskId, makeStory({ cmd: originalCmd, timeout: 120, expectedPattern: "PASS" }), true)

    const result = await runTool(tmpDir, taskId, newCmd)
    expect(result.title).toContain("T01 Command updated")

    // Verify the story file was updated
    const storiesDir = path.join(tmpDir, ".opencode", "plans", "stories")
    const storyContent = await fs.readFile(path.join(storiesDir, "T01-test-story.md"), "utf8")
    expect(storyContent).toContain(`Command: ${newCmd}`)
    // Timeout must be preserved
    expect(storyContent).toContain("Timeout: 120")
    // ExpectedPattern must be preserved
    expect(storyContent).toContain("ExpectedPattern: PASS")
    // Old command must be gone
    expect(storyContent).not.toContain(originalCmd)

    // Verify both lock files were deleted
    const locksDir = path.join(tmpDir, ".opencode", ".verification-locks")
    await expect(fs.access(path.join(locksDir, "T01.sha256"))).rejects.toThrow()
    await expect(fs.access(path.join(locksDir, "T01.fields.json"))).rejects.toThrow()

    // Metadata should list deleted files
    const meta = result.metadata as Record<string, unknown>
    expect(meta.locksDeleted).toContain("T01.sha256")
    expect(meta.locksDeleted).toContain("T01.fields.json")
  })

  // Test 7: non-existent taskId returns clear error
  test("returns clear error for non-existent taskId", async () => {
    // Set up a valid stories dir but no matching story
    const storiesDir = path.join(tmpDir, ".opencode", "plans", "stories")
    await fs.mkdir(storiesDir, { recursive: true })

    const result = await runTool(tmpDir, "T99", "flow test something.cdc")
    expect(result.title).toContain("story not found for T99")
    const meta = result.metadata as Record<string, unknown>
    expect(meta.error).toBe("story_not_found")
  })

  // Test 8: no lock file exists — still succeeds (no-op delete)
  test("succeeds when no lock files exist (no-op delete)", async () => {
    const taskId = "T02"
    await setupStory(tmpDir, taskId, makeStory({ cmd: "flow test cadence/tests/Foo_test.cdc" }), false)

    const result = await runTool(tmpDir, taskId, "flow test cadence/tests/Bar_test.cdc")
    expect(result.title).toContain("T02 Command updated")

    const meta = result.metadata as Record<string, unknown>
    // No files deleted — notFound should list both
    expect((meta.locksDeleted as string[]).length).toBe(0)
    expect((meta.locksNotFound as string[]).length).toBe(2)
  })

  // Additional: missing stories directory returns clear error
  test("returns clear error when stories directory does not exist", async () => {
    // tmpDir has no .opencode/plans/stories
    const result = await runTool(tmpDir, "T01", "flow test something.cdc")
    expect(result.title).toContain("stories directory not found")
    const meta = result.metadata as Record<string, unknown>
    expect(meta.error).toBe("stories_dir_missing")
  })

  // Additional: story without ## Verification returns clear error
  test("returns clear error when story has no ## Verification block", async () => {
    const taskId = "T03"
    const storiesDir = path.join(tmpDir, ".opencode", "plans", "stories")
    await fs.mkdir(storiesDir, { recursive: true })
    await fs.writeFile(
      path.join(storiesDir, "T03-no-verify.md"),
      "# T03\n\n## Checklist\n- [ ] thing\n",
      "utf8",
    )
    const result = await runTool(tmpDir, taskId, "flow test something.cdc")
    expect(result.title).toContain("no ## Verification block")
    const meta = result.metadata as Record<string, unknown>
    expect(meta.error).toBe("no_verification_block")
  })
})
