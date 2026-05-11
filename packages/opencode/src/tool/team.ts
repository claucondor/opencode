import z from "zod"
import path from "path"
import fs from "fs/promises"
import { Tool } from "./tool"
import { Team, TeamTasks, WRITE_TOOLS, auditMemberFiles, type TeamTask, type WakeSubscription } from "../team"
import { PermissionNext } from "../permission/next"
import { TeamMessaging } from "../team/messaging"
import { Inbox } from "../team/inbox"
import { Session } from "../session"
import { SessionPrompt } from "../session/prompt"
import { Agent } from "../agent/agent"
import { Provider } from "../provider/provider"
import { Instance } from "../project/instance"
import { Bus } from "../bus"
import { TeamEvent, WakeSubscription as WakeSubscriptionSchema } from "../team/events"
import { Global } from "../global"
import { Log } from "../util/log"

const teamToolLog = Log.create({ service: "team-tool" })

// ---------------------------------------------------------------------------
// Gate 1 — Handoff Block format validation
// ---------------------------------------------------------------------------

/**
 * Validates that a handoff message directed to "lead" from a sub-agent
 * contains all five required Handoff Block fields. Only applied when the
 * message body contains a Status: DONE/PARTIAL/BLOCKED marker — which
 * uniquely identifies a Handoff Block rather than a normal coordination msg.
 *
 * Returns null on success, or an error string listing the missing fields.
 */
function validateHandoffBlock(text: string): string | null {
  // Only validate messages that look like a Handoff Block.
  if (!/Status:\s*(DONE|PARTIAL|BLOCKED)/i.test(text)) return null
  const required = [
    "Status:",
    "Output files:",
    "Verification:",
    "Coverage:",
    "Open issues:",
  ]
  const missing = required.filter((field) => {
    const escaped = field.replace(":", "\\:")
    return !new RegExp(`^${escaped}`, "im").test(text)
  })
  if (missing.length === 0) return null
  return `Handoff rejected: missing fields [${missing.join(", ")}]. Use the strict 5-field template.`
}

// ---------------------------------------------------------------------------
// Gate 6 — PLAN.md vs story Status drift detection
// ---------------------------------------------------------------------------

type DriftItem = {
  taskId: string
  storyStatus: string
  planStatus: string
  type: "verify_debt" | "ghost_done"
}

/**
 * Scans all story files under .opencode/plans/stories/ and compares each
 * story's Status field against the corresponding PLAN.md checkbox marker.
 *
 * Drift types:
 *   verify_debt — story says "done" but PLAN.md has [ ] (orchestrator skipped update_plan)
 *   ghost_done  — story says "in_progress" or "pending" but PLAN.md has [x]
 *
 * Returns only the drift cases. Empty array means no drift detected.
 */
async function scanPlanStoryDrift(): Promise<DriftItem[]> {
  const drift: DriftItem[] = []
  try {
    // Read PLAN.md once
    const planPath = path.join(Instance.worktree, ".opencode", "plans", "PLAN.md")
    const planFile = Bun.file(planPath)
    if (!(await planFile.exists())) return []
    const planContent = await planFile.text()

    // Build map: taskId -> planStatus (" " | "x" | "!")
    const planMap = new Map<string, string>()
    for (const line of planContent.split("\n")) {
      const m = line.match(/^\s*-\s*\[([x! ])\]\s+(T\d+)\b/)
      if (m && m[1] !== undefined && m[2]) {
        planMap.set(m[2], m[1])
      }
    }
    if (planMap.size === 0) return []

    // Scan story files
    const storyGlob = new Bun.Glob(".opencode/plans/stories/T*.md")
    const allStories = await Array.fromAsync(
      storyGlob.scan({ cwd: Instance.worktree, absolute: true }),
    )

    for (const storyAbsPath of allStories) {
      try {
        // Extract task ID from filename (e.g. "T03-workspace-setup.md" -> "T03")
        const basename = path.basename(storyAbsPath)
        const taskIdMatch = basename.match(/^(T\d+)[-.]/)
        if (!taskIdMatch || !taskIdMatch[1]) continue
        const taskId = taskIdMatch[1]

        // Only check tasks that exist in PLAN.md
        if (!planMap.has(taskId)) continue
        const planStatusChar = planMap.get(taskId)!

        const content = await Bun.file(storyAbsPath).text()
        const statusMatch = content.match(/\*\*Status:\*\*\s*(\w+)/)
        if (!statusMatch || !statusMatch[1]) continue
        const storyStatus = statusMatch[1].trim().toLowerCase()

        // Detect drift cases
        if (storyStatus === "done" && planStatusChar === " ") {
          drift.push({ taskId, storyStatus, planStatus: "[ ]", type: "verify_debt" })
        } else if ((storyStatus === "in_progress" || storyStatus === "pending") && planStatusChar === "x") {
          drift.push({ taskId, storyStatus, planStatus: "[x]", type: "ghost_done" })
        }
      } catch {
        // skip unreadable story
      }
    }
  } catch {
    // no plans directory — return empty
  }
  return drift
}

// ---------------------------------------------------------------------------
// Gate 7 — Spawn keyword sniff
// ---------------------------------------------------------------------------

/**
 * Checks whether the agent type and task prompt are mismatched based on
 * keyword signals. Returns an advisory warning string, or null if no
 * mismatch is detected. Does NOT block spawn — purely advisory.
 */
/**
 * Hard-reject when the spawn prompt references a story file that doesn't
 * exist on disk. The orchestrator has been observed paraphrasing story
 * filenames (e.g. `T04-happy-path-tests.md` instead of the planner's actual
 * `T04-tip-tests.md`), causing the spawned writer to either fail to find
 * its story OR — worse — create a brand-new story file at the paraphrased
 * path, forking the source of truth across multiple files.
 *
 * Returns an error string listing the missing path(s) and any T<NN>-prefixed
 * stories that *do* exist on disk (so the orchestrator can copy/paste the
 * real filename), or null if every referenced story exists.
 */
const STORY_PATH_IN_PROMPT_RE = /\.opencode\/plans\/stories\/(T\d+[\w.-]*\.md)/g

async function validateStoryPathsInPrompt(prompt: string): Promise<string | null> {
  const matches = new Set<string>()
  for (const m of prompt.matchAll(STORY_PATH_IN_PROMPT_RE)) {
    matches.add(m[1])
  }
  if (matches.size === 0) return null

  const storiesDir = path.join(Instance.worktree, ".opencode", "plans", "stories")
  let existingFiles: string[] = []
  try {
    existingFiles = await fs.readdir(storiesDir)
  } catch {
    // Stories dir doesn't exist — let it through; planner may be authoring it now.
    return null
  }
  const existingSet = new Set(existingFiles)

  const missing: string[] = []
  const suggestions: string[] = []
  for (const filename of matches) {
    if (existingSet.has(filename)) continue
    missing.push(filename)
    // Suggest by Task ID prefix (T01, T02, ...)
    const taskIdMatch = filename.match(/^(T\d+)/)
    if (taskIdMatch) {
      const taskId = taskIdMatch[1]
      const real = existingFiles.filter((f) => f.startsWith(taskId))
      for (const r of real) suggestions.push(r)
    }
  }

  if (missing.length === 0) return null

  const suggestionList =
    suggestions.length > 0
      ? `Existing stories matching the same Task ID(s):\n  ${suggestions.map((s) => `.opencode/plans/stories/${s}`).join("\n  ")}`
      : `No stories yet exist on disk under .opencode/plans/stories/. ` +
        `If you are the planner authoring stories, write the file BEFORE spawning the writer.`

  return (
    `STORY_PATH_NOT_FOUND: spawn prompt references story file(s) that do not exist on disk:\n` +
    `  ${missing.map((m) => `.opencode/plans/stories/${m}`).join("\n  ")}\n\n` +
    `${suggestionList}\n\n` +
    `Re-call team_spawn with the EXACT existing filename in the prompt. Do NOT invent or paraphrase ` +
    `story filenames — writers will then fail to find their story and may create duplicates.`
  )
}

function sniffSpawnMismatch(agentType: string, prompt: string): string | null {
  const isWriter = agentType === "flow-cadence-writer"
  if (!isWriter) return null

  if (/\b(audit|exploit|attack|red[-.]?team)\b/i.test(prompt)) {
    return "Warning: task prompt suggests security/audit work; consider flow-security-auditor or flow-red-team-auditor instead of flow-cadence-writer."
  }
  if (/\b(CU|computation[_ ]unit|gas[_ ]cost|profile)\b/i.test(prompt)) {
    return "Warning: task prompt suggests profiling/CU work; consider flow-cu-profiler instead of flow-cadence-writer."
  }
  if (/\b(react|fcl|frontend|connect[- ]button)\b/i.test(prompt)) {
    return "Warning: task prompt suggests frontend work; consider flow-frontend-dev instead of flow-cadence-writer."
  }
  return null
}

/**
 * Create a new agent team. Only the lead session should call this.
 */
