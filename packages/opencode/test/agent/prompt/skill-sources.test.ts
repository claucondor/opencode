import { test, expect, describe } from "bun:test"
import { readFileSync } from "fs"
import { join } from "path"

const AGENTS_MD = join(import.meta.dir, "../../../../../AGENTS.md")

function read() {
  return readFileSync(AGENTS_MD, "utf8")
}

describe("AGENTS.md skill sources documentation", () => {
  test("AGENTS.md contains flow-ai-tools submodule name", () => {
    expect(read()).toContain("flow-ai-tools")
  })

  test("AGENTS.md contains openjanus-ai-tools submodule name", () => {
    expect(read()).toContain("openjanus-ai-tools")
  })

  test("AGENTS.md contains Skill sources section heading", () => {
    expect(read()).toContain("## Skill sources")
  })

  test("AGENTS.md contains the bump-pattern command", () => {
    const content = read()
    expect(content).toContain("git checkout <new-tag-or-sha>")
    expect(content).toContain("git add <submodule-name>")
  })

  test("AGENTS.md contains bump-pattern commit message template", () => {
    expect(read()).toContain("chore(<submodule-name>): bump submodule to <new>")
  })

  test("AGENTS.md table lists both submodules with their pinned versions", () => {
    const content = read()
    expect(content).toContain("d807bb6")
    expect(content).toContain("v0.1.0")
  })
})
