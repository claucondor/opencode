import z from "zod"
import path from "path"
import { Tool } from "./tool"
import { Question } from "../question"
import { Session } from "../session"
import { MessageV2 } from "../session/message-v2"
import { Identifier } from "../id/id"
import { Provider } from "../provider/provider"
import { Instance } from "../project/instance"
import EXIT_DESCRIPTION from "./plan-exit.txt"
import ENTER_DESCRIPTION from "./plan-enter.txt"

async function getLastModel(sessionID: string) {
  for await (const item of MessageV2.stream(sessionID)) {
    if (item.info.role === "user" && item.info.model) return item.info.model
  }
  return Provider.defaultModel()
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
      text:
        target === "orchestrator"
          ? `The plan at ${plan} has been approved. Build a team and execute the plan.`
          : `The plan at ${plan} has been approved, you can now edit files. Execute the plan`,
      synthetic: true,
    } satisfies MessageV2.TextPart)

    return {
      title: `Switching to ${target} agent`,
      output: `User selected ${target}. Wait for further instructions.`,
      metadata: { target },
    }
  },
})

async function readVerificationCommand(storyRelPath: string): Promise<string | null> {
  const storyAbs = path.join(Instance.worktree, storyRelPath)
  const file = Bun.file(storyAbs)
  if (!(await file.exists())) return null
  const content = await file.text()
  const match = content.match(/##\s+Verification\s*\n[\s\S]*?Command:\s*(.+?)$/m)
  return match ? match[1].trim() : null
}

/**
 * Soft signal — count `[x]` vs `[ ]` lines under the story's `## Checklist`
 * section. The orchestrator gets a warning when marking a task done while the
 * story has unchecked items; this never blocks the update (the verify command
 * remains the hard gate). Returns null if the story or checklist is missing.
 */
async function readChecklistProgress(
  storyRelPath: string,
): Promise<{ done: number; total: number } | null> {
  const storyAbs = path.join(Instance.worktree, storyRelPath)
  const file = Bun.file(storyAbs)
  if (!(await file.exists())) return null
  const content = await file.text()
  const sectionMatch = content.match(/##\s+Checklist\s*\n([\s\S]*?)(?=\n##\s+|\n#\s+|$)/)
  if (!sectionMatch) return null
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

    // Track checklist completeness — soft warning surfaced after the update.
    // Verification (the hard gate) still runs first; this only annotates the result.
    let checklistIncomplete: { done: number; total: number } | null = null

    // Verification gate — only when marking done. Skip for "blocked".
    if (params.status === "done") {
      const taskLine = lines.find((l) => l.match(taskRegex))
      const storyMatch = taskLine?.match(/→\s*(stories\/\S+\.md)/)
      if (storyMatch) {
        const storyRelPath = path.join(".opencode", "plans", storyMatch[1])
        const verifyCmd = await readVerificationCommand(storyRelPath)
        if (verifyCmd) {
          const proc = Bun.spawn(["bash", "-c", verifyCmd], {
            cwd: Instance.worktree,
            stdout: "pipe",
            stderr: "pipe",
          })
          const stdout = await new Response(proc.stdout).text()
          const stderr = await new Response(proc.stderr).text()
          const exitCode = await proc.exited
          if (exitCode !== 0) {
            return {
              title: `Verification FAILED for ${params.task_id}`,
              output:
                `Cannot mark ${params.task_id} done.\n\n` +
                `Command: ${verifyCmd}\n` +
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
        }
        // Soft signal — checklist incompleteness becomes a warning appended to
        // the success output. The task still gets marked done; this is informational.
        const progress = await readChecklistProgress(storyRelPath)
        if (progress && progress.done < progress.total) {
          checklistIncomplete = progress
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

    let output = `Task ${params.task_id} marked as ${params.status} in PLAN.md`
    if (checklistIncomplete) {
      const unchecked = checklistIncomplete.total - checklistIncomplete.done
      output +=
        `\n\n⚠ Warning: story checklist for ${params.task_id} has ${unchecked}/${checklistIncomplete.total}` +
        ` items unchecked. Consider following up with the responsible agent.`
    }

    const metadata: Record<string, unknown> = {
      task_id: params.task_id,
      status: params.status,
      error: "",
    }
    if (checklistIncomplete) {
      metadata.checklistIncomplete = checklistIncomplete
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
  parameters: z.object({}),
  async execute(_params, ctx) {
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
      text: "User has requested to enter plan mode. Switch to plan mode and begin planning.",
      synthetic: true,
    } satisfies MessageV2.TextPart)

    return {
      title: "Switching to plan agent",
      output: `User confirmed to switch to plan mode. A new message has been created to switch you to plan mode. The plan file will be at ${plan}. Begin planning.`,
      metadata: {},
    }
  },
})
