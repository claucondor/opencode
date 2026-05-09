import z from "zod"
import { BusEvent } from "../bus/bus-event"

export const MemberStatus = z.enum([
  "ready",
  "busy",
  "idle_waiting",
  "shutdown_requested",
  "shutdown_proposed",
  "shutdown",
  "error",
  "draining",
  "shutdown_forced",
  "shutdown_drained",
])
export type MemberStatus = z.infer<typeof MemberStatus>

/**
 * What an `idle_waiting` member is subscribed to wake on.
 *
 * - `story_status_done`   — legacy alias for `story_status_change` with `targetStatus: "done"`.
 *                           Kept for backward-compat; new code should prefer `story_status_change`.
 * - `story_status_change` — the story file at `storyPath` flips its `Status:` field. If
 *                           `targetStatus` is set, only fires when Status transitions to that
 *                           specific value; if unset, fires on any Status value change.
 * - `peer_message`        — a team message arrives. Optional `from` narrows to a specific sender.
 * - `any_event`           — wake on any team message (the lead's default subscription).
 * - `scheduled`           — wake at unix-ms timestamp `at`. Fires once, then is cleared
 *                           (an agent that wants periodic wakes must re-subscribe each turn).
 *                           In-memory only; lost across process restart.
 */
export const WakeSubscription = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("story_status_done"), storyPath: z.string() }),
  z.object({
    kind: z.literal("story_status_change"),
    storyPath: z.string(),
    targetStatus: z.string().optional(),
  }),
  z.object({ kind: z.literal("peer_message"), from: z.string().optional() }),
  z.object({ kind: z.literal("any_event") }),
  z.object({ kind: z.literal("scheduled"), at: z.number() }),
])
export type WakeSubscription = z.infer<typeof WakeSubscription>

export const ExecutionStatus = z.enum([
  "idle",
  "starting",
  "running",
  "cancel_requested",
  "cancelling",
  "cancelled",
  "completing",
  "completed",
  "failed",
  "timed_out",
])
export type ExecutionStatus = z.infer<typeof ExecutionStatus>

/** Validates safe identifiers for team/member names — prevents path traversal */
const SafeName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "Must be lowercase alphanumeric with hyphens, 1-64 chars")

export const TeamMemberCurrentActivitySchema = z.object({
  text: z.string(),
  startedAtMs: z.number(),
  expectedDoneAtMs: z.number(),
})
export type TeamMemberCurrentActivity = z.infer<typeof TeamMemberCurrentActivitySchema>

export const TeamMemberSchema = z.object({
  name: SafeName,
  sessionID: z.string(),
  agent: z.string(),
  status: MemberStatus,
  execution_status: ExecutionStatus.optional(),
  prompt: z.string().optional(),
  /** Model this teammate is using, in "providerID/modelID" format. */
  model: z.string().optional(),
  planApproval: z.enum(["none", "pending", "approved", "rejected"]).optional(),
  /**
   * Heartbeat — the teammate's current declared long operation.
   * Set via Team.setActivity (the team_heartbeat tool); auto-cleared on
   * transitions to ready / shutdown / error.
   */
  currentActivity: TeamMemberCurrentActivitySchema.optional(),
  /**
   * Set to true the first time the member appeals a shutdown.
   * Prevents infinite-appeal abuse — the next shutdown skips proposal.
   * Reset to false after a successful task completion (transition to ready).
   */
  appealUsed: z.boolean().optional(),
  /**
   * Wake subscriptions — events that should resume this member's prompt loop
   * when status is `idle_waiting`. Set at spawn time; consulted by the team
   * messaging layer and the story-file watcher.
   *
   * Default (when omitted) is treated as `[{ kind: "any_event" }]` to preserve
   * the pre-Phase-E "wake on any inbound message" behaviour.
   */
  wake_subscriptions: z.array(WakeSubscription).optional(),
})
export type TeamMember = z.infer<typeof TeamMemberSchema>

export const TeamInfoSchema = z.object({
  name: SafeName,
  leadSessionID: z.string(),
  members: z.array(TeamMemberSchema),
  created: z.number(),
  delegate: z.boolean().optional(),
})
export type TeamInfo = z.infer<typeof TeamInfoSchema>

export const TeamTaskSchema = z.object({
  id: z.string(),
  content: z.string(),
  status: z.enum(["pending", "in_progress", "completed", "cancelled", "blocked"]),
  priority: z.enum(["high", "medium", "low"]),
  assignee: z.string().optional(),
  depends_on: z.array(z.string()).optional(),
})
export type TeamTask = z.infer<typeof TeamTaskSchema>

export namespace TeamEvent {
  export const Created = BusEvent.define(
    "team.created",
    z.object({
      team: TeamInfoSchema,
    }),
  )

  export const MemberSpawned = BusEvent.define(
    "team.member.spawned",
    z.object({
      teamName: z.string(),
      member: TeamMemberSchema,
    }),
  )

  export const MemberStatusChanged = BusEvent.define(
    "team.member.status",
    z.object({
      teamName: z.string(),
      memberName: z.string(),
      status: MemberStatus,
    }),
  )

  export const MemberExecutionChanged = BusEvent.define(
    "team.member.execution",
    z.object({
      teamName: z.string(),
      memberName: z.string(),
      status: ExecutionStatus,
    }),
  )

  export const Message = BusEvent.define(
    "team.message",
    z.object({
      teamName: z.string(),
      from: z.string(),
      to: z.string(),
      text: z.string(),
    }),
  )

  export const Broadcast = BusEvent.define(
    "team.broadcast",
    z.object({
      teamName: z.string(),
      from: z.string(),
      text: z.string(),
    }),
  )

  export const TaskUpdated = BusEvent.define(
    "team.task.updated",
    z.object({
      teamName: z.string(),
      tasks: z.array(TeamTaskSchema),
    }),
  )

  export const TaskClaimed = BusEvent.define(
    "team.task.claimed",
    z.object({
      teamName: z.string(),
      taskId: z.string(),
      memberName: z.string(),
    }),
  )

  export const ShutdownRequest = BusEvent.define(
    "team.shutdown.request",
    z.object({
      teamName: z.string(),
      memberName: z.string(),
    }),
  )

  export const PlanApproval = BusEvent.define(
    "team.plan.approval",
    z.object({
      teamName: z.string(),
      memberName: z.string(),
      approved: z.boolean(),
      feedback: z.string().optional(),
    }),
  )

  export const MessageRead = BusEvent.define(
    "team.message.read",
    z.object({
      teamName: z.string(),
      agentName: z.string(),
      count: z.number(),
    }),
  )

  export const Cleaned = BusEvent.define(
    "team.cleaned",
    z.object({
      teamName: z.string(),
      leadSessionID: z.string(),
      delegate: z.boolean(),
    }),
  )
}
