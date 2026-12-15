import { PlanExitTool } from "./plan"
import { Session } from "@/session/session"
import { QuestionTool } from "./question"
import { ShellTool } from "./shell"
import { EditTool } from "./edit"
import { GlobTool } from "./glob"
import { GrepTool } from "./grep"
import { ReadTool } from "./read"
import { TaskTool } from "./task"
import { OrchestrateTool } from "./orchestrate"
import { TaskCancelTool } from "./task-cancel"
import { ProcNotifyTool } from "./proc-notify"
import { ChimeraSwarmTool, autoBackgroundView } from "./swarm"
import { SubagentModelScheduleTool } from "./subagent_model_schedule"
import { SubagentModelRoutesTool } from "./subagent_model_routes"
import { SubagentModelPreferTool } from "./subagent_model_prefer"
import { SubagentModelSuppressTool } from "./subagent_model_suppress"
import { TodoWriteTool } from "./todo"
import { WebFetchTool } from "./webfetch"
import { BrowserOpenTool } from "./browser_open"
import { BrowserSnapshotTool } from "./browser_snapshot"
import { BrowserClickTool } from "./browser_click"
import { BrowserTypeTool } from "./browser_type"
import { BrowserScreenshotTool } from "./browser_screenshot"
import { BrowserCloseTool } from "./browser_close"
import { BrowserEvaluateTool } from "./browser_evaluate"
import { WriteTool } from "./write"
import { AstEditTool } from "./ast_edit"
import { WorkBriefTool } from "./workbrief"
import { GoalCreateTool, GoalGetTool, GoalUpdateTool } from "./goal"
import { ToolSearchTool, disclosureOffToolSearchView } from "./tool_search"
import {
  MemoryForgetTool,
  MemoryListTool,
  MemoryReadTool,
  MemoryRememberTool,
} from "./memory"
import { InvalidTool } from "./invalid"
import { SkillTool } from "./skill"
import {
  ChimeraAuditRecentTool,
  ChimeraAuditTool,
  ChimeraFileSymbolsTool,
  ChimeraInitGraphTool,
  ChimeraOracleGetTool,
  ChimeraOracleRecentTool,
  ChimeraObligationClaimTool,
  ChimeraObligationIgnoreTool,
  ChimeraObligationResolveTool,
  ChimeraObligationsListTool,
  ChimeraObligationsSyncTool,
  ChimeraPredesignTool,
  ChimeraSearchTool,
  ChimeraStatusTool,
} from "./chimera"
import * as Tool from "./tool"
import { Config } from "@/config/config"
import { ConfigSubagentRouting } from "@/config/subagent-routing"
import { DelegationLimiter } from "@/agent/delegation-limiter"
import { BackgroundJob } from "@/agent/background-job"
import { type ToolContext as PluginToolContext, type ToolDefinition } from "@opencode-ai/plugin"
import { Schema } from "effect"
import z from "zod"
import { ZodOverride } from "@/util/effect-zod"
import { Plugin } from "../plugin"
import { Provider } from "@/provider/provider"
import { type ProviderID, type ModelID } from "../provider/schema"
import { usesProviderHostedWebSearch, WebSearchTool } from "./websearch"
import { Flag } from "@opencode-ai/core/flag/flag"
import * as Log from "@opencode-ai/core/util/log"
import { LspTool } from "./lsp"
import * as Truncate from "./truncate"
import { ApplyPatchTool } from "./apply_patch"
import { Glob } from "@opencode-ai/core/util/glob"
import path from "path"
import { pathToFileURL } from "url"
import { Deferred, Effect, Layer, Context } from "effect"
import { FetchHttpClient, HttpClient } from "effect/unstable/http"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "../file/ripgrep"
import { Format } from "../format"
import { InstanceState } from "@/effect/instance-state"
import { Question } from "../question"
import { Todo } from "../session/todo"
import { WorkBrief } from "../session/work-brief"
import { Goal } from "../session/goal"
import { ToolSearch } from "../session/tool-search"
import { LSP } from "@/lsp/lsp"
import { Ledger } from "@/lsp/ledger"
import { Instruction } from "../session/instruction"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Bus } from "../bus"
import { Agent } from "../agent/agent"
import { Skill } from "../skill"
import { Permission } from "@/permission"
import { ProjectID } from "@/project/schema"
import { SubagentModelSchedulingRuntime } from "@/agent/subagent-model-scheduling-runtime"
import { SubagentModelScheduling } from "@/agent/subagent-model-scheduling"
import { Auth } from "@/auth"
import { BrowserRuntime } from "@/browser/runtime"
import { MemoryManagement } from "@/memory/management"

