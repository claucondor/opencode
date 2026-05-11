import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { Log } from "../util/log"
import * as path from "path"
import { Instance } from "../project/instance"
import { searchBrainForError } from "./_shared/brain-search"

// Brain auto-injection: when `flow cadence lint` reports errors, query the
// brain with the lint output before throwing. Any matching pattern/anti-pattern
// is appended to the thrown error so the agent receives the fix at the moment
// the failure surfaces. Silent fallback when FLOWCODE_AGENT_KEY is unset.

const log = Log.create({ service: "plugin.cadence-lint" })

const LINT_TOOLS = new Set(["edit", "write", "multiedit", "apply_patch"])
const LINT_TIMEOUT_MS = 30_000
const MAX_ERRORS_SHOWN = 30

// `flow cadence lint` emits three categories of output:
//   - `semantic-error:` — real Cadence errors (missing label, undefined type,
//     type mismatch). These MUST block the tool result.
//   - `replacement-hint:` — style suggestions (e.g. string template).
//   - `unnecessary-cast-hint:` / other `hint:` lines — style nits.
//
// Hints are non-blocking style advice. If we throw on them, the writer
// agent's context fills with hint noise and it mistakes hints for fix
// requests — flip-flopping signatures while real errors go unfixed.
// Match `semantic-error:` line markers — `flow cadence lint` formats output as
// `path:line:col: semantic-error: message`.
const SEMANTIC_ERROR_RE = /\bsemantic-error:/
// Match any hint variant: `hint:`, `replacement-hint:`, `unnecessary-cast-hint:`,
// etc. Anchored to a word boundary or end-of-prefix so `semantic-error:` is not
// matched as a hint (the literal token `hint` does not appear in it).
const HINT_RE = /\b(?:[a-z-]+-hint|hint):/i

/**
 * Pick the brain framework bundle for a Cadence file based on its path.
 * Tests live in their own bucket; everything else is language-level
 * code that may also touch tokens or scripts.
 *
 * Bundles include 2-3 frameworks each — parallel queries to all of them
 * recover entries that are mistagged or that legitimately live in a
 * neighboring bucket. See packages/opencode/src/plugin/_shared/brain-search.ts
 * for the merge/dedupe logic.
 */
function frameworksForCadenceFile(absPath: string): readonly string[] {
  // Normalize separators for the path checks
  const norm = absPath.replace(/\\/g, "/")
  if (/\/cadence\/tests\/[^/]+_test\.cdc$/.test(norm)) {
    return ["cadence-cdc", "cadence-lang"]
  }
  if (/\/cadence\/contracts\//.test(norm)) {
    return ["cadence-lang", "cadence-tokens", "cadence-audit"]
  }
  if (/\/cadence\/transactions\//.test(norm)) {
    return ["cadence-lang", "flow-cli", "cadence-tokens"]
  }
  if (/\/cadence\/scripts\//.test(norm)) {
    return ["cadence-lang", "cadence-cdc"]
  }
  return ["cadence-lang"]
}

/**
 * Pending call map: callID → list of .cdc file paths that were touched by
 * the tool call. Populated in tool.execute.before, consumed in tool.execute.after.
 */
const pending = new Map<string, string[]>()

function cdcPathsFromBeforeArgs(tool: string, args: any): string[] {
  const worktree = Instance.worktree
  const paths: string[] = []

  if (tool === "edit" || tool === "multiedit") {
    const raw: string = args?.filePath ?? ""
    if (raw.endsWith(".cdc")) {
      paths.push(path.isAbsolute(raw) ? raw : path.join(worktree, raw))
    }
  } else if (tool === "write") {
    const raw: string = args?.filepath ?? ""
    if (raw.endsWith(".cdc")) {
      paths.push(path.isAbsolute(raw) ? raw : path.join(worktree, raw))
    }
  } else if (tool === "apply_patch") {
    // apply_patch args only contain patchText — we can't extract paths here.
    // We'll extract paths from output.metadata in tool.execute.after instead.
    // Return a special sentinel to signal "check metadata".
    paths.push("__apply_patch__")
  }

  return paths
}

export type LintResult =
  | { kind: "passed"; message: string }
  | { kind: "failed"; message: string }
  | { kind: "skipped"; message: string }
  | { kind: "soft-error"; message: string }
  | { kind: "unavailable" }

/**
 * Pure classifier for `flow cadence lint` output.
 *
 * Splits the combined stdout/stderr into lines, counts `semantic-error:`
 * lines separately from hint lines, and returns:
 *   - `passed` when zero semantic errors (regardless of hint count or exit
 *     code — `flow cadence lint` exits non-zero on hints too)
 *   - `failed` with ONLY the semantic-error lines in the message, plus a
 *     one-line summary of any suppressed hints
 *
 * Exported so the parsing logic can be unit-tested without spawning `flow`.
 */
