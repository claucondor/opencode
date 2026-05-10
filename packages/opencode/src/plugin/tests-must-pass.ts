import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { Log } from "../util/log"
import * as path from "path"
import { Instance } from "../project/instance"
import { searchBrainForError } from "./_shared/brain-search"

// Brain auto-injection: when `flow test --name <X>` fails, query the brain
// with the failure output before throwing. Any matching pattern/anti-pattern
// is appended to the thrown error so the agent gets the likely fix the moment
// the test failure surfaces. Silent fallback when FLOWCODE_AGENT_KEY is unset.

const log = Log.create({ service: "plugin.tests-must-pass" })

const TEST_TOOLS = new Set(["edit", "write", "multiedit", "apply_patch"])
const TEST_TIMEOUT_MS = 60_000
const MAX_OUTPUT_LINES = 80

// A test file is exactly `cadence/tests/<name>_test.cdc`. We deliberately do
// NOT trigger this hook on contract or transaction edits — those go through
// the cadence-lint hook. Running the full `flow test` suite on every contract
// edit would slow iteration to a crawl.
const TEST_FILE_RE = /(^|\/)cadence\/tests\/([^/]+_test)\.cdc$/

/**
 * Pending call map: callID → list of test files (with the extracted test name)
 * that were touched by the tool call. Populated in tool.execute.before,
 * consumed in tool.execute.after.
 */
type PendingTest = { absPath: string; testName: string }
const pending = new Map<string, PendingTest[]>()

function relToWorktree(p: string): string {
  const worktree = Instance.worktree
  const abs = path.isAbsolute(p) ? p : path.join(worktree, p)
  return path.relative(worktree, abs).split(path.sep).join("/")
}

function matchTestFile(filePath: string): PendingTest | undefined {
  const rel = relToWorktree(filePath)
  const m = rel.match(TEST_FILE_RE)
  if (!m) return undefined
  return {
    absPath: path.isAbsolute(filePath) ? filePath : path.join(Instance.worktree, filePath),
    testName: m[2],
  }
}

function testsFromBeforeArgs(tool: string, args: any): PendingTest[] {
  const out: PendingTest[] = []
  if (tool === "edit" || tool === "multiedit") {
    const raw: string = args?.filePath ?? ""
    if (raw.endsWith(".cdc")) {
      const m = matchTestFile(raw)
      if (m) out.push(m)
    }
  } else if (tool === "write") {
    const raw: string = args?.filepath ?? ""
    if (raw.endsWith(".cdc")) {
      const m = matchTestFile(raw)
      if (m) out.push(m)
    }
  } else if (tool === "apply_patch") {
    // Defer to tool.execute.after: we'll read output.metadata.files to
    // discover which paths were touched.
    out.push({ absPath: "__apply_patch__", testName: "" })
  }
  return out
}

type RunResult =
  | { kind: "passed"; message: string }
  | { kind: "failed"; message: string }
  | { kind: "skipped"; message: string }
  | { kind: "soft-error"; message: string }
  | { kind: "unavailable" }