const log = Log.create({ service: "tool.registry" })

type TaskDef = Tool.InferDef<typeof TaskTool>
type ReadDef = Tool.InferDef<typeof ReadTool>

// The scheduling disclosure folds live provider/routing/speed-evidence state.
// Invalidate it from input revisions (provider state and routing revision)
// rather than a fixed time window, so unchanged inputs never force a rebuild;
// speed evidence has no revision counter and rides a coarse bucket in the runtime.

const TASK_DESCRIPTION_CACHE_MAX = 32
const TOOL_LIST_CACHE_MAX = 64
const objectIds = new WeakMap<object, number>()
let nextObjectId = 1

function objectId(value: object | null | undefined) {
  if (!value || typeof value !== "object") return 0
  const existing = objectIds.get(value)
  if (existing !== undefined) return existing
  const id = nextObjectId++
  objectIds.set(value, id)
  return id
}

type CachedTaskDescription = {
  permissionID: number
  configID: number
  providersID: number
  routingRevision: number
  speedBucket: number
  deferred: Deferred.Deferred<string>
}

type CachedToolList = {
  permissionID: number
  configID: number
  hooksID: number
  providersID: number
  routingRevision: number
  speedBucket: number
  value: Tool.Def[]
}

type State = {
  custom: Tool.Def[]
  builtin: Tool.Def[]
  task: TaskDef
  read: ReadDef
  taskDescriptions: Map<string, CachedTaskDescription>
  toolLists: Map<string, CachedToolList>
}