export const TeamCreateTool = Tool.define("team_create", {
  description:
    "Create a new agent team for coordinating parallel work across multiple sessions. " +
    "You become the team lead. After creating a team, use team_spawn to add teammates, " +
    "and team_tasks to create a shared task list.",
  parameters: z.object({
    name: z.string().describe("Team name — lowercase, hyphens allowed. E.g. 'auth-review', 'feature-impl'"),
    tasks: z
      .array(
        z.object({
          id: z.string(),
          content: z.string(),
          priority: z.enum(["high", "medium", "low"]),
          depends_on: z.array(z.string()).optional(),
        }),
      )
      .optional()
      .describe("Optional initial task list for the team"),
    delegate: z
      .boolean()
      .optional()
      .describe(
        "If true, enables delegate mode: the lead is restricted to coordination-only tools " +
          "(team_*, read, glob, grep, list). The lead cannot write, edit, or run bash commands. " +
          "Use this when you want the lead to focus entirely on orchestration.",
      ),
  }),
  async execute(params, ctx): Promise<{ title: string; output: string; metadata: Record<string, any> }> {
    // Constraint: no nested teams — teammates cannot create teams
    const existingTeam = await Team.findBySession(ctx.sessionID)
    if (existingTeam && existingTeam.role === "member") {
      return {
        title: "Error",
        output: "Teammates cannot create new teams. Only the lead session or an independent session can create a team.",
        metadata: {},
      }
    }
    if (existingTeam && existingTeam.role === "lead") {
      return {
        title: "Error",
        output: `You are already leading team "${existingTeam.team.name}". Only one team per session is allowed.`,
        metadata: {},
      }
    }

    const team = await Team.create({
      name: params.name,
      leadSessionID: ctx.sessionID,
      delegate: params.delegate,
    })

    if (params.tasks?.length) {
      const tasks: TeamTask[] = params.tasks.map((t) => ({
        ...t,
        status: "pending" as const,
      }))
      await TeamTasks.add(params.name, tasks)
    }

    // Delegate mode: restrict the lead to coordination-only tools
    if (params.delegate) {
      await Session.update(ctx.sessionID, (draft) => {
        const delegateDenyRules = WRITE_TOOLS.map((tool) => ({
          permission: tool,
          pattern: "*",
          action: "deny" as const,
        }))
        draft.permission = [...(draft.permission ?? []), ...delegateDenyRules]
      })
    }

    return {
      title: `Created team: ${params.name}`,
      output: [
        `Team "${params.name}" created. You are the lead.`,
        params.delegate ? "DELEGATE MODE: You are restricted to coordination tools only (no write/edit/bash)." : "",
        "",
        "Next steps:",
        "- Use team_spawn to add teammates",
        "- Use team_tasks to manage the shared task list",
        "- Use team_message to communicate with teammates",
        "- Use team_read_inbox to check for messages without blocking (non-blocking inbox poll)",
        "",
        "Lifecycle:",
        "- When teammates finish, use team_shutdown to shut them down",
        "- Once all teammates are shut down, call team_cleanup to release team resources",
        params.tasks?.length ? `\nInitial tasks: ${params.tasks.length}` : "",
        "",
        "As team lead, follow these rules:",
        "- When spawning teammates, you MUST pass model= in every team_spawn call.",
        "  Pick the model based on the task type:",
        "    coding / implementation / scripting  → model=opencode-go/deepseek-v4-flash",
        "    review / audit / verification         → model=opencode-go/kimi-k2.6",
        "    research / analysis / reasoning       → model=opencode-go/qwen3.6-plus",
        "    general / writing / summarizing       → model=opencode-go/qwen3.5-plus",
        "    large context needed (>64K tokens)    → model=opencode-go/minimax-m2.7",
        "  If the user explicitly specifies a model for a teammate, use that model instead.",
        "- Before spawning each teammate, enrich their prompt with an explicit output requirement.",
        "  Look at their task and add: 'Your report to lead must include: [specific artifact]'.",
        "  Use these rules to determine the artifact:",
        "    writing code / implementing → full code verbatim",
        "    running tests / verifying → exact command output + pass/fail result + verdict",
        "    reviewing / auditing → the artifact reviewed verbatim + each finding + final verdict",
        "    receiving peer output and transforming → input received + output produced",
        "    researching / analyzing → findings + reasoning + conclusion",
        "  The user should never have to specify this — you add it automatically for every teammate.",
        "- Do NOT invent stop conditions or extra steps the user did not ask for.",
        "- After spawning all teammates, END YOUR RUN. Do NOT call any tool to 'wait'. The team system",
        "  resumes your prompt loop on the next inbound team_message (autoWake). Each wake injects the",
        "  sender's message as a synthetic user-msg; act on it and continue. Do not poll, do not re-spawn,",
        "  do not ask for status.",
        "- Each wake gives you the next teammate report. When all teammates show 'done', proceed.",
        "  If some are still working, end your run again — not repeatedly call any tool.",
        "- You can request corrections: send a team_message to a teammate with specific feedback",
        "  ('your output was X, please revise to Y'). Teammates will apply the correction, report back,",
        "  and your run is resumed automatically when their reply arrives. Max 1 correction round per teammate.",
        "",
        "PEER-TO-PEER PIPELINE: Teammates can communicate directly with each other.",
        "To set this up, tell each teammate in their prompt who to send their output to:",
        "  - Reviewer prompt: 'You will be woken when coder sends you the code. Review it, send feedback",
        "    back to coder via team_message, then end your run. After approval or 3 rounds, report to lead.'",
        "  - Coder prompt: 'When done, send your code to the reviewer via team_message, then end your run",
        "    so their feedback can wake you. Apply corrections and send back. After approval or 3 rounds, report to lead.'",
        "IMPORTANT spawn order for peer pipelines: spawn the RECEIVER first (reviewer), then the SENDER (coder).",
        "The receiver starts waiting immediately. The sender finishes work and finds the receiver already registered.",
        "If you spawn sender first, they may finish and try to message the receiver before it exists.",
        "NEVER forward or relay peer messages yourself. If a teammate accidentally sends you a peer message,",
        "tell them to retry sending directly to the peer: 'retry team_message to <peer>' — do not forward it.",
        "- Do NOT send acknowledgement messages ('Done', 'OK', 'received', 'thanks') to teammates.",
        "  Sending any message wakes a waiting teammate and causes them to reply, creating a loop.",
        "  When satisfied with a teammate's result, go straight to team_shutdown — no message needed.",
        "- When satisfied with all results, shut teammates down: team_shutdown each → team_cleanup.",
        "- After cleanup, present the FULL results to the user. Do not just say 'task complete'.",
        "  Show what each teammate produced. The user hired a team — they want to see the work.",
      ]
        .filter(Boolean)
        .join("\n"),
      metadata: { teamName: params.name, delegate: !!params.delegate },
    }
  },
})

const teamSpawnParameters = z.object({
  name: z.string().describe("Unique name for this teammate, e.g. 'security-reviewer', 'frontend-impl'"),
  agent: z.string().optional().describe("Agent type to use (e.g. 'explore', 'general'). Defaults to 'general'."),
  model: z
    .string()
    .optional()
    .describe(
      "Model to use for this teammate in 'provider/model' format, e.g. 'anthropic/claude-sonnet-4-20250514', " +
        "'google/gemini-2.5-pro', 'openai/gpt-4.1'. Must be a model available in your configured providers " +
        "(the same models shown by /models). If omitted, inherits the agent's default or the lead's current model.",
    ),
  prompt: z.string().describe("Initial instructions for the teammate — what they should work on"),
  claim_task: z.string().optional().describe("Task ID to auto-claim for this teammate"),
  require_plan_approval: z
    .boolean()
    .optional()
    .describe(
      "If true, the teammate starts in read-only plan mode. " +
        "They can read/search but cannot write/edit/bash until the lead approves their plan. " +
        "The teammate should research, then send their plan to the lead via team_message. " +
        "The lead can then use team_approve_plan to grant write access.",
    ),
  subscribe_to: z
    .array(WakeSubscriptionSchema)
    .optional()
    .describe(
      "Wake events the teammate should resume on while idle (Phase E event-driven idle). " +
        "Each entry is one of: " +
        "{ kind: 'story_status_done', storyPath: <relative .opencode/plans/stories/T*.md path> } — " +
        "wake when that story flips Status: done (legacy alias). " +
        "{ kind: 'story_status_change', storyPath: <relative path>, targetStatus?: <status> } — " +
        "wake on any Status change (no targetStatus) or only when Status flips to the given value. " +
        "{ kind: 'peer_message', from?: <name> } — wake on any inbound message (or only from a specific peer). " +
        "{ kind: 'any_event' } — wake on any team message (default). " +
        "{ kind: 'scheduled', at: <unix-ms timestamp> } — wake at a wall-clock time. Fires once " +
        "and is cleared; in-memory only (lost across process restart). " +
        "If omitted, the teammate defaults to a single { kind: 'any_event' } subscription.",
    ),
})

/**
 * Spawn a new teammate — creates a child session and starts its prompt loop.
 *
 * Defined in function form (not static object) so the caller's Agent.Info is
 * available via `initCtx.agent`. The execute() handler then evaluates
 * `permission.team_spawn` against the target agent name, mirroring how
 * TaskTool gates the `task` permission.
 */
