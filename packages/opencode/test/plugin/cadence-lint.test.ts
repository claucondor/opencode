import { describe, expect, test } from "bun:test"
import { classifyLintOutput } from "../../src/plugin/cadence-lint"

describe("plugin.cadence-lint / classifyLintOutput", () => {
  test("clean output with exit 0 → passed, no hint suffix", () => {
    const result = classifyLintOutput("", 0)
    expect(result.kind).toBe("passed")
    if (result.kind === "passed") {
      expect(result.message).toContain("passed")
      expect(result.message).not.toContain("non-blocking")
    }
  })

  test("only hints with non-zero exit → passed with hint count suffix", () => {
    const combined = [
      "cadence/tests/X.cdc:157:89: unnecessary-cast-hint: static cast is redundant",
      "cadence/tests/X.cdc:165:17: replacement-hint: string concatenation can be replaced with string template",
      "cadence/tests/X.cdc:170:5: hint: deprecated builtin",
    ].join("\n")
    const result = classifyLintOutput(combined, 1)
    expect(result.kind).toBe("passed")
    if (result.kind === "passed") {
      expect(result.message).toContain("passed (3 non-blocking style hints)")
    }
  })

  test("single hint uses singular suffix", () => {
    const combined = "cadence/tests/X.cdc:1:1: unnecessary-cast-hint: redundant"
    const result = classifyLintOutput(combined, 1)
    expect(result.kind).toBe("passed")
    if (result.kind === "passed") {
      expect(result.message).toContain("1 non-blocking style hint)")
      expect(result.message).not.toContain("hints)")
    }
  })

  test("one semantic error, zero hints → failed with error line, no hint suffix", () => {
    const combined = "cadence/tests/X.cdc:179:29: semantic-error: missing argument label: `name:`"
    const result = classifyLintOutput(combined, 1)
    expect(result.kind).toBe("failed")
    if (result.kind === "failed") {
      expect(result.message).toContain("semantic-error: missing argument label")
      expect(result.message).not.toContain("style hint")
      expect(result.message).not.toContain("suppressed")
    }
  })

  test("multiple semantic errors with many hints → only errors shown, hint count summarized", () => {
    const errors = [
      "cadence/tests/X.cdc:179:29: semantic-error: missing argument label: `name:`",
      "cadence/tests/X.cdc:208:14: semantic-error: missing argument label: `name:`",
      "cadence/tests/X.cdc:246:9: semantic-error: missing argument label: `name:`",
    ]
    const hints = [
      "cadence/tests/X.cdc:157:89: unnecessary-cast-hint: static cast is redundant",
      "cadence/tests/X.cdc:165:17: replacement-hint: string concatenation can be replaced with string template",
      "cadence/tests/X.cdc:179:69: unnecessary-cast-hint: static cast is redundant",
      "cadence/tests/X.cdc:200:1: hint: deprecated builtin",
    ]
    const combined = [...errors, ...hints].join("\n")
    const result = classifyLintOutput(combined, 1)
    expect(result.kind).toBe("failed")
    if (result.kind === "failed") {
      for (const err of errors) {
        expect(result.message).toContain(err)
      }
      // No hint lines should leak into the failure message
      for (const hint of hints) {
        expect(result.message).not.toContain(hint)
      }
      expect(result.message).toContain("4 style hints suppressed — non-blocking")
    }
  })

  test("31 semantic errors → show 30 + overflow suffix", () => {
    const errors = Array.from(
      { length: 31 },
      (_, i) => `cadence/tests/X.cdc:${i + 1}:1: semantic-error: missing argument label: \`name:\``,
    )
    const combined = errors.join("\n")
    const result = classifyLintOutput(combined, 1)
    expect(result.kind).toBe("failed")
    if (result.kind === "failed") {
      // First 30 errors appear
      for (let i = 0; i < 30; i++) {
        expect(result.message).toContain(`cadence/tests/X.cdc:${i + 1}:1:`)
      }
      // 31st should NOT appear inline (only via the overflow marker)
      expect(result.message).not.toContain("cadence/tests/X.cdc:31:1:")
      expect(result.message).toContain("... (1 more error)")
    }
  })

  test("31 semantic errors + hints → both overflow and hint summary present", () => {
    const errors = Array.from(
      { length: 35 },
      (_, i) => `cadence/tests/X.cdc:${i + 1}:1: semantic-error: undefined type`,
    )
    const hints = ["cadence/tests/X.cdc:200:1: unnecessary-cast-hint: redundant"]
    const combined = [...errors, ...hints].join("\n")
    const result = classifyLintOutput(combined, 1)
    expect(result.kind).toBe("failed")
    if (result.kind === "failed") {
      expect(result.message).toContain("... (5 more errors)")
      expect(result.message).toContain("1 style hint suppressed — non-blocking")
    }
  })

  test("mixed hint variants (hint, replacement-hint, unnecessary-cast-hint) all counted", () => {
    const combined = [
      "cadence/tests/X.cdc:1:1: hint: foo",
      "cadence/tests/X.cdc:2:1: replacement-hint: bar",
      "cadence/tests/X.cdc:3:1: unnecessary-cast-hint: baz",
      "cadence/tests/X.cdc:4:1: deprecated-hint: qux",
    ].join("\n")
    const result = classifyLintOutput(combined, 1)
    expect(result.kind).toBe("passed")
    if (result.kind === "passed") {
      expect(result.message).toContain("(4 non-blocking style hints)")
    }
  })

  test("semantic-error line is not double-counted as a hint", () => {
    // Defensive: `semantic-error:` contains no `hint` token, but verify the
    // HINT_RE does not match it by accident, even if the line also contains
    // the word "hint" in the error message body.
    const combined = "cadence/tests/X.cdc:1:1: semantic-error: type mismatch (no hint available)"
    const result = classifyLintOutput(combined, 1)
    expect(result.kind).toBe("failed")
    if (result.kind === "failed") {
      // Should not report "style hint suppressed" because there is no hint line
      expect(result.message).not.toContain("suppressed")
    }
  })
})
