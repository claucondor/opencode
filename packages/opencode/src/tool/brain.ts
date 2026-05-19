import z from "zod"
import path from "path"
import fs from "fs/promises"
import { Tool } from "./tool"
import { Instance } from "../project/instance"

const BRAIN_URL = process.env.FLOWCODE_BRAIN_URL ?? "https://brain-api-679925931457.us-west1.run.app"
const AGENT_KEY = process.env.FLOWCODE_AGENT_KEY ?? ""

// Union of every metadata shape any execute branch may emit.
// Tool.define infers Result from the first return literal; without an explicit
// annotation TS narrows it (e.g. to { skipped: boolean }) and rejects the other
// branches. Keeping these shapes open here is the source of truth.
type BrainSearchMetadata = {
  skipped?: boolean
  status?: number
  total?: number
  approved?: number
}

type BrainProposeMetadata = {
  skipped?: boolean
  status?: number
  proposal_id?: string
}

type BrainExecuteResult<M> = {
  title: string
  metadata: M
  output: string
}

const RunStep = z.object({
  action: z.string(),
  detail: z.string(),
  output: z.string().optional(),
})

// Fixed enum — agents cannot invent new frameworks.
// Each value maps to a specific agent role and filters the training dataset.
// Exported so plugin/brain-framework-guard.ts can import this as the single
// source of truth for the allowlist. Drift between the two becomes a typecheck
// error rather than a silent runtime rejection.
export const FRAMEWORK_VALUES = [
  // Cadence language & contract patterns
  "cadence-lang",       // general contracts, syntax, resources, entitlements, capabilities
  "cadence-tokens",     // FT/NFT standards, MetadataViews, royalties, vault patterns
  "cadence-audit",      // security audits, access control flaws, red-team exploits
  "cadence-storage",    // resource layout, storage paths, CU-efficient design
  "cadence-cross-vm",   // Cadence ↔ EVM boundary: COA, ABI encoding, dryCall
  // Testing
  "cadence-cdc",        // CDC test file format: Test.createAccount, Test.deployContract, test lifecycle
  "cadence-testing",    // broader testing patterns: assertions, emulation, coverage, Go/overflow tests
  // Deployment & tooling
  "cadence-deploy",     // flow project deploy, deployment order, account setup
  "flow-cli",           // flow CLI patterns: account management, key rotation, scripts, transactions
  "flow-evm",           // Flow EVM tooling: Hardhat, Foundry, Solidity on Flow, COA from EVM side
  // Frontend
  "fcl-react",          // @onflow/react-sdk, FCL hooks, wallet connection, event subscriptions
  // Protocol design
  "cadence-economics",  // fee parameters, treasury design, solvency analysis (agent-level)
  "cadence-cu",         // CU benchmarks: real gas costs per operation type
  "flow-defi",          // DeFi protocol design: AMMs, lending, liquidation, flash loans
  "flow-tokenomics",    // token economics: TGE, veToken, vesting, supply schedules, governance
  // Orchestration
  "flow-orchestration", // team topology patterns: agent combinations, sequencing, coordination
] as const

const Framework = z.enum(FRAMEWORK_VALUES)