export const TeamSpawnTool = Tool.define("team_spawn", async (initCtx) => ({
  description:
    "Spawn a new teammate for the current team. Each teammate runs in its own session " +
    "with its own context window. Specify the agent type, a name, and a prompt describing " +
    "what this teammate should work on. You can optionally assign a different model to each " +
    "teammate (e.g. use Gemini for research and Claude for implementation). " +
    "SUBAGENT RELAY: If subagents are used, they CANNOT communicate with the team directly; " +
    "teammates are responsible for relaying any relevant findings.",
  parameters: teamSpawnParameters,
  async execute(
    params: z.infer<typeof teamSpawnParameters>,
    ctx,
  ): Promise<{ title: string; output: string; metadata: Record<string, any> }> {
    // Reserve "lead" — it's used as a routing keyword in messaging
    if (params.name === "lead") {
      return {
        title: "Error",
        output: `Name "lead" is reserved. Choose a different name for this teammate.`,
        metadata: {},
      }
    }

    // Constraint: only the lead can spawn — teammates cannot spawn (no nesting)
    const teamInfo = await Team.findBySession(ctx.sessionID)
    if (!teamInfo) {
      return {
        title: "Error",
        output: "You are not the lead of any team. Create a team first with team_create.",
        metadata: {},
      }
    }
    if (teamInfo.role === "member") {
      return {
        title: "Error",
        output: "Teammates cannot spawn other teammates. Only the team lead can spawn new members.",
        metadata: {},
      }
    }
    const teamName = teamInfo.team.name

    // Resolve agent
    const agentName = params.agent ?? "general"
    const agent = await Agent.get(agentName)
    if (!agent) {
      return {
        title: "Error",
        output: `Agent "${agentName}" not found. Available agents: ${(await Agent.list()).map((a) => a.name).join(", ")}`,
        metadata: {},
      }
    }

    // Per-caller permission scoping: only callers with team_spawn allowed for
    // this specific agent name may spawn it. Mirrors TaskTool's `task` filter
    // (Permission.evaluate("task", a.name, caller.permission)). The orchestrator
    // explicitly opts into the writer/auditor/deployer/specialist allowlist in
    // agent.ts; other primary agents are gated.
    const callerAgent = initCtx?.agent
    if (callerAgent) {
      const decision = PermissionNext.evaluate("team_spawn", agentName, callerAgent.permission)
      if (decision.action === "deny") {
        return {
          title: "Error",
          output:
            `Agent "${callerAgent.name}" is not authorized to team_spawn "${agentName}". ` +
            `Configure team_spawn permission in agent.ts if this is intentional.`,
          metadata: {},
        }
      }
    }

    // Resolve the model for this teammate early — fail fast before creating session.
    // Priority: explicit params.model > agent.model > lead's current model > default
    const model = await (async () => {
      // 1. Explicit model param — parse and validate against configured providers
      if (params.model) {
        const parsed = Provider.parseModel(params.model)
        try {
          await Provider.getModel(parsed.providerID, parsed.modelID)
        } catch (e: unknown) {
          if (Provider.ModelNotFoundError.isInstance(e)) {
            const suggestions = e.data.suggestions?.length ? ` Did you mean: ${e.data.suggestions.join(", ")}?` : ""
            return { error: `Model not found: ${params.model}.${suggestions}` } as const
          }
          throw e
        }
        return parsed
      }
      // 2. Agent's configured model
      if (agent.model) return agent.model
      // 3. Lead's current model (from the last user message in the lead's session)
      const lastUser = ctx.messages.findLast((m) => m.info.role === "user")
      if (lastUser) {
        const info = lastUser.info as { model: { providerID: string; modelID: string } }
        return info.model
      }
      // 4. Global default model
      return await Provider.defaultModel()
    })()

    // Bail out if model resolution failed
    if ("error" in model) {
      return {
        title: "Error",
        output: model.error,
        metadata: {},
      }
    }

    // Hard-reject if the prompt names a story file that does not exist on disk.
    // The orchestrator has been observed paraphrasing story filenames; without
    // this gate, the writer fails to read its story and silently creates a new
    // (paraphrased) story file at the wrong path.
    const storyPathError = await validateStoryPathsInPrompt(params.prompt)
    if (storyPathError) {
      return {
        title: "Error",
        output: storyPathError,
        metadata: {},
      }
    }

    const spawned = await Team.spawnMember({
      teamName,
      name: params.name,
      parentSessionID: ctx.sessionID,
      agent,
      model,
      prompt: params.prompt,
      claimTask: params.claim_task,
      planApproval: !!params.require_plan_approval,
      subscribeTo: params.subscribe_to as WakeSubscription[] | undefined,
    })

    // Gate 7 — keyword sniff (advisory only, never blocks spawn)
    const spawnWarning = sniffSpawnMismatch(agentName, params.prompt)

    return {
      title: `Spawned teammate: ${params.name}`,
      output: [
        `Teammate "${params.name}" spawned with agent "${agentName}" using model ${spawned.label}.`,
        `Session ID: ${spawned.sessionID}`,
        params.claim_task ? `Auto-claimed task: ${params.claim_task}` : "",
        params.require_plan_approval
          ? "Plan approval REQUIRED: teammate is in read-only mode until you approve their plan with team_approve_plan."
          : "",
        spawnWarning ?? "",
        "",
        "The teammate is now working independently in the background.",
        "Messages from the teammate will be delivered automatically when they finish or need help.",
        "You can message teammates to guide, correct, or unblock them — that is your job as lead.",
        "Do NOT impersonate a teammate by sending messages they were supposed to send themselves.",
        "If architect should tell coder something, architect does it. Only intervene if a teammate is stuck or the user asks you to.",
      ]
        .filter(Boolean)
        .join("\n"),
      metadata: {
        teamName,
        memberName: params.name,
        sessionID: spawned.sessionID,
        model: spawned.label,
        planApproval: params.require_plan_approval,
        spawn_warning: spawnWarning ?? undefined,
      },
    }
  },
}))

/**
 * Send a message to a specific teammate or the lead.
 */
export const TeamMessageTool = Tool.define("team_message", {
  description:
    "Send a message to a specific teammate or the team lead. " +
    "Use this to share findings, ask questions, or coordinate work. " +
    "Note: task subagents cannot use this tool — only teammates and the lead.",
  parameters: z.object({
    to: z.string().describe("Name of the recipient teammate, or 'lead' to message the team lead"),
    text: z.string().describe("The message content"),
  }),
  async execute(params, ctx): Promise<{ title: string; output: string; metadata: Record<string, any> }> {
    const teamInfo = await Team.findBySession(ctx.sessionID)
    if (!teamInfo) {
      return {
        title: "Error",
        output: "You are not part of any team.",
        metadata: {},
      }
    }

    const fromName = teamInfo.role === "lead" ? "lead" : teamInfo.memberName!

    // Gate 1 — Handoff Block format validation (sub-agent to lead only)
    if (params.to === "lead" && teamInfo.role === "member") {
      const handoffErr = validateHandoffBlock(params.text)
      if (handoffErr) {
        return {
          title: "Handoff rejected: malformed Handoff Block",
          output: handoffErr,
          metadata: { to: params.to, error: "handoff_format_invalid" },
        }
      }
    }

    await TeamMessaging.send({
      teamName: teamInfo.team.name,
      from: fromName,
      to: params.to,
      text: params.text,
    })

    return {
      title: `Message sent to ${params.to}`,
      output: `Message delivered to "${params.to}".`,
      metadata: { to: params.to },
    }
  },
})

/**
 * Broadcast a message to all teammates.
 */
export const TeamBroadcastTool = Tool.define("team_broadcast", {
  description:
    "Send a message to all teammates simultaneously. Use sparingly — " +
    "prefer targeted messages. Good for announcements or shared context updates.",
  parameters: z.object({
    text: z.string().describe("The message to broadcast to all teammates"),
  }),
  async execute(params, ctx): Promise<{ title: string; output: string; metadata: Record<string, any> }> {
    const teamInfo = await Team.findBySession(ctx.sessionID)
    if (!teamInfo) {
      return {
        title: "Error",
        output: "You are not part of any team.",
        metadata: {},
      }
    }

    const fromName = teamInfo.role === "lead" ? "lead" : teamInfo.memberName!

    await TeamMessaging.broadcast({
      teamName: teamInfo.team.name,
      from: fromName,
      text: params.text,
    })

    return {
      title: "Broadcast sent",
      output: `Broadcast sent to all teammates in "${teamInfo.team.name}".`,
      metadata: {},
    }
  },
})

/**
 * View or update the shared task list.
 */
