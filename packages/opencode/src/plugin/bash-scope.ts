import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { Log } from "../util/log"
import { Instance } from "../project/instance"
import { Skill } from "../skill"
import path from "path"

const log = Log.create({ service: "plugin.bash-scope" })

export const FORBIDDEN_ABSOLUTE_PREFIXES = [
  "/home/",
  "/root/",
  "/etc/",
  "/var/",
  "/usr/",
  "/mnt/",
  "/tmp/",
  "/dev/",
  "/proc/",
  "/sys/",
  "/opt/",
  "/srv/",
  "/boot/",
]

// Cadence storage namespaces — these appear as string literals inside .cdc
// code (e.g. `signer.storage.save(<- v, to: /storage/flowTokenVault)`).
// They have no filesystem meaning on Linux. Allow them through so agents
// can write Cadence code containing these paths via bash heredocs / python.
export const ALLOWED_NON_FILESYSTEM_PREFIXES = [
  "/storage/",
  "/public/",
  "/private/",
]

export function extractPathsFromCommand(command: string): string[] {
  const tokens = command.split(/\s+/)
  const paths: string[] = []
  for (const token of tokens) {
    if (token.startsWith("-")) continue
    if (!token.includes("/") && !token.startsWith(".") && !token.startsWith("~")) continue
    const cleaned = token.replace(/^['"]|['"]$/g, "").replace(/[<>|&;`].*$/, "")
    if (cleaned) paths.push(cleaned)
  }
  return paths
}

export function isPathAllowed(rawPath: string, worktree: string, skillDirs: string[]): boolean {
  if (rawPath.startsWith("~/") || rawPath === "~") return false
  if (rawPath.includes("..")) {
    const resolved = path.resolve(worktree, rawPath)
    return resolved.startsWith(worktree + path.sep) || resolved === worktree
  }
  if (rawPath.startsWith("/")) {
    if (rawPath === worktree || rawPath.startsWith(worktree + "/")) return true
    for (const skillDir of skillDirs) {
      if (rawPath === skillDir || rawPath.startsWith(skillDir + "/")) return true
    }
    for (const allowed of ALLOWED_NON_FILESYSTEM_PREFIXES) {
      if (rawPath.startsWith(allowed)) return true
    }
    for (const prefix of FORBIDDEN_ABSOLUTE_PREFIXES) {
      if (rawPath.startsWith(prefix)) return false
    }
    return false
  }
  return true
}

export async function BashScopePlugin(_input: PluginInput): Promise<Hooks> {
  return {
    "tool.execute.before": async (input, output) => {
      if (input.tool !== "bash") return
      const args = output.args as { command?: string } | undefined
      const command = args?.command
      if (!command) return

      const worktree = Instance.worktree
      const skillDirs = await Skill.dirs()

      const paths = extractPathsFromCommand(command)
      for (const p of paths) {
        if (!isPathAllowed(p, worktree, skillDirs)) {
          log.warn("bash command blocked: out-of-scope path", {
            sessionID: input.sessionID,
            command: command.slice(0, 200),
            offendingPath: p,
            worktree,
          })
          throw new Error(
            `OUT_OF_SCOPE_PATH: bash command references "${p}" which is outside the project worktree (${worktree}) and is not a skill directory. ` +
              `Bash commands may only access files inside the current project. To read your project files, use relative paths or paths under "${worktree}". ` +
              `If you need information from another location, ask the user — do NOT scan the filesystem.`,
          )
        }
      }
    },
  }
}
