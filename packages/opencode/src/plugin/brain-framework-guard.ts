import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { Log } from "../util/log"

const log = Log.create({ service: "plugin.brain-framework-guard" })

/**
 * Canonical brain framework allowlist. Mirrors the table in
 * agent/prompt/flow/_shared/team-protocol.txt. Keep them in sync.
 *
 * Skill names like "cadence-testing" are NOT framework values — agents
 * have repeatedly defaulted to the skill name when proposing, polluting
 * the corpus with un-searchable buckets. This guard rejects any framework
 * value outside the allowlist at the call site, before the request leaves
 * opencode for the brain backend.
 */
const VALID_FRAMEWORKS: ReadonlySet<string> = new Set([
  "cadence-lang",
  "cadence-cdc",
  "cadence-tokens",
  "cadence-deploy",
  "cadence-audit",
  "cadence-cu",
  "cadence-cross-vm",
  "cadence-economics",
  "fcl-react",
  "flow-cli",
])

/**
 * Common skill-name → framework mappings, surfaced in the error message
 * to redirect the agent without a second round-trip. Extend as new
 * skill/framework pairs cause the same confusion.
 */
const SKILL_TO_FRAMEWORK_HINT: Record<string, string> = {
  "cadence-testing": "cadence-cdc",
  "cadence-scaffold": "cadence-lang",
  "flow-react-sdk": "fcl-react",
  "flow-project-setup": "flow-cli",
  "flow-defi": "cadence-economics",
  "flow-tokenomics": "cadence-economics",
}

export async function BrainFrameworkGuardPlugin(_input: PluginInput): Promise<Hooks> {
  return {
    "tool.execute.before": async (input, output) => {
      // Native opencode tool, NOT MCP. Defined in tool/brain.ts via Tool.define("brain_propose", ...).
      if (input.tool !== "brain_propose") return

      const args = output.args as { framework?: unknown } | undefined
      const fw = typeof args?.framework === "string" ? args.framework : undefined

      // No framework specified: let the backend decide. Strict on write,
      // lenient on absence — some legacy proposals omit framework entirely
      // and we don't want the guard to block a category-less proposal that
      // would otherwise succeed at the backend.
      if (!fw) return

      if (VALID_FRAMEWORKS.has(fw)) return

      log.warn("brain framework rejected", {
        sessionID: input.sessionID,
        framework: fw,
      })

      const valid = [...VALID_FRAMEWORKS].join(", ")
      const skillHint = SKILL_TO_FRAMEWORK_HINT[fw]
      const hintLine = skillHint
        ? `\n\nLooks like you used a skill name as the framework. The skill "${fw}" maps to framework "${skillHint}" — re-call brain_propose with framework: "${skillHint}".`
        : `\n\nIf you derived the value from a \`skill("${fw}")\` line, that's the bug — the skill name and the framework value are different concepts. Pick the framework from the table above whose domain best matches your proposal's content.`

      throw new Error(
        `BRAIN_FRAMEWORK_REJECTED: framework "${fw}" is not in the allowlist. ` +
          `Valid values: ${valid}.${hintLine}`,
      )
    },
  }
}