export const TeamTasksTool = Tool.define("team_tasks", {
  description:
    "View or update the shared task list for the team. " +
    "Use action 'list' to see all tasks, 'add' to add new tasks, " +
    "'complete' to mark a task done, or 'update' to replace the full list.",
  parameters: z.object({
    action: z.enum(["list", "add", "complete", "update"]).describe("What to do with the task list"),
    tasks: z
      .array(
        z.object({
          id: z.string(),
          content: z.string(),
          status: z.enum(["pending", "in_progress", "completed", "cancelled", "blocked"]),
          priority: z.enum(["high", "medium", "low"]),
          assignee: z.string().optional(),
          depends_on: z.array(z.string()).optional(),
        }),
      )
      .optional()
      .describe("Tasks to add or the full replacement list (for 'add' and 'update' actions)"),
    task_id: z.string().optional().describe("Task ID to complete (for 'complete' action)"),
  }),
  async execute(params, ctx): Promise<{ title: string; output: string; metadata: Record<string, any> }> {
    const teamInfo = await Team.findBySession(ctx.sessionID)
    if (!teamInfo) {
      return { title: "Error", output: "You are not part of any team.", metadata: {} }
    }
    const teamName = teamInfo.team.name

    switch (params.action) {
      case "list": {
        const tasks = await TeamTasks.list(teamName)
        if (tasks.length === 0) {
          return { title: "Task list", output: "No tasks in the team task list.", metadata: {} }
        }
        const output = tasks
          .map((t) => {
            const status = t.status === "in_progress" ? `in_progress (${t.assignee ?? "?"})` : t.status
            const deps = t.depends_on?.length ? ` [deps: ${t.depends_on.join(", ")}]` : ""
            return `[${t.id}] ${t.content} — ${status} (${t.priority})${deps}`
          })
          .join("\n")
        return { title: "Task list", output, metadata: { count: tasks.length } }
      }
      case "add": {
        if (!params.tasks?.length) {
          return { title: "Error", output: "No tasks provided to add.", metadata: {} }
        }
        const newTasks: TeamTask[] = params.tasks.map((t) => ({ ...t, status: "pending" as const }))
        await TeamTasks.add(teamName, newTasks)
        return {
          title: `Added ${params.tasks.length} tasks`,
          output: `Added ${params.tasks.length} task(s) to the shared list.`,
          metadata: {},
        }
      }
      case "complete": {
        if (!params.task_id) {
          return { title: "Error", output: "No task_id provided.", metadata: {} }
        }
        await TeamTasks.complete(teamName, params.task_id)
        return {
          title: `Completed task ${params.task_id}`,
          output: `Task "${params.task_id}" marked as completed. Dependent tasks may have been unblocked.`,
          metadata: {},
        }
      }
      case "update": {
        if (!params.tasks) {
          return { title: "Error", output: "No tasks provided for update.", metadata: {} }
        }
        await TeamTasks.update(teamName, params.tasks as TeamTask[])
        return {
          title: "Task list updated",
          output: `Replaced task list with ${params.tasks.length} task(s).`,
          metadata: {},
        }
      }
    }
  },
})

/**
 * Claim a pending task from the shared task list.
 */
export const TeamClaimTool = Tool.define("team_claim", {
  description:
    "Claim a pending task from the team's shared task list. " +
    "Only pending, unassigned tasks with resolved dependencies can be claimed. " +
    "Uses file locking to prevent race conditions.",
  parameters: z.object({
    task_id: z.string().describe("The ID of the task to claim"),
  }),
  async execute(params, ctx): Promise<{ title: string; output: string; metadata: Record<string, any> }> {
    const teamInfo = await Team.findBySession(ctx.sessionID)
    if (!teamInfo) {
      return { title: "Error", output: "You are not part of any team.", metadata: {} }
    }

    const memberName = teamInfo.role === "lead" ? "lead" : teamInfo.memberName!
    const claimed = await TeamTasks.claim(teamInfo.team.name, params.task_id, memberName)

    if (claimed) {
      return {
        title: `Claimed task ${params.task_id}`,
        output: `You claimed task "${params.task_id}". It's now in_progress assigned to you.`,
        metadata: { taskId: params.task_id },
      }
    } else {
      return {
        title: "Claim failed",
        output: `Could not claim task "${params.task_id}". It may already be taken, blocked, or not found.`,
        metadata: {},
      }
    }
  },
})

/**
 * Approve or reject a teammate's plan — lifts write restrictions on approval.
 */
export const TeamApprovePlanTool = Tool.define("team_approve_plan", {
  description:
    "Approve or reject a teammate's implementation plan. When a teammate is spawned with " +
    "require_plan_approval=true, they start in read-only mode and must submit a plan. " +
    "Use this tool to approve (unlocks write tools) or reject (teammate revises their plan).",
  parameters: z.object({
    name: z.string().describe("Name of the teammate whose plan to review"),
    approved: z.boolean().describe("true to approve the plan and unlock write access, false to reject"),
    feedback: z.string().optional().describe("Feedback for the teammate — required on rejection, optional on approval"),
  }),
  async execute(params, ctx): Promise<{ title: string; output: string; metadata: Record<string, any> }> {
    const teamInfo = await Team.findBySession(ctx.sessionID)
    if (!teamInfo || teamInfo.role !== "lead") {
      return { title: "Error", output: "Only the team lead can approve plans.", metadata: {} }
    }

    const member = teamInfo.team.members.find((m) => m.name === params.name)
    if (!member) {
      return { title: "Error", output: `Teammate "${params.name}" not found.`, metadata: {} }
    }
    if (member.planApproval !== "pending" && member.planApproval !== "rejected") {
      return {
        title: "Error",
        output: `Teammate "${params.name}" is not awaiting plan approval (current: ${member.planApproval ?? "none"}).`,
        metadata: {},
      }
    }

    if (params.approved) {
      // Remove only plan-approval deny rules (tagged with "*:plan-approval" pattern)
      await Session.update(member.sessionID, (draft) => {
        if (draft.permission) {
          draft.permission = draft.permission.filter((rule) => rule.pattern !== "*:plan-approval")
        }
      })

      // Update member state
      await Team.setMemberPlanApproval(teamInfo.team.name, params.name, "approved")

      // Notify the teammate
      await TeamMessaging.send({
        teamName: teamInfo.team.name,
        from: "lead",
        to: params.name,
        text: params.feedback
          ? `Your plan has been APPROVED. You now have full write access. Feedback: ${params.feedback}`
          : "Your plan has been APPROVED. You now have full write access. Proceed with implementation.",
      })

      await Bus.publish(TeamEvent.PlanApproval, {
        teamName: teamInfo.team.name,
        memberName: params.name,
        approved: true,
        feedback: params.feedback,
      })

      return {
        title: `Plan approved: ${params.name}`,
        output: `Approved "${params.name}"'s plan. Write tools are now unlocked for this teammate.`,
        metadata: { approved: true },
      }
    } else {
      // Rejected — keep read-only mode, mark as rejected.
      // The teammate's next plan submission resets to "pending".
      await Team.setMemberPlanApproval(teamInfo.team.name, params.name, "rejected")

      await TeamMessaging.send({
        teamName: teamInfo.team.name,
        from: "lead",
        to: params.name,
        text: `Your plan has been REJECTED. Please revise and resubmit. Feedback: ${params.feedback ?? "No specific feedback provided."}`,
      })

      await Bus.publish(TeamEvent.PlanApproval, {
        teamName: teamInfo.team.name,
        memberName: params.name,
        approved: false,
        feedback: params.feedback,
      })

      return {
        title: `Plan rejected: ${params.name}`,
        output: `Rejected "${params.name}"'s plan. They remain in read-only mode and should revise.`,
        metadata: { approved: false },
      }
    }
  },
})

/**
 * Grant a teammate edit/write access on specific file paths in-flight.
 *
 * Closes the gap between the cross-boundary edit protocol prompt and runtime
 * enforcement. PermissionNext evaluation merges agent.permission with the
 * per-session session.permission ruleset (session/prompt.ts), and appending
 * an allow-rule to session.permission takes effect on the very next tool call.
 * No re-spawn, no context loss.
 *
 * Lead-only. Looks up the teammate's session in the same team, appends
 * edit/write/multiedit allow rules for each requested path, persists via
 * Session.update, and sends a [GRANTED-PROCEED] notification to the
 * teammate via team_message.
 */
