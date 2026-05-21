import { test, expect, describe } from "bun:test"
import { readFileSync } from "fs"
import { join } from "path"

const ROOT = join(import.meta.dir, "../../../src/agent/prompt")

function read(rel: string) {
  return readFileSync(join(ROOT, rel), "utf8")
}

describe("security boundary structural tests", () => {
  const CONTRACT_WRITER_PROMPTS = [
    { name: "cadence-writer.txt", path: "flow/cadence-writer.txt" },
    { name: "evm-writer.txt", path: "flow/evm-writer.txt" },
  ]

  const ALL_WRITER_DEPLOY_PROMPTS = [
    { name: "cadence-writer.txt", path: "flow/cadence-writer.txt" },
    { name: "evm-writer.txt", path: "flow/evm-writer.txt" },
    { name: "cadence-deploy.txt", path: "flow/cadence-deploy.txt" },
    { name: "evm-deploy.txt", path: "flow/evm-deploy.txt" },
  ]

  // ── Fix 2: Security boundary in contract-writer prompts ───────────────────

  for (const { name, path } of CONTRACT_WRITER_PROMPTS) {
    test(`${name} contains "Security boundary — never add backdoor functions"`, () => {
      const content = read(path)
      expect(content).toContain("Security boundary — never add backdoor functions")
    })

    test(`${name} contains "The contract's public function surface IS its security boundary"`, () => {
      const content = read(path)
      expect(content).toContain("The contract's public function surface IS its security boundary")
    })

    test(`${name} contains the function-name regex /^(force|unsafe|admin|dev|mock|__test|backdoor)/i`, () => {
      const content = read(path)
      expect(content).toContain("/^(force|unsafe|admin|dev|mock|__test|backdoor)/i")
    })

    test(`${name} contains MANDATORY function-name pre-write check`, () => {
      const content = read(path)
      expect(content).toContain("Function-name pre-write check (MANDATORY)")
    })

    test(`${name} describes three legitimate bypass paths`, () => {
      const content = read(path)
      expect(content).toContain("Refactor the test")
      expect(content).toContain("Skip the scenario")
      expect(content).toContain("Mock the upstream contract")
    })

    test(`${name} requires the question tool gate before backdoor functions`, () => {
      const content = read(path)
      expect(content).toContain("STOP and call the `question` tool")
    })
  }

  // ── Fix 2: planner-side companion in plan.txt ─────────────────────────────

  test("plan.txt contains Security boundary — planner-side awareness", () => {
    const content = read("plan.txt")
    expect(content).toContain("Security boundary — planner-side awareness")
  })

  test("plan.txt planner security section references the writer question gate", () => {
    const content = read("plan.txt")
    expect(content).toContain("/^(force|unsafe|admin|dev|mock|__test|backdoor)/i")
  })

  test("plan.txt planner security section describes first-line vs last-line gate", () => {
    const content = read("plan.txt")
    expect(content).toContain("first-line gate")
    expect(content).toContain("last-line gate")
  })

  // ── Fix 3: 3-strikes rabbit-hole guard in all four prompts ───────────────

  for (const { name, path } of ALL_WRITER_DEPLOY_PROMPTS) {
    test(`${name} contains "3-strikes rabbit-hole guard"`, () => {
      const content = read(path)
      expect(content).toContain("3-strikes rabbit-hole guard")
    })

    test(`${name} contains NEEDS_OPERATOR_DECISION block name`, () => {
      const content = read(path)
      expect(content).toContain("NEEDS_OPERATOR_DECISION")
    })

    test(`${name} documents the three required approaches fields`, () => {
      const content = read(path)
      expect(content).toContain("Approaches attempted:")
      expect(content).toContain("Exact error text:")
      expect(content).toContain("Best hypothesis for root cause:")
    })

    test(`${name} instructs team_wait after NEEDS_OPERATOR_DECISION`, () => {
      const content = read(path)
      expect(content).toContain("team_wait")
    })

    test(`${name} explains the three-failures principle`, () => {
      const content = read(path)
      expect(content).toContain("three failures means")
    })
  }
})
