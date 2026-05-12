import { describe, expect, test } from "bun:test"
import { isPathAllowed } from "../../src/plugin/bash-scope"

const WORKTREE = "/home/oydual3/event-tickets"
const SKILL_DIRS = ["/home/oydual3/.claude/skills/flow-dev"]

describe("plugin.bash-scope / isPathAllowed", () => {
  describe("Cadence storage namespaces (regression: blocked audit agent)", () => {
    test("/storage/flowTokenVault → allowed", () => {
      expect(isPathAllowed("/storage/flowTokenVault", WORKTREE, SKILL_DIRS)).toBe(true)
    })

    test("/public/flowTokenReceiver → allowed", () => {
      expect(isPathAllowed("/public/flowTokenReceiver", WORKTREE, SKILL_DIRS)).toBe(true)
    })

    test("/private/somePath → allowed", () => {
      expect(isPathAllowed("/private/somePath", WORKTREE, SKILL_DIRS)).toBe(true)
    })

    test("/storage/ (the namespace root with trailing slash) → allowed", () => {
      expect(isPathAllowed("/storage/", WORKTREE, SKILL_DIRS)).toBe(true)
    })

    test("/storage (bare namespace, no trailing slash) → still blocked (not in whitelist form)", () => {
      // Whitelist is prefix-based with trailing slash; bare "/storage" should
      // not match it. It also doesn't match any blacklist prefix, so falls
      // through to deny-default. This is fine — Cadence paths always include
      // an identifier after the namespace.
      expect(isPathAllowed("/storage", WORKTREE, SKILL_DIRS)).toBe(false)
    })
  })

  describe("filesystem blacklist still enforced", () => {
    test("/etc/passwd → blocked", () => {
      expect(isPathAllowed("/etc/passwd", WORKTREE, SKILL_DIRS)).toBe(false)
    })

    test("/home/oydual3/other-project/secrets → blocked (cross-worktree)", () => {
      expect(isPathAllowed("/home/oydual3/other-project/secrets", WORKTREE, SKILL_DIRS)).toBe(false)
    })

    test("/var/log/syslog → blocked", () => {
      expect(isPathAllowed("/var/log/syslog", WORKTREE, SKILL_DIRS)).toBe(false)
    })

    test("/root/.ssh/id_rsa → blocked", () => {
      expect(isPathAllowed("/root/.ssh/id_rsa", WORKTREE, SKILL_DIRS)).toBe(false)
    })
  })

  describe("worktree and skill paths unchanged", () => {
    test("worktree root → allowed", () => {
      expect(isPathAllowed(WORKTREE, WORKTREE, SKILL_DIRS)).toBe(true)
    })

    test("worktree-internal path → allowed", () => {
      expect(isPathAllowed(`${WORKTREE}/cadence/contracts/Foo.cdc`, WORKTREE, SKILL_DIRS)).toBe(true)
    })

    test("skill directory path → allowed", () => {
      expect(isPathAllowed(`${SKILL_DIRS[0]}/reference.md`, WORKTREE, SKILL_DIRS)).toBe(true)
    })

    test("relative path → allowed (no absolute prefix)", () => {
      expect(isPathAllowed("cadence/contracts/Foo.cdc", WORKTREE, SKILL_DIRS)).toBe(true)
    })

    test("~ home shortcut → blocked", () => {
      expect(isPathAllowed("~/secrets", WORKTREE, SKILL_DIRS)).toBe(false)
    })

    test("parent-traversal escaping worktree → blocked", () => {
      expect(isPathAllowed("../other-project/secrets", WORKTREE, SKILL_DIRS)).toBe(false)
    })

    test("parent-traversal staying inside worktree → allowed", () => {
      expect(isPathAllowed("./cadence/../cadence/Foo.cdc", WORKTREE, SKILL_DIRS)).toBe(true)
    })
  })

  describe("whitelist precedence ordering", () => {
    test("whitelist check runs before blacklist (no path collisions today, but verify the contract)", () => {
      // /storage/ is in the whitelist and not in the blacklist, so it should
      // be allowed. This test pins the ordering so a future blacklist entry
      // that overlaps with /storage|/public|/private would not silently
      // re-break the audit agent.
      expect(isPathAllowed("/storage/anything/at/all.cdc", WORKTREE, SKILL_DIRS)).toBe(true)
      expect(isPathAllowed("/public/anything", WORKTREE, SKILL_DIRS)).toBe(true)
      expect(isPathAllowed("/private/anything", WORKTREE, SKILL_DIRS)).toBe(true)
    })
  })
})
