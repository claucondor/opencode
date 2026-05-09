/**
 * Shared helper used by lint / test / story-validator hooks.
 *
 * When a hook is about to throw an error (e.g. cadence lint failed,
 * `flow test` failed, story DONE-gate blocked), it calls this helper
 * with the error text. The helper queries the brain semantically and
 * returns a markdown block to append to the thrown error message — so
 * the agent receives the brain's best guess at the fix exactly when
 * the failure surfaces.
 *
 * Designed to never make the hook worse:
 *   - 5s hard timeout (failure should surface fast even when brain is down)
 *   - silent fallback to null on any error or missing key
 *   - score threshold filters low-confidence noise
 *   - cap to 2 results to avoid blowing the context window
 */
import { Log } from "../../util/log"

const log = Log.create({ service: "plugin.brain-search" })

const BRAIN_URL = process.env.FLOWCODE_BRAIN_URL ?? "https://brain-api-679925931457.us-west1.run.app"
const SEARCH_TIMEOUT_MS = 5_000
const QUERY_MAX_CHARS = 500
const RESULT_TRUNCATE_CHARS = 800
const MAX_RESULTS_IN_OUTPUT = 2
const MIN_SCORE = 0.5

type SearchResult = {
  id: string
  score: number
  status?: string
  meta?: {
    memory_type?: string
    situation?: string
    action?: string
    outcome?: string
    learnings?: string[]
    success?: boolean
    framework?: string
    [k: string]: unknown
  }
  [k: string]: unknown
}

type SearchResponse = {
  results?: SearchResult[]
  total_count?: number
  approved_count?: number
  pending_count?: number
}

/**
 * Render a single result as a compact markdown bullet. We pull the
 * most-useful fields (situation/action/outcome/learnings) and stitch
 * them into a single paragraph so the agent sees one coherent fragment
 * per result, not five disconnected fields.
 */
function renderResultBody(r: SearchResult): string {
  const parts: string[] = []
  const meta = r.meta ?? {}
  if (meta.situation) parts.push(`Situation: ${meta.situation}`)
  if (meta.action) parts.push(`Action: ${meta.action}`)
  if (meta.outcome) parts.push(`Outcome: ${meta.outcome}`)
  if (meta.learnings && meta.learnings.length > 0) {
    parts.push(`Learnings: ${meta.learnings.join("; ")}`)
  }
  // Generic fallback fields some other endpoints may use.
  for (const key of ["content", "text", "body", "summary"]) {
    if (parts.length > 0) break
    const v = (r as Record<string, unknown>)[key]
    if (typeof v === "string" && v.length > 0) parts.push(v)
  }
  const joined = parts.join(" — ")
  if (joined.length <= RESULT_TRUNCATE_CHARS) return joined
  return joined.slice(0, RESULT_TRUNCATE_CHARS) + "…"
}

function labelFor(r: SearchResult): string {
  const meta = r.meta ?? {}
  const t = meta.memory_type
  if (t) return String(t)
  if (meta.success === false) return "Anti-pattern"
  if (meta.success === true) return "Pattern"
  return "Memory"
}

/**
 * Query the brain with a free-text error symptom. Returns a markdown
 * block ready to append to a thrown error, or null when:
 *   - FLOWCODE_AGENT_KEY is unset/empty
 *   - the request fails, times out, or returns no usable results
 *
 * Callers MUST treat null as "no help available" and proceed with their
 * original error message unchanged.
 */
export async function searchBrainForError(errorText: string): Promise<string | null> {
  const key = process.env.FLOWCODE_AGENT_KEY ?? ""
  if (!key) return null
  if (!errorText || errorText.trim().length === 0) return null

  const query = errorText.slice(0, QUERY_MAX_CHARS)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS)

  try {
    const res = await fetch(`${BRAIN_URL}/api/v2/knowledge/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-flowcode-key": key,
        "x-flowcode-caller": "plugin-hook",
      },
      signal: controller.signal,
      body: JSON.stringify({
        query,
        limit: 3,
        include_pending: true,
      }),
    })

    if (!res.ok) {
      log.info("brain search non-2xx", { status: res.status })
      return null
    }

    const data = (await res.json()) as SearchResponse
    const all = data.results ?? []
    const filtered = all.filter((r) => typeof r.score === "number" && r.score >= MIN_SCORE)
    if (filtered.length === 0) return null

    const top = filtered.slice(0, MAX_RESULTS_IN_OUTPUT)
    const lines: string[] = ["🧠 Brain knowledge that may apply:", ""]
    for (const r of top) {
      const score = r.score.toFixed(2)
      const label = labelFor(r)
      const body = renderResultBody(r)
      if (body.length === 0) continue
      lines.push(`**[${label}, score ${score}]** ${body}`)
      lines.push("")
    }
    // If every result had empty body (unlikely but possible), bail out.
    if (lines.length <= 2) return null
    return lines.join("\n").trimEnd()
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "AbortError") {
      log.info("brain search timed out", { timeoutMs: SEARCH_TIMEOUT_MS })
    } else {
      log.info("brain search error", { error: err instanceof Error ? err.message : String(err) })
    }
    return null
  } finally {
    clearTimeout(timer)
  }
}
