import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { Log } from "../util/log"
import { Instance } from "../project/instance"
import { Session } from "../session"
import path from "path"

const log = Log.create({ service: "plugin.story-creation-block" })

const STORY_PATH_RE = /^\.opencode\/plans\/stories\/T\d+[^/]*\.md$/

const WRITE_TOOLS = new Set(["write", "edit", "multiedit", "apply_patch"])

/**
 * Block agents from CREATING story files. Only the planner agent owns story
 * authoring. When a writer (or other sub-agent) gets a spawn prompt with a
 * wrong/paraphrased story filename and tries to Read it, the Read fails. The
 * model's instinct is then to Write a new story file at that path — silently
 * forking the source of truth into multiple competing copies.
 *
 * This hook intercepts any Edit/Write/MultiEdit/apply_patch on a path matching
 * `.opencode/plans/stories/T<NN>...md` and rejects the operation if the file
 * did not exist before the tool call. Writers may UPDATE their own existing
 * story (Status / Currently / etc.) but cannot CREATE new story files.
 *
 * The error guides the agent to glob for the existing story by Task ID prefix.
 */
export async function StoryCreationBlockPlugin(_input: PluginInput): Promise<Hooks> {
  return {
    "tool.execute.before": async (input, output) => {
      if (!WRITE_TOOLS.has(input.tool)) return

      // Extract the target path from tool args. Different tools use different keys.
      const args = output.args as { filePath?: string; filepath?: string; file_path?: string } | undefined
      const raw = args?.filePath ?? args?.filepath ?? args?.file_path
      if (!raw) return

      const rel = path.isAbsolute(raw) ? path.relative(Instance.worktree, raw) : raw
      // Normalize separators to forward slashes for the regex
      const normalized = rel.replace(/\\/g, "/")
      if (!STORY_PATH_RE.test(normalized)) return

      // Check whether the file existed BEFORE this tool call.
      const abs = path.isAbsolute(raw) ? raw : path.join(Instance.worktree, rel)
      const exists = await Bun.file(abs).exists()
      if (exists) return // Updating an existing story is allowed.

      // Planner is the legitimate creator of story files. Identify by the
      // most recent user-message's agent field on this session.
      try {
        const msgs = await Session.messages({ sessionID: input.sessionID })
        const lastUser = msgs.findLast((m) => m.info.role === "user")
        const userInfo = lastUser?.info as { agent?: string } | undefined
        const agent = userInfo?.agent ?? ""
        if (agent === "plan" || agent === "planner") return // Allow planner to author stories.
      } catch {
        // If we can't determine the agent, fall through to the block — safer
        // to occasionally fail-loud than to silently let a non-planner create stories.
      }

      // It's a new story file by a non-planner agent — block creation.
      const taskIdMatch = normalized.match(/T(\d+)/)
      const taskId = taskIdMatch ? `T${taskIdMatch[1]}` : "T<NN>"
      log.warn("story creation blocked", {
        sessionID: input.sessionID,
        attemptedPath: normalized,
        taskId,
      })
      throw new Error(
        `STORY_CREATION_BLOCKED: only the planner agent creates story files at ${normalized}. ` +
          `If you are looking for your assigned story by Task ID ${taskId}, do NOT create a new file at ` +
          `the path the orchestrator passed (it may have paraphrased the filename). ` +
          `Instead, glob the actual story file: \`ls .opencode/plans/stories/${taskId}*.md\` and read whatever comes back. ` +
          `Then update THAT existing story file — never create a new one.`,
      )
    },
  }
}