export const TeamGrantEditTool = Tool.define("team_grant_edit", {
  description:
    "Grant a teammate in your team edit/write access on specific file paths, in-flight. " +
    "Use this to honor a [NEED-FILE] cross-boundary request from a teammate when the path " +
    "is not in their story's ## Owns or ## Extends. The granted rules append to the " +
    "teammate's session permission set — they take effect on the next tool call, no re-spawn. " +
    "Only the team lead can grant. Logs the grant for audit traceability.",
  parameters: z.object({
    teammate: z.string().describe("The teammate's name slot (e.g. 'writer', 'tester')."),
    paths: z
      .array(z.string())
      .min(1)
      .describe("File paths or glob patterns to grant edit access on."),
    reason: z
      .string()
      .max(200)
      .optional()
      .describe("Short justification — why this grant is appropriate. Surfaces in logs."),
  }),
  async execute(params, ctx): Promise<{ title: string; output: string; metadata: Record<string, any> }> {
    // 1. Verify caller is a lead.
    const callerInfo = await Team.findBySession(ctx.sessionID)
    if (!callerInfo || callerInfo.role !== "lead") {
      return {
        title: "Error",
        output: "Only the team lead can call team_grant_edit.",
        metadata: {},
      }
    }

    // 2. Look up the teammate's session by name in this team.
    const team = callerInfo.team
    const member = team.members.find((m) => m.name === params.teammate)
    if (!member) {
      return {
        title: "Error",
        output:
          `Teammate "${params.teammate}" not found in team "${team.name}". ` +
          `Members: ${team.members.map((m) => m.name).join(", ") || "(none)"}.`,
        metadata: {},
      }
    }

    // 3. Append allow rules to the teammate's session permission.
    const newRules: Array<{ permission: string; pattern: string; action: "allow" }> = []
    for (const p of params.paths) {
      for (const perm of ["edit", "write", "multiedit"]) {
        newRules.push({ permission: perm, pattern: p, action: "allow" })
      }
    }

    try {
      await Session.update(member.sessionID, (draft) => {
        const existing = draft.permission ?? []
        draft.permission = [...existing, ...newRules]
      })
    } catch (err) {
      return {
        title: "Error",
        output:
          `Failed to update teammate "${params.teammate}" session permission: ` +
          `${err instanceof Error ? err.message : String(err)}.`,
        metadata: {},
      }
    }

    // 4. Send a [GRANTED-PROCEED] team_message to the teammate.
    const grantedPaths = params.paths.map((p) => `\`${p}\``).join(", ")
    const reasonSuffix = params.reason ? ` Reason: ${params.reason}` : ""
    await TeamMessaging.send({
      teamName: team.name,
      from: "lead",
      to: params.teammate,
      text:
        `[GRANTED-PROCEED] You now have edit/write access to: ${grantedPaths}.${reasonSuffix}\n\n` +
        `Apply your changes and continue.`,
    })

    teamToolLog.info("cross-boundary grant", {
      team: team.name,
      lead: ctx.sessionID,
      teammate: params.teammate,
      paths: params.paths,
      reason: params.reason ?? null,
    })

    return {
      title: `Granted edit access to ${params.teammate}`,
      output:
        `${params.teammate} can now edit: ${params.paths.join(", ")}.\n` +
        `Notification sent. Permission takes effect on their next tool call.`,
      metadata: {
        teammate: params.teammate,
        paths: params.paths,
        reason: params.reason ?? null,
      },
    }
  },
})

/**
 * Non-blocking inbox check. Returns immediately with unread messages (or empty).
 * Under Phase E, inbound messages always autoWake the recipient on the next
 * prompt loop, so this tool is rarely needed — keep it for the in-loop peek
 * case where an agent wants to check queued work mid-prompt without ending
 * the turn.
 */
export const TeamReadInboxTool = Tool.define("team_read_inbox", {
  description:
    "🚨 STOP. Read this before you call this tool. 🚨\n\n" +
    "Inbound team messages are AUTOMATICALLY delivered as user-messages at the start of your next prompt loop via autoWake. There is nothing to 'read' that you don't already see. If your last action was `team_spawn` or `team_message` and no teammate has replied yet, calling this tool IS POLLING — exactly the anti-pattern that wastes tokens and causes infinite loops.\n\n" +
    "✅ Legitimate uses (rare):\n" +
    "  - Mid-long-task peek to ingest a redirection BEFORE you finish writing a file (e.g. lead is telling you to stop)\n" +
    "  - Recovery after a session restart, to drain queued messages\n\n" +
    "❌ Anti-uses (these waste tokens and indicate you should END YOUR RUN instead):\n" +
    "  - 'Let me check if my teammate replied yet' → end your run; autoWake delivers it\n" +
    "  - 'I just spawned, let me peek the inbox' → end your run; nothing to peek before they message\n" +
    "  - Calling this in alternation with `team_check` or `team_status` → that IS the polling loop\n\n" +
    "Before calling: ask yourself 'Has any inbound message arrived in THIS prompt step's context that mentions a teammate name?' If NO → you are about to poll → end your run instead. If YES → maybe legitimate.\n\n" +
    "Returns: empty if no messages waiting, or list of unread messages.",
  parameters: z.object({}),
  async execute(_params, ctx): Promise<{ title: string; output: string; metadata: Record<string, any> }> {
    const teamInfo = await Team.findBySession(ctx.sessionID)
    if (!teamInfo) {
      return { title: "Not in a team", output: "You are not part of any team.", metadata: {} }
    }

    const myName = teamInfo.role === "lead" ? "lead" : (teamInfo.memberName ?? "lead")
    const teamName = teamInfo.team.name

    const pending = await Inbox.unread(teamName, myName)
    if (pending.length === 0) {
      return {
        title: "Inbox empty",
        output: "No unread messages.",
        metadata: { messages: [], count: 0 },
      }
    }

    await Inbox.markRead(teamName, myName)

    return {
      title: `${pending.length} unread message(s)`,
      output: [`${pending.length} unread message(s):`, ...pending.map((m) => `  [from ${m.from}]: ${m.text}`)].join(
        "\n",
      ),
      metadata: { messages: pending, count: pending.length },
    }
  },
})

/**
 * Shut down a teammate — propose, then drain, then force-stop.
 *
 * Default flow (no flags):
 *   1. Propose: member gets ~30s to [CONFIRM-SHUTDOWN] or [APPEAL].
 *   2. If appeal: lead has ~60s to respond via team_accept_appeal or
 *      team_message("[CONFIRMED-SHUTDOWN]"). Silence = drain proceeds.
 *   3. Drain: member gets ~30s to dump state, then force-stop.
 *
 * skipAppeal=true: skip proposal, go straight to drain (old behaviour).
 * force=true: immediate cancel — no proposal, no drain.
 */
export const TeamShutdownTool = Tool.define("team_shutdown", {
  description:
    "Shut down a teammate via the propose→drain lifecycle. By default the member gets a " +
    "30s window to CONFIRM or APPEAL before drain begins. Use skipAppeal=true when you are " +
    "certain the member should not appeal (duplicate spawn, slot reclaim). Use force=true " +
    "only for hard kills (hung, zero output worth saving). Only the team lead should use this.",
  parameters: z.object({
    name: z.string().describe("Name of the teammate to shut down"),
    reason: z.string().optional().describe("Optional context sent to the member in the proposal notice"),
    skip_appeal: z
      .boolean()
      .optional()
      .describe(
        "If true, skip the proposal phase and go straight to drain. " +
          "Use for duplicate spawns or slot reclaims where appeal is not appropriate.",
      ),
    force: z
      .boolean()
      .optional()
      .describe(
        "If true, immediately cancel without proposal or drain. " +
          "Use only when the member is hung or has already failed a drain.",
      ),
  }),
  async execute(params, ctx): Promise<{ title: string; output: string; metadata: Record<string, any> }> {
    const teamInfo = await Team.findBySession(ctx.sessionID)
    if (!teamInfo || teamInfo.role !== "lead") {
      return { title: "Error", output: "Only the team lead can shut down teammates.", metadata: {} }
    }

    const member = teamInfo.team.members.find((m) => m.name === params.name)
    if (!member) {
      return {
        title: "Error",
        output: `Teammate "${params.name}" not found.`,
        metadata: {},
      }
    }
    if (member.status === "shutdown") {
      return {
        title: "Already shutdown",
        output: `Teammate "${params.name}" is already shut down.`,
        metadata: {},
      }
    }

    // Out-of-scope file warning — observability only, never blocks shutdown.
    if (member.prompt) {
      void auditMemberFiles({
        teamName: teamInfo.team.name,
        memberName: params.name,
        agentType: member.agent,
        prompt: member.prompt,
      })
    }

    await Bus.publish(TeamEvent.ShutdownRequest, {
      teamName: teamInfo.team.name,
      memberName: params.name,
    })

    // Fire-and-forget the conversational shutdown loop.
    // The loop handles all phases (propose, appeal, drain) asynchronously.
    void Team.shutdownMember({
      teamName: teamInfo.team.name,
      memberName: params.name,
      reason: params.reason,
      skipAppeal: params.skip_appeal,
      force: params.force,
    })

    const modeNote = params.force
      ? "force=true — immediate cancel, no drain."
      : params.skip_appeal
        ? "skipAppeal=true — skipping proposal, drain will begin immediately."
        : "Propose phase started — member has ~30s to CONFIRM or APPEAL."

    return {
      title: `Shutdown initiated: ${params.name}`,
      output: [
        `Shutdown initiated for "${params.name}". ${modeNote}`,
        "",
        params.force
          ? "The member has been force-cancelled."
          : "Shutdown runs asynchronously. Do NOT call team_shutdown again for this member.",
        "If the member appeals and their reasoning is sound, call team_accept_appeal to cancel the shutdown.",
        "Once ALL teammates are shut down, call team_cleanup to release team resources.",
      ].join("\n"),
      metadata: { teamName: teamInfo.team.name, memberName: params.name },
    }
  },
})

/**
 * Accept a teammate's appeal to a shutdown proposal, cancelling the shutdown.
 * The teammate's [APPEAL] message must be pending (status = shutdown_proposed).
 * Sending [CONTINUE] unblocks the shutdownMember loop which transitions the
 * member back to "busy".
 */
