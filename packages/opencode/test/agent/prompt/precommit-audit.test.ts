import { test, expect, describe } from "bun:test"
import { readFileSync } from "fs"
import { join } from "path"

const ROOT = join(import.meta.dir, "../../../src/agent/prompt")

function read(rel: string) {
  return readFileSync(join(ROOT, rel), "utf8")
}

const DEPLOYER_PROMPTS = [
  "flow/cadence-deploy.txt",
  "flow/evm-deploy.txt",
] as const

const WRITER_PROMPTS = [
  "flow/cadence-writer.txt",
  "flow/evm-writer.txt",
] as const

// ── Deployer prompts must contain the pre-commit audit ────────────────────────

describe("deployer prompts contain Pre-commit audit (MANDATORY)", () => {
  for (const promptPath of DEPLOYER_PROMPTS) {
    test(`${promptPath} contains Pre-commit audit (MANDATORY) heading`, () => {
      const content = read(promptPath)
      expect(content).toContain("Pre-commit audit (MANDATORY)")
    })

    test(`${promptPath} contains DO NOT use git add -A`, () => {
      const content = read(promptPath)
      expect(content).toContain("DO NOT use `git add -A`")
    })

    test(`${promptPath} contains git ls-files --ignored --others --exclude-standard`, () => {
      const content = read(promptPath)
      expect(content).toContain("git ls-files --ignored --others --exclude-standard")
    })

    test(`${promptPath} contains 500 lines added heuristic`, () => {
      const content = read(promptPath)
      expect(content).toContain("500 lines added")
    })

    test(`${promptPath} contains 71 MB L2 production anchor`, () => {
      const content = read(promptPath)
      expect(content).toContain("71 MB")
    })

    test(`${promptPath} contains .evm-gateway-db reference`, () => {
      const content = read(promptPath)
      expect(content).toContain(".evm-gateway-db")
    })

    test(`${promptPath} contains staged file Owns/Extends cross-reference check`, () => {
      const content = read(promptPath)
      expect(content).toContain("## Owns")
      expect(content).toContain("## Extends")
    })

    test(`${promptPath} contains specific-path staging directive`, () => {
      const content = read(promptPath)
      expect(content).toContain("specific-path staging")
    })
  }
})

// ── Writer prompts must NOT contain the pre-commit audit ─────────────────────

describe("writer prompts do NOT contain Pre-commit audit (MANDATORY)", () => {
  for (const promptPath of WRITER_PROMPTS) {
    test(`${promptPath} does NOT contain Pre-commit audit (MANDATORY)`, () => {
      const content = read(promptPath)
      expect(content).not.toContain("Pre-commit audit (MANDATORY)")
    })
  }
})