async function runFlowTest(testName: string): Promise<RunResult> {
  let proc: ReturnType<typeof Bun.spawn> | undefined
  try {
    proc = Bun.spawn(["flow", "test", "--name", testName], {
      cwd: Instance.worktree,
      stdout: "pipe",
      stderr: "pipe",
    })

    const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), TEST_TIMEOUT_MS))
    const raceResult = await Promise.race([proc.exited, timeout])

    if (raceResult === "timeout") {
      proc.kill()
      return {
        kind: "skipped",
        message: `\n--- flow test --name ${testName}: timed out (>60s) — skipping diagnostic ---`,
      }
    }

    const [stdoutText, stderrText] = await Promise.all([
      Bun.readableStreamToText(proc.stdout as ReadableStream),
      Bun.readableStreamToText(proc.stderr as ReadableStream),
    ])
    const combined = (stdoutText + stderrText).trim()
    const exitCode = proc.exitCode ?? 0

    // `flow test --name <X>` returns 0 when X passes. It also returns 0 when
    // no test matched the name — in that case the output contains "0 passed"
    // and no "PASS" lines. Treat zero-discovered as a failure: the file
    // either doesn't compile or its test functions don't match the name.
    const lower = combined.toLowerCase()
    const noneDiscovered =
      /\b0\s+passed\b/.test(lower) && !/\bpass:\s*test/i.test(combined) && !/\bfail:\s*test/i.test(combined)

    if (exitCode === 0 && !noneDiscovered) {
      return {
        kind: "passed",
        message: `\n--- flow test --name ${testName}: passed ---`,
      }
    }

    const lines = combined.split("\n")
    const excerpt =
      lines.length > MAX_OUTPUT_LINES
        ? lines.slice(0, MAX_OUTPUT_LINES).join("\n") + `\n... (${lines.length - MAX_OUTPUT_LINES} more lines)`
        : combined

    const reason = noneDiscovered
      ? `no tests discovered for --name ${testName} (parse error or missing test function?)`
      : `tests failed`

    return {
      kind: "failed",
      message: `\n\n--- flow test --name ${testName} diagnostic (${reason}) ---\n${excerpt}`,
    }
  } catch (err: any) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes("No such file") || msg.includes("ENOENT") || msg.includes("not found")) {
      log.info("flow binary not found — tests-must-pass skipped")
      return { kind: "unavailable" }
    }
    log.error("flow test error", { error: msg })
    return {
      kind: "soft-error",
      message: `\n--- flow test --name ${testName}: error running test (${msg.slice(0, 120)}) ---`,
    }
  }
}

export async function TestsMustPassPlugin(_input: PluginInput): Promise<Hooks> {
  return {
    "tool.execute.before": async (input, output) => {
      if (!TEST_TOOLS.has(input.tool)) return
      const tests = testsFromBeforeArgs(input.tool, output.args)
      if (tests.length > 0) {
        pending.set(input.callID, tests)
      }
    },

    "tool.execute.after": async (input, output) => {
      if (!TEST_TOOLS.has(input.tool)) return

      const stored = pending.get(input.callID)
      pending.delete(input.callID)

      let tests: PendingTest[] = []

      if (stored && stored.length > 0 && stored[0].absPath !== "__apply_patch__") {
        tests = stored
      } else if (input.tool === "apply_patch") {
        const files: Array<{ filePath: string; type: string }> = output.metadata?.files ?? []
        for (const f of files) {
          if (f.type === "delete") continue
          if (!f.filePath.endsWith(".cdc")) continue
          const m = matchTestFile(f.filePath)
          if (m) tests.push(m)
        }
      }

      if (tests.length === 0) return

      // Run `flow test --name <name>` for each touched test file. Append
      // diagnostics to output, and if any fail, throw to convert the tool
      // result into a tool error — file is on disk but the operation must
      // NOT appear to succeed. Mirrors the cadence-lint blocking behavior.
      const failures: string[] = []
      for (const test of tests) {
        const result = await runFlowTest(test.testName)
        if (result.kind === "unavailable") continue
        output.output = (output.output ?? "") + result.message
        if (result.kind === "failed") {
          failures.push(`${test.testName}:\n${result.message.trim()}`)
        }
      }

      if (failures.length > 0) {
        const summary = failures.join("\n\n")
        const baseMessage =
          `flow test reported failures — test file was written but the test does not pass. ` +
          `Re-Edit the file to fix the failing assertions or compile errors before any other tool call. ` +
          `Do not report DONE until \`flow test --name <test>\` exits 0 for every test file you touched.\n\n${summary}`
        // Test-context bundle: canonical cadence-cdc + alias mistagged
        // bucket cadence-testing (3 entries with skill-name-as-framework
        // confusion not yet migrated) + cadence-lang (43 entries — many
        // testing gotchas live there because the writer proposed at lang level).
        const brainHelp = await searchBrainForError(summary, [
          "cadence-cdc",
          "cadence-testing",
          "cadence-lang",
        ]).catch(() => null)
        throw new Error(brainHelp ? `${baseMessage}\n\n---\n${brainHelp}` : baseMessage)
      }
    },
  }
}
