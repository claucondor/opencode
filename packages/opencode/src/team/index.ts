import z from "zod"
import path from "path"
import { Log } from "../util/log"
import { Bus } from "../bus"
import { Instance } from "../project/instance"
import { Storage } from "../storage/storage"
import { Lock } from "../util/lock"
import { fn } from "../util/fn"
import {
  TeamEvent,
  MemberStatus as MemberStatusSchema,
  ExecutionStatus,
  TeamInfoSchema,
  TeamTaskSchema,
  type TeamInfo,
  type TeamMember,
  type TeamMemberCurrentActivity,
  type TeamTask,
  type MemberStatus,
  type ExecutionStatus as ExecutionStatusType,
  type WakeSubscription,
} from "./events"

export {
  TeamEvent,
  ExecutionStatus,
  TeamInfoSchema,
  TeamTaskSchema,
  type TeamInfo,
  type TeamMember,
  type TeamMemberCurrentActivity,
  type TeamTask,
  type WakeSubscription,
} from "./events"

/** Member statuses that auto-clear an active heartbeat — work is no longer in flight. */
const ACTIVITY_CLEARING_STATUSES = new Set<MemberStatus>([
  "ready",
  "idle_waiting",
  "shutdown",
  "error",
  "shutdown_forced",
  "shutdown_proposed",
])

/** Write tools that are denied during plan-approval or delegate mode */
export const WRITE_TOOLS = ["bash", "write", "edit", "multiedit", "apply_patch"] as const

/** File-mutating tools whose permission scope is restricted by the story's Output files. */
const FILE_MUTATION_TOOLS = ["edit", "write", "multiedit", "apply_patch"] as const

const log = Log.create({ service: "team" })

/**
 * Extract a story file path (relative to worktree) from a teammate prompt.
 * Recognises `.opencode/plans/stories/T<NN>-<slug>.md` references the orchestrator
 * is instructed to embed in every spawn prompt.
 */
