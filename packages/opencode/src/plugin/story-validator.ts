import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { Log } from "../util/log"
import * as path from "path"
import { Instance } from "../project/instance"
import { searchBrainForError } from "./_shared/brain-search"
import { parseStoryFileOwnership } from "../team"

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

const DONE_GATE_LINT_TIMEOUT_MS = 30_000
const DONE_GATE_TEST_TIMEOUT_MS = 180_000
const MAX_DIAGNOSTIC_LINES = 80

/**
 * Pending entry: story file paths plus the previous Status of each story
 * (read from disk in tool.execute.before so we can detect transitions).
 */
type PendingEntry = {
  path: string
  prevStatus: string | null
}
const pending = new Map<string, PendingEntry[]>()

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

/**
 * Parse bullets under a single H2 heading. Each non-empty bullet line that
 * looks like a path is returned. Lines containing "(none)", "—", or
 * "not-applicable" are skipped. Strips leading bullet, backtick-quoting, and
 * trailing parenthetical annotations.
 */
function parseHeadingSection(content: string, heading: string): string[] {
  const lines = content.split("\n")
  let inSection = false
  const out: string[] = []
  const headingRe = new RegExp(`^##\\s+${heading}\\b`, "i")
  for (const raw of lines) {
    const line = raw.trim()
    if (headingRe.test(line)) {
      inSection = true
      continue
    }
    if (inSection && /^##\s+/.test(line)) {
      // next H2 — stop
      break
    }
    if (!inSection) continue
    if (line === "" || line === "—" || line === "-" || /\(none\)/i.test(line) || /^not-applicable$/i.test(line))
      continue
    // strip leading bullet
    let cleaned = line.replace(/^[-*]\s+/, "").trim()
    if (cleaned === "") continue
    // unwrap a leading backtick-quoted segment (keep any trailing annotation)
    if (cleaned.startsWith("`")) {
      const closing = cleaned.indexOf("`", 1)
      if (closing > 0) cleaned = (cleaned.slice(1, closing) + cleaned.slice(closing + 1)).trim()
    }
    // strip trailing parenthetical annotation
    cleaned = cleaned.replace(/\s*\([^)]*\)\s*$/, "").trim()
    // remove any remaining backticks
    cleaned = cleaned.replace(/`/g, "").trim()
    if (cleaned === "") continue
    // ignore lines that look like prose (contain whitespace and no slash/extension)
    const first = cleaned.split(/\s+/)[0]
    if (!first) continue
    if (!first.includes("/") && !/\.[a-zA-Z]+$/.test(first)) continue
    out.push(first)
  }
  return out
}

/**
 * Return every declared file path in a story, regardless of section. Accepts
 * both the new three-section schema (`## Owns` / `## Extends` / `## Reads`,
 * with Reads excluded — read is allowed by default and Reads is informational)
 * and the legacy single `## Output files` section (all paths treated as owned).
 *
 * For the DONE gate's lint check we want every writable .cdc file the story
 * produced, so we combine Owns + Extends.
 */
function parseOutputFiles(content: string): string[] {
  const owns = parseHeadingSection(content, "Owns")
  const extendsList = parseHeadingSection(content, "Extends")
  if (owns.length > 0 || extendsList.length > 0) {
    const seen = new Set<string>()
    const merged: string[] = []
    for (const p of [...owns, ...extendsList]) {
      if (seen.has(p)) continue
      seen.add(p)
      merged.push(p)
    }
    return merged
  }
  // Legacy fallback: single `## Output files` section, every entry treated as Owns.
  return parseHeadingSection(content, "Output files")
}

/**
 * Check whether a story declares any file footprint at all (either format).
 * Used by the field validator to surface a clear error when neither the new
 * Owns/Extends/Reads schema nor the legacy Output files section is present.
 */
function hasFileDeclarationSection(content: string): boolean {
  return (
    /^##\s+Owns\b/im.test(content) ||
    /^##\s+Extends\b/im.test(content) ||
    /^##\s+Reads\b/im.test(content) ||
    /^##\s+Output files\b/im.test(content)
  )
}

async function readPrevStatus(filePath: string): Promise<string | null> {
  try {
    const file = Bun.file(filePath)
    if (!(await file.exists())) return null
    const content = await file.text()
    const fields = parseStoryHeader(content)
    return fields["Status"] ?? null
  } catch {
    return null
  }
}

/**
 * Extract the raw bullet text (one entry per bullet, trimmed) from a single
 * H2 section. Unlike `parseHeadingSection` / `parseStoryFileOwnership`, this
 * helper preserves placeholder strings ("not-applicable", "none", "n/a", "—")
 * so they can be detected by Rule 2 below. Used only for validation.
 */
function rawSectionEntries(content: string, heading: string): string[] {
  const lines = content.split("\n")
  let inSection = false
  const out: string[] = []
  const headingRe = new RegExp(`^##\\s+${heading}\\b`, "i")
  for (const raw of lines) {
    const line = raw.trim()
    if (headingRe.test(line)) {
      inSection = true
      continue
    }
    if (inSection && /^##\s+/.test(line)) break
    if (!inSection) continue
    if (line === "") continue
    if (!line.startsWith("-") && !line.startsWith("*")) continue
    let cleaned = line.replace(/^[-*]\s+/, "").trim()
    if (cleaned === "") continue
    // Strip wrapping backticks (single-token)
    if (cleaned.startsWith("`")) {
      const closing = cleaned.indexOf("`", 1)
      if (closing > 0) cleaned = (cleaned.slice(1, closing) + cleaned.slice(closing + 1)).trim()
    }
    // Drop trailing parenthetical annotation so the "not-applicable (intentional)" form
    // still trips Rule 2 — the entry itself is the placeholder.
    cleaned = cleaned.replace(/\s*\([^)]*\)\s*$/, "").trim()
    cleaned = cleaned.replace(/`/g, "").trim()
    if (cleaned === "") continue
    out.push(cleaned)
  }
  return out
}

// Literal placeholders that must not appear as a path entry. These confuse the
// downstream ownership parser and read as "nothing here" — the planner should
// either omit the section entirely or leave the bullet list empty.
const PLACEHOLDER_PATH_ENTRIES = new Set(["not-applicable", "none", "n/a", "—", "-"])

/**
 * Validate file-ownership rules for a story. Returns blocking error messages
 * (empty array = valid). These are stricter than the field warnings above —
 * they reject the write rather than annotating it.
 *
 * Exported so tests can exercise it in isolation without spinning up the
 * plugin hook machinery.
 *
 * Rule 1: Story Owns any `cadence/contracts/<name>.cdc` but does NOT
 *         Extend `flow.json`. Writers creating contracts must register
 *         them in `flow.json` — putting it in Reads is not enough.
 *
 * Rule 2: A placeholder literal (`not-applicable`, `none`, `n/a`, `N/A`, `—`)
 *         appears as a bullet entry in Owns, Extends, or Reads. Empty
 *         sections are fine; the literal placeholder is not.
 */
export function validateStoryOwnershipRules(content: string): string[] {
  const errors: string[] = []
  const ownership = parseStoryFileOwnership(content)

  // Rule 1 — Owns a new contract, but flow.json is not in Extends
  const ownsContract = ownership.owns.some((p) => /^cadence\/contracts\/[^/]+\.cdc$/.test(p))
  if (ownsContract) {
    const extendsFlowJson = ownership.extends.some((p) => p === "flow.json")
    if (!extendsFlowJson) {
      errors.push(
        "Story Owns a new contract but does not Extend flow.json. Writers creating " +
          "contracts must register them in flow.json. Add `flow.json` to ## Extends.",
      )
    }
  }

  // Rule 2 — placeholder literal in any of the three sections (raw, pre-filter)
  for (const section of ["Owns", "Extends", "Reads"]) {
    const raw = rawSectionEntries(content, section)
    for (const entry of raw) {
      if (PLACEHOLDER_PATH_ENTRIES.has(entry.toLowerCase())) {
        errors.push(
          `## ${section} contains the literal placeholder "${entry}". Use empty sections or omit them entirely. ` +
            "The literal `not-applicable` (and similar placeholders) cause parse confusion. " +
            "Just leave the section's bullet list empty.",
        )
        break // one error per section is enough
      }
    }
  }

  return errors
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

  // File-declaration section: every story must declare its file footprint via
  // either the new three-section schema (## Owns / ## Extends / ## Reads) or
  // the legacy ## Output files section. Stories with no declared files cannot
  // be permission-gated and the DONE gate has nothing to lint.
  if (!hasFileDeclarationSection(content)) {
    warnings.push(
      "Story must declare files via `## Owns`, `## Extends`, `## Reads`, or legacy `## Output files`.",
    )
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

type CmdResult =
  | { kind: "passed"; output: string }
  | { kind: "failed"; output: string }
  | { kind: "skipped"; output: string }
  | { kind: "unavailable" }

async function runOnce(cmd: string[], timeoutMs: number, cwd?: string): Promise<CmdResult> {
  let proc: ReturnType<typeof Bun.spawn> | undefined
  try {
    proc = Bun.spawn(cmd, {
      cwd: cwd ?? Instance.worktree,
      stdout: "pipe",
      stderr: "pipe",
    })
    const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), timeoutMs))
    const raceResult = await Promise.race([proc.exited, timeout])
    if (raceResult === "timeout") {
      proc.kill()
      return { kind: "skipped", output: `command \`${cmd.join(" ")}\` timed out (>${Math.round(timeoutMs / 1000)}s)` }
    }
    const [stdoutText, stderrText] = await Promise.all([
      Bun.readableStreamToText(proc.stdout as ReadableStream),
      Bun.readableStreamToText(proc.stderr as ReadableStream),
    ])
    const combined = (stdoutText + stderrText).trim()
    const exitCode = proc.exitCode ?? 0
    if (exitCode === 0) return { kind: "passed", output: combined }
    return { kind: "failed", output: combined }
  } catch (err: any) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes("No such file") || msg.includes("ENOENT") || msg.includes("not found")) {
      return { kind: "unavailable" }
    }
    return { kind: "failed", output: `error spawning \`${cmd.join(" ")}\`: ${msg.slice(0, 200)}` }
  }
}

