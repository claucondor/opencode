import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { Log } from "../util/log"
import { Session } from "../session"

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
function findMostRecentToolThisTurn(
  messages: Awaited<ReturnType<typeof Session.messages>>,
  currentCallID: string | undefined,
): string | undefined {
  let lastUserIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].info.role === "user") {
      lastUserIdx = i
      break
    }
  }
  const window = lastUserIdx === -1 ? messages : messages.slice(lastUserIdx + 1)

  for (let i = window.length - 1; i >= 0; i--) {
    const msg = window[i]
    if (msg.info.role !== "assistant") continue
    for (let j = msg.parts.length - 1; j >= 0; j--) {
      const part = msg.parts[j]
      if (part.type !== "tool") continue
      const tp = part as { tool?: string; type: string; callID?: string }
      // Skip the current in-flight call — tool.execute.before runs AFTER
      // opencode persists the tool_use part to the message history. Without
      // this skip, the guard would see the very call it's evaluating as
      // "the most recent tool" and reject the FIRST team_wait, which
      // defeats the entire purpose of the tool.
      if (currentCallID && tp.callID === currentCallID) continue
      if (tp.tool) return tp.tool
    }
  }
  return undefined
}

export async function PostParkGuardPlugin(_input: PluginInput): Promise<Hooks> {
  return {
    "tool.execute.before": async (input, _output) => {
      const sessionID = input.sessionID
      if (!sessionID) return

      const msgs = await Session.messages({ sessionID })
      const mostRecent = findMostRecentToolThisTurn(msgs, input.callID)
      if (mostRecent !== "team_wait") return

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
