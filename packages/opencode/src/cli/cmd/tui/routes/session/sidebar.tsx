import { useSync } from "@tui/context/sync"
import { createMemo, createSignal, createEffect, onCleanup, For, Show, Switch, Match } from "solid-js"
import { createStore } from "solid-js/store"
import { useTheme } from "../../context/theme"
import { Locale } from "@/util/locale"
import path from "path"
import type { AssistantMessage, ToolPart } from "@opencode-ai/sdk/v2"
import { Global } from "@/global"
import { Installation } from "@/installation"
import { useTerminalDimensions } from "@opentui/solid"
import { useDirectory } from "../../context/directory"
import { useKV } from "../../context/kv"
import { useRoute } from "../../context/route"
import { TodoItem } from "../../component/todo-item"
import { Spinner } from "../../component/spinner"

export function Sidebar(props: { sessionID: string; overlay?: boolean }) {
  const sync = useSync()
  const { theme } = useTheme()
  const session = createMemo(() => sync.session.get(props.sessionID)!)
  const diff = createMemo(() => sync.data.session_diff[props.sessionID] ?? [])
  const todo = createMemo(() => sync.data.todo[props.sessionID] ?? [])
  const messages = createMemo(() => sync.data.message[props.sessionID] ?? [])

  const [expanded, setExpanded] = createStore({
    mcp: true,
    diff: true,
    todo: true,
    lsp: true,
    team: true,
  })

  // Sort MCP servers alphabetically for consistent display order
  const mcpEntries = createMemo(() => Object.entries(sync.data.mcp).sort(([a], [b]) => a.localeCompare(b)))

  // Count connected and error MCP servers for collapsed header display
  const connectedMcpCount = createMemo(() => mcpEntries().filter(([_, item]) => item.status === "connected").length)
  const errorMcpCount = createMemo(
    () =>
      mcpEntries().filter(
        ([_, item]) =>
          item.status === "failed" || item.status === "needs_auth" || item.status === "needs_client_registration",
      ).length,
  )

  const cost = createMemo(() => {
    const total = messages().reduce((sum, x) => sum + (x.role === "assistant" ? x.cost : 0), 0)
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
    }).format(total)
  })

  const context = createMemo(() => {
    const last = messages().findLast((x) => x.role === "assistant" && x.tokens.output > 0) as AssistantMessage
    if (!last) return
    const total =
      last.tokens.input + last.tokens.output + last.tokens.reasoning + last.tokens.cache.read + last.tokens.cache.write
    const model = sync.data.provider.find((x) => x.id === last.providerID)?.models[last.modelID]
    return {
      tokens: total.toLocaleString(),
      percentage: model?.limit.context ? Math.round((total / model.limit.context) * 100) : null,
    }
  })

  const directory = useDirectory()
  const kv = useKV()
  const teamInfo = createMemo(() => sync.data.team[props.sessionID])
  const teamMembers = createMemo(
    () =>
      (teamInfo()?.members ?? []) as Array<{
        name: string
        sessionID: string
        agent: string
        status: string
        model?: string
        planApproval?: string
      }>,
  )
  const teamTasks = createMemo(
    () =>
      (teamInfo()?.tasks ?? []) as Array<{
        id: string
        content: string
        status: string
        priority: string
        assignee?: string
        depends_on?: string[]
      }>,
  )

  const hasProviders = createMemo(() =>
    sync.data.provider.some((x) => x.id !== "opencode" || Object.values(x.models).some((y) => y.cost?.input !== 0)),
  )
  const gettingStartedDismissed = createMemo(() => kv.get("dismissed_getting_started", false))
  const dimensions = useTerminalDimensions()
  const [dragging, setDragging] = createSignal(false)
  const dragStart = { x: 0, width: 42 }
  const MIN_WIDTH = 32
  const width = createMemo(() => {
    const max = Math.floor(dimensions().width * 0.75)
    return Math.max(MIN_WIDTH, Math.min(max, kv.get("sidebar_width", 42) as number))
  })

  return (
    <Show when={session()}>
      <box
        flexDirection="row"
        width={width()}
        height="100%"
        flexShrink={0}
        position={props.overlay ? "absolute" : "relative"}
      >
        <box
          width={1}
          height="100%"
          backgroundColor={dragging() ? theme.primary : theme.border}
          onMouseDown={(e: any) => {
            setDragging(true)
            dragStart.x = e.x
            dragStart.width = width()
          }}
          onMouseDrag={(e: any) => {
            const delta = dragStart.x - e.x
            const max = Math.floor(dimensions().width * 0.75)
            const next = Math.max(MIN_WIDTH, Math.min(max, dragStart.width + delta))
            kv.set("sidebar_width", next)
          }}
          onMouseDragEnd={() => setDragging(false)}
          onMouseUp={() => setDragging(false)}
          flexShrink={0}
        />
        <box
          backgroundColor={theme.backgroundPanel}
          width={width() - 2}
          height="100%"
          paddingTop={1}
          paddingBottom={1}
          paddingLeft={2}
          paddingRight={1}
          flexShrink={0}
          overflow="hidden"
        >
          <scrollbox flexGrow={1}>
            <box flexShrink={0} gap={1} paddingRight={1}>
              <box paddingRight={1}>
                <text fg={theme.text}>
                  <b>{session().title}</b>
                </text>
                <Show when={session().share?.url}>
                  <text fg={theme.textMuted}>{session().share!.url}</text>
                </Show>
              </box>
              <box>
                <text fg={theme.text}>
                  <b>Context</b>
                </text>
                <text fg={theme.textMuted}>{context()?.tokens ?? 0} tokens</text>
                <text fg={theme.textMuted}>{context()?.percentage ?? 0}% used</text>
                <text fg={theme.textMuted}>{cost()} spent</text>
              </box>
              <Show when={mcpEntries().length > 0}>
                <box>
                  <box
                    flexDirection="row"
                    gap={1}
                    onMouseDown={() => mcpEntries().length > 2 && setExpanded("mcp", !expanded.mcp)}
                  >
                    <Show when={mcpEntries().length > 2}>
                      <text fg={theme.text}>{expanded.mcp ? "▼" : "▶"}</text>
                    </Show>
                    <text fg={theme.text}>
                      <b>MCP</b>
                      <Show when={!expanded.mcp}>
                        <span style={{ fg: theme.textMuted }}>
                          {" "}
                          ({connectedMcpCount()} active
                          {errorMcpCount() > 0 ? `, ${errorMcpCount()} error${errorMcpCount() > 1 ? "s" : ""}` : ""})
                        </span>
                      </Show>
                    </text>
                  </box>
                  <Show when={mcpEntries().length <= 2 || expanded.mcp}>
                    <For each={mcpEntries()}>
                      {([key, item]) => (
                        <box flexDirection="row" gap={1}>
                          <text
                            flexShrink={0}
                            style={{
                              fg: (
                                {
                                  connected: theme.success,
                                  failed: theme.error,
                                  disabled: theme.textMuted,
                                  needs_auth: theme.warning,
                                  needs_client_registration: theme.error,
                                } as Record<string, typeof theme.success>
                              )[item.status],
                            }}
                          >
                            •
                          </text>
                          <text fg={theme.text} wrapMode="word">
                            {key}{" "}
                            <span style={{ fg: theme.textMuted }}>
                              <Switch fallback={item.status}>
                                <Match when={item.status === "connected"}>Connected</Match>
                                <Match when={item.status === "failed" && item}>{(val) => <i>{val().error}</i>}</Match>
                                <Match when={item.status === "disabled"}>Disabled</Match>
                                <Match when={(item.status as string) === "needs_auth"}>Needs auth</Match>
                                <Match when={(item.status as string) === "needs_client_registration"}>
                                  Needs client ID
                                </Match>
                              </Switch>
                            </span>
                          </text>
                        </box>
                      )}
                    </For>
                  </Show>
                </box>
              </Show>
              <box>
                <box
                  flexDirection="row"
                  gap={1}
                  onMouseDown={() => sync.data.lsp.length > 2 && setExpanded("lsp", !expanded.lsp)}
                >
                  <Show when={sync.data.lsp.length > 2}>
                    <text fg={theme.text}>{expanded.lsp ? "▼" : "▶"}</text>
                  </Show>
                  <text fg={theme.text}>
                    <b>LSP</b>
                  </text>
                </box>
                <Show when={sync.data.lsp.length <= 2 || expanded.lsp}>
                  <Show when={sync.data.lsp.length === 0}>
                    <text fg={theme.textMuted}>
                      {sync.data.config.lsp === false
                        ? "LSPs have been disabled in settings"
                        : "LSPs will activate as files are read"}
                    </text>
                  </Show>
                  <For each={sync.data.lsp}>
                    {(item) => (
                      <box flexDirection="row" gap={1}>
                        <text
                          flexShrink={0}
                          style={{
                            fg: {
                              connected: theme.success,
                              error: theme.error,
                            }[item.status],
                          }}
                        >
                          •
                        </text>
                        <text fg={theme.textMuted}>
                          {item.id} {item.root}
                        </text>
                      </box>
                    )}
                  </For>
                </Show>
              </box>
              <Show when={todo().length > 0 && todo().some((t) => t.status !== "completed")}>
                <box>
                  <box
                    flexDirection="row"
                    gap={1}
                    onMouseDown={() => todo().length > 2 && setExpanded("todo", !expanded.todo)}
                  >
                    <Show when={todo().length > 2}>
                      <text fg={theme.text}>{expanded.todo ? "▼" : "▶"}</text>
                    </Show>
                    <text fg={theme.text}>
                      <b>Todo</b>
                    </text>
                  </box>
                  <Show when={todo().length <= 2 || expanded.todo}>
                    <For each={todo()}>{(todo) => <TodoItem status={todo.status} content={todo.content} />}</For>
                  </Show>
                </box>
              </Show>
              <Show when={teamInfo()}>
                <Show when={(teamInfo() as any)?.role === "member"}>
                  <TeamMemberSidebar teamInfo={teamInfo()} sessionID={props.sessionID} teamTasks={teamTasks()} />
                </Show>
                <Show when={(teamInfo() as any)?.role !== "member" && teamMembers().length > 0}>
                  <TeamLeadSidebar teamInfo={teamInfo()} teamMembers={teamMembers()} teamTasks={teamTasks()} />
                </Show>
              </Show>
              <Show when={diff().length > 0}>
                <box>
                  <box
                    flexDirection="row"
                    gap={1}
                    onMouseDown={() => diff().length > 2 && setExpanded("diff", !expanded.diff)}
                  >
                    <Show when={diff().length > 2}>
                      <text fg={theme.text}>{expanded.diff ? "▼" : "▶"}</text>
                    </Show>
                    <text fg={theme.text}>
                      <b>Modified Files</b>
                    </text>
                  </box>
                  <Show when={diff().length <= 2 || expanded.diff}>
                    <For each={diff() || []}>
                      {(item) => {
                        return (
                          <box flexDirection="row" gap={1} justifyContent="space-between">
                            <text fg={theme.textMuted} wrapMode="none">
                              {item.file}
                            </text>
                            <box flexDirection="row" gap={1} flexShrink={0}>
                              <Show when={item.additions}>
                                <text fg={theme.diffAdded}>+{item.additions}</text>
                              </Show>
                              <Show when={item.deletions}>
                                <text fg={theme.diffRemoved}>-{item.deletions}</text>
                              </Show>
                            </box>
                          </box>
                        )
                      }}
                    </For>
                  </Show>
                </box>
              </Show>
            </box>
          </scrollbox>

          <box flexShrink={0} gap={1} paddingTop={1}>
            <Show when={!hasProviders() && !gettingStartedDismissed()}>
              <box
                backgroundColor={theme.backgroundElement}
                paddingTop={1}
                paddingBottom={1}
                paddingLeft={2}
                paddingRight={2}
                flexDirection="row"
                gap={1}
              >
                <text flexShrink={0} fg={theme.text}>
                  ⬖
                </text>
                <box flexGrow={1} gap={1}>
                  <box flexDirection="row" justifyContent="space-between">
                    <text fg={theme.text}>
                      <b>Getting started</b>
                    </text>
                    <text fg={theme.textMuted} onMouseDown={() => kv.set("dismissed_getting_started", true)}>
                      ✕
                    </text>
                  </box>
                  <text fg={theme.textMuted}>OpenCode includes free models so you can start immediately.</text>
                  <text fg={theme.textMuted}>
                    Connect from 75+ providers to use other models, including Claude, GPT, Gemini etc
                  </text>
                  <box flexDirection="row" gap={1} justifyContent="space-between">
                    <text fg={theme.text}>Connect provider</text>
                    <text fg={theme.textMuted}>/connect</text>
                  </box>
                </box>
              </box>
            </Show>
            <text>
              <span style={{ fg: theme.textMuted }}>{directory().split("/").slice(0, -1).join("/")}/</span>
              <span style={{ fg: theme.text }}>{directory().split("/").at(-1)}</span>
            </text>
            <text fg={theme.textMuted}>
              <span style={{ fg: theme.success }}>•</span> <b>Open</b>
              <span style={{ fg: theme.text }}>
                <b>Code</b>
              </span>{" "}
              <span>{Installation.VERSION}</span>
            </text>
          </box>
        </box>
        <box width={1} height="100%" backgroundColor={theme.backgroundPanel} flexShrink={0} />
      </box>
    </Show>
  )
}

