import z from "zod"
import path from "path"
import fs from "fs/promises"
import { Tool } from "./tool"
import { Instance } from "../project/instance"

/**
 * update_story_command — single authorized path to rewrite a Command line
 * under ## Verification after lock capture.
 *
 * When a writer discovers the locked Command is wrong (e.g. wrong path,
 * wrong flag), they emit COMMAND_REWRITE_NEEDED. The orchestrator routes
 * it to the planner, who validates the proposal and calls this tool.
 *
 * The tool:
 *   1. Validates taskId maps to a real story file.
 *   2. Rewrites the Command: line inside ## Verification, preserving all
 *      other fields (Timeout, ExpectedPattern, etc.).
 *   3. Atomically deletes <taskId>.sha256 and <taskId>.fields.json so the
 *      next update_plan call re-fingerprints cleanly. ENOENT on either file
 *      is tolerated (no lock present is fine).
 *
 * Gated to the plan agent only via agent.ts permission block.
 * Operators may continue to rm lock files manually when needed.
 */
export const UpdateStoryCommandTool = Tool.define("update_story_command", {
  description:
    "Rewrite the Command: line in a story's ## Verification block and atomically " +
    "delete the paired verification lock files (<taskId>.sha256 + <taskId>.fields.json). " +
    "This is the ONLY authorized path to mutate a Command: line after lock capture. " +
    "Gated to the plan agent. Writers must emit COMMAND_REWRITE_NEEDED and route " +
    "through the orchestrator → planner rather than editing the story directly.",
  parameters: z.object({
    taskId: z
      .string()
      .regex(/^T\d+$/, "taskId must match 'T<N>' like 'T01', 'T05'")
      .describe("Task identifier, e.g. 'T01'. Must match an existing story file."),
    newCommand: z
      .string()
      .min(1, "newCommand must not be empty")
      .describe("The replacement Command value. Plain shell command — do not wrap in backticks."),
  }),
  async execute(params, _ctx) {
    const { taskId, newCommand } = params

    // Locate the story file — glob for T<id>-*.md
    const storiesDir = path.join(Instance.worktree, ".opencode", "plans", "stories")
    let storyFiles: string[]
    try {
      storyFiles = await fs.readdir(storiesDir)
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === "ENOENT") {
        return {
          title: `update_story_command failed: stories directory not found`,
          output: `No stories directory at ${storiesDir}. Is there an active plan?`,
          metadata: { error: "stories_dir_missing", taskId } as Record<string, unknown>,
        }
      }
      throw err
    }

    const prefix = `${taskId}-`
    const match = storyFiles.find((f) => f.startsWith(prefix) && f.endsWith(".md"))
    if (!match) {
      // Also accept exact match like "T01.md" (unusual but possible)
      const exact = storyFiles.find((f) => f === `${taskId}.md`)
      if (!exact) {
        return {
          title: `update_story_command failed: story not found for ${taskId}`,
          output:
            `No story file matching '${taskId}-*.md' or '${taskId}.md' found in ${storiesDir}.\n` +
            `Available files: ${storyFiles.join(", ") || "(none)"}`,
          metadata: { error: "story_not_found", taskId } as Record<string, unknown>,
        }
      }
    }

    const storyFile = match ?? `${taskId}.md`
    const storyPath = path.join(storiesDir, storyFile)

    // Read current story content
    let content: string
    try {
      content = await fs.readFile(storyPath, "utf8")
    } catch (err: unknown) {
      throw new Error(`Failed to read story file ${storyPath}: ${String(err)}`)
    }

    // Normalize line endings
    const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n")

    // Locate ## Verification block
    const blockMatch = normalized.match(/##\s+Verification\s*\n([\s\S]*?)(?=\n##\s+|\n#\s+|$)/)
    if (!blockMatch) {
      return {
        title: `update_story_command failed: no ## Verification block in ${storyFile}`,
        output: `Story file ${storyFile} does not contain a ## Verification section.`,
        metadata: { error: "no_verification_block", taskId, storyFile } as Record<string, unknown>,
      }
    }

    const blockBody = blockMatch[1]
    if (!blockBody.match(/^Command:\s*.+$/m)) {
      return {
        title: `update_story_command failed: no Command: line in ${storyFile}`,
        output: `The ## Verification block in ${storyFile} does not contain a Command: line.`,
        metadata: { error: "no_command_line", taskId, storyFile } as Record<string, unknown>,
      }
    }

    // Replace the Command: line, preserving all other content
    const updatedBlock = blockBody.replace(/^(Command:\s*)(.+)$/m, `$1${newCommand}`)
    const updatedContent = normalized.replace(blockMatch[1], updatedBlock)

    // Write back
    await fs.writeFile(storyPath, updatedContent, "utf8")

    // Delete paired lock files (ENOENT is OK)
    const locksDir = path.join(Instance.worktree, ".opencode", ".verification-locks")
    const lockFile = path.join(locksDir, `${taskId}.sha256`)
    const fieldsFile = path.join(locksDir, `${taskId}.fields.json`)

    const deleted: string[] = []
    const notFound: string[] = []

    for (const [file, label] of [
      [lockFile, `${taskId}.sha256`],
      [fieldsFile, `${taskId}.fields.json`],
    ] as Array<[string, string]>) {
      try {
        await fs.unlink(file)
        deleted.push(label)
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === "ENOENT") {
          notFound.push(label)
        } else {
          throw new Error(`Failed to delete lock file ${file}: ${String(err)}`)
        }
      }
    }

    const lockSummary =
      deleted.length > 0
        ? `Deleted lock files: ${deleted.join(", ")}.`
        : `No lock files found (${notFound.join(", ")}) — none to delete.`

    return {
      title: `update_story_command: ${taskId} Command updated`,
      output:
        `Story: ${storyFile}\n` +
        `Command rewritten to: ${newCommand}\n` +
        `${lockSummary}\n` +
        `\nThe next update_plan call will re-fingerprint the new Command cleanly.`,
      metadata: {
        taskId,
        storyFile,
        newCommand,
        locksDeleted: deleted,
        locksNotFound: notFound,
      } as Record<string, unknown>,
    }
  },
})
