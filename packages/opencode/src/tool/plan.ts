import z from "zod"
import path from "path"
import fs from "fs/promises"
import crypto from "crypto"
import { Tool } from "./tool"
import { Question } from "../question"
import { Session } from "../session"
import { MessageV2 } from "../session/message-v2"
import { Identifier } from "../id/id"
import { Provider } from "../provider/provider"
import { Instance } from "../project/instance"
import EXIT_DESCRIPTION from "./plan-exit.txt"
import ENTER_DESCRIPTION from "./plan-enter.txt"

/**
 * Commands containing any of these substrings get an implicit 600 s floor
 * when no explicit `Timeout:` field is declared.  Explicit Timeout always wins.
 */
const SLOW_BOOT_PATTERNS: readonly string[] = [
  "flow emulator",
  "hardhat",
  "npm install",
  "npx hardhat",
  "circom",
  "forge",
]

async function getLastModel(sessionID: string) {
  for await (const item of MessageV2.stream(sessionID)) {
    if (item.info.role === "user" && item.info.model) return item.info.model
  }
  return Provider.defaultModel()
}

/**
 * Normalize a single `## Output files` bullet entry. The v2 planner emits
 * richer formats than v1 — paths may be wrapped in markdown backticks and
 * followed by a free-form parenthetical annotation. Examples:
 *
 *   - `cadence/contracts/X.cdc` (updated with rarity fields)
 *   - `cadence/contracts/` (directory)
 *   - cadence/contracts/X.cdc        (v1, plain)
 *
 * Steps (order matters):
 *   1. Unwrap a leading backtick-quoted segment.
 *   2. Detect (directory|dir|folder) annotation before stripping.
 *   3. Strip ANY trailing parenthetical — annotations are free-form.
 *   4. Treat trailing / or path.sep as a directory marker.
 *
 * Cadence/Flow paths never contain `(`, and the bullet grammar allows only
 * one path per line, so the trailing-parenthetical regex is safe.
 */
function normalizeOutputPath(rawEntry: string): { cleaned: string; isDirectory: boolean } {
  let s = rawEntry.trim()
  // 1. Unwrap a leading backtick-quoted segment (keep any trailing annotation).
  if (s.startsWith("`")) {
    const closing = s.indexOf("`", 1)
    if (closing > 0) {
      s = (s.slice(1, closing) + s.slice(closing + 1)).trim()
    }
  }
  // 2. Detect explicit directory annotation BEFORE stripping it.
  const dirAnnotationRegex = /\s*\((?:directory|dir|folder)\)\s*$/i
  const hasDirAnnotation = dirAnnotationRegex.test(s)
  // 3. Strip ANY trailing parenthetical annotation.
  s = s.replace(/\s*\([^)]*\)\s*$/, "").trim()
  // 4. Detect trailing slash as directory marker.
  const hasTrailingSlash = s.endsWith("/") || s.endsWith(path.sep)
  const isDirectory = hasDirAnnotation || hasTrailingSlash
  if (isDirectory) {
    s = s.replace(/[/\\]+$/, "")
  }
  return { cleaned: s, isDirectory }
}

/**
 * Validate that every story pointer extracted from PLAN.md content has a
 * corresponding file on disk under `.opencode/plans/`.
 *
 * This is the gating check for `plan_exit`: the planner contract requires
 * "PLAN.md + every referenced story exists on disk when I return control".
 * A missing story mid-iteration is structurally unrecoverable for the
 * orchestrator — STORY_CREATION_BLOCKED prevents any agent other than the
 * planner from creating story files, so the only correct time to catch
 * the gap is before the planner exits plan mode.
 *
 * @param planContent - Full text of PLAN.md.
 * @param worktree    - Absolute path to the project root.
 * @returns `{ ok: true }` when all referenced stories exist, or
 *          `{ ok: false, missing: string[] }` listing relative paths of
 *          absent story files (e.g. `"stories/T07-mixer-tests.md"`).
 *
 * Exported so unit tests can exercise it without going through the full
 * tool execute path.
 */
export async function validatePlanExitStories(
  planContent: string,
  worktree: string,
): Promise<{ ok: true } | { ok: false; missing: string[] }> {
  const pointers = extractStoryPointers(planContent)
  // Edge case: PLAN.md exists but contains zero story pointers.
  // This is intentionally allowed — a planner may write an empty plan
  // ("nothing to do; close iteration").  The caller logs a warning but
  // does NOT fail.
  if (pointers.length === 0) return { ok: true }

  const missing: string[] = []
  for (const relPointer of pointers) {
    const absPath = path.join(worktree, ".opencode", "plans", relPointer)
    const exists = await Bun.file(absPath).exists()
    if (!exists) missing.push(relPointer)
  }

  if (missing.length > 0) return { ok: false, missing }
  return { ok: true }
}

/**
 * Path of the ephemeral state file written by plan_enter and read+deleted by
 * plan_exit to produce a context-aware handoff message.
 *
 * Layout: `{ "mode": "amend" | "fresh" | "initial" }`
 *
 * Lifecycle:
 *   plan_enter → writes file (if reason prefix is "amend:" or "fresh:")
 *   plan_exit  → reads file, emits mode-aware message, deletes file
 *   Missing    → treated as "initial" (no throw)
 *   Corrupt    → treated as "initial" with a warning logged (no throw)
 */
export function planEnterContextPath(worktree: string): string {
  return path.join(worktree, ".opencode", "plans", ".plan-enter-context.json")
}

/**
 * Derive the pivot mode from a plan_enter reason string.
 * "amend: ..." → "amend", "fresh: ..." → "fresh", anything else → "initial".
 */
export function modeFromReason(reason: string | undefined): "amend" | "fresh" | "initial" {
  if (!reason) return "initial"
  const trimmed = reason.trimStart()
  if (/^amend\s*:/i.test(trimmed)) return "amend"
  if (/^fresh\s*:/i.test(trimmed)) return "fresh"
  return "initial"
}

/**
 * Read the plan-enter context file and return the stored mode.
 * Returns "initial" for missing or corrupted files (never throws).
 */
export async function readPlanEnterContext(worktree: string): Promise<"amend" | "fresh" | "initial"> {
  const ctxPath = planEnterContextPath(worktree)
  try {
    const f = Bun.file(ctxPath)
    if (!(await f.exists())) return "initial"
    const raw = await f.text()
    const parsed = JSON.parse(raw)
    const mode = parsed?.mode
    if (mode === "amend" || mode === "fresh" || mode === "initial") return mode
    // Unexpected value — log and degrade
    console.warn(`[plan_exit] Unrecognised mode "${mode}" in ${ctxPath} — degrading to initial`)
    return "initial"
  } catch {
    console.warn(`[plan_exit] Failed to read/parse ${ctxPath} — degrading to initial`)
    return "initial"
  }
}

/**
 * Delete the plan-enter context file.  Silently ignores ENOENT.
 */
async function deletePlanEnterContext(worktree: string): Promise<void> {
  try {
    await fs.unlink(planEnterContextPath(worktree))
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
  }
}

