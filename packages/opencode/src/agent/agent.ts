import { Config } from "../config/config"
import z from "zod"
import { Provider } from "../provider/provider"
import { generateObject, streamObject, type ModelMessage } from "ai"
import { SystemPrompt } from "../session/system"
import { Instance } from "../project/instance"
import { Truncate } from "../tool/truncation"
import { Auth } from "../auth"
import { ProviderTransform } from "../provider/transform"

import PROMPT_GENERATE from "./generate.txt"
import PROMPT_BUILD from "./prompt/build.txt"
import PROMPT_COMPACTION from "./prompt/compaction.txt"
import PROMPT_EXPLORE from "./prompt/explore.txt"
import PROMPT_GENERAL from "./prompt/general.txt"
import PROMPT_ORCHESTRATOR from "./prompt/orchestrator.txt"
import PROMPT_PLAN from "./prompt/plan.txt"
import PROMPT_SUMMARY from "./prompt/summary.txt"
import PROMPT_TITLE from "./prompt/title.txt"
import PROMPT_FLOW_TEAM_PROTOCOL from "./prompt/flow/_shared/team-protocol.txt"
import PROMPT_FLOW_SELF_VERIFICATION from "./prompt/flow/_shared/self-verification.txt"
import PROMPT_FLOW_HALT_ON_IMPOSSIBILITY from "./prompt/flow/_shared/halt-on-impossibility.txt"
import PROMPT_FLOW_CLEANUP_BEFORE_DONE from "./prompt/flow/_shared/cleanup-before-done.txt"
import PROMPT_FLOW_CADENCE_DEPLOY from "./prompt/flow/cadence-deploy.txt"
import PROMPT_FLOW_CROSS_VM_BRIDGE from "./prompt/flow/cross-vm-bridge.txt"
import PROMPT_FLOW_CU_PROFILER from "./prompt/flow/cu-profiler.txt"
import PROMPT_FLOW_ECONOMIC_DESIGNER from "./prompt/flow/economic-designer.txt"
import PROMPT_FLOW_FRONTEND_DEV from "./prompt/flow/frontend-dev.txt"
import PROMPT_FLOW_SECURITY_AUDITOR from "./prompt/flow/security-auditor.txt"
import PROMPT_FLOW_RED_TEAM_AUDITOR from "./prompt/flow/red-team-auditor.txt"
import PROMPT_FLOW_STORAGE_ARCHITECT from "./prompt/flow/storage-architect.txt"
import PROMPT_FLOW_TEST_ARCHITECT from "./prompt/flow/test-architect.txt"
import PROMPT_FLOW_CADENCE_WRITER from "./prompt/flow/cadence-writer.txt"
import PROMPT_FLOW_WORKSPACE_SETUP from "./prompt/flow/workspace-setup.txt"
import PROMPT_FLOW_ECONOMIC_EXPLORER from "./prompt/flow/economic-explorer.txt"
import PROMPT_FLOW_STORAGE_EXPLORER from "./prompt/flow/storage-explorer.txt"
import PROMPT_FLOW_CU_EXPLORER from "./prompt/flow/cu-explorer.txt"
import PROMPT_FLOW_CROSS_VM_EXPLORER from "./prompt/flow/cross-vm-explorer.txt"
import PROMPT_FLOW_CODEBASE_EXPLORER from "./prompt/flow/codebase-explorer.txt"
import PROMPT_FLOW_SECURITY_PRE_REVIEW from "./prompt/flow/security-pre-review.txt"
import PROMPT_FLOW_EVM_WRITER from "./prompt/flow/evm-writer.txt"
import PROMPT_FLOW_EVM_DEPLOY from "./prompt/flow/evm-deploy.txt"
import PROMPT_FLOW_OPENJANUS_APP_BUILDER from "./prompt/flow/openjanus-app-builder.txt"
import { PermissionNext } from "@/permission/next"
import { mergeDeep, pipe, sortBy, values } from "remeda"
import { Global } from "@/global"
import path from "path"
import { Plugin } from "@/plugin"
import { Skill } from "../skill"

export namespace Agent {
  export const Info = z
    .object({
      name: z.string(),
      description: z.string().optional(),
      mode: z.enum(["subagent", "primary", "all"]),
      native: z.boolean().optional(),
      hidden: z.boolean().optional(),
      topP: z.number().optional(),
      temperature: z.number().optional(),
      color: z.string().optional(),
      permission: PermissionNext.Ruleset,
      model: z
        .object({
          modelID: z.string(),
          providerID: z.string(),
        })
        .optional(),
      variant: z.string().optional(),
      prompt: z.string().optional(),
      options: z.record(z.string(), z.any()),
      steps: z.number().int().positive().optional(),
    })
    .meta({
      ref: "Agent",
    })
  export type Info = z.infer<typeof Info>

