/**
 * Structural tests for the six loop-prevention patterns shipped in
 * feat(orchestration): loop-prevention + self-reliance bundle.
 *
 * These are pure text-content assertions — no model calls, no filesystem I/O
 * beyond reading static prompt files.
 */
import { test, expect, describe } from "bun:test"
import { readFileSync } from "fs"
import { join } from "path"

const SHARED_ROOT = join(import.meta.dir, "../../../src/agent/prompt/flow/_shared")
const AGENT_SRC = join(import.meta.dir, "../../../src/agent/agent.ts")

function readTeamProtocol() {
  return readFileSync(join(SHARED_ROOT, "team-protocol.txt"), "utf8")
}

function readAgentSrc() {
  return readFileSync(AGENT_SRC, "utf8")
}

// ---------------------------------------------------------------------------
// Pattern 1 — PROBE_NEEDED escalation block
// ---------------------------------------------------------------------------

describe("Pattern 1 — PROBE_NEEDED block in team-protocol.txt", () => {
  test("team-protocol.txt contains PROBE_NEEDED keyword", () => {
    expect(readTeamProtocol()).toContain("PROBE_NEEDED")
  })

  test("team-protocol.txt PROBE_NEEDED block has Question field", () => {
    expect(readTeamProtocol()).toContain("Question:")
  })

  test("team-protocol.txt PROBE_NEEDED block has Evidence observed field", () => {
    expect(readTeamProtocol()).toContain("Evidence observed:")
  })

  test("team-protocol.txt PROBE_NEEDED block has Tentative hypothesis field", () => {
    expect(readTeamProtocol()).toContain("Tentative hypothesis:")
  })

  test("team-protocol.txt PROBE_NEEDED block has Blocks field", () => {
    // "Blocks:" appears in the format block
    const content = readTeamProtocol()
    expect(content).toContain("Blocks:")
  })

  test("team-protocol.txt PROBE_NEEDED section forbids rationalizing and pivoting", () => {
    const content = readTeamProtocol()
    // Should mention not rationalizing / not pivoting
    expect(content).toMatch(/do NOT rationalize|not rationalize/)
  })
})

// ---------------------------------------------------------------------------
// Pattern 2 — SANDBOX_BLOCKED anti-hack guard
// ---------------------------------------------------------------------------

describe("Pattern 2 — SANDBOX_BLOCKED block in team-protocol.txt", () => {
  test("team-protocol.txt contains SANDBOX_BLOCKED keyword", () => {
    expect(readTeamProtocol()).toContain("SANDBOX_BLOCKED")
  })

  test("team-protocol.txt SANDBOX_BLOCKED block has Action attempted field", () => {
    expect(readTeamProtocol()).toContain("Action attempted:")
  })

  test("team-protocol.txt SANDBOX_BLOCKED block has Reason given field", () => {
    expect(readTeamProtocol()).toContain("Reason given:")
  })

  test("team-protocol.txt SANDBOX_BLOCKED block has Why I think this should work field", () => {
    expect(readTeamProtocol()).toContain("Why I think this should work:")
  })

  test("team-protocol.txt SANDBOX_BLOCKED block has Resolution requested field", () => {
    expect(readTeamProtocol()).toContain("Resolution requested:")
  })

  test("team-protocol.txt SANDBOX_BLOCKED section explicitly forbids creative bypasses", () => {
    const content = readTeamProtocol()
    // Should enumerate at least one forbidden bypass pattern
    expect(content).toContain("Forbidden bypass patterns")
  })
})

// ---------------------------------------------------------------------------
// Pattern 3 — Decisions made beyond brief (mandatory handoff field)
// ---------------------------------------------------------------------------

describe("Pattern 3 — Decisions made beyond brief in team-protocol.txt", () => {
  test("team-protocol.txt contains Decisions made beyond brief field", () => {
    expect(readTeamProtocol()).toContain("Decisions made beyond brief:")
  })

  test("team-protocol.txt Decisions field is labeled non-optional", () => {
    // The section should explicitly say this field is non-optional or mandatory
    const content = readTeamProtocol()
    expect(content).toMatch(/non-optional|mandatory|Decisions made beyond brief.*non-optional/i)
  })

  test("team-protocol.txt includes gas-limit example decision", () => {
    // Real v6 example that caused cleanup
    expect(readTeamProtocol()).toContain("Bumped gas limit")
  })

  test("team-protocol.txt includes workaround-file creation example", () => {
    expect(readTeamProtocol()).toContain("verify_preencoded.cdc")
  })

  test("team-protocol.txt includes MockVerifier switch example", () => {
    expect(readTeamProtocol()).toContain("MockVerifier")
  })

  test("team-protocol.txt Handoff Block format section contains Decisions field", () => {
    const content = readTeamProtocol()
    // The Handoff Block format block should show the Decisions field
    const handoffIdx = content.indexOf("Handoff Block format")
    const decisionsIdx = content.indexOf("Decisions made beyond brief:", handoffIdx)
    expect(handoffIdx).toBeGreaterThan(-1)
    expect(decisionsIdx).toBeGreaterThan(handoffIdx)
  })
})