// ── Plan + story watchers ──────────────────────────────────────────────────

type StoryStatus = "pending" | "in_progress" | "done" | "blocked"
type PlanTaskStatus = "open" | "done" | "blocked"

interface StoryEntry {
  taskId: string
  title: string
  agent: string
  phase: number
  status: StoryStatus
  started: number
  updatedMs: number
  dependsOn: string[]
  checklistDone: number
  checklistTotal: number
  currentItem: string
  outputFiles: string[]
  notes: string[]
  blockedBy: string
}

interface PlanTask {
  taskId: string
  agent: string
  description: string
  status: PlanTaskStatus
  storyPath: string
}

interface PlanPhase {
  number: number
  name: string
  tasks: PlanTask[]
}

interface PlanData {
  project: string
  summary: string
  decided: string[]
  open: string[]
  phases: PlanPhase[]
}

function parseStoryFile(content: string): StoryEntry | null {
  const lines = content.split("\n")
  const titleMatch = lines[0]?.match(/^#\s+(T\d+)\s+—\s+(.+)$/)
  if (!titleMatch) return null
  const taskId = titleMatch[1]
  const title = titleMatch[2].trim()

  const fields: Record<string, string> = {}
  for (const raw of lines) {
    const m = raw.match(/^\*\*([\w ]+):\*\*\s*(.*)$/)
    if (!m) continue
    fields[m[1].trim().toLowerCase()] = m[2].trim()
  }

  const statusRaw = (fields["status"] ?? "pending").toLowerCase() as StoryStatus
  const status: StoryStatus =
    statusRaw === "in_progress" || statusRaw === "done" || statusRaw === "blocked" ? statusRaw : "pending"

  const startedRaw = fields["started"] ?? "—"
  const started = startedRaw && startedRaw !== "—" && startedRaw !== "-" ? Date.parse(startedRaw) || 0 : 0
  const updatedRaw = fields["updated"] ?? ""
  const updatedMs = updatedRaw ? Date.parse(updatedRaw) || 0 : 0

  const dependsRaw = fields["depends on"] ?? "—"
  const dependsOn =
    dependsRaw && dependsRaw !== "—" && dependsRaw !== "-"
      ? dependsRaw
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean)
      : []

  let section: "checklist" | "output" | "notes" | "blocked" | "" = ""
  const checklist: Array<{ done: boolean; text: string }> = []
  const outputFiles: string[] = []
  const notes: string[] = []
  const blockedLines: string[] = []

  for (const raw of lines) {
    const heading = raw.match(/^##\s+(.+)$/)
    if (heading) {
      const h = heading[1].trim().toLowerCase()
      if (h === "checklist") section = "checklist"
      else if (h === "output files") section = "output"
      else if (h === "notes") section = "notes"
      else if (h === "blocked by") section = "blocked"
      else section = ""
      continue
    }
    if (section === "checklist") {
      const item = raw.match(/^- \[([ x])\]\s+(.+)$/)
      if (item) checklist.push({ done: item[1] === "x", text: item[2].trim() })
      continue
    }
    if (section === "output") {
      const item = raw.match(/^-\s+(.+)$/)
      if (item) outputFiles.push(item[1].trim())
      continue
    }
    if (section === "notes") {
      const item = raw.match(/^-\s+(.+)$/)
      if (item) notes.push(item[1].trim())
      continue
    }
    if (section === "blocked") {
      const item = raw.match(/^-\s+(.+)$/)
      if (item) blockedLines.push(item[1].trim())
      else if (raw.trim() && raw.trim() !== "—" && raw.trim() !== "-") blockedLines.push(raw.trim())
    }
  }

  const checklistTotal = checklist.length
  const checklistDone = checklist.filter((c) => c.done).length
  const firstOpen = checklist.find((c) => !c.done)
  const lastDone = [...checklist].reverse().find((c) => c.done)
  const currentItem = firstOpen?.text ?? lastDone?.text ?? ""

  const blockedBy = blockedLines.filter((b) => b !== "—" && b !== "-").join("; ")

  return {
    taskId,
    title,
    agent: fields["agent"] ?? "",
    phase: Number.parseInt(fields["phase"] ?? "0", 10) || 0,
    status,
    started,
    updatedMs,
    dependsOn,
    checklistDone,
    checklistTotal,
    currentItem,
    outputFiles,
    notes,
    blockedBy,
  }
}

function parsePlanFile(content: string): PlanData | null {
  const lines = content.split("\n")
  const projectMatch = lines[0]?.match(/^#\s+Plan:\s+(.+)$/)
  if (!projectMatch) return null
  const project = projectMatch[1].trim()

  let section: "summary" | "decided" | "open" | "phases" | "" = ""
  const summaryLines: string[] = []
  const decided: string[] = []
  const open: string[] = []
  const phases: PlanPhase[] = []
  let currentPhase: PlanPhase | null = null

  for (let i = 1; i < lines.length; i++) {
    const raw = lines[i]
    const h2 = raw.match(/^##\s+(.+)$/)
    if (h2) {
      const h = h2[1].trim().toLowerCase()
      if (h === "summary") section = "summary"
      else if (h === "decided") section = "decided"
      else if (h === "open") section = "open"
      else if (h === "phases") section = "phases"
      else section = ""
      currentPhase = null
      continue
    }
    if (section === "phases") {
      const h3 = raw.match(/^###\s+Phase\s+(\d+)\s+—\s+(.+)$/)
      if (h3) {
        currentPhase = { number: Number.parseInt(h3[1], 10), name: h3[2].trim(), tasks: [] }
        phases.push(currentPhase)
        continue
      }
      if (currentPhase) {
        const taskMatch = raw.match(/^-\s+\[([ x!])\]\s+(T\d+)\s+·\s+(\S+)\s+·\s+(.+?)\s+→\s+(\S+)\s*(?:<!--.*-->)?\s*$/)
        if (taskMatch) {
          const marker = taskMatch[1]
          const status: PlanTaskStatus = marker === "x" ? "done" : marker === "!" ? "blocked" : "open"
          currentPhase.tasks.push({
            taskId: taskMatch[2],
            agent: taskMatch[3],
            description: taskMatch[4].trim(),
            status,
            storyPath: taskMatch[5].trim(),
          })
        }
      }
      continue
    }
    if (section === "summary") {
      if (raw.trim()) summaryLines.push(raw.trim())
      continue
    }
    if (section === "decided") {
      const item = raw.match(/^-\s+(.+)$/)
      if (item) decided.push(item[1].trim())
      continue
    }
    if (section === "open") {
      const item = raw.match(/^-\s+(.+)$/)
      if (item) open.push(item[1].trim())
    }
  }

  return {
    project,
    summary: summaryLines.join(" "),
    decided,
    open,
    phases,
  }
}

/** Poll .opencode/plans/stories/*.md every 2 s. Returns a reactive Map of taskId → StoryEntry. */
function createStoriesWatcher(projectDir: () => string) {
  const [map, setMap] = createSignal<Map<string, StoryEntry>>(new Map())

  createEffect(() => {
    const dir = projectDir() + "/.opencode/plans/stories"

    const read = async () => {
      const fsp = await import("node:fs/promises")
      const files = await fsp.readdir(dir).catch(() => [] as string[])
      const next = new Map<string, StoryEntry>()
      for (const file of files) {
        if (!file.endsWith(".md")) continue
        const raw = await fsp.readFile(dir + "/" + file, "utf8").catch(() => "")
        const entry = parseStoryFile(raw)
        if (entry) next.set(entry.taskId, entry)
      }
      setMap(next)
    }

    read()
    const timer = setInterval(read, 2_000)
    onCleanup(() => clearInterval(timer))
  })

  return map
}

/** Poll .opencode/plans/PLAN.md every 2 s. Returns a reactive PlanData (or null). */
function createPlanWatcher(projectDir: () => string) {
  const [plan, setPlan] = createSignal<PlanData | null>(null)

  createEffect(() => {
    const file = projectDir() + "/.opencode/plans/PLAN.md"

    const read = async () => {
      const fsp = await import("node:fs/promises")
      const raw = await fsp.readFile(file, "utf8").catch(() => "")
      if (!raw) {
        setPlan(null)
        return
      }
      setPlan(parsePlanFile(raw))
    }

    read()
    const timer = setInterval(read, 2_000)
    onCleanup(() => clearInterval(timer))
  })

  return plan
}

function ageText(updatedMs: number): string {
  if (!updatedMs) return ""
  const s = Math.round((Date.now() - updatedMs) / 1_000)
  if (s < 5) return "just now"
  if (s < 60) return `${s}s`
  if (s < 3_600) return `${Math.round(s / 60)}m`
  return `${Math.round(s / 3_600)}h`
}

const STALE_MS = 5 * 60_000 // agent hasn't updated status in >5 min → warn

// ── Helpers ────────────────────────────────────────────────────────────────

function memberColor(status: string, theme: any) {
  switch (status) {
    case "busy":
      return theme.success
    case "shutdown_requested":
      return theme.warning
    case "error":
      return theme.error
    case "shutdown":
      return theme.textMuted
    default:
      return theme.textMuted
  }
}

function shortModel(model: string | undefined): string {
  if (!model) return ""
  // strip provider prefix: "opencode-go/deepseek-v4-flash" → "deepseek-v4-flash"
  const slash = model.lastIndexOf("/")
  return slash >= 0 ? model.slice(slash + 1) : model
}

/**
 * Shared members lane — running / done / wrapping (shutdown / error).
 * Used by both the lead's phase view and the fallback view so the user
 * always sees who is alive vs. wrapping up regardless of which view is active.
 */
function TeamMembersLane(props: {
  members: Array<{ name: string; sessionID: string; agent: string; status: string; model?: string }>
  showActivity?: boolean
}) {
  const { theme } = useTheme()
  const nav = useRoute()

  const running = createMemo(() => props.members.filter((m) => m.status === "busy"))
  const done = createMemo(() => props.members.filter((m) => m.status === "ready"))
  const wrapping = createMemo(() =>
    props.members.filter(
      (m) => m.status === "shutdown_requested" || m.status === "shutdown" || m.status === "error",
    ),
  )

  return (
    <Show when={running().length + done().length + wrapping().length > 0}>
      <Show when={running().length > 0}>
        <text fg={theme.success} paddingTop={1} wrapMode="none">
          ── running ({running().length})
        </text>
        <For each={running()}>
          {(member) => (
            <box
              flexDirection="column"
              onMouseUp={() => member.sessionID && nav.navigate({ type: "session", sessionID: member.sessionID })}
            >
              <box flexDirection="row" gap={1}>
                <text flexShrink={0} fg={theme.success}>
                  •
                </text>
                <text fg={theme.text} wrapMode="none">
                  {member.name}
                  <Show when={shortModel(member.model)}>
                    <span style={{ fg: theme.textMuted }}> · {shortModel(member.model)}</span>
                  </Show>
                </text>
              </box>
              <Show when={props.showActivity !== false}>
                <box paddingLeft={2}>
                  <TeammateActivity sessionID={member.sessionID} />
                </box>
              </Show>
            </box>
          )}
        </For>
      </Show>
      <Show when={done().length > 0}>
        <text fg={theme.textMuted} paddingTop={1} wrapMode="none">
          ── done ({done().length})
        </text>
        <For each={done()}>
          {(member) => (
            <box
              flexDirection="row"
              gap={1}
              onMouseUp={() => member.sessionID && nav.navigate({ type: "session", sessionID: member.sessionID })}
            >
              <text flexShrink={0} fg={theme.textMuted}>
                ✓
              </text>
              <text fg={theme.textMuted} wrapMode="none">
                {member.name}
                <Show when={shortModel(member.model)}>
                  <span> · {shortModel(member.model)}</span>
                </Show>
              </text>
            </box>
          )}
        </For>
      </Show>
      <Show when={wrapping().length > 0}>
        <text fg={theme.textMuted} paddingTop={1} wrapMode="none">
          ── wrapping ({wrapping().length})
        </text>
        <For each={wrapping()}>
          {(member) => {
            const isError = () => member.status === "error"
            return (
              <box
                flexDirection="row"
                gap={1}
                onMouseUp={() => member.sessionID && nav.navigate({ type: "session", sessionID: member.sessionID })}
              >
                <text flexShrink={0} fg={isError() ? theme.error : theme.textMuted}>
                  {isError() ? "✕" : "…"}
                </text>
                <text fg={isError() ? theme.error : theme.textMuted} wrapMode="none">
                  {member.name}
                  <span style={{ fg: theme.textMuted }}> — {member.status.replace(/_/g, " ")}</span>
                </text>
              </box>
            )
          }}
        </For>
      </Show>
    </Show>
  )
}

/** Lead's team kanban — phase-based lanes with live story-file progress */
function TeamLeadSidebar(props: {
  teamInfo: any
  teamMembers: Array<{ name: string; sessionID: string; agent: string; status: string; model?: string }>
  teamTasks: Array<{
    id: string
    content: string
    status: string
    priority: string
    assignee?: string
    depends_on?: string[]
  }>
}) {
  const { theme } = useTheme()
  const nav = useRoute()
  const sync = useSync()
  const [expanded, setExpanded] = createSignal(true)
  const [openTask, setOpenTask] = createSignal<string | null>(null)

  const rawDir = () => sync.data.path.directory || process.cwd()
  const planData = createPlanWatcher(rawDir)
  const stories = createStoriesWatcher(rawDir)

  const totals = createMemo(() => {
    let done = 0
    let total = 0
    for (const s of stories().values()) {
      done += s.checklistDone
      total += s.checklistTotal
    }
    return { done, total }
  })

  const phaseProgress = createMemo(() => {
    const data = planData()
    if (!data) return { current: 0, total: 0 }
    const total = data.phases.length
    let current = 0
    for (const p of data.phases) {
      if (p.tasks.every((t) => t.status === "done")) current++
      else break
    }
    return { current, total }
  })

  const completedTeamTasks = createMemo(() => props.teamTasks.filter((t) => t.status === "completed").length)

  const findMemberForAgent = (agentName: string) =>
    props.teamMembers.find((m) => m.agent === agentName && m.status === "busy") ??
    props.teamMembers.find((m) => m.agent === agentName)

  return (
    <box>
      {/* ── header ── */}
      <box flexDirection="row" gap={1} onMouseDown={() => setExpanded(!expanded())}>
        <text fg={theme.text}>{expanded() ? "▼" : "▶"}</text>
        <text fg={theme.text}>
          <b>Team</b>
        </text>
        <Show
          when={planData()}
          fallback={
            <text fg={theme.textMuted} wrapMode="none">
              <Show when={props.teamMembers.filter((m) => m.status === "busy").length > 0}>
                <span style={{ fg: theme.success }}>
                  {props.teamMembers.filter((m) => m.status === "busy").length} running
                </span>
              </Show>
              <Show when={props.teamTasks.length > 0}>
                {" "}
                · {completedTeamTasks()}/{props.teamTasks.length} tasks
              </Show>
            </text>
          }
        >
          <text fg={theme.textMuted} wrapMode="none">
            Phase {phaseProgress().current}/{phaseProgress().total} · {totals().done}/{totals().total} ✓
          </text>
        </Show>
      </box>

      <Show when={expanded()}>
        {/* Members lane shows alive vs. wrapping agents above the phase view */}
        <TeamMembersLane members={props.teamMembers} showActivity={true} />
        <Show
          when={planData()}
          fallback={<TeamTasksFallback {...props} completedTeamTasks={completedTeamTasks()} />}
        >
          {(data) => (
            <For each={data().phases}>
              {(phase) => {
                const allDone = createMemo(() => phase.tasks.length > 0 && phase.tasks.every((t) => t.status === "done"))
                return (
                  <box paddingTop={1}>
                    <text fg={allDone() ? theme.success : theme.textMuted} wrapMode="none">
                      ── Phase {phase.number} — {phase.name}
                      <Show when={allDone()}>
                        <span style={{ fg: theme.success }}> ✓</span>
                      </Show>
                    </text>
                    <For each={phase.tasks}>
                      {(task) => {
                        const story = createMemo(() => stories().get(task.taskId))
                        const member = createMemo(() => findMemberForAgent(task.agent))
                        const isStale = createMemo(() => {
                          const s = story()
                          return !!(
                            s &&
                            s.status === "in_progress" &&
                            s.updatedMs > 0 &&
                            Date.now() - s.updatedMs > STALE_MS
                          )
                        })
                        const taskColor = createMemo(() => {
                          const s = story()
                          if (task.status === "done" || s?.status === "done") return theme.success
                          if (task.status === "blocked" || s?.status === "blocked") return theme.warning
                          if (s?.status === "in_progress") return theme.text
                          return theme.textMuted
                        })
                        const icon = () => {
                          const s = story()
                          if (task.status === "done" || s?.status === "done") return "✓"
                          if (task.status === "blocked" || s?.status === "blocked") return "!"
                          if (s?.status === "in_progress") return "●"
                          return "○"
                        }
                        const isExpanded = createMemo(() => openTask() === task.taskId)
                        return (
                          <box
                            flexDirection="column"
                            onMouseUp={() => {
                              const m = member()
                              if (m?.sessionID && (story()?.status === "in_progress" || m.status === "busy")) {
                                nav.navigate({ type: "session", sessionID: m.sessionID })
                                return
                              }
                              setOpenTask(isExpanded() ? null : task.taskId)
                            }}
                          >
                            <box flexDirection="row" gap={1}>
                              <text flexShrink={0} fg={taskColor()}>
                                {icon()}
                              </text>
                              <text fg={taskColor()} wrapMode="none">
                                {task.taskId} · {task.agent}
                                <Show when={story() && story()!.checklistTotal > 0 && task.status !== "done"}>
                                  <span style={{ fg: theme.textMuted }}>
                                    {" "}
                                    {story()!.checklistDone}/{story()!.checklistTotal}
                                  </span>
                                </Show>
                                <Show when={isStale()}>
                                  <span style={{ fg: theme.warning }}> ⚠</span>
                                </Show>
                              </text>
                            </box>
                            {/* Task detail line — wrapped, indented, never crowds the title */}
                            <Show
                              when={
                                story()?.status === "pending" ||
                                story()?.status === "blocked" ||
                                (story()?.status === "in_progress" && (story()?.currentItem || story()?.updatedMs))
                              }
                            >
                              <box paddingLeft={2}>
                                <text fg={theme.textMuted} wrapMode="word">
                                  <Show when={story()?.status === "pending"}>pending</Show>
                                  <Show when={story()?.status === "in_progress" && story()?.currentItem}>
                                    {story()!.currentItem}
                                  </Show>
                                  <Show when={story()?.status === "in_progress" && story()?.updatedMs}>
                                    <Show when={story()?.currentItem}>
                                      <span> · </span>
                                    </Show>
                                    <span style={{ fg: isStale() ? theme.warning : theme.textMuted }}>
                                      {ageText(story()!.updatedMs)} ago
                                    </span>
                                  </Show>
                                  <Show when={story()?.status === "blocked" && story()?.blockedBy}>
                                    <span style={{ fg: theme.error }}>blocked: {story()!.blockedBy}</span>
                                  </Show>
                                </text>
                              </box>
                            </Show>
                            <Show when={isExpanded() && story()}>
                              <box paddingLeft={2} paddingTop={0}>
                                <Show when={story()!.checklistTotal > 0}>
                                  <text fg={theme.textMuted} wrapMode="none">
                                    Checklist:
                                  </text>
                                  <For
                                    each={[...Array(story()!.checklistDone).fill(true), ...Array(story()!.checklistTotal - story()!.checklistDone).fill(false)]}
                                  >
                                    {(d, i) => (
                                      <text fg={d ? theme.success : theme.textMuted} wrapMode="none">
                                        {d ? "[x]" : "[ ]"} item {i() + 1}
                                      </text>
                                    )}
                                  </For>
                                </Show>
                                <Show when={story()!.outputFiles.length > 0}>
                                  <text fg={theme.textMuted} wrapMode="none">
                                    Output:
                                  </text>
                                  <For each={story()!.outputFiles}>
                                    {(f) => (
                                      <text fg={theme.textMuted} wrapMode="none">
                                        → {f}
                                      </text>
                                    )}
                                  </For>
                                </Show>
                                <Show when={story()!.notes.length > 0}>
                                  <text fg={theme.textMuted} wrapMode="none">
                                    Notes:
                                  </text>
                                  <For each={story()!.notes}>
                                    {(n) => (
                                      <text fg={theme.textMuted} wrapMode="word">
                                        - {n}
                                      </text>
                                    )}
                                  </For>
                                </Show>
                              </box>
                            </Show>
                          </box>
                        )
                      }}
                    </For>
                  </box>
                )
              }}
            </For>
          )}
        </Show>
      </Show>
    </box>
  )
}

/** Original team-task fallback for when no PLAN.md exists yet (or for non-Flow teams). */
function TeamTasksFallback(props: {
  teamMembers: Array<{ name: string; sessionID: string; agent: string; status: string; model?: string }>
  teamTasks: Array<{
    id: string
    content: string
    status: string
    priority: string
    assignee?: string
    depends_on?: string[]
  }>
  completedTeamTasks: number
}) {
  const { theme } = useTheme()
  const nav = useRoute()

  return (
    <box>
      <TeamMembersLane members={props.teamMembers} showActivity={true} />
      <Show when={props.teamTasks.length > 0}>
        <text fg={theme.textMuted} paddingTop={1}>
          ── tasks
        </text>
        <For each={props.teamTasks}>
          {(task) => {
            const assignee = createMemo(() =>
              task.assignee ? props.teamMembers.find((m) => m.name === task.assignee) : undefined,
            )
            const blockedByNames = createMemo(() => {
              if (!task.depends_on?.length) return ""
              return task.depends_on
                .map((depId) => {
                  const depTask = props.teamTasks.find((t) => t.id === depId)
                  return depTask?.assignee ?? `#${depId}`
                })
                .join(", ")
            })
            return (
              <box
                flexDirection="row"
                gap={1}
                onMouseUp={() => {
                  const a = assignee()
                  if (a?.sessionID) nav.navigate({ type: "session", sessionID: a.sessionID })
                }}
              >
                <text fg={teamTaskColor(task.status, theme)} flexShrink={0} wrapMode="none">
                  {teamTaskIcon(task.status)}
                </text>
                <text fg={task.status === "in_progress" ? theme.text : theme.textMuted} wrapMode="word">
                  {task.content}
                  <Show when={task.assignee}>
                    <span style={{ fg: theme.primary }}> @{task.assignee}</span>
                  </Show>
                  <Show when={task.status === "blocked" && blockedByNames()}>
                    <span style={{ fg: theme.textMuted }}> (blocked by {blockedByNames()})</span>
                  </Show>
                </text>
              </box>
            )
          }}
        </For>
        <text fg={theme.textMuted}>
          {props.completedTeamTasks}/{props.teamTasks.length} completed
        </text>
      </Show>
    </box>
  )
}

/** Teammate's team sidebar — full detail for this member, compact view of others */
function TeamMemberSidebar(props: {
  teamInfo: any
  sessionID: string
  teamTasks: Array<{
    id: string
    content: string
    status: string
    priority: string
    assignee?: string
    depends_on?: string[]
  }>
}) {
  const sync = useSync()
  const { theme } = useTheme()
  const nav = useRoute()
  const [expanded, setExpanded] = createSignal(true)

  const info = () =>
    props.teamInfo as { teamName: string; role: string; memberName: string; members: any[]; tasks: any[] }
  const members = createMemo(
    () => (info().members ?? []) as Array<{ name: string; sessionID: string; agent: string; status: string }>,
  )
  const todos = createMemo(() => (sync.data.todo[props.sessionID] ?? []).filter((t: any) => t.status !== "completed"))
  const completedCount = createMemo(
    () => (sync.data.todo[props.sessionID] ?? []).filter((t: any) => t.status === "completed").length,
  )
  const totalCount = createMemo(() => (sync.data.todo[props.sessionID] ?? []).length)

  return (
    <box>
      <box flexDirection="row" gap={1} onMouseDown={() => setExpanded(!expanded())}>
        <text fg={theme.text}>{expanded() ? "▼" : "▶"}</text>
        <text fg={theme.text}>
          <b>Team: {info().teamName}</b>
        </text>
      </box>
      <Show when={expanded()}>
        <text fg={theme.textMuted}>Role: member ({info().memberName})</text>
        {/* Full individual todo list */}
        <Show when={todos().length > 0}>
          <box paddingTop={1}>
            <text fg={theme.text}>
              <b>My Tasks</b>
            </text>
            <For each={todos()}>{(t: any) => <TodoItem status={t.status} content={t.content} />}</For>
            <Show when={totalCount() > 0}>
              <text fg={theme.textMuted}>
                {completedCount()}/{totalCount()} completed
              </text>
            </Show>
          </box>
        </Show>
        {/* Compact teammate list */}
        <Show when={members().length > 0}>
          <box paddingTop={1}>
            <text fg={theme.text}>
              <b>Teammates</b>
            </text>
            <For each={members()}>
              {(member) => (
                <box
                  flexDirection="row"
                  gap={1}
                  onMouseUp={() => {
                    if (member.sessionID) nav.navigate({ type: "session", sessionID: member.sessionID })
                  }}
                >
                  <text flexShrink={0} fg={memberColor(member.status, theme)}>
                    •
                  </text>
                  <text fg={member.name === info().memberName ? theme.primary : theme.text} wrapMode="word">
                    {member.name}
                    <Show when={member.name === info().memberName}>
                      <span style={{ fg: theme.textMuted }}> (you)</span>
                    </Show>
                    <span style={{ fg: theme.textMuted }}> — {member.status}</span>
                  </text>
                </box>
              )}
            </For>
          </box>
        </Show>
        {/* Shared task list */}
        <Show when={props.teamTasks.length > 0}>
          <box paddingTop={1}>
            <text fg={theme.text}>
              <b>Shared Tasks</b>
            </text>
            <For each={props.teamTasks}>
              {(task) => (
                <box flexDirection="row" gap={1}>
                  <text fg={teamTaskColor(task.status, theme)} flexShrink={0} wrapMode="none">
                    {teamTaskIcon(task.status)}
                  </text>
                  <text fg={task.status === "in_progress" ? theme.text : theme.textMuted} wrapMode="word">
                    {task.content}
                    <Show when={task.assignee}>
                      <span style={{ fg: theme.primary }}> @{task.assignee}</span>
                    </Show>
                  </text>
                </box>
              )}
            </For>
            <text fg={theme.textMuted}>
              {props.teamTasks.filter((t) => t.status === "completed").length}/{props.teamTasks.length} completed
            </text>
          </box>
        </Show>
      </Show>
    </box>
  )
}

function teamTaskIcon(status: string): string {
  switch (status) {
    case "completed":
      return "+"
    case "in_progress":
      return "■"
    case "blocked":
      return "□"
    case "cancelled":
      return "x"
    default:
      return "□"
  }
}

function teamTaskColor(status: string, theme: any) {
  switch (status) {
    case "completed":
      return theme.success
    case "in_progress":
      return theme.warning
    case "blocked":
      return theme.textMuted
    case "cancelled":
      return theme.error
    default:
      return theme.textMuted
  }
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s
  return s.slice(0, max - 1) + "…"
}

function formatToolActivity(tp: ToolPart): string {
  const name = tp.tool
  const state = tp.state
  if (state.status === "running") {
    if (state.title) return `${name}: ${state.title}`
    const input = state.input as Record<string, any>
    if (name === "bash" && input.command) return truncate(`$ ${input.command}`, 36)
    if (name === "read" && input.filePath) return `Read ${truncate(input.filePath, 30)}`
    if (name === "grep" && input.pattern) return `Grep "${truncate(input.pattern, 28)}"`
    if (name === "glob" && input.pattern) return `Glob "${truncate(input.pattern, 28)}"`
    if (name === "write" && input.filePath) return `Write ${truncate(input.filePath, 30)}`
    if (name === "edit" && input.filePath) return `Edit ${truncate(input.filePath, 30)}`
    if ((name === "webfetch" || name === "mcp_webfetch") && input.url) return `Fetch ${truncate(input.url, 30)}`
    if (name === "web_search" && input.query) return `Search "${truncate(input.query, 26)}"`
    if (name === "team_message") return `Msg @${input.to ?? "..."}`
    if (name === "team_tasks") return "Checking tasks"
    return `${name}...`
  }
  if (state.status === "completed") {
    if (state.title) return truncate(`${name}: ${state.title}`, 36)
    return `${name} done`
  }
  if (state.status === "error") return `${name} error`
  return `${name}...`
}

/** Shows the current tool activity for a teammate session */
function TeammateActivity(props: { sessionID: string }) {
  const sync = useSync()
  const { theme } = useTheme()

  const activity = createMemo(() => {
    const msgs = sync.data.message[props.sessionID] ?? []
    for (let i = msgs.length - 1; i >= 0; i--) {
      const msg = msgs[i]
      if (msg.role !== "assistant") continue
      const parts = sync.data.part[msg.id] ?? []
      for (let j = parts.length - 1; j >= 0; j--) {
        const part = parts[j]
        if (part.type !== "tool") continue
        const tp = part as ToolPart
        if (tp.state.status === "pending") continue
        return tp
      }
    }
    return undefined
  })

  return (
    <Show when={activity()}>
      {(tp) => (
        <box paddingLeft={2}>
          <Show
            when={tp().state.status === "running"}
            fallback={
              <text fg={theme.textMuted} wrapMode="none">
                {formatToolActivity(tp())}
              </text>
            }
          >
            <Spinner color={theme.textMuted}>{formatToolActivity(tp())}</Spinner>
          </Show>
        </box>
      )}
    </Show>
  )
}