export const PlanExitTool = Tool.define("plan_exit", {
  description: EXIT_DESCRIPTION,
  parameters: z.object({
    suggested_agent: z
      .enum(["orchestrator", "build"])
      .describe(
        "Your recommendation based on plan complexity. " +
          "Use 'orchestrator' for multi-step plans involving multiple files, new contracts, deploys, or multiple phases. " +
          "Use 'build' for simple single-file fixes or straightforward direct tasks.",
      ),
  }),
  async execute(params, ctx) {
    const plan = ".opencode/plans/PLAN.md"

    // --- plan_exit contract: PLAN.md + every referenced story must exist ---
    const planAbsPath = path.join(Instance.worktree, ".opencode", "plans", "PLAN.md")
    const planFile = Bun.file(planAbsPath)
    if (!(await planFile.exists())) {
      return {
        title: "plan_exit rejected: PLAN.md not found",
        output:
          `plan_exit rejected: PLAN.md not found at ${planAbsPath}. ` +
          `Write PLAN.md and the referenced story files before calling plan_exit.`,
        metadata: {
          error: "missing_plan_md",
          plan_path: planAbsPath,
        } as Record<string, unknown>,
      }
    }

    const planContent = await planFile.text()
    const storyPointers = extractStoryPointers(planContent)

    // Edge case: zero story pointers — allow but warn.  A planner may
    // intentionally write an empty plan ("nothing to do; close iteration").
    let emptyPlanWarning = ""
    if (storyPointers.length === 0) {
      emptyPlanWarning =
        "\n\nNote: PLAN.md contains no story pointers (stories/T<NN>-<slug>.md). " +
        "If this was intentional (nothing to implement this iteration), proceed. " +
        "If not, add the missing ## Phases section with task lines before re-calling plan_exit."
    } else {
      const validation = await validatePlanExitStories(planContent, Instance.worktree)
      if (!validation.ok) {
        const missingList = validation.missing.map((m) => `  - ${m}`).join("\n")
        return {
          title: `plan_exit rejected: ${validation.missing.length} missing story file(s)`,
          output:
            `plan_exit rejected: PLAN.md references ${validation.missing.length} story file(s) that do not exist on disk.\n\n` +
            `Missing:\n${missingList}\n\n` +
            `Create each missing story file (with the canonical ## Status / ## Owns / ## Verification structure) ` +
            `before calling plan_exit again. The planner is the sole authorized author of story files — ` +
            `STORY_CREATION_BLOCKED hard-rejects any other agent from creating them, so the contract for ` +
            `plan_exit is "PLAN.md + every referenced story exists when I return control to the orchestrator".\n\n` +
            `The orchestrator must not have to recover from missing stories mid-iteration. ` +
            `That is a planner-contract violation, not an orchestrator problem.`,
          metadata: {
            error: "missing_stories",
            missing: validation.missing,
            plan_path: planAbsPath,
          } as Record<string, unknown>,
        }
      }
    }

    const answers = await Question.ask({
      sessionID: ctx.sessionID,
      questions: [
        {
          question: `Plan at ${plan} is complete. Recommended: ${params.suggested_agent}. Where would you like to go?`,
          header: "Exit Plan Mode",
          custom: false,
          options: [
            { label: "Orchestrator", description: "Delegate execution to a multi-agent team" },
            { label: "Build", description: "Execute directly with the build agent" },
            { label: "No", description: "Stay in plan mode to continue refining" },
          ],
        },
      ],
      tool: ctx.callID ? { messageID: ctx.messageID, callID: ctx.callID } : undefined,
    })

    const answer = answers[0]?.[0]
    if (answer !== "Orchestrator" && answer !== "Build") throw new Question.RejectedError()

    const target = answer === "Orchestrator" ? "orchestrator" : "build"
    const model = await getLastModel(ctx.sessionID)

    // --- Mode-aware handoff message ---
    // Read the pivot mode written by plan_enter, then clean up the state file.
    const pivotMode = target === "orchestrator" ? await readPlanEnterContext(Instance.worktree) : "initial"
    if (target === "orchestrator") await deletePlanEnterContext(Instance.worktree)

    let orchestratorHandoff: string
    if (target !== "orchestrator") {
      orchestratorHandoff = `The plan at ${plan} has been approved, you can now edit files. Execute the plan`
    } else if (pivotMode === "amend") {
      orchestratorHandoff =
        `The plan at ${plan} has been amended. Resume orchestrating from where you paused; ` +
        `new phases are at the end of ## Phases. The new story files for those phases are on disk.`
    } else if (pivotMode === "fresh") {
      orchestratorHandoff =
        `A new plan at ${plan} has replaced the prior iteration (archived). ` +
        `Build a team and dispatch from T01.`
    } else {
      orchestratorHandoff = `The plan at ${plan} has been approved. Build a team and execute the plan.`
    }

    const userMsg: MessageV2.User = {
      id: Identifier.ascending("message"),
      sessionID: ctx.sessionID,
      role: "user",
      time: {
        created: Date.now(),
      },
      agent: target,
      model,
    }
    await Session.updateMessage(userMsg)
    await Session.updatePart({
      id: Identifier.ascending("part"),
      messageID: userMsg.id,
      sessionID: ctx.sessionID,
      type: "text",
      text: orchestratorHandoff,
      synthetic: true,
    } satisfies MessageV2.TextPart)

    return {
      title: `Switching to ${target} agent`,
      output: `User selected ${target}. Wait for further instructions.${emptyPlanWarning}`,
      metadata: { target, pivot_mode: pivotMode },
    }
  },
})

/**
 * Strip markdown code formatting from a single-line string extracted from a
 * story's ## Verification block.  Handles three shapes:
 *
 *   1. Triple-backtick single-line fence: ```flow test``` → flow test
 *   2. Inline single-backtick pair:       `flow cadence lint X.cdc` → flow cadence lint X.cdc
 *   3. No backticks at all:               bash -c "echo hi" → bash -c "echo hi"  (identity)
 *
 * Multi-line triple-backtick fences (where the Command: line ends with just
 * ``` and the actual command is on the next line) are NOT handled here — the
 * regex in readVerificationCommand only captures the text on the Command: line
 * itself.  Planners emitting multi-line fences would need a pre-processing step
 * in readVerificationCommand before the per-line trim.  Skipped as out-of-scope:
 * in practice the planner emits single-line inline-code or raw commands.
 *
 * Exported so unit tests can exercise it directly without filesystem I/O.
 */
