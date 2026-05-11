import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { Log } from "../util/log"
import { Session } from "../session"

const log = Log.create({ service: "plugin.repeated-call-guard" })

/**
 * Threshold for "this exact tool call has already been made N times since
 * the last user message". After hitting this, the next attempt at the same
 * (tool, args) combo is rejected.
 *
 * 2 prior identical calls + the new one = 3 total. We reject on the 3rd
 * — the first two might be legitimate retries (rate limit hiccup, network
 * blip), but a third identical call is a stuck loop.
 */
const MAX_IDENTICAL_CALLS = 2

/**
 * Tools that legitimately get called many times with identical args during
 * normal operation and should NOT be guarded against repetition. Read-only
 * filesystem tools, lookup tools, etc. — these can fire many times in a
 * row in a polling-from-disk pattern that is benign.
 *
 * The whole POINT of this guard is to stop agents that are stuck calling
 * coordination/messaging/spawn tools in a loop, where each call has the
 * same observable effect and the agent's "thinking" admits the loop is
 * wrong but it can't break out.
 */
const EXEMPT_TOOLS = new Set<string>([
  // Read-only file tools — fine to call repeatedly with same args
  "read",
  "glob",
  "grep",
  "list",
  // Brain queries — same query repeated is OK (results may have updated)
  "brain_search",
  // team_wait is intentionally exempt — the post-park guard handles the
  // "I parked, now I'm calling another tool" case directly. If a model calls
  // team_wait twice in a row, the post-park guard rejects the second one
  // with a more specific error than "repeated call".
  "team_wait",
])

function fingerprint(tool: string, args: unknown): string {
  // Stable JSON: sort keys so {a:1,b:2} === {b:2,a:1}.
  let argsStr: string
  try {
    if (args && typeof args === "object" && !Array.isArray(args)) {
      const keys = Object.keys(args as Record<string, unknown>).sort()
      const sorted: Record<string, unknown> = {}
      for (const k of keys) sorted[k] = (args as Record<string, unknown>)[k]
      argsStr = JSON.stringify(sorted)
    } else {
      argsStr = JSON.stringify(args ?? null)
    }
  } catch {
    argsStr = String(args)
  }
  return `${tool}::${argsStr}`
}

export async function RepeatedCallGuardPlugin(_input: PluginInput): Promise<Hooks> {
  return {
    "tool.execute.before": async (input, output) => {
      if (EXEMPT_TOOLS.has(input.tool)) return

      const sessionID = input.sessionID
      if (!sessionID) return

      const args = (output.args ?? {}) as unknown
      const currentFp = fingerprint(input.tool, args)

      const msgs = await Session.messages({ sessionID })

      // Window starts after the last user-role message — that is the
      // current "turn". A fresh user message resets the count.
      let lastUserIdx = -1
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].info.role === "user") {
          lastUserIdx = i
          break
        }
      }
      const window = lastUserIdx === -1 ? msgs : msgs.slice(lastUserIdx + 1)

      let identicalCount = 0
      for (const msg of window) {
        if (msg.info.role !== "assistant") continue
        for (const part of msg.parts) {
          if (part.type !== "tool") continue
          const tp = part as { tool?: string; type: string; callID?: string; state?: { input?: unknown } }
          if (input.callID && tp.callID === input.callID) continue
          const toolName = tp.tool
          if (!toolName || toolName !== input.tool) continue
          // The tool's input args live in part.state.input on the assistant message.
          const priorArgs = tp.state?.input ?? {}
          if (fingerprint(toolName, priorArgs) === currentFp) identicalCount++
        }
      }

      if (identicalCount < MAX_IDENTICAL_CALLS) return

      log.warn("repeated identical call detected", {
        sessionID,
        tool: input.tool,
        priorIdenticalCount: identicalCount,
      })

      throw new Error(
        `STOP_REPEATED_CALL: this exact (tool="${input.tool}", args) call has already been made ${identicalCount} times ` +
          `since the last user message. Repeating it gives no new information — the system state has not changed between ` +
          `your previous identical calls and this one. ` +
          `\n\nEnd your turn now. Output a single short text response (no tool calls). ` +
          `The next user message — including any teammate Handoff Block delivered via autoWake — ` +
          `will give you fresh state. There is nothing to do until then. ` +
          `\n\nIf you genuinely need to retry the same call, change at least one argument so the call is not byte-identical.`,
      )
    },
  }
}