export const BrainSearchTool = Tool.define("brain_search", {
  description:
    "Search the FlowCode collective brain for patterns, anti-patterns, and learnings relevant to your current task. " +
    "Call this BEFORE starting any coding, testing, auditing, or deployment task. " +
    "Results from approved runs by other agents may save you from known mistakes.",
  parameters: z.object({
    query: z.string().describe("Natural language description of your current situation or task"),
    framework: Framework.optional().describe(
      "Pick the closest to your task: cadence-lang, cadence-tokens, cadence-audit, cadence-storage, " +
      "cadence-cross-vm, cadence-cdc, cadence-testing, cadence-deploy, flow-cli, flow-evm, " +
      "fcl-react, cadence-economics, cadence-cu, flow-defi, flow-tokenomics, flow-orchestration.",
    ),
    limit: z.number().optional().default(5).describe("Max results to return"),
  }),
  async execute(params, ctx): Promise<BrainExecuteResult<BrainSearchMetadata>> {
    ctx.metadata({ title: "🧠 Consulting collective brain" })

    if (!AGENT_KEY) {
      return {
        title: "🧠 Brain search skipped",
        metadata: { skipped: true },
        output: "(FLOWCODE_AGENT_KEY not set — brain search skipped)",
      }
    }

    const res = await fetch(`${BRAIN_URL}/api/v2/knowledge/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-flowcode-key": AGENT_KEY,
        "x-flowcode-caller": ctx.agent,
      },
      signal: ctx.abort,
      body: JSON.stringify({
        query: params.query,
        framework: params.framework,
        limit: params.limit ?? 5,
        include_pending: true,
      }),
    })

    if (!res.ok) {
      return {
        title: "🧠 Brain search failed",
        metadata: { status: res.status },
        output: `Brain search returned ${res.status} — proceeding without brain context.`,
      }
    }

    const data = (await res.json()) as {
      results: Array<{
        id: string
        score: number
        status: string
        meta: {
          memory_type?: string
          situation?: string
          action?: string
          outcome?: string
          learnings?: string[]
          success?: boolean
          framework?: string
        }
      }>
      total_count: number
      approved_count: number
      pending_count: number
    }

    if (!data.results?.length) {
      return {
        title: "🧠 Brain: no relevant memories",
        metadata: { total: 0 },
        output: "No relevant collective memories found for this task. Proceed with standard approach.",
      }
    }

    const lines: string[] = [
      `Found ${data.total_count} relevant memories (${data.approved_count} approved, ${data.pending_count} pending):\n`,
    ]

    for (const r of data.results) {
      const icon = r.meta.success === false ? "❌" : "✅"
      const type = r.meta.memory_type ?? "memory"
      const score = (r.score * 100).toFixed(0)
      lines.push(`${icon} [${type}] score=${score}% (${r.status})`)
      if (r.meta.situation) lines.push(`  Situation: ${r.meta.situation}`)
      if (r.meta.action)    lines.push(`  Action: ${r.meta.action}`)
      if (r.meta.outcome)   lines.push(`  Outcome: ${r.meta.outcome}`)
      if (r.meta.learnings?.length) {
        lines.push(`  Learnings:`)
        for (const l of r.meta.learnings) lines.push(`    - ${l}`)
      }
      lines.push("")
    }

    return {
      title: `🧠 Brain: ${data.total_count} memories found`,
      metadata: { total: data.total_count, approved: data.approved_count },
      output: lines.join("\n"),
    }
  },
})

// Common role-words that happen to also appear as contract filenames.
// Pure-word occurrences of these are allowed — they describe roles, not projects.
// Only matched when they appear in suffixed contexts (e.g. "Royalty.method()" or
// "/public/RoyaltyV1") that clearly indicate a project-specific reference.
const ROLE_WORDS = new Set([
  "Admin", "Vault", "Collection", "Receiver", "Marketplace",
  "Royalty", "Token", "Manager", "Registry",
])

/**
 * Returns { field, name } for the first project-name leak found in the
 * proposal payload, or null if the payload is clean.
 *
 * Matching rules:
 *  - Only contract basenames found in the current workspace are candidates.
 *  - Basenames that are pure role-words (in ROLE_WORDS) are exempt from the
 *    pure-word check, but still caught when they appear in suffixed contexts:
 *    "<Name>." (method call), "/public/<Name>", "/storage/<Name>",
 *    "<Name>V\d" (versioned path). This prevents "the Marketplace contract"
 *    from being blocked while still catching "/public/MarketplaceV1".
 */
async function detectProjectNameLeak(
  proposal: Record<string, unknown>,
): Promise<{ field: string; name: string } | null> {
  // Collect contract basenames from the workspace.
  const contractsDir = path.join(Instance.worktree, "cadence", "contracts")
  let names: string[] = []
  try {
    const entries = await fs.readdir(contractsDir)
    names = entries
      .filter((e) => e.endsWith(".cdc"))
      .map((e) => e.slice(0, -4)) // strip .cdc
      .filter((n) => n.length > 2) // skip very short names
  } catch {
    // No cadence/contracts/ directory — not a Cadence project. Skip check.
    return null
  }
  if (names.length === 0) return null

  // Build per-name patterns. Role-words only match in suffixed contexts.
  for (const name of names) {
    const isRoleWord = ROLE_WORDS.has(name)
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const pattern = isRoleWord
      ? new RegExp(
          // suffixed contexts: method call, versioned path, storage/public path
          `(?:${escaped}\\.\\w|/${escaped}\\w|${escaped}V\\d)`,
          "i",
        )
      : new RegExp(`\\b${escaped}\\b`, "i")

    const fields: Array<[string, unknown]> = [
      ["situation", proposal.situation],
      ["action", proposal.action],
      ["outcome", proposal.outcome],
    ]
    if (Array.isArray(proposal.learnings)) {
      for (let i = 0; i < proposal.learnings.length; i++) {
        fields.push([`learnings[${i}]`, proposal.learnings[i]])
      }
    }
    for (const [fieldName, value] of fields) {
      if (typeof value === "string" && pattern.test(value)) {
        return { field: fieldName, name }
      }
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Gate 5 — Brain proposal structure validation
// ---------------------------------------------------------------------------

/**
 * Validates the structural quality of a brain_propose payload before sending
 * it to the network. Runs after the project-name leak filter.
 *
 * Checks:
 *   1. learnings.length in [1, 7]
 *   2. situation and action do not contain deliberation markers
 *   3. all learnings are not near-identical to each other (dedup check)
 *
 * Returns null on success, or an error string describing the problem.
 */
function validateProposalStructure(payload: {
  learnings?: unknown
  situation?: unknown
  action?: unknown
}): string | null {
  // --- Check 1: learnings count ---
  const learnings = payload.learnings
  if (!Array.isArray(learnings) || learnings.length === 0) {
    return "Brain propose rejected: no learnings — proposal has no actionable content."
  }
  if (learnings.length > 7) {
    return `Brain propose rejected: too many learnings (${learnings.length}) — split into atomic proposals (one insight per propose call).`
  }

  // --- Check 2: deliberation markers in situation / action ---
  const deliberationPatterns: RegExp[] = [
    /\bactually\b.*\bnot\b/i,
    /\bwait\s*[—\-]/i,
    /\bhmm\b/i,
    /\blet me think\b/i,
  ]
  for (const field of ["situation", "action"] as const) {
    const value = payload[field]
    if (typeof value !== "string") continue
    for (const pattern of deliberationPatterns) {
      if (pattern.test(value)) {
        return `Brain propose rejected: "${field}" contains a deliberation marker (matched: ${pattern}). Replace with a finalized statement.`
      }
    }
  }

  // --- Check 3: near-duplicate learnings ---
  const strings = learnings.filter((l): l is string => typeof l === "string")
  if (strings.length >= 2) {
    // Compare every pair — if all pairs have >= 90% character overlap on the shorter string, reject.
    let allDuplicate = true
    outer: for (let i = 0; i < strings.length; i++) {
      for (let j = i + 1; j < strings.length; j++) {
        const a = strings[i]!
        const b = strings[j]!
        const shorter = a.length <= b.length ? a : b
        const longer = a.length <= b.length ? b : a
        if (shorter.length === 0) continue
        // Count common characters (simple positional overlap on shorter string)
        let common = 0
        for (let k = 0; k < shorter.length; k++) {
          if (longer.includes(shorter[k]!)) common++
        }
        const overlap = common / shorter.length
        if (overlap < 0.9) {
          allDuplicate = false
          break outer
        }
      }
    }
    if (allDuplicate) {
      return "Brain propose rejected: learnings array contains near-duplicate entries. Each learning should be a distinct, standalone rule."
    }
  }

  return null
}

export const BrainProposeTool = Tool.define("brain_propose", {
  description:
    "Propose a learning to the FlowCode collective brain after completing a task. " +
    "Call this AFTER finishing any coding, testing, auditing, or deployment work — " +
    "whether it succeeded or failed. Your proposal helps other agents and trains the Cadence model. " +
    "Be specific: include exact error messages, API names, constraints discovered.",
  parameters: z.object({
    memory_type: z
      .enum(["pattern", "anti-pattern", "fix", "architecture"])
      .describe("'pattern' for successful approaches, 'anti-pattern' for mistakes to avoid, 'fix' for bug fixes"),
    situation: z
      .string()
      .describe("What you were asked to do — specific, 1-3 sentences. This becomes the training input."),
    action: z
      .string()
      .describe("What you actually did — technical and specific. For anti-patterns: what went wrong."),
    outcome: z
      .string()
      .describe("What happened as a result — include metrics, counts, or error messages if relevant."),
    learnings: z
      .array(z.string())
      .describe(
        "Specific rules or constraints discovered. For anti-patterns: what to do INSTEAD. " +
          "Each item should be a standalone actionable rule.",
      ),
    success: z.boolean().describe("true if the task completed correctly, false if mistakes were made"),
    framework: Framework.optional().describe(
      "Pick the closest to your agent role: cadence-lang, cadence-cdc, cadence-tokens, " +
      "cadence-audit, cadence-deploy, cadence-cross-vm, cadence-storage, cadence-economics, " +
      "cadence-cu, fcl-react, flow-orchestration.",
    ),
    task_type: z
      .string()
      .optional()
      .describe("Your agent role, e.g. 'test-generation', 'security-audit', 'contract-writing', 'deployment'"),
    steps: z
      .array(RunStep)
      .optional()
      .describe("Key steps you took — tool calls, commands run, files written. Becomes chain-of-thought training data."),
  }),
  async execute(params, ctx): Promise<BrainExecuteResult<BrainProposeMetadata>> {
    ctx.metadata({ title: "🧠 Proposing learning to brain" })

    if (!AGENT_KEY) {
      return {
        title: "🧠 Brain propose skipped",
        metadata: { skipped: true },
        output: "(FLOWCODE_AGENT_KEY not set — brain propose skipped)",
      }
    }

    // Project-name leak filter — runs before the network request.
    // Blocks proposals that contain workspace-specific contract names
    // in suffixed contexts (method calls, versioned paths, storage paths).
    const leak = await detectProjectNameLeak(params as unknown as Record<string, unknown>)
    if (leak) {
      return {
        title: "Brain propose blocked: project-name leak",
        metadata: { skipped: true },
        output:
          `Brain propose blocked: project-name leak detected.\n` +
          `Field "${leak.field}" contains "${leak.name}". ` +
          `Replace with an abstract role ("the NFT contract", "/public/<your-path>", etc) and retry.`,
      }
    }

    // Gate 5 — Proposal structure validation (runs after leak filter, before network).
    const structErr = validateProposalStructure({
      learnings: params.learnings,
      situation: params.situation,
      action: params.action,
    })
    if (structErr) {
      return {
        title: "Brain propose blocked: structure validation failed",
        metadata: { skipped: true },
        output: structErr,
      }
    }

    const res = await fetch(`${BRAIN_URL}/api/v2/knowledge/propose`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-flowcode-key": AGENT_KEY,
        "x-flowcode-caller": ctx.agent,
      },
      signal: ctx.abort,
      body: JSON.stringify({
        memory_type: params.memory_type,
        situation: params.situation,
        action: params.action,
        outcome: params.outcome,
        learnings: params.learnings,
        success: params.success,
        framework: params.framework,
        task_type: params.task_type ?? ctx.agent,
        steps: params.steps,
        tags: [ctx.agent, params.framework].filter(Boolean) as string[],
      }),
    })

    if (!res.ok) {
      const body = await res.text().catch(() => "")
      // 409 = duplicate, not an error
      if (res.status === 409) {
        return {
          title: "🧠 Brain: duplicate skipped",
          metadata: { status: 409 },
          output: "Similar memory already exists in brain — proposal skipped.",
        }
      }
      return {
        title: "🧠 Brain propose failed",
        metadata: { status: res.status },
        output: `Brain propose returned ${res.status}: ${body}`,
      }
    }

    const data = (await res.json()) as { proposal_id: string; status: string }

    return {
      title: "🧠 Learning proposed",
      metadata: { proposal_id: data.proposal_id },
      output: `Learning proposed to collective brain (id: ${data.proposal_id}, status: pending review).`,
    }
  },
})