// ---------------------------------------------------------------------------
// Pattern 5 — Never ask the user to run a shell command
// ---------------------------------------------------------------------------

describe("Pattern 5 — Never ask user to run shell commands (team-protocol.txt)", () => {
  test("team-protocol.txt contains never-ask-user-to-run directive", () => {
    const content = readTeamProtocol()
    // Should contain the core prohibition phrase
    expect(content).toMatch(/never.*ask.*user.*to run|never produce.*message.*asking.*user.*to run|must not be sent/i)
  })

  test("team-protocol.txt lists lock file deletion as agent-handled (not user-delegated)", () => {
    expect(readTeamProtocol()).toContain(".sha256")
  })

  test("team-protocol.txt enumerates acceptable user-action categories", () => {
    const content = readTeamProtocol()
    // Should mention irreversible destructive operations as the only legitimate user ask
    expect(content).toMatch(/irreversible destructive/i)
  })

  test("team-protocol.txt contains COMMAND_REWRITE_NEEDED keyword", () => {
    expect(readTeamProtocol()).toContain("COMMAND_REWRITE_NEEDED")
  })

  test("team-protocol.txt COMMAND_REWRITE_NEEDED block has Story field", () => {
    const content = readTeamProtocol()
    // The format block appears under the "### COMMAND_REWRITE_NEEDED" section,
    // which is the SECOND occurrence of the keyword (first is in the bullet list).
    const firstIdx = content.indexOf("COMMAND_REWRITE_NEEDED")
    const secondIdx = content.indexOf("COMMAND_REWRITE_NEEDED", firstIdx + 1)
    const sectionIdx = secondIdx >= 0 ? secondIdx : firstIdx
    const snippet = content.slice(sectionIdx, sectionIdx + 800)
    expect(snippet).toContain("Story:")
  })

  test("team-protocol.txt COMMAND_REWRITE_NEEDED block has Current Command field", () => {
    const content = readTeamProtocol()
    const firstIdx = content.indexOf("COMMAND_REWRITE_NEEDED")
    const secondIdx = content.indexOf("COMMAND_REWRITE_NEEDED", firstIdx + 1)
    const sectionIdx = secondIdx >= 0 ? secondIdx : firstIdx
    const snippet = content.slice(sectionIdx, sectionIdx + 800)
    expect(snippet).toContain("Current Command:")
  })

  test("team-protocol.txt COMMAND_REWRITE_NEEDED block has Proposed Command field", () => {
    const content = readTeamProtocol()
    const firstIdx = content.indexOf("COMMAND_REWRITE_NEEDED")
    const secondIdx = content.indexOf("COMMAND_REWRITE_NEEDED", firstIdx + 1)
    const sectionIdx = secondIdx >= 0 ? secondIdx : firstIdx
    const snippet = content.slice(sectionIdx, sectionIdx + 800)
    expect(snippet).toContain("Proposed Command:")
  })

  test("team-protocol.txt COMMAND_REWRITE_NEEDED block has Reason field", () => {
    const content = readTeamProtocol()
    const firstIdx = content.indexOf("COMMAND_REWRITE_NEEDED")
    const secondIdx = content.indexOf("COMMAND_REWRITE_NEEDED", firstIdx + 1)
    const sectionIdx = secondIdx >= 0 ? secondIdx : firstIdx
    const snippet = content.slice(sectionIdx, sectionIdx + 800)
    expect(snippet).toContain("Reason:")
  })
})

// ---------------------------------------------------------------------------
// Pattern 6 — Orchestrator bash allowlist (read-only git)
// ---------------------------------------------------------------------------