export interface Interface {
  readonly ids: () => Effect.Effect<string[]>
  readonly all: () => Effect.Effect<Tool.Def[]>
  readonly named: () => Effect.Effect<{ task: TaskDef; read: ReadDef }>
  readonly tools: (model: { providerID: ProviderID; modelID: ModelID; agent: Agent.Info }) => Effect.Effect<Tool.Def[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ToolRegistry") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const plugin = yield* Plugin.Service
    const agents = yield* Agent.Service
    const truncate = yield* Truncate.Service
    const invalid = yield* InvalidTool
    const task = yield* TaskTool
    const orchestrate = yield* OrchestrateTool
    const taskCancel = yield* TaskCancelTool
    const procNotify = yield* ProcNotifyTool
    const read = yield* ReadTool
    const question = yield* QuestionTool
    const todo = yield* TodoWriteTool
    const lsptool = yield* LspTool
    const plan = yield* PlanExitTool
    const webfetch = yield* WebFetchTool
    const websearch = yield* WebSearchTool
    const browserOpen = yield* BrowserOpenTool
    const browserSnapshot = yield* BrowserSnapshotTool
    const browserClick = yield* BrowserClickTool
    const browserType = yield* BrowserTypeTool
    const browserScreenshot = yield* BrowserScreenshotTool
    const browserClose = yield* BrowserCloseTool
    const browserEvaluate = yield* BrowserEvaluateTool
    const shell = yield* ShellTool
    const globtool = yield* GlobTool
    const writetool = yield* WriteTool
    const astedit = yield* AstEditTool
    const workbrief = yield* WorkBriefTool
    const toolSearchTool = yield* ToolSearchTool
    const goalGet = yield* GoalGetTool
    const goalCreate = yield* GoalCreateTool
    const goalUpdate = yield* GoalUpdateTool
    const edit = yield* EditTool
    const greptool = yield* GrepTool
    const patchtool = yield* ApplyPatchTool
    const skilltool = yield* SkillTool
    const chimeraStatusTool = yield* ChimeraStatusTool
    const chimeraSearchTool = yield* ChimeraSearchTool
    const chimeraFileSymbolsTool = yield* ChimeraFileSymbolsTool
    const chimeraPredesignTool = yield* ChimeraPredesignTool
    const chimeraInitGraphTool = yield* ChimeraInitGraphTool
    const chimeraAuditTool = yield* ChimeraAuditTool
    const chimeraAuditRecentTool = yield* ChimeraAuditRecentTool
    const chimeraOracleRecentTool = yield* ChimeraOracleRecentTool
    const chimeraOracleGetTool = yield* ChimeraOracleGetTool
    const chimeraObligationsListTool = yield* ChimeraObligationsListTool
    const chimeraObligationsSyncTool = yield* ChimeraObligationsSyncTool
    const chimeraObligationClaimTool = yield* ChimeraObligationClaimTool
    const chimeraObligationResolveTool = yield* ChimeraObligationResolveTool
    const chimeraObligationIgnoreTool = yield* ChimeraObligationIgnoreTool
    const chimeraSwarmTool = yield* ChimeraSwarmTool
    const subagentModelRoutesTool = yield* SubagentModelRoutesTool
    const subagentModelScheduleTool = yield* SubagentModelScheduleTool
    const subagentModelPreferTool = yield* SubagentModelPreferTool
    const subagentModelSuppressTool = yield* SubagentModelSuppressTool
    const memoryRemember = yield* MemoryRememberTool
    const memoryList = yield* MemoryListTool
    const memoryForget = yield* MemoryForgetTool
    const memoryRead = yield* MemoryReadTool
    const agent = yield* Agent.Service
    const scheduling = yield* SubagentModelSchedulingRuntime.make

    const staticToolsCached = yield* Effect.cached(
      Effect.all({
        invalid: Tool.init(invalid),
        read: Tool.init(read),
        glob: Tool.init(globtool),
        grep: Tool.init(greptool),
        edit: Tool.init(edit),
        write: Tool.init(writetool),
        astEdit: Tool.init(astedit),
        workbrief: Tool.init(workbrief),
        toolSearch: Tool.init(toolSearchTool),
        goalGet: Tool.init(goalGet),
        goalCreate: Tool.init(goalCreate),
        goalUpdate: Tool.init(goalUpdate),
        orchestrate: Tool.init(orchestrate),
        taskCancel: Tool.init(taskCancel),
        procNotify: Tool.init(procNotify),
        fetch: Tool.init(webfetch),
        todo: Tool.init(todo),
        search: Tool.init(websearch),
        browserOpen: Tool.init(browserOpen),
        browserSnapshot: Tool.init(browserSnapshot),
        browserClick: Tool.init(browserClick),
        browserType: Tool.init(browserType),
        browserScreenshot: Tool.init(browserScreenshot),
        browserClose: Tool.init(browserClose),
        browserEvaluate: Tool.init(browserEvaluate),
        skill: Tool.init(skilltool),
        patch: Tool.init(patchtool),
        question: Tool.init(question),
        lsp: Tool.init(lsptool),
        plan: Tool.init(plan),
        chimeraStatus: Tool.init(chimeraStatusTool),
        chimeraSearch: Tool.init(chimeraSearchTool),
        chimeraFileSymbols: Tool.init(chimeraFileSymbolsTool),
        chimeraPredesign: Tool.init(chimeraPredesignTool),
        chimeraInitGraph: Tool.init(chimeraInitGraphTool),
        chimeraAudit: Tool.init(chimeraAuditTool),
        chimeraAuditRecent: Tool.init(chimeraAuditRecentTool),
        chimeraOracleRecent: Tool.init(chimeraOracleRecentTool),
        chimeraOracleGet: Tool.init(chimeraOracleGetTool),
        chimeraObligationsList: Tool.init(chimeraObligationsListTool),
        chimeraObligationsSync: Tool.init(chimeraObligationsSyncTool),
        chimeraObligationClaim: Tool.init(chimeraObligationClaimTool),
        chimeraObligationResolve: Tool.init(chimeraObligationResolveTool),
        chimeraObligationIgnore: Tool.init(chimeraObligationIgnoreTool),
        subagentModelRoutes: Tool.init(subagentModelRoutesTool),
        subagentModelSchedule: Tool.init(subagentModelScheduleTool),
        subagentModelPrefer: Tool.init(subagentModelPreferTool),
        subagentModelSuppress: Tool.init(subagentModelSuppressTool),
        memoryRemember: Tool.init(memoryRemember),
        memoryList: Tool.init(memoryList),
        memoryForget: Tool.init(memoryForget),
        memoryRead: Tool.init(memoryRead),
      }),
    )

    const state = yield* InstanceState.make<State>(
      Effect.fn("ToolRegistry.state")(function* (ctx) {
        const custom: Tool.Def[] = []
        const taskDescriptions: State["taskDescriptions"] = new Map()
        const toolLists: State["toolLists"] = new Map()

        function fromPlugin(id: string, def: ToolDefinition): Tool.Def {
          // Plugin tools define their args as a raw Zod shape. Wrap the
          // derived Zod object in a `Schema.declare` so it slots into the
          // Schema-typed framework, and annotate with `ZodOverride` so the
          // walker emits the original Zod object for LLM JSON Schema.
          const zodParams = z.object(def.args)
          const parameters = Schema.declare<unknown>((u): u is unknown => zodParams.safeParse(u).success).annotate({
            [ZodOverride]: zodParams,
          })
          return {
            id,
            parameters,
            description: def.description,
            execute: (args, toolCtx) =>
              Effect.gen(function* () {
                const pluginCtx: PluginToolContext = {
                  ...toolCtx,
                  ask: (req) => toolCtx.ask(req),
                  directory: ctx.directory,
                  worktree: ctx.worktree,
                }
                const result = yield* Effect.promise(() => def.execute(args as any, pluginCtx))
                const output = typeof result === "string" ? result : result.output
                const metadata = typeof result === "string" ? {} : (result.metadata ?? {})
                const info = yield* agent.get(toolCtx.agent)
                const out = yield* truncate.output(output, {}, info)
                return {
                  title: "",
                  output: out.truncated ? out.content : output,
                  metadata: {
                    ...metadata,
                    truncated: out.truncated,
                    ...(out.truncated && { outputTruncated: true, outputPath: out.outputPath }),
                  },
                }
              }).pipe(
                Effect.withSpan("Tool.execute", {
                  attributes: {
                    "tool.name": id,
                    "session.id": toolCtx.sessionID,
                    "message.id": toolCtx.messageID,
                    ...(toolCtx.callID ? { "tool.call_id": toolCtx.callID } : {}),
                  },
                }),
              ),
          }
        }

        const dirs = yield* config.directories()
        const matches = dirs.flatMap((dir) =>
          Glob.scanSync("{tool,tools}/*.{js,ts}", { cwd: dir, absolute: true, dot: true, symlink: true }),
        )
        if (matches.length) yield* config.waitForDependencies()
        for (const match of matches) {
          const namespace = path.basename(match, path.extname(match))
          // `match` is an absolute filesystem path from `Glob.scanSync(..., { absolute: true })`.
          // Import it as `file://` so Node on Windows accepts the dynamic import.
          const mod = yield* Effect.promise(() => import(pathToFileURL(match).href))
          for (const [id, def] of Object.entries<ToolDefinition>(mod)) {
            custom.push(fromPlugin(id === "default" ? namespace : `${namespace}_${id}`, def))
          }
        }

        const plugins = yield* plugin.list()
        for (const p of plugins) {
          for (const [id, def] of Object.entries(p.tool ?? {})) {
            custom.push(fromPlugin(id, def))
          }
        }

        const cfg = yield* config.get()
        const questionEnabled =
          ["app", "cli", "desktop"].includes(Flag.OPENCODE_CLIENT) || Flag.OPENCODE_ENABLE_QUESTION_TOOL
        const memories = cfg.memories
        const memoryToolsEnabled = memories?.enabled === true && memories?.dedicated_tools === true

        const [tool, dynamic] = yield* Effect.all([
          staticToolsCached,
          Effect.all({
            shell: Tool.init(shell),
            task: Tool.init(task),
            chimeraSwarm: Tool.init(chimeraSwarmTool),
          }),
        ])

        return {
          custom,
          builtin: [
            tool.invalid,
            ...(questionEnabled ? [tool.question] : []),
            dynamic.shell,
            tool.read,
            tool.glob,
            tool.grep,
            tool.edit,
            tool.write,
            tool.astEdit,
            tool.workbrief,
            tool.toolSearch,
            tool.goalGet,
            tool.goalCreate,
            tool.goalUpdate,
            dynamic.task,
            tool.orchestrate,
            tool.taskCancel,
            tool.procNotify,
            dynamic.chimeraSwarm,
            tool.subagentModelRoutes,
            tool.subagentModelSchedule,
            tool.subagentModelPrefer,
            tool.subagentModelSuppress,
            tool.fetch,
            tool.todo,
            tool.search,
            tool.browserOpen,
            tool.browserSnapshot,
            tool.browserClick,
            tool.browserType,
            tool.browserScreenshot,
            tool.browserClose,
            tool.browserEvaluate,
            tool.skill,
            tool.patch,
            tool.chimeraStatus,
            tool.chimeraSearch,
            tool.chimeraFileSymbols,
            tool.chimeraPredesign,
            tool.chimeraInitGraph,
            tool.chimeraAuditRecent,
            tool.chimeraAudit,
            tool.chimeraOracleRecent,
            tool.chimeraOracleGet,
            tool.chimeraObligationsList,
            tool.chimeraObligationsSync,
            tool.chimeraObligationClaim,
            tool.chimeraObligationResolve,
            tool.chimeraObligationIgnore,
            ...(memoryToolsEnabled
              ? [tool.memoryRemember, tool.memoryList, tool.memoryForget, tool.memoryRead]
              : []),
            tool.lsp,
            ...(Flag.OPENCODE_EXPERIMENTAL_PLAN_MODE && Flag.OPENCODE_CLIENT === "cli" ? [tool.plan] : []),
          ],
          task: dynamic.task,
          read: tool.read,
          taskDescriptions,
          toolLists,
        }
      }),
    )

    const all: Interface["all"] = Effect.fn("ToolRegistry.all")(function* () {
      const s = yield* InstanceState.get(state)
      return [...s.builtin, ...s.custom] as Tool.Def[]
    })

    const ids: Interface["ids"] = Effect.fn("ToolRegistry.ids")(function* () {
      return (yield* all()).map((tool) => tool.id)
    })


    const computeTaskDescription = Effect.fnUntraced(function* (agent: Agent.Info, cfg: Config.Info) {
      const items = (yield* agents.list()).filter((item) => item.mode !== "primary")
      const filtered = items.filter(
        (item) => Permission.evaluate("task", item.name, agent.permission).action !== "deny",
      )
      const list = filtered.toSorted((a, b) => a.name.localeCompare(b.name))
      const description = list
        .map(
          (item) =>
            `- ${item.name}: ${item.description ?? "This subagent should only be called manually by the user."}`,
        )
        .join("\n")
      const profiles = Object.entries(cfg.delegation?.model_profiles ?? {}).filter(
        ([name]) => Permission.evaluate("task_profile", name, agent.permission).action !== "deny",
      )
      const profileSection = profiles.length
        ? [
            "Available model profiles:",
            profiles.map(([name, entry]) => `- ${name} -> ${entry.model}${entry.variant ? ` (variant: ${entry.variant})` : ""}${entry.description ? `: ${entry.description}` : ""}`).join("\n"),
          ].join("\n")
        : ""
      const directModelSection =
        "Direct model selection:\n- Pass model as an exact provider/model route.\n- Use variant only when the selected route advertises it.\n- Use subagent_model_routes to inspect concrete current routes for a model identity: call it directly by its exact id when it is in your tool list or listed under `Revealed Deferred Tools`; only when it is in neither, reveal it once with `tool_search`, then call it by name. Never call `tool_search` again for a tool that is already revealed."
      const schedulingView = yield* scheduling.currentView({
        ruleset: agent.permission,
        projectID: ProjectID.global,
        limit: 1,
      })
      const workloadSection = schedulingView ? SubagentModelScheduling.disclosure(schedulingView) : undefined
      return [
        "Available agent types and the tools they have access to:",
        description,
        profileSection,
        directModelSection,
        workloadSection,
      ]
        .filter(Boolean)
        .join("\n")
    })

    const describeTask = Effect.fn("ToolRegistry.describeTask")(function* (agent: Agent.Info) {
      const s = yield* InstanceState.get(state)
      const cfg = yield* config.get()
      const revision = yield* scheduling.currentRevision()
      // Claim the cache slot and, on a miss, the single in-flight computation
      // synchronously so concurrent task/swarm/orchestrate lookups share one build.
      // The owner builds uninterruptibly: a caller cancellation must not resume the
      // shared deferred with an interrupt exit, which would cancel every awaiter
      // across sessions. Awaiters stay interruptible (restore) so their own session
      // cancellation still works without touching the shared build.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const permissionID = objectId(agent.permission)
          const configID = objectId(cfg)
          const providersID = objectId(revision.providers)
          const claim = yield* Effect.sync((): { deferred: Deferred.Deferred<string>; owner: boolean } => {
            const cached = s.taskDescriptions.get(agent.name)
            if (
              cached &&
              cached.permissionID === permissionID &&
              cached.configID === configID &&
              cached.providersID === providersID &&
              cached.routingRevision === revision.routingRevision &&
              cached.speedBucket === revision.speedBucket
            ) {
              s.taskDescriptions.delete(agent.name)
              s.taskDescriptions.set(agent.name, cached)
              return { deferred: cached.deferred, owner: false }
            }
            const deferred = Deferred.makeUnsafe<string>()
            s.taskDescriptions.delete(agent.name)
            s.taskDescriptions.set(agent.name, {
              permissionID,
              configID,
              providersID,
              routingRevision: revision.routingRevision,
              speedBucket: revision.speedBucket,
              deferred,
            })
            while (s.taskDescriptions.size > TASK_DESCRIPTION_CACHE_MAX) {
              const oldest = s.taskDescriptions.keys().next().value
              if (oldest === undefined || oldest === agent.name) break
              s.taskDescriptions.delete(oldest)
            }
            return { deferred, owner: true }
          })
          if (!claim.owner) return yield* restore(Deferred.await(claim.deferred))
          return yield* computeTaskDescription(agent, cfg).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                // A failed build must not linger in the slot: evict it (only if it
                // still points at this deferred) so the next lookup recomputes
                // instead of replaying the failure until the revision changes.
                if (exit._tag === "Failure") {
                  const slot = s.taskDescriptions.get(agent.name)
                  if (slot?.deferred === claim.deferred) s.taskDescriptions.delete(agent.name)
                }
              }).pipe(Effect.flatMap(() => Deferred.done(claim.deferred, exit))),
            ),
          )
        }),
      )
    })

    const tools: Interface["tools"] = Effect.fn("ToolRegistry.tools")(function* (input) {
      const s = yield* InstanceState.get(state)
      const cfg = yield* config.get()
      const hooks = yield* plugin.list()
      const revision = yield* scheduling.currentRevision()
      const key = `${input.agent.name}\0${input.agent.mode}\0${input.providerID}\0${input.modelID}`
      const permissionID = objectId(input.agent.permission)
      const configID = objectId(cfg)
      const hooksID = objectId(hooks)
      const providersID = objectId(revision.providers)
      const cached = s.toolLists.get(key)
      if (
        cached &&
        cached.permissionID === permissionID &&
        cached.configID === configID &&
        cached.hooksID === hooksID &&
        cached.providersID === providersID &&
        cached.routingRevision === revision.routingRevision &&
        cached.speedBucket === revision.speedBucket
      ) {
        s.toolLists.delete(key)
        s.toolLists.set(key, cached)
        return cached.value
      }
      const filtered = [...s.builtin, ...s.custom].filter((tool) => {
        if (input.agent.mode === "subagent") {
          if (tool.id === SubagentModelPreferTool.id || tool.id === SubagentModelSuppressTool.id) return false
          // Goals are a root-session feature: continuation skips subagent sessions
          // (parentID guard), so the tools would be half-functional noise in a child.
          if (tool.id === GoalGetTool.id || tool.id === GoalCreateTool.id || tool.id === GoalUpdateTool.id)
            return false
        }

        if (tool.id === WebSearchTool.id) {
          return !usesProviderHostedWebSearch(input.providerID)
        }

        if (tool.id === ApplyPatchTool.id) return false
        if (tool.id === EditTool.id || tool.id === WriteTool.id) return true

        return true
      })

      const value = yield* Effect.forEach(
        filtered,
        Effect.fnUntraced(function* (tool: Tool.Def) {
          using _ = log.time(tool.id)
          const output = {
            description: tool.description,
            parameters: tool.parameters,
          }
          yield* plugin.trigger("tool.definition", { toolID: tool.id }, output)
          const view =
            tool.id === ChimeraSwarmTool.id
              ? autoBackgroundView(input.modelID)
              : tool.id === ToolSearchTool.id
                ? disclosureOffToolSearchView(input.modelID, cfg.tool_search)
                : undefined
          return {
            id: tool.id,
            description: [
              view?.description ?? output.description,
              tool.id === TaskTool.id || tool.id === ChimeraSwarmTool.id || tool.id === OrchestrateTool.id
                ? yield* describeTask(input.agent)
                : undefined,
            ]
              .filter(Boolean)
              .join("\n"),
            parameters: view?.parameters ?? output.parameters,
            execute: tool.execute,
            formatValidationError: view?.formatValidationError ?? tool.formatValidationError,
          }
        }),
        { concurrency: "unbounded" },
      )
      s.toolLists.delete(key)
      s.toolLists.set(key, {
        permissionID,
        configID,
        hooksID,
        providersID,
        routingRevision: revision.routingRevision,
        speedBucket: revision.speedBucket,
        value,
      })
      while (s.toolLists.size > TOOL_LIST_CACHE_MAX) {
        const oldest = s.toolLists.keys().next().value
        if (oldest === undefined || oldest === key) break
        s.toolLists.delete(oldest)
      }
      return value
    })

    const named: Interface["named"] = Effect.fn("ToolRegistry.named")(function* () {
      const s = yield* InstanceState.get(state)
      return { task: s.task, read: s.read }
    })

    return Service.of({ ids, all, named, tools })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  Layer.provide(
    layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Config.defaultLayer,
          ConfigSubagentRouting.defaultLayer,
          DelegationLimiter.defaultLayer,
          BackgroundJob.defaultLayer,
        ),
      ),
      Layer.provide(Auth.defaultLayer),
      Layer.provide(Plugin.defaultLayer),
      Layer.provide(Question.defaultLayer),
      Layer.provide(Todo.defaultLayer),
      Layer.provide(Layer.mergeAll(WorkBrief.defaultLayer, Goal.defaultLayer, ToolSearch.defaultLayer)),
      Layer.provide(Skill.defaultLayer),
      Layer.provide(Agent.defaultLayer),
      Layer.provide(Session.defaultLayer),
      Layer.provide(Provider.defaultLayer),
      Layer.provide(Layer.mergeAll(LSP.defaultLayer, Ledger.defaultLayer)),
      Layer.provide(Instruction.defaultLayer),
      Layer.provide(AppFileSystem.defaultLayer),
      Layer.provide(Bus.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Format.defaultLayer),
      Layer.provide(CrossSpawnSpawner.defaultLayer),
      Layer.provide(Ripgrep.defaultLayer),
      Layer.provide(Truncate.defaultLayer),
      Layer.provide(BrowserRuntime.defaultLayer),
    ),
    MemoryManagement.defaultLayer,
  ),
)

export * as ToolRegistry from "./registry"