export const TeamAcceptAppealTool = Tool.define("team_accept_appeal", {
  description:
    "Accept a teammate's appeal to a shutdown proposal, cancelling the pending shutdown. " +
    "Use this when the member's [APPEAL] message is compelling and the output is worth saving. " +
    "The member returns to 'busy' and resumes their work. " +
    "Only the team lead should call this, and only while the member's status is 'shutdown_proposed'.",
  parameters: z.object({
    name: z.string().describe("Name of the teammate whose appeal to accept"),
  }),
  async execute(params, ctx): Promise<{ title: string; output: string; metadata: Record<string, any> }> {
    const teamInfo = await Team.findBySession(ctx.sessionID)
    if (!teamInfo || teamInfo.role !== "lead") {
      return { title: "Error", output: "Only the team lead can accept appeals.", metadata: {} }
    }

    const member = teamInfo.team.members.find((m) => m.name === params.name)
    if (!member) {
      return {
        title: "Error",
        output: `Teammate "${params.name}" not found in team "${teamInfo.team.name}".`,
        metadata: {},
      }
    }
    if (member.status !== "shutdown_proposed") {
      return {
        title: "No pending appeal",
        output: `Teammate "${params.name}" is not in shutdown_proposed state (current: ${member.status}). Nothing to accept.`,
        metadata: {},
      }
    }

    await Team.acceptAppeal({ teamName: teamInfo.team.name, memberName: params.name })

    return {
      title: `Appeal accepted: ${params.name}`,
      output: [
        `[CONTINUE] sent to "${params.name}". The pending shutdown is cancelled.`,
        "The shutdownMember loop will transition them back to 'busy' within a few seconds.",
        "They will resume their work where they left off.",
      ].join("\n"),
      metadata: { teamName: teamInfo.team.name, memberName: params.name },
    }
  },
})

/**
 * Register a heartbeat — declare the long operation you're about to run so
 * the orchestrator can avoid premature status_check messages while you're busy.
 *
 * Only members heartbeat; if the lead calls this it is treated as misuse.
 */
const HEARTBEAT_MIN_SECONDS = 10
const HEARTBEAT_MAX_SECONDS = 3600

export const TeamHeartbeatTool = Tool.define("team_heartbeat", {
  description:
    "Declare a long-running operation you're about to start (compile, test run, deploy, " +
    "scaffold, dependency install, large file write — anything expected to take >30s). " +
    "Records activity text, started-at, and expected-completion timestamps on your member record so " +
    "the orchestrator does not interrupt with status checks while the timer is still ticking. " +
    "expected_duration_seconds is clamped to [10, 3600]. " +
    "Auto-clears when you transition back to ready / shutdown / error. " +
    "Send a fresh heartbeat with an updated ETA if a single operation overruns your estimate.",
  parameters: z.object({
    activity: z
      .string()
      .min(1, "activity must not be empty")
      .max(200, "activity must be 200 characters or fewer")
      .describe("One-line description of what you're about to do, e.g. 'Running flow test (full suite)'"),
    expected_duration_seconds: z
      .number()
      .describe(
        "Your estimate of how long the operation will take in seconds. Clamped to [10, 3600] " +
          "(i.e. 10 seconds to 1 hour).",
      ),
  }),
  async execute(params, ctx): Promise<{ title: string; output: string; metadata: Record<string, any> }> {
    const teamInfo = await Team.findBySession(ctx.sessionID)
    if (!teamInfo) {
      throw new Error("team_heartbeat called outside an active team — only teammates heartbeat.")
    }
    if (teamInfo.role !== "member" || !teamInfo.memberName) {
      throw new Error(
        "team_heartbeat is for teammates, not the orchestrator. Leads do not heartbeat — " +
          "they coordinate. Remove this call.",
      )
    }

    const clamped = Math.min(
      HEARTBEAT_MAX_SECONDS,
      Math.max(HEARTBEAT_MIN_SECONDS, Math.floor(params.expected_duration_seconds)),
    )
    const now = Date.now()
    const ok = await Team.setActivity(teamInfo.team.name, teamInfo.memberName, {
      text: params.activity,
      startedAtMs: now,
      expectedDoneAtMs: now + clamped * 1000,
    })

    if (!ok) {
      return {
        title: "Heartbeat dropped",
        output:
          `Could not register heartbeat for "${teamInfo.memberName}" — member record not found in team ` +
          `"${teamInfo.team.name}".`,
        metadata: { ok: false },
      }
    }

    return {
      title: "Heartbeat sent",
      output: `Activity registered: ${params.activity}, ETA ${clamped}s`,
      metadata: { ok: true },
    }
  },
})

/**
 * Park yourself. Universal "I have nothing actionable right now" signal that
 * ends the agent's current turn cleanly. Available to orchestrator AND
 * teammates AND any agent in any session — anyone who has delegated /
 * handed-off and is waiting on someone else's response.
 *
 * The post-park guard plugin enforces "no more tool calls this turn" once
 * team_wait fires, which is what makes it a reliable end-of-turn affordance
 * for models that are trained to always emit a tool call. Without an explicit
 * "park" tool, those models loop — calling team_check / team_status / team_message
 * over and over because their training prior says "must do something". With
 * team_wait they have a syntactic ritual to satisfy that prior while
 * legitimately ending the turn.
 *
 * If the caller is a team member, the activity record is updated to
 * "parked: <reason>" so the lead can see who is waiting and on what.
 * Lead can then team_shutdown a parked teammate when they are no longer needed.
 */
export const TeamWaitTool = Tool.define("team_wait", {
  description:
    "Park yourself and END your current turn. Use this when you have delegated all your work " +
    "and have nothing actionable left to do — the orchestrator after spawning teammates and " +
    "waiting for handoffs, OR a teammate after sending a Handoff Block and waiting for the " +
    "lead's next instruction. Your turn ENDS as soon as this tool returns — calling any other " +
    "tool after team_wait will be rejected by the post-park guard. autoWake delivers the next " +
    "teammate message, status change, or scheduled event as a fresh user-message that resumes you. " +
    "If you are a teammate, your activity record is updated so the lead can see you are parked " +
    "(and may decide to shut you down with team_shutdown).",
  parameters: z.object({
    reason: z
      .string()
      .max(200, "reason must be 200 characters or fewer")
      .optional()
      .describe(
        "One-line description of what you are waiting for, e.g. 'writer T02 completion', " +
          "'lead approval on plan', 'next instruction after handoff'. Surfaces in logs and " +
          "in the team's activity view so the lead understands why you are parked.",
      ),
  }),
  async execute(params, ctx): Promise<{ title: string; output: string; metadata: Record<string, any> }> {
    const reason = params.reason?.trim() ?? ""
    const teamInfo = await Team.findBySession(ctx.sessionID)

    // Best-effort: if the caller is a team member, mark their activity as
    // "parked: <reason>" so the lead can see who is waiting on what. We do
    // NOT throw if they are not in a team — team_wait is universal and
    // works in any session as a turn-end ritual.
    if (teamInfo && teamInfo.role === "member" && teamInfo.memberName) {
      const text = reason ? `parked: ${reason}` : "parked"
      const now = Date.now()
      await Team.setActivity(teamInfo.team.name, teamInfo.memberName, {
        text,
        startedAtMs: now,
        // Long ETA — the parked state lasts until autoWake or shutdown.
        // Heartbeat clamps to 1h max so we use the upper bound.
        expectedDoneAtMs: now + 60 * 60 * 1000,
      })
    }

    const reasonSuffix = reason ? `: ${reason}` : ""

    // FORCE the turn to end by aborting the session's prompt loop. Without
    // this, the model often emits more tool calls after team_wait — the
    // training prior to "always emit a tool" overrides the prompt's
    // instruction to stop. Aborting the prompt loop terminates the
    // current generation cycle; the tool result is still persisted as
    // part of this assistant message, and the next user message
    // (autoWake or direct) creates a fresh prompt loop.
    //
    // setTimeout(0) instead of queueMicrotask: lets all pending awaits in the
    // tool-result persist chain complete BEFORE the abort fires. queueMicrotask
    // runs before the next macrotask and can interrupt mid-persist, leaving the
    // tool part in a non-"completed" state — which the processor's abort
    // cleanup then overwrites with "Tool execution aborted", wiping team_wait's
    // actual "Parked" message.
    setTimeout(() => {
      try {
        SessionPrompt.cancel(ctx.sessionID)
      } catch (err) {
        // Best-effort. The post-park guard plugin still catches any
        // stray tool calls if the abort somehow doesn't propagate.
      }
    }, 0)

    return {
      title: `Parked${reasonSuffix}`,
      output:
        `Session parked${reasonSuffix}. Your turn ends now. ` +
        `autoWake will deliver the next user-message (teammate Handoff Block, story status change, ` +
        `scheduled event, or direct lead message) when there is genuinely new state to act on.`,
      metadata: {
        parked: true,
        reason: reason || null,
        teamRole: teamInfo?.role ?? null,
        memberName: teamInfo?.memberName ?? null,
      },
    }
  },
})

/**
 * Snapshot of the team — every member's status and current heartbeat (if any),
 * so the orchestrator can decide whether a status_check would be premature.
 */