function truncate(text: string, maxLines: number): string {
  const lines = text.split("\n")
  if (lines.length <= maxLines) return text
  return lines.slice(0, maxLines).join("\n") + `\n... (${lines.length - maxLines} more lines)`
}

/**
 * Run `flow cadence lint` on every .cdc file in `outputFiles`, then run
 * `flow test` once. Returns a list of failure descriptions (empty = all green).
 * Returns null if the flow binary is unavailable (gate is silently skipped).
 */
async function runDoneGate(outputFiles: string[]): Promise<string[] | null> {
  const failures: string[] = []
  const worktree = Instance.worktree
  let flowSeen = false

  // Lint each .cdc Output file
  for (const out of outputFiles) {
    if (!out.endsWith(".cdc")) continue
    const abs = path.isAbsolute(out) ? out : path.join(worktree, out)
    const exists = await Bun.file(abs).exists().catch(() => false)
    if (!exists) {
      failures.push(`Output file declared but missing on disk: ${out}`)
      continue
    }
    const res = await runOnce(["flow", "cadence", "lint", abs], DONE_GATE_LINT_TIMEOUT_MS)
    if (res.kind === "unavailable") return null
    flowSeen = true
    if (res.kind === "failed") {
      failures.push(`flow cadence lint ${out}:\n${truncate(res.output, MAX_DIAGNOSTIC_LINES)}`)
    } else if (res.kind === "skipped") {
      failures.push(`flow cadence lint ${out}: ${res.output}`)
    }
  }

  // Run the full flow test suite (no --name)
  const testRes = await runOnce(["flow", "test"], DONE_GATE_TEST_TIMEOUT_MS)
  if (testRes.kind === "unavailable") {
    // If lint ran but flow test cannot, that is suspicious — but we mirror
    // the cadence-lint pattern of soft-skip when flow binary is missing.
    if (!flowSeen) return null
    failures.push("flow test: binary became unavailable mid-gate")
  } else if (testRes.kind === "failed") {
    failures.push(`flow test:\n${truncate(testRes.output, MAX_DIAGNOSTIC_LINES)}`)
  } else if (testRes.kind === "skipped") {
    failures.push(`flow test: ${testRes.output}`)
  } else if (testRes.kind === "passed") {
    // Treat "no tests found" as a soft pass — repos may legitimately have
    // no test directory yet (e.g., during initial workspace bring-up).
  }

  return failures
}