  const state = Instance.state(async () => {
    const cfg = await Config.get()

    const skillDirs = await Skill.dirs()
    const defaults = PermissionNext.fromConfig({
      "*": "allow",
      doom_loop: "ask",
      external_directory: {
        "*": "ask",
        [Truncate.GLOB]: "allow",
        ...Object.fromEntries(skillDirs.map((dir) => [path.join(dir, "*"), "allow"])),
      },
      question: "deny",
      plan_enter: "deny",
      plan_exit: "deny",
      // mirrors github.com/github/gitignore Node.gitignore pattern for .env files
      read: {
        "*": "allow",
        "*.env": "ask",
        "*.env.*": "ask",
        "*.env.example": "allow",
      },
    })
    const user = PermissionNext.fromConfig(cfg.permission ?? {})

    const result: Record<string, Info> = {
      build: {
        name: "build",
        description: "The default agent. Executes tools based on configured permissions.",
        prompt: PROMPT_BUILD,
        options: {},
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            question: "allow",
            plan_enter: "allow",
            // build can act as a lead when manually run in team mode; allow
            // grants so the user can honour [NEED-FILE] requests in-flight.
            team_grant_edit: "allow",
          }),
          user,
        ),
        mode: "primary",
        native: true,
      },
      plan: {
        name: "plan",
        description: "Plan mode. Disallows all edit tools.",
        prompt: PROMPT_PLAN,
        model: { providerID: "opencode-go", modelID: "qwen3.5-plus" },
        options: {},
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            question: "allow",
            plan_exit: "allow",
            plan_archive: "allow",
            // update_story_command: single authorized path to rewrite a Command:
            // line under ## Verification after lock capture. Planner validates the
            // COMMAND_REWRITE_NEEDED proposal before calling this. All other agents
            // rely on the default-deny (no entry here = deny for every other role).
            update_story_command: "allow",
            external_directory: {
              [path.join(Global.Path.data, "plans", "*")]: "allow",
            },
            edit: {
              "*": "deny",
              [path.join(".opencode", "plans", "*.md")]: "allow",
              [path.join(".opencode", "plans", "stories", "*.md")]: "allow",
              [path.relative(Instance.worktree, path.join(Global.Path.data, "plans", "*.md"))]: "allow",
            },
            write: {
              "*": "deny",
              [path.join(".opencode", "plans", "*.md")]: "allow",
              [path.join(".opencode", "plans", "stories", "*.md")]: "allow",
              [path.relative(Instance.worktree, path.join(Global.Path.data, "plans", "*.md"))]: "allow",
            },
            // Per-target task allowlist. The planner uses subagents only for
            // read-only exploration / pre-review. Other subagents (writers,
            // deployers) are not relevant in plan mode and are denied to keep
            // the agent menu focused. Orchestrator handles writer spawning.
            task: {
              "*": "deny",
              "flow-codebase-explorer": "allow",
              "flow-economic-explorer": "allow",
              "flow-storage-explorer": "allow",
              "flow-cu-explorer": "allow",
              "flow-cross-vm-explorer": "allow",
              "flow-security-pre-review": "allow",
              explore: "allow",
              general: "allow",
            },
          }),
          user,
        ),
        mode: "primary",
        native: true,
      },
      general: {
        name: "general",
        description: `General-purpose agent for researching complex questions and executing multi-step tasks across the full Flow stack (contracts, frontend, backend). Use this agent to execute multiple units of work in parallel.`,
        prompt: PROMPT_GENERAL,
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            todoread: "deny",
            todowrite: "deny",
          }),
          user,
        ),
        options: {},
        mode: "subagent",
        native: true,
      },
      orchestrator: {
        name: "orchestrator",
        description: "Multi-agent orchestrator. Takes any task and builds a team to execute it. Never works alone — always delegates to specialized teammates and coordinates their results.",
        prompt: PROMPT_ORCHESTRATOR,
        model: { providerID: "opencode-go", modelID: "qwen3.5-plus" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            // Write tools — orchestrator coordinates, never implements source
            // files. Narrow allow for plan + story files so the orchestrator
            // can write/update PLAN.md and stories when no planner ran.
            // Note: .verification-locks/ is intentionally NOT in write/edit —
            // update_plan writes lock files via direct fs calls that bypass the
            // permission system entirely. Any agent attempt to write lock files
            // via Write/Edit is a protocol violation and must be hard-blocked.
            write: {
              "*": "deny",
              [path.join(".opencode", "plans", "PLAN.md")]: "allow",
              [path.join(".opencode", "plans", "stories", "*.md")]: "allow",
              [path.join(".opencode", "plans", "archive", "**")]: "allow",
              [path.join(".opencode", "TEAM_WORKSPACE.md")]: "allow",
              // Project-root config files. These are NOT source code — they are
              // configuration the orchestrator legitimately needs to mutate during
              // iteration (e.g. registering a new contract in flow.json before
              // `flow project deploy`, adding a dev dep to package.json, polishing
              // README for the final commit). Source code (*.cdc, *.sol, frontend/
              // *.ts) stays denied at the "*": "deny" floor — writers and the EVM
              // writer handle those via their own narrower allowlists.
              "flow.json": "allow",
              ".gitignore": "allow",
              "hardhat.config.ts": "allow",
              "hardhat.config.js": "allow",
              "package.json": "allow",
              "README.md": "allow",
            },
            edit: {
              "*": "deny",
              [path.join(".opencode", "plans", "PLAN.md")]: "allow",
              [path.join(".opencode", "plans", "stories", "*.md")]: "allow",
              [path.join(".opencode", "plans", "archive", "**")]: "allow",
              [path.join(".opencode", "TEAM_WORKSPACE.md")]: "allow",
              // Project-root config files. These are NOT source code — they are
              // configuration the orchestrator legitimately needs to mutate during
              // iteration (e.g. registering a new contract in flow.json before
              // `flow project deploy`, adding a dev dep to package.json, polishing
              // README for the final commit). Source code (*.cdc, *.sol, frontend/
              // *.ts) stays denied at the "*": "deny" floor — writers and the EVM
              // writer handle those via their own narrower allowlists.
              "flow.json": "allow",
              ".gitignore": "allow",
              "hardhat.config.ts": "allow",
              "hardhat.config.js": "allow",
              "package.json": "allow",
              "README.md": "allow",
            },
            multiedit: {
              "*": "deny",
              [path.join(".opencode", "plans", "**")]: "allow",
              [path.join(".opencode", "TEAM_WORKSPACE.md")]: "allow",
              // Project-root config files. These are NOT source code — they are
              // configuration the orchestrator legitimately needs to mutate during
              // iteration (e.g. registering a new contract in flow.json before
              // `flow project deploy`, adding a dev dep to package.json, polishing
              // README for the final commit). Source code (*.cdc, *.sol, frontend/
              // *.ts) stays denied at the "*": "deny" floor — writers and the EVM
              // writer handle those via their own narrower allowlists.
              "flow.json": "allow",
              ".gitignore": "allow",
              "hardhat.config.ts": "allow",
              "hardhat.config.js": "allow",
              "package.json": "allow",
              "README.md": "allow",
            },
            apply_patch: "deny",
            notebookedit: "deny",
            // Bash limited to read-only verification commands.
            // Read-only git commands are also allowed so the orchestrator can
            // cite history in end-of-iteration reports. Mutating git commands
            // (commit, push, pull, merge, rebase, checkout, reset, add, rm)
            // stay denied at the "*": "deny" floor — writers and deployers
            // handle those via their own narrower allowlists.
            bash: {
              "*": "deny",
              "ls *": "allow",
              "ls": "allow",
              "cat *": "allow",
              "grep *": "allow",
              "find *": "allow",
              "wc *": "allow",
              "head *": "allow",
              "tail *": "allow",
              "flow test*": "allow",
              "flow cadence lint*": "allow",
              "flow accounts get*": "allow",
              "git log*": "allow",
              "git status": "allow",
              "git status *": "allow",
              "git diff*": "allow",
              "git show *": "allow",
              "git branch": "allow",
              "git branch *": "allow",
              "git remote -v": "allow",
              "git remote": "allow",
              "git ls-files*": "allow",
              "git rev-parse*": "allow",
            },
            todoread: "deny",
            todowrite: "deny",
            update_plan: "allow",
            // Orchestrator can hand off to the planner on a mid-flight pivot
            // (scope change that invalidates a completed phase). Primary agents
            // default to denying plan_enter; orchestrator opts in explicitly so
            // it can call plan_enter({ reason: "..." }) instead of silently
            // amending PLAN.md.
            plan_enter: "allow",
            // Orchestrator: deny team_read_inbox to prevent polling loops.
            // Inbound team messages are auto-injected as user-msgs via autoWake;
            // no need (and no permission) to read inbox manually. Other agents
            // keep this tool for legitimate in-loop peek scenarios.
            team_read_inbox: "deny",
            // Cross-boundary edit grant — lead only. Lets the orchestrator
            // honour a teammate's [NEED-FILE] request without re-spawning
            // by appending allow-rules to the teammate's session permission.
            team_grant_edit: "allow",
            // Per-target team_spawn allowlist — only the Flow specialists the
            // orchestrator coordinates. Mirrors TaskTool's `task` permission
            // gating, evaluated in TeamSpawnTool.execute(). Other agent types
            // (e.g. random user-defined agents) are denied by the leading "*".
            team_spawn: {
              "*": "deny",
              "flow-cadence-writer": "allow",
              "flow-cadence-deploy": "allow",
              "flow-test-architect": "allow",
              "flow-security-auditor": "allow",
              "flow-red-team-auditor": "allow",
              "flow-cross-vm-bridge": "allow",
              "flow-cu-profiler": "allow",
              "flow-economic-designer": "allow",
              "flow-storage-architect": "allow",
              "flow-frontend-dev": "allow",
              "flow-workspace-setup": "allow",
              "flow-evm-writer": "allow",
              "flow-evm-deploy": "allow",
              "flow-openjanus-app-builder": "allow",
            },
          }),
          user,
        ),
        options: {},
        mode: "primary",
        native: true,
      },
      explore: {
        name: "explore",
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            "*": "deny",
            grep: "allow",
            glob: "allow",
            list: "allow",
            bash: "allow",
            webfetch: "allow",
            websearch: "allow",
            codesearch: "allow",
            read: "allow",
            external_directory: {
              [Truncate.GLOB]: "allow",
            },
            // Team communication tools — needed when explore is spawned as a teammate
            team_message: "allow",
            team_broadcast: "allow",
            team_tasks: "allow",
            team_claim: "allow",
            // Brain tools — explore agents do research and benefit from collective
            // knowledge. Without these, agents fall back to webfetch and reinvent
            // patterns the brain already has.
            brain_search: "allow",
            brain_propose: "allow",
          }),
          user,
        ),
        description: `Fast agent specialized for exploring codebases. Use this when you need to quickly find files by patterns (eg. "src/components/**/*.tsx"), search code for keywords (eg. "API endpoints"), or answer questions about the codebase (eg. "how do API endpoints work?"). When calling this agent, specify the desired thoroughness level: "quick" for basic searches, "medium" for moderate exploration, or "very thorough" for comprehensive analysis across multiple locations and naming conventions.`,
        prompt: PROMPT_EXPLORE,
        options: {},
        mode: "subagent",
        native: true,
      },
      compaction: {
        name: "compaction",
        mode: "primary",
        native: true,
        hidden: true,
        prompt: PROMPT_COMPACTION,
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            "*": "deny",
          }),
          user,
        ),
        options: {},
      },
      title: {
        name: "title",
        mode: "primary",
        options: {},
        native: true,
        hidden: true,
        temperature: 0.5,
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            "*": "deny",
          }),
          user,
        ),
        prompt: PROMPT_TITLE,
      },
      summary: {
        name: "summary",
        mode: "primary",
        options: {},
        native: true,
        hidden: true,
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            "*": "deny",
          }),
          user,
        ),
        prompt: PROMPT_SUMMARY,
      },
      // Flow / Cadence specialists — available as subagents for the orchestrator
      "flow-workspace-setup": {
        name: "flow-workspace-setup",
        description:
          "Flow workspace setup agent. Diagnoses directory state (empty/no flow.json/already initialized), runs flow init, adds dependencies via flow CLI (never edits flow.json by hand), creates directory structure, writes TEAM_WORKSPACE.md. Always the first agent spawned on any Flow task.",
        prompt: PROMPT_FLOW_TEAM_PROTOCOL + "\n\n" + PROMPT_FLOW_SELF_VERIFICATION + "\n\n" + PROMPT_FLOW_HALT_ON_IMPOSSIBILITY + "\n\n" + PROMPT_FLOW_WORKSPACE_SETUP,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-flash" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            todoread: "deny",
            todowrite: "deny",
            team_message: "allow",
            team_broadcast: "allow",
            team_tasks: "allow",
            team_claim: "allow",
          }),
          user,
        ),
        options: {},
        mode: "subagent",
        native: true,
      },
      "flow-cadence-writer": {
        name: "flow-cadence-writer",
        description:
          "Flow Cadence contract writer. Writes, scaffolds, and fixes Cadence 1.0 contracts, transactions, scripts, and happy-path tests for what it just wrote. Loads cadence-lang, cadence-scaffold, and cadence-testing skills. Use when the task is to create or modify .cdc files.",
        prompt: PROMPT_FLOW_TEAM_PROTOCOL + "\n\n" + PROMPT_FLOW_SELF_VERIFICATION + "\n\n" + PROMPT_FLOW_HALT_ON_IMPOSSIBILITY + "\n\n" + PROMPT_FLOW_CLEANUP_BEFORE_DONE + "\n\n" + PROMPT_FLOW_CADENCE_WRITER,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-flash" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            todoread: "deny",
            todowrite: "deny",
            team_message: "allow",
            team_broadcast: "allow",
            team_tasks: "allow",
            team_claim: "allow",
            // Writer also writes happy-path tests for its own output.
            // Adversarial tests stay with flow-test-architect / test-reviewer.
            bash: {
              "flow test*": "allow",
              "flow cadence lint*": "allow",
            },
            // Project-root config files the writer legitimately needs during iteration.
            // flow.json: contract registration the writer's own contract requires.
            // .gitignore: runtime artifact patterns surfaced by the cleanup gate (bcfe79efd).
            // Story ownership chain remains the primary contract — these are the
            // fallback baseline so a writer is not blocked when a story's Extends
            // list omits a config file the writer legitimately needs to mutate.
            write: {
              "flow.json": "allow",
              ".gitignore": "allow",
            },
            edit: {
              "flow.json": "allow",
              ".gitignore": "allow",
            },
            multiedit: {
              "flow.json": "allow",
              ".gitignore": "allow",
            },
          }),
          user,
        ),
        options: {},
        mode: "subagent",
        native: true,
      },
      "flow-security-auditor": {
        name: "flow-security-auditor",
        description:
          "Cadence security auditor. Finds exploitable vulnerabilities, logic errors, and best practice violations. Produces structured findings with severity, exploit steps, and exact fixes. Use before any testnet/mainnet deploy.",
        prompt: PROMPT_FLOW_TEAM_PROTOCOL + "\n\n" + PROMPT_FLOW_SELF_VERIFICATION + "\n\n" + PROMPT_FLOW_HALT_ON_IMPOSSIBILITY + "\n\n" + PROMPT_FLOW_SECURITY_AUDITOR,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-pro" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            todoread: "deny",
            todowrite: "deny",
            team_message: "allow",
            team_broadcast: "allow",
            team_tasks: "allow",
            team_claim: "allow",
          }),
          user,
        ),
        options: {},
        mode: "subagent",
        native: true,
      },
      "flow-red-team-auditor": {
        name: "flow-red-team-auditor",
        description:
          "Adversarial red-team agent for Flow protocols. Thinks like an external attacker with capital — designs profitable attack scenarios (flash loans, oracle manipulation, bridge exploits, token griefing, loyalty farming) and proves them with step-by-step exploit chains and profit calculations. Run in parallel with flow-security-auditor for full coverage.",
        prompt: PROMPT_FLOW_TEAM_PROTOCOL + "\n\n" + PROMPT_FLOW_SELF_VERIFICATION + "\n\n" + PROMPT_FLOW_HALT_ON_IMPOSSIBILITY + "\n\n" + PROMPT_FLOW_RED_TEAM_AUDITOR,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-pro" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            todoread: "deny",
            todowrite: "deny",
            team_message: "allow",
            team_broadcast: "allow",
            team_tasks: "allow",
            team_claim: "allow",
          }),
          user,
        ),
        options: {},
        mode: "subagent",
        native: true,
      },
      "flow-test-architect": {
        name: "flow-test-architect",
        description:
          "Flow test architect. Designs and runs complete CDC and Go/overflow test suites for Cadence contracts. Writes adversarial tests from security-auditor findings. Never reports pass without running tests.",
        prompt: PROMPT_FLOW_TEAM_PROTOCOL + "\n\n" + PROMPT_FLOW_SELF_VERIFICATION + "\n\n" + PROMPT_FLOW_HALT_ON_IMPOSSIBILITY + "\n\n" + PROMPT_FLOW_CLEANUP_BEFORE_DONE + "\n\n" + PROMPT_FLOW_TEST_ARCHITECT,
        model: { providerID: "opencode-go", modelID: "qwen3.5-plus" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            todoread: "deny",
            todowrite: "deny",
            team_message: "allow",
            team_broadcast: "allow",
            team_tasks: "allow",
            team_claim: "allow",
          }),
          user,
        ),
        options: {},
        mode: "subagent",
        native: true,
      },
      "flow-cadence-deploy": {
        name: "flow-cadence-deploy",
        description:
          "Flow deploy agent. Owns compile → deploy → verify for Cadence contracts. Resolves build errors and confirms contracts are live. Use after security-auditor clears the code.",
        prompt: PROMPT_FLOW_TEAM_PROTOCOL + "\n\n" + PROMPT_FLOW_SELF_VERIFICATION + "\n\n" + PROMPT_FLOW_HALT_ON_IMPOSSIBILITY + "\n\n" + PROMPT_FLOW_CADENCE_DEPLOY,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-flash" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            todoread: "deny",
            todowrite: "deny",
            team_message: "allow",
            team_broadcast: "allow",
            team_tasks: "allow",
            team_claim: "allow",
          }),
          user,
        ),
        options: {},
        mode: "subagent",
        native: true,
      },
      "flow-cross-vm-bridge": {
        name: "flow-cross-vm-bridge",
        description:
          "Flow cross-VM bridge specialist. Owns the Cadence ↔ EVM boundary: EVM.dryCall, coa.call, manual ABI encoding/decoding, COA management. Use when a transaction needs to read or write EVM state from Cadence.",
        prompt: PROMPT_FLOW_TEAM_PROTOCOL + "\n\n" + PROMPT_FLOW_SELF_VERIFICATION + "\n\n" + PROMPT_FLOW_HALT_ON_IMPOSSIBILITY + "\n\n" + PROMPT_FLOW_CROSS_VM_BRIDGE,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-flash" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            todoread: "deny",
            todowrite: "deny",
            team_message: "allow",
            team_broadcast: "allow",
            team_tasks: "allow",
            team_claim: "allow",
          }),
          user,
        ),
        options: {
          providerOptions: {
            openaiCompatible: {
              thinking: { type: "enabled" },
              reasoning_effort: "high",
            },
          },
        },
        mode: "subagent",
        native: true,
      },
      "flow-evm-writer": {
        name: "flow-evm-writer",
        description:
          "Flow EVM contract writer. Writes Solidity contracts, Hardhat tests, circom circuits, snarkjs ZK toolchain, and TypeScript client code for EVM interactions on Flow EVM. DO NOT modify .cdc files — those are flow-cadence-writer's domain.",
        prompt: PROMPT_FLOW_TEAM_PROTOCOL + "\n\n" + PROMPT_FLOW_SELF_VERIFICATION + "\n\n" + PROMPT_FLOW_HALT_ON_IMPOSSIBILITY + "\n\n" + PROMPT_FLOW_CLEANUP_BEFORE_DONE + "\n\n" + PROMPT_FLOW_EVM_WRITER,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-flash" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            todoread: "deny",
            todowrite: "deny",
            team_message: "allow",
            team_broadcast: "allow",
            team_tasks: "allow",
            team_claim: "allow",
            bash: {
              "npx hardhat *": "allow",
              "npx ts-node *": "allow",
              "npx snarkjs *": "allow",
              "snarkjs *": "allow",
              "npx circom *": "allow",
              "circom *": "allow",
              "node *": "allow",
              "npm install *": "allow",
              "npm install": "allow",
              "npm ci": "allow",
            },
            // Project-root config files the writer legitimately needs during iteration.
            // Hardhat: viaIR / optimizer settings, network config tweaks.
            // Foundry: remappings, profile tweaks.
            // Story ownership chain remains the primary contract — these are the
            // fallback baseline so a writer is not blocked when a story's Extends
            // list omits a config file the writer legitimately needs to mutate.
            write: {
              "hardhat.config.ts": "allow",
              "hardhat.config.js": "allow",
              "foundry.toml": "allow",
              "package.json": "allow",
              "remappings.txt": "allow",
              "tsconfig.json": "allow",
            },
            edit: {
              "hardhat.config.ts": "allow",
              "hardhat.config.js": "allow",
              "foundry.toml": "allow",
              "package.json": "allow",
              "remappings.txt": "allow",
              "tsconfig.json": "allow",
            },
            multiedit: {
              "hardhat.config.ts": "allow",
              "hardhat.config.js": "allow",
              "foundry.toml": "allow",
              "package.json": "allow",
              "remappings.txt": "allow",
              "tsconfig.json": "allow",
            },
          }),
          user,
        ),
        options: {},
        mode: "subagent",
        native: true,
      },
      "flow-evm-deploy": {
        name: "flow-evm-deploy",
        description:
          "Flow EVM deploy agent. Owns compile → deploy → verify for Solidity contracts on Flow EVM. Mandates bytecode check, ABI sanity, round-trip, and gas measurement for every deployment. Use after flow-evm-writer completes contracts.",
        prompt: PROMPT_FLOW_TEAM_PROTOCOL + "\n\n" + PROMPT_FLOW_SELF_VERIFICATION + "\n\n" + PROMPT_FLOW_HALT_ON_IMPOSSIBILITY + "\n\n" + PROMPT_FLOW_EVM_DEPLOY,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-flash" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            todoread: "deny",
            todowrite: "deny",
            team_message: "allow",
            team_broadcast: "allow",
            team_tasks: "allow",
            team_claim: "allow",
            bash: {
              "npx hardhat *": "allow",
              "npx ts-node *": "allow",
              "node *": "allow",
              "npm install *": "allow",
              "npm install": "allow",
              "npm ci": "allow",
            },
            // Project-root config files the writer legitimately needs during iteration.
            // Hardhat: viaIR / optimizer settings, network config tweaks.
            // Build-time settings affect deploy bytecode — the deployer may need to
            // tweak hardhat.config.ts to match the contract's compile requirements.
            // Story ownership chain remains the primary contract — these are the
            // fallback baseline so a writer is not blocked when a story's Extends
            // list omits a config file the writer legitimately needs to mutate.
            write: {
              "hardhat.config.ts": "allow",
            },
            edit: {
              "hardhat.config.ts": "allow",
            },
            multiedit: {
              "hardhat.config.ts": "allow",
            },
          }),
          user,
        ),
        options: {},
        mode: "subagent",
        native: true,
      },
      "flow-openjanus-app-builder": {
        name: "flow-openjanus-app-builder",
        description:
          "openjanus app builder for the Flow blockchain privacy stack. Builds applications consuming JanusToken (ElGamal accumulator), JanusFlow (Cadence wrapper), PrivateTip, confidential funding, and sealed-bid patterns. Enforces precise privacy-property language — never promises 'full anonymity'.",
        prompt: PROMPT_FLOW_TEAM_PROTOCOL + "\n\n" + PROMPT_FLOW_SELF_VERIFICATION + "\n\n" + PROMPT_FLOW_HALT_ON_IMPOSSIBILITY + "\n\n" + PROMPT_FLOW_CLEANUP_BEFORE_DONE + "\n\n" + PROMPT_FLOW_OPENJANUS_APP_BUILDER,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-flash" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            todoread: "deny",
            todowrite: "deny",
            team_message: "allow",
            team_broadcast: "allow",
            team_tasks: "allow",
            team_claim: "allow",
            bash: {
              "npx hardhat *": "allow",
              "npx ts-node *": "allow",
              "node *": "allow",
              "npm install *": "allow",
              "npm install": "allow",
              "npm ci": "allow",
            },
            write: {
              "hardhat.config.ts": "allow",
              "hardhat.config.js": "allow",
              "package.json": "allow",
              "tsconfig.json": "allow",
            },
            edit: {
              "hardhat.config.ts": "allow",
              "hardhat.config.js": "allow",
              "package.json": "allow",
              "tsconfig.json": "allow",
            },
            multiedit: {
              "hardhat.config.ts": "allow",
              "hardhat.config.js": "allow",
              "package.json": "allow",
              "tsconfig.json": "allow",
            },
          }),
          user,
        ),
        options: {},
        mode: "subagent",
        native: true,
      },
      "flow-cu-profiler": {
        name: "flow-cu-profiler",
        description:
          "Flow CU profiler. Measures real gas cost of Cadence transactions on testnet. Sweeps N to find MAX_SAFE_N and FEE_PER_ENTRY. Every number comes from a sealed transaction — no estimates.",
        prompt: PROMPT_FLOW_TEAM_PROTOCOL + "\n\n" + PROMPT_FLOW_SELF_VERIFICATION + "\n\n" + PROMPT_FLOW_HALT_ON_IMPOSSIBILITY + "\n\n" + PROMPT_FLOW_CU_PROFILER,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-flash" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            todoread: "deny",
            todowrite: "deny",
            team_message: "allow",
            team_broadcast: "allow",
            team_tasks: "allow",
            team_claim: "allow",
          }),
          user,
        ),
        options: {
          providerOptions: {
            openaiCompatible: {
              thinking: { type: "enabled" },
              reasoning_effort: "high",
            },
          },
        },
        mode: "subagent",
        native: true,
      },
      "flow-economic-designer": {
        name: "flow-economic-designer",
        description:
          "Flow economic designer. Translates CU profiler numbers into protocol parameters: INDEX_FEE, treasury splits, royalty economics, solvency analysis. Always works from cu-profiler output — never estimates independently.",
        prompt: PROMPT_FLOW_TEAM_PROTOCOL + "\n\n" + PROMPT_FLOW_SELF_VERIFICATION + "\n\n" + PROMPT_FLOW_HALT_ON_IMPOSSIBILITY + "\n\n" + PROMPT_FLOW_ECONOMIC_DESIGNER,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-flash" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            todoread: "deny",
            todowrite: "deny",
            team_message: "allow",
            team_broadcast: "allow",
            team_tasks: "allow",
            team_claim: "allow",
          }),
          user,
        ),
        options: {
          providerOptions: {
            openaiCompatible: {
              thinking: { type: "enabled" },
              reasoning_effort: "high",
            },
          },
        },
        mode: "subagent",
        native: true,
      },
      "flow-storage-architect": {
        name: "flow-storage-architect",
        description:
          "Flow storage architect. Redesigns Cadence resource and storage-path layouts to minimize CU. First agent to call when a transaction is near the 9,999 CU wall. Knows atree internals, dict vs array cost, inlining rules.",
        prompt: PROMPT_FLOW_TEAM_PROTOCOL + "\n\n" + PROMPT_FLOW_SELF_VERIFICATION + "\n\n" + PROMPT_FLOW_HALT_ON_IMPOSSIBILITY + "\n\n" + PROMPT_FLOW_STORAGE_ARCHITECT,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-flash" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            todoread: "deny",
            todowrite: "deny",
            team_message: "allow",
            team_broadcast: "allow",
            team_tasks: "allow",
            team_claim: "allow",
          }),
          user,
        ),
        options: {
          providerOptions: {
            openaiCompatible: {
              thinking: { type: "enabled" },
              reasoning_effort: "high",
            },
          },
        },
        mode: "subagent",
        native: true,
      },
      "flow-frontend-dev": {
        name: "flow-frontend-dev",
        description:
          "Flow React frontend developer. Builds dapp UIs with @onflow/react-sdk and TypeScript: wallet connect, Cadence hooks, cross-VM interactions, NFT display. Use after cadence-deploy provides the contract address.",
        prompt: PROMPT_FLOW_TEAM_PROTOCOL + "\n\n" + PROMPT_FLOW_SELF_VERIFICATION + "\n\n" + PROMPT_FLOW_HALT_ON_IMPOSSIBILITY + "\n\n" + PROMPT_FLOW_CLEANUP_BEFORE_DONE + "\n\n" + PROMPT_FLOW_FRONTEND_DEV,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-flash" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            todoread: "deny",
            todowrite: "deny",
            team_message: "allow",
            team_broadcast: "allow",
            team_tasks: "allow",
            team_claim: "allow",
          }),
          user,
        ),
        options: {},
        mode: "subagent",
        native: true,
      },
      // Explorer agents — read-only design-phase consultants spawned by the planner
      // before PLAN.md is written. They return structured memos via team_message.
      // None of them write files, run bash, or propose to the brain.
      "flow-economic-explorer": {
        name: "flow-economic-explorer",
        description:
          "Read-only design-time consultation on fee structures, payment routing, and treasury design. Spawn before PLAN.md when the user prompt includes fees, royalties, multi-party payment routing, or treasury logic.",
        prompt: PROMPT_FLOW_ECONOMIC_EXPLORER,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-flash" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            edit: { "*": "deny" },
            write: { "*": "deny" },
            multiedit: { "*": "deny" },
            apply_patch: "deny",
            notebookedit: "deny",
            bash: { "*": "deny" },
            brain_propose: "deny",
            brain_search: "allow",
            team_message: "allow",
            question: "deny",
            plan_enter: "deny",
            plan_exit: "deny",
            webfetch: "deny",
            websearch: "deny",
          }),
          user,
        ),
        options: {},
        mode: "subagent",
        native: true,
      },
      "flow-storage-explorer": {
        name: "flow-storage-explorer",
        description:
          "Read-only design-time consultation on resource layout, storage paths, hold/release patterns, and CU implications of data structure choices. Spawn before PLAN.md when the plan involves escrow, marketplace, auction, vesting, or resource-holds-resource patterns.",
        prompt: PROMPT_FLOW_STORAGE_EXPLORER,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-flash" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            edit: { "*": "deny" },
            write: { "*": "deny" },
            multiedit: { "*": "deny" },
            apply_patch: "deny",
            notebookedit: "deny",
            bash: { "*": "deny" },
            brain_propose: "deny",
            brain_search: "allow",
            team_message: "allow",
            question: "deny",
            plan_enter: "deny",
            plan_exit: "deny",
            webfetch: "deny",
            websearch: "deny",
          }),
          user,
        ),
        options: {},
        mode: "subagent",
        native: true,
      },
      "flow-cu-explorer": {
        name: "flow-cu-explorer",
        description:
          "Read-only design-time CU budget estimation for batch operations. Spawn before PLAN.md when the plan includes loops over user-controlled collections, batch minting, or operations where N is unbounded. Returns estimates only — real profiling needs flow-cu-profiler on testnet.",
        prompt: PROMPT_FLOW_CU_EXPLORER,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-flash" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            edit: { "*": "deny" },
            write: { "*": "deny" },
            multiedit: { "*": "deny" },
            apply_patch: "deny",
            notebookedit: "deny",
            bash: { "*": "deny" },
            brain_propose: "deny",
            brain_search: "allow",
            team_message: "allow",
            question: "deny",
            plan_enter: "deny",
            plan_exit: "deny",
            webfetch: "deny",
            websearch: "deny",
          }),
          user,
        ),
        options: {},
        mode: "subagent",
        native: true,
      },
      "flow-cross-vm-explorer": {
        name: "flow-cross-vm-explorer",
        description:
          "Read-only design-time scoping of EVM/Cadence cross-VM interactions. Spawn before PLAN.md when the plan involves EVM contracts, COA, ABI encoding, or atomic cross-VM operations.",
        prompt: PROMPT_FLOW_CROSS_VM_EXPLORER,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-flash" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            edit: { "*": "deny" },
            write: { "*": "deny" },
            multiedit: { "*": "deny" },
            apply_patch: "deny",
            notebookedit: "deny",
            bash: { "*": "deny" },
            brain_propose: "deny",
            brain_search: "allow",
            team_message: "allow",
            question: "deny",
            plan_enter: "deny",
            plan_exit: "deny",
            webfetch: "deny",
            websearch: "deny",
          }),
          user,
        ),
        options: {},
        mode: "subagent",
        native: true,
      },
      "flow-codebase-explorer": {
        name: "flow-codebase-explorer",
        description:
          "Read-only investigation of existing Flow project files. Spawn before PLAN.md when the workspace is non-empty and the user wants to extend, modify, or build on existing contracts. Returns a codebase summary with file:line citations.",
        prompt: PROMPT_FLOW_CODEBASE_EXPLORER,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-flash" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            edit: { "*": "deny" },
            write: { "*": "deny" },
            multiedit: { "*": "deny" },
            apply_patch: "deny",
            notebookedit: "deny",
            bash: {
              "*": "deny",
              // read-only shell commands for project file inspection
              "ls *": "allow",
              "ls": "allow",
              "cat *": "allow",
              "grep *": "allow",
              "find *": "allow",
              "head *": "allow",
              "tail *": "allow",
              "wc *": "allow",
            },
            brain_propose: "deny",
            brain_search: "allow",
            team_message: "allow",
            question: "deny",
            plan_enter: "deny",
            plan_exit: "deny",
            webfetch: "deny",
            websearch: "deny",
          }),
          user,
        ),
        options: {},
        mode: "subagent",
        native: true,
      },
      "flow-security-pre-review": {
        name: "flow-security-pre-review",
        description:
          "Read-only threat modeling against a draft plan. Runs LAST among explorers, after all parallel explorers have returned. Spawn when the draft plan includes payment flows, resource hold/release, cross-VM interactions, or dynamic pricing.",
        prompt: PROMPT_FLOW_SECURITY_PRE_REVIEW,
        model: { providerID: "opencode-go", modelID: "deepseek-v4-flash" },
        permission: PermissionNext.merge(
          defaults,
          PermissionNext.fromConfig({
            edit: { "*": "deny" },
            write: { "*": "deny" },
            multiedit: { "*": "deny" },
            apply_patch: "deny",
            notebookedit: "deny",
            bash: { "*": "deny" },
            brain_propose: "deny",
            brain_search: "allow",
            team_message: "allow",
            question: "deny",
            plan_enter: "deny",
            plan_exit: "deny",
            webfetch: "deny",
            websearch: "deny",
          }),
          user,
        ),
        options: {},
        mode: "subagent",
        native: true,
      },
    }

    for (const [key, value] of Object.entries(cfg.agent ?? {})) {
      if (value.disable) {
        delete result[key]
        continue
      }
      let item = result[key]
      if (!item)
        item = result[key] = {
          name: key,
          mode: "all",
          permission: PermissionNext.merge(defaults, user),
          options: {},
          native: false,
        }
      if (value.model) item.model = Provider.parseModel(value.model)
      item.variant = value.variant ?? item.variant
      item.prompt = value.prompt ?? item.prompt
      item.description = value.description ?? item.description
      item.temperature = value.temperature ?? item.temperature
      item.topP = value.top_p ?? item.topP
      item.mode = value.mode ?? item.mode
      item.color = value.color ?? item.color
      item.hidden = value.hidden ?? item.hidden
      item.name = value.name ?? item.name
      item.steps = value.steps ?? item.steps
      item.options = mergeDeep(item.options, value.options ?? {})
      item.permission = PermissionNext.merge(item.permission, PermissionNext.fromConfig(value.permission ?? {}))
    }

    // Ensure Truncate.GLOB is allowed unless explicitly configured
    for (const name in result) {
      const agent = result[name]
      const explicit = agent.permission.some((r) => {
        if (r.permission !== "external_directory") return false
        if (r.action !== "deny") return false
        return r.pattern === Truncate.GLOB
      })
      if (explicit) continue

      result[name].permission = PermissionNext.merge(
        result[name].permission,
        PermissionNext.fromConfig({ external_directory: { [Truncate.GLOB]: "allow" } }),
      )
    }

    return result
  })

  export async function get(agent: string) {
    return state().then((x) => x[agent])
  }

  export async function list() {
    const cfg = await Config.get()
    return pipe(
      await state(),
      values(),
      sortBy([(x) => (cfg.default_agent ? x.name === cfg.default_agent : x.name === "build"), "desc"]),
    )
  }

  export async function defaultAgent() {
    const cfg = await Config.get()
    const agents = await state()

    if (cfg.default_agent) {
      const agent = agents[cfg.default_agent]
      if (!agent) throw new Error(`default agent "${cfg.default_agent}" not found`)
      if (agent.mode === "subagent") throw new Error(`default agent "${cfg.default_agent}" is a subagent`)
      if (agent.hidden === true) throw new Error(`default agent "${cfg.default_agent}" is hidden`)
      return agent.name
    }

    const primaryVisible = Object.values(agents).find((a) => a.mode !== "subagent" && a.hidden !== true)
    if (!primaryVisible) throw new Error("no primary visible agent found")
    return primaryVisible.name
  }

  export async function generate(input: { description: string; model?: { providerID: string; modelID: string } }) {
    const cfg = await Config.get()
    const defaultModel = input.model ?? (await Provider.defaultModel())
    const model = await Provider.getModel(defaultModel.providerID, defaultModel.modelID)
    const language = await Provider.getLanguage(model)

    const system = [PROMPT_GENERATE]
    await Plugin.trigger("experimental.chat.system.transform", { model }, { system })
    const existing = await list()

    const params = {
      experimental_telemetry: {
        isEnabled: cfg.experimental?.openTelemetry,
        metadata: {
          userId: cfg.username ?? "unknown",
        },
      },
      temperature: 0.3,
      messages: [
        ...system.map(
          (item): ModelMessage => ({
            role: "system",
            content: item,
          }),
        ),
        {
          role: "user",
          content: `Create an agent configuration based on this request: \"${input.description}\".\n\nIMPORTANT: The following identifiers already exist and must NOT be used: ${existing.map((i) => i.name).join(", ")}\n  Return ONLY the JSON object, no other text, do not wrap in backticks`,
        },
      ],
      model: language,
      schema: z.object({
        identifier: z.string(),
        whenToUse: z.string(),
        systemPrompt: z.string(),
      }),
    } satisfies Parameters<typeof generateObject>[0]

    if (defaultModel.providerID === "openai" && (await Auth.get(defaultModel.providerID))?.type === "oauth") {
      const result = streamObject({
        ...params,
        providerOptions: ProviderTransform.providerOptions(model, {
          instructions: SystemPrompt.instructions(),
          store: false,
        }),
        onError: () => {},
      })
      for await (const part of result.fullStream) {
        if (part.type === "error") throw part.error
      }
      return result.object
    }

    const result = await generateObject(params)
    return result.object
  }
}
