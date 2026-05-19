import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { Log } from "../util/log"
import { FRAMEWORK_VALUES } from "../tool/brain"

const log = Log.create({ service: "plugin.brain-framework-guard" })

/**
 * Canonical brain framework allowlist, derived from the single source of
 * truth in tool/brain.ts. Importing FRAMEWORK_VALUES means the allowlist
 * and the z.enum stay in sync at compile time — drift becomes a typecheck
 * error, not a silent runtime rejection.
 *
 * Skill names are NOT framework values — agents have repeatedly defaulted
 * to a skill name when proposing, polluting the corpus with un-searchable
 * buckets. This guard rejects any framework value outside the allowlist at
 * the call site, before the request leaves opencode for the brain backend.
 */
export const VALID_FRAMEWORKS: ReadonlySet<string> = new Set(FRAMEWORK_VALUES)

/**
 * Maps SKILL NAMES that agents sometimes type by mistake to the correct
 * framework value. Keys MUST NOT be valid framework values — if a key is
 * also a valid framework, the hint is misleading (the agent typed a valid
 * framework and the guard would have accepted it anyway; adding a "redirect"
 * for it implies it was wrong, which is false and harmful).
 *
 * Rule: every key here must satisfy !VALID_FRAMEWORKS.has(key).
 * Extend as new skill-name → framework confusions appear in production.
 */
export const SKILL_TO_FRAMEWORK_HINT: Record<string, string> = {
  "cadence-scaffold": "cadence-lang",
  "flow-react-sdk": "fcl-react",
  "flow-project-setup": "flow-cli",
  "flow-dev-setup": "flow-cli",
  "cadence-randomness": "cadence-lang",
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