export function stripMarkdownCodeWrapper(s: string): string {
  // Case 1: triple-backtick single-line fence (``` … ```)
  const tripleMatch = s.match(/^```+\s*([\s\S]*?)\s*```+$/)
  if (tripleMatch && tripleMatch[1] !== undefined) {
    return tripleMatch[1]
  }
  // Case 2: inline single-backtick pair (` … `)
  const singleMatch = s.match(/^`([^`]+)`$/)
  if (singleMatch && singleMatch[1] !== undefined) {
    return singleMatch[1]
  }
  // Case 3: no wrapping — return as-is
  return s
}

/**
 * Gate 9 — result type for verification command with optional expected pattern.
 */
type VerificationCommand = {
  cmd: string
  expectedPattern?: string
}

/**
 * Shape stored in the sidecar file `<taskId>.fields.json` alongside the SHA-256
 * lock file.  Keeps the canonical fields in plaintext so that on a mismatch the
 * error message can surface old-vs-new values without reversing the hash.
 */
type VerificationLockFields = {
  command: string
  expectedPattern: string
}

async function readVerificationCommand(storyRelPath: string): Promise<VerificationCommand | null> {
  const storyAbs = path.join(Instance.worktree, storyRelPath)
  const file = Bun.file(storyAbs)
  if (!(await file.exists())) return null
  const content = await file.text()
  // Normalize line endings before parsing so CRLF files behave identically to LF.
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const blockMatch = normalized.match(/##\s+Verification\s*\n([\s\S]*?)(?=\n##\s+|\n#\s+|$)/)
  if (!blockMatch || !blockMatch[1]) return null
  const block = blockMatch[1]
  const cmdMatch = block.match(/^Command:\s*(.+)$/m)
  if (!cmdMatch || !cmdMatch[1]) return null
  // Trim leading/trailing whitespace, normalize any embedded CRLF remnants,
  // then strip any markdown code formatting (inline backticks, triple-backtick
  // single-line fences).  Stripping happens at extraction only — not at exec —
  // because the only path to bash -c goes through this function, and stripping
  // at exec time would break the (rare but legitimate) case where a user
  // explicitly wants $(...) or backtick substitution in their Command.
  const cmd = stripMarkdownCodeWrapper(cmdMatch[1].replace(/\r/g, "").trim())
  const patternMatch = block.match(/^ExpectedPattern:\s*(.+)$/m)
  const expectedPattern =
    patternMatch && patternMatch[1]
      ? stripMarkdownCodeWrapper(patternMatch[1].replace(/\r/g, "").trim())
      : undefined
  return { cmd, expectedPattern }
}

/**
 * Build the deterministic canonical string that is fed to SHA-256.
 *
 * Only Command and ExpectedPattern participate in the hash.
 *
 * Timeout is intentionally excluded.  Round 2 of the verification-lock design
 * made this a deliberate choice: Timeout is a tunable performance knob, not part
 * of the acceptance contract.  Including it would cause a lock rejection every
 * time an operator adjusts the timeout to suit a slower CI runner, which is a
 * legitimate and expected operation.  Do not add Timeout here without first
 * auditing every place that creates or updates a lock file.
 *
 * Normalization rules (applied before hashing):
 *   - Leading/trailing whitespace trimmed from both fields.
 *   - Line endings within the values normalized to LF (\n).
 *   - ExpectedPattern defaults to empty string when absent.
 *
 * Exported for unit tests.
 */
export function canonicalLockInput(verifyInfo: VerificationCommand): string {
  const cmd = verifyInfo.cmd.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim()
  const pattern = (verifyInfo.expectedPattern ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim()
  return `Command: ${cmd}\nExpectedPattern: ${pattern}`
}

/**
 * Compute the SHA-256 hex digest for a VerificationCommand.
 * Delegates to canonicalLockInput for deterministic, normalized serialization.
 *
 * Exported so it can be unit-tested without filesystem I/O.
 */
export function verificationLockHash(verifyInfo: VerificationCommand): string {
  return crypto.createHash("sha256").update(canonicalLockInput(verifyInfo), "utf8").digest("hex")
}

/** Truncate a string for display, appending "..." when truncated. */
function truncate(s: string, max = 200): string {
  return s.length > max ? s.slice(0, max) + "..." : s
}

/**
 * Check or create the verification lock for a task.
 *
 * - If no lock file exists: write one (plus sidecar .fields.json) and return null (proceed).
 * - If a lock file exists and the hash matches: return null (proceed).
 * - If a lock file exists and the hash differs: return an error result object that
 *   surfaces the old vs new field values (read from the sidecar).
 * - If the lock file is unreadable/corrupt: log a warning, overwrite with current hash, return null.
 *
 * Sidecar file (.fields.json): stores the canonical Command/ExpectedPattern at lock-creation
 * time so that the error message on mismatch can show exactly what changed without reversing
 * the SHA-256 hash.  If the sidecar is missing (e.g., lock was created by pre-patch code),
 * the error degrades gracefully to hash-only output and the sidecar is written with the
 * CURRENT fields for future debuggability — but only after rejecting, so the old evidence
 * is not silently overwritten.
 *
 * @param taskId   - Task identifier, e.g. "T02". Used for the lock filename and error messages.
 * @param verifyInfo - Already-parsed VerificationCommand (cmd + optional expectedPattern).
 * @param worktree - Optional override for the project root. Defaults to Instance.worktree.
 *                   Pass an explicit path in unit tests to avoid needing a live Instance context.
 * @returns null on success, or a tool-result-shaped object on mismatch.
 */
export async function checkVerificationLock(
  taskId: string,
  verifyInfo: VerificationCommand,
  worktree?: string,
): Promise<{ title: string; output: string; metadata: Record<string, unknown> } | null> {
  const root = worktree ?? Instance.worktree
  const locksDir = path.join(root, ".opencode", ".verification-locks")
  const lockFile = path.join(locksDir, `${taskId}.sha256`)
  const fieldsFile = path.join(locksDir, `${taskId}.fields.json`)
  const currentHash = verificationLockHash(verifyInfo)
  const currentFields: VerificationLockFields = {
    command: verifyInfo.cmd.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim(),
    expectedPattern: (verifyInfo.expectedPattern ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim(),
  }

  let storedHash: string | null = null
  try {
    const raw = await fs.readFile(lockFile, "utf8")
    const candidate = raw.trim()
    // Validate that the stored value looks like a SHA-256 hex digest (64 hex chars).
    // Anything else is treated as corrupt — fail open with a re-lock.
    if (/^[0-9a-f]{64}$/.test(candidate)) {
      storedHash = candidate
    } else {
      console.warn(
        `[verification-lock] Lock file for ${taskId} contains invalid content (not a hex SHA-256). ` +
          `Treating as corrupt — re-locking with current hash.`,
      )
      storedHash = null
    }
  } catch (err: unknown) {
    // ENOENT → no lock yet (expected on first call).
    // Any other error → treat as corrupt, fail open with re-lock.
    const code = (err as NodeJS.ErrnoException).code
    if (code !== "ENOENT") {
      console.warn(
        `[verification-lock] Could not read lock file for ${taskId} (${code ?? String(err)}). ` +
          `Re-locking with current hash.`,
      )
    }
    storedHash = null
  }

  if (storedHash === null) {
    // First call (or corrupt lock): write the lock + sidecar and proceed.
    await fs.mkdir(locksDir, { recursive: true })
    await fs.writeFile(lockFile, currentHash, "utf8")
    await fs.writeFile(fieldsFile, JSON.stringify(currentFields, null, 2), "utf8")
    return null
  }

  if (storedHash === currentHash) {
    return null
  }

  // Hash mismatch — read sidecar to surface old field values.
  let oldFields: VerificationLockFields | null = null
  try {
    const raw = await fs.readFile(fieldsFile, "utf8")
    const parsed = JSON.parse(raw) as unknown
    if (
      parsed &&
      typeof parsed === "object" &&
      "command" in parsed &&
      typeof (parsed as Record<string, unknown>).command === "string"
    ) {
      oldFields = parsed as VerificationLockFields
    }
  } catch {
    // Sidecar missing or unreadable — degrade gracefully (hash-only error).
  }

  // Determine which fields changed.
  const changedFields: string[] = []
  let fieldDiffLines = ""

  if (oldFields) {
    const oldCmd = oldFields.command
    const oldPattern = oldFields.expectedPattern ?? ""
    const newCmd = currentFields.command
    const newPattern = currentFields.expectedPattern ?? ""

    if (oldCmd !== newCmd) {
      changedFields.push("Command")
      fieldDiffLines +=
        `  - Command:\n` +
        `      was: ${truncate(oldCmd)}\n` +
        `      now: ${truncate(newCmd)}\n`
    }
    if (oldPattern !== newPattern) {
      changedFields.push("ExpectedPattern")
      fieldDiffLines +=
        `  - ExpectedPattern:\n` +
        `      was: ${truncate(oldPattern)}\n` +
        `      now: ${truncate(newPattern)}\n`
    }
    if (changedFields.length === 0) {
      // Hash differs but fields look the same — normalization changed between code versions.
      changedFields.push("Command")
      fieldDiffLines =
        `  - (Hash changed; field values appear identical after normalization.\n` +
        `     This may indicate the lock was created by an older code version.\n` +
        `     Removing both files and re-locking is safe.)\n`
    }
  } else {
    // No sidecar — we can only report hashes.
    changedFields.push("Command")
    fieldDiffLines =
      `  - (Sidecar file missing — cannot show old field values.\n` +
      `     Lock was likely created before this patch. Sidecar will be written\n` +
      `     with current fields after this rejection for future debuggability.)\n`
    // Write sidecar now (with current fields) so the NEXT mismatch has context.
    // We write AFTER rejecting, not before, to preserve the original lock hash.
    try {
      await fs.mkdir(locksDir, { recursive: true })
      await fs.writeFile(fieldsFile, JSON.stringify(currentFields, null, 2), "utf8")
    } catch {
      // Non-fatal — best-effort.
    }
  }

  const lockRelPath = `.opencode/.verification-locks/${taskId}.sha256`
  const fieldsRelPath = `.opencode/.verification-locks/${taskId}.fields.json`

  const storedCmdDisplay = oldFields ? truncate(oldFields.command) : "(sidecar missing)"
  const currentCmdDisplay = truncate(currentFields.command)

  const output =
    `update_plan rejected: ## Verification fields modified for ${taskId}:\n` +
    fieldDiffLines +
    `\n` +
    `Story Verification is an immutable acceptance contract. Rewriting it to make\n` +
    `verification pass is a protocol violation.\n` +
    `\n` +
    `Stored Command:  ${storedCmdDisplay}\n` +
    `Current Command: ${currentCmdDisplay}\n` +
    `\n` +
    `Hint: if the Command contains shell metacharacters (backticks, $(), &&, ||), wrap\n` +
    `in 'bash -c "..."' or escape them. Markdown formatting (\`code\`, \`\`\`fences\`\`\`) is\n` +
    `stripped automatically by the parser — if you're seeing a mismatch after a markdown\n` +
    `change, the parser may need updating.\n` +
    `\n` +
    `Lock file:    ${lockRelPath}\n` +
    `Fields file:  ${fieldsRelPath}\n` +
    `\n` +
    `OPERATOR-ONLY: if the user authorized this Command change, the operator (human) must\n` +
    `\`rm\` the .sha256 and .fields.json files manually from a terminal. Agents MUST NOT\n` +
    `attempt to modify or delete lock files — any such attempt is a protocol violation\n` +
    `and will fail under the permission model.\n` +
    `\n` +
    `Stored hash: ${storedHash}\n` +
    `Current hash: ${currentHash}\n`

  return {
    title: `update_plan rejected: ## Verification fields modified for ${taskId}`,
    output,
    metadata: {
      task_id: taskId,
      error: "verification_locked",
      stored_hash: storedHash,
      current_hash: currentHash,
      changed_fields: changedFields,
    },
  }
}

