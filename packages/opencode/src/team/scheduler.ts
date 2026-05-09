import { Log } from "../util/log"
import { Team } from "./index"
import { TeamMessaging } from "./messaging"

const log = Log.create({ service: "team.scheduler" })

const TICK_INTERVAL_MS = 10_000

/**
 * Wall-clock scheduler for `{ kind: "scheduled", at: number }` wake subscriptions.
 *
 * Design: a single setInterval polls every 10s, scans all team members,
 * fires `TeamMessaging.wake` for any member whose `idle_waiting` status
 * pairs with a `scheduled` subscription whose `at` is now in the past.
 * The matched subscription is then *cleared* from that member so it does
 * not refire (a member that wants periodic wakes must re-subscribe each
 * turn — same idempotency as the story watcher).
 *
 * Intentional simplicity:
 *  - No per-subscription setTimeout map. One interval scans every tick.
 *    With <100 members and a 10s tick, this is negligible CPU.
 *  - In-memory only. If the process restarts, scheduled wakes are lost.
 *    Documented and accepted for E.4. A persistent scheduler is left for
 *    a later phase if real demand emerges.
 *  - The interval starts on the first call to `init()` and runs for the
 *    process lifetime. We provide `reset()` for tests.
 *  - Tick interval (10s) means firing latency is up to ~10s — callers
 *    should treat scheduled wakes as best-effort, not deadline-precise.
 */
export namespace TeamScheduler {
  let interval: ReturnType<typeof setInterval> | undefined

  /** Start the scheduler tick. Idempotent — repeated calls are no-ops. */
  export function init(): () => void {
    if (interval) return stop
    interval = setInterval(() => {
      void tick().catch((err) => {
        log.warn("scheduler tick failed", {
          error: err instanceof Error ? err.message : String(err),
        })
      })
    }, TICK_INTERVAL_MS)
    // Never let the scheduler keep the process alive on its own.
    if (typeof (interval as any).unref === "function") {
      ;(interval as any).unref()
    }
    log.info("scheduler initialised", { tickMs: TICK_INTERVAL_MS })
    return stop
  }

  /** Test/shutdown helper — stops the tick. */
  export function reset(): void {
    stop()
  }

  function stop(): void {
    if (!interval) return
    clearInterval(interval)
    interval = undefined
  }

  /**
   * Force a tick immediately. Used by tests so we don't have to wait
   * 10s for the next scheduled scan. Safe to call from production code
   * but not necessary — `init()` keeps the tick running on its own.
   */
  export async function runOnce(): Promise<void> {
    await tick()
  }

  async function tick(): Promise<void> {
    const now = Date.now()
    const teams = await Team.list()
    for (const team of teams) {
      for (const member of team.members) {
        if (member.status !== "idle_waiting") continue
        const subs = member.wake_subscriptions
        if (!subs?.length) continue

        // Find every scheduled sub whose `at` has elapsed.
        const dueIndexes: number[] = []
        for (let i = 0; i < subs.length; i++) {
          const s = subs[i]
          if (s.kind === "scheduled" && s.at <= now) dueIndexes.push(i)
        }
        if (dueIndexes.length === 0) continue

        // Wake the member once (multiple due subs collapse to one wake — autoWake is idempotent).
        log.info("scheduled wake firing", {
          teamName: team.name,
          memberName: member.name,
          dueCount: dueIndexes.length,
        })
        try {
          await TeamMessaging.wake(member.sessionID, `scheduled:${dueIndexes.length}`)
        } catch (err) {
          log.warn("scheduled wake failed", {
            teamName: team.name,
            memberName: member.name,
            error: err instanceof Error ? err.message : String(err),
          })
        }

        // Clear the fired subs so they do not re-trigger every tick.
        const remaining = subs.filter((_, i) => !dueIndexes.includes(i))
        try {
          await Team.setMemberWakeSubscriptions(team.name, member.name, remaining)
        } catch (err) {
          log.warn("clearing fired scheduled subs failed", {
            teamName: team.name,
            memberName: member.name,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
    }
  }
}
