/**
 * Story file ownership parser tests.
 *
 * Covers `parseStoryFileOwnership` from `src/team/index.ts`:
 *   1. Legacy `## Output files` → all paths go to Owns
 *   2. New three-section schema (`## Owns` / `## Extends` / `## Reads`)
 *   3. Mixed (path in both Owns and Extends) → Owns wins
 *   4. Empty / no headings → empty result
 *   5. Backticks + parenthetical annotations → normalized correctly
 *
 * No model calls — all assertions deterministic.
 */
import { describe, expect, test } from "bun:test"
import { parseStoryFileOwnership } from "../src/team"
import { validateStoryOwnershipRules } from "../src/plugin/story-validator"

describe("parseStoryFileOwnership: legacy `## Output files`", () => {
  test("treats every entry as Owns when only the legacy section is present", () => {
    const story = `
# T01 — example

## Output files
- cadence/contracts/A.cdc
- cadence/transactions/setup_a.cdc

## Verification
Command: flow test
`
    const out = parseStoryFileOwnership(story)
    expect(out.owns).toEqual(["cadence/contracts/A.cdc", "cadence/transactions/setup_a.cdc"])
    expect(out.extends).toEqual([])
    expect(out.reads).toEqual([])
  })

  test("legacy parser ignores `not-applicable` and placeholder dashes", () => {
    const story = `
## Output files
- not-applicable
- —

## Verification
Command: true
`
    const out = parseStoryFileOwnership(story)
    expect(out.owns).toEqual([])
    expect(out.extends).toEqual([])
    expect(out.reads).toEqual([])
  })
})

describe("parseStoryFileOwnership: new three-section schema", () => {
  test("parses each section into the matching bucket", () => {
    const story = `
# T05 — writer

## Owns
- cadence/contracts/RateLimitVault.cdc

## Extends
- cadence/tests/rate_limit_vault_test.cdc

## Reads
- flow.json
- cadence/contracts/RandomConsumer.cdc

## Verification
Command: flow test
`
    const out = parseStoryFileOwnership(story)
    expect(out.owns).toEqual(["cadence/contracts/RateLimitVault.cdc"])
    expect(out.extends).toEqual(["cadence/tests/rate_limit_vault_test.cdc"])
    expect(out.reads).toEqual(["flow.json", "cadence/contracts/RandomConsumer.cdc"])
  })

  test("works with only Owns present", () => {
    const story = `
## Owns
- cadence/scripts/get_balance.cdc

## Verification
Command: flow test
`
    const out = parseStoryFileOwnership(story)
    expect(out.owns).toEqual(["cadence/scripts/get_balance.cdc"])
    expect(out.extends).toEqual([])
    expect(out.reads).toEqual([])
  })

  test("works with only Extends present (no Owns at all)", () => {
    const story = `
## Extends
- cadence/tests/audit_fix_test.cdc

## Verification
Command: flow test
`
    const out = parseStoryFileOwnership(story)
    expect(out.owns).toEqual([])
    expect(out.extends).toEqual(["cadence/tests/audit_fix_test.cdc"])
    expect(out.reads).toEqual([])
  })

  test("new-schema parser does NOT fall through to legacy Output files when any new section exists", () => {
    // If even one of Owns/Extends/Reads exists, the legacy section is
    // ignored — it would otherwise duplicate paths into Owns.
    const story = `
## Owns
- cadence/contracts/X.cdc

## Output files
- cadence/contracts/SHOULD_NOT_APPEAR.cdc

## Verification
Command: flow test
`
    const out = parseStoryFileOwnership(story)
    expect(out.owns).toEqual(["cadence/contracts/X.cdc"])
    expect(out.extends).toEqual([])
    expect(out.reads).toEqual([])
  })
})

describe("parseStoryFileOwnership: dedup precedence", () => {
  test("Owns wins when a path appears in both Owns and Extends", () => {
    const story = `
## Owns
- cadence/contracts/Dup.cdc

## Extends
- cadence/contracts/Dup.cdc

## Verification
Command: flow test
`
    const out = parseStoryFileOwnership(story)
    expect(out.owns).toEqual(["cadence/contracts/Dup.cdc"])
    expect(out.extends).toEqual([])
    expect(out.reads).toEqual([])
  })

  test("Extends wins over Reads when a path is in both", () => {
    const story = `
## Extends
- cadence/tests/shared_test.cdc

## Reads
- cadence/tests/shared_test.cdc

## Verification
Command: flow test
`
    const out = parseStoryFileOwnership(story)
    expect(out.owns).toEqual([])
    expect(out.extends).toEqual(["cadence/tests/shared_test.cdc"])
    expect(out.reads).toEqual([])
  })

  test("Owns wins even when the same path is in all three sections", () => {
    const story = `
## Owns
- flow.json

## Extends
- flow.json

## Reads
- flow.json
`
    const out = parseStoryFileOwnership(story)
    expect(out.owns).toEqual(["flow.json"])
    expect(out.extends).toEqual([])
    expect(out.reads).toEqual([])
  })
})