/**
 * Pure, synchronous core of the timeout resolution logic — exported so it
 * can be unit-tested without a real filesystem or Instance context.
 *
 * @param storyContent - Raw text of the story file (or empty string if missing).
 * @returns Timeout in milliseconds.
 */
export function resolveVerificationTimeoutMs(storyContent: string): number {
  if (!storyContent) return 300_000
  const blockMatch = storyContent.match(/##\s+Verification\s*\n([\s\S]*?)(?=\n##\s+|\n#\s+|$)/)
  if (!blockMatch || !blockMatch[1]) return 300_000
  const block = blockMatch[1]
  const match = block.match(/^Timeout:\s*(\d+)$/m)
  if (match && match[1]) {
    const seconds = parseInt(match[1], 10)
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000
  }
  // No valid explicit timeout — apply slow-boot heuristic
  const cmdMatch = block.match(/^Command:\s*(.+)$/m)
  const cmd = cmdMatch ? cmdMatch[1].trim().toLowerCase() : ""
  if (SLOW_BOOT_PATTERNS.some((p) => cmd.includes(p.toLowerCase()))) {
    return 600_000
  }
  return 300_000
}

/**
 * Parse the `Timeout: <seconds>` field from the story's `## Verification`
 * section. Returns the timeout in milliseconds. Defaults to 300 seconds
 * when the field is missing or unparseable.
 *
 * Heuristic: if no explicit `Timeout:` field is present AND the Command
 * contains a slow-boot keyword (see SLOW_BOOT_PATTERNS), returns at least
 * 600_000 ms (10 min).  An explicit Timeout always wins — even if smaller
 * than the heuristic floor.
 */
async function readVerificationTimeoutMs(storyRelPath: string): Promise<number> {
  const storyAbs = path.join(Instance.worktree, storyRelPath)
  const file = Bun.file(storyAbs)
  if (!(await file.exists())) return 300_000
  const content = await file.text()
  return resolveVerificationTimeoutMs(content)
}

/**
 * Gate 2 — verify that every path declared in the story's `## Output files`
 * section exists on disk and is non-empty. Returns null on success, or an
 * error string on the first missing/empty path.
 *
 * Skipped when the section is absent or contains the literal "not-applicable"
 * (case-insensitive) — covers tasks that intentionally produce no output file.
 */
async function verifyOutputFilesExist(storyRelPath: string): Promise<string | null> {
  const storyAbs = path.join(Instance.worktree, storyRelPath)
  const file = Bun.file(storyAbs)
  if (!(await file.exists())) return null
  const content = await file.text()
  const sectionMatch = content.match(/##\s+Output files\s*\n([\s\S]*?)(?=\n##\s+|\n#\s+|$)/)
  if (!sectionMatch || !sectionMatch[1]) return null
  const body = sectionMatch[1]
  if (/not-applicable/i.test(body)) return null
  const declaredPaths = await readOutputFiles(storyRelPath)
  if (declaredPaths.length === 0) return null
  for (const rel of declaredPaths) {
    const { cleaned, isDirectory } = normalizeOutputPath(rel)
    const abs = path.isAbsolute(cleaned) ? cleaned : path.join(Instance.worktree, cleaned)
    if (isDirectory) {
      // Directory-as-output: only require existence (and that it IS a directory).
      // Empty directories are valid outputs for setup tasks; their files are
      // produced by later phases.
      try {
        const stat = await Bun.file(abs).stat()
        if (!stat.isDirectory()) {
          return `Output declared as directory but exists as file: ${rel}`
        }
      } catch {
        return `Output directory declared but not found: ${rel}`
      }
      continue
    }
    const f = Bun.file(abs)
    if (!(await f.exists()) || f.size === 0) {
      return `Output file declared but not found or empty: ${rel}`
    }
  }
  return null
}

/**
 * Gate 4 — validate flow.json shape, phase-aware.
 *
 * For workspace-setup tasks: require only `networks` and `accounts` (each
 * non-empty). `contracts` and `deployments` may be absent or empty — they
 * will be populated by later phases (writers, deployer).
 *
 * For all other tasks: require all four top-level keys and cross-reference
 * deployments against accounts and networks.
 *
 * Returns null on success, or an error string describing the problem.
 */
async function validateFlowJson(storyRelPath: string): Promise<string | null> {
  const flowJsonPath = path.join(Instance.worktree, "flow.json")
  const f = Bun.file(flowJsonPath)
  if (!(await f.exists())) {
    return "flow.json not found at workspace root — workspace-setup task cannot be marked done."
  }
  let parsed: Record<string, unknown>
  try {
    parsed = (await f.json()) as Record<string, unknown>
  } catch {
    return "flow.json is not valid JSON — parse error."
  }

  // Always required: networks and accounts with at least one entry each.
  if (!parsed.networks || Object.keys(parsed.networks as Record<string, unknown>).length === 0) {
    return "flow.json: 'networks' missing or empty"
  }
  if (!parsed.accounts || Object.keys(parsed.accounts as Record<string, unknown>).length === 0) {
    return "flow.json: 'accounts' missing or empty"
  }

  // Workspace-setup phase: contracts and deployments are not yet written.
  // Accept absent, empty-object, or partially-filled deployments.
  if (await isWorkspaceSetupTask(storyRelPath)) {
    return null
  }

  // Strict checks for post-workspace-setup phases (writers, deployer, etc.).
  if (!parsed.contracts) return `flow.json missing required key: "contracts"`
  if (!parsed.deployments) return `flow.json missing required key: "deployments"`

  const deployments = parsed.deployments as Record<string, unknown>
  const accounts = parsed.accounts as Record<string, unknown>
  if (typeof deployments !== "object" || deployments === null) {
    return `flow.json "deployments" must be an object`
  }
  const networkKeys = Object.keys(deployments)
  if (networkKeys.length === 0) {
    return `flow.json "deployments" has no network keys — at least one network must be configured.`
  }
  for (const network of networkKeys) {
    const networkMap = deployments[network]
    if (typeof networkMap !== "object" || networkMap === null) {
      return `flow.json "deployments.${network}" must be an object mapping accounts to contract arrays.`
    }
    const accountKeys = Object.keys(networkMap as Record<string, unknown>)
    if (accountKeys.length === 0) {
      return `flow.json "deployments.${network}" has no account entries.`
    }
    for (const accountKey of accountKeys) {
      if (!(accountKey in (accounts ?? {}))) {
        return `flow.json "deployments.${network}" references account "${accountKey}" which is not declared in "accounts".`
      }
      const contracts = (networkMap as Record<string, unknown>)[accountKey]
      if (!Array.isArray(contracts) || contracts.length === 0) {
        return `flow.json "deployments.${network}.${accountKey}" must list at least one contract.`
      }
    }
  }
  return null
}

/**
 * Returns true when the story's filename or agent field marks it as a
 * workspace-setup task. Used to gate the flow.json shape check (Gate 4).
 */
async function isWorkspaceSetupTask(storyRelPath: string): Promise<boolean> {
  const basename = path.basename(storyRelPath)
  if (/^T\w*-workspace-setup/i.test(basename)) return true
  const storyAbs = path.join(Instance.worktree, storyRelPath)
  const f = Bun.file(storyAbs)
  if (!(await f.exists())) return false
  const content = await f.text()
  return /\*\*Agent:\*\*\s*flow-workspace-setup/i.test(content)
}

/**
 * Check whether the story's ## Notes section contains at least one line that
 * looks like captured command output (a lint pass, test result, deploy
 * confirmation, etc.). Returns true when evidence is present or when the
 * check cannot be performed (file missing, notes section absent). Returns
 * false only when Notes is clearly empty or contains only a placeholder dash.
 *
 * This is a soft heuristic — we accept any non-trivial Notes content as
 * evidence. The intent is to catch agents that report DONE without running
 * their verification command and capturing output.
 */
async function hasVerificationEvidence(storyRelPath: string): Promise<boolean> {
  const storyAbs = path.join(Instance.worktree, storyRelPath)
  const file = Bun.file(storyAbs)
  if (!(await file.exists())) return true // graceful fallthrough
  const content = await file.text()
  const notesMatch = content.match(/##\s+Notes\s*\n([\s\S]*?)(?=\n##\s+|\n#\s+|$)/)
  if (!notesMatch || notesMatch[1] === undefined) return true // no Notes section — fallthrough
  const notesBody = notesMatch[1].trim()
  // Empty notes or single placeholder dash counts as no evidence
  if (notesBody === "" || notesBody === "—" || notesBody === "-") return false
  // Any substantive content (multiple non-whitespace chars) counts as evidence
  return notesBody.replace(/\s/g, "").length > 10
}

/**
 * Parse `## Output files` bullet list from the story file. Returns the list
 * of relative file paths (whatever the story declared). Returns an empty
 * array when the section is missing.
 */
async function readOutputFiles(storyRelPath: string): Promise<string[]> {
  const storyAbs = path.join(Instance.worktree, storyRelPath)
  const file = Bun.file(storyAbs)
  if (!(await file.exists())) return []
  const content = await file.text()
  const sectionMatch = content.match(/##\s+Output files\s*\n([\s\S]*?)(?=\n##\s+|\n#\s+|$)/)
  if (!sectionMatch || !sectionMatch[1]) return []
  const out: string[] = []
  for (const rawLine of sectionMatch[1].split("\n")) {
    const m = rawLine.match(/^\s*-\s+(.+?)\s*$/)
    if (m && m[1]) out.push(m[1].trim())
  }
  return out
}

/**
 * Hard gate — count `[x]` vs `[ ]` lines under the story's `## Checklist`
 * section. update_plan refuses to mark a task done while the story has
 * unchecked items. Returns null if the story or checklist is missing.
 */
async function readChecklistProgress(
  storyRelPath: string,
): Promise<{ done: number; total: number } | null> {
  const storyAbs = path.join(Instance.worktree, storyRelPath)
  const file = Bun.file(storyAbs)
  if (!(await file.exists())) return null
  const content = await file.text()
  const sectionMatch = content.match(/##\s+Checklist\s*\n([\s\S]*?)(?=\n##\s+|\n#\s+|$)/)
  if (!sectionMatch || !sectionMatch[1]) return null
  const body = sectionMatch[1]
  let done = 0
  let total = 0
  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim()
    // Match common bullet checkbox forms: "- [x]", "- [ ]", "* [x]", "1. [x]".
    if (/^(?:-|\*|\d+\.)\s*\[x\]/i.test(line)) {
      done++
      total++
    } else if (/^(?:-|\*|\d+\.)\s*\[\s\]/.test(line)) {
      total++
    }
  }
  if (total === 0) return null
  return { done, total }
}

export const UpdatePlanTool = Tool.define("update_plan", {
  description:
    "Mark a task in PLAN.md as done or blocked. Atomic update by task ID. " +
    "Use this when an agent has reported DONE on a task and you have verified the output by re-executing the relevant commands. " +
    "Only the orchestrator should call this tool.",
  parameters: z.object({
    task_id: z.string().describe("Task ID from PLAN.md, e.g. 'T02'"),
    status: z.enum(["done", "blocked"]).describe("'done' marks [x], 'blocked' marks [!]"),
    note: z
      .string()
      .optional()
      .describe("Optional one-line note appended after the task line as a markdown comment"),
  }),
  async execute(params, _ctx) {
    const planPath = path.join(Instance.worktree, ".opencode", "plans", "PLAN.md")
    const file = Bun.file(planPath)
    const exists = await file.exists()
    if (!exists) {
      return {
        title: "PLAN.md not found",
        output: `No plan file at ${planPath}. Write PLAN.md before calling update_plan.`,
        metadata: { task_id: params.task_id, status: params.status, error: "missing_plan" },
      }
    }
    const content = await file.text()
    const lines = content.split("\n")
    const marker = params.status === "done" ? "x" : "!"
    const taskRegex = new RegExp(`^(\\s*-\\s*)\\[[ x!]\\](\\s+${params.task_id}\\s+·)`)

    // Verification gate — only when marking done. Skip for "blocked".
    if (params.status === "done") {
      const taskLine = lines.find((l) => l.match(taskRegex))
      const storyMatch = taskLine?.match(/→\s*(stories\/\S+\.md)/)
      if (storyMatch && storyMatch[1]) {
        const storyRelPath = path.join(".opencode", "plans", storyMatch[1])

        // Gate 2 — Output file existence check
        const outputExistErr = await verifyOutputFilesExist(storyRelPath)
        if (outputExistErr) {
          return {
            title: `Cannot mark ${params.task_id} done — output file missing`,
            output:
              `update_plan rejected: ${outputExistErr}\n\n` +
              `Ensure all declared output files exist and are non-empty before marking done.`,
            metadata: {
              task_id: params.task_id,
              status: params.status,
              error: "output_file_missing",
            },
          }
        }

        const verifyInfo = await readVerificationCommand(storyRelPath)
        if (verifyInfo) {
          // Lock gate — reject if Command or expectedPattern was mutated since
          // the first time this task was verified.
          const lockResult = await checkVerificationLock(params.task_id, verifyInfo)
          if (lockResult) return lockResult

          const timeoutMs = await readVerificationTimeoutMs(storyRelPath)
          const proc = Bun.spawn(["bash", "-c", verifyInfo.cmd], {
            cwd: Instance.worktree,
            stdout: "pipe",
            stderr: "pipe",
            timeout: timeoutMs,
          })
          const stdout = await new Response(proc.stdout).text()
          const stderr = await new Response(proc.stderr).text()
          const exitCode = await proc.exited
          if (exitCode !== 0) {
            return {
              title: `Verification FAILED for ${params.task_id}`,
              output:
                `Cannot mark ${params.task_id} done.\n\n` +
                `Command: ${verifyInfo.cmd}\n` +
                `Exit: ${exitCode}\n\n` +
                `Stdout:\n${stdout}\n\n` +
                `Stderr:\n${stderr}\n\n` +
                `Fix the underlying issue (or message the responsible agent), then retry update_plan.`,
              metadata: {
                task_id: params.task_id,
                status: params.status,
                error: "verification_failed",
              },
            }
          }
          // Gate 9 — Verification output pattern check
          if (verifyInfo.expectedPattern) {
            const pattern = new RegExp(verifyInfo.expectedPattern, "i")
            if (!pattern.test(stdout)) {
              return {
                title: `Verification pattern mismatch for ${params.task_id}`,
                output:
                  `Command exited 0 but stdout did not match expected pattern '${verifyInfo.expectedPattern}'.\n\n` +
                  `Got: ${stdout.slice(0, 200)}`,
                metadata: {
                  task_id: params.task_id,
                  status: params.status,
                  error: "verification_pattern_mismatch",
                },
              }
            }
          }
          // Evidence gate — the agent must have captured some output in
          // the story's ## Notes section. An empty Notes section alongside
          // a declared Command suggests the agent never ran the command.
          // This is a soft heuristic: any non-trivial Notes content passes.
          const hasEvidence = await hasVerificationEvidence(storyRelPath)
          if (!hasEvidence) {
            return {
              title: `update_plan rejected: no verification evidence for ${params.task_id}`,
              output:
                `update_plan rejected: task ${params.task_id} declares Command "${verifyInfo.cmd}" ` +
                `but no output captured in story Notes or recent inbox messages. ` +
                `Run the command, paste the output into the story ## Notes section, then retry.`,
              metadata: {
                task_id: params.task_id,
                status: params.status,
                error: "no_verification_evidence",
              },
            }
          }
        }
        // Gate 4 — flow.json shape validation (phase-aware)
        if (await isWorkspaceSetupTask(storyRelPath)) {
          const flowJsonErr = await validateFlowJson(storyRelPath)
          if (flowJsonErr) {
            return {
              title: `Cannot mark ${params.task_id} done — flow.json invalid`,
              output:
                `update_plan rejected: flow.json shape check failed.\n\n${flowJsonErr}\n\n` +
                `Fix flow.json and retry update_plan.`,
              metadata: {
                task_id: params.task_id,
                status: params.status,
                error: "flow_json_invalid",
              },
            }
          }
        }
        // Hard checklist gate — refuse the update if the story has unticked
        // items. The orchestrator must either get the agent to complete the
        // remaining items, or mark the task blocked with a reason.
        const progress = await readChecklistProgress(storyRelPath)
        if (progress && progress.done < progress.total) {
          const remaining = progress.total - progress.done
          return {
            title: `Cannot mark ${params.task_id} done`,
            output:
              `Story checklist for ${params.task_id} is ${progress.done}/${progress.total} ticked. ` +
              `${remaining} items remain unchecked.\n\n` +
              `Either:\n` +
              `  1. Get the responsible agent to complete the remaining items and tick them, OR\n` +
              `  2. Mark the task blocked with: update_plan(task_id, "blocked", note: "<reason>")\n\n` +
              `update_plan does not silently accept incomplete work.`,
            metadata: {
              task_id: params.task_id,
              status: params.status,
              error: "checklist_incomplete",
              done: progress.done,
              total: progress.total,
            },
          }
        }
        // Test-stub detection — for any output file ending in `_test.cdc`,
        // refuse if it contains `Test.assert(true)` stubs or no test
        // functions. The verification command (`flow test`) cannot tell
        // these apart from real tests.
        const outputFiles = await readOutputFiles(storyRelPath)
        const testFiles = outputFiles
          .map((f) => normalizeOutputPath(f).cleaned)
          .filter((p) => p.endsWith("_test.cdc"))
        for (const file of testFiles) {
          const filePath = path.join(Instance.worktree, file)
          const testFile = Bun.file(filePath)
          if (!(await testFile.exists())) continue
          const testContent = await testFile.text()
          const stubs = testContent.match(/Test\.assert\(\s*true\s*\)/g) || []
          // Cadence convention is camelCase (`fun testSetup`); some writers use
          // snake_case (`fun test_setup`). The Flow test runner discovers both,
          // so accept both — the strict `test_` prefix would reject valid
          // camelCase test files even when every test passes.
          const realTestFns = (testContent.match(/access\(all\)\s+fun\s+test(?:_|[A-Z])/g) || []).length
          if (stubs.length > 0) {
            return {
              title: `Cannot mark ${params.task_id} done — ${stubs.length} test stub(s) detected`,
              output:
                `${file} contains ${stubs.length} occurrences of Test.assert(true).\n\n` +
                `These pass exit-code verification but exercise no contract behavior. ` +
                `Real assertions required (Test.assertEqual, Test.expect, Test.expectFailure, etc.).\n\n` +
                `Either:\n` +
                `  1. Get the test architect to write real assertions, OR\n` +
                `  2. Mark blocked: update_plan(task_id, "blocked", note: "test framework limitation: ...").`,
              metadata: {
                task_id: params.task_id,
                status: params.status,
                error: "test_stubs_detected",
                stubs: stubs.length,
                file,
              },
            }
          }
          if (realTestFns === 0) {
            return {
              title: `Cannot mark ${params.task_id} done — no test functions`,
              output:
                `${file} contains no functions matching 'access(all) fun test_*' or 'access(all) fun test<UpperCase>*'.\n` +
                `A test file must declare at least one test function (Cadence convention: camelCase like 'testSetup', or snake_case like 'test_setup'). ` +
                `Mark blocked if the test framework cannot support what's being tested.`,
              metadata: {
                task_id: params.task_id,
                status: params.status,
                error: "no_tests",
                file,
              },
            }
          }
        }
      }
    }

    let matched = false
    const updated = lines.map((line) => {
      if (matched) return line
      const m = line.match(taskRegex)
      if (!m) return line
      matched = true
      let next = line.replace(taskRegex, `$1[${marker}]$2`)
      if (params.note) {
        const stamp = new Date().toISOString()
        next = `${next} <!-- ${params.note} @ ${stamp} -->`
      }
      return next
    })
    if (!matched) {
      return {
        title: `Task ${params.task_id} not found`,
        output: `No task line matching '${params.task_id}' in ${planPath}. Check the task ID.`,
        metadata: { task_id: params.task_id, status: params.status, error: "task_not_found" },
      }
    }
    await Bun.write(planPath, updated.join("\n"))

    const output = `Task ${params.task_id} marked as ${params.status} in PLAN.md`

    const metadata: Record<string, unknown> = {
      task_id: params.task_id,
      status: params.status,
      error: "",
    }

    return {
      title: `Marked ${params.task_id} ${params.status}`,
      output,
      metadata,
    }
  },
})

export const PlanEnterTool = Tool.define("plan_enter", {
  description: ENTER_DESCRIPTION,
  parameters: z.object({
    reason: z
      .string()
      .max(500)
      .optional()
      .describe(
        "Optional context to convey to the planner. Use this when the caller (typically the orchestrator " +
          "detecting a mid-flight pivot) needs the planner to see why the switch is happening — e.g. a scope " +
          "change that invalidates a completed phase, a new feature outside PLAN.md's `## Decided`, or a redo " +
          "request on already-done work. Keep it to one or two sentences (max 500 chars) summarizing the new " +
          "scope and current run state. Omit for normal user-initiated plan entry.",
      ),
  }),
  async execute(params, ctx) {
    const session = await Session.get(ctx.sessionID)
    const plan = path.relative(Instance.worktree, Session.plan(session))

    const answers = await Question.ask({
      sessionID: ctx.sessionID,
      questions: [
        {
          question: `Would you like to switch to the plan agent and create a plan saved to ${plan}?`,
          header: "Plan Mode",
          custom: false,
          options: [
            { label: "Yes", description: "Switch to plan agent for research and planning" },
            { label: "No", description: "Stay with build agent to continue making changes" },
          ],
        },
      ],
      tool: ctx.callID ? { messageID: ctx.messageID, callID: ctx.callID } : undefined,
    })

    const answer = answers[0]?.[0]

    if (answer === "No") throw new Question.RejectedError()

    const model = await getLastModel(ctx.sessionID)

    const reason = params.reason?.trim()
    const text = reason
      ? `User has requested to enter plan mode for a specific reason:\n\n${reason}\n\nSwitch to plan mode and begin planning, taking the above reason into account when designing the plan.`
      : "User has requested to enter plan mode. Switch to plan mode and begin planning."

    // Write a state file so plan_exit can emit a context-aware handoff message.
    // Only write when the reason encodes a pivot mode (amend: / fresh:); omit for
    // the normal initial-planning case so plan_exit defaults to the original message.
    const pivotMode = modeFromReason(reason)
    if (pivotMode !== "initial") {
      const ctxPath = planEnterContextPath(Instance.worktree)
      await fs.mkdir(path.dirname(ctxPath), { recursive: true })
      await fs.writeFile(ctxPath, JSON.stringify({ mode: pivotMode }), "utf8")
    }

    const userMsg: MessageV2.User = {
      id: Identifier.ascending("message"),
      sessionID: ctx.sessionID,
      role: "user",
      time: {
        created: Date.now(),
      },
      agent: "plan",
      model,
    }
    await Session.updateMessage(userMsg)
    await Session.updatePart({
      id: Identifier.ascending("part"),
      messageID: userMsg.id,
      sessionID: ctx.sessionID,
      type: "text",
      text,
      synthetic: true,
    } satisfies MessageV2.TextPart)

    return {
      title: "Switching to plan agent",
      output: `User confirmed to switch to plan mode. A new message has been created to switch you to plan mode. The plan file will be at ${plan}. Begin planning.`,
      metadata: {},
    }
  },
})

/**
 * Extract story file pointers from PLAN.md content.
 *
 * Matches any occurrence of `stories/T<digits>-<slug>.md` where slug is
 * lowercase letters, digits, and hyphens.  Case-insensitive on the slug.
 * Returns a deduplicated list of the matched relative paths.
 *
 * @example
 *   extractStoryPointers("→ stories/T01-foo.md\n[T02](stories/T02-bar-baz.md)")
 *   // ["stories/T01-foo.md", "stories/T02-bar-baz.md"]
 */
export function extractStoryPointers(planContent: string): string[] {
  const re = /stories\/(T\d+-[a-z0-9-]+\.md)/gi
  const seen = new Set<string>()
  const out: string[] = []
  for (const match of planContent.matchAll(re)) {
    const basename = match[1]
    const key = basename.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(`stories/${basename}`)
  }
  return out
}

export const PlanArchiveTool = Tool.define("plan_archive", {
  description:
    "Archive the current iteration's PLAN.md, ALL stories/, ALL verification-locks, " +
    "and audit-findings.md to .opencode/plans/archive/v<N>/. Auto-picks the next " +
    "sequential version if not specified. Sweeps everything — no selective filtering. " +
    "After the call, live stories/ and .verification-locks/ are empty or removed so " +
    "the next iteration starts clean. Refuses to overwrite an existing archive.",
  parameters: z.object({
    version: z
      .string()
      .regex(/^v\d+$/, "version must match 'v<N>' like 'v1', 'v2'")
      .optional()
      .describe("Explicit version label like 'v2'. Omit to auto-detect the next sequential version."),
  }),
  async execute(params, _ctx) {
    const plansDir = path.join(Instance.worktree, ".opencode/plans")
    const archiveDir = path.join(plansDir, "archive")
    await fs.mkdir(archiveDir, { recursive: true })

    let version = params.version
    if (!version) {
      const existing = await fs.readdir(archiveDir).catch(() => [] as string[])
      const nums = existing
        .filter((d) => /^v\d+$/.test(d))
        .map((d) => parseInt(d.slice(1), 10))
      const next = nums.length === 0 ? 1 : Math.max(...nums) + 1
      version = `v${next}`
    }

    const targetDir = path.join(archiveDir, version)
    if (await Bun.file(targetDir).exists()) {
      throw new Error(
        `Archive ${version} already exists at ${targetDir}. ` +
          `Pick a different version or remove the existing archive first.`,
      )
    }

    await fs.mkdir(targetDir, { recursive: true })
    const moved: string[] = []

    // --- PLAN.md ---
    const planPath = path.join(plansDir, "PLAN.md")
    let planContent = ""
    if (await Bun.file(planPath).exists()) {
      planContent = await Bun.file(planPath).text()
      await fs.rename(planPath, path.join(targetDir, "PLAN.md"))
      moved.push("PLAN.md")
    }

    // --- Stories: sweep ALL files in live stories/ regardless of PLAN.md references ---
    // Prior behaviour (8698b7ce3) only moved files referenced in PLAN.md so that
    // pre-drafted v<N+1> stories would not be swept into the prior archive.  That
    // optimisation was invalidated by task-ID reuse: T01-T0N in v<N+1> always
    // collides with the stale v<N> verification locks.  The new contract is:
    //   archive first → then draft v<N+1> stories.
    // Pre-drafting in live stories/ while a prior iteration is still open is no
    // longer supported — all files found at archive time go into the archive.
    const storiesSourceDir = path.join(plansDir, "stories")
    const storiesTargetDir = path.join(targetDir, "stories")

    // Categorise stories for ITERATION_NOTES reporting (helper is still useful).
    const planPointers = new Set(extractStoryPointers(planContent).map((p) => path.basename(p)))
    const referencedStories: string[] = []
    const orphanStories: string[] = []    // on disk but not in PLAN.md
    const orphanPointers: string[] = []   // in PLAN.md but missing on disk

    const allStoryFiles = await fs.readdir(storiesSourceDir).catch(() => [] as string[])
    if (allStoryFiles.length > 0) {
      await fs.mkdir(storiesTargetDir, { recursive: true })
      for (const filename of allStoryFiles) {
        const src = path.join(storiesSourceDir, filename)
        await fs.rename(src, path.join(storiesTargetDir, filename))
        const pointer = `stories/${filename}`
        moved.push(pointer)
        if (planPointers.has(filename)) {
          referencedStories.push(pointer)
        } else {
          orphanStories.push(pointer)
        }
      }
      // Identify pointers in PLAN.md that had no matching file on disk.
      for (const basename of planPointers) {
        if (!allStoryFiles.includes(basename)) {
          orphanPointers.push(`stories/${basename}`)
        }
      }
      // Remove now-empty live stories/ dir (best-effort).
      await fs.rmdir(storiesSourceDir).catch(() => {
        // non-fatal — hidden files or race; next iteration recreates it
      })
    } else {
      // No files on disk; still collect orphan pointers for reporting.
      for (const basename of planPointers) {
        orphanPointers.push(`stories/${basename}`)
      }
    }

    // --- Verification locks: sweep ALL files in .verification-locks/ ---
    // These are keyed by task ID (T01.sha256 / T01.fields.json) and are never
    // versioned.  If not swept they collide with the next iteration's same IDs
    // and cause update_plan to reject v<N+1> stories on a stale hash mismatch.
    const locksSourceDir = path.join(Instance.worktree, ".opencode", ".verification-locks")
    const locksTargetDir = path.join(targetDir, ".verification-locks")
    const archivedLockTaskIds: string[] = []   // T01, T02, … (deduplicated)
    const legacyLocks: string[] = []           // sha256 without sidecar
    const orphanLocks: string[] = []           // locks whose task ID not in PLAN.md

    const allLockFiles = await fs.readdir(locksSourceDir).catch(() => [] as string[])
    if (allLockFiles.length > 0) {
      await fs.mkdir(locksTargetDir, { recursive: true })
      const seenTaskIds = new Set<string>()
      for (const filename of allLockFiles) {
        const src = path.join(locksSourceDir, filename)
        await fs.rename(src, path.join(locksTargetDir, filename))
        moved.push(`.verification-locks/${filename}`)
        // Collect unique task IDs (strip .sha256 / .fields.json suffix).
        const taskId = filename.replace(/\.(sha256|fields\.json)$/, "")
        if (!seenTaskIds.has(taskId)) {
          seenTaskIds.add(taskId)
          archivedLockTaskIds.push(taskId)
          // Classify as orphan lock if taskId not referenced in any story pointer.
          // planPointers contains basenames like "T01-foo.md"; extract the T-prefix.
          const matchedByPlan = [...planPointers].some((b) => b.startsWith(`${taskId}-`) || b === `${taskId}.md`)
          if (!matchedByPlan) {
            orphanLocks.push(taskId)
          }
        }
      }
      // Flag task IDs that have a sha256 but no sidecar (pre-b94bcde32 legacy).
      for (const taskId of archivedLockTaskIds) {
        const hasSha256 = allLockFiles.includes(`${taskId}.sha256`)
        const hasSidecar = allLockFiles.includes(`${taskId}.fields.json`)
        if (hasSha256 && !hasSidecar) {
          legacyLocks.push(taskId)
        }
      }
      // Remove now-empty live locks/ dir (best-effort).
      await fs.rmdir(locksSourceDir).catch(() => {
        // non-fatal — hidden files or race; next iteration recreates it
      })
    }

    // --- Audit findings (copy, not move) ---
    const auditPath = path.join(Instance.worktree, ".opencode/reports/audit-findings.md")
    if (await Bun.file(auditPath).exists()) {
      await fs.copyFile(auditPath, path.join(targetDir, "audit-findings.md"))
      moved.push("audit-findings.md (copy)")
    }

    if (moved.length === 0) {
      await fs.rmdir(targetDir)
      const metadata: { version: string; archived: string[]; archive_dir?: string } = {
        version,
        archived: [],
      }
      return {
        title: "Nothing to archive",
        output: "No PLAN.md, no stories/, no .verification-locks/, no audit-findings.md found.",
        metadata,
      }
    }

    // --- Build structured ## Archived state section for ITERATION_NOTES.md ---
    const lines: string[] = ["\n## Archived state\n"]

    lines.push("### Stories referenced in PLAN.md")
    if (referencedStories.length > 0) {
      referencedStories.forEach((f) => lines.push(`- ${f}`))
    } else {
      lines.push("- (none)")
    }

    lines.push("\n### Stories archived as orphans (on disk but not in PLAN.md)")
    if (orphanStories.length > 0) {
      orphanStories.forEach((f) => lines.push(`- ${f}`))
    } else {
      lines.push("- (none)")
    }

    lines.push("\n### Orphan pointers in PLAN.md (referenced but missing on disk)")
    if (orphanPointers.length > 0) {
      orphanPointers.forEach((f) => lines.push(`- ${f} ⚠️ file was missing`))
    } else {
      lines.push("- (none)")
    }

    lines.push("\n### Verification locks archived")
    if (archivedLockTaskIds.length > 0) {
      archivedLockTaskIds.forEach((id) => {
        const isOrphan = orphanLocks.includes(id) ? " (orphan — task ID not in PLAN.md)" : ""
        const isLegacy = legacyLocks.includes(id) ? " (legacy — sha256 only, no sidecar)" : ""
        lines.push(`- ${id}${isOrphan}${isLegacy}`)
      })
    } else {
      lines.push("- (none)")
    }
    lines.push("")

    const archivedStateSection = lines.join("\n")

    // Append to ITERATION_NOTES.md (planner may have written content before calling plan_archive).
    const iterationNotesPath = path.join(targetDir, "ITERATION_NOTES.md")
    const existingNotes = await Bun.file(iterationNotesPath)
      .text()
      .catch(() => "")
    await Bun.write(iterationNotesPath, existingNotes + archivedStateSection)

    const metadata: { version: string; archived: string[]; archive_dir?: string } = {
      version,
      archived: moved,
      archive_dir: `.opencode/plans/archive/${version}`,
    }
    return {
      title: `Archived → ${version}`,
      output:
        `Archived to .opencode/plans/archive/${version}/:\n` +
        moved.map((f) => `  - ${f}`).join("\n") +
        `\n\nNext: write .opencode/plans/archive/${version}/ITERATION_NOTES.md summarizing ` +
        `what shipped, audit verdict, deferred items, and pivot context.`,
      metadata,
    }
  },
})