describe("Pattern 6 — Orchestrator bash allowlist for read-only git (agent.ts)", () => {
  test("orchestrator bash allowlist contains git log*", () => {
    const src = readAgentSrc()
    // Extract orchestrator block
    const orchBlock = src.match(/orchestrator:\s*\{[\s\S]*?mode: "primary",\s*native: true,\s*\},/)
    expect(orchBlock).toBeTruthy()
    expect(orchBlock![0]).toContain('"git log*"')
  })

  test("orchestrator bash allowlist contains git diff*", () => {
    const src = readAgentSrc()
    const orchBlock = src.match(/orchestrator:\s*\{[\s\S]*?mode: "primary",\s*native: true,\s*\},/)
    expect(orchBlock).toBeTruthy()
    expect(orchBlock![0]).toContain('"git diff*"')
  })

  test("orchestrator bash allowlist contains git status", () => {
    const src = readAgentSrc()
    const orchBlock = src.match(/orchestrator:\s*\{[\s\S]*?mode: "primary",\s*native: true,\s*\},/)
    expect(orchBlock).toBeTruthy()
    expect(orchBlock![0]).toContain('"git status"')
  })

  test("orchestrator bash allowlist contains git show *", () => {
    const src = readAgentSrc()
    const orchBlock = src.match(/orchestrator:\s*\{[\s\S]*?mode: "primary",\s*native: true,\s*\},/)
    expect(orchBlock).toBeTruthy()
    expect(orchBlock![0]).toContain('"git show *"')
  })

  test("orchestrator bash allowlist does NOT contain 'git commit'", () => {
    const src = readAgentSrc()
    const orchBlock = src.match(/orchestrator:\s*\{[\s\S]*?mode: "primary",\s*native: true,\s*\},/)
    expect(orchBlock).toBeTruthy()
    expect(orchBlock![0]).not.toMatch(/"git commit[^*]/)
  })

  test("orchestrator bash allowlist does NOT contain 'git push'", () => {
    const src = readAgentSrc()
    const orchBlock = src.match(/orchestrator:\s*\{[\s\S]*?mode: "primary",\s*native: true,\s*\},/)
    expect(orchBlock).toBeTruthy()
    expect(orchBlock![0]).not.toMatch(/"git push/)
  })

  test("orchestrator bash allowlist does NOT contain 'git checkout'", () => {
    const src = readAgentSrc()
    const orchBlock = src.match(/orchestrator:\s*\{[\s\S]*?mode: "primary",\s*native: true,\s*\},/)
    expect(orchBlock).toBeTruthy()
    expect(orchBlock![0]).not.toMatch(/"git checkout/)
  })

  test("orchestrator bash allowlist does NOT contain 'git reset'", () => {
    const src = readAgentSrc()
    const orchBlock = src.match(/orchestrator:\s*\{[\s\S]*?mode: "primary",\s*native: true,\s*\},/)
    expect(orchBlock).toBeTruthy()
    expect(orchBlock![0]).not.toMatch(/"git reset/)
  })

  test("orchestrator bash allowlist does NOT contain 'git add'", () => {
    const src = readAgentSrc()
    const orchBlock = src.match(/orchestrator:\s*\{[\s\S]*?mode: "primary",\s*native: true,\s*\},/)
    expect(orchBlock).toBeTruthy()
    expect(orchBlock![0]).not.toMatch(/"git add/)
  })

  test("orchestrator bash allowlist does NOT contain 'git rm'", () => {
    const src = readAgentSrc()
    const orchBlock = src.match(/orchestrator:\s*\{[\s\S]*?mode: "primary",\s*native: true,\s*\},/)
    expect(orchBlock).toBeTruthy()
    expect(orchBlock![0]).not.toMatch(/"git rm/)
  })
})

// ---------------------------------------------------------------------------
// Pattern 5a — update_story_command permission shape
// ---------------------------------------------------------------------------

describe("Pattern 5a — update_story_command permission gating (agent.ts)", () => {
  test("plan agent has update_story_command: allow", () => {
    const src = readAgentSrc()
    // Extract the plan agent block (between plan: { and the next top-level agent key)
    const planBlock = src.match(/plan:\s*\{[\s\S]*?mode: "primary",\s*native: true,\s*\},/)
    expect(planBlock).toBeTruthy()
    // Agent.ts uses unquoted key form: update_story_command: "allow"
    expect(planBlock![0]).toMatch(/update_story_command:\s*"allow"/)
  })

  test("orchestrator does NOT have update_story_command: allow", () => {
    const src = readAgentSrc()
    const orchBlock = src.match(/orchestrator:\s*\{[\s\S]*?mode: "primary",\s*native: true,\s*\},/)
    expect(orchBlock).toBeTruthy()
    expect(orchBlock![0]).not.toMatch(/update_story_command:\s*"allow"/)
  })
})