describe("parseStoryFileOwnership: empty / no headings", () => {
  test("returns empty result when no relevant headings exist", () => {
    const story = `
# T99 — no file footprint

## Notes
Just prose, no file declarations.
`
    const out = parseStoryFileOwnership(story)
    expect(out.owns).toEqual([])
    expect(out.extends).toEqual([])
    expect(out.reads).toEqual([])
  })

  test("returns empty result for the empty string", () => {
    const out = parseStoryFileOwnership("")
    expect(out.owns).toEqual([])
    expect(out.extends).toEqual([])
    expect(out.reads).toEqual([])
  })

  test("returns empty result when the section is present but contains no bullets", () => {
    const story = `
## Owns

## Verification
Command: true
`
    const out = parseStoryFileOwnership(story)
    expect(out.owns).toEqual([])
    expect(out.extends).toEqual([])
    expect(out.reads).toEqual([])
  })
})

describe("parseStoryFileOwnership: normalization", () => {
  test("strips backticks around paths", () => {
    const story = `
## Owns
- \`cadence/contracts/Quoted.cdc\`
`
    const out = parseStoryFileOwnership(story)
    expect(out.owns).toEqual(["cadence/contracts/Quoted.cdc"])
  })

  test("strips trailing parenthetical annotations", () => {
    const story = `
## Owns
- cadence/contracts/Annotated.cdc (new contract for rate-limit vault)
`
    const out = parseStoryFileOwnership(story)
    expect(out.owns).toEqual(["cadence/contracts/Annotated.cdc"])
  })

  test("strips both backticks and parenthetical annotations together", () => {
    const story = `
## Owns
- \`cadence/contracts/BothForms.cdc\` (updated with rarity field)

## Extends
- \`cadence/tests/both_forms_test.cdc\` (added new setup call)
`
    const out = parseStoryFileOwnership(story)
    expect(out.owns).toEqual(["cadence/contracts/BothForms.cdc"])
    expect(out.extends).toEqual(["cadence/tests/both_forms_test.cdc"])
  })

  test("handles plain bullets without quoting or annotation", () => {
    const story = `
## Owns
- cadence/contracts/Plain.cdc
- cadence/contracts/Sub/Plain2.cdc
`
    const out = parseStoryFileOwnership(story)
    expect(out.owns).toEqual(["cadence/contracts/Plain.cdc", "cadence/contracts/Sub/Plain2.cdc"])
  })

  test("works with `*` bullets as well as `-` bullets", () => {
    const story = `
## Owns
* cadence/contracts/Starred.cdc
- cadence/contracts/Dashed.cdc
`
    const out = parseStoryFileOwnership(story)
    expect(out.owns).toEqual(["cadence/contracts/Starred.cdc", "cadence/contracts/Dashed.cdc"])
  })
})

describe("validateStoryOwnershipRules: Rule 1 — Owns contract requires flow.json in Extends", () => {
  test("valid: contract in Owns + flow.json in Extends", () => {
    const story = `
## Owns
- cadence/contracts/Crowdfunding.cdc
## Extends
- flow.json
## Reads
- cadence/contracts/RandomConsumer.cdc
`
    expect(validateStoryOwnershipRules(story)).toEqual([])
  })

  test("invalid: contract in Owns but NO flow.json anywhere", () => {
    const story = `
## Owns
- cadence/contracts/Crowdfunding.cdc
## Reads
- cadence/contracts/RandomConsumer.cdc
`
    const errors = validateStoryOwnershipRules(story)
    expect(errors.length).toBeGreaterThan(0)
    expect(errors.some((e) => e.includes("Owns a new contract") && e.includes("flow.json"))).toBe(true)
  })

  test("invalid: contract in Owns + flow.json in Reads (Reads does not count)", () => {
    const story = `
## Owns
- cadence/contracts/Crowdfunding.cdc
## Reads
- flow.json
`
    const errors = validateStoryOwnershipRules(story)
    expect(errors.length).toBeGreaterThan(0)
    expect(errors.some((e) => e.includes("Owns a new contract") && e.includes("flow.json"))).toBe(true)
  })

  test("valid: no Owns, just Extends — Rule 1 does not apply (no contract created)", () => {
    const story = `
## Extends
- cadence/contracts/Crowdfunding.cdc
## Reads
- flow.json
`
    expect(validateStoryOwnershipRules(story)).toEqual([])
  })
})

describe("validateStoryOwnershipRules: Rule 2 — no placeholder literals as paths", () => {
  test("invalid: literal `not-applicable` in Extends", () => {
    const story = `
## Owns
- cadence/transactions/contribute.cdc
## Extends
- not-applicable
`
    const errors = validateStoryOwnershipRules(story)
    expect(errors.length).toBeGreaterThan(0)
    expect(errors.some((e) => e.includes("Extends") && e.includes("not-applicable"))).toBe(true)
  })

  test("invalid: literal `none` in Reads", () => {
    const story = `
## Owns
- cadence/scripts/get_balance.cdc
## Reads
- none
`
    const errors = validateStoryOwnershipRules(story)
    expect(errors.length).toBeGreaterThan(0)
    expect(errors.some((e) => e.includes("Reads") && e.includes("none"))).toBe(true)
  })

  test("valid: empty Extends section (no bullets at all)", () => {
    const story = `
## Owns
- cadence/transactions/contribute.cdc
## Extends

## Reads
- cadence/contracts/Crowdfunding.cdc
`
    expect(validateStoryOwnershipRules(story)).toEqual([])
  })
})