export async function StoryValidatorPlugin(_input: PluginInput): Promise<Hooks> {
  return {
    "tool.execute.before": async (input, output) => {
      if (!STORY_TOOLS.has(input.tool)) return
      const paths = storyPathsFromBeforeArgs(input.tool, output.args)
      if (paths.length === 0) return

      const entries: PendingEntry[] = []
      for (const p of paths) {
        if (p === "__apply_patch__") {
          entries.push({ path: p, prevStatus: null })
        } else {
          const prev = await readPrevStatus(p)
          entries.push({ path: p, prevStatus: prev })
        }
      }
      pending.set(input.callID, entries)
    },

    "tool.execute.after": async (input, output) => {
      if (!STORY_TOOLS.has(input.tool)) return

      const stored = pending.get(input.callID)
      pending.delete(input.callID)

      let entries: PendingEntry[] = []

      if (stored && stored.length > 0 && stored[0].path !== "__apply_patch__") {
        entries = stored
      } else if (input.tool === "apply_patch") {
        const files: Array<{ filePath: string; type: string }> = output.metadata?.files ?? []
        for (const f of files) {
          if (f.type === "delete") continue
          if (!STORY_RE.test(f.filePath)) continue
          // For apply_patch, we did not snapshot prevStatus — best-effort.
          entries.push({ path: f.filePath, prevStatus: null })
        }
      }

      if (entries.length === 0) return

      // Field-level validation diagnostics (warnings, non-blocking).
      for (const entry of entries) {
        const diagnostic = await checkStoryFile(entry.path)
        if (diagnostic !== null) {
          output.output = (output.output ?? "") + diagnostic
        }
      }

      // Ownership-rule validation (blocking). Reject the write if a story
      // Owns a new contract without Extending flow.json, or if a section
      // contains a placeholder literal like "not-applicable".
      const ownershipFailures: string[] = []
      for (const entry of entries) {
        const file = Bun.file(entry.path)
        if (!(await file.exists().catch(() => false))) continue
        const content = await file.text()
        const errs = validateStoryOwnershipRules(content)
        if (errs.length === 0) continue
        ownershipFailures.push(
          `${path.basename(entry.path)}:\n` + errs.map((e) => `  • ${e}`).join("\n"),
        )
      }
      if (ownershipFailures.length > 0) {
        throw new Error(
          "Story ownership rules failed — fix the story file and retry:\n\n" +
            ownershipFailures.join("\n\n"),
        )
      }

      // DONE gate: if any story transitioned TO Status: done, run lint +
      // full flow test. Reject the edit if anything fails.
      const doneGateFailures: string[] = []
      for (const entry of entries) {
        const file = Bun.file(entry.path)
        if (!(await file.exists().catch(() => false))) continue
        const content = await file.text()
        const fields = parseStoryHeader(content)
        const newStatus = fields["Status"]
        if (newStatus !== "done") continue
        if (entry.prevStatus === "done") continue // no transition

        const outputFiles = parseOutputFiles(content)
        const failures = await runDoneGate(outputFiles)
        if (failures === null) {
          // flow binary unavailable — soft skip
          output.output =
            (output.output ?? "") +
            `\n--- Story DONE gate: flow binary unavailable, gate skipped for ${path.basename(entry.path)} ---`
          continue
        }
        if (failures.length > 0) {
          doneGateFailures.push(
            `${path.basename(entry.path)}: Status: done rejected — fix the failures below, then retry.\n` +
              failures.map((f) => `  • ${f}`).join("\n\n"),
          )
        } else {
          output.output =
            (output.output ?? "") +
            `\n--- Story DONE gate: lint + flow test passed for ${path.basename(entry.path)} ---`
        }
      }

      if (doneGateFailures.length > 0) {
        const summary = doneGateFailures.join("\n\n")
        const baseMessage =
          `Story Status: done rejected by DONE gate — lint or full \`flow test\` did not pass on disk. ` +
          `The story file was written, but Status: done is not accepted until every Output file lints clean ` +
          `AND the full test suite is green. There is no workaround.\n\n` +
          summary
        const brainHelp = await searchBrainForError(summary).catch(() => null)
        throw new Error(brainHelp ? `${baseMessage}\n\n---\n${brainHelp}` : baseMessage)
      }
    },
  }
}
