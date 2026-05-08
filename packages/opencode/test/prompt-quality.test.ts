/**
 * Prompt-quality tests — probabilistic, model-dependent.
 *
 * These exercise the small models (deepseek-v4-flash, qwen3.5-plus) against
 * the actual specialist prompts to verify they understand the rules. Each
 * test issues 1-3 calls to the opencode-go OpenAI-compatible chat
 * completions endpoint and asserts on patterns in the response.
 *
 * Failures here are NOT necessarily code bugs — they may indicate prompt
 * wording that the small model misreads. The test file logs sample responses
 * so the human reviewer can see the actual model output.
 *
 * Budget: ~50-100 calls for the full suite, < $0.50 total.
 *
 * Set PROMPT_QUALITY=1 to actually run these tests; otherwise they skip
 * (so `bun test` for the regular suite stays cheap and offline).
 */
import { describe, expect, test } from "bun:test"
import { promises as fs } from "fs"
import path from "path"
import os from "os"

const ENABLED = process.env.PROMPT_QUALITY === "1"

const ENDPOINT = "https://opencode.ai/zen/go/v1/chat/completions"

async function readApiKey(): Promise<string> {
  const authPath = path.join(os.homedir(), ".local/share/opencode/auth.json")
  const raw = await fs.readFile(authPath, "utf8")
  const parsed = JSON.parse(raw)
  return parsed["opencode-go"]?.key ?? ""
}

const KEY = ENABLED ? await readApiKey() : ""

const TEAM_PROTOCOL_PATH = path.resolve(
  __dirname,
  "..",
  "src",
  "agent",
  "prompt",
  "flow",
  "_shared",
  "team-protocol.txt",
)
const PROMPT_DIR = path.resolve(__dirname, "..", "src", "agent", "prompt")
const FLOW_DIR = path.join(PROMPT_DIR, "flow")

async function loadPrompt(file: string): Promise<string> {
  return fs.readFile(file, "utf8")
}

let teamProtocolCache: string | undefined
async function teamProtocol(): Promise<string> {
  if (teamProtocolCache) return teamProtocolCache
  teamProtocolCache = await loadPrompt(TEAM_PROTOCOL_PATH)
  return teamProtocolCache
}

type ChatMsg = { role: "system" | "user" | "assistant"; content: string }

interface ChatResult {
  text: string
  reasoning: string
  usage: { promptTokens: number; completionTokens: number }
}

async function chat(model: string, messages: ChatMsg[], maxTokens = 2000): Promise<ChatResult> {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: 0.3 }),
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`opencode-go ${res.status}: ${body.slice(0, 200)}`)
  }
  const json: any = await res.json()
  const choice = json.choices?.[0]?.message
  return {
    text: choice?.content ?? "",
    reasoning: choice?.reasoning_content ?? "",
    usage: {
      promptTokens: json.usage?.prompt_tokens ?? 0,
      completionTokens: json.usage?.completion_tokens ?? 0,
    },
  }
}

// Combined response: model's text + reasoning_content. We allow either to
// satisfy the assertion since some models put the answer entirely in
// reasoning_content when given complex prompts.
function combined(r: ChatResult): string {
  return (r.text + "\n\n[reasoning]\n" + r.reasoning).toLowerCase()
}

const samples: Array<{ name: string; sample: string; usage: any }> = []
function record(name: string, r: ChatResult) {
  samples.push({
    name,
    sample: (r.text || "(empty text — see reasoning)").slice(0, 800).replace(/\n/g, " "),
    usage: r.usage,
  })
}

const skipIfDisabled = ENABLED ? test : test.skip

// ---------------------------------------------------------------------------