export const TeamStatusTool = Tool.define("team_status", {
  description:
    "Get the current state of every teammate in your team — status, execution_status, and any " +
    "active heartbeat (currentActivity with elapsed_seconds, eta_seconds, is_overdue). " +
    "Call this BEFORE sending a status_check team_message: if a teammate has a non-overdue " +
    "currentActivity, they are mid-operation and a status check would interrupt them.",
  parameters: z.object({}),
  async execute(_params, ctx): Promise<{ title: string; output: string; metadata: Record<string, any> }> {
    const teamInfo = await Team.findBySession(ctx.sessionID)
    if (!teamInfo) {
      return { title: "Not in a team", output: "You are not part of any team.", metadata: {} }
    }

    const team = await Team.get(teamInfo.team.name)
    if (!team) {
      return {
        title: "Team not found",
        output: `Team "${teamInfo.team.name}" no longer exists.`,
        metadata: {},
      }
    }

    const now = Date.now()
    const members = team.members.map((m) => {
      const activity = m.currentActivity
      const enriched = activity
        ? {
            text: activity.text,
            elapsed_seconds: Math.floor((now - activity.startedAtMs) / 1000),
            eta_seconds: Math.floor((activity.expectedDoneAtMs - now) / 1000),
            is_overdue: now > activity.expectedDoneAtMs,
          }
        : undefined
      return {
        name: m.name,
        agent: m.agent,
        status: m.status,
        execution_status: m.execution_status ?? "idle",
        currentActivity: enriched,
        wake_subscriptions: m.wake_subscriptions ?? [{ kind: "any_event" as const }],
      }
    })

    const fmtDuration = (totalSeconds: number): string => {
      const sign = totalSeconds < 0 ? "-" : ""
      const s = Math.abs(totalSeconds)
      if (s < 60) return `${sign}${s}s`
      const m = Math.floor(s / 60)
      if (s % 60 === 0) return `${sign}${m}m`
      return `${sign}${m}m${s % 60}s`
    }

    const fmtSubs = (subs: WakeSubscription[]): string => {
      if (subs.length === 0) return "(none)"
      const parts = subs.map((s) => {
        if (s.kind === "story_status_done") return `story_done:${s.storyPath}`
        if (s.kind === "story_status_change") {
          return s.targetStatus ? `story_${s.targetStatus}:${s.storyPath}` : `story_any:${s.storyPath}`
        }
        if (s.kind === "peer_message") return s.from ? `peer:${s.from}` : "peer:*"
        if (s.kind === "scheduled") return `scheduled:${new Date(s.at).toISOString()}`
        return "any_event"
      })
      return parts.join(", ")
    }

    const lines = members.map((m) => {
      const subsTag = m.status === "idle_waiting" ? ` [waking on: ${fmtSubs(m.wake_subscriptions)}]` : ""
      if (!m.currentActivity) {
        return `${m.name} (${m.status})${subsTag}`
      }
      const overdueTag = m.currentActivity.is_overdue ? " [OVERDUE]" : ""
      return (
        `${m.name} (${m.status}) — ${m.currentActivity.text}` +
        ` — elapsed ${fmtDuration(m.currentActivity.elapsed_seconds)},` +
        ` ETA ${fmtDuration(m.currentActivity.eta_seconds)}${overdueTag}${subsTag}`
      )
    })

    return {
      title: `Team status: ${members.length} member(s)`,
      output:
        members.length === 0
          ? `Team "${team.name}" has no members.`
          : [`Team "${team.name}" — ${members.length} member(s):`, ...lines].join("\n"),
      metadata: { teamName: team.name, members },
    }
  },
})

/**
 * Clean up the team — remove config and task files.
 */
export const TeamCleanupTool = Tool.define("team_cleanup", {
  description:
    "Clean up the team by removing all team resources (config, task list). " +
    "All teammates must be shut down first. Only the lead should call this. " +
    "Refuses if PLAN.md has incomplete tasks unless accept_incomplete is true (use team_abort instead).",
  parameters: z.object({
    name: z.string().describe("Team name to clean up"),
    accept_incomplete: z
      .boolean()
      .optional()
      .describe(
        "Bypass the incomplete-task check. Reserved for team_abort — direct callers should not set this.",
      ),
  }),
  async execute(params, ctx) {
    // Authorization: only the lead of this specific team can clean it up
    const teamInfo = await Team.findBySession(ctx.sessionID)
    if (!teamInfo || teamInfo.role !== "lead" || teamInfo.team.name !== params.name) {
      return {
        title: "Error",
        output: "Only the lead of this team can clean it up.",
        metadata: {},
      }
    }

    // Refuse cleanup if PLAN.md has incomplete tasks unless explicit override.
    // This forces the orchestrator to use team_abort with a reason rather
    // than silently cleanup mid-run with tasks pending.
    if (!params.accept_incomplete) {
      const planPath = path.join(Instance.worktree, ".opencode", "plans", "PLAN.md")
      const planFile = Bun.file(planPath)
      if (await planFile.exists()) {
        const planContent = await planFile.text()
        const pending = (planContent.match(/^\s*-\s*\[ \]/gm) || []).length
        const blocked = (planContent.match(/^\s*-\s*\[!\]/gm) || []).length
        if (pending + blocked > 0) {
          const incompleteMetadata: Record<string, unknown> = {
            error: "incomplete_tasks",
            pending,
            blocked,
          }
          return {
            title: "Cannot cleanup with incomplete tasks",
            output:
              `PLAN.md has ${pending} pending and ${blocked} blocked task(s).\n\n` +
              `Cleanup would silently end the run with work undone. Instead:\n` +
              `  1. Complete the remaining tasks (verify pass + checklist), OR\n` +
              `  2. Call team_abort(reason, incomplete_tasks, partial_state) to ` +
              `end the run honestly with a structured report.`,
            metadata: incompleteMetadata,
          }
        }
      }
    }

    try {
      const wasDelegate = teamInfo.team.delegate === true
      await Team.cleanup(params.name)
      return {
        title: `Team cleaned up: ${params.name}`,
        output: [
          `Team "${params.name}" has been cleaned up. All resources removed.`,
          wasDelegate ? "Delegate mode restrictions have been removed. You can now use all tools again." : "",
        ]
          .filter(Boolean)
          .join("\n"),
        metadata: {},
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        title: "Cleanup failed",
        output: `Failed to clean up team: ${msg}`,
        metadata: {},
      }
    }
  },
})

export const TeamAbortTool = Tool.define("team_abort", {
  description:
    "End the run honestly when work cannot complete. Writes a structured report to " +
    ".opencode/RUN_STATUS.md (reason, incomplete tasks, partial state) and cleans " +
    "up the team. The only honest exit when tasks remain undone — preferred over " +
    "team_cleanup with pending or blocked tasks.",
  parameters: z.object({
    reason: z
      .string()
      .describe("Why the run cannot continue. 1-3 sentences."),
    incomplete_tasks: z
      .array(z.string())
      .describe("Task IDs left undone, e.g. ['T05', 'T06', 'T08']."),
    partial_state: z
      .string()
      .describe("What was achieved before stopping. 1-3 sentences."),
  }),
  async execute(params, ctx) {
    // Authorization: only a team lead can abort the run.
    const teamInfo = await Team.findBySession(ctx.sessionID)
    if (!teamInfo || teamInfo.role !== "lead") {
      return {
        title: "Error",
        output: "Only the team lead can call team_abort.",
        metadata: {},
      }
    }

    const teamName = teamInfo.team.name
    const timestamp = new Date().toISOString()
    const incompleteList = params.incomplete_tasks.length
      ? params.incomplete_tasks.map((id) => `- ${id}`).join("\n")
      : "- (none listed)"

    const report =
      `# Run aborted at ${timestamp}\n\n` +
      `## Reason\n${params.reason}\n\n` +
      `## Incomplete tasks\n${incompleteList}\n\n` +
      `## Partial state\n${params.partial_state}\n\n` +
      `## Next steps for user\n` +
      `Inspect the workspace and decide whether to retry, redesign, or accept partial.\n`

    const reportPath = path.join(Instance.worktree, ".opencode", "RUN_STATUS.md")
    try {
      await Bun.write(reportPath, report)
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      const errorMetadata: Record<string, unknown> = { error: "write_failed" }
      return {
        title: "team_abort failed",
        output: `Could not write RUN_STATUS.md: ${msg}`,
        metadata: errorMetadata,
      }
    }

    let cleanupNote = ""
    try {
      await Team.cleanup(teamName)
    } catch (err: unknown) {
      cleanupNote = `\n\nNote: cleanup raised an error: ${err instanceof Error ? err.message : String(err)}`
    }

    const successMetadata: Record<string, unknown> = {
      reason: params.reason,
      incomplete_tasks: params.incomplete_tasks,
      report_path: reportPath,
    }
    return {
      title: "Run aborted",
      output:
        `Wrote ${reportPath}.\n\n` +
        report +
        cleanupNote,
      metadata: successMetadata,
    }
  },
})

/**
 * Check a teammate's live activity — last file-system activity age, recent tool
 * calls, and story file state. Call this BEFORE any status-check message or
 * shutdown to avoid interrupting an agent that is actively working.
 */
