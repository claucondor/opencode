import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { Log } from "../util/log"
import { MessageWindow } from "../session/message-window"

const log = Log.create({ service: "plugin.anti-poll" })

const POLLING_TOOLS = new Set(["team_check", "team_status", "team_read_inbox"])

const ACTION_TOOLS = new Set([
  "team_message",
  "team_broadcast",
  "team_spawn",
  "team_shutdown",
  "team_cleanup",
  "team_abort",
  "team_create",
  "team_claim",
  "team_approve_plan",
  "team_accept_appeal",
  "team_tasks",
  "team_wait",
  "update_plan",
  "plan_exit",
])

function pollingError(toolName: string, count: number, recentTools: string[]): Error {
  return new Error(
    `STOP_POLLING: ${toolName} was just called and the previous tool calls were ${JSON.stringify(recentTools)}. ` +
      `That is the polling anti-pattern (${count}+ coordination-only tool calls without an intervening action). ` +
      `End your run instead. autoWake delivers any teammate message as a user-message at the start of your next prompt loop. ` +
      `There is nothing to "check" until then.`,
  )
}

export async function AntiPollPlugin(_input: PluginInput): Promise<Hooks> {
  return {
    "tool.execute.before": async (input, _output) => {
      if (!POLLING_TOOLS.has(input.tool)) return

      const sessionID = input.sessionID
      if (!sessionID) return

      const tools = await MessageWindow.toolsThisTurn(sessionID, input.callID)

      let pollingToolUses = 0
      let actionToolUses = 0
      const recentTools: string[] = []
      for (const t of tools) {
        recentTools.push(t.tool)
        if (POLLING_TOOLS.has(t.tool)) pollingToolUses++
        if (ACTION_TOOLS.has(t.tool)) actionToolUses++
      }

      if (actionToolUses > pollingToolUses) return

      if (pollingToolUses >= 1) {
        log.info("polling detected", {
          sessionID,
          tool: input.tool,
          pollingCount: pollingToolUses,
          actionCount: actionToolUses,
          recentTools: recentTools.slice(-10),
        })
        throw pollingError(input.tool, pollingToolUses + 1, recentTools.slice(-10))
      }
    },
  }
}
