import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { Log } from "../util/log"
import { MessageWindow } from "../session/message-window"

const log = Log.create({ service: "plugin.post-park-guard" })

/**
 * Pairs with the team_wait tool. Once an agent calls team_wait its turn is
 * supposed to end — autoWake will resume it with a fresh user-message when
 * something actually changes. But the underlying model is often trained to
 * keep emitting tool calls. This guard catches "I parked, but I'm calling
 * one more thing anyway" and rejects it with a strong directive.
 *
 * Two cases handled:
 *   1. Agent calls team_wait, then immediately calls team_wait again
 *      (the loop pattern reappears with team_wait as the loop tool itself).
 *   2. Agent calls team_wait, then any other tool. Same loop, different
 *      tool. Both are rejected.
 */
export async function PostParkGuardPlugin(_input: PluginInput): Promise<Hooks> {
  return {
    "tool.execute.before": async (input, _output) => {
      const sessionID = input.sessionID
      if (!sessionID) return

      const tools = await MessageWindow.toolsThisTurn(sessionID, input.callID)
      const mostRecent = tools.at(-1)
      if (mostRecent?.tool !== "team_wait") return

      log.warn("post-park violation", {
        sessionID,
        attemptedTool: input.tool,
      })

      throw new Error(
        `STOP_PARKED: you called team_wait — your turn was supposed to end. ` +
          `Calling "${input.tool}" right after team_wait is the same loop pattern team_wait was meant to break. ` +
          `\n\nDo NOT call any tools this turn. Output a single short text response (or no text at all) and stop. ` +
          `autoWake will resume you with a fresh user-message when there is genuinely new state — ` +
          `a teammate Handoff Block, a story status change, a scheduled event, or a direct message from the lead. ` +
          `Until then there is nothing to do.`,
      )
    },
  }
}
