import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { Log } from "../util/log"
import * as path from "path"
import { Instance } from "../project/instance"

const log = Log.create({ service: "plugin.story-validator" })

const STORY_TOOLS = new Set(["edit", "write", "multiedit", "apply_patch"])
const STORY_RE = /\.opencode\/plans\/stories\/T\d+[^/]+\.md$/

const VALID_STATUSES = new Set([
  "pending",
  "in_progress",
  "done",
  "blocked",
  "shutdown_drained",
  "shutdown_forced",
])

// ISO 8601 pattern — must have at least YYYY-MM-DD; time and offset optional
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/

// Placeholder values that indicate the template was never filled in
const PLACEHOLDER_TIMESTAMPS = new Set([
  "2026-05-01T00:00:00Z",
  "2026-01-01T00:00:00Z",
  "[HH:MM]",
  "[HH:MM:SS]",
  "—",
  "-",
  "",
])

const IN_PROGRESS_OR_BEYOND = new Set(["in_progress", "done", "blocked", "shutdown_drained", "shutdown_forced"])

/**
 * Pending call map: callID → story file absolute paths.
 */
const pending = new Map<string, string[]>()

function storyPathsFromBeforeArgs(tool: string, args: any): string[] {
  const worktree = Instance.worktree
  const paths: string[] = []

  if (tool === "edit" || tool === "multiedit") {
    const raw: string = args?.filePath ?? ""
    if (STORY_RE.test(raw)) {
      paths.push(path.isAbsolute(raw) ? raw : path.join(worktree, raw))
    }
  } else if (tool === "write") {
    const raw: string = args?.filepath ?? ""
    if (STORY_RE.test(raw)) {
      paths.push(path.isAbsolute(raw) ? raw : path.join(worktree, raw))
    }
  } else if (tool === "apply_patch") {
    paths.push("__apply_patch__")
  }

  return paths
}

function parseStoryHeader(content: string): Record<string, string> {
  const fields: Record<string, string> = {}
  const lines = content.split("\n").slice(0, 30)
  for (const line of lines) {
    const m = line.match(/^\*\*(\w[\w\s]*):\*\*\s*(.*)$/)
    if (m && m[1] !== undefined && m[2] !== undefined) {
      fields[m[1].trim()] = m[2].trim()
    }
  }
  return fields
}

function validateStoryFields(filePath: string, content: string): string[] {
  const warnings: string[] = []
  const fields = parseStoryHeader(content)

  // Status field
  const status = fields["Status"]
  if (status === undefined || status === "") {
    warnings.push("Status: field missing — must be one of: pending, in_progress, done, blocked")
  } else if (!VALID_STATUSES.has(status)) {
    warnings.push(`Status: "${status}" is not a valid value — expected one of: ${[...VALID_STATUSES].join(", ")}`)
  }

  // Updated field
  const updated = fields["Updated"]
  if (updated === undefined || updated === "") {
    warnings.push("Updated: field missing — must be an ISO 8601 timestamp")
  } else if (PLACEHOLDER_TIMESTAMPS.has(updated)) {
    warnings.push(`Updated: "${updated}" looks like a template placeholder — write the real ISO 8601 timestamp`)
  } else if (!ISO_8601_RE.test(updated)) {
    warnings.push(`Updated: "${updated}" is not a valid ISO 8601 timestamp (e.g. 2026-05-04T15:42:00Z)`)
  }

  // Started field — required and must not be placeholder when status >= in_progress
  if (status && IN_PROGRESS_OR_BEYOND.has(status)) {
    const started = fields["Started"]
    if (started === undefined || started === "" || PLACEHOLDER_TIMESTAMPS.has(started)) {
      warnings.push(
        `Started: is "${started ?? "(missing)"}" — must be set to a real ISO 8601 timestamp when Status is ${status}`,
      )
    } else if (!ISO_8601_RE.test(started)) {
      warnings.push(`Started: "${started}" is not a valid ISO 8601 timestamp`)
    }
  }

  // Currently field — required and non-empty when status is in_progress
  if (status === "in_progress") {
    const currently = fields["Currently"]
    if (!currently || currently === "" || currently === "—" || currently === "-") {
      warnings.push(`Currently: is empty or placeholder — must describe current activity when Status is in_progress`)
    }
  }

  return warnings
}

async function checkStoryFile(filePath: string): Promise<string | null> {
  try {
    const file = Bun.file(filePath)
    if (!(await file.exists())) return null
    const content = await file.text()
    const warnings = validateStoryFields(filePath, content)
    if (warnings.length === 0) return null

    const lines = ["", "--- Story field validation ---"]
    for (const w of warnings) {
      lines.push(`WARNING: ${w}`)
    }
    lines.push("Run an Edit to correct, then continue.")
    return lines.join("\n")
  } catch (err: any) {
    const msg = err instanceof Error ? err.message : String(err)
    log.error("story validator error", { filePath, error: msg })
    return null
  }
}

export async function StoryValidatorPlugin(_input: PluginInput): Promise<Hooks> {
  return {
    "tool.execute.before": async (input, output) => {
      if (!STORY_TOOLS.has(input.tool)) return
      const paths = storyPathsFromBeforeArgs(input.tool, output.args)
      if (paths.length > 0) {
        pending.set(input.callID, paths)
      }
    },

    "tool.execute.after": async (input, output) => {
      if (!STORY_TOOLS.has(input.tool)) return

      const stored = pending.get(input.callID)
      pending.delete(input.callID)

      let storyPaths: string[] = []

      if (stored && stored.length > 0 && stored[0] !== "__apply_patch__") {
        storyPaths = stored
      } else if (input.tool === "apply_patch") {
        const files: Array<{ filePath: string; type: string }> = output.metadata?.files ?? []
        storyPaths = files
          .filter((f) => f.type !== "delete" && STORY_RE.test(f.filePath))
          .map((f) => f.filePath)
      }

      if (storyPaths.length === 0) return

      for (const filePath of storyPaths) {
        const diagnostic = await checkStoryFile(filePath)
        if (diagnostic !== null) {
          output.output = (output.output ?? "") + diagnostic
        }
      }
    },
  }
}