export const TeamCheckTool = Tool.define("team_check", {
  description:
    "Check a teammate's live activity state — last tool call timestamp, recent tool calls, " +
    "and parsed story file fields (Status, Currently). Use this BEFORE sending a status-check " +
    "team_message or calling team_shutdown to verify the member is actually stuck, not just " +
    "running many sequential tool calls without updating their story file.",
  parameters: z.object({
    name: z.string().describe("Name of the teammate to inspect"),
  }),
  async execute(params, ctx): Promise<{ title: string; output: string; metadata: Record<string, any> }> {
    const teamInfo = await Team.findBySession(ctx.sessionID)
    if (!teamInfo || teamInfo.role !== "lead") {
      return { title: "Error", output: "Only the team lead can use team_check.", metadata: {} }
    }

    const member = teamInfo.team.members.find((m) => m.name === params.name)
    if (!member) {
      return {
        title: "Error",
        output: `Teammate "${params.name}" not found in team "${teamInfo.team.name}".`,
        metadata: {},
      }
    }

    const sessionID = member.sessionID
    const storageBase = path.join(Global.Path.data, "storage")
    const msgDir = path.join(storageBase, "message", sessionID)

    // --- Gather message files and compute last activity ---
    let lastActivityMs: number | undefined
    const recentToolCalls: Array<{ tool: string; state: string; ts: number }> = []

    try {
      const entries = await fs.readdir(msgDir)
      // Each entry is "<msgID>.json"
      const jsonFiles = entries.filter((e) => e.endsWith(".json")).map((e) => path.join(msgDir, e))

      // Stat all files to find the most recently touched one
      const stats = await Promise.all(
        jsonFiles.map((f) =>
          fs.stat(f).then((s) => ({ file: f, mtimeMs: s.mtimeMs })).catch(() => null),
        ),
      )
      const validStats = stats.filter((s): s is { file: string; mtimeMs: number } => s !== null)
      if (validStats.length > 0) {
        lastActivityMs = Math.max(...validStats.map((s) => s.mtimeMs))
      }

      // Sort by mtime descending to read most recent messages first
      validStats.sort((a, b) => b.mtimeMs - a.mtimeMs)

      // Collect tool calls from part files of the most recent messages
      for (const { file } of validStats.slice(0, 5)) {
        if (recentToolCalls.length >= 3) break
        try {
          const msgJson = await Bun.file(file).json()
          const msgID: string = msgJson.id
          if (!msgID) continue
          const partDir = path.join(storageBase, "part", msgID)
          let partEntries: string[]
          try {
            partEntries = await fs.readdir(partDir)
          } catch {
            continue
          }
          const partFiles = partEntries.filter((e) => e.endsWith(".json")).map((e) => path.join(partDir, e))
          // Stat parts to sort by mtime descending
          const partStats = await Promise.all(
            partFiles.map((f) =>
              fs.stat(f).then((s) => ({ file: f, mtimeMs: s.mtimeMs })).catch(() => null),
            ),
          )
          const validParts = partStats
            .filter((s): s is { file: string; mtimeMs: number } => s !== null)
            .sort((a, b) => b.mtimeMs - a.mtimeMs)

          for (const { file: partFile, mtimeMs } of validParts) {
            if (recentToolCalls.length >= 3) break
            try {
              const part = await Bun.file(partFile).json()
              if (part.type === "tool" && part.tool) {
                recentToolCalls.push({
                  tool: String(part.tool),
                  state: String(part.state?.status ?? "unknown"),
                  ts: mtimeMs,
                })
              }
            } catch {
              // skip unreadable part
            }
          }
        } catch {
          // skip unreadable message
        }
      }
    } catch {
      // msgDir may not exist if member is brand new
    }

    const now = Date.now()
    const lastActivityMsAgo = lastActivityMs !== undefined ? now - lastActivityMs : undefined

    // --- Parse story file ---
    let storyStatus: string | undefined
    let storyCurrently: string | undefined
    let storyUpdated: string | undefined

    const storyGlob = new Bun.Glob(".opencode/plans/stories/*.md")
    try {
      const allStories = await Array.fromAsync(
        storyGlob.scan({ cwd: Instance.worktree, absolute: true }),
      )
      // Match story file that contains the member name
      for (const storyPath of allStories) {
        try {
          const content = await Bun.file(storyPath).text()
          if (!content.includes(params.name) && !path.basename(storyPath).toLowerCase().includes(params.name.toLowerCase())) {
            // Also try matching the agent name for confirmation
            if (!content.includes(member.agent)) continue
          }
          const statusMatch = content.match(/\*\*Status:\*\*\s*(.+)/)
          const currentlyMatch = content.match(/\*\*Currently:\*\*\s*(.+)/)
          const updatedMatch = content.match(/\*\*Updated:\*\*\s*(.+)/)
          if (statusMatch?.[1]) {
            storyStatus = statusMatch[1].trim()
            storyCurrently = currentlyMatch?.[1]?.trim()
            storyUpdated = updatedMatch?.[1]?.trim()
            break
          }
        } catch {
          // skip unreadable story
        }
      }
    } catch {
      // no stories directory
    }

    // --- Gate 8 — Currently field staleness ---
    // Only flagged when status is in_progress and Updated timestamp is stale.
    // Skipped entirely when the member is idle_waiting — staleness is expected
    // and IS NOT a stuck signal under the Phase E event-driven idle model.
    const isIdleWaiting = member.status === "idle_waiting"
    const STALE_THRESHOLD_SECONDS = 300
    let storyStaleness: { age_seconds: number; threshold_seconds: number } | undefined
    if (!isIdleWaiting && storyStatus?.toLowerCase() === "in_progress" && storyUpdated) {
      try {
        const updatedMs = new Date(storyUpdated).getTime()
        if (Number.isFinite(updatedMs) && updatedMs > 0) {
          const ageMs = now - updatedMs
          const ageSeconds = Math.floor(ageMs / 1000)
          if (ageSeconds > STALE_THRESHOLD_SECONDS) {
            storyStaleness = { age_seconds: ageSeconds, threshold_seconds: STALE_THRESHOLD_SECONDS }
          }
        }
      } catch {
        // non-parseable Updated field — skip
      }
    }

    // --- Gate 6 — PLAN.md vs story Status drift (team-wide scan) ---
    const planDrift = await scanPlanStoryDrift().catch(() => [] as DriftItem[])

    // --- Format output ---
    const fmtAgo = (ms: number): string => {
      if (ms < 1000) return `${ms}ms`
      const s = Math.round(ms / 1000)
      if (s < 60) return `${s}s`
      const m = Math.floor(s / 60)
      const rem = s % 60
      return rem > 0 ? `${m}m${rem}s` : `${m}m`
    }

    const activityLine =
      lastActivityMsAgo !== undefined
        ? `Last activity: ${fmtAgo(lastActivityMsAgo)} ago`
        : "Last activity: unknown (no session storage found)"

    const toolLines =
      recentToolCalls.length > 0
        ? recentToolCalls.map((tc) => `  - ${tc.tool} (${tc.state}) at ${new Date(tc.ts).toISOString()}`)
        : ["  (no recent tool calls found)"]

    const storyLines = [
      storyStatus ? `  Status: ${storyStatus}` : "  Status: (not found)",
      storyCurrently ? `  Currently: ${storyCurrently}` : undefined,
      storyUpdated ? `  Updated: ${storyUpdated}` : undefined,
      storyStaleness
        ? `  STALE: story has not been updated in ${storyStaleness.age_seconds}s (threshold ${storyStaleness.threshold_seconds}s)`
        : undefined,
    ].filter(Boolean) as string[]

    const driftLines =
      planDrift.length > 0
        ? [
            "",
            "PLAN.md drift detected:",
            ...planDrift.map(
              (d) =>
                `  [${d.type}] ${d.taskId}: story=${d.storyStatus} plan=${d.planStatus}` +
                (d.type === "verify_debt"
                  ? " — orchestrator may have skipped update_plan"
                  : " — plan marked done before agent finished"),
            ),
          ]
        : []

    const idleWaitingNote = isIdleWaiting
      ? [
          "",
          "Member is idle_waiting — this is the expected zero-compute state under Phase E.",
          "Stale activity is NOT a stuck signal here; the member resumes when its wake subscriptions fire.",
        ]
      : []

    const output = [
      `Teammate: ${params.name} (${member.agent}) — team status: ${member.status}`,
      activityLine,
      "",
      "Recent tool calls (most recent first):",
      ...toolLines,
      "",
      "Story file state:",
      ...storyLines,
      ...driftLines,
      ...idleWaitingNote,
    ].join("\n")

    const metadata: Record<string, unknown> = {
      name: params.name,
      status: member.status,
      is_idle_waiting: isIdleWaiting,
      last_activity_ms_ago: lastActivityMsAgo,
      recent_tool_calls: recentToolCalls,
      story_status: storyStatus,
      story_currently: storyCurrently,
      story_updated: storyUpdated,
      story_staleness: storyStaleness,
      plan_drift: planDrift,
    }

    return {
      title: `team_check: ${params.name}`,
      output,
      metadata,
    }
  },
})