export function classifyLintOutput(combined: string, _exitCode: number): LintResult {
  const lines = combined.split("\n")
  const semanticErrors = lines.filter((l) => SEMANTIC_ERROR_RE.test(l))
  const hintCount = lines.filter((l) => HINT_RE.test(l) && !SEMANTIC_ERROR_RE.test(l)).length

  if (semanticErrors.length === 0) {
    const hintSuffix = hintCount > 0 ? ` (${hintCount} non-blocking style hint${hintCount === 1 ? "" : "s"})` : ""
    return {
      kind: "passed",
      message: `\n--- Cadence lint: passed${hintSuffix} ---`,
    }
  }

  const shown = semanticErrors.slice(0, MAX_ERRORS_SHOWN).join("\n")
  const overflowSuffix =
    semanticErrors.length > MAX_ERRORS_SHOWN
      ? `\n... (${semanticErrors.length - MAX_ERRORS_SHOWN} more error${semanticErrors.length - MAX_ERRORS_SHOWN === 1 ? "" : "s"})`
      : ""
  const hintSuffix =
    hintCount > 0 ? `\n\n(${hintCount} style hint${hintCount === 1 ? "" : "s"} suppressed — non-blocking)` : ""

  return {
    kind: "failed",
    message: `\n\n--- Cadence lint diagnostic ---\n${shown}${overflowSuffix}${hintSuffix}`,
  }
}

async function runCadenceLint(filePath: string): Promise<LintResult> {
  let proc: ReturnType<typeof Bun.spawn> | undefined
  try {
    proc = Bun.spawn(["flow", "cadence", "lint", filePath], {
      stdout: "pipe",
      stderr: "pipe",
    })

    const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), LINT_TIMEOUT_MS))
    const raceResult = await Promise.race([proc.exited, timeout])

    if (raceResult === "timeout") {
      proc.kill()
      return {
        kind: "skipped",
        message: "\n--- Cadence lint: timed out (>30s) — skipping diagnostic ---",
      }
    }

    const [stdoutText, stderrText] = await Promise.all([
      Bun.readableStreamToText(proc.stdout as ReadableStream),
      Bun.readableStreamToText(proc.stderr as ReadableStream),
    ])
    const combined = (stdoutText + stderrText).trim()
    const exitCode = proc.exitCode ?? 0

    return classifyLintOutput(combined, exitCode)
  } catch (err: any) {
    // flow binary not available or spawn error — quiet warning
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes("No such file") || msg.includes("ENOENT") || msg.includes("not found")) {
      log.info("flow binary not found — cadence lint skipped")
      return { kind: "unavailable" }
    }
    log.error("cadence lint error", { error: msg })
    return {
      kind: "soft-error",
      message: `\n--- Cadence lint: error running linter (${msg.slice(0, 80)}) ---`,
    }
  }
}

export async function CadenceLintPlugin(_input: PluginInput): Promise<Hooks> {
  return {
    "tool.execute.before": async (input, output) => {
      if (!LINT_TOOLS.has(input.tool)) return
      const paths = cdcPathsFromBeforeArgs(input.tool, output.args)
      if (paths.length > 0) {
        pending.set(input.callID, paths)
      }
    },

    "tool.execute.after": async (input, output) => {
      if (!LINT_TOOLS.has(input.tool)) return

      const stored = pending.get(input.callID)
      pending.delete(input.callID)

      let cdcPaths: string[] = []

      if (stored && stored.length > 0 && stored[0] !== "__apply_patch__") {
        cdcPaths = stored
      } else if (input.tool === "apply_patch") {
        // Extract .cdc file paths from metadata.files
        const files: Array<{ filePath: string; type: string }> = output.metadata?.files ?? []
        cdcPaths = files
          .filter((f) => f.type !== "delete" && f.filePath.endsWith(".cdc"))
          .map((f) => f.filePath)
      }

      if (cdcPaths.length === 0) return

      // Run lint on each affected .cdc file. Append diagnostics to output, and
      // if any file fails lint, throw to convert the tool result into a tool
      // error — the file is on disk but the operation must NOT appear to
      // succeed. The agent must Edit the file to fix every reported error
      // before any other tool call.
      const failures: string[] = []
      for (const filePath of cdcPaths) {
        const result = await runCadenceLint(filePath)
        if (result.kind === "unavailable") {
          log.info("lint skipped: flow binary unavailable", { filePath })
          continue
        }
        output.output = (output.output ?? "") + result.message
        if (result.kind === "failed") {
          log.info("lint FAILED", { filePath, sessionID: input.sessionID })
          failures.push(`${path.basename(filePath)}:\n${result.message.trim()}`)
        } else {
          log.info("lint PASSED", { filePath, sessionID: input.sessionID })
        }
      }

      if (failures.length > 0) {
        const summary = failures
          .map((f) => f.replace(/^\s*--- Cadence lint diagnostic ---\s*/m, ""))
          .join("\n\n")
        const baseMessage =
          `Cadence lint reported errors — file was written but is invalid. ` +
          `Re-Edit the file to fix every reported error before any other tool call. ` +
          `Do not report DONE until the next save lints clean.\n\n${summary}`
        // Bundle is derived from the FIRST failing file's path. In the
        // common case all failing files share a directory anyway. Mixing
        // contracts + tests in one tool call is rare enough that biasing
        // toward the first file's bundle is acceptable.
        const firstFailedPath = cdcPaths[0] ?? ""
        const frameworks = frameworksForCadenceFile(firstFailedPath)
        log.info("brain inject: querying", {
          sessionID: input.sessionID,
          queryLen: summary.length,
          frameworks: frameworks.join(","),
        })
        const brainHelp = await searchBrainForError(summary, frameworks).catch((err) => {
          log.warn("brain inject: search threw", { error: err instanceof Error ? err.message : String(err) })
          return null
        })
        log.info("brain inject result", {
          sessionID: input.sessionID,
          injected: brainHelp !== null,
          length: brainHelp?.length ?? 0,
        })
        throw new Error(brainHelp ? `${baseMessage}\n\n---\n${brainHelp}` : baseMessage)
      }
    },
  }
}
