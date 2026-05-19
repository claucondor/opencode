import { describe, expect, test } from "bun:test"
import { VALID_FRAMEWORKS, SKILL_TO_FRAMEWORK_HINT, BrainFrameworkGuardPlugin } from "../../src/plugin/brain-framework-guard"
import { FRAMEWORK_VALUES } from "../../src/tool/brain"
import z from "zod"

// Re-derive Framework enum options from the exported tuple so we can
// cross-check without duplicating values here.
const FrameworkEnum = z.enum(FRAMEWORK_VALUES)

describe("plugin.brain-framework-guard / allowlist sync", () => {
  test("FRAMEWORK_VALUES matches Framework enum options", () => {
    expect([...FrameworkEnum.options]).toEqual([...FRAMEWORK_VALUES])
  })

  test("every Framework enum value is accepted by the plugin guard", () => {
    for (const fw of FRAMEWORK_VALUES) {
      expect(VALID_FRAMEWORKS.has(fw)).toBe(true)
    }
  })

  test("VALID_FRAMEWORKS has same size as FRAMEWORK_VALUES (no extras, no gaps)", () => {
    expect(VALID_FRAMEWORKS.size).toBe(FRAMEWORK_VALUES.length)
  })

  test("L2 production case: flow-evm is accepted", () => {
    expect(VALID_FRAMEWORKS.has("flow-evm")).toBe(true)
  })

  test("L2 production case: flow-defi is accepted (no harmful redirect)", () => {
    // flow-defi IS a valid framework — it must be accepted, not redirected
    expect(VALID_FRAMEWORKS.has("flow-defi")).toBe(true)
    // And it must NOT appear as a SKILL_TO_FRAMEWORK_HINT key (that was the harmful redirect)
    expect(Object.prototype.hasOwnProperty.call(SKILL_TO_FRAMEWORK_HINT, "flow-defi")).toBe(false)
  })

  test("flow-tokenomics is accepted (was previously redirected to cadence-economics)", () => {
    expect(VALID_FRAMEWORKS.has("flow-tokenomics")).toBe(true)
    expect(Object.prototype.hasOwnProperty.call(SKILL_TO_FRAMEWORK_HINT, "flow-tokenomics")).toBe(false)
  })

  test("cadence-testing is accepted (was previously redirected to cadence-cdc)", () => {
    expect(VALID_FRAMEWORKS.has("cadence-testing")).toBe(true)
    expect(Object.prototype.hasOwnProperty.call(SKILL_TO_FRAMEWORK_HINT, "cadence-testing")).toBe(false)
  })

  test("cadence-storage is accepted (was missing from old allowlist)", () => {
    expect(VALID_FRAMEWORKS.has("cadence-storage")).toBe(true)
  })

  test("flow-orchestration is accepted (was missing from old allowlist)", () => {
    expect(VALID_FRAMEWORKS.has("flow-orchestration")).toBe(true)
  })

  test("SKILL_TO_FRAMEWORK_HINT contains no key that is also a valid framework", () => {
    for (const key of Object.keys(SKILL_TO_FRAMEWORK_HINT)) {
      expect(VALID_FRAMEWORKS.has(key)).toBe(false)
    }
  })

  test("new hints flow-dev-setup and cadence-randomness are present", () => {
    expect(SKILL_TO_FRAMEWORK_HINT["flow-dev-setup"]).toBe("flow-cli")
    expect(SKILL_TO_FRAMEWORK_HINT["cadence-randomness"]).toBe("cadence-lang")
  })

  test("existing hint flow-react-sdk → fcl-react is preserved", () => {
    expect(SKILL_TO_FRAMEWORK_HINT["flow-react-sdk"]).toBe("fcl-react")
  })
})

// ---------------------------------------------------------------------------
// End-to-end: run the hook directly with a PluginInput-shaped object
// ---------------------------------------------------------------------------

// Minimal stub shapes matching what BrainFrameworkGuardPlugin reads at runtime.
// The Hooks type makes "tool.execute.before" optional; the plugin always
// defines it, so we narrow with NonNullable for parameter inference.
type BeforeHook = NonNullable<
  Awaited<ReturnType<typeof BrainFrameworkGuardPlugin>>["tool.execute.before"]
>

function makeInput(sessionID = "test-session") {
  return { sessionID, tool: "brain_propose" } as Parameters<BeforeHook>[0]
}

function makeOutput(framework: string | undefined) {
  return {
    args: framework !== undefined ? { framework } : {},
  } as Parameters<BeforeHook>[1]
}

async function runHook(framework: string | undefined) {
  const plugin = await BrainFrameworkGuardPlugin({} as never)
  const hook = plugin["tool.execute.before"]!
  return hook(makeInput(), makeOutput(framework))
}

describe("plugin.brain-framework-guard / hook behaviour", () => {
  test("L2 production: writer's Fp2 proposal with framework=flow-evm passes the guard", async () => {
    // This is the exact payload shape that triggered BRAIN_FRAMEWORK_REJECTED
    // in the zk-prop L2 production run.
    const proposal = {
      memory_type: "fix",
      framework: "flow-evm",
      situation: "Deploying Groth16 verifier on Flow EVM via Hardhat",
      action: "Swapped Fp2 elements in proof's pi_b before verifyProof",
      outcome: "Valid proof verified on-chain, 214056 CU gas",
      success: true,
      learnings: ["Swap each Fp2 element of pi_b for snarkjs 0.7.x verifier"],
    }
    // Must not throw — flow-evm is now in the allowlist
    await expect(runHook(proposal.framework)).resolves.toBeUndefined()
  })

  test("flow-defi proposal passes the guard (no harmful cadence-economics redirect)", async () => {
    await expect(runHook("flow-defi")).resolves.toBeUndefined()
  })

  test("flow-tokenomics proposal passes the guard", async () => {
    await expect(runHook("flow-tokenomics")).resolves.toBeUndefined()
  })

  test("cadence-testing proposal passes the guard", async () => {
    await expect(runHook("cadence-testing")).resolves.toBeUndefined()
  })

  test("genuinely invalid framework is rejected with BRAIN_FRAMEWORK_REJECTED", async () => {
    await expect(runHook("made-up-framework")).rejects.toThrow("BRAIN_FRAMEWORK_REJECTED")
  })

  test("missing framework (undefined) passes through — guard is lenient on absence", async () => {
    await expect(runHook(undefined)).resolves.toBeUndefined()
  })

  test("non-brain_propose tool call is ignored by the guard", async () => {
    const plugin = await BrainFrameworkGuardPlugin({} as never)
    const hook = plugin["tool.execute.before"]!
    const input = { sessionID: "test", tool: "brain_search" } as never
    const output = makeOutput("made-up-framework")
    // Should not throw even though framework is invalid, because tool !== brain_propose
    await expect(hook(input, output)).resolves.toBeUndefined()
  })

  test("skill-name hint appears in rejection message for known skill aliases", async () => {
    await expect(runHook("cadence-scaffold")).rejects.toThrow("cadence-lang")
  })
})
