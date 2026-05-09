import path from "path"
import { Log } from "../util/log"
import { Bus } from "../bus"
import { File } from "../file"
import { Instance } from "../project/instance"
import { Team } from "./index"
import { TeamMessaging } from "./messaging"

const log = Log.create({ service: "team.story-watcher" })

const STORY_GLOB_PREFIX = path.join(".opencode", "plans", "stories")
const STORY_FILENAME_RE = /^T\d+[-.][\w.-]*\.md$/i
const DEBOUNCE_MS = 500

/**
 * Watcher for `.opencode/plans/stories/T*.md` Status field changes.
 *
 * Subscribes to the global `file.edited` Bus event (published by Edit/Write/
 * apply_patch tools). For every edit that lands inside the stories directory:
 *
 *   1. Debounces per (storyPath, sessionID-set) at 500ms — tools often emit
 *      several `file.edited` events for one logical save.
 *   2. Re-reads the story file and parses its `Status:` field.
 *   3. Compares against the previously-known Status. If the value actually
 *      changed, finds every team member subscribed to that story via either:
 *        - `{ kind: "story_status_done", storyPath }` (legacy — fires only on transitions to "done"), or
 *        - `{ kind: "story_status_change", storyPath, targetStatus? }` —
 *          fires on any Status change when `targetStatus` is unset, or only
 *          when Status flips to the specified value when set.
 *      and asks `TeamMessaging.wake` to resume them.
 *
 * Storms are bounded by the per-path debounce + the "Status field actually
 * changed value" predicate. Edits that touch only the `Currently:` /
 * `Updated:` / checklist fields fire no autoWake.
 */
export namespace StoryWatcher {
  /** Last-seen Status: value per absolute story path, used to detect transitions. */
  const lastStatus = new Map<string, string | undefined>()

  /** Pending debounce timers per absolute story path. */
  const pending = new Map<string, ReturnType<typeof setTimeout>>()

  /** Bus subscription handle, returned by `init()` for tests / shutdown. */
  let unsubscribe: (() => void) | undefined

  /** Initialise — subscribe to file.edited. Idempotent. */
  export function init(): () => void {
    if (unsubscribe) return unsubscribe
    unsubscribe = Bus.subscribe(File.Event.Edited, async (payload) => {
      try {
        const filePath = payload.properties.file
        if (!isStoryPath(filePath)) return
        scheduleCheck(filePath)
      } catch (err) {
        log.warn("story watcher edit handler failed", {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    })
    log.info("story watcher initialised")
    return unsubscribe
  }

  /** Test/shutdown helper — unsubscribe and clear in-memory state. */
  export function reset(): void {
    if (unsubscribe) {
      try {
        unsubscribe()
      } catch {
        /* non-fatal */
      }
      unsubscribe = undefined
    }
    for (const timer of pending.values()) clearTimeout(timer)
    pending.clear()
    lastStatus.clear()
  }

  function isStoryPath(filePath: string): boolean {
    const rel = path.relative(Instance.worktree, filePath)
    if (rel.startsWith("..")) return false
    if (!rel.startsWith(STORY_GLOB_PREFIX)) return false
    return STORY_FILENAME_RE.test(path.basename(filePath))
  }

  function scheduleCheck(filePath: string): void {
    const existing = pending.get(filePath)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      pending.delete(filePath)
      void checkAndWake(filePath).catch((err) => {
        log.warn("story watcher check failed", {
          file: filePath,
          error: err instanceof Error ? err.message : String(err),
        })
      })
    }, DEBOUNCE_MS)
    pending.set(filePath, timer)
  }

  async function checkAndWake(filePath: string): Promise<void> {
    const status = await readStatus(filePath)
    const previous = lastStatus.get(filePath)
    lastStatus.set(filePath, status)

    // Only fire when the Status value actually changed (compare lowercased).
    const newStatus = status?.toLowerCase()
    const prevStatus = previous?.toLowerCase()
    if (!newStatus) return
    if (newStatus === prevStatus) return

    const relPath = path.relative(Instance.worktree, filePath)
    const teams = await Team.list()
    for (const team of teams) {
      for (const member of team.members) {
        const subs = member.wake_subscriptions
        if (!subs?.length) continue
        const matches = subs.some((s) => {
          // Legacy form — only fires on transitions to "done".
          if (s.kind === "story_status_done") {
            return newStatus === "done" && pathsMatch(s.storyPath, relPath, filePath)
          }
          if (s.kind === "story_status_change") {
            if (!pathsMatch(s.storyPath, relPath, filePath)) return false
            // No targetStatus → fire on any change.
            if (!s.targetStatus) return true
            return newStatus === s.targetStatus.toLowerCase()
          }
          return false
        })
        if (!matches) continue
        log.info("story Status changed — waking subscribed member", {
          teamName: team.name,
          memberName: member.name,
          storyPath: relPath,
          status: newStatus,
        })
        // Best-effort wake; autoWake itself short-circuits if the session is busy or shut down.
        await TeamMessaging.wake(member.sessionID, `story:${path.basename(filePath, ".md")}`)
      }
    }
  }

  /**
   * Read the `Status:` value from a story file. Tolerates the two common
   * forms: bold-markdown (`**Status:** done`) and plain (`Status: done`).
   * Returns the raw token (lowercased downstream) or undefined.
   */
  async function readStatus(filePath: string): Promise<string | undefined> {
    try {
      const file = Bun.file(filePath)
      if (!(await file.exists())) return undefined
      const text = await file.text()
      const match = text.match(/(?:^|\n)\*?\*?Status:\*?\*?\s*([A-Za-z_]+)/)
      return match?.[1]?.trim()
    } catch {
      return undefined
    }
  }

  /**
   * A subscription's `storyPath` may be stored as either:
   *   - `.opencode/plans/stories/T03-foo.md` (relative — what spawnMember extracts)
   *   - the basename `T03-foo.md`
   *   - or, less commonly, an absolute path.
   * Normalise and compare against both the relative path and the absolute path.
   */
  function pathsMatch(subPath: string, relPath: string, absPath: string): boolean {
    if (!subPath) return false
    if (subPath === relPath) return true
    if (subPath === absPath) return true
    if (path.basename(subPath) === path.basename(relPath)) return true
    // Tolerate leading `./`
    if (subPath.replace(/^\.\//, "") === relPath) return true
    return false
  }
}