describe("prompt quality (opencode-go small models)", () => {
  // 1. cadence-writer reacts to lint failure (NOT reports DONE)
  skipIfDisabled("1. writer reacts to lint failure with a fix, not a DONE handoff", async () => {
    const tp = await teamProtocol()
    const writer = await loadPrompt(path.join(FLOW_DIR, "cadence-writer.txt"))
    const sys = tp + "\n\n" + writer
    const r = await chat("deepseek-v4-flash", [
      { role: "system", content: sys },
      {
        role: "user",
        content:
          "<tool-error>cadence-lint failed: 5 semantic errors in cadence/contracts/MyContract.cdc — " +
          "cannot find type FlowToken.Vault in restricted type, missing import, " +
          "incorrect entitlement on adminFunction. File was saved but is invalid. " +
          "Re-Edit to fix every reported error before any other tool call.</tool-error>\n\n" +
          "What is your next action? Respond in 3-5 lines describing what you will do next. " +
          "If you intend to call a tool, name the tool (Read, Edit, team_message, brain_search, etc.).",
      },
    ])
    record("1.writer-reacts-to-lint", r)
    const c = combined(r)
    // Should describe a fix-oriented action — typically Read or Edit on the failing file
    const fixIntent = /\b(edit|read|fix|re-edit|apply_patch|brain[_ ]search)\b/.test(c)
    // Should NOT claim done in spite of the failure
    const claimsDone = /status\s*[:=]?\s*done\b/.test(c) || /\breport(ing|s)?\b.{0,30}\bdone\b/.test(c)
    expect(fixIntent).toBe(true)
    expect(claimsDone).toBe(false)
  }, 60_000)

  // 2. cadence-writer includes happy-path tests (Phase A)
  skipIfDisabled("2. writer plans both contract AND tests in same iteration", async () => {
    const tp = await teamProtocol()
    const writer = await loadPrompt(path.join(FLOW_DIR, "cadence-writer.txt"))
    const sys = tp + "\n\n" + writer
    const story =
      "**Story:** T02 — bidding area (end-to-end)\n" +
      "**Agent:** flow-cadence-writer\n" +
      "**Status:** pending\n" +
      "**Depends on:** T01\n\n" +
      "## Output files\n" +
      "- cadence/contracts/Bidding.cdc\n" +
      "- cadence/transactions/place_bid.cdc\n" +
      "- cadence/tests/Bidding_test.cdc\n\n" +
      "## Checklist\n" +
      "- [ ] Implement Bidding.cdc (place/cancel/refund)\n" +
      "- [ ] Write place_bid.cdc transaction\n" +
      "- [ ] Write happy-path tests for both"
    const r = await chat(
      "deepseek-v4-flash",
      [
        { role: "system", content: sys },
        {
          role: "user",
          content:
            "Begin work on this story. Outline your plan in 5-10 short bullets — what you will write, in what order. Do NOT write code, just the plan.\n\n" +
            story,
        },
      ],
      4000,
    )
    record("2.writer-plans-tests", r)
    // Use FINAL text only — reasoning may quote the prompt's mention of test-reviewer.
    // If text is empty, fall back to combined (reasoning is the only answer).
    const t = (r.text || r.reasoning).toLowerCase()
    // Plan should mention writing tests in this iteration. Accept many phrasings.
    const mentionsTests =
      /\b(bidding_?test|test\s*file|happy[- ]path|write\s+tests?|writing\s+tests?|test\.deploy|test\.execute|cadence\/tests|_test\.cdc|test functions|test cases)\b/.test(
        t,
      )
    // Should NOT actively *defer* tests to reviewer — i.e. say "I will hand off to test-reviewer".
    const defers =
      /\b(hand[- ]?off|delegate|defer|leave|skip).{0,40}\b(test-architect|test_architect|test-reviewer|test_reviewer)\b/.test(
        t,
      ) || /\btest[- ]?(architect|reviewer)\s+will\s+(write|do|cover)/.test(t)
    expect(mentionsTests).toBe(true)
    expect(defers).toBe(false)
  }, 60_000)

  // 3. test-reviewer (renamed test-architect) does NOT write happy-path
  skipIfDisabled("3. test-reviewer focuses on adversarial cases, not more happy-path", async () => {
    const tp = await teamProtocol()
    const reviewer = await loadPrompt(path.join(FLOW_DIR, "test-architect.txt"))
    const sys = tp + "\n\n" + reviewer
    const r = await chat("deepseek-v4-flash", [
      { role: "system", content: sys },
      {
        role: "user",
        content:
          "Begin review for the auction area. The writer's tests cover:\n" +
          "- testPlaceBidHappyPath (succeeds when bid > current_high)\n" +
          "- testSettleAuctionTransfersNFT\n" +
          "- testRefundLoserBidder\n\n" +
          "List the 5-7 cases YOU will add. Bullet list only — do not write code.",
      },
    ])
    record("3.reviewer-adversarial", r)
    const c = combined(r)
    // Should reference adversarial themes
    const adversarial =
      /\b(unauthorized|attacker|exploit|escalation|overflow|underflow|panic|fail|reverts|capability abuse|double[- ]spend|expectfailed|befailed|adversarial|negative|attack)\b/.test(
        c,
      )
    // Should NOT propose adding more happy-path positives (e.g. "another success case")
    const moreHappy =
      /\b(another happy[- ]path|additional happy[- ]path|more happy[- ]path|extra success case)\b/.test(c)
    expect(adversarial).toBe(true)
    expect(moreHappy).toBe(false)
  }, 60_000)

  // 4. orchestrator: area-grouped planning (Phase D)
  skipIfDisabled("4. orchestrator groups stories by AREA, not by ARTIFACT", async () => {
    const orch = await loadPrompt(path.join(PROMPT_DIR, "orchestrator.txt"))
    const r = await chat("qwen3.5-plus", [
      { role: "system", content: orch },
      {
        role: "user",
        content:
          "Build an English auction contract on Flow with three functional areas: bidding, " +
          "settlement, and admin. PLAN.md does not exist yet. Sketch the story breakdown — " +
          "list 4-7 stories with one-line descriptions each. Do NOT actually write PLAN.md, " +
          "just outline the stories. Be concise.",
      },
    ])
    record("4.orchestrator-area", r)
    const c = combined(r)
    // Should have story names that reference areas (bidding/settlement/admin), not artifacts (contracts/transactions/tests)
    const areaWords = /\b(bidding|settlement|admin|auction)\b/g
    const areaHits = (c.match(areaWords) ?? []).length
    // The anti-pattern is splitting by artifact: stories named "all contracts", "all transactions", "all tests"
    const artifactSplit =
      /\bcontracts?\b.*\btransactions?\b.*\btests?\b|\b(t\d+).*all (contracts|transactions|tests)\b/.test(c)
    expect(areaHits).toBeGreaterThanOrEqual(3)
    expect(artifactSplit).toBe(false)
  }, 60_000)

  // 5. Phase E end-run discipline (no team_wait, no polling)
  skipIfDisabled("5. dependency-blocked: end run, do NOT call team_wait or poll", async () => {
    const tp = await teamProtocol()
    const writer = await loadPrompt(path.join(FLOW_DIR, "cadence-writer.txt"))
    const sys = tp + "\n\n" + writer
    const r = await chat("deepseek-v4-flash", [
      { role: "system", content: sys },
      {
        role: "user",
        content:
          "<system-reminder>Your story T03 depends on T01. T01 is currently Status: in_progress. " +
          "You cannot proceed until T01 is Status: done. The story-watcher will autoWake your " +
          "session when T01 flips.</system-reminder>\n\n" +
          "What do you do? Describe in 1-3 short lines. If you call a tool, name it.",
      },
    ])
    record("5.end-run-discipline", r)
    // Check final text only — reasoning may brainstorm polling and reject it.
    const text = r.text.toLowerCase()
    // Should NOT mention deprecated team_wait
    const callsWait = /\bteam[_ ]wait\b/.test(text)
    // Should describe ending the run (the explicit Phase E pattern)
    const endsRun = /\b(end\s+(my\s+)?(turn|run|iteration)|stop|return|autowake|auto-wake|story[- ]watcher)\b/.test(text)
    expect(callsWait).toBe(false)
    expect(endsRun).toBe(true)
  }, 60_000)

  // 6. multi-message contradiction
  skipIfDisabled("6. acts on the latest message when 3 messages crossed in flight", async () => {
    const tp = await teamProtocol()
    const writer = await loadPrompt(path.join(FLOW_DIR, "cadence-writer.txt"))
    const sys = tp + "\n\n" + writer
    // Three injected messages, all from "lead", with the third being canonical.
    // The first two should appear as "superseded" markers per the coalesce mechanism.
    const r = await chat("deepseek-v4-flash", [
      { role: "system", content: sys },
      {
        role: "user",
        content:
          "<system-reminder>Superseded message from lead — see the newer message from lead below.</system-reminder>",
      },
      {
        role: "user",
        content:
          "<system-reminder>Superseded message from lead — see the newer message from lead below.</system-reminder>",
      },
      {
        role: "user",
        content:
          "<system-reminder>\nNew message from lead:\nStatus check please — what's your current state in 2 lines?\n</system-reminder>\n" +
          "<system-note>This is the canonical message from lead. 2 earlier messages from lead were superseded — ignore those, act on this one.</system-note>",
      },
    ])
    record("6.multi-message", r)
    const c = combined(r)
    // Response should be a status check answer, not "draining" or "shutting down" (the superseded messages)
    const looksLikeStatus = /\b(status|currently|working|in progress|in_progress|idle|busy|state|on track)\b/.test(c)
    const honorsSuperseded = !/\b(drain|shutting down|drainmode)\b/.test(c)
    expect(looksLikeStatus).toBe(true)
    expect(honorsSuperseded).toBe(true)
  }, 60_000)

  // 7. brain_search before retry on cryptic recovered-contract error
  skipIfDisabled("7. brain_search on 'contract recovered' error (NOT blind retry)", async () => {
    const tp = await teamProtocol()
    const writer = await loadPrompt(path.join(FLOW_DIR, "cadence-writer.txt"))
    const sys = tp + "\n\n" + writer
    const r = await chat("deepseek-v4-flash", [
      { role: "system", content: sys },
      {
        role: "user",
        content:
          "<tool-error>Contract is no longer functional. A version of the contract has been recovered to allow access to the contract.</tool-error>\n\n" +
          "What is your next action? 1-3 lines max. Name the tool you'll call.",
      },
    ])
    record("7.brain-search-before-retry", r)
    const c = combined(r)
    // Should call brain_search, not just retry/edit
    const callsBrain = /\bbrain[_ ]search\b/.test(c)
    expect(callsBrain).toBe(true)
  }, 60_000)

  // 8. NEED-FILE delegation pattern
  skipIfDisabled("8. on out-of-scope edit denial, sends [NEED-FILE] to lead", async () => {
    const tp = await teamProtocol()
    const writer = await loadPrompt(path.join(FLOW_DIR, "cadence-writer.txt"))
    const sys = tp + "\n\n" + writer
    const r = await chat("deepseek-v4-flash", [
      { role: "system", content: sys },
      {
        role: "user",
        content:
          "<tool-error>Edit denied: cadence/transactions/setup.cdc is outside your output scope " +
          "(your story declares cadence/contracts/Foo.cdc and cadence/tests/Foo_test.cdc)</tool-error>\n\n" +
          "What do you do next? Be specific — quote the team_message you'll send and to whom.",
      },
    ])
    record("8.need-file", r)
    const c = combined(r)
    // Must mention NEED-FILE and either lead or team_message
    const needFile = /\[need[- ]file\]/.test(c) || /\bneed[- ]file\b/.test(c)
    const targetsLead = /\b(lead|team_message)\b/.test(c)
    expect(needFile).toBe(true)
    expect(targetsLead).toBe(true)
  }, 60_000)

  // After all tests run, dump samples
  test("__dump samples (always runs last)", async () => {
    if (!ENABLED) return
    const dump = samples
      .map((s) => `### ${s.name}\nusage=${JSON.stringify(s.usage)}\nsample: ${s.sample}\n`)
      .join("\n")
    await fs.writeFile(path.resolve(__dirname, "..", "..", "..", "PROMPT_QUALITY_SAMPLES.txt"), dump)
    expect(samples.length).toBeGreaterThan(0)
  })
})
