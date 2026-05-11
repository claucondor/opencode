import { Session } from "."

export namespace MessageWindow {
  /**
   * Tool-use part fields the guards care about. Kept narrow on purpose —
   * if a guard needs more, add it here, not via ad-hoc casts in the
   * call site.
   */
  export type ToolPart = {
    tool: string
    callID: string
    args: unknown // typically the JSON-parsed input the model passed
  }

  /**
   * Tool-use parts emitted during the CURRENT turn (since the last
   * user-role message). Excludes the part with callID === currentCallID
   * — that is the in-flight call. The hook system fires
   * tool.execute.before AFTER opencode persists the in-flight tool_use
   * to the message history, so without the skip a guard would see its
   * own call as "the most recent tool".
   *
   * Returns chronological order (oldest first). Empty array when:
   *   - this is the first tool call of the turn
   *   - no assistant message has tool parts yet
   *
   * If currentCallID is undefined, no skipping happens (rare — most
   * hooks have a callID).
   */
  export async function toolsThisTurn(
    sessionID: string,
    currentCallID?: string,
  ): Promise<ToolPart[]> {
    const msgs = await Session.messages({ sessionID })

    let lastUserIdx = -1
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].info.role === "user") {
        lastUserIdx = i
        break
      }
    }
    const window = lastUserIdx === -1 ? msgs : msgs.slice(lastUserIdx + 1)

    const out: ToolPart[] = []
    for (const msg of window) {
      if (msg.info.role !== "assistant") continue
      for (const part of msg.parts) {
        if (part.type !== "tool") continue
        const tp = part as { tool?: string; type: string; callID?: string; state?: { input?: unknown } }
        if (!tp.tool || !tp.callID) continue
        if (currentCallID && tp.callID === currentCallID) continue
        out.push({
          tool: tp.tool,
          callID: tp.callID,
          args: tp.state?.input ?? {},
        })
      }
    }
    return out
  }
}
