import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { Log } from "../util/log"
import * as path from "path"
import { Instance } from "../project/instance"

const log = Log.create({ service: "plugin.cadence-lint" })

const LINT_TOOLS = new Set(["edit", "write", "multiedit", "apply_patch"])
const LINT_TIMEOUT_MS = 30_000
const MAX_LINT_LINES = 50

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

async function runCadenceLint(filePath: string): Promise<string | null> {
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
      return "\n--- Cadence lint: timed out (>30s) — skipping diagnostic ---"
    }

    const [stdoutText, stderrText] = await Promise.all([
      Bun.readableStreamToText(proc.stdout as ReadableStream),
      Bun.readableStreamToText(proc.stderr as ReadableStream),
    ])
    const combined = (stdoutText + stderrText).trim()
    const exitCode = proc.exitCode ?? 0

    if (exitCode === 0) {
      return "\n--- Cadence lint: passed (0 errors) ---"
    }

    // Lint reported errors — truncate to MAX_LINT_LINES
    const lines = combined.split("\n")
    const excerpt =
      lines.length > MAX_LINT_LINES
        ? lines.slice(0, MAX_LINT_LINES).join("\n") + `\n... (${lines.length - MAX_LINT_LINES} more lines)`
        : combined

    return `\n\n--- Cadence lint diagnostic ---\n${excerpt}`
  } catch (err: any) {
    // flow binary not available or spawn error — quiet warning
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes("No such file") || msg.includes("ENOENT") || msg.includes("not found")) {
      log.info("flow binary not found — cadence lint skipped")
      return null
    }
    log.error("cadence lint error", { error: msg })
    return `\n--- Cadence lint: error running linter (${msg.slice(0, 80)}) ---`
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

      // Run lint on each affected .cdc file, append diagnostics
      for (const filePath of cdcPaths) {
        const diagnostic = await runCadenceLint(filePath)
        if (diagnostic !== null) {
          output.output = (output.output ?? "") + diagnostic
        }
      }
    },
  }
}