function extractStoryPath(prompt: string): string | undefined {
  const m = prompt.match(/(?:^|[\s(`'"])(\.opencode\/plans\/stories\/[\w.-]+\.md)/)
  return m?.[1]
}

/**
 * Normalize a single ownership bullet entry. Mirrors the logic in
 * `tool/plan.ts#normalizeOutputPath` — strips backticks and trailing
 * parenthetical annotations, drops anything after the first whitespace.
 *
 * Returns the cleaned path, or `""` if the entry is empty or unparseable.
 */
function normalizeOwnershipEntry(rawLine: string): string {
  let s = rawLine.trim()
  if (!s) return ""
  // Strip leading bullet
  s = s.replace(/^[-*]\s*/, "").trim()
  if (!s) return ""
  // Unwrap a leading backtick-quoted segment
  if (s.startsWith("`")) {
    const closing = s.indexOf("`", 1)
    if (closing > 0) {
      s = (s.slice(1, closing) + s.slice(closing + 1)).trim()
    }
  }
  // Strip trailing parenthetical annotation
  s = s.replace(/\s*\([^)]*\)\s*$/, "").trim()
  // Remove any remaining backticks
  s = s.replace(/`/g, "").trim()
  if (!s) return ""
  // Drop inline prose after first whitespace if any remains
  const first = s.split(/\s+/)[0]
  return first ?? ""
}

/**
 * Three-section file ownership for a story.
 *
 * - `owns`   — primary writer, free to edit/write
 * - `extends` — agent can add content (same edit/write permission today; future
 *              enforcement may add boundaries)
 * - `reads`  — informational; read is allowed by default
 */
export type StoryOwnership = {
  owns: string[]
  extends: string[]
  reads: string[]
}

/**
 * Parse `## Owns` / `## Extends` / `## Reads` sections from a story body.
 *
 * Backward compatible: if none of those headings exist, falls back to
 * `## Output files` and treats every declared path as `owns` (v1 semantics).
 *
 * Deduplication: if a path appears in multiple sections, highest privilege
 * wins — Owns > Extends > Reads.
 *
 * Returns `{ owns: [], extends: [], reads: [] }` when no sections of any kind
 * are present (no restrictions added by the caller).
 */
export function parseStoryFileOwnership(storyContent: string): StoryOwnership {
  function collectSection(heading: string): string[] {
    const re = new RegExp(`##\\s+${heading}\\s*\\n([\\s\\S]*?)(?=\\n##\\s+|\\n#\\s+|$)`, "i")
    const m = storyContent.match(re)
    if (!m || !m[1]) return []
    const out: string[] = []
    for (const rawLine of m[1].split("\n")) {
      const line = rawLine.trim()
      if (!line) continue
      if (!line.startsWith("-") && !line.startsWith("*")) continue
      const cleaned = normalizeOwnershipEntry(line)
      if (!cleaned) continue
      // Skip non-path placeholder entries
      if (cleaned === "—" || cleaned === "-" || /^not-applicable$/i.test(cleaned)) continue
      out.push(cleaned)
    }
    return out
  }

  const ownsRaw = collectSection("Owns")
  const extendsRaw = collectSection("Extends")
  const readsRaw = collectSection("Reads")

  const hasNewSchema = ownsRaw.length > 0 || extendsRaw.length > 0 || readsRaw.length > 0

  if (!hasNewSchema) {
    // Fallback to legacy `## Output files` — treat every entry as Owns.
    const legacy = collectSection("Output files")
    if (legacy.length === 0) return { owns: [], extends: [], reads: [] }
    return { owns: dedupe(legacy), extends: [], reads: [] }
  }

  // Highest privilege wins: Owns > Extends > Reads
  const ownsSet = new Set(ownsRaw)
  const extendsSet = new Set(extendsRaw.filter((p) => !ownsSet.has(p)))
  const readsSet = new Set(readsRaw.filter((p) => !ownsSet.has(p) && !extendsSet.has(p)))

  return {
    owns: [...ownsSet],
    extends: [...extendsSet],
    reads: [...readsSet],
  }
}

function dedupe(arr: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const x of arr) {
    if (seen.has(x)) continue
    seen.add(x)
    out.push(x)
  }
  return out
}

/**
 * Read a story file from disk and return its parsed ownership sections.
 * Returns empty sections when the file does not exist or cannot be read.
 */
async function readStoryOwnership(storyRelPath: string): Promise<StoryOwnership> {
  try {
    const abs = path.isAbsolute(storyRelPath) ? storyRelPath : path.join(Instance.worktree, storyRelPath)
    const file = Bun.file(abs)
    if (!(await file.exists())) return { owns: [], extends: [], reads: [] }
    const content = await file.text()
    return parseStoryFileOwnership(content)
  } catch {
    return { owns: [], extends: [], reads: [] }
  }
}

/**
 * Build deny-all + allowlist permission rules for the file-mutation tools.
 * Order matters: deny `*` is pushed first, then allow rules for declared paths.
 * `findLast` in PermissionNext.evaluate returns the allow rule for matching paths,
 * and the disabled() check (which only strips when the LAST rule is `*`+deny) is
 * not triggered because the allow rules come last.
 *
 * Both `owns` and `extends` get edit/write/multiedit allow — semantically
 * different in the planning vocabulary, but currently identical at the
 * permission layer. `reads` is informational (read is allowed by default).
 */
function buildOwnershipPermissionRules(
  ownership: StoryOwnership,
): Array<{ permission: string; pattern: string; action: "deny" | "allow" }> {
  const writable = [...ownership.owns, ...ownership.extends]
  if (writable.length === 0) return []
  const rules: Array<{ permission: string; pattern: string; action: "deny" | "allow" }> = []
  for (const tool of FILE_MUTATION_TOOLS) {
    rules.push({ permission: tool, pattern: "*", action: "deny" })
    for (const f of writable) {
      rules.push({ permission: tool, pattern: f, action: "allow" })
    }
  }
  return rules
}

/**
 * Audit files modified in the project worktree against a member's declared
 * `## Output files`. Logs a warning if any modified path is outside the
 * declaration. Pure observability — never blocks or rolls back.
 *
 * Uses `git status --porcelain`; if git is unavailable or the project is not
 * a git worktree, the audit silently no-ops.
 */
export async function auditMemberFiles(input: {
  teamName: string
  memberName: string
  agentType: string
  prompt: string
}): Promise<void> {
  try {
    const storyPath = extractStoryPath(input.prompt)
    if (!storyPath) return
    const ownership = await readStoryOwnership(storyPath)
    const declared = [...ownership.owns, ...ownership.extends]
    if (declared.length === 0) return
    const declaredSet = new Set(declared.map((p) => p.replace(/^\.\//, "")))

    const proc = Bun.spawn(["git", "status", "--porcelain"], {
      cwd: Instance.worktree,
      stdout: "pipe",
      stderr: "pipe",
    })
    const out = await new Response(proc.stdout).text()
    const exitCode = await proc.exited
    if (exitCode !== 0) return

    const modified: string[] = []
    for (const rawLine of out.split("\n")) {
      const line = rawLine.trim()
      if (!line) continue
      // Porcelain format: "XY <path>" or "XY <orig> -> <new>" for renames
      const parts = line.split(/\s+/)
      const file = parts[parts.length - 1]
      if (file) modified.push(file)
    }

    const extras = modified.filter((f) => !declaredSet.has(f) && !declaredSet.has(`./${f}`))
    if (extras.length === 0) return

    log.warn("teammate modified files outside declared Output files", {
      teamName: input.teamName,
      memberName: input.memberName,
      agentType: input.agentType,
      declared,
      extras,
    })
  } catch {
    // intentionally ignored — audit must never disrupt shutdown
  }
}

/**
 * Project-root config files that writer-class agents may always mutate, regardless of
 * whether the story's ## Owns / ## Extends sections list them.
 *
 * Background (Outcome B): `spawnMember` appends story-ownership rules to the child
 * session's `permission` array AFTER the agent-static permission ruleset.
 * `PermissionNext.evaluate` uses `findLast`, so session rules win over agent-static
 * rules. A per-spawn deny-all (`"*": deny`) that story-ownership inserts would
 * override any agent-static allow in agent.ts — making agent-static allows alone
 * insufficient to guarantee access.
 *
 * Fix: push baseline-allow rules for these files AFTER the story-ownership block in
 * `spawnMember`, so they are the last matching rules and win evaluation.
 * Agent-static allows in agent.ts are kept as documentation of intent and for
 * sessions not spawned through the team system.
 *
 * Map structure: agent-name → list of files to always allow (write/edit/multiedit).
 */
const WRITER_CONFIG_BASELINE: Record<string, string[]> = {
  "flow-evm-writer": [
    "hardhat.config.ts",
    "hardhat.config.js",
    "foundry.toml",
    "package.json",
    "remappings.txt",
    "tsconfig.json",
  ],
  "flow-cadence-writer": [
    "flow.json",
    ".gitignore",
  ],
  "flow-evm-deploy": [
    "hardhat.config.ts",
  ],
}

/** Names of agent types whose teammates must be restricted to declared Output files. */
const OUTPUT_RESTRICTED_AGENTS = new Set([
  "flow-workspace-setup",
  "flow-cadence-writer",
  "flow-test-architect",
  "flow-security-auditor",
  "flow-red-team-auditor",
  "flow-cadence-deploy",
  "flow-cu-profiler",
  "flow-economic-designer",
  "flow-storage-architect",
  "flow-cross-vm-bridge",
  "flow-frontend-dev",
  "flow-evm-writer",
  "flow-evm-deploy",
  "flow-openjanus-app-builder",
])

/**
 * Stable teammate names per Flow specialist agent type. Enforced by spawnMember
 * so role slots can be reused across tasks instead of fragmenting into per-task
 * names like `tx-writer`, `script-writer`, `fixer`. Non-flow agent types
 * (general, explore, build, plan, etc.) are not restricted.
 */
export const ALLOWED_NAMES: Record<string, string[]> = {
  "flow-workspace-setup": ["workspace"],
  "flow-cadence-writer": ["writer", "writer2", "writer3", "writer4", "writer5"],
  "flow-test-architect": ["tester", "tester2", "tester3", "tester4"],
  "flow-security-auditor": ["auditor", "auditor2", "auditor3", "auditor4"],
  "flow-red-team-auditor": ["redteam", "redteam2"],
  "flow-cadence-deploy": ["deployer"],
  "flow-cu-profiler": ["profiler", "profiler2"],
  "flow-economic-designer": ["economist", "economist2"],
  "flow-storage-architect": ["storage", "storage2"],
  "flow-cross-vm-bridge": ["bridge", "bridge2"],
  "flow-frontend-dev": ["frontend", "frontend2", "frontend3"],
  "flow-evm-writer": ["evm-writer", "evm-writer2", "evm-writer3", "evm-writer4"],
  "flow-evm-deploy": ["evm-deployer"],
  "flow-openjanus-app-builder": ["openjanus", "openjanus2", "openjanus3"],
}

/**
 * Compute the subset of allowed teammate names for a role that are not already
 * occupied in the team's current members list. Case-insensitive comparison
 * matches the existing duplicate-detection logic in addMember(). Names whose
 * occupant is in a terminal shutdown state are treated as free (mirroring
 * the staleIndex slot-reuse behaviour in addMember). The original `allowed`
 * order is preserved so error messages list slots predictably.
 */
function freeSlots(allowed: string[], members: TeamMember[]): string[] {
  const STALE = new Set<MemberStatus>(["shutdown", "shutdown_forced", "shutdown_drained"])
  const occupied = new Set(
    members.filter((m) => !STALE.has(m.status)).map((m) => m.name.toLowerCase()),
  )
  return allowed.filter((n) => !occupied.has(n.toLowerCase()))
}

/** Storage key for a team's config */
function configKey(name: string): string[] {
  return ["team", Instance.project.id, name]
}

/** Storage key for a team's task list — separate prefix from "team" so
 *  Storage.list(["team", projectID]) only returns config keys, not task data */
function tasksKey(name: string): string[] {
  return ["team_tasks", Instance.project.id, name]
}

const TERMINAL_EXECUTION_STATES = new Set<ExecutionStatusType>([
  "idle",
  "cancelled",
  "completed",
  "failed",
  "timed_out",
])

const CREATE_LOCK_KEY = () => `team:create:${Instance.project.id}`

const MEMBER_TRANSITIONS: Record<MemberStatus, MemberStatus[]> = {
  ready: ["busy", "idle_waiting", "shutdown_requested", "shutdown_proposed", "shutdown", "error", "draining"],
  busy: ["ready", "idle_waiting", "shutdown_requested", "shutdown_proposed", "error", "draining"],
  idle_waiting: ["busy", "ready", "shutdown_requested", "shutdown_proposed", "error", "draining"],
  shutdown_requested: ["shutdown", "error", "draining", "shutdown_proposed"],
  shutdown_proposed: ["busy", "draining", "shutdown_forced"],
  shutdown: [],
  error: ["ready", "shutdown_requested", "shutdown_proposed", "shutdown", "draining"],
  draining: ["shutdown", "shutdown_forced", "shutdown_drained"],
  shutdown_forced: [],
  shutdown_drained: [],
}

const EXECUTION_TRANSITIONS: Record<ExecutionStatusType, ExecutionStatusType[]> = {
  idle: ["starting"],
  starting: ["running", "cancel_requested", "cancelling", "failed", "timed_out"],
  running: ["cancel_requested", "cancelling", "completing", "failed", "timed_out"],
  cancel_requested: ["cancelling", "cancelled", "failed", "timed_out"],
  cancelling: ["cancelled", "failed", "timed_out"],
  cancelled: ["idle"],
  completing: ["completed", "failed", "timed_out"],
  completed: ["idle"],
  failed: ["idle"],
  timed_out: ["idle"],
}

function normalizeMember(member: TeamMember): TeamMember {
  const status = MemberStatusSchema.parse(member.status)
  const execution_status = ExecutionStatus.safeParse(member.execution_status).success
    ? member.execution_status
    : status === "busy"
      ? "running"
      : "idle"
  return {
    ...member,
    status,
    execution_status,
  }
}

function normalizeTeam(team: TeamInfo): TeamInfo {
  return {
    ...team,
    members: team.members.map(normalizeMember),
  }
}

function canTransition<T extends string>(current: T, next: T, map: Record<T, T[]>) {
  if (current === next) return true
  return map[current]?.includes(next) === true
}

export namespace Team {
  /**
   * Subscribe to member status changes and auto-cleanup teams
   * when all members have reached "shutdown" status.
   * Called once during InstanceBootstrap.
   */
  export function autoCleanup(): () => void {
    return Bus.subscribe(TeamEvent.MemberStatusChanged, async (event) => {
      if (event.properties.status !== "shutdown") return

      const team = await get(event.properties.teamName)
      if (!team) return
      if (team.members.length === 0) return
      if (team.members.some((m) => m.status !== "shutdown")) return

      // Delay before auto-cleanup so the lead has time to spawn the next
      // member in a sequential pipeline without the team disappearing.
      await new Promise((resolve) => setTimeout(resolve, 5_000))

      // Re-check after delay — lead may have spawned a new member already
      const refreshed = await get(event.properties.teamName)
      if (!refreshed) return
      if (refreshed.members.some((m) => m.status !== "shutdown")) return

      log.info("all members shutdown, auto-cleaning team", { teamName: team.name })
      try {
        await cleanup(team.name)
      } catch (err: unknown) {
        log.warn("auto-cleanup failed", {
          teamName: team.name,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    })
  }

  /**
   * Listen for TeamEvent.Cleaned and restore session permissions.
   * This decouples the team module from the session module —
   * cleanup only publishes the event, this listener handles session side-effects.
   */
  export function onCleanedRestorePermissions(): () => void {
    return Bus.subscribe(TeamEvent.Cleaned, async (event) => {
      if (!event.properties.delegate) return

      try {
        const { Session } = await import("../session")
        await Session.update(event.properties.leadSessionID, (draft) => {
          draft.permission = (draft.permission ?? []).filter(
            (rule) => !((WRITE_TOOLS as readonly string[]).includes(rule.permission) && rule.action === "deny"),
          )
        })
        log.info("restored lead session permissions", {
          teamName: event.properties.teamName,
          sessionID: event.properties.leadSessionID,
        })
      } catch (err: unknown) {
        log.warn("failed to restore lead session permissions", {
          teamName: event.properties.teamName,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    })
  }

  /**
   * Create a new team. The lead session is the caller's session.
   */
  export const create = fn(
    z.object({
      name: z.string(),
      leadSessionID: z.string(),
      delegate: z.boolean().optional(),
    }),
    async (input) => {
      using _ = await Lock.write(CREATE_LOCK_KEY())

      const existing = await get(input.name)
      if (existing) {
        // Check whether the existing team's lead session is still alive.
        // If the lead is dead (workspace wiped, server restarted, etc.) the
        // team record is stale and should be cleared so the new team_create
        // can proceed under the same name.
        let leadAlive = false
        try {
          const { Session } = await import("../session")
          const session = await Session.get(existing.leadSessionID)
          leadAlive = !!session
        } catch {
          leadAlive = false
        }

        if (!leadAlive) {
          log.info("clearing stale team — lead session no longer exists", {
            name: input.name,
            staleLeadSessionID: existing.leadSessionID,
          })
          // Force-cleanup the stale team inline (bypass the active-member
          // check in cleanup(), which would reject if members are not shutdown).
          const { Inbox } = await import("./inbox")
          await Inbox.removeAll(
            input.name,
            existing.members.map((m) => m.name),
          ).catch(() => {})
          await Storage.remove(configKey(input.name))
          await Storage.remove(tasksKey(input.name))
          await Bus.publish(TeamEvent.Cleaned, {
            teamName: input.name,
            leadSessionID: existing.leadSessionID,
            delegate: !!existing.delegate,
          })
        } else {
          throw new Error(`Team "${input.name}" already exists`)
        }
      }

      const lead = await findBySession(input.leadSessionID)
      if (lead?.role === "lead")
        throw new Error(`Session is already leading team "${lead.team.name}". Only one team per session is allowed.`)
      if (lead?.role === "member")
        throw new Error(`This session is a teammate in "${lead.team.name}". Teammates cannot create new teams.`)

      const team: TeamInfo = {
        name: input.name,
        leadSessionID: input.leadSessionID,
        members: [],
        created: Date.now(),
        ...(input.delegate ? { delegate: true } : {}),
      }

      await Storage.write(configKey(input.name), team)
      await Storage.write(tasksKey(input.name), [] as TeamTask[])

      log.info("team created", { name: input.name, leadSessionID: input.leadSessionID })
      await Bus.publish(TeamEvent.Created, { team })
      return team
    },
  )

  /**
   * Get a team by name. Returns undefined if not found.
   */
  export const get = fn(z.string(), async (name) => {
    try {
      return normalizeTeam(await Storage.read<TeamInfo>(configKey(name)))
    } catch {
      return undefined
    }
  })

  /**
   * List all teams in this project.
   */
  export async function list(): Promise<TeamInfo[]> {
    try {
      const keys = await Storage.list(["team", Instance.project.id])
      return (await Promise.all(keys.map((key) => Storage.read<TeamInfo>(key).catch(() => undefined))))
        .filter((t): t is TeamInfo => t !== undefined)
        .map(normalizeTeam)
    } catch {
      return []
    }
  }

  /**
   * Add a member to a team (atomic via Storage.update).
   * Rejects duplicate names (case-insensitive), duplicate sessionIDs, and "lead" as a name.
   */
  export async function addMember(teamName: string, member: TeamMember): Promise<void> {
    const lower = member.name.toLowerCase()
    if (lower === "lead") throw new Error(`Name "lead" is reserved and cannot be used for a teammate.`)

    await Storage.update<TeamInfo>(configKey(teamName), (draft) => {
      // Slot reuse: if the existing member with this name is fully shut down,
      // remove the stale record so the slot is treated as free. This avoids
      // the dead-end where the orchestrator shuts down `writer` and then
      // cannot re-spawn `writer` for the next task because the whitelist
      // only allows writer/writer2/writer3 and team_cleanup is rejected
      // mid-run when other tasks are still pending.
      const staleIndex = draft.members.findIndex(
        (m) =>
          m.name.toLowerCase() === lower &&
          (m.status === "shutdown" || m.status === "shutdown_forced" || m.status === "shutdown_drained"),
      )
      if (staleIndex !== -1) {
        draft.members.splice(staleIndex, 1)
      }
      const collision = draft.members.find((m) => m.name.toLowerCase() === lower)
      if (collision) {
        const allowed = ALLOWED_NAMES[member.agent]
        let hint = ""
        if (allowed) {
          const free = freeSlots(allowed, draft.members)
          if (free.length > 0) {
            hint =
              ` Free slots for role "${member.agent}": ${free.join(", ")}.` +
              ` Spawn into one of those now, or use team_wait if you specifically need this slot.`
          } else {
            hint =
              ` All slots for role "${member.agent}" are occupied — use team_wait or shut one down first.`
          }
        }
        throw new Error(
          `Teammate "${member.name}" already exists in team "${teamName}" (status: ${collision.status}).${hint}`,
        )
      }
      if (draft.members.some((m) => m.sessionID === member.sessionID))
        throw new Error(`Session "${member.sessionID}" is already registered in team "${teamName}"`)
      draft.members.push(member)
    })

    log.info("member added", { teamName, member: member.name, agent: member.agent })
    await Bus.publish(TeamEvent.MemberSpawned, { teamName, member })
  }

  export async function transitionMemberStatus(
    teamName: string,
    memberName: string,
    status: MemberStatus,
    options?: { guard?: boolean; force?: boolean },
  ): Promise<boolean> {
    let changed = false
    try {
      await Storage.update<TeamInfo>(configKey(teamName), (draft) => {
        const member = draft.members.find((m) => m.name === memberName)
        if (!member) return
        if (options?.guard && member.status === "shutdown") return
        const from = member.status
        if (!options?.force && !canTransition(from, status, MEMBER_TRANSITIONS)) return
        if (from === status) return
        member.status = status
        // Auto-clear stale heartbeat when the teammate is no longer in flight.
        if (ACTIVITY_CLEARING_STATUSES.has(status)) {
          member.currentActivity = undefined
        }
        changed = true
      })
    } catch {
      return false
    }
    if (!changed) return false
    await Bus.publish(TeamEvent.MemberStatusChanged, { teamName, memberName, status })
    return true
  }

  /**
   * Record a teammate's current long-running activity (heartbeat).
   * Called by the team_heartbeat tool; persisted on the member record so
   * the orchestrator (and TUI) can show ETA and avoid premature status checks.
   */
  export async function setActivity(
    teamName: string,
    memberName: string,
    activity: TeamMemberCurrentActivity,
  ): Promise<boolean> {
    let changed = false
    try {
      await Storage.update<TeamInfo>(configKey(teamName), (draft) => {
        const member = draft.members.find((m) => m.name === memberName)
        if (!member) return
        member.currentActivity = activity
        changed = true
      })
    } catch {
      return false
    }
    return changed
  }

  /** Clear the heartbeat — mirrors the auto-clear that fires on terminal transitions. */
  export async function clearActivity(teamName: string, memberName: string): Promise<boolean> {
    let changed = false
    try {
      await Storage.update<TeamInfo>(configKey(teamName), (draft) => {
        const member = draft.members.find((m) => m.name === memberName)
        if (!member) return
        if (member.currentActivity === undefined) return
        member.currentActivity = undefined
        changed = true
      })
    } catch {
      return false
    }
    return changed
  }

  export async function transitionExecutionStatus(
    teamName: string,
    memberName: string,
    status: ExecutionStatusType,
    options?: { force?: boolean },
  ): Promise<boolean> {
    let changed = false
    try {
      await Storage.update<TeamInfo>(configKey(teamName), (draft) => {
        const member = draft.members.find((m) => m.name === memberName)
        if (!member) return
        const from = normalizeMember(member).execution_status ?? "idle"
        if (!options?.force && !canTransition(from, status, EXECUTION_TRANSITIONS)) return
        if (from === status) return
        member.execution_status = status
        changed = true
      })
    } catch {
      return false
    }
    if (!changed) return false
    await Bus.publish(TeamEvent.MemberExecutionChanged, { teamName, memberName, status })
    return true
  }

  /**
   * Backward-compatible setter for tests and call sites that need direct status updates.
   */
  export async function setMemberStatus(
    teamName: string,
    memberName: string,
    status: MemberStatus,
    options?: { guard?: boolean },
  ): Promise<void> {
    await transitionMemberStatus(teamName, memberName, status, { guard: options?.guard, force: true })
  }

  /**
   * Toggle delegate mode on a team.
   */
  export async function setDelegate(teamName: string, delegate: boolean): Promise<void> {
    try {
      await Storage.update<TeamInfo>(configKey(teamName), (draft) => {
        draft.delegate = delegate
      })
    } catch {
      // Team not found — ignore
    }
  }

  /**
   * Update a member's plan approval status.
   */
  export async function setMemberPlanApproval(
    teamName: string,
    memberName: string,
    planApproval: "none" | "pending" | "approved" | "rejected",
  ): Promise<void> {
    try {
      await Storage.update<TeamInfo>(configKey(teamName), (draft) => {
        const member = draft.members.find((m) => m.name === memberName)
        if (!member) return
        member.planApproval = planApproval
      })
    } catch {
      // Team not found — ignore
    }
  }

  /**
   * Replace a member's `wake_subscriptions` list. Used by Phase E.4 to
   * clear elapsed `scheduled` subscriptions after the scheduler fires.
   * No-op when the team or member is not found — same forgiving semantics
   * as `setMemberPlanApproval`.
   */
  export async function setMemberWakeSubscriptions(
    teamName: string,
    memberName: string,
    subs: WakeSubscription[],
  ): Promise<void> {
    try {
      await Storage.update<TeamInfo>(configKey(teamName), (draft) => {
        const member = draft.members.find((m) => m.name === memberName)
        if (!member) return
        member.wake_subscriptions = subs
      })
    } catch {
      // Team not found — ignore
    }
  }

  /**
   * Remove a member from a team.
   */
  export async function removeMember(teamName: string, memberName: string): Promise<void> {
    try {
      await Storage.update<TeamInfo>(configKey(teamName), (draft) => {
        draft.members = draft.members.filter((m) => m.name !== memberName)
      })
    } catch {
      // Team not found — ignore
    }
    log.info("member removed", { teamName, memberName })
  }

  /**
   * Find which team a session belongs to (as lead or member).
   */
  export async function findBySession(
    sessionID: string,
  ): Promise<{ team: TeamInfo; role: "lead" | "member"; memberName?: string } | undefined> {
    const teams = await list()
    for (const team of teams) {
      if (team.leadSessionID === sessionID) return { team, role: "lead" }
      const member = team.members.find((m) => m.sessionID === sessionID)
      if (member) return { team, role: "member", memberName: member.name }
    }
    return undefined
  }

  /**
   * Resolve the model for a teammate.
   * Priority: explicit model param > agent model > lead's last model > global default.
   * Returns `{ error }` if the explicit model is not found.
   */
  export async function resolveModel(input: {
    model?: string
    agent: { model?: { providerID: string; modelID: string } }
    messages: Array<{ info: { role: string; model?: { providerID: string; modelID: string } } }>
  }): Promise<{ providerID: string; modelID: string } | { error: string }> {
    const { Provider } = await import("../provider/provider")

    if (input.model) {
      const parsed = Provider.parseModel(input.model)
      try {
        await Provider.getModel(parsed.providerID, parsed.modelID)
      } catch (e: unknown) {
        if (Provider.ModelNotFoundError.isInstance(e)) {
          const hint = e.data.suggestions?.length ? ` Did you mean: ${e.data.suggestions.join(", ")}?` : ""
          return { error: `Model not found: ${input.model}.${hint}` }
        }
        throw e
      }
      return parsed
    }
    if (input.agent.model) return input.agent.model
    const lastUser = input.messages.findLast((m) => m.info.role === "user")
    if (lastUser?.info.model) return lastUser.info.model
    return await Provider.defaultModel()
  }

  /**
   * Spawn a teammate — creates session, registers member, starts prompt loop.
   * On addMember failure, cleans up the orphaned session.
   */
  export async function spawnMember(input: {
    teamName: string
    name: string
    parentSessionID: string
    agent: { name: string; prompt?: string; skills?: string[] }
    model: { providerID: string; modelID: string }
    prompt: string
    claimTask?: string
    planApproval: boolean
    /**
     * Wake events this member should resume on while in `idle_waiting`.
     * If omitted, defaults to `[{ kind: "any_event" }]` so existing
     * pre-Phase-E spawn sites preserve their wake-on-any-message behaviour.
     */
    subscribeTo?: WakeSubscription[]
  }): Promise<{ sessionID: string; label: string }> {
    // Stable-name validation for Flow specialist agents — non-flow agent types
    // (general, explore, build, plan, etc.) are not restricted.
    const allowed = ALLOWED_NAMES[input.agent.name]
    if (allowed && !allowed.includes(input.name)) {
      // Try to surface the currently-free subset so the caller can pick a
      // valid slot directly instead of guessing or parking. If loading team
      // state fails for any reason, fall back to the original message — never
      // break spawn just because the helpful info couldn't be loaded.
      let freeHint = ""
      try {
        const team = await get(input.teamName)
        if (team) {
          const free = freeSlots(allowed, team.members)
          if (free.length > 0) {
            freeHint = ` Currently free: ${free.join(", ")}. Pick one.`
          } else {
            freeHint =
              ` All slots for role "${input.agent.name}" are occupied — use team_wait or shut one down first.`
          }
        }
      } catch {
        // Graceful fallback — keep the canonical-allowed-list message even if
        // we can't enumerate free slots.
      }
      throw new Error(
        `Invalid teammate name "${input.name}" for agent "${input.agent.name}". ` +
          `Allowed names for this role: ${allowed.join(", ")}.${freeHint} ` +
          `Use stable role names so teammate slots can be reused across tasks.`,
      )
    }

    const { Session } = await import("../session")
    const { SessionPrompt } = await import("../session/prompt")
    const { Identifier } = await import("../id/id")
    const { Instance: Inst } = await import("../project/instance")
    const { TeamMessaging } = await import("./messaging")

    const label = `${input.model.providerID}/${input.model.modelID}`

    // Build permission rules for the child session
    const rules: Array<{ permission: string; pattern: string; action: "deny" | "allow" }> = [
      { permission: "team_create", pattern: "*", action: "deny" },
      { permission: "team_spawn", pattern: "*", action: "deny" },
      { permission: "team_shutdown", pattern: "*", action: "deny" },
      { permission: "team_cleanup", pattern: "*", action: "deny" },
      { permission: "team_approve_plan", pattern: "*", action: "deny" },
    ]
    if (input.planApproval) {
      // Pattern "*:plan-approval" is intentionally NOT "*" — PermissionNext.disabled() only
      // strips tools with pattern "*", so these remain visible to the model but are denied at
      // execution time. The ":plan-approval" tag lets approvePlan() remove only these rules.
      rules.push(
        ...WRITE_TOOLS.map((tool) => ({ permission: tool, pattern: "*:plan-approval", action: "deny" as const })),
      )
    }

    // File-ownership permission system: parse the teammate's story file and restrict
    // file-mutation tools to the declared paths. The deny `*` rule is pushed FIRST so
    // allow rules (one per declared path) are matched last — which both wins
    // evaluation and avoids triggering PermissionNext.disabled().
    //
    // New three-section schema (`## Owns` / `## Extends` / `## Reads`) gives a
    // path edit/write permission when it appears in EITHER Owns or Extends.
    // `Reads` is informational only (read is already allowed by default). The
    // parser falls back to legacy `## Output files` when no new-schema sections
    // are present, treating every entry as Owns — fully backward compatible.
    const storyPath = extractStoryPath(input.prompt)
    if (storyPath && OUTPUT_RESTRICTED_AGENTS.has(input.agent.name)) {
      const ownership = await readStoryOwnership(storyPath)
      const outputRules = buildOwnershipPermissionRules(ownership)
      if (outputRules.length > 0) {
        log.info("applying file-ownership permission rules", {
          teamName: input.teamName,
          name: input.name,
          storyPath,
          owns: ownership.owns,
          extends: ownership.extends,
          reads: ownership.reads,
        })
        rules.push(...outputRules)
      }
    }

    // Baseline-allow for project-root config files (Outcome B fix).
    // Story-ownership rules are pushed LAST into session.permission so they win
    // over agent-static rules via findLast. These baseline-allows are pushed AFTER
    // the story-ownership block so they override the story-ownership deny-all for
    // the specific files that writer-class agents legitimately need to mutate even
    // when the story's ## Extends list does not mention them.
    const configBaseline = WRITER_CONFIG_BASELINE[input.agent.name]
    if (configBaseline && configBaseline.length > 0) {
      for (const tool of FILE_MUTATION_TOOLS) {
        for (const file of configBaseline) {
          rules.push({ permission: tool, pattern: file, action: "allow" })
        }
      }
    }

    // Always grant edit/write access to story files for all spawned sub-agents.
    // The live-dashboard protocol requires each sub-agent to update its own story
    // file continuously (Status field, Currently field, checklist ticks, Notes).
    // Story files are agent-owned by convention — each agent only updates its own.
    const storyGlob = path.join(".opencode", "plans", "stories", "*.md")
    for (const tool of FILE_MUTATION_TOOLS) {
      rules.push({ permission: tool, pattern: storyGlob, action: "allow" })
    }

    const session = await Session.createNext({
      parentID: input.parentSessionID,
      directory: Inst.directory,
      title: `${input.name} (@${input.agent.name} teammate, ${label})${input.planApproval ? " [plan mode]" : ""}`,
      permission: rules,
    })

    // Default wake subscriptions when not provided — preserves pre-Phase-E
    // "wake on any inbound team message" semantics.
    const wakeSubscriptions: WakeSubscription[] =
      input.subscribeTo && input.subscribeTo.length > 0 ? input.subscribeTo : [{ kind: "any_event" }]

    // Register member — if this fails, clean up the orphaned session
    try {
      await addMember(input.teamName, {
        name: input.name,
        sessionID: session.id,
        agent: input.agent.name,
        status: "busy",
        execution_status: "idle",
        prompt: input.prompt,
        model: label,
        planApproval: input.planApproval ? "pending" : "none",
        wake_subscriptions: wakeSubscriptions,
      })
    } catch (err) {
      // Orphaned session cleanup
      try {
        await Session.remove(session.id)
      } catch {
        log.warn("failed to clean up orphaned session", { sessionID: session.id })
      }
      throw err
    }

    if (input.claimTask) {
      await TeamTasks.claim(input.teamName, input.claimTask, input.name).catch(() => {})
    }

    // Build teammate context message
    const planInstructions = input.planApproval
      ? [
          "",
          "IMPORTANT: You are in PLAN MODE (read-only). You can read files, search, and explore,",
          "but you CANNOT write, edit, or run bash commands until the lead approves your plan.",
          "",
          "Your workflow:",
          "1. Research and explore the codebase to understand the problem",
          "2. Formulate a detailed implementation plan",
          "3. Send your plan to the lead using team_message (to: 'lead')",
          "4. Wait for the lead to approve your plan (you'll receive a message when approved)",
          "5. Once approved, your write permissions will be unlocked and you can implement",
          "",
        ]
      : []

    const skillContext = input.agent.skills?.length
      ? [
          "",
          `Preloaded skills: ${input.agent.skills.join(", ")}`,
          "These skills are already loaded into your context — you do not need to invoke the skill tool for them.",
          "",
        ]
      : []

    const context = [
      `You are "${input.name}", a teammate in team "${input.teamName}".`,
      `Your agent type is "${input.agent.name}", using model ${label}.`,
      "",
      "Team communication — push-based protocol with event-driven idle:",
      "",
      "1. team_message (PUSH) — async interrupt to a specific teammate or 'lead'.",
      "   Messages arrive at the recipient's session as <system-reminder> on their next prompt step,",
      "   regardless of what they were doing. Use for: corrections, urgent instructions, status updates.",
      "",
      "2. End your run to wait — DO NOT call any tool to 'wait'. The team system tracks your wake",
      "   subscriptions (declared at spawn time) and resumes your prompt loop when a matching event",
      "   fires (inbound message, dependency story flips to Status: done, or [CONTINUE] after appeal).",
      "   Inbox messages are injected as synthetic user-msgs on your next run.",
      "",
      "3. team_read_inbox — non-blocking poll of YOUR inbox. Returns immediately with any unread.",
      "   Rarely needed: messages always autoWake on the next run. Use only for an in-loop peek.",
      "",
      "4. team_broadcast — push a single message to ALL teammates. Same auto-arrival as team_message.",
      "",
      "team_tasks / team_claim — view and claim from the shared task list (separate from inbox).",
      "",
      "You do NOT have access to team_create, team_spawn, team_shutdown, team_cleanup.",
      ...skillContext,
      ...planInstructions,
      "ALWAYS REPORT TO LEAD WHEN DONE: When your task is complete, send your FULL OUTPUT to the lead",
      "via team_message. The lead cannot see your session — they only see what you explicitly include here.",
      "Follow these rules for what to include:",
      "  - Wrote code or a script → paste the complete code verbatim, not a description or summary",
      "  - Ran a command or test → paste the exact terminal output, including pass/fail lines",
      "  - Received input from a peer and transformed it → include BOTH what you received AND what you produced",
      "  - Found issues or findings → list each one explicitly with location and description",
      "  - Calculated a result → show the formula used AND the final number",
      "  - Wrote a document or text → paste the full text, not a summary",
      "Never say 'I completed the task' or 'it worked' without including the actual artifact.",
      "The lead presents your work to the user — if you only say 'done', the user sees nothing.",
      "",
      "You can message any teammate by name — not just the lead. Coordinate directly with peers when useful.",
      "",
      "SUBAGENT RELAY: If you use the task tool to spawn subagents, they CANNOT communicate with the team.",
      "You are responsible for relaying any relevant subagent findings via team_message or team_broadcast.",
      "",
      "IMPORTANT: Your plain text output is NOT visible to the team lead or other teammates.",
      "You MUST use team_message or team_broadcast to communicate. Just typing a response is not enough.",
      "",
      "COORDINATION RULES — symmetric push protocol:",
      "",
      "WHEN YOU RECEIVE a push (system-reminder with 'New message from X'):",
      "1. Stop your current iteration immediately. Do not finish the current edit/bash first.",
      "2. Read the message.",
      "3. Send a brief ACK back via team_message to that sender: 'ACK — applying <action>' or 'ACK — clarifying'.",
      "4. Apply the action (fix, change, or ask for clarification).",
      "5. Send RESULT back via team_message: 'RESULT — <what you did>, <new state>'.",
      "6. Resume your iteration.",
      "",
      "NEVER stay silent after receiving a push. The sender will assume you are ignoring them",
      "and take the work into their own hands, breaking the team architecture. A two-line ACK",
      "+ RESULT prevents this. The cost is one extra tool call. The benefit is the sender",
      "trusts your responsiveness and stops trying to micromanage your files.",
      "",
      "WHEN YOU SEND a push to a teammate:",
      "1. After sending, end your run if you have nothing else to do — autoWake will resume you on their reply.",
      "2. Trust the push system: messages always arrive in the next prompt step.",
      "3. Do NOT start fixing their files yourself just because you are anxious about silence.",
      "4. If 2 minutes pass with no ACK and no progress in their story file → THEN escalate.",
      "",
      "PEER-TO-PEER (instructions tell you to coordinate with another teammate, not the lead):",
      "- Send your output to the peer via team_message (push). They will ACK + RESULT.",
      "- Max 3 rounds of peer exchange. After round 3, report final status to lead and stop.",
      "",
      "LEAD REPORT (instructions tell you to report to lead):",
      "- Send your full output to the lead via team_message (push).",
      "- Lead will ACK and either approve or send corrections (also push).",
      "- If lead sends correction: apply it, send RESULT, wait for next decision.",
      "- Max 2 correction rounds. If still unresolved, set Status: blocked in your story and report.",
      "- If the lead sends a shutdown signal or says you are done: stop and end your run.",
      "",
      "NEVER send acknowledgement messages without content ('Got it', 'OK', 'thanks').",
      "Every message wakes the recipient — make it count. ACK + RESULT counts. Empty 'OK' does not.",
      "",
      "Your instructions:",
      input.prompt,
    ].join("\n")

    const msgId = Identifier.ascending("message")
    await Session.updateMessage({
      id: msgId,
      sessionID: session.id,
      role: "user",
      agent: input.agent.name,
      model: input.model,
      time: { created: Date.now() },
    })
    await Session.updatePart({
      id: Identifier.ascending("part"),
      messageID: msgId,
      sessionID: session.id,
      type: "text",
      text: context,
    })

    await transitionMemberStatus(input.teamName, input.name, "busy")
    await transitionExecutionStatus(input.teamName, input.name, "starting")

    // Fire-and-forget the teammate's prompt loop.
    // Wrapped in Promise.resolve().then() to guard against synchronous throws.
    log.info("spawning teammate", { teamName: input.teamName, name: input.name, sessionID: session.id })
    Promise.resolve()
      .then(async () => {
        await transitionExecutionStatus(input.teamName, input.name, "running")
        return SessionPrompt.loop({ sessionID: session.id })
      })
      .then(async () => {
        log.info("teammate loop ended", { teamName: input.teamName, name: input.name })
        await transitionExecutionStatus(input.teamName, input.name, "completing")
        await transitionExecutionStatus(input.teamName, input.name, "completed")
        await transitionExecutionStatus(input.teamName, input.name, "idle")
        const team = await get(input.teamName)
        const member = team?.members.find((m) => m.name === input.name)
        if (member?.status === "shutdown_requested") {
          await transitionMemberStatus(input.teamName, input.name, "shutdown")
        } else {
          // Reset appealUsed on successful task completion so the next shutdown
          // attempt gets a fresh proposal window.
          try {
            await Storage.update<TeamInfo>(configKey(input.teamName), (draft) => {
              const m = draft.members.find((x) => x.name === input.name)
              if (m) m.appealUsed = false
            })
          } catch { /* non-fatal */ }
          await transitionMemberStatus(input.teamName, input.name, "ready")
        }
        await notifyLead(input.teamName, input.name, session.id, "completed")
      })
      .catch(async (err) => {
        log.warn("teammate loop error", { teamName: input.teamName, name: input.name, error: err.message })
        await transitionExecutionStatus(input.teamName, input.name, "failed")
        await transitionExecutionStatus(input.teamName, input.name, "idle")
        await transitionMemberStatus(input.teamName, input.name, "error")
        await notifyLead(input.teamName, input.name, session.id, "errored", err.message)
      })

    return { sessionID: session.id, label }
  }

  /**
   * Approve or reject a teammate's plan. On approval, removes plan-approval
   * deny rules and notifies the teammate.
   */
  export async function approvePlan(input: {
    teamName: string
    memberName: string
    approved: boolean
    feedback?: string
  }): Promise<void> {
    const { Session } = await import("../session")
    const { TeamMessaging } = await import("./messaging")

    const team = await get(input.teamName)
    if (!team) throw new Error(`Team "${input.teamName}" not found`)

    const member = team.members.find((m) => m.name === input.memberName)
    if (!member) throw new Error(`Teammate "${input.memberName}" not found`)

    if (input.approved) {
      await Session.update(member.sessionID, (draft) => {
        if (draft.permission) {
          draft.permission = draft.permission.filter((rule) => rule.pattern !== "*:plan-approval")
        }
      })
      await setMemberPlanApproval(input.teamName, input.memberName, "approved")
      await TeamMessaging.send({
        teamName: input.teamName,
        from: "lead",
        to: input.memberName,
        text: input.feedback
          ? `Your plan has been APPROVED. You now have full write access. Feedback: ${input.feedback}`
          : "Your plan has been APPROVED. You now have full write access. Proceed with implementation.",
      })
    } else {
      await setMemberPlanApproval(input.teamName, input.memberName, "rejected")
      await TeamMessaging.send({
        teamName: input.teamName,
        from: "lead",
        to: input.memberName,
        text: `Your plan has been REJECTED. Please revise and resubmit. Feedback: ${input.feedback ?? "No specific feedback provided."}`,
      })
    }

    await Bus.publish(TeamEvent.PlanApproval, {
      teamName: input.teamName,
      memberName: input.memberName,
      approved: input.approved,
      feedback: input.feedback,
    })
  }

  /**
   * Notify the lead that a teammate's loop finished or errored.
   * Uses guard option because the lead may have already sent a shutdown request
   * (setting status to "shutdown") while the loop was finishing — without guard,
   * this would overwrite "shutdown" with "ready", preventing auto-cleanup.
   */
  async function notifyLead(
    teamName: string,
    name: string,
    sessionID: string,
    status: "completed" | "cancelled" | "errored",
    error?: string,
  ) {
    try {
      const { TeamMessaging } = await import("./messaging")

      const team = await get(teamName)
      if (!team) return

      const member = team.members.find((m) => m.name === name)
      if (member?.status === "shutdown") return

      const text =
        status === "cancelled"
          ? `I was interrupted by the lead and am now idle. Send me a message to resume work.`
          : status === "completed"
            ? `I have finished my current work and am now idle. Review my session (${sessionID}) for detailed results. You can use team_shutdown to shut me down if no more work is needed.`
            : `I encountered an error and stopped: ${error ?? "unknown error"}. Review my session (${sessionID}). You can use team_shutdown to shut me down, or send me a message to retry.`

      await TeamMessaging.send({
        teamName,
        from: name,
        to: "lead",
        text,
      })
    } catch (err: unknown) {
      log.warn("failed to notify lead of teammate completion", {
        teamName,
        name,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  /**
   * Clean up a team — removes config and task data.
   * Fails if any members are still active.
   * Publishes TeamEvent.Cleaned so listeners can handle side-effects
   * (e.g. restoring lead session permissions).
   */
  export async function cleanup(teamName: string): Promise<void> {
    const team = await get(teamName)
    if (!team) throw new Error(`Team "${teamName}" not found`)

    const STOPPED_STATUSES = new Set<MemberStatus>(["shutdown", "shutdown_forced", "shutdown_drained"])
    const alive = team.members.filter((m) => !STOPPED_STATUSES.has(m.status))
    if (alive.length > 0) {
      throw new Error(
        `Cannot clean up team "${teamName}": ${alive.length} non-shutdown member(s): ${alive.map((m) => m.name).join(", ")}. Shut them down first.`,
      )
    }

    const { Inbox } = await import("./inbox")
    await Inbox.removeAll(
      teamName,
      team.members.map((m) => m.name),
    )
    await Storage.remove(configKey(teamName))
    await Storage.remove(tasksKey(teamName))

    log.info("team cleaned up", { teamName })
    await Bus.publish(TeamEvent.Cleaned, {
      teamName,
      leadSessionID: team.leadSessionID,
      delegate: !!team.delegate,
    })
  }

  /**
   * Cancel a single teammate's prompt loop by calling SessionPrompt.cancel.
   * This mirrors how the Task tool propagates abort to subagents (task.ts:121-125).
   * Returns true if the member was found and cancelled.
   */
  export async function cancelMember(teamName: string, memberName: string): Promise<boolean> {
    const { SessionPrompt } = await import("../session/prompt")
    const { SessionStatus } = await import("../session/status")

    const team = await get(teamName)
    if (!team) return false

    const member = team.members.find((m) => m.name === memberName)
    if (!member) return false
    // Allow cancel for busy members and shutdown_requested members
    // (shutdown sets shutdown_requested before calling cancelMember,
    // so the member is no longer "busy" by the time we get here)
    if (member.status !== "busy" && member.status !== "shutdown_requested") return false
    if (TERMINAL_EXECUTION_STATES.has(member.execution_status ?? "idle")) return false

    log.info("cancelling member", { teamName, memberName, sessionID: member.sessionID })
    await transitionExecutionStatus(teamName, memberName, "cancel_requested")

    for (const _ of [0, 1, 2]) {
      SessionPrompt.cancel(member.sessionID)
      await transitionExecutionStatus(teamName, memberName, "cancelling")
      await Bun.sleep(120)
      const next = await get(teamName)
      const current = next?.members.find((m) => m.name === memberName)
      if (!current) break
      if (TERMINAL_EXECUTION_STATES.has(current.execution_status ?? "idle")) break
      if (current.status !== "busy" && current.status !== "shutdown_requested") break
    }

    const next = await get(teamName)
    const current = next?.members.find((m) => m.name === memberName)
    if (!current) return true
    if (TERMINAL_EXECUTION_STATES.has(current.execution_status ?? "idle")) return true

    const runtime = SessionStatus.get(member.sessionID)
    if (runtime.type !== "idle") return false

    await transitionExecutionStatus(teamName, memberName, "cancelled", { force: true })
    await transitionExecutionStatus(teamName, memberName, "idle", { force: true })
    if (current.status === "busy") {
      await transitionMemberStatus(teamName, memberName, "ready", { force: true })
    }
    return true
  }

  /**
   * Shut down a member with an optional conversational propose→drain flow.
   *
   * Default (neither force nor skipAppeal):
   *   1. Propose phase — push [SHUTDOWN-PROPOSED] to member, wait up to proposeMs
   *      for [CONFIRM-SHUTDOWN] or [APPEAL]. Silence = auto-accept.
   *   2. Optional appeal phase — if member appealed (and has not used their one
   *      appeal), push [SHUTDOWN-PROPOSED-APPEAL] to lead, wait up to appealReplyMs
   *      for [CONTINUE] (cancel) or [CONFIRMED-SHUTDOWN] (drain). Silence = drain.
   *   3. Drain phase — push [SHUTDOWN-DRAIN], wait up to drainMs for graceful exit.
   *      One-time 30s extension if member sends a message. Force-stop on timeout.
   *
   * skipAppeal=true: skips propose phase, goes straight to drain (old behaviour).
   * force=true: immediate Session.cancel.
   *
   * Hard cap: 120s total across all phases regardless.
   */
  export async function shutdownMember(input: {
    teamName: string
    memberName: string
    reason?: string
    skipAppeal?: boolean
    force?: boolean
    proposeMs?: number
    drainMs?: number
    appealReplyMs?: number
  }): Promise<void> {
    const { TeamMessaging } = await import("./messaging")
    const { SessionPrompt } = await import("../session/prompt")
    const { Inbox } = await import("./inbox")

    const force = input.force ?? false
    const skipAppeal = input.skipAppeal ?? false
    const proposeMs = input.proposeMs ?? 30_000
    const drainMs = input.drainMs ?? 30_000
    const appealReplyMs = input.appealReplyMs ?? 60_000
    const HARD_CAP_MS = 120_000

    const startedAt = Date.now()

    const team = await get(input.teamName)
    if (!team) return
    const member = team.members.find((m) => m.name === input.memberName)
    if (!member) return

    // Helpers — re-read state inline to keep logic obvious.
    const elapsed = () => Date.now() - startedAt
    const remainingMs = () => HARD_CAP_MS - elapsed()

    /** Count messages from member visible in other inboxes — used to detect activity. */
    const countMemberOutbound = async (): Promise<number> => {
      const refreshedTeam = await get(input.teamName)
      const allMembers = (refreshedTeam?.members.map((m) => m.name) ?? []).concat(["lead"])
      let count = 0
      for (const recipient of allMembers) {
        if (recipient === input.memberName) continue
        const msgs = await Inbox.unread(input.teamName, recipient)
        count += msgs.filter((m) => m.from === input.memberName).length
      }
      return count
    }

    /** Count messages from lead in the member's inbox — used in appeal phase. */
    const countLeadToMember = async (): Promise<number> => {
      const msgs = await Inbox.unread(input.teamName, input.memberName)
      return msgs.filter((m) => m.from === "lead").length
    }

    // ------------------------------------------------------------------ //
    // force=true → immediate cancel                                       //
    // ------------------------------------------------------------------ //
    if (force) {
      log.info("shutdownMember: force cancel", { teamName: input.teamName, memberName: input.memberName })
      await transitionMemberStatus(input.teamName, input.memberName, "shutdown_forced", { force: true })
      SessionPrompt.cancel(member.sessionID)
      return
    }

    // ------------------------------------------------------------------ //
    // PROPOSE PHASE (skipped if skipAppeal=true)                         //
    // ------------------------------------------------------------------ //
    let proceedToDrain = skipAppeal // skip → go straight to drain
    let shutdownCancelled = false

    if (!skipAppeal) {
      // Check whether member already used their appeal for this shutdown attempt.
      const refreshedTeam = await get(input.teamName)
      const currentMember = refreshedTeam?.members.find((m) => m.name === input.memberName)
      const appealAlreadyUsed = currentMember?.appealUsed === true

      log.info("shutdownMember: propose phase", {
        teamName: input.teamName,
        memberName: input.memberName,
        proposeMs,
        appealAlreadyUsed,
      })

      await transitionMemberStatus(input.teamName, input.memberName, "shutdown_proposed", { force: true })

      const reason = input.reason ?? "no reason given"
      const proposeSeconds = Math.round(proposeMs / 1000)
      const proposeNotice = [
        `[SHUTDOWN-PROPOSED] Lead proposed shutdown. Reason: ${reason}.`,
        `Within ${proposeSeconds}s send [CONFIRM-SHUTDOWN] to accept (drain begins)`,
        `or [APPEAL] to argue for more time. Silence = accept.`,
      ].join(" ")

      try {
        await TeamMessaging.send({
          teamName: input.teamName,
          from: "lead",
          to: input.memberName,
          text: proposeNotice,
        })
      } catch (err: unknown) {
        log.warn("shutdownMember: failed to send propose notice — skipping to drain", {
          teamName: input.teamName,
          memberName: input.memberName,
          error: err instanceof Error ? err.message : String(err),
        })
        proceedToDrain = true
      }

      if (!proceedToDrain) {
        let snapshotBefore = 0
        try { snapshotBefore = await countMemberOutbound() } catch { /* non-fatal */ }

        const proposeDeadline = Date.now() + Math.min(proposeMs, remainingMs())
        let appealDetected = false

        while (Date.now() < proposeDeadline && remainingMs() > 0) {
          await Bun.sleep(1_000)

          // Check graceful self-exit
          const refreshed = await get(input.teamName)
          const cur = refreshed?.members.find((m) => m.name === input.memberName)
          if (!cur || cur.status === "shutdown" || cur.status === "shutdown_drained") return

          // Read member's outbound messages to detect [CONFIRM-SHUTDOWN] or [APPEAL]
          try {
            const currentCount = await countMemberOutbound()
            if (currentCount > snapshotBefore) {
              // New message(s) — read lead's inbox (member sends to "lead")
              const leadMsgs = await Inbox.unread(input.teamName, "lead")
              const fromMember = leadMsgs.filter((m) => m.from === input.memberName)

              const confirmed = fromMember.some((m) => m.text.includes("[CONFIRM-SHUTDOWN]"))
              const appealing = fromMember.some((m) => m.text.includes("[APPEAL]"))

              if (confirmed) {
                log.info("shutdownMember: member confirmed shutdown", {
                  teamName: input.teamName,
                  memberName: input.memberName,
                })
                proceedToDrain = true
                break
              }

              if (appealing && !appealAlreadyUsed) {
                log.info("shutdownMember: member appealed — entering appeal phase", {
                  teamName: input.teamName,
                  memberName: input.memberName,
                })
                // Mark appeal used
                try {
                  await Storage.update<TeamInfo>(configKey(input.teamName), (draft) => {
                    const m = draft.members.find((x) => x.name === input.memberName)
                    if (m) m.appealUsed = true
                  })
                } catch { /* non-fatal */ }
                appealDetected = true
                break
              }

              snapshotBefore = currentCount
            }
          } catch { /* non-fatal */ }
        }

        if (!proceedToDrain && !appealDetected) {
          // Timeout (or appeal was already used) → auto-accept
          log.info("shutdownMember: propose phase timeout — auto-accepting", {
            teamName: input.teamName,
            memberName: input.memberName,
          })
          proceedToDrain = true
        }

        // ------------------------------------------------------------------ //
        // APPEAL PHASE                                                        //
        // ------------------------------------------------------------------ //
        if (appealDetected && remainingMs() > 0) {
          log.info("shutdownMember: appeal phase", {
            teamName: input.teamName,
            memberName: input.memberName,
            appealReplyMs,
          })

          // Member status stays "shutdown_proposed" while we wait for lead.
          const leadSnapshotBefore = await countLeadToMember().catch(() => 0)
          const appealDeadline = Date.now() + Math.min(appealReplyMs, remainingMs())

          while (Date.now() < appealDeadline && remainingMs() > 0) {
            await Bun.sleep(1_000)

            // Check graceful self-exit
            const refreshed = await get(input.teamName)
            const cur = refreshed?.members.find((m) => m.name === input.memberName)
            if (!cur || cur.status === "shutdown" || cur.status === "shutdown_drained") return

            // If lead changed status back to busy, accept was implicit
            if (cur.status === "busy") {
              log.info("shutdownMember: appeal accepted via status change — shutdown cancelled", {
                teamName: input.teamName,
                memberName: input.memberName,
              })
              shutdownCancelled = true
              break
            }

            // Check lead's messages to the member for [CONTINUE] or [CONFIRMED-SHUTDOWN]
            try {
              const currentLeadCount = await countLeadToMember()
              if (currentLeadCount > leadSnapshotBefore) {
                const memberMsgs = await Inbox.unread(input.teamName, input.memberName)
                const fromLead = memberMsgs.filter((m) => m.from === "lead")

                const cancelled = fromLead.some((m) => m.text.includes("[CONTINUE]"))
                const leadConfirmed = fromLead.some((m) => m.text.includes("[CONFIRMED-SHUTDOWN]"))

                if (cancelled) {
                  log.info("shutdownMember: lead accepted appeal — shutdown cancelled", {
                    teamName: input.teamName,
                    memberName: input.memberName,
                  })
                  shutdownCancelled = true
                  break
                }

                if (leadConfirmed) {
                  log.info("shutdownMember: lead confirmed shutdown after appeal", {
                    teamName: input.teamName,
                    memberName: input.memberName,
                  })
                  proceedToDrain = true
                  break
                }
              }
            } catch { /* non-fatal */ }
          }

          if (!shutdownCancelled && !proceedToDrain) {
            // Lead silence → auto-confirm
            log.info("shutdownMember: appeal reply timeout — auto-confirming drain", {
              teamName: input.teamName,
              memberName: input.memberName,
            })
            proceedToDrain = true
          }

          if (shutdownCancelled) {
            // Restore member to busy so they can continue working
            await transitionMemberStatus(input.teamName, input.memberName, "busy", { force: true })
            log.info("shutdownMember: appeal accepted — member back to busy", {
              teamName: input.teamName,
              memberName: input.memberName,
            })
            return
          }
        }
      }
    }

    // ------------------------------------------------------------------ //
    // DRAIN PHASE                                                         //
    // ------------------------------------------------------------------ //
    const drainSeconds = Math.round(drainMs / 1000)

    log.info("shutdownMember: starting drain", {
      teamName: input.teamName,
      memberName: input.memberName,
      drainMs,
    })
    await transitionMemberStatus(input.teamName, input.memberName, "draining", { force: true })

    const drainNotice = [
      `[SHUTDOWN-DRAIN] Drain confirmed. You have ${drainSeconds}s to write partial state`,
      "and send a final team_message. Then force-stop.",
    ].join(" ")

    try {
      await TeamMessaging.send({
        teamName: input.teamName,
        from: "lead",
        to: input.memberName,
        text: drainNotice,
      })
    } catch (err: unknown) {
      log.warn("shutdownMember: failed to send drain notice — force-cancelling", {
        teamName: input.teamName,
        memberName: input.memberName,
        error: err instanceof Error ? err.message : String(err),
      })
      SessionPrompt.cancel(member.sessionID)
      await transitionMemberStatus(input.teamName, input.memberName, "shutdown_forced", { force: true })
      return
    }

    // Count outbound messages from this member at drain start.
    let lastMsgCountSnapshot = 0
    try { lastMsgCountSnapshot = await countMemberOutbound() } catch { /* non-fatal */ }

    const drainStart = Date.now()
    const effectiveDrainMs = Math.min(drainMs, remainingMs())
    let deadline = drainStart + effectiveDrainMs
    let extended = false

    while (Date.now() < deadline && remainingMs() > 0) {
      await Bun.sleep(1_000)

      // Check whether member has self-exited gracefully
      const refreshed = await get(input.teamName)
      const current = refreshed?.members.find((m) => m.name === input.memberName)
      if (!current) return // member was removed
      if (current.status === "shutdown" || current.status === "shutdown_drained") {
        log.info("shutdownMember: member exited gracefully during drain", {
          teamName: input.teamName,
          memberName: input.memberName,
          status: current.status,
        })
        return
      }

      // One-time 30s extension if the member sent a new message (still writing)
      if (!extended) {
        try {
          const currentMsgCount = await countMemberOutbound()
          if (currentMsgCount > lastMsgCountSnapshot) {
            const extendBy = Math.min(30_000, remainingMs())
            log.info("shutdownMember: member sent a message during drain — extending deadline", {
              teamName: input.teamName,
              memberName: input.memberName,
              extendByMs: extendBy,
            })
            deadline = Date.now() + extendBy
            extended = true
            lastMsgCountSnapshot = currentMsgCount
          }
        } catch { /* non-fatal */ }
      }
    }

    // Timeout — force-stop
    log.warn("shutdownMember: drain timeout — force-cancelling", {
      teamName: input.teamName,
      memberName: input.memberName,
    })
    SessionPrompt.cancel(member.sessionID)
    await transitionMemberStatus(input.teamName, input.memberName, "shutdown_forced", { force: true })
  }

  /**
   * Accept a member's appeal to a proposed shutdown — signals [CONTINUE] to
   * the member's inbox so the shutdownMember loop detects the cancellation.
   * The loop transitions the member back to "busy".
   */
  export async function acceptAppeal(input: { teamName: string; memberName: string }): Promise<void> {
    const { TeamMessaging } = await import("./messaging")
    // Transition status to busy FIRST so the shutdownMember appeal-phase poll
    // detects the cancellation via the status check (cur.status === "busy"),
    // which is reliable regardless of inbox read/unread race conditions.
    await transitionMemberStatus(input.teamName, input.memberName, "busy", { force: true })
    await TeamMessaging.send({
      teamName: input.teamName,
      from: "lead",
      to: input.memberName,
      text: "[CONTINUE] Appeal accepted. Resume your work.",
    })
    log.info("acceptAppeal: sent [CONTINUE] to member", {
      teamName: input.teamName,
      memberName: input.memberName,
    })
  }

  /**
   * Cancel all active teammates' prompt loops.
   * Returns the count of members that were cancelled.
   */
  export async function cancelAllMembers(teamName: string): Promise<number> {
    const { SessionPrompt } = await import("../session/prompt")

    const team = await get(teamName)
    if (!team) return 0

    let count = 0
    for (const member of team.members) {
      if (member.status !== "busy") continue
      if (TERMINAL_EXECUTION_STATES.has(member.execution_status ?? "idle")) continue
      log.info("cancelling member", { teamName, memberName: member.name, sessionID: member.sessionID })
      await transitionExecutionStatus(teamName, member.name, "cancel_requested")
      SessionPrompt.cancel(member.sessionID)
      await transitionExecutionStatus(teamName, member.name, "cancelling")
      count++
    }
    return count
  }

  /**
   * Mark teammates that were busy when the server died as cancelled
   * and inject a notification into the lead session.
   * Called once during InstanceBootstrap.
   */
  export async function recover(): Promise<{ interrupted: number }> {
    const teams = await list()
    let count = 0

    for (const team of teams) {
      const active = team.members.filter((m) => m.status === "busy")
      if (active.length === 0) continue

      log.info("marking interrupted teammates", { teamName: team.name, count: active.length })

      const names: string[] = []
      for (const member of active) {
        await transitionExecutionStatus(team.name, member.name, "cancelled", { force: true })
        await transitionExecutionStatus(team.name, member.name, "idle", { force: true })
        await transitionMemberStatus(team.name, member.name, "ready", { force: true })
        names.push(member.name)
        count++
      }

      // Recover undelivered inbox messages for interrupted members and the lead
      try {
        const { TeamMessaging } = await import("./messaging")
        for (const member of active) {
          await TeamMessaging.recoverInbox(team.name, member.name, member.sessionID)
        }
        await TeamMessaging.recoverInbox(team.name, "lead", team.leadSessionID)
      } catch (err: unknown) {
        log.warn("inbox recovery failed", {
          teamName: team.name,
          error: err instanceof Error ? err.message : String(err),
        })
      }

      try {
        const { Session } = await import("../session")
        const { Identifier } = await import("../id/id")
        const msgs = await Session.messages({ sessionID: team.leadSessionID })
        const lastUser = msgs.findLast((m) => m.info.role === "user")
        if (lastUser) {
          const info = lastUser.info as { agent: string; model: { providerID: string; modelID: string } }
          const msgId = Identifier.ascending("message")
          await Session.updateMessage({
            id: msgId,
            sessionID: team.leadSessionID,
            role: "user",
            agent: info.agent,
            model: info.model,
            time: { created: Date.now() },
          })
          await Session.updatePart({
            id: Identifier.ascending("part"),
            messageID: msgId,
            sessionID: team.leadSessionID,
            type: "text",
            text: `[System]: Server was restarted. The following teammates in team "${team.name}" were interrupted and need to be resumed: ${names.join(", ")}. Use team_message or team_broadcast to tell them to continue their work.`,
            synthetic: true,
          })
        }
      } catch (err: unknown) {
        log.warn("failed to notify lead of interrupted teammates", {
          teamName: team.name,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    if (count > 0) log.info("team recovery complete", { interrupted: count })
    return { interrupted: count }
  }
}

export namespace TeamTasks {
  /**
   * Read all tasks for a team.
   */
  export async function list(teamName: string): Promise<TeamTask[]> {
    try {
      return await Storage.read<TeamTask[]>(tasksKey(teamName))
    } catch {
      return []
    }
  }

  /**
   * Write the full task list for a team (replaces).
   */
  export async function update(teamName: string, tasks: TeamTask[]): Promise<void> {
    const resolved = resolveDependencies(tasks)
    await Storage.write(tasksKey(teamName), resolved)
    await Bus.publish(TeamEvent.TaskUpdated, { teamName, tasks: resolved })
  }

  /**
   * Add tasks to the team's task list.
   */
  export async function add(teamName: string, newTasks: TeamTask[]): Promise<void> {
    const existing = await list(teamName)
    const resolved = resolveDependencies([...existing, ...newTasks])
    await Storage.write(tasksKey(teamName), resolved)
    await Bus.publish(TeamEvent.TaskUpdated, { teamName, tasks: resolved })
  }

  /**
   * Atomically claim a task. Returns true if claimed, false if already taken.
   */
  export async function claim(teamName: string, taskId: string, memberName: string): Promise<boolean> {
    let claimed = false
    try {
      await Storage.update<TeamTask[]>(tasksKey(teamName), (tasks) => {
        const task = tasks.find((t) => t.id === taskId)
        if (!task) return
        if (task.status !== "pending") return
        if (task.assignee) return

        if (task.depends_on?.length) {
          const unresolved = task.depends_on.some((depId) => {
            const dep = tasks.find((t) => t.id === depId)
            return !dep || (dep.status !== "completed" && dep.status !== "cancelled")
          })
          if (unresolved) return
        }

        task.status = "in_progress"
        task.assignee = memberName
        claimed = true
      })
    } catch {
      return false
    }

    if (claimed) await Bus.publish(TeamEvent.TaskClaimed, { teamName, taskId, memberName })
    return claimed
  }

  /**
   * Mark a task as completed.
   */
  export async function complete(teamName: string, taskId: string): Promise<void> {
    let tasks: TeamTask[] = []
    try {
      tasks = await Storage.update<TeamTask[]>(tasksKey(teamName), (draft) => {
        const task = draft.find((t) => t.id === taskId)
        if (task) task.status = "completed"
        const resolved = resolveDependencies(draft)
        // Mutate in-place — Storage.update serializes the original reference,
        // so reassignment (draft = resolved) wouldn't propagate
        draft.length = 0
        draft.push(...resolved)
      })
    } catch {
      return
    }
    await Bus.publish(TeamEvent.TaskUpdated, { teamName, tasks })
  }

  function resolveDependencies(tasks: TeamTask[]): TeamTask[] {
    const validIds = new Set(tasks.map((t) => t.id))

    return tasks.map((task) => {
      if (task.depends_on) {
        task = { ...task, depends_on: task.depends_on.filter((id) => validIds.has(id) && id !== task.id) }
      }
      if (!task.depends_on?.length) return task

      const unresolved = task.depends_on.some((depId) => {
        const dep = tasks.find((t) => t.id === depId)
        return !dep || (dep.status !== "completed" && dep.status !== "cancelled")
      })

      if (unresolved && task.status === "pending") return { ...task, status: "blocked" }
      if (!unresolved && task.status === "blocked") return { ...task, status: "pending" }
      return task
    })
  }
}
