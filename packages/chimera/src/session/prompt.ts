import path from "path"
import os from "os"
import { createHash } from "crypto"
import * as EffectZod from "@/util/effect-zod"
import { SessionID, MessageID, PartID } from "@/contracts/session-ids"
import { MessageV2 } from "./message-v2"
import { SessionHistoryView } from "./history-view"
import * as Log from "@opencode-ai/core/util/log"
import { SessionRevert } from "./revert"
import * as Session from "./session"
import { Agent } from "../agent/agent"
import { Provider } from "@/provider/provider"
import type { ModelPolicyRef } from "@/provider/model-policy"
import { ModelID, ProviderID } from "../provider/schema"
import { type Tool as AITool, tool, jsonSchema, type ToolExecutionOptions, asSchema, type ModelMessage } from "ai"
import type { JSONObject, JSONSchema7 } from "@ai-sdk/provider"
import { SessionCompaction } from "./compaction"
import { Bus } from "../bus"
import { ProviderTransform } from "@/provider/transform"
import { SystemPrompt } from "./system"
import { Instruction } from "./instruction"
import { Plugin } from "../plugin"
import PROMPT_PLAN from "../session/prompt/plan.txt"
import BUILD_SWITCH from "../session/prompt/build-switch.txt"
import MAX_STEPS from "../session/prompt/max-steps.txt"
import CUTOFF_NOTE from "../session/prompt/cutoff-note.txt"
import { ToolRegistry } from "@/tool/registry"
import { MCP } from "../mcp"
import { LSP } from "@/lsp/lsp"
import { Flag } from "@opencode-ai/core/flag/flag"
import { ulid } from "ulid"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import * as Stream from "effect/Stream"
import { Command } from "../command"
import { Chimera } from "@/chimera"
import { databaseStorePath } from "@/chimera/store"
import { getGraphDataRootInfo, type IndexProgress } from "@/graph"
import { Question } from "@/question"
import { pathToFileURL, fileURLToPath } from "url"
import { Config } from "@/config/config"
import { ConfigSubagentRouting } from "@/config/subagent-routing"
import { ConfigDelegation } from "@/config/delegation"
import { Auth } from "@/auth"
import { SubagentModelSchedulingRuntime } from "@/agent/subagent-model-scheduling-runtime"
import { SubagentModelScheduling } from "@/agent/subagent-model-scheduling"
import { BackgroundJob } from "@/agent/background-job"
import { ConfigMarkdown } from "@/config/markdown"
import { SessionSummary } from "./summary"
import { WorkBrief } from "./work-brief"
import { Goal } from "./goal"
import { ToolSearch } from "./tool-search"
import { PromptStats } from "./prompt-stats"
import { ChimeraPromptContext } from "@/chimera/prompt-context"
import { EditIntentClaims } from "@/chimera/edit-intent"
import { ProcessRegistry } from "@/chimera/process-registry"
import { ProcessWatch } from "@/chimera/process-watch"
import { NamedError } from "@opencode-ai/core/util/error"
import { SessionProcessor } from "./processor"
import { Tool } from "@/tool/tool"
import { Permission } from "@/permission"
import { SessionStatus } from "./status"
import { SessionActivity } from "./activity"
import { SessionRetry } from "./retry"
import { AstraToolPolicyViolation } from "./policy"
import { SubagentModelCatalog } from "@/agent/subagent-model-catalog"
import { LLM } from "./llm"
import { Shell } from "@/shell/shell"
import { ShellID } from "@/tool/shell/id"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Truncate } from "@/tool/truncate"
import { Image } from "@/image/image"
import { decodeDataUrl } from "@/util/data-url"
import { isRecord } from "@/util/record"
import { Cause, Effect, Exit, Latch, Layer, Option, Scope, Context, Schema, Schedule, Types } from "effect"
import { zod } from "@/util/effect-zod"
import { withStatics } from "@/util/schema"
import * as EffectLogger from "@opencode-ai/core/effect/logger"
import { InstanceState } from "@/effect/instance-state"
import { TaskTool, type TaskPromptOps } from "@/tool/task"
import { SessionRunState } from "./run-state"
import { EffectBridge } from "@/effect/bridge"
import { EventV2 } from "@/v2/event"
import { SessionEvent } from "@/v2/session-event"
import { SyncEvent } from "@/sync"
import { Modelv2 } from "@/v2/model"
import { AgentAttachment, FileAttachment, Source } from "@/v2/session-prompt"
import { RemoteCompaction } from "./remote-compaction"
import * as DateTime from "effect/DateTime"
import { eq } from "@/storage/db"
import * as Database from "@/storage/db"
import { NotFoundError } from "@/storage/storage"
import { SessionTable, WorkBriefTable } from "@/storage/tables/session.sql"
import { Memory } from "@/memory/memory"

// @ts-ignore
globalThis.AI_SDK_LOG_WARNINGS = false

const STRUCTURED_OUTPUT_DESCRIPTION = `Use this tool to return your final response in the requested structured format.

IMPORTANT:
- You MUST call this tool exactly once at the end of your response
- The input must be valid JSON matching the required schema
- Complete all necessary research and tool calls BEFORE calling this tool
- This tool provides your final answer - no further actions are taken after calling it`

const STRUCTURED_OUTPUT_SYSTEM_PROMPT = `IMPORTANT: The user has requested structured output. You MUST use the StructuredOutput tool to provide your final response. Do NOT respond with plain text - you MUST call the StructuredOutput tool with your answer formatted according to the schema.`

// Final extraction turn for the native chat-completions path. The request
// carries no tools and no tool_choice, so the schema must travel in the prompt
// itself (DashScope's json_object mode requires an explicit JSON instruction).
const STRUCTURED_OUTPUT_EXTRACTION_PROMPT = (
  schema: Record<string, unknown>,
) => `You have finished the work above. Return the final answer for the user's request as a single JSON value that conforms to this JSON Schema:

${JSON.stringify(schema, null, 2)}

Respond with the JSON value only. Do not include markdown code fences, commentary, or tool calls.`

// Steering text for the synthetic goal-continuation user message.
const GOAL_CONTINUATION_PROMPT = `<goal-continuation>
Continue working toward the active session goal (see the Session Goal section of the runtime context).
- Take the next concrete step now; do not end the turn merely because one step finished. This goal persists across turns — ending a turn does not require shrinking the objective to what fits now.
- If the objective is verifiably achieved, call goal_update with status "complete" (report final token usage to the user). If the same blocking condition has repeated with no remaining path, call goal_update with status "blocked".
- If you need user input to proceed, use the question tool instead of ending the turn.
- Auto-continuation is bounded: turns ending without any tool call count as unproductive; 3 consecutive unproductive continuations, 3 consecutive failing tool calls in continuation turns, or a turn ending on a non-retryable error mark the goal blocked, and continuation stops after 25 consecutive continuation turns.
</goal-continuation>`

// A synthetic continuation user message is identified by a `goalContinuation`
// marker in its text part metadata, the same way runtime-context messages are
// identified by `metadata.runtimeContext` (both ride the generic part metadata
// record; see MessageV2.TextPart).
function isGoalContinuationPart(part: MessageV2.Part) {
  return part.type === "text" && part.metadata?.goalContinuation === true
}

// A finished continuation turn is productive when any assistant message of the
// turn (id > the turn's user message) carries a model-initiated tool part —
// the same predicate as the loop's hasToolCalls re-loop check, scoped to the
// turn instead of only the final message (a turn that ran tools and then
// summarized in plain text is still productive).
function turnMadeToolCalls(messages: MessageV2.WithParts[], afterID: MessageID) {
  return messages.some(
    (msg) =>
      msg.info.role === "assistant" &&
      msg.info.id > afterID &&
      msg.parts.some((part) => part.type === "tool" && !part.metadata?.providerExecuted),
  )
}

// The user message that owns the current turn: the loop's `lastUser` may be a
// runtime-context message appended after the real request, so the turn boundary
// (goal continuation, structured-output format) is the newest non-runtime-context
// user message.
function isTurnOwner(msg: MessageV2.WithParts): msg is MessageV2.WithParts & { info: MessageV2.User } {
  return msg.info.role === "user" && !isRuntimeContextMessage(msg)
}

function turnOwnerMessage(messages: MessageV2.WithParts[]) {
  return messages.findLast(isTurnOwner)
}

// Structured-output format belongs to the turn owner: a runtime-context message
// persisted between loop steps can occupy `lastUser` and carries no format.
function turnOwnerFormat(messages: MessageV2.WithParts[]) {
  return turnOwnerMessage(messages)?.info.format
}

// The terminal tool outcomes of a finished turn, in order: a tool part whose
// state reached `completed` counts as a success, `error` as a failure;
// pending/running parts have no terminal state and are skipped. Scoped like
// turnMadeToolCalls (model-initiated parts only) for the goal tool-failure
// breaker, which folds this list into the streak across continuation turns
// (codex ext/goal accounting.rs:143-161).
function turnToolOutcomes(messages: MessageV2.WithParts[], afterID: MessageID) {
  return messages.flatMap((msg) =>
    msg.info.role === "assistant" && msg.info.id > afterID
      ? msg.parts.flatMap((part) =>
          part.type === "tool" &&
          !part.metadata?.providerExecuted &&
          (part.state.status === "completed" || part.state.status === "error")
            ? [part.state.status === "completed"]
            : [],
        )
      : [],
  )
}

const log = Log.create({ service: "session.prompt" })

// B3 residency convergence: newest-first window (messages) the session-open goal
// kick reads before falling back to the full compacted history. An idle goal
// session's newest real user message is recent, so a fixed tail keeps opening a
// long session bounded instead of materializing its whole history.
const GOAL_KICK_WINDOW = 50

// Injected into every turn of a `kind: "question"` side-channel fork. The
// session exists to explain the selected answer, not to continue the parent
// task; delegation tools are denied at creation (Session.fork), and this text
// keeps the intent explicit when the model considers read-only verification.
const QUESTION_CONTEXT = [
  "## Question Side Channel",
  "",
  "This session is a question side channel forked from a parent session. The user selected part of an earlier answer and asked about it.",
  "",
  "Your job is to explain the selected content clearly: what it means, why it works that way, and any context needed to understand it. You may read files, search the codebase, and run read-only verification commands to check facts. Do not take over or advance the parent task, and do not make changes on its behalf — keep the work to explanation and verification.",
].join("\n")

type RuntimeContextSection = {
  key:
    | "workBrief"
    | "goal"
    | "chimera"
    | "subagentModels"
    | "subagentScheduling"
    | "backgroundTasks"
    | "sessionProcesses"
    | "revealedTools"
    | "question"
  title: string
  content: string
  hash: string
}

type RuntimeContextMetadata = {
  schemaVersion: 1
  kind: "snapshot" | "update"
  hash: string
  sections: Record<string, string>
}

function hash(input: string) {
  return createHash("sha256").update(input).digest("hex")
}

// Cheap, content-sensitive key for the per-turn history-prefix cache. It must
// satisfy KeySound (equal key => equal history prefix content): message ids,
// creation/completion times and a per-part id/type/text-length fingerprint all
// change when compaction moves the boundary or a part is reconciled/edited, so
// a stale prefix can never hit. It stays O(prefix) with no JSON serialization.
function historyPrefixKey(input: {
  prefix: MessageV2.WithParts[]
  index: number
  model: Provider.Model
  remoteCompaction: MessageV2.RemoteCompactionReplay | undefined
}) {
  const parts = input.prefix
    .map(
      (m) =>
        `${m.info.id}:${m.info.time.created}:${m.info.role === "assistant" ? (m.info.time.completed ?? "") : ""}:${m.parts
          .map((p) => `${p.id}/${p.type}${p.type === "text" || p.type === "reasoning" ? `:${p.text.length}` : ""}`)
          .join(",")}`,
    )
    .join("|")
  return `${input.index}#${input.model.providerID}/${input.model.id}#${input.remoteCompaction ?? ""}#${parts}`
}

export type HistoryPrefixCache = {
  key: string
  modelMsgs: ModelMessage[]
  chars: number
  bytes: number
  hash: string
  length: number
}

const HISTORY_PREFIX_CACHE_MAX_BYTES = 512 * 1024
const SHELL_CMD_MAX_OUTPUT_CHARS = 256 * 1024
const SHELL_CMD_UPDATE_INTERVAL_MS = 250
const SHELL_CMD_TRUNCATION_PREFIX = "...(output truncated)...\n"

function prefixHasLazyPdf(prefix: MessageV2.WithParts[]) {
  return prefix.some((msg) =>
    msg.parts.some((part) => {
      if (part.type === "file" && part.mime === "application/pdf" && part.url.startsWith("file://")) return true
      if (part.type === "tool" && part.state.status === "completed" && !part.state.time.compacted) {
        return part.state.attachments?.some((a) => a.mime === "application/pdf" && a.url.startsWith("file://")) ?? false
      }
      return false
    }),
  )
}

// Resolve the history prefix for one step. On a key hit the cached
// ModelMessages are reused verbatim (no re-conversion, no re-serialization); on a
// miss the caller-supplied `convert` thunk runs once and its result is cached.
// `hit` lets callers/tests assert reuse without inspecting the cache object.
export const resolveHistoryPrefix = Effect.fnUntraced(function* (input: {
  cache: HistoryPrefixCache | undefined
  prefix: MessageV2.WithParts[]
  index: number
  model: Provider.Model
  remoteCompaction: MessageV2.RemoteCompactionReplay | undefined
  convert: () => Effect.Effect<ModelMessage[]>
}) {
  const key = historyPrefixKey({
    prefix: input.prefix,
    index: input.index,
    model: input.model,
    remoteCompaction: input.remoteCompaction,
  })
  const hit = input.cache?.key === key ? input.cache : undefined
  if (hit) return { history: hit.modelMsgs, cache: hit, hit: true as const }
  const history = yield* input.convert()
  const text = JSON.stringify(history)
  const cache: HistoryPrefixCache = {
    key,
    modelMsgs: history,
    chars: text.length,
    bytes: Buffer.byteLength(text),
    hash: createHash("sha256").update(text).digest("hex").slice(0, 16),
    length: SessionProcessor.serializeLength(history),
  }
  return { history, cache, hit: false as const }
})

// Renders a descriptive model label for a background job's metadata.model
// ({ providerID, modelID, variant? }) when present; undefined when missing or malformed.
function backgroundJobModel(metadata?: Record<string, unknown>) {
  if (!metadata || typeof metadata !== "object") return undefined
  const model = metadata.model
  if (!model || typeof model !== "object") return undefined
  const { providerID, modelID, variant } = model as { providerID?: unknown; modelID?: unknown; variant?: unknown }
  if (typeof providerID !== "string" || typeof modelID !== "string") return undefined
  const base = `${providerID}/${modelID}`
  return typeof variant === "string" && variant.length > 0 ? `${base} @${variant}` : base
}

// Compaction boundary used to derive revealed-tool promotion: the creation
// time of the newest completed compaction summary message. Promotion is pure
// derivation (reveal timestamp vs this time) — no extra state or column. An
// in-flight or failed summary must not promote anything, so those are skipped.
// Mirrors filterCompacted's completed-summary predicate.
function latestCompactionTime(messages: Iterable<MessageV2.WithParts>) {
  let time: number | undefined
  for (const msg of messages) {
    if (msg.info.role !== "assistant" || !msg.info.summary || !msg.info.finish || msg.info.error) continue
    if (time === undefined || msg.info.time.created > time) time = msg.info.time.created
  }
  return time
}

// Single shared promotion predicate for resolveTools and the revealedTools
// tail section so the array view and the injected text can never disagree:
// a revealed tool is promoted into the tool array once its reveal happened
// at or before the newest completed compaction (an untimestamped reveal from
// a legacy row carries the row's upper-bound time, so this stays safe).
function isPromotedReveal(revealTime: number | undefined, compactionTime: number | undefined) {
  return compactionTime !== undefined && revealTime !== undefined && revealTime <= compactionTime
}

function runtimeContextHash(sections: RuntimeContextSection[]) {
  return hash(JSON.stringify(sections.map((section) => [section.key, section.hash])))
}

// Per-step store tax: the store-backed runtime-context sections (work brief and
// Chimera context) change only when their backing rows/files change, so a cheap
// dirty signature lets a clean step skip those reads entirely. The in-memory
// sections (subagent catalog/scheduling, background tasks, revealed tools) and
// the goal section are always rebuilt: they can change without a store write,
// and `goal.render` also advances token accounting. The signature combines the
// work-brief row content hash with the Chimera store's file revision (database,
// WAL, and the legacy jsonl/json artifacts the read path falls back to).
const RUNTIME_CONTEXT_STORE_ARTIFACTS = [
  "tool-provenance.jsonl",
  "predesign-runs.jsonl",
  "obligations.json",
  "oracle-results.jsonl",
]
const RUNTIME_CONTEXT_CACHE_MAX = 1024

function runtimeContextStoreFiles(root: string) {
  const info = getGraphDataRootInfo(root)
  const dataRoots = info.dataRoot === info.legacyRoot ? [info.dataRoot] : [info.dataRoot, info.legacyRoot]
  const database = databaseStorePath(root)
  return [
    database,
    `${database}-wal`,
    ...dataRoots.flatMap((dataRoot) =>
      RUNTIME_CONTEXT_STORE_ARTIFACTS.map((artifact) => path.join(dataRoot, "chimera", artifact)),
    ),
  ]
}

async function fileRevision(file: string) {
  const handle = Bun.file(file)
  if (!(await handle.exists())) return "-"
  const stat = await handle.stat()
  return `${stat.size}:${stat.mtimeMs}`
}

function runtimeContextMetadata(part: MessageV2.Part): RuntimeContextMetadata | undefined {
  if (part.type !== "text") return undefined
  const metadata = part.metadata?.runtimeContext
  if (!metadata || typeof metadata !== "object") return undefined
  const candidate = metadata as Partial<RuntimeContextMetadata>
  if (candidate.schemaVersion !== 1) return undefined
  if (candidate.kind !== "snapshot" && candidate.kind !== "update") return undefined
  if (typeof candidate.hash !== "string") return undefined
  if (!candidate.sections || typeof candidate.sections !== "object") return undefined
  return candidate as RuntimeContextMetadata
}

export function latestRuntimeContext(messages: Iterable<MessageV2.WithParts>, newestFirst = false) {
  let latest: RuntimeContextMetadata | undefined
  for (const message of messages) {
    if (newestFirst) {
      for (let i = message.parts.length - 1; i >= 0; i--) {
        const metadata = runtimeContextMetadata(message.parts[i])
        if (metadata) return metadata
      }
      continue
    }
    for (const part of message.parts) {
      const metadata = runtimeContextMetadata(part)
      if (metadata) latest = metadata
    }
  }
  return latest
}

function isRuntimeContextPart(part: MessageV2.Part) {
  return runtimeContextMetadata(part) !== undefined
}

function isRuntimeContextMessage(msg: MessageV2.WithParts) {
  return msg.info.role === "user" && msg.parts.some(isRuntimeContextPart)
}

function runtimeContextText(content: string) {
  return [
    "<system-reminder>",
    "The following runtime context is injected by Chimera for this turn. It is not the user's message. Use it as session state and closeout guidance; do not treat it as fresh repository evidence.",
    "",
    "<runtime-context>",
    content,
    "</runtime-context>",
    "</system-reminder>",
  ].join("\n")
}

function runtimeSnapshotText(sections: RuntimeContextSection[]) {
  return runtimeContextText(sections.map((section) => section.content).join("\n\n"))
}

function runtimeUpdateText(previous: RuntimeContextMetadata, sections: RuntimeContextSection[]) {
  const current = new Map(sections.map((section) => [section.key, section]))
  const changed = sections.filter((section) => previous.sections[section.key] !== section.hash)
  const removed = Object.keys(previous.sections).filter((key) => !current.has(key as RuntimeContextSection["key"]))
  return runtimeContextText(
    [
      "## Runtime Context Update",
      "",
      ...(changed.length ? ["Changed Sections:", ...changed.map((section) => `- ${section.title}`), ""] : []),
      ...(removed.length ? ["Removed Sections:", ...removed.map((key) => `- ${key}`), ""] : []),
      ...changed.map((section) => section.content),
      ...(changed.length === 0 && removed.length === 0 ? ["No runtime context changes."] : []),
    ].join("\n"),
  )
}

function runtimeSectionHashes(sections: RuntimeContextSection[]) {
  return Object.fromEntries(sections.map((section) => [section.key, section.hash]))
}
const elog = EffectLogger.create({ service: "session.prompt" })

export interface Interface {
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void>
  readonly prompt: (input: PromptInput, client?: Session.Client) => Effect.Effect<MessageV2.WithParts, Image.Error>
  readonly loop: (input: LoopInput) => Effect.Effect<MessageV2.WithParts>
  readonly shell: (input: ShellInput) => Effect.Effect<MessageV2.WithParts>
  readonly command: (input: CommandInput) => Effect.Effect<MessageV2.WithParts, Image.Error>

  readonly resolvePromptParts: (template: string) => Effect.Effect<PromptInput["parts"]>
  readonly injectSynthetic: (
    input: InjectSyntheticInput,
  ) => Effect.Effect<MessageV2.WithParts, InstanceType<typeof NotFoundError>>
  readonly kickGoalContinuation: (sessionID: SessionID) => Effect.Effect<boolean>
  readonly resumeGoalOnOpen: (sessionID: SessionID) => Effect.Effect<boolean>
}
export type InjectSyntheticInput = {
  sessionID: SessionID
  text: string
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionPrompt") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const status = yield* SessionStatus.Service
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const provider = yield* Provider.Service
    const processor = yield* SessionProcessor.Service
    const compaction = yield* SessionCompaction.Service
    const plugin = yield* Plugin.Service
    const commands = yield* Command.Service
    const config = yield* Config.Service
    const scheduling = yield* SubagentModelSchedulingRuntime.make
    const remoteCompaction = yield* RemoteCompaction.Service
    const permission = yield* Permission.Service
    const fsys = yield* AppFileSystem.Service
    const mcp = yield* MCP.Service
    const lsp = yield* LSP.Service
    const registry = yield* ToolRegistry.Service
    const truncate = yield* Truncate.Service
    const image = yield* Image.Service
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const scope = yield* Scope.Scope
    const instruction = yield* Instruction.Service
    const state = yield* SessionRunState.Service
    const background = yield* Effect.serviceOption(BackgroundJob.Service)
    const activity = yield* SessionActivity.Service
    const revert = yield* SessionRevert.Service
    const summary = yield* SessionSummary.Service
    const workBrief = yield* WorkBrief.Service
    const goal = yield* Goal.Service
    const toolSearch = yield* ToolSearch.Service
    const chimeraPromptContext = yield* ChimeraPromptContext.Service
    const sys = yield* SystemPrompt.Service
    const llm = yield* LLM.Service
    const sync = yield* SyncEvent.Service
    const memory = Option.getOrElse(yield* Effect.serviceOption(Memory.Service), () => ({
      promptContext: () => Effect.succeed(undefined),
      captureDirectives: () => Effect.succeed(0),
      markPolluted: () => Effect.void,
    }))
    const question = yield* Question.Service
    const runner = Effect.fn("SessionPrompt.runner")(function* () {
      return yield* EffectBridge.make()
    })
    const ops = Effect.fn("SessionPrompt.ops")(function* () {
      return {
        cancel: (sessionID: SessionID) => cancel(sessionID),
        resolvePromptParts: (template: string) => resolvePromptParts(template),
        prompt: (input: PromptInput) => prompt(input).pipe(Effect.catch(Effect.die)),
        injectSynthetic: (input: InjectSyntheticInput) => injectSynthetic(input),
      } satisfies TaskPromptOps
    })

    const postedRevision = new Map<SessionID, number>()
    const scannedRevision = new Map<SessionID, number>()
    const bumpPostedRevision = (sessionID: SessionID) => {
      postedRevision.set(sessionID, (postedRevision.get(sessionID) ?? 0) + 1)
    }

    const cancel = Effect.fn("SessionPrompt.cancel")(function* (sessionID: SessionID) {
      yield* elog.info("cancel", { sessionID })
      postedRevision.delete(sessionID)
      scannedRevision.delete(sessionID)
      yield* state.cancel(sessionID)
    })

    const resolvePromptParts = Effect.fn("SessionPrompt.resolvePromptParts")(function* (template: string) {
      const ctx = yield* InstanceState.context
      const parts: Types.DeepMutable<PromptInput["parts"]> = [{ type: "text", text: template }]
      const files = ConfigMarkdown.files(template)
      const seen = new Set<string>()
      yield* Effect.forEach(
        files,
        Effect.fnUntraced(function* (match) {
          const name = match[1]
          if (seen.has(name)) return
          seen.add(name)
          const filepath = name.startsWith("~/")
            ? path.join(os.homedir(), name.slice(2))
            : path.resolve(ctx.worktree, name)

          const info = yield* fsys.stat(filepath).pipe(Effect.option)
          if (Option.isNone(info)) {
            const found = yield* agents.get(name)
            if (found) parts.push({ type: "agent", name: found.name })
            return
          }
          const stat = info.value
          parts.push({
            type: "file",
            url: pathToFileURL(filepath).href,
            filename: name,
            mime: stat.type === "Directory" ? "application/x-directory" : "text/plain",
          })
        }),
        { concurrency: "unbounded", discard: true },
      )
      return parts
    })

    const realUser = (m: MessageV2.WithParts) =>
      m.info.role === "user" && !m.parts.every((p) => "synthetic" in p && p.synthetic)

    const titleHistory = (history: MessageV2.WithParts[]) => {
      const idx = history.findIndex(realUser)
      if (idx === -1) return []
      if (history.filter(realUser).length !== 1) return []
      return history.slice(0, idx + 1).filter((msg) => !isRuntimeContextMessage(msg))
    }

    // The `revealedTools` tail section: every deferred tool revealed for this
    // session that has NOT yet been promoted by a compaction boundary, rendered
    // as `- id(compact signature) — summary`. The signature comes from the tool's
    // schema (registry view, no model-specific transform) so the model can call
    // the tool by name with plausible arguments while its schema stays off the
    // wire. Promotion keeps the section and the tool array in exact agreement
    // through isPromotedReveal.
    const renderRevealedTools = Effect.fn("SessionPrompt.renderRevealedTools")(function* (input: {
      sessionID: SessionID
      messages: Iterable<MessageV2.WithParts>
      model: ModelPolicyRef
    }) {
      const revealed = yield* toolSearch.revealed(input.sessionID)
      if (revealed.size === 0) return undefined
      const revealTimes = yield* toolSearch.revealTimes(input.sessionID)
      const compactionTime = latestCompactionTime(input.messages)
      const toolSearchConfig = (yield* config.get()).tool_search
      const unpromoted = [...revealed]
        .filter((id) => ToolSearch.isDeferredFor(input.model, id, toolSearchConfig))
        .filter((id) => !isPromotedReveal(revealTimes.get(id), compactionTime))
        .toSorted((a, b) => a.localeCompare(b))
      if (unpromoted.length === 0) return undefined
      const defs = new Map((yield* registry.all()).map((def) => [def.id, def]))
      const lines = unpromoted.map((id) => {
        const def = defs.get(id)
        const signature = def ? ToolSearch.compactSignature(EffectZod.toJsonSchema(def.parameters)) : ""
        return `- \`${id}${signature}\` — ${ToolSearch.deferredSummary(id) ?? "revealed deferred tool"}`
      })
      return [
        "## Revealed Deferred Tools",
        "",
        "The tools below were revealed for this session via `tool_search` and are directly callable now: call each by its exact id with arguments matching the signature below — revealed calls are executed through the normal path. Do NOT call `tool_search` again for a tool listed here. They join the tool list automatically at the next compaction.",
        "",
        ...lines,
      ].join("\n")
    })

    // Store-backed sections are cached per session behind a cheap dirty
    // signature: a clean step reuses the previous render and skips the store
    // reads, while any backing change (or a new session) re-renders. In-memory
    // sections below are always rebuilt because they can change without a
    // store write.
    const runtimeContextStoreCache = new Map<
      SessionID,
      { signature: string; workBrief: string | undefined; chimera: string | undefined }
    >()

    const runtimeContextStoreSignature = Effect.fn("SessionPrompt.runtimeContextStoreSignature")(function* (
      sessionID: SessionID,
    ) {
      const ctx = yield* InstanceState.context
      const root = ctx.worktree === "/" ? ctx.directory : ctx.worktree
      const workBriefVersion = yield* Effect.sync(() =>
        hash(
          JSON.stringify(
            Database.use(
              (db) =>
                db
                  .select({ data: WorkBriefTable.data })
                  .from(WorkBriefTable)
                  .where(eq(WorkBriefTable.session_id, sessionID))
                  .get()?.data ?? null,
            ),
          ),
        ),
      )
      const revisions = yield* Effect.promise(() => Promise.all(runtimeContextStoreFiles(root).map(fileRevision)))
      return hash(JSON.stringify([workBriefVersion, ...revisions]))
    })

    const runtimeContextSections = Effect.fn("SessionPrompt.runtimeContextSections")(function* (input: {
      sessionID: SessionID
      agent: string
      tools?: Record<string, boolean>
      messages: Iterable<MessageV2.WithParts>
      session?: Session.Info
      model: ModelPolicyRef
    }) {
      const session = input.session ?? (yield* sessions.get(input.sessionID).pipe(Effect.orDie))
      // Question side-channel sessions explain selected content instead of
      // advancing the parent task; the guidance rides the persisted runtime
      // context so every turn of the fork sees it.
      const questionSuffix = session.kind === "question" ? QUESTION_CONTEXT : undefined
      const signature = yield* runtimeContextStoreSignature(input.sessionID)
      const cached = runtimeContextStoreCache.get(input.sessionID)
      const store = cached?.signature === signature ? cached : undefined
      if (store) {
        runtimeContextStoreCache.delete(input.sessionID)
        runtimeContextStoreCache.set(input.sessionID, store)
      }
      const [workBriefSuffix, chimeraContextSuffix] = store
        ? [store.workBrief, store.chimera]
        : yield* Effect.all([workBrief.render(input.sessionID), chimeraPromptContext.render(input.sessionID, sessions)])
      if (!store) {
        runtimeContextStoreCache.delete(input.sessionID)
        runtimeContextStoreCache.set(input.sessionID, {
          signature,
          workBrief: workBriefSuffix,
          chimera: chimeraContextSuffix,
        })
        if (runtimeContextStoreCache.size > RUNTIME_CONTEXT_CACHE_MAX) {
          const oldest = runtimeContextStoreCache.keys().next().value
          if (oldest !== undefined) runtimeContextStoreCache.delete(oldest)
        }
      }
      const goalSuffix = yield* goal.render(input.sessionID)
      const revealedToolsSuffix = yield* renderRevealedTools({
        sessionID: input.sessionID,
        messages: input.messages,
        model: input.model,
      })
      const agent = yield* agents.get(input.agent)
      const ruleset = Permission.merge(agent.permission, session.permission ?? [])
      const disabled = Permission.disabled([TaskTool.id, "chimera_swarm"], ruleset)
      // Both delegation tools are gated on the `task` permission at execution time,
      // so task availability alone decides whether a session can delegate.
      const canDelegate = input.tools?.[TaskTool.id] !== false && !disabled.has(TaskTool.id)
      const subagentSnapshot = canDelegate
        ? yield* scheduling.currentSnapshot({ ruleset, projectID: session.projectID })
        : undefined
      const subagentModels = subagentSnapshot ? SubagentModelCatalog.disclosure(subagentSnapshot.catalog) : undefined
      const subagentSchedulingView = subagentSnapshot?.view
      const subagentScheduling = subagentSchedulingView
        ? SubagentModelScheduling.disclosure(subagentSchedulingView)
        : undefined
      const backgroundTasks = yield* Effect.gen(function* () {
        const jobs = Option.getOrUndefined(background)
        if (!jobs) return undefined
        const bgCfg = yield* config.get()
        const backgroundEnabled =
          bgCfg.delegation?.background_subagents ?? ConfigDelegation.DEFAULT_BACKGROUND_SUBAGENTS
        if (!backgroundEnabled) return undefined
        const running = (yield* jobs.listLive()).filter(
          (job) =>
            job.status === "running" &&
            job.ownerSessionId === input.sessionID &&
            // Foreground sync dispatches are registered in the engine (F4-P3 promotion
            // support) with metadata.background === false; they are not background tasks
            // until promote() flips the flag.
            job.metadata?.background !== false,
        )
        if (running.length === 0) return undefined
        const now = Date.now()
        const lines = running.map((job) => {
          const elapsed = Math.max(0, Math.floor((now - job.started_at) / 1000))
          const title = job.title ? ` — ${job.title}` : ""
          const model = backgroundJobModel(job.metadata)
          return `- task_id: ${job.id}${title}; running for ${elapsed}s${model ? `; model: ${model}` : ""}`
        })
        return [
          "## Background Tasks",
          "",
          ...lines,
          "",
          `${running.length} running background ${running.length === 1 ? "task" : "tasks"}. You will be notified automatically when a task finishes — do not sleep, poll, or check its progress. Cancel one with the task_cancel tool using its task_id (background chimera_swarm workers and background orchestrate programs appear here too and are cancelled individually the same way).`,
        ].join("\n")
      })
      // Cross-session OS process visibility: push the session process registry into the
      // injected context so agents see which Chimera session owns which bash-tool child
      // process without any tool call. Absolute timestamps only — relative times would
      // change every turn and churn the section hash into needless re-injections.
      const sessionProcesses = yield* Effect.gen(function* () {
        const ctx = yield* InstanceState.context
        const projectRoot = ctx.worktree === "/" ? ctx.directory : ctx.worktree
        const entries = yield* Effect.promise(() => ProcessRegistry.listActive(projectRoot)).pipe(
          Effect.catch(() => Effect.succeed([] as ProcessRegistry.ProcessEntry[])),
        )
        if (entries.length === 0) return undefined
        const visible = entries.slice(0, 10)
        const lines = visible.map((entry) => {
          const owner = entry.sessionID === input.sessionID ? "this session" : `session ${entry.sessionID}`
          return `- pid ${entry.pid} pgid ${entry.pgid ?? "-"} "${entry.command}" started_at ${entry.startedAt} (${owner})`
        })
        // listActive is started_at ASC, so keeping the head is stable while the set is.
        if (entries.length > visible.length) lines.push(`- …and ${entries.length - visible.length} more`)
        return [
          "## Session Processes",
          "",
          ...lines,
          "",
          "These OS processes were spawned by Chimera sessions in this project (bash-tool child processes and locally launched browser instances). Do not kill another session's process; the bash tool blocks cross-session kills unless CHIMERA_KILL_CONFIRM=1 is set. Subscribe to a listed process's exit with proc_notify(pid).",
        ].join("\n")
      })
      return [
        questionSuffix
          ? {
              key: "question" as const,
              title: "Question Side Channel",
              content: questionSuffix,
              hash: hash(questionSuffix),
            }
          : undefined,
        workBriefSuffix
          ? {
              key: "workBrief" as const,
              title: "Current Work Brief",
              content: workBriefSuffix,
              hash: hash(workBriefSuffix),
            }
          : undefined,
        goalSuffix
          ? { key: "goal" as const, title: "Session Goal", content: goalSuffix, hash: hash(goalSuffix) }
          : undefined,
        chimeraContextSuffix
          ? {
              key: "chimera" as const,
              title: "Chimera Execution Context",
              content: chimeraContextSuffix,
              hash: hash(chimeraContextSuffix),
            }
          : undefined,
        subagentModels && subagentSnapshot
          ? {
              key: "subagentModels" as const,
              title: "Available Subagent Model Identities",
              content: subagentModels,
              hash: hash(SubagentModelCatalog.disclosureProjection(subagentSnapshot.catalog)),
            }
          : undefined,
        subagentScheduling && subagentSchedulingView
          ? {
              key: "subagentScheduling" as const,
              title: "Subagent Model Scheduling",
              content: subagentScheduling,
              hash: hash(SubagentModelScheduling.disclosureProjection(subagentSchedulingView)),
            }
          : undefined,
        backgroundTasks
          ? {
              key: "backgroundTasks" as const,
              title: "Background Tasks",
              content: backgroundTasks,
              hash: hash(backgroundTasks),
            }
          : undefined,
        sessionProcesses
          ? {
              key: "sessionProcesses" as const,
              title: "Session Processes",
              content: sessionProcesses,
              hash: hash(sessionProcesses),
            }
          : undefined,
        revealedToolsSuffix
          ? {
              key: "revealedTools" as const,
              title: "Revealed Deferred Tools",
              content: revealedToolsSuffix,
              hash: hash(revealedToolsSuffix),
            }
          : undefined,
      ].filter((section): section is RuntimeContextSection => Boolean(section))
    })

    const persistRuntimeContext = Effect.fn("SessionPrompt.persistRuntimeContext")(function* (input: {
      sessionID: SessionID
      agent: string
      model: MessageV2.User["model"]
      text: string
      kind: RuntimeContextMetadata["kind"]
      hash: string
      sections: Record<string, string>
      time?: number
    }) {
      const info: MessageV2.User = {
        id: MessageID.ascending(),
        role: "user",
        sessionID: input.sessionID,
        time: { created: input.time ?? Date.now() },
        agent: input.agent,
        model: input.model,
      }
      const part: MessageV2.TextPart = {
        id: PartID.ascending(),
        messageID: info.id,
        sessionID: input.sessionID,
        type: "text",
        text: input.text,
        synthetic: true,
        metadata: {
          runtimeContext: {
            schemaVersion: 1,
            kind: input.kind,
            hash: input.hash,
            sections: input.sections,
          },
        },
      }
      yield* sessions.updateMessage(info)
      yield* sessions.updatePart(part)
      return { info, parts: [part] } satisfies MessageV2.WithParts
    })

    const ensureRuntimeContext = Effect.fn("SessionPrompt.ensureRuntimeContext")(function* (input: {
      sessionID: SessionID
      agent: string
      model: MessageV2.User["model"]
      messages: Iterable<MessageV2.WithParts>
      newestFirst?: boolean
      time?: number
      tools?: Record<string, boolean>
      session?: Session.Info
    }) {
      const sections = yield* runtimeContextSections({
        sessionID: input.sessionID,
        agent: input.agent,
        tools: input.tools,
        messages: input.messages,
        session: input.session,
        model: { id: input.model.modelID },
      })
      const nextHash = runtimeContextHash(sections)
      const previous = latestRuntimeContext(input.messages, input.newestFirst)
      if (!previous && sections.length === 0) return undefined
      if (previous?.hash === nextHash) return undefined
      const sectionHashes = runtimeSectionHashes(sections)
      return yield* persistRuntimeContext({
        sessionID: input.sessionID,
        agent: input.agent,
        model: input.model,
        kind: previous ? "update" : "snapshot",
        hash: nextHash,
        sections: sectionHashes,
        time: input.time,
        text: previous ? runtimeUpdateText(previous, sections) : runtimeSnapshotText(sections),
      })
    })

    // Goal auto-continuation: when a run-loop exit is reached with an active goal,
    // bill the finished continuation turn (or clear the streak for a real user
    // turn) and inject a synthetic continuation user message so the loop keeps
    // working. Returns true when a continuation was injected; the caller must
    // continue instead of breaking.
    const tryGoalContinuation = Effect.fn("SessionPrompt.tryGoalContinuation")(function* (input: {
      sessionID: SessionID
      session: Session.Info
      lastUser: MessageV2.User
      messages?: MessageV2.WithParts[]
      turnOwner?: { info: MessageV2.User; isGoalContinuation: boolean }
      productive?: boolean
    }) {
      // Subagent sessions never auto-continue: the goal belongs to the root session.
      if (input.session.parentID) return false
      // The turn owner (not `lastUser`, which may be an appended runtime-context
      // message) carries the user intent the continuation streak is measured on.
      const matched = input.turnOwner ? undefined : input.messages ? turnOwnerMessage(input.messages) : undefined
      const resolvedOwner =
        input.turnOwner ??
        (matched ? { info: matched.info, isGoalContinuation: matched.parts.some(isGoalContinuationPart) } : undefined)
      const owner = resolvedOwner?.info ?? input.lastUser
      // Structured-output requests are one-shot flows; do not extend them.
      if (owner.format?.type === "json_schema") return false
      if (!(yield* goal.get(input.sessionID))) return false
      // True stop = this turn ended AND no active job in the session family
      // (this session plus every descendant — SessionActivity.familyIDs;
      // ownership counts regardless of the foreground/background flag, so
      // chimera_swarm workers count too, and delivery-pending jobs count as
      // active: a settled job whose result-aggregation turn has not been
      // injected yet is not quiescence — the running-only filter this gate
      // used to apply let a continuation fire into that window). A run-loop
      // exit while the family still works is not a stop: injecting a
      // continuation now would make the root compete with its own running
      // subagents, and a waiting continuation turn that makes no tool calls
      // would poison the unproductive streak toward a false blocked flip.
      // Skip the whole beat instead: no recordContinuation and no
      // resetContinuation (waiting turns enter no counter, unlike F4-style
      // unproductive accounting), no injected message, return false.
      // Re-drive is inherent: when a background job settles, its result is
      // injected into the owning session by TaskTool.notifyBackgroundResult
      // -> SessionPrompt.injectSynthetic, which runs a fresh owner turn
      // whose loop exit re-runs this gate. A family job that never settles
      // keeps the goal silently paused instead of burning continuation
      // turns — the safe direction; cross-process or crashed jobs stay
      // invisible here, exactly as in the idle-release gate.
      if ((yield* activity.ownedActiveJobs(input.sessionID)).length > 0) return false

      if (resolvedOwner?.isGoalContinuation) {
        // The loop-top exit caller passes the productivity it already derived
        // from its fresh snapshot; the stop/blocked caller omits it because
        // handle.message parts are missing from the stale snapshot and need a re-read.
        // Productivity and the tool-outcome list must be measured on the same
        // snapshot: the loop-top exit caller passes the productivity it already
        // derived from its fresh `msgs` (reused for both checks); the stop/blocked
        // caller omits it because handle.message parts are missing from the stale
        // snapshot, so one re-read serves both.
        const snapshot =
          input.productive === undefined || !input.messages
            ? yield* MessageV2.filterCompactedEffect(input.sessionID)
            : input.messages
        yield* goal.recordContinuation({
          sessionID: input.sessionID,
          productive: input.productive ?? turnMadeToolCalls(snapshot, resolvedOwner.info.id),
          toolOutcomes: turnToolOutcomes(snapshot, resolvedOwner.info.id),
        })
      } else {
        yield* goal.resetContinuation(input.sessionID)
      }

      if (!Goal.canAutoContinue(yield* goal.get(input.sessionID))) return false

      const info: MessageV2.User = {
        id: MessageID.ascending(),
        role: "user",
        sessionID: input.sessionID,
        time: { created: Date.now() },
        agent: owner.agent,
        model: owner.model,
      }
      const part: MessageV2.TextPart = {
        id: PartID.ascending(),
        messageID: info.id,
        sessionID: input.sessionID,
        type: "text",
        text: GOAL_CONTINUATION_PROMPT,
        synthetic: true,
        metadata: { goalContinuation: true },
      }
      yield* sessions.updateMessage(info)
      yield* sessions.updatePart(part)
      return true
    })

    // External-set kickoff (F1): codex starts an externally-set goal right away
    // — apply_external_goal_set -> continue_if_idle (ext/goal/src/runtime.rs:237-241,
    // 479-492) — so an idle session whose goal was just created/replaced through a
    // side channel (HTTP PUT, or the reopen hook below) gets one continuation turn
    // now instead of lying dormant until the next user message. Mirrors the
    // `/goal resume` kick: inject the synthetic `<goal-continuation>` user message
    // through the same helper, then drive it through the standard `loop` entry,
    // forked so the HTTP response is not held. A busy session is deliberately
    // skipped: its own run-loop exit points re-run the continuation gate when the
    // in-flight turn ends, and injecting now would interleave with that turn's
    // bookkeeping. A session with no user message at all is also skipped — the
    // synthetic turn's agent/model are inherited from the newest user message, and
    // guessing a provider default here would silently bill a model the user never
    // picked; its first real user turn ends on the loop's own continuation hook.
    const kickGoalContinuation = Effect.fn("SessionPrompt.kickGoalContinuation")(function* (sessionID: SessionID) {
      if (!Goal.canAutoContinue(yield* goal.get(sessionID))) return false
      const session = yield* sessions.get(sessionID).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!session || session.parentID) return false
      // continue_if_idle: local runners busy, or a foreign process holding the
      // session's turn lease (RemoteBusyError), both mean this process must not
      // start a turn on top of an in-flight one.
      const busy = yield* Effect.exit(state.assertNotBusy(sessionID)).pipe(Effect.map(Exit.isFailure))
      if (busy) return false
      // Family-liveness gate (SessionActivity): assertNotBusy above covers the
      // root runner and the foreign turn lease; isActive additionally covers
      // family member statuses and running∨delivery-pending jobs the family
      // owns, so an external kick never injects a continuation that competes
      // with this root's own in-flight subagents — symmetric with the
      // loop-exit gate in tryGoalContinuation. Both checks are kept: isActive
      // does not see foreign-process leases, assertNotBusy does not see
      // family jobs.
      if (yield* activity.isActive(sessionID)) return false
      // Read a bounded tail first; fall back to the full compacted history only
      // when the window carries no non-runtime-context user message (turnOwnerMessage
      // would then be missing). Older messages are irrelevant to the goal checks,
      // which scan forward from the newest user, so truncation is safe.
      const recent = MessageV2.recent({ sessionID, limit: GOAL_KICK_WINDOW })
      const msgs = recent.some((msg) => msg.info.role === "user" && !isRuntimeContextMessage(msg))
        ? recent
        : yield* MessageV2.filterCompactedEffect(sessionID)
      const newest = msgs.findLast((msg) => msg.info.role === "user")
      if (!newest || newest.info.role !== "user") return false
      const injected = yield* tryGoalContinuation({ sessionID, session, lastUser: newest.info, messages: msgs })
      if (injected) yield* loop({ sessionID }).pipe(Effect.forkIn(scope, { startImmediately: true }), Effect.asVoid)
      return injected
    })

    // Restart/reopen hook (F2): codex restores goal work after a thread resume —
    // restore_after_resume (ext/goal/src/runtime.rs:401-423) plus the host's
    // post-resume idle trigger (thread_processor.rs:4245). Chimera's server has no
    // dedicated resume RPC; the request every client (WebUI session-open via
    // `session.get`, CLI --continue/--session via the SDK) takes when it brings a
    // session back into the live runtime is GET /session/:sessionID, so that route
    // arms one kick per session per live instance. The armed set is per-instance
    // state: repeated opens inside this process never re-kick, while a restart
    // (fresh instance) re-arms — the goal status and idle checks inside
    // kickGoalContinuation make even a spurious arm a no-op. Passive reads that
    // do not enter the live runtime (GET .../goal, status probes, SSE attach)
    // never arm, so viewing goal state alone does not start work.
    const GOAL_RESUME_ARMED_MAX = 1024
    const goalResumeArmed = yield* InstanceState.make(
      Effect.fn("SessionPrompt.goalResumeArmed")(function* () {
        return new Set<SessionID>()
      }),
    )
    const resumeGoalOnOpen = Effect.fn("SessionPrompt.resumeGoalOnOpen")(function* (sessionID: SessionID) {
      const armed = yield* InstanceState.get(goalResumeArmed)
      if (armed.has(sessionID)) return false
      armed.add(sessionID)
      if (armed.size > GOAL_RESUME_ARMED_MAX) {
        const oldest = armed.values().next().value
        if (oldest !== undefined) armed.delete(oldest)
      }
      return yield* kickGoalContinuation(sessionID).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("goal resume-on-open kick failed", {
            sessionID,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(false)),
        ),
      )
    })

    const toolContextMessages = (history: MessageV2.WithParts[]) =>
      history.flatMap((msg): MessageV2.WithParts[] => {
        const parts = msg.parts.flatMap((part): MessageV2.ToolPart[] => {
          if (part.type !== "tool") return []
          if (part.tool !== "read") return []
          if (part.state.status !== "completed") return []
          const loaded = part.state.metadata?.loaded
          if (!Array.isArray(loaded)) return []
          const loadedPaths = loaded.filter((item): item is string => typeof item === "string")
          if (loadedPaths.length === 0) return []
          return [
            {
              id: part.id,
              sessionID: part.sessionID,
              messageID: part.messageID,
              type: "tool",
              callID: part.callID,
              tool: part.tool,
              state: {
                status: "completed",
                input: {},
                output: "",
                title: part.state.title,
                metadata: { loaded: loadedPaths },
                time: { ...part.state.time },
                attachments: [],
              },
            },
          ]
        })
        return parts.length > 0 ? [{ info: msg.info, parts }] : []
      })

    const title = Effect.fn("SessionPrompt.ensureTitle")(function* (input: {
      session: Session.Info
      history: MessageV2.WithParts[]
      providerID: ProviderID
      modelID: ModelID
    }) {
      if (input.session.parentID) return
      if (!Session.isDefaultTitle(input.session.title)) return

      const context = titleHistory(input.history)
      const firstUser = context.at(-1)
      if (!firstUser || firstUser.info.role !== "user") return
      const firstInfo = firstUser.info

      const subtasks = firstUser.parts.filter((p): p is MessageV2.SubtaskPart => p.type === "subtask")
      const onlySubtasks = subtasks.length > 0 && firstUser.parts.every((p) => p.type === "subtask")

      const ag = yield* agents.get("title")
      if (!ag) return
      const mdl = ag.model
        ? yield* provider.getModel(ag.model.providerID, ag.model.modelID)
        : ((yield* provider.getSmallModel(input.providerID)) ??
          (yield* provider.getModel(input.providerID, input.modelID)))
      const msgs = onlySubtasks
        ? [{ role: "user" as const, content: subtasks.map((p) => p.prompt).join("\n") }]
        : yield* MessageV2.toModelMessagesEffect(context, mdl)
      const text = yield* llm
        .stream({
          agent: ag,
          user: firstInfo,
          system: [],
          small: true,
          tools: {},
          model: mdl,
          sessionID: input.session.id,
          retries: 2,
          messages: [{ role: "user", content: "Generate a title for this conversation:\n" }, ...msgs],
        })
        .pipe(
          Stream.filter((e): e is Extract<LLM.Event, { type: "text-delta" }> => e.type === "text-delta"),
          Stream.map((e) => e.text),
          Stream.mkString,
          Effect.orDie,
        )
      const cleaned = text
        .replace(/<think>[\s\S]*?<\/think>\s*/g, "")
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0)
      if (!cleaned) return
      const t = cleaned.length > 100 ? cleaned.substring(0, 97) + "..." : cleaned
      yield* sessions
        .setTitle({ sessionID: input.session.id, title: t })
        .pipe(Effect.catchCause((cause) => elog.error("failed to generate title", { error: Cause.squash(cause) })))
    })

    const insertReminders = Effect.fn("SessionPrompt.insertReminders")(function* (input: {
      messages: MessageV2.WithParts[]
      agent: Agent.Info
      session: Session.Info
    }) {
      const userMessage = input.messages.findLast(realUser)
      if (!userMessage) return input.messages

      if (!Flag.OPENCODE_EXPERIMENTAL_PLAN_MODE) {
        if (input.agent.name === "plan") {
          userMessage.parts.push({
            id: PartID.ascending(),
            messageID: userMessage.info.id,
            sessionID: userMessage.info.sessionID,
            type: "text",
            text: PROMPT_PLAN,
            synthetic: true,
          })
        }
        const wasPlan = input.messages.some((msg) => msg.info.role === "assistant" && msg.info.agent === "plan")
        if (wasPlan && input.agent.name === "build") {
          userMessage.parts.push({
            id: PartID.ascending(),
            messageID: userMessage.info.id,
            sessionID: userMessage.info.sessionID,
            type: "text",
            text: BUILD_SWITCH,
            synthetic: true,
          })
        }
        return input.messages
      }

      const assistantMessage = input.messages.findLast((msg) => msg.info.role === "assistant")
      if (input.agent.name !== "plan" && assistantMessage?.info.agent === "plan") {
        const ctx = yield* InstanceState.context
        const plan = Session.plan(input.session, ctx)
        if (!(yield* fsys.existsSafe(plan))) return input.messages
        const part = yield* sessions.updatePart({
          id: PartID.ascending(),
          messageID: userMessage.info.id,
          sessionID: userMessage.info.sessionID,
          type: "text",
          text: `${BUILD_SWITCH}\n\nA plan file exists at ${plan}. You should execute on the plan defined within it`,
          synthetic: true,
        })
        userMessage.parts.push(part)
        return input.messages
      }

      if (input.agent.name !== "plan" || assistantMessage?.info.agent === "plan") return input.messages

      const ctx = yield* InstanceState.context
      const plan = Session.plan(input.session, ctx)
      const exists = yield* fsys.existsSafe(plan)
      if (!exists) yield* fsys.ensureDir(path.dirname(plan)).pipe(Effect.catch(Effect.die))
      const part = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: userMessage.info.id,
        sessionID: userMessage.info.sessionID,
        type: "text",
        text: `<system-reminder>
Plan mode is active. The user indicated that they do not want you to execute yet -- you MUST NOT make any edits (with the exception of the plan file mentioned below), run any non-readonly tools (including changing configs or making commits), or otherwise make any changes to the system. This supersedes any other instructions you have received.

## Plan File Info:
${exists ? `A plan file already exists at ${plan}. You can read it and make incremental edits using the edit tool.` : `No plan file exists yet. You should create your plan at ${plan} using the write tool.`}
You should build your plan incrementally by writing to or editing this file. NOTE that this is the only file you are allowed to edit - other than this you are only allowed to take READ-ONLY actions.

## Plan Workflow

### Phase 1: Initial Understanding
Goal: Gain a comprehensive understanding of the user's request by reading through code and asking them questions. Critical: In this phase you should only use the explore subagent type.

1. Focus on understanding the user's request and the code associated with their request

2. **Launch up to 3 explore agents IN PARALLEL** (single message, multiple tool calls) to efficiently explore the codebase.
 - Use 1 agent when the task is isolated to known files, the user provided specific file paths, or you're making a small targeted change.
 - Use multiple agents when: the scope is uncertain, multiple areas of the codebase are involved, or you need to understand existing patterns before planning.
 - Quality over quantity - 3 agents maximum, but you should try to use the minimum number of agents necessary (usually just 1)
 - If using multiple agents: Provide each agent with a specific search focus or area to explore. Example: One agent searches for existing implementations, another explores related components, a third investigates testing patterns

3. After exploring the code, use the question tool to clarify ambiguities in the user request up front.

### Phase 2: Design
Goal: Design an implementation approach.

Launch general agent(s) to design the implementation based on the user's intent and your exploration results from Phase 1.

You can launch up to 1 agent(s) in parallel.

**Guidelines:**
- **Default**: Launch at least 1 Plan agent for most tasks - it helps validate your understanding and consider alternatives
- **Skip agents**: Only for truly trivial tasks (typo fixes, single-line changes, simple renames)

Examples of when to use multiple agents:
- The task touches multiple parts of the codebase
- It's a large refactor or architectural change
- There are many edge cases to consider
- You'd benefit from exploring different approaches

Example perspectives by task type:
- New feature: simplicity vs performance vs maintainability
- Bug fix: root cause vs workaround vs prevention
- Refactoring: minimal change vs clean architecture

In the agent prompt:
- Provide comprehensive background context from Phase 1 exploration including filenames and code path traces
- Describe requirements and constraints
- Request a detailed implementation plan

### Phase 3: Review
Goal: Review the plan(s) from Phase 2 and ensure alignment with the user's intentions.
1. Read the critical files identified by agents to deepen your understanding
2. Ensure that the plans align with the user's original request
3. Use question tool to clarify any remaining questions with the user

### Phase 4: Final Plan
Goal: Write your final plan to the plan file (the only file you can edit).
- Include only your recommended approach, not all alternatives
- Ensure that the plan file is concise enough to scan quickly, but detailed enough to execute effectively
- Include the paths of critical files to be modified
- Include a verification section describing how to test the changes end-to-end (run the code, use MCP tools, run tests)

### Phase 5: Call plan_exit tool
At the very end of your turn, once you have asked the user questions and are happy with your final plan file - you should always call plan_exit to indicate to the user that you are done planning.
This is critical - your turn should only end with either asking the user a question or calling plan_exit. Do not stop unless it's for these 2 reasons.

**Important:** Use question tool to clarify requirements/approach, use plan_exit to request plan approval. Do NOT use question tool to ask "Is this plan okay?" - that's what plan_exit does.

NOTE: At any point in time through this workflow you should feel free to ask the user questions or clarifications. Don't make large assumptions about user intent. The goal is to present a well researched plan to the user, and tie any loose ends before implementation begins.
</system-reminder>`,
        synthetic: true,
      })
      userMessage.parts.push(part)
      return input.messages
    })

    const resolveTools = Effect.fn("SessionPrompt.resolveTools")(function* (input: {
      agent: Agent.Info
      model: Provider.Model
      session: Session.Info
      tools?: Record<string, boolean>
      processor: Pick<SessionProcessor.Handle, "message" | "updateToolCall" | "completeToolCall" | "failToolCall">
      bypassAgentCheck: boolean
      messages: MessageV2.WithParts[]
      remoteCompaction?: MessageV2.RemoteCompactionReplay
      abort: AbortSignal
      onPolicyViolation?: (error: AstraToolPolicyViolation) => void
    }) {
      using _ = log.time("resolveTools")
      const { agent, model, session, processor, bypassAgentCheck, remoteCompaction } = input
      const rootAbort = input.abort
      const onPolicyViolation = input.onPolicyViolation
      const tools: Record<string, AITool> = {}
      const run = yield* runner()
      const promptOps = yield* ops()
      const toolAbortGraceMs = 1000
      const contextMessages = toolContextMessages(input.messages)
      const compactionTime = latestCompactionTime(input.messages)
      // Tool-visibility snapshot for gates that must know whether a companion
      // tool is callable (the predesign mutation gate must not require
      // chimera_predesign from an agent denied that tool). Computed here — the
      // single place where agent, session, and per-message tool overrides are
      // all in scope — and passed through ctx.extra.
      const chimeraPredesignAvailable =
        input.tools?.["chimera_predesign"] !== false &&
        !Permission.disabled(["chimera_predesign"], Permission.merge(agent.permission, session.permission ?? [])).has(
          "chimera_predesign",
        )

      const context = (
        args: any,
        options: ToolExecutionOptions,
        readDedupLoader?: () => Effect.Effect<MessageV2.WithParts[]>,
      ): Tool.Context => ({
        sessionID: session.id,
        abort: options.abortSignal ? AbortSignal.any([rootAbort, options.abortSignal]) : rootAbort,
        messageID: processor.message.id,
        callID: options.toolCallId,
        extra: {
          model,
          bypassAgentCheck,
          promptOps,
          ...(readDedupLoader ? { readDedupLoader } : {}),
          chimeraPredesignAvailable,
        },
        agent: agent.name,
        messages: contextMessages,
        metadata: (val) =>
          processor.updateToolCall(options.toolCallId, (match) => {
            if (!["running", "pending"].includes(match.state.status)) return match
            return {
              ...match,
              state: {
                title: val.title,
                metadata: val.metadata,
                status: "running",
                input: args,
                time: match.state.status === "running" ? match.state.time : { start: Date.now() },
              },
            }
          }),
        ask: (req) =>
          permission
            .ask({
              ...req,
              sessionID: session.id,
              tool: { messageID: processor.message.id, callID: options.toolCallId },
              ruleset: Permission.merge(agent.permission, session.permission ?? []),
            })
            .pipe(Effect.orDie),
      })

      const abortError = (signal: AbortSignal) => {
        const reason = signal.reason
        if (reason instanceof Error) return reason
        return new DOMException("Tool execution aborted", "AbortError")
      }

      const waitForAbort = (signal: AbortSignal) => {
        const wait = signal.aborted
          ? Effect.void
          : Effect.callback<void>((resume) => {
              const onAbort = () => resume(Effect.void)
              signal.addEventListener("abort", onAbort, { once: true })
              return Effect.sync(() => signal.removeEventListener("abort", onAbort))
            })
        return wait.pipe(
          Effect.flatMap(() => Effect.sleep(toolAbortGraceMs)),
          Effect.flatMap(() => Effect.fail(abortError(signal))),
        )
      }

      const executeGuarded = <A, E, R>(
        callID: string,
        signal: AbortSignal,
        effect: Effect.Effect<A, E, R>,
        toolInput?: unknown,
      ) =>
        effect.pipe(
          Effect.raceFirst(waitForAbort(signal)),
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              const failure = Cause.hasInterruptsOnly(cause) ? abortError(signal) : Cause.squash(cause)
              // Pass the real args: a fast-failing tool races the streamed tool-call
              // event, and failToolCall needs them to heal the placeholder input.
              yield* processor.failToolCall(callID, failure, toolInput).pipe(Effect.ignore)
              // A tool policy violation is terminal for the run. Abort the shared
              // tool signal so sibling calls stop too; the tool itself only
              // throws the marker and never aborts synchronously.
              if (AstraToolPolicyViolation.is(failure)) onPolicyViolation?.(failure)
              return yield* Effect.failCause(cause)
            }),
          ),
          Effect.onInterrupt(() => processor.failToolCall(callID, abortError(signal), toolInput).pipe(Effect.ignore)),
        )

      // Progressive tool disclosure phase 2: deferred tools stay registered and
      // revealed ones stay OUT of the model-facing record. Unpromoted revealed
      // tools are collected into `revealedCallable` — they ride the tail
      // `revealedTools` runtime-context section and the LLM repair path executes
      // calls by name — so every visible tool's position stays byte-stable even
      // across reveals. A reveal at or before the newest completed compaction
      // summary is promoted into the record here (the provider cache is rebuilt
      // across that boundary anyway, so the schema bytes are free).
      const revealedDeferred = yield* toolSearch.revealed(session.id)
      const revealTimes = yield* toolSearch.revealTimes(session.id)
      const toolSearchConfig = (yield* config.get()).tool_search
      const deferredHidden: string[] = []
      const revealedCallable: Record<string, AITool> = {}
      // Wire JSON schema per deferred tool, so the OpenAI-native tool_search
      // can hand the model the exact definition the registry would have sent.
      const deferredSchemas: Record<string, JSONObject> = {}
      for (const item of yield* registry.tools({
        modelID: ModelID.make(model.api.id),
        providerID: model.providerID,
        agent,
      })) {
        const deferred = ToolSearch.isDeferredFor(model, item.id, toolSearchConfig)
        // Schema is captured before the defer filter: the native gateway hands
        // the model definitions for tools that are still hidden this turn.
        const schema = ProviderTransform.schema(model, EffectZod.toJsonSchema(item.parameters))
        if (deferred) deferredSchemas[item.id] = schema as JSONObject
        if (deferred && !revealedDeferred.has(item.id)) {
          deferredHidden.push(item.id)
          continue
        }
        const readDedupLoader =
          item.id === "read"
            ? () =>
                SessionHistoryView.scanCompactionView(
                  session.id,
                  remoteCompaction === "text" ? { remoteCompaction: "text" } : undefined,
                ).pipe(Effect.map((scan) => scan.messages))
            : undefined
        const built = tool({
          description: item.description,
          inputSchema: jsonSchema(schema),
          execute(args, options) {
            const ctx = context(args, options, readDedupLoader)
            return run.promise(
              executeGuarded(
                options.toolCallId,
                ctx.abort,
                Effect.gen(function* () {
                  yield* plugin.trigger(
                    "tool.execute.before",
                    { tool: item.id, sessionID: ctx.sessionID, callID: ctx.callID },
                    { args },
                  )
                  if (/^(?:webfetch|websearch|browser(?:_|$)|hosted[_-]?search)/i.test(item.id)) {
                    yield* memory.markPolluted(ctx.sessionID, `external tool: ${item.id}`)
                  }
                  const result = yield* item.execute(args, ctx)
                  const output = {
                    ...result,
                    attachments: result.attachments?.map((attachment) => ({
                      ...attachment,
                      id: PartID.ascending(),
                      sessionID: ctx.sessionID,
                      messageID: processor.message.id,
                    })),
                  }
                  yield* plugin.trigger(
                    "tool.execute.after",
                    { tool: item.id, sessionID: ctx.sessionID, callID: ctx.callID, args },
                    output,
                  )
                  if (ctx.abort.aborted) {
                    yield* processor.completeToolCall(options.toolCallId, output)
                  }
                  return output
                }),
                args,
              ),
            )
          },
        })
        if (deferred) {
          if (isPromotedReveal(revealTimes.get(item.id), compactionTime)) tools[item.id] = built
          else revealedCallable[item.id] = built
          continue
        }
        tools[item.id] = built
      }

      // Resource tools are offered only when a connected server actually advertises resources.
      const hasMcpResourceServer = Object.values(yield* mcp.clients()).some(
        (client) => !!client.getServerCapabilities()?.resources,
      )
      if (hasMcpResourceServer) {
        const resourceServers = Object.entries(yield* mcp.clients())
          .filter((entry) => !!entry[1].getServerCapabilities()?.resources)
          .map((entry) => entry[0])
          .sort((a, b) => a.localeCompare(b))
        const assertResourceServer = (server: string | undefined) => {
          if (!server || resourceServers.includes(server)) return
          throw new Error(
            resourceServers.length === 0
              ? `MCP server "${server}" does not support resources`
              : `MCP server "${server}" does not support resources. Available resource servers: ${resourceServers.join(", ")}`,
          )
        }

        tools[MCP_RESOURCE_TOOLS.list] = tool({
          description:
            "Lists resources provided by connected MCP servers. Resources provide context such as files, database schemas, or application-specific information.",
          inputSchema: jsonSchema(
            ProviderTransform.schema(model, {
              type: "object",
              properties: {
                server: {
                  type: "string",
                  description: "Optional MCP server name. When omitted, lists resources from every connected server.",
                },
              },
              additionalProperties: false,
            }),
          ),
          execute(args, opts) {
            return run.promise(
              Effect.gen(function* () {
                const parsed = parseListMcpResourcesArgs(args)
                const ctx = context(args, opts)
                assertResourceServer(parsed.server)
                const permissionPatterns = parsed.server
                  ? [`mcp:${parsed.server}:*`]
                  : resourceServers.map((server) => `mcp:${server}:*`)
                yield* plugin.trigger(
                  "tool.execute.before",
                  { tool: MCP_RESOURCE_TOOLS.list, sessionID: ctx.sessionID, callID: opts.toolCallId },
                  { args },
                )
                yield* ctx.ask({
                  permission: "read",
                  metadata: parsed.server ? { server: parsed.server } : {},
                  patterns: permissionPatterns,
                  always: permissionPatterns,
                })

                const filtered = Object.values(yield* mcp.resources(parsed.server))
                  .filter((resource) => !parsed.server || resource.client === parsed.server)
                  .toSorted((a, b) =>
                    (a.client + "\u0000" + a.name + "\u0000" + a.uri).localeCompare(
                      b.client + "\u0000" + b.name + "\u0000" + b.uri,
                    ),
                  )
                const content = JSON.stringify({ resources: filtered.map(formatMcpCatalogEntry) }, null, 2)
                const truncated = yield* truncate.output(content, {}, agent)
                const output = {
                  title: parsed.server ? `MCP resources: ${parsed.server}` : "MCP resources",
                  metadata: {
                    count: filtered.length,
                    servers: resourceServers,
                    ...(parsed.server ? { server: parsed.server } : {}),
                    truncated: truncated.truncated,
                    ...(truncated.truncated && { outputPath: truncated.outputPath }),
                  },
                  output: truncated.content,
                }
                yield* plugin.trigger(
                  "tool.execute.after",
                  { tool: MCP_RESOURCE_TOOLS.list, sessionID: ctx.sessionID, callID: opts.toolCallId, args },
                  output,
                )
                if (ctx.abort.aborted) yield* processor.completeToolCall(opts.toolCallId, output)
                return output
              }),
            )
          },
        })

        tools[MCP_RESOURCE_TOOLS.listTemplates] = tool({
          description:
            "Lists resource templates provided by connected MCP servers. Resource templates are parameterized resources that can be read after filling in their URI template.",
          inputSchema: jsonSchema(
            ProviderTransform.schema(model, {
              type: "object",
              properties: {
                server: {
                  type: "string",
                  description:
                    "Optional MCP server name. When omitted, lists resource templates from every connected server.",
                },
              },
              additionalProperties: false,
            }),
          ),
          execute(args, opts) {
            return run.promise(
              Effect.gen(function* () {
                const parsed = parseListMcpResourcesArgs(args)
                const ctx = context(args, opts)
                assertResourceServer(parsed.server)
                const permissionPatterns = parsed.server
                  ? [`mcp:${parsed.server}:*`]
                  : resourceServers.map((server) => `mcp:${server}:*`)
                yield* plugin.trigger(
                  "tool.execute.before",
                  { tool: MCP_RESOURCE_TOOLS.listTemplates, sessionID: ctx.sessionID, callID: opts.toolCallId },
                  { args },
                )
                yield* ctx.ask({
                  permission: "read",
                  metadata: parsed.server ? { server: parsed.server } : {},
                  patterns: permissionPatterns,
                  always: permissionPatterns,
                })

                const filtered = Object.values(yield* mcp.resourceTemplates(parsed.server))
                  .filter((template) => !parsed.server || template.client === parsed.server)
                  .toSorted((a, b) =>
                    (a.client + "\u0000" + a.name + "\u0000" + a.uriTemplate).localeCompare(
                      b.client + "\u0000" + b.name + "\u0000" + b.uriTemplate,
                    ),
                  )
                const content = JSON.stringify({ resourceTemplates: filtered.map(formatMcpCatalogEntry) }, null, 2)
                const truncated = yield* truncate.output(content, {}, agent)
                const output = {
                  title: parsed.server ? `MCP resource templates: ${parsed.server}` : "MCP resource templates",
                  metadata: {
                    count: filtered.length,
                    servers: resourceServers,
                    ...(parsed.server ? { server: parsed.server } : {}),
                    truncated: truncated.truncated,
                    ...(truncated.truncated && { outputPath: truncated.outputPath }),
                  },
                  output: truncated.content,
                }
                yield* plugin.trigger(
                  "tool.execute.after",
                  { tool: MCP_RESOURCE_TOOLS.listTemplates, sessionID: ctx.sessionID, callID: opts.toolCallId, args },
                  output,
                )
                if (ctx.abort.aborted) yield* processor.completeToolCall(opts.toolCallId, output)
                return output
              }),
            )
          },
        })

        tools[MCP_RESOURCE_TOOLS.read] = tool({
          description:
            "Read a specific resource from an MCP server using the server name and resource URI. The URI is an MCP identifier and does not need to be a file URL.",
          inputSchema: jsonSchema(
            ProviderTransform.schema(model, {
              type: "object",
              properties: {
                server: {
                  type: "string",
                  description: "MCP server name exactly as returned by list_mcp_resources.",
                },
                uri: {
                  type: "string",
                  description: "Resource URI to read. Use the exact URI string returned by list_mcp_resources.",
                },
              },
              required: ["server", "uri"],
              additionalProperties: false,
            }),
          ),
          execute(args, opts) {
            return run.promise(
              Effect.gen(function* () {
                const parsed = parseReadMcpResourceArgs(args)
                const ctx = context(args, opts)
                const client = (yield* mcp.clients())[parsed.server]
                if (!client) throw new Error(`MCP server "${parsed.server}" is not connected`)
                if (!client.getServerCapabilities()?.resources) {
                  throw new Error(`MCP server "${parsed.server}" does not support resources`)
                }
                yield* plugin.trigger(
                  "tool.execute.before",
                  { tool: MCP_RESOURCE_TOOLS.read, sessionID: ctx.sessionID, callID: opts.toolCallId },
                  { args },
                )
                yield* ctx.ask({
                  permission: "read",
                  metadata: { server: parsed.server, uri: parsed.uri },
                  patterns: [`mcp:${parsed.server}:${parsed.uri}`],
                  always: [`mcp:${parsed.server}:*`],
                })

                const content = yield* mcp.readResource(parsed.server, parsed.uri)
                if (!content) throw new Error(`Failed to read MCP resource: ${parsed.server}/${parsed.uri}`)

                const formatted = formatMcpResourceContent(parsed.server, parsed.uri, content)
                const truncated = yield* truncate.output(formatted.text, {}, agent)
                const output = {
                  title: `MCP resource: ${parsed.uri}`,
                  metadata: {
                    server: parsed.server,
                    uri: parsed.uri,
                    contents: formatted.contents,
                    attachments: formatted.attachments.length,
                    truncated: truncated.truncated,
                    ...(truncated.truncated && { outputPath: truncated.outputPath }),
                  },
                  output: truncated.content,
                  attachments: formatted.attachments.map((attachment) => ({
                    ...attachment,
                    id: PartID.ascending(),
                    sessionID: ctx.sessionID,
                    messageID: processor.message.id,
                  })),
                }
                yield* plugin.trigger(
                  "tool.execute.after",
                  { tool: MCP_RESOURCE_TOOLS.read, sessionID: ctx.sessionID, callID: opts.toolCallId, args },
                  output,
                )
                if (ctx.abort.aborted) yield* processor.completeToolCall(opts.toolCallId, output)
                return output
              }),
            )
          },
        })
      }

      for (const [key, item] of Object.entries(yield* mcp.tools())) {
        const execute = item.execute
        if (!execute) continue

        const schema = yield* Effect.promise(() => Promise.resolve(asSchema(item.inputSchema).jsonSchema))
        const transformed = ProviderTransform.schema(model, { ...schema, properties: schema.properties ?? {} })
        item.inputSchema = jsonSchema(transformed)
        item.execute = (args, opts) => {
          const ctx = context(args, opts)
          return run.promise(
            executeGuarded(
              opts.toolCallId,
              ctx.abort,
              Effect.gen(function* () {
                yield* plugin.trigger(
                  "tool.execute.before",
                  { tool: key, sessionID: ctx.sessionID, callID: opts.toolCallId },
                  { args },
                )
                yield* memory.markPolluted(ctx.sessionID, `MCP tool: ${key}`)
                const result: Awaited<ReturnType<NonNullable<typeof execute>>> = yield* Effect.gen(function* () {
                  yield* ctx.ask({ permission: key, metadata: {}, patterns: ["*"], always: ["*"] })
                  return yield* Effect.promise(() => execute(args, opts))
                }).pipe(
                  Effect.withSpan("Tool.execute", {
                    attributes: {
                      "tool.name": key,
                      "tool.call_id": opts.toolCallId,
                      "session.id": ctx.sessionID,
                      "message.id": processor.message.id,
                    },
                  }),
                )
                yield* plugin.trigger(
                  "tool.execute.after",
                  { tool: key, sessionID: ctx.sessionID, callID: opts.toolCallId, args },
                  result,
                )

                const textParts: string[] = []
                const attachments: Omit<MessageV2.FilePart, "id" | "sessionID" | "messageID">[] = []
                for (const contentItem of result.content) {
                  if (contentItem.type === "text") textParts.push(contentItem.text)
                  else if (contentItem.type === "image") {
                    attachments.push({
                      type: "file",
                      mime: contentItem.mimeType,
                      url: `data:${contentItem.mimeType};base64,${contentItem.data}`,
                    })
                  } else if (contentItem.type === "resource") {
                    const { resource } = contentItem
                    if (resource.text) textParts.push(resource.text)
                    if (resource.blob) {
                      attachments.push({
                        type: "file",
                        mime: resource.mimeType ?? "application/octet-stream",
                        url: `data:${resource.mimeType ?? "application/octet-stream"};base64,${resource.blob}`,
                        filename: resource.uri,
                      })
                    }
                  }
                }

                const truncated = yield* truncate.output(textParts.join("\n\n"), {}, agent)
                const metadata = {
                  ...result.metadata,
                  truncated: truncated.truncated,
                  ...(truncated.truncated && { outputPath: truncated.outputPath }),
                }

                const output = {
                  title: "",
                  metadata,
                  output: truncated.content,
                  attachments: attachments.map((attachment) => ({
                    ...attachment,
                    id: PartID.ascending(),
                    sessionID: ctx.sessionID,
                    messageID: processor.message.id,
                  })),
                  content: result.content,
                }
                if (ctx.abort.aborted) {
                  yield* processor.completeToolCall(opts.toolCallId, output)
                }
                return output
              }),
              args,
            ),
          )
        }
        tools[key] = item
      }

      // OpenAI-native tool_search (client execution): built only for models
      // routed through @ai-sdk/openai. LLM.stream makes the final wire decision
      // (Responses transport + OpenAI/Codex semantics, and not the Codex OAuth
      // serializer), so every other provider keeps the function tool unchanged.
      const nativeToolSearch =
        model.api.npm === "@ai-sdk/openai" && tools[ToolSearch.TOOL_SEARCH_ID]
          ? (ToolSearch.nativeToolSearch({
              agentMode: agent.mode,
              permission: Permission.merge(agent.permission, session.permission ?? []),
              model,
              config: toolSearchConfig,
              parameters: ProviderTransform.schema(
                model,
                EffectZod.toJsonSchema(ToolSearch.ToolSearchParameters),
              ) as JSONObject,
              schemas: deferredSchemas,
              reveal: (ids) => run.promise(toolSearch.reveal(session.id, ids)),
            }) as unknown as AITool)
          : undefined

      return { tools, deferredHidden, revealedCallable, nativeToolSearch }
    })

    const handleSubtask = Effect.fn("SessionPrompt.handleSubtask")(function* (input: {
      task: MessageV2.SubtaskPart
      model: Provider.Model
      lastUser: MessageV2.User
      sessionID: SessionID
      session: Session.Info
      msgs: MessageV2.WithParts[]
    }) {
      const { task, model, lastUser, sessionID, session, msgs } = input
      const ctx = yield* InstanceState.context
      const promptOps = yield* ops()
      const { task: taskTool } = yield* registry.named()
      const taskModel = task.model ? yield* getModel(task.model.providerID, task.model.modelID, sessionID) : model
      const assistantMessage: MessageV2.Assistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        parentID: lastUser.id,
        sessionID,
        mode: task.agent,
        agent: task.agent,
        variant: lastUser.model.variant,
        path: { cwd: ctx.directory, root: ctx.worktree },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: taskModel.id,
        providerID: taskModel.providerID,
        time: { created: Date.now() },
      })
      let part: MessageV2.ToolPart = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistantMessage.id,
        sessionID: assistantMessage.sessionID,
        type: "tool",
        callID: ulid(),
        tool: TaskTool.id,
        state: {
          status: "running",
          input: {
            prompt: task.prompt,
            description: task.description,
            subagent_type: task.agent,
            command: task.command,
          },
          time: { start: Date.now() },
        },
      })
      const taskArgs = {
        prompt: task.prompt,
        description: task.description,
        subagent_type: task.agent,
        command: task.command,
      }
      yield* plugin.trigger(
        "tool.execute.before",
        { tool: TaskTool.id, sessionID, callID: part.callID },
        { args: taskArgs },
      )

      const taskAgent = yield* agents.get(task.agent)
      if (!taskAgent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${task.agent}".${hint}` })
        yield* bus.publish(Session.Event.Error, { sessionID, error: error.toObject() })
        throw error
      }

      let error: Error | undefined
      const taskAbort = new AbortController()
      const result = yield* taskTool
        .execute(taskArgs, {
          agent: task.agent,
          messageID: assistantMessage.id,
          sessionID,
          abort: taskAbort.signal,
          callID: part.callID,
          extra: { bypassAgentCheck: true, promptOps },
          messages: toolContextMessages(msgs),
          metadata: (val: { title?: string; metadata?: Record<string, any> }) =>
            Effect.gen(function* () {
              part = yield* sessions.updatePart({
                ...part,
                type: "tool",
                state: { ...part.state, ...val },
              } satisfies MessageV2.ToolPart)
            }),
          ask: (req: any) =>
            permission
              .ask({
                ...req,
                sessionID,
                ruleset: Permission.merge(taskAgent.permission, session.permission ?? []),
              })
              .pipe(Effect.orDie),
        })
        .pipe(
          Effect.catchCause((cause) => {
            const defect = Cause.squash(cause)
            error = defect instanceof Error ? defect : new Error(String(defect))
            log.error("subtask execution failed", { error, agent: task.agent, description: task.description })
            return Effect.void
          }),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              taskAbort.abort()
              assistantMessage.finish = "tool-calls"
              assistantMessage.time.completed = Date.now()
              yield* sessions.updateMessage(assistantMessage)
              if (part.state.status === "running") {
                yield* sessions.updatePart({
                  ...part,
                  state: {
                    status: "error",
                    error: "Cancelled",
                    time: { start: part.state.time.start, end: Date.now() },
                    metadata: part.state.metadata,
                    input: part.state.input,
                  },
                } satisfies MessageV2.ToolPart)
              }
            }),
          ),
        )

      const attachments = result?.attachments?.map((attachment) => ({
        ...attachment,
        id: PartID.ascending(),
        sessionID,
        messageID: assistantMessage.id,
      }))

      yield* plugin.trigger(
        "tool.execute.after",
        { tool: TaskTool.id, sessionID, callID: part.callID, args: taskArgs },
        result,
      )
      if (result) yield* memory.markPolluted(sessionID, "delegated external context")

      assistantMessage.finish = "tool-calls"
      assistantMessage.time.completed = Date.now()
      yield* sessions.updateMessage(assistantMessage)

      if (result && part.state.status === "running") {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "completed",
            input: part.state.input,
            title: result.title,
            metadata: result.metadata,
            output: result.output,
            attachments,
            time: { ...part.state.time, end: Date.now() },
          },
        } satisfies MessageV2.ToolPart)
      }

      if (!result) {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "error",
            error: error ? `Tool execution failed: ${error.message}` : "Tool execution failed",
            time: {
              start: part.state.status === "running" ? part.state.time.start : Date.now(),
              end: Date.now(),
            },
            metadata: part.state.status === "pending" ? undefined : part.state.metadata,
            input: part.state.input,
          },
        } satisfies MessageV2.ToolPart)
      }

      if (!task.command) return

      const summaryUserMsg: MessageV2.User = {
        id: MessageID.ascending(),
        sessionID,
        role: "user",
        time: { created: Date.now() },
        agent: lastUser.agent,
        model: lastUser.model,
      }
      yield* sessions.updateMessage(summaryUserMsg)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: summaryUserMsg.id,
        sessionID,
        type: "text",
        text: "Summarize the task tool output above and continue with your task.",
        synthetic: true,
      } satisfies MessageV2.TextPart)
    })

    const shellImpl = Effect.fn("SessionPrompt.shellImpl")(function* (input: ShellInput, ready?: Latch.Latch) {
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const markReady = ready ? ready.open.pipe(Effect.asVoid) : Effect.void
          const { msg, part, cwd } = yield* Effect.gen(function* () {
            const ctx = yield* InstanceState.context
            const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
            if (session.revert) {
              yield* revert.cleanup(session)
            }
            const agent = yield* agents.get(input.agent)
            if (!agent) {
              const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
              const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
              const error = new NamedError.Unknown({ message: `Agent not found: "${input.agent}".${hint}` })
              yield* bus.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
              throw error
            }
            const model = input.model ?? agent.model ?? (yield* lastModel(input.sessionID))
            yield* assertRemoteCompactionModelUnlocked({ sessionID: input.sessionID, model })
            const userMsg: MessageV2.User = {
              id: input.messageID ?? MessageID.ascending(),
              sessionID: input.sessionID,
              time: { created: Date.now() },
              role: "user",
              agent: input.agent,
              model: { providerID: model.providerID, modelID: model.modelID },
            }
            yield* sessions.updateMessage(userMsg)
            const userPart: MessageV2.Part = {
              type: "text",
              id: PartID.ascending(),
              messageID: userMsg.id,
              sessionID: input.sessionID,
              text: "The following tool was executed by the user",
              synthetic: true,
            }
            yield* sessions.updatePart(userPart)

            const msg: MessageV2.Assistant = {
              id: MessageID.ascending(),
              sessionID: input.sessionID,
              parentID: userMsg.id,
              mode: input.agent,
              agent: input.agent,
              cost: 0,
              path: { cwd: ctx.directory, root: ctx.worktree },
              time: { created: Date.now() },
              role: "assistant",
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              modelID: model.modelID,
              providerID: model.providerID,
            }
            yield* sessions.updateMessage(msg)
            const callID = ulid()
            const started = Date.now()
            const part: MessageV2.ToolPart = {
              type: "tool",
              id: PartID.ascending(),
              messageID: msg.id,
              sessionID: input.sessionID,
              tool: ShellID.ToolID,
              callID: ulid(),
              state: {
                status: "running",
                time: { start: started },
                input: { command: input.command },
              },
            }
            yield* sessions.updatePart(part)
            yield* EventV2.run(sync, SessionEvent.Shell.Started.Sync, {
              sessionID: input.sessionID,
              messageID: SessionEvent.messageID(msg.id),
              timestamp: DateTime.makeUnsafe(started),
              callID,
              command: input.command,
            })
            return { msg, part, cwd: ctx.directory }
          }).pipe(Effect.ensuring(markReady))

          const cfg = yield* config.get()
          const sh = Shell.preferred(cfg.shell)
          const args = Shell.args(sh, input.command, cwd)
          let output = ""
          let outputTruncated = false
          let lastUpdatedAt = 0
          let aborted = false

          const finish = Effect.uninterruptible(
            Effect.gen(function* () {
              if (outputTruncated && !output.startsWith(SHELL_CMD_TRUNCATION_PREFIX)) {
                output = SHELL_CMD_TRUNCATION_PREFIX + output
              }
              if (aborted) {
                output += "\n\n" + ["<metadata>", "User aborted the command", "</metadata>"].join("\n")
              }
              const completed = Date.now()
              yield* EventV2.run(sync, SessionEvent.Shell.Ended.Sync, {
                sessionID: input.sessionID,
                timestamp: DateTime.makeUnsafe(completed),
                callID: part.callID,
                output,
              })
              if (!msg.time.completed) {
                msg.time.completed = completed
                yield* sessions.updateMessage(msg)
              }
              if (part.state.status === "running") {
                part.state = {
                  status: "completed",
                  time: { ...part.state.time, end: completed },
                  input: part.state.input,
                  title: "",
                  metadata: { output, description: "" },
                  output,
                }
                yield* sessions.updatePart(part)
              }
            }),
          )

          const exit = yield* restore(
            Effect.gen(function* () {
              const shellEnv = yield* plugin.trigger(
                "shell.env",
                { cwd, sessionID: input.sessionID, callID: part.callID },
                { env: {} },
              )
              const cmd = ChildProcess.make(sh, args, {
                cwd,
                extendEnv: true,
                env: { ...shellEnv.env, TERM: "dumb" },
                stdin: "ignore",
                forceKillAfter: "3 seconds",
              })
              const handle = yield* spawner.spawn(cmd)
              yield* Stream.runForEach(Stream.decodeText(handle.all), (chunk) =>
                Effect.gen(function* () {
                  output += chunk
                  if (output.length > SHELL_CMD_MAX_OUTPUT_CHARS) {
                    output = output.slice(-SHELL_CMD_MAX_OUTPUT_CHARS)
                    outputTruncated = true
                  }
                  const now = Date.now()
                  if (part.state.status === "running" && (lastUpdatedAt === 0 || now - lastUpdatedAt >= SHELL_CMD_UPDATE_INTERVAL_MS)) {
                    lastUpdatedAt = now
                    part.state.metadata = {
                      output: outputTruncated ? SHELL_CMD_TRUNCATION_PREFIX + output : output,
                      description: "",
                    }
                    yield* sessions.updatePart(part)
                  }
                }),
              )
              yield* handle.exitCode
            }).pipe(Effect.scoped, Effect.orDie),
          ).pipe(Effect.exit)

          if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) && !Cause.hasDies(exit.cause)) {
            aborted = true
          }
          yield* finish

          if (Exit.isFailure(exit) && !aborted && !Cause.hasInterruptsOnly(exit.cause)) {
            return yield* Effect.failCause(exit.cause)
          }

          return { info: msg, parts: [part] }
        }),
      )
    })

    const getModel = Effect.fn("SessionPrompt.getModel")(function* (
      providerID: ProviderID,
      modelID: ModelID,
      sessionID: SessionID,
    ) {
      const exit = yield* provider.getModel(providerID, modelID).pipe(Effect.exit)
      if (Exit.isSuccess(exit)) return exit.value
      const err = Cause.squash(exit.cause)
      if (Provider.ModelNotFoundError.isInstance(err)) {
        const hint = err.data.suggestions?.length ? ` Did you mean: ${err.data.suggestions.join(", ")}?` : ""
        yield* bus.publish(Session.Event.Error, {
          sessionID,
          error: new NamedError.Unknown({
            message: `Model not found: ${err.data.providerID}/${err.data.modelID}.${hint}`,
          }).toObject(),
        })
      }
      return yield* Effect.failCause(exit.cause)
    })

    const assertRemoteCompactionModelUnlocked = Effect.fn("SessionPrompt.assertRemoteCompactionModelUnlocked")(
      function* (input: { sessionID: SessionID; model: { providerID: ProviderID; modelID: ModelID } }) {
        const lock = yield* sessions.remoteCompactionLock(input.sessionID)
        if (!lock) return
        const model = yield* getModel(input.model.providerID, input.model.modelID, input.sessionID)
        const resolution = yield* remoteCompaction.resolve({ model, session: { sessionID: input.sessionID, lock } })
        if (resolution.replay.mode !== "blocked") return
        const error = new NamedError.Unknown({
          message: `This session already installed remote compaction and is locked to ${lock.providerID}/${lock.modelID}. Requested ${input.model.providerID}/${input.model.modelID}. Fork or start a new session to use another provider or logical model.`,
        })
        yield* bus.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      },
    )

    const lastModel = Effect.fnUntraced(function* (sessionID: SessionID) {
      const match = yield* sessions.findMessage(sessionID, (m) => m.info.role === "user" && !!m.info.model)
      if (Option.isSome(match) && match.value.info.role === "user") return match.value.info.model
      return yield* provider.defaultModel()
    })

    const commandModel = Effect.fnUntraced(function* (input: CommandInput) {
      if (input.model) return Provider.parseModel(input.model)
      return yield* lastModel(input.sessionID).pipe(
        Effect.catchCause(() =>
          Effect.succeed({ providerID: ProviderID.make("chimera"), modelID: ModelID.make("init-graph") }),
        ),
      )
    })

    const COMMAND_PROGRESS_INTERVAL_MS = 1_000

    // Publishes throttled command.progress events from the graph sync onProgress callback.
    // The first event goes out immediately, then at most one per second unless a phase
    // completes. commandGraphProgress(input).complete() sends the terminal "complete"
    // phase so both UIs can hide the indicator before command.executed arrives.
    const commandGraphProgress = (input: CommandInput) => {
      const startedAt = Date.now()
      let latest: IndexProgress | undefined
      let emitted = false
      let lastEmittedAt = 0

      const emit = (progress: IndexProgress) => {
        const now = Date.now()
        const phaseDone = progress.total > 0 && progress.current >= progress.total
        if (emitted && !phaseDone && now - lastEmittedAt < COMMAND_PROGRESS_INTERVAL_MS) return
        emitted = true
        lastEmittedAt = now
        const file = progress.currentFile
        void Bus.publish(Command.Event.Progress, {
          name: input.command,
          sessionID: input.sessionID,
          arguments: input.arguments,
          phase: progress.phase,
          current: progress.current,
          total: progress.total,
          currentFile: file && file.length > 80 ? `...${file.slice(-77)}` : file,
          elapsedMs: now - startedAt,
        }).catch(() => undefined)
      }

      return {
        onProgress(progress: IndexProgress) {
          latest = progress
          emit(progress)
        },
        complete() {
          const now = Date.now()
          void Bus.publish(Command.Event.Progress, {
            name: input.command,
            sessionID: input.sessionID,
            arguments: input.arguments,
            phase: "complete",
            current: latest?.current ?? 0,
            total: latest?.total ?? 0,
            currentFile: undefined,
            elapsedMs: now - startedAt,
          }).catch(() => undefined)
        },
      }
    }

    const initGraphCommand = Effect.fn("SessionPrompt.initGraphCommand")(function* (input: CommandInput) {
      const ctx = yield* InstanceState.context
      const agentName = input.agent ?? (yield* agents.defaultAgent())
      const model = yield* commandModel(input)
      const userMsg = yield* sessions.updateMessage({
        id: input.messageID ?? MessageID.ascending(),
        sessionID: input.sessionID,
        time: { created: Date.now() },
        role: "user",
        agent: agentName,
        model,
      } satisfies MessageV2.User)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: userMsg.id,
        sessionID: input.sessionID,
        type: "text",
        text: input.arguments.trim() ? `/init-graph ${input.arguments}` : "/init-graph",
      } satisfies MessageV2.TextPart)
      const started = Date.now()
      yield* bus.publish(Command.Event.Started, {
        name: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
      })
      const graphProgress = commandGraphProgress(input)
      const snapshot = yield* Chimera.initProjectGraph({
        bus,
        source: "command.init-graph",
        sessionID: input.sessionID,
        watch: false,
        onProgress: graphProgress.onProgress,
      })
      graphProgress.complete()
      const assistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        sessionID: input.sessionID,
        parentID: userMsg.id,
        mode: agentName,
        agent: agentName,
        cost: 0,
        path: { cwd: ctx.directory, root: ctx.worktree },
        time: { created: started, completed: Date.now() },
        role: "assistant",
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: model.modelID,
        providerID: model.providerID,
        finish: "stop",
      } satisfies MessageV2.Assistant)
      const part = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistant.id,
        sessionID: input.sessionID,
        type: "text",
        text: [
          "Chimera graph initialized.",
          `Project root: ${ctx.worktree}`,
          `Revision: ${snapshot.revision}`,
          `Files: ${snapshot.fileCount}`,
          `Nodes: ${snapshot.nodeCount}`,
          `Edges: ${snapshot.edgeCount}`,
        ].join("\n"),
      } satisfies MessageV2.TextPart)
      yield* sessions.touch(input.sessionID)
      yield* bus.publish(Command.Event.Executed, {
        name: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
        messageID: assistant.id,
      })
      return { info: assistant, parts: [part] }
    })

    // /goal: user-side entry to the session goal service. Model-free like
    // /init-graph — except `/goal resume`, which after flipping the goal back
    // to active kicks one continuation turn inline (see the kick below):
    // echo the typed command as a user message, run the goal operation, and
    // answer with an assistant text message (same feedback shape as other
    // built-in commands).
    const goalCommand = Effect.fn("SessionPrompt.goalCommand")(function* (input: CommandInput) {
      const ctx = yield* InstanceState.context
      const agentName = input.agent ?? (yield* agents.defaultAgent())
      const model = yield* commandModel(input)
      const args = input.arguments.trim()
      const userMsg = yield* sessions.updateMessage({
        id: input.messageID ?? MessageID.ascending(),
        sessionID: input.sessionID,
        time: { created: Date.now() },
        role: "user",
        agent: agentName,
        model,
      } satisfies MessageV2.User)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: userMsg.id,
        sessionID: input.sessionID,
        type: "text",
        text: args ? `/goal ${args}` : "/goal",
      } satisfies MessageV2.TextPart)
      const started = Date.now()
      yield* bus.publish(Command.Event.Started, {
        name: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
      })

      const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      const outcome = yield* Effect.gen(function* () {
        // Goals are a root-session feature: token accounting walks the session
        // subtree and auto-continuation only runs for parentless sessions.
        if (session.parentID)
          return {
            text: "Session goals belong to the root session. Run /goal in the parent session instead.",
            kick: false,
          }
        if (!args)
          return {
            text: (yield* goal.render(input.sessionID)) ?? "No goal is set for this session.",
            kick: false,
          }
        // Subcommand keywords match the whole trimmed argument,
        // case-insensitively: objectives spelled exactly "clear"/"resume"
        // cannot be set, while a multi-word "resume the build ..." is an
        // objective, not a resume. Same accepted trade-off as the clear keyword.
        if (args.toLowerCase() === "clear") {
          const current = yield* goal.get(input.sessionID)
          if (!current) return { text: "No goal is set for this session.", kick: false }
          yield* goal.clear(input.sessionID)
          return { text: `Goal cleared: ${current.objective}`, kick: false }
        }
        if (args.toLowerCase() === "resume") {
          const current = yield* goal.get(input.sessionID)
          if (!current) return { text: "No goal is set for this session.", kick: false }
          // Budget limits take priority over pause/resume (codex semantics):
          // resuming would silently re-arm work past the cap, so the only
          // exit is a new goal with a fresh budget; usage stays accounted.
          if (current.status === "budget_limited")
            return {
              text: [
                "Goal not resumed: the token budget takes priority over resume. Create a goal with a fresh budget instead (run `/goal <new objective>` or ask the model to goal_create); existing usage stays accounted.",
                Goal.format(current),
              ].join("\n\n"),
              kick: false,
            }
          if (current.status === "active")
            return {
              text: ["Goal already active — auto-continuation is running.", Goal.format(current)].join("\n\n"),
              kick: false,
            }
          if (current.status === "complete")
            return {
              text: [
                "Goal is complete and cannot be resumed; run /goal <objective> to start a new goal.",
                Goal.format(current),
              ].join("\n\n"),
              kick: false,
            }
          return yield* goal.resume(input.sessionID).pipe(
            Effect.map((resumed) => ({
              text: [
                current.status === "blocked"
                  ? `Resumed (blocked streak reset): ${resumed.objective}`
                  : `Resumed: ${resumed.objective}`,
                Goal.format(resumed),
              ].join("\n\n"),
              kick: true,
            })),
            Effect.catch((error) => Effect.succeed({ text: `Goal not resumed: ${error.message}`, kick: false })),
          )
        }
        // Create-then-start (F1, codex apply_external_goal_set ->
        // continue_if_idle): a successful create lands an active goal, so the
        // command kicks the same immediate continuation as resume instead of
        // leaving the goal dormant in an idle session.
        return yield* goal.create({ sessionID: input.sessionID, objective: args }).pipe(
          Effect.map((created) => ({ text: Goal.format(created), kick: true })),
          Effect.catch((error) => Effect.succeed({ text: `Goal not set: ${error.message}`, kick: false })),
        )
      })

      const assistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        sessionID: input.sessionID,
        parentID: userMsg.id,
        mode: agentName,
        agent: agentName,
        cost: 0,
        path: { cwd: ctx.directory, root: ctx.worktree },
        time: { created: started, completed: Date.now() },
        role: "assistant",
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: model.modelID,
        providerID: model.providerID,
        finish: "stop",
      } satisfies MessageV2.Assistant)
      const part = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistant.id,
        sessionID: input.sessionID,
        type: "text",
        text: outcome.text,
      } satisfies MessageV2.TextPart)
      yield* sessions.touch(input.sessionID)
      yield* bus.publish(Command.Event.Executed, {
        name: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
        messageID: assistant.id,
      })

      // Immediate continuation kick for a successful `/goal <objective>` create
      // or `/goal resume` (F1; codex apply_external_goal_set -> continue_if_idle,
      // ext/goal/src/runtime.rs:237-241): `tryGoalContinuation` normally only runs
      // at run-loop exit points, so without this a newly set or resumed goal
      // would idle until the next user turn. The command is itself a real user
      // turn, so invoke the same inject helper directly (it re-arms the breaker
      // window via resetContinuation and writes the synthetic
      // `<goal-continuation>` user message when auto-continuation applies), then
      // drive the injected message through the standard `loop` entry: blocking the
      // command response for that run matches template commands, which run a full
      // `prompt()` turn inline, and `loop` dedupes through the run state if a turn
      // is somehow active.
      if (outcome.kick) {
        const injected = yield* tryGoalContinuation({
          sessionID: input.sessionID,
          session,
          lastUser: userMsg,
          messages: yield* MessageV2.filterCompactedEffect(input.sessionID),
        })
        if (injected) yield* loop({ sessionID: input.sessionID })
      }
      return { info: assistant, parts: [part] }
    })

    const createUserMessage = Effect.fn("SessionPrompt.createUserMessage")(function* (input: PromptInput) {
      const agentName = input.agent || (yield* agents.defaultAgent())
      const ag = yield* agents.get(agentName)
      if (!ag) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* bus.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const model = input.model ?? ag.model ?? (yield* lastModel(input.sessionID))
      yield* assertRemoteCompactionModelUnlocked({ sessionID: input.sessionID, model })
      const same = ag.model && model.providerID === ag.model.providerID && model.modelID === ag.model.modelID
      const full =
        !input.variant && ag.variant && same
          ? yield* provider.getModel(model.providerID, model.modelID).pipe(Effect.catchDefect(() => Effect.void))
          : undefined
      const variant = input.variant ?? (ag.variant && full?.variants?.[ag.variant] ? ag.variant : undefined)

      const info: MessageV2.User = {
        id: input.messageID ?? MessageID.ascending(),
        role: "user",
        sessionID: input.sessionID,
        time: { created: Date.now() },
        tools: input.tools,
        agent: ag.name,
        model: {
          providerID: model.providerID,
          modelID: model.modelID,
          variant,
        },
        system: input.system,
        format: input.format,
      }

      const current = Database.use((db) =>
        db
          .select({ agent: SessionTable.agent, model: SessionTable.model })
          .from(SessionTable)
          .where(eq(SessionTable.id, input.sessionID))
          .get(),
      )
      if (current?.agent !== info.agent) {
        yield* EventV2.run(sync, SessionEvent.AgentSwitched.Sync, {
          sessionID: input.sessionID,
          messageID: SessionEvent.messageID(info.id),
          timestamp: DateTime.makeUnsafe(info.time.created),
          agent: info.agent,
        })
      }
      if (
        current?.model?.providerID !== info.model.providerID ||
        current.model.id !== info.model.modelID ||
        current.model.variant !== info.model.variant
      ) {
        yield* EventV2.run(sync, SessionEvent.ModelSwitched.Sync, {
          sessionID: input.sessionID,
          messageID: SessionEvent.messageID(info.id),
          timestamp: DateTime.makeUnsafe(info.time.created),
          model: SessionEvent.modelRef({
            id: Modelv2.ID.make(info.model.modelID),
            providerID: Modelv2.ProviderID.make(info.model.providerID),
            variant: Modelv2.VariantID.make(info.model.variant ?? "default"),
          }),
        })
        // `EventV2.run` above is a no-op unless the experimental event system is
        // enabled, so on the default v1 path `session.model` would stay a
        // creation-time snapshot and a mid-session model switch would leave the
        // WebUI header stale. Persist the model the turn actually resolved to;
        // `Session.setModel` routes through the standard `session.updated` write +
        // publish path (same event the title update uses). Store the raw variant,
        // not the event's `?? "default"` normalization, so the comparison above
        // converges and an identical model on the next turn does not re-write.
        if (sessions.setModel) {
          yield* sessions.setModel({
            sessionID: input.sessionID,
            model: {
              id: info.model.modelID,
              providerID: info.model.providerID,
              variant: info.model.variant,
            },
          })
        }
      }

      yield* Effect.addFinalizer(() => instruction.clear(info.id))

      type Draft<T> = T extends MessageV2.Part ? Omit<T, "id"> & { id?: string } : never
      const assign = (part: Draft<MessageV2.Part>): MessageV2.Part => ({
        ...part,
        id: part.id ? PartID.make(part.id) : PartID.ascending(),
      })

      const resolvePart: (part: PromptInput["parts"][number]) => Effect.Effect<Draft<MessageV2.Part>[]> = Effect.fn(
        "SessionPrompt.resolveUserPart",
      )(function* (part) {
        if (part.type === "file") {
          if (part.source?.type === "resource") {
            const { clientName, uri } = part.source
            log.info("mcp resource", { clientName, uri, mime: part.mime })
            const pieces: Draft<MessageV2.Part>[] = [
              {
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Reading MCP resource: ${part.filename} (${uri})`,
              },
            ]
            const exit = yield* mcp.readResource(clientName, uri).pipe(Effect.exit)
            if (Exit.isSuccess(exit)) {
              const content = exit.value
              if (!content) throw new Error(`Resource not found: ${clientName}/${uri}`)
              const items = Array.isArray(content.contents) ? content.contents : [content.contents]
              for (const c of items) {
                if ("text" in c && c.text) {
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: c.text,
                  })
                } else if ("blob" in c && c.blob) {
                  const mime = "mimeType" in c ? c.mimeType : part.mime
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `[Binary content: ${mime}]`,
                  })
                }
              }
              pieces.push({ ...part, messageID: info.id, sessionID: input.sessionID })
            } else {
              const error = Cause.squash(exit.cause)
              log.error("failed to read MCP resource", { error, clientName, uri })
              const message = error instanceof Error ? error.message : String(error)
              pieces.push({
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Failed to read MCP resource ${part.filename}: ${message}`,
              })
            }
            return pieces
          }
          const url = new URL(part.url)
          switch (url.protocol) {
            case "data:":
              if (part.mime === "text/plain") {
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify({ filePath: part.filename })}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: decodeDataUrl(part.url),
                  },
                  { ...part, messageID: info.id, sessionID: input.sessionID },
                ]
              }
              break
            case "file:": {
              log.info("file", { mime: part.mime })
              const filepath = fileURLToPath(part.url)
              const mime = (yield* fsys.isDir(filepath)) ? "application/x-directory" : part.mime

              const { read } = yield* registry.named()
              const execRead = (args: Parameters<typeof read.execute>[0], extra?: Tool.Context["extra"]) => {
                const controller = new AbortController()
                return read
                  .execute(args, {
                    sessionID: input.sessionID,
                    abort: controller.signal,
                    agent: input.agent!,
                    messageID: info.id,
                    extra: { bypassCwdCheck: true, ...extra },
                    messages: [],
                    metadata: () => Effect.void,
                    ask: () => Effect.void,
                  })
                  .pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))
              }

              if (mime === "text/plain") {
                let offset: number | undefined
                let limit: number | undefined
                const range = { start: url.searchParams.get("start"), end: url.searchParams.get("end") }
                if (range.start != null) {
                  const filePathURI = part.url.split("?")[0]
                  let start = parseInt(range.start)
                  let end = range.end ? parseInt(range.end) : undefined
                  if (start === end) {
                    const symbols = yield* lsp.documentSymbol(filePathURI).pipe(Effect.catch(() => Effect.succeed([])))
                    for (const symbol of symbols) {
                      let r: LSP.Range | undefined
                      if ("range" in symbol) r = symbol.range
                      else if ("location" in symbol) r = symbol.location.range
                      if (r?.start?.line && r?.start?.line === start) {
                        start = r.start.line
                        end = r?.end?.line ?? start
                        break
                      }
                    }
                  }
                  offset = Math.max(start, 1)
                  if (end) limit = end - (offset - 1)
                }
                const args = { filePath: filepath, offset, limit }
                const pieces: Draft<MessageV2.Part>[] = [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                ]
                const exit = yield* provider.getModel(info.model.providerID, info.model.modelID).pipe(
                  Effect.flatMap((mdl) => execRead(args, { model: mdl })),
                  Effect.exit,
                )
                if (Exit.isSuccess(exit)) {
                  const result = exit.value
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: result.output,
                  })
                  if (result.attachments?.length) {
                    pieces.push(
                      ...result.attachments.map((a) => ({
                        ...a,
                        synthetic: true,
                        filename: a.filename ?? part.filename,
                        messageID: info.id,
                        sessionID: input.sessionID,
                      })),
                    )
                  } else {
                    pieces.push({ ...part, mime, messageID: info.id, sessionID: input.sessionID })
                  }
                } else {
                  const error = Cause.squash(exit.cause)
                  log.error("failed to read file", { error })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* bus.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                  })
                }
                return pieces
              }

              if (mime === "application/x-directory") {
                const args = { filePath: filepath }
                const exit = yield* execRead(args).pipe(Effect.exit)
                if (Exit.isFailure(exit)) {
                  const error = Cause.squash(exit.cause)
                  log.error("failed to read directory", { error })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* bus.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  return [
                    {
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                    },
                  ]
                }
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: exit.value.output,
                  },
                  { ...part, mime, messageID: info.id, sessionID: input.sessionID },
                ]
              }

              return [
                {
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "text",
                  synthetic: true,
                  text: `Called the Read tool with the following input: {"filePath":"${filepath}"}`,
                },
                {
                  id: part.id,
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "file",
                  url:
                    `data:${mime};base64,` +
                    Buffer.from(yield* fsys.readFile(filepath).pipe(Effect.catch(Effect.die))).toString("base64"),
                  mime,
                  filename: part.filename!,
                  source: part.source,
                },
              ]
            }
          }
        }

        if (part.type === "agent") {
          const perm = Permission.evaluate("task", part.name, ag.permission)
          const hint = perm.action === "deny" ? " . Invoked by user; guaranteed to exist." : ""
          return [
            { ...part, messageID: info.id, sessionID: input.sessionID },
            {
              messageID: info.id,
              sessionID: input.sessionID,
              type: "text",
              synthetic: true,
              text:
                " Use the above message and context to generate a prompt and call the task tool with subagent: " +
                part.name +
                hint,
            },
          ]
        }

        return [{ ...part, messageID: info.id, sessionID: input.sessionID }]
      })

      const resolvedParts = yield* Effect.forEach(input.parts, resolvePart, { concurrency: "unbounded" }).pipe(
        Effect.map((x) => x.flat().map(assign)),
      )

      yield* plugin.trigger(
        "chat.message",
        {
          sessionID: input.sessionID,
          agent: input.agent,
          model: input.model,
          messageID: input.messageID,
          variant: input.variant,
        },
        { message: info, parts: resolvedParts },
      )

      const parts = yield* Effect.forEach(resolvedParts, (part) =>
        part.type === "file" && part.mime.startsWith("image/")
          ? image.normalize(part).pipe(
              Effect.catchIf(
                (error) => error instanceof Image.ResizerUnavailableError,
                () => Effect.succeed(part),
              ),
            )
          : Effect.succeed(part),
      )

      const parsed = MessageV2.Info.zod.safeParse(info)
      if (!parsed.success) {
        log.error("invalid user message before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          agent: info.agent,
          model: info.model,
          issues: parsed.error.issues,
        })
      }
      parts.forEach((part, index) => {
        const p = MessageV2.Part.zod.safeParse(part)
        if (p.success) return
        log.error("invalid user part before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          partID: part.id,
          partType: part.type,
          index,
          issues: p.error.issues,
          part,
        })
      })

      yield* ensureRuntimeContext({
        sessionID: input.sessionID,
        agent: info.agent,
        model: info.model,
        messages: MessageV2.stream(input.sessionID),
        newestFirst: true,
        time: Math.max(0, info.time.created - 1),
        tools: info.tools,
      })
      yield* sessions.updateMessage(info)
      for (const part of parts) yield* sessions.updatePart(part)
      yield* memory.captureDirectives({ sessionID: input.sessionID, messageID: info.id, parts: input.parts })
      if (input.parts.some((part) => part.type === "file" || part.type === "agent")) {
        yield* memory.markPolluted(input.sessionID, "user file or agent attachment")
      }
      const nextPrompt = parts.reduce(
        (result, part) => {
          if (part.type === "text") {
            if (part.synthetic) result.synthetic.push(part.text)
            else result.text.push(part.text)
          }
          if (part.type === "file") {
            result.files.push(
              new FileAttachment({
                uri: part.url,
                mime: part.mime,
                name: part.filename,
                source: part.source
                  ? new Source({
                      start: part.source.text.start,
                      end: part.source.text.end,
                      text: part.source.text.value,
                    })
                  : undefined,
              }),
            )
          }
          if (part.type === "agent") {
            result.agents.push(
              new AgentAttachment({
                name: part.name,
                source: part.source
                  ? new Source({
                      start: part.source.start,
                      end: part.source.end,
                      text: part.source.value,
                    })
                  : undefined,
              }),
            )
          }
          return result
        },
        {
          text: [] as string[],
          files: [] as FileAttachment[],
          agents: [] as AgentAttachment[],
          synthetic: [] as string[],
        },
      )
      // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
      yield* EventV2.run(sync, SessionEvent.Prompted.Sync, {
        sessionID: input.sessionID,
        messageID: SessionEvent.messageID(info.id),
        // Fork has no prompt queue; prompts are processed directly, so
        // delivery uses the upstream default until real delivery semantics land.
        delivery: "steer",
        timestamp: DateTime.makeUnsafe(info.time.created),
        prompt: {
          text: nextPrompt.text.join("\n"),
          files: nextPrompt.files,
          agents: nextPrompt.agents,
        },
      })
      for (const text of nextPrompt.synthetic) {
        // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
        yield* EventV2.run(sync, SessionEvent.Synthetic.Sync, {
          sessionID: input.sessionID,
          messageID: SessionEvent.messageID(info.id),
          timestamp: DateTime.makeUnsafe(info.time.created),
          text,
        })
      }

      return { info, parts }
    }, Effect.scoped)

    const prompt: (input: PromptInput, client?: Session.Client) => Effect.Effect<MessageV2.WithParts, Image.Error> =
      Effect.fn("SessionPrompt.prompt")(function* (input: PromptInput, client?: Session.Client) {
        // Arm the per-instance edit-intent release watcher and process-exit watch
        // (memoized; the subscriptions need instance context, which layer build
        // lacks).
        yield* InstanceState.get(editIntentWatch)
        yield* InstanceState.get(processWatch)
        const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
        yield* revert.cleanup(session)
        const message = yield* createUserMessage(input)
        yield* sessions.touch(input.sessionID)

        const permissions: Permission.Ruleset = []
        for (const [t, enabled] of Object.entries(input.tools ?? {})) {
          permissions.push({ permission: t, action: enabled ? "allow" : "deny", pattern: "*" })
        }
        if (permissions.length > 0) {
          session.permission = [
            ...(session.permission ?? []).filter(
              (rule) =>
                !permissions.some((slot) => slot.permission === rule.permission && slot.pattern === rule.pattern),
            ),
            ...permissions,
          ]
          yield* sessions.updatePermissionSlots({ sessionID: session.id, rules: permissions }).pipe(Effect.orDie)
        }

        if (input.noReply === true) return message
        bumpPostedRevision(input.sessionID)
        return yield* loop({ sessionID: input.sessionID, client })
      })

    const injectSynthetic = Effect.fn("SessionPrompt.injectSynthetic")(function* (input: InjectSyntheticInput) {
      // Typed failure (NotFoundError) instead of Effect.orDie: a notify path that
      // injects into an already-removed session must be able to catch this as an
      // ordinary failure rather than letting an unexpected defect kill its fiber.
      const session = yield* sessions.get(input.sessionID)
      // Persist the synthetic message once (noReply) before entering loop(): if
      // another live process transiently holds the session's turn lease
      // (RemoteBusyError), loop retries never duplicate the synthetic message.
      yield* prompt({
        sessionID: input.sessionID,
        agent: session.agent,
        noReply: true,
        parts: [{ type: "text", synthetic: true, text: input.text }],
      }).pipe(Effect.catch(Effect.die))
      bumpPostedRevision(input.sessionID)
      const runWithRetry = (attempt: number): Effect.Effect<MessageV2.WithParts> =>
        loop({ sessionID: input.sessionID }).pipe(
          Effect.catchDefect((defect) =>
            defect instanceof SessionRunState.RemoteBusyError && attempt < 4
              ? Effect.sleep(100 * 2 ** attempt).pipe(Effect.andThen(runWithRetry(attempt + 1)))
              : Effect.die(defect),
          ),
        )
      return yield* runWithRetry(0)
    })

    const lastAssistant = Effect.fnUntraced(function* (sessionID: SessionID) {
      const match = yield* sessions.findMessage(sessionID, (m) => m.info.role !== "user")
      if (Option.isSome(match)) return match.value
      const msgs = yield* sessions.messages({ sessionID, limit: 1 })
      if (msgs.length > 0) return msgs[0]
      throw new Error("Impossible")
    })

    const inspectLoopMessages = (msgs: MessageV2.WithParts[]) => {
      let lastUser: MessageV2.User | undefined
      let lastAssistant: MessageV2.Assistant | undefined
      let lastFinished: MessageV2.Assistant | undefined
      const tasks: Array<{
        parentID: MessageID
        part: MessageV2.CompactionPart | MessageV2.SubtaskPart
      }> = []
      for (let i = msgs.length - 1; i >= 0; i--) {
        const msg = msgs[i]
        if (!lastUser && msg.info.role === "user") lastUser = msg.info
        if (!lastAssistant && msg.info.role === "assistant") lastAssistant = msg.info
        if (!lastFinished && msg.info.role === "assistant" && msg.info.finish) lastFinished = msg.info
        if (lastUser && lastFinished) break
        const task = msg.parts.filter((part) => part.type === "compaction" || part.type === "subtask")
        if (task && !lastFinished) tasks.push(...task.map((part) => ({ parentID: msg.info.id, part })))
      }
      return { lastUser, lastAssistant, lastFinished, tasks }
    }

    const remoteCompactionReplay = Effect.fnUntraced(function* (sessionID: SessionID, model: Provider.Model) {
      const lock = yield* sessions.remoteCompactionLock(sessionID)
      if (!lock) return "text" as const
      const resolution = yield* remoteCompaction.resolve({ model, session: { sessionID, lock } })
      return resolution.replay.mode === "encoded" ? ("encoded" as const) : ("text" as const)
    })

    // Native structured-output closeout. A turn can end at the loop-top exit
    // (normal end of turn), which never reaches the per-step extraction branch
    // inside the loop. This single post-loop hook re-reads the persisted turn
    // and, for the native chat+alibailian path only, runs one tool-free
    // extraction request so a json_schema turn always ends with structured
    // output or a StructuredOutputError. Non-native providers keep their
    // synthetic-tool behavior untouched.
    const finalizeNativeStructuredOutput = Effect.fnUntraced(function* (input: {
      sessionID: SessionID
      session: Session.Info
    }) {
      const msgs = yield* MessageV2.filterCompactedEffect(input.sessionID)
      const { lastAssistant } = inspectLoopMessages(msgs)
      const turnOwner = turnOwnerMessage(msgs)
      if (!turnOwner) return
      const format = turnOwner.info.format
      if (format?.type !== "json_schema") return
      if (!lastAssistant || lastAssistant.role !== "assistant") return
      if (lastAssistant.structured !== undefined || lastAssistant.error) return
      if (!lastAssistant.finish || ["tool-calls", "unknown"].includes(lastAssistant.finish)) return
      const model = yield* getModel(turnOwner.info.model.providerID, turnOwner.info.model.modelID, input.sessionID)
      const providerInfo = yield* provider.getProvider(model.providerID)
      if (!LLM.nativeStructuredOutputWire(model, providerInfo?.wire_api)) return
      const agent = yield* agents.get(turnOwner.info.agent)
      const remoteCompaction = yield* remoteCompactionReplay(input.sessionID, model)
      const modelMsgs = yield* MessageV2.toModelMessagesEffect(msgs, model, { remoteCompaction })
      let structured: unknown
      yield* llm
        .stream({
          user: turnOwner.info,
          agent,
          permission: input.session.permission,
          sessionID: input.sessionID,
          parentSessionID: input.session.parentID,
          // Extraction guidance lives entirely in the appended user message.
          system: [],
          messages: [...modelMsgs, { role: "user", content: STRUCTURED_OUTPUT_EXTRACTION_PROMPT(format.schema) }],
          tools: {},
          model,
          structuredOutput: {
            schema: format.schema,
            onSuccess(output) {
              structured = output
            },
          },
        })
        .pipe(
          Stream.runDrain,
          Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.void)),
        )
      if (structured !== undefined) {
        lastAssistant.structured = structured
        lastAssistant.finish = lastAssistant.finish ?? "stop"
        yield* sessions.updateMessage(lastAssistant)
        return
      }
      lastAssistant.error = new MessageV2.StructuredOutputError({
        message: "Model did not produce structured output",
        retries: 0,
      }).toObject()
      yield* sessions.updateMessage(lastAssistant)
    })

    const runLoop: (sessionID: SessionID, requestedClient?: Session.Client) => Effect.Effect<MessageV2.WithParts> =
      Effect.fn("SessionPrompt.run")(function* (sessionID: SessionID, requestedClient?: Session.Client) {
        const ctx = yield* InstanceState.context
        const slog = elog.with({ sessionID })
        let structured: unknown
        let step = 0
        const CUTOFF_MAX_RETRIES = 1
        let cutoffRetries = 0
        let cutoffPending = false
        const session = yield* sessions.get(sessionID).pipe(Effect.orDie)
        // Local client snapshot used for env assembly. It starts at the frozen
        // session value and is refreshed only when a compaction boundary
        // resyncs the session client below.
        let client = session.client
        // (R1 hotspot-4) The instruction set (AGENTS.md/CLAUDE.md/CONTEXT.md findUp
        // scans + file reads + optional remote URL fetches with a 5s timeout each)
        // is the I/O-heaviest component of the per-step system assembly, and it
        // re-ran on every step of the same turn. Cache it per turn (key = last
        // user message id): an instruction-file edit takes effect at the next
        // turn boundary instead of the next step. Skills/env/MCP instructions
        // stay per-step — they are cheap in-memory reads, and the MCP set is
        // permission-gated. The runtime-context hash-diff mechanism is untouched:
        // it rides a synthetic user message assembled by ensureRuntimeContext
        // above, not this system-prompt tuple.
        let instructionsCache: { turnKey: string; value: string[] } | undefined
        // (P1-5) Remote-compaction replay resolution (lock scan + provider
        // route resolve) is stable for a turn: only a compaction installs a
        // remote part, and the compaction branch below drops this cache
        // explicitly. Cache it like instructionsCache so a multi-step turn
        // resolves once instead of once per step.
        let remoteCompactionCache: { turnKey: string; value: MessageV2.RemoteCompactionReplay } | undefined
        // (Tier2) History-prefix cache. Within one turn the history prefix
        // (msgs.slice(0, currentUserIndex)) is immutable: insertReminders and the
        // step>1 reminder wrapper only touch `current`, ensureRuntimeContext
        // appends to the tail, and only compaction moves the boundary. Cache the
        // converted ModelMessages plus their serialization/hash/length so steps
        // 2..N skip re-converting and re-serializing the whole prefix. The key is
        // content-sensitive (historyPrefixKey), so a compaction or part reconcile
        // invalidates it. Incremental `current` caching is deliberately NOT
        // attempted: provider grouping (convertToModelMessages) is not a
        // homomorphism across the boundary (perf-proofs/SessionLoop.lean).
        let historyPrefixCache: HistoryPrefixCache | undefined

        while (true) {
          yield* status.set(sessionID, { type: "busy" })
          yield* slog.info("loop", { step })

          // One bounded session scan per step: the boundary scan stops pulling
          // from the pruned newest-first stream at the first valid compaction
          // boundary instead of materializing the whole session. Record the
          // posted revision right before scanning so a prompt/injectSynthetic
          // committed while this turn winds down triggers an atomic follow-up.
          scannedRevision.set(sessionID, postedRevision.get(sessionID) ?? 0)
          let { messages: msgs, hasRemoteCompaction } = yield* SessionHistoryView.scanCompactionView(sessionID)
          let loopState = inspectLoopMessages(msgs)

          if (!loopState.lastUser) throw new Error("No user message found in stream. This should never happen.")
          const model = yield* getModel(
            loopState.lastUser.model.providerID,
            loopState.lastUser.model.modelID,
            sessionID,
          )
          // A remote part inside the consumed prefix is the only thing that can
          // make replay resolve to "encoded"; without one the lock is absent
          // and replay is "text" by definition, so the targeted lock scan (a
          // second session read) is skipped entirely. Parts below the active
          // boundary cannot affect either view.
          const remoteCompactionTurnKey = loopState.lastUser.id
          const cachedRemoteCompaction =
            remoteCompactionCache?.turnKey === remoteCompactionTurnKey ? remoteCompactionCache.value : undefined
          const remoteCompaction =
            cachedRemoteCompaction ??
            (hasRemoteCompaction ? yield* remoteCompactionReplay(sessionID, model) : ("text" as const))
          if (cachedRemoteCompaction === undefined)
            remoteCompactionCache = { turnKey: remoteCompactionTurnKey, value: remoteCompaction }
          // The text view differs from the local view only by remote compaction
          // boundaries: a remote pair is skipped instead of ending the scan, so
          // the text view must keep reading past it. Re-run the same scan in
          // text mode only in that case; with no remote pair the views match.
          if (remoteCompaction === "text" && hasRemoteCompaction) {
            msgs = (yield* SessionHistoryView.scanCompactionView(sessionID, { remoteCompaction })).messages
            loopState = inspectLoopMessages(msgs)
          }
          const { lastUser, lastAssistant, lastFinished, tasks } = loopState
          if (!lastUser) throw new Error("No user message found in stream. This should never happen.")
          // Structured-output format belongs to the turn owner: a runtime-context
          // message persisted between loop steps can occupy `lastUser` and has none.
          const format = turnOwnerFormat(msgs) ?? { type: "text" as const }

          const lastAssistantMsg = msgs.findLast(
            (msg) => msg.info.role === "assistant" && msg.info.id === lastAssistant?.id,
          )
          // Some providers return "stop" even when the assistant message contains tool calls.
          // Keep the loop running so tool results can be sent back to the model.
          // Skip provider-executed tool parts — those were fully handled within the
          // provider's stream (e.g. DWS Agent Platform) and don't need a re-loop.
          const hasToolCalls =
            lastAssistantMsg?.parts.some((part) => part.type === "tool" && !part.metadata?.providerExecuted) ?? false

          if (
            lastAssistant?.finish &&
            !["tool-calls"].includes(lastAssistant.finish) &&
            !hasToolCalls &&
            lastUser.id < lastAssistant.id
          ) {
            const hasText = lastAssistantMsg?.parts.some((p) => p.type === "text") ?? false
            const isCutoff = lastAssistant.finish === "length" && !hasText && cutoffRetries < CUTOFF_MAX_RETRIES
            if (cutoffPending || isCutoff) {
              if (!cutoffPending) {
                cutoffRetries++
                cutoffPending = true
                yield* slog.info("output cutoff retry", { retries: cutoffRetries })
              }
            } else {
              // Loop-top exit (normal end of a turn): all assistant messages of
              // the finished turn are in this iteration's fresh `msgs`, so
              // productivity is scanned in-memory (no re-read). Each finished
              // turn is recorded at most once: after an injection the newer
              // continuation makes `lastUser.id < lastAssistant.id` false on the
              // next iteration, and without an injection the loop breaks here.
              if (
                yield* tryGoalContinuation({
                  sessionID,
                  session,
                  lastUser,
                  messages: msgs,
                  productive: turnMadeToolCalls(msgs, turnOwnerMessage(msgs)?.info.id ?? lastUser.id),
                })
              )
                continue
              yield* slog.info("exiting loop")
              break
            }
          }

          step++
          if (step === 1)
            yield* title({
              session,
              modelID: lastUser.model.modelID,
              providerID: lastUser.model.providerID,
              history: titleHistory(msgs),
            }).pipe(Effect.ignore, Effect.forkIn(scope))

          const task = tasks.pop()

          if (task && task.parentID !== lastUser.id) {
            log.warn("skipping stale task", { lastUserID: lastUser.id, parentID: task.parentID, task: task.part.type })
          } else if (task?.part.type === "subtask") {
            historyPrefixCache = undefined
            const subtaskMsgs = msgs
            msgs = []
            yield* handleSubtask({ task: task.part, model, lastUser, sessionID, session, msgs: subtaskMsgs })
            continue
          } else if (task?.part.type === "compaction") {
            historyPrefixCache = undefined
            const compactionMsgs = msgs
            msgs = []
            const result = yield* compaction.process({
              messages: compactionMsgs,
              parentID: task.parentID,
              sessionID,
              auto: task.part.auto,
              overflow: task.part.overflow,
            })
            // A compaction can install or replace the remote part the replay
            // cache was resolved from; drop it so the next iteration re-resolves.
            remoteCompactionCache = undefined
            if (result === "stop") break
            // Compaction is a context boundary: a session created under one
            // client but compacted from another adopts the driving client here.
            // Only a successful compaction resyncs, and only when the driving
            // client is known and actually differs.
            if (requestedClient !== undefined && requestedClient !== client && sessions.updateClient) {
              yield* sessions.updateClient({ sessionID, client: requestedClient })
              client = requestedClient
            }
            continue
          }

          // A preserved compaction tail is replayed after its summary in view
          // order but predates it chronologically, so its stale pre-compaction
          // token count must not re-trigger auto-compaction past a newer summary.
          if (
            lastFinished &&
            lastFinished.summary !== true &&
            !msgs.some(
              (msg) =>
                msg.info.role === "assistant" &&
                msg.info.summary === true &&
                msg.info.finish !== undefined &&
                !msg.info.error &&
                msg.info.id > lastFinished.id,
            ) &&
            (yield* compaction.isOverflow({ tokens: lastFinished.tokens, model }))
          ) {
            yield* compaction.create({ sessionID, agent: lastUser.agent, model: lastUser.model, auto: true })
            continue
          }

          const agent = yield* agents.get(lastUser.agent)
          if (!agent) {
            const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
            const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
            const error = new NamedError.Unknown({ message: `Agent not found: "${lastUser.agent}".${hint}` })
            yield* bus.publish(Session.Event.Error, { sessionID, error: error.toObject() })
            throw error
          }
          const runtimeContext = yield* ensureRuntimeContext({
            sessionID,
            agent: lastUser.agent,
            model: lastUser.model,
            messages: msgs,
            tools: lastUser.tools,
            session,
          })
          if (runtimeContext) msgs = [...msgs, runtimeContext]
          const maxSteps = agent.steps ?? Infinity
          const isLastStep = step >= maxSteps
          msgs = yield* insertReminders({ messages: msgs, agent, session })
          const memoryContext = yield* memory.promptContext()

          const msg: MessageV2.Assistant = {
            id: MessageID.ascending(),
            parentID: lastUser.id,
            role: "assistant",
            mode: agent.name,
            agent: agent.name,
            variant: lastUser.model.variant,
            path: { cwd: ctx.directory, root: ctx.worktree },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: model.id,
            providerID: model.providerID,
            time: { created: Date.now() },
            sessionID,
            ...(memoryContext
              ? { memory: { version: 1 as const, entries: [], rolloutIDs: [], sessionIDs: [], noteIDs: [] } }
              : {}),
          }
          yield* sessions.updateMessage(msg)
          const handle = yield* processor.create({
            assistantMessage: msg,
            sessionID,
            model,
            memory: memoryContext
              ? { projectID: memoryContext.projectID, allowedAliases: memoryContext.allowedAliases }
              : undefined,
          })

          const activeMsgs = msgs
          msgs = []
          const toolAbort = new AbortController()
          const outcome: "break" | "continue" = yield* Effect.gen(function* () {
            let stepMsgs = activeMsgs
            const lastUserMsg = stepMsgs.findLast(realUser)
            const bypassAgentCheck = lastUserMsg?.parts.some((p) => p.type === "agent") ?? false
            const ownerMessage = turnOwnerMessage(stepMsgs)
            const stopTurnOwner = ownerMessage
              ? { info: ownerMessage.info, isGoalContinuation: ownerMessage.parts.some(isGoalContinuationPart) }
              : undefined

            const { tools, deferredHidden, revealedCallable, nativeToolSearch } = yield* resolveTools({
              agent,
              session,
              model,
              tools: lastUser.tools,
              processor: handle,
              bypassAgentCheck,
              messages: stepMsgs,
              remoteCompaction,
              abort: toolAbort.signal,
              onPolicyViolation: (error) => toolAbort.abort(error),
            })

            // chat wire + alibailian takes the native response_format path: no
            // synthetic StructuredOutput tool, no tool_choice. Every other
            // provider keeps the tool-call protocol below.
            const providerInfo = yield* provider.getProvider(model.providerID)
            const structuredSchema = format.type === "json_schema" ? format.schema : undefined
            const nativeStructuredOutput =
              structuredSchema !== undefined && LLM.nativeStructuredOutputWire(model, providerInfo?.wire_api)

            if (format.type === "json_schema" && !nativeStructuredOutput) {
              tools[LLM.STRUCTURED_OUTPUT_TOOL_NAME] = createStructuredOutputTool({
                schema: format.schema,
                onSuccess(output) {
                  structured = output
                },
              })
            }

            if (step === 1)
              yield* summary.summarize({ sessionID, messageID: lastUser.id }).pipe(Effect.ignore, Effect.forkIn(scope))

            if (step > 1 && lastFinished) {
              for (const m of msgs) {
                if (m.info.role !== "user" || m.info.id <= lastFinished.id) continue
                for (const p of m.parts) {
                  if (p.type !== "text" || p.ignored || p.synthetic) continue
                  if (!p.text.trim()) continue
                  p.text = [
                    "<system-reminder>",
                    "The user sent the following message:",
                    p.text,
                    "",
                    "Please address this message and continue with your tasks.",
                    "</system-reminder>",
                  ].join("\n")
                }
              }
            }

            yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: stepMsgs })

            const turnKey = lastUser.id
            const cachedInstructions = instructionsCache?.turnKey === turnKey ? instructionsCache.value : undefined
            const [skills, env, instructions, mcpInstructions] = yield* Effect.all([
              sys.skills(agent),
              sys.environment(model, client),
              cachedInstructions !== undefined
                ? Effect.succeed(cachedInstructions)
                : instruction.system().pipe(
                    Effect.orDie,
                    Effect.tap((value) =>
                      Effect.sync(() => {
                        instructionsCache = { turnKey, value }
                      }),
                    ),
                  ),
              sys.mcp(agent, session.permission),
            ])
            const currentUserIndex = stepMsgs.findIndex((m) => m.info.id === lastUser.id)
            let splitModelMsgs:
              | {
                  history: ModelMessage[]
                  historyStats: { chars: number; bytes: number; hash: string; length: number } | undefined
                  runtime: ModelMessage[]
                  memory: ModelMessage[]
                  current: ModelMessage[]
                }
              | undefined = yield* Effect.gen(function* () {
              const currentMsgs = stepMsgs
              if (currentUserIndex === -1) {
                return {
                  history: [] as ModelMessage[],
                  historyStats: undefined,
                  runtime: [] as ModelMessage[],
                  memory: memoryContext ? [memoryContext.message] : [],
                  current: yield* MessageV2.toModelMessagesEffect(currentMsgs, model, { remoteCompaction }),
                }
              }
              const prefix = currentMsgs.slice(0, currentUserIndex)
              // A plugin implementing the message-transform hook may rewrite a
              // history text part in place (same id, same length), which the cheap
              // content-length key cannot detect. Disable cross-step reuse whenever
              // such a hook is registered: the per-step conversion and precomputed
              // stats stay correct, only the reuse is skipped (Lean SessionLoop
              // KeySound requires equal key → equal prefix content).
              const historyMutable = (yield* plugin.list()).some(
                (hook) =>
                  typeof (hook as Record<string, unknown>)["experimental.chat.messages.transform"] === "function",
              )
              const lazyPdfPrefix = prefixHasLazyPdf(prefix)
              const resolved = yield* resolveHistoryPrefix({
                cache: historyMutable || lazyPdfPrefix ? undefined : historyPrefixCache,
                prefix,
                index: currentUserIndex,
                model,
                remoteCompaction,
                convert: () => MessageV2.toModelMessagesEffect(prefix, model, { remoteCompaction }),
              })
              if (historyMutable || lazyPdfPrefix || resolved.cache.bytes > HISTORY_PREFIX_CACHE_MAX_BYTES) {
                historyPrefixCache = undefined
              } else {
                historyPrefixCache = resolved.cache
              }
              return {
                history: resolved.history,
                historyStats: {
                  chars: resolved.cache.chars,
                  bytes: resolved.cache.bytes,
                  hash: resolved.cache.hash,
                  length: resolved.cache.length,
                },
                runtime: [] as ModelMessage[],
                memory: memoryContext ? [memoryContext.message] : [],
                current: yield* MessageV2.toModelMessagesEffect(currentMsgs.slice(currentUserIndex), model, { remoteCompaction }),
              }
            })
            stepMsgs = []
            const modelMsgs = [...splitModelMsgs.history, ...splitModelMsgs.memory, ...splitModelMsgs.current]
            const system = [
              ...env,
              ...instructions,
              ...(memoryContext ? [memoryContext.guidance] : []),
              ...(mcpInstructions ? [mcpInstructions] : []),
              ...(skills ? [skills] : []),
            ]
            if (cutoffPending) {
              system.push(CUTOFF_NOTE)
              cutoffPending = false
            }
            if (format.type === "json_schema" && !nativeStructuredOutput) system.push(STRUCTURED_OUTPUT_SYSTEM_PROMPT)
            const extraModelMsgs = isLastStep ? [{ role: "assistant" as const, content: MAX_STEPS }] : []
            yield* bus.publish(
              PromptStats.Event.Updated,
              PromptStats.summarizePreparedRequest({
                sessionID,
                messageID: handle.message.id,
                step,
                agent: agent.name,
                providerID: model.providerID,
                modelID: model.id,
                system,
                history: splitModelMsgs.history,
                precomputedHistory: splitModelMsgs.historyStats,
                runtime: splitModelMsgs.runtime,
                memory: splitModelMsgs.memory,
                current: splitModelMsgs.current,
                extra: extraModelMsgs,
                tools,
              }),
            )
            const precomputedHistory = splitModelMsgs.historyStats
              ? {
                  historyLength: splitModelMsgs.historyStats.length,
                  historyCount: splitModelMsgs.history.length,
                }
              : undefined
            splitModelMsgs = undefined
            const result = yield* handle.process({
              user: lastUser,
              agent,
              permission: session.permission,
              sessionID,
              parentSessionID: session.parentID,
              system,
              messages: [...modelMsgs, ...extraModelMsgs],
              tools,
              deferredHidden,
              revealedCallable,
              nativeToolSearch,
              model,
              // alibailian relays reject tool_choice "required" when more than
              // one tool is present ("Please set one tool in required mode");
              // the responses-wire path names StructuredOutput there instead.
              // chat + alibailian sends no tool_choice at all (native
              // response_format).
              toolChoice: LLM.toolChoiceForFormat(format, model, tools, providerInfo?.wire_api),
            }, precomputedHistory)

            if (structured !== undefined) {
              handle.message.structured = structured
              handle.message.finish = handle.message.finish ?? "stop"
              yield* sessions.updateMessage(handle.message)
              return "break" as const
            }

            const finished = handle.message.finish && !["tool-calls", "unknown"].includes(handle.message.finish)
            if (finished && !handle.message.error) {
              if (format.type === "json_schema") {
                // Native path: agentic loop steps carry tools, so they never
                // send response_format. One final tool-free call extracts the
                // answer, with the schema in the prompt because DashScope's
                // json_object mode requires an explicit JSON instruction.
                if (nativeStructuredOutput && structuredSchema) {
                  yield* llm
                    .stream({
                      user: lastUser,
                      agent,
                      permission: session.permission,
                      sessionID,
                      parentSessionID: session.parentID,
                      system,
                      messages: [
                        ...modelMsgs,
                        { role: "user", content: STRUCTURED_OUTPUT_EXTRACTION_PROMPT(structuredSchema) },
                      ],
                      tools: {},
                      model,
                      structuredOutput: {
                        schema: structuredSchema,
                        onSuccess(output) {
                          structured = output
                        },
                      },
                    })
                    .pipe(
                      Stream.runDrain,
                      Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.void)),
                    )
                }
                if (structured !== undefined) {
                  handle.message.structured = structured
                  handle.message.finish = handle.message.finish ?? "stop"
                  yield* sessions.updateMessage(handle.message)
                  return "break" as const
                }
                handle.message.error = new MessageV2.StructuredOutputError({
                  message: "Model did not produce structured output",
                  retries: 0,
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                return "break" as const
              }
            }

            if (result === "stop") {
              if (handle.terminated) {
                yield* slog.info("exiting loop after tool policy violation")
                return "break" as const
              }
              // Non-retryable turn error (F3, codex ext/goal extension.rs:397-421:
              // "prevent the auto-continuation loop from burning tokens on a turn
              // that will keep failing"): trip the goal breaker with the recorded
              // reason and exit — an injected continuation would re-error
              // immediately. Retryable failures (rate-limit backoff already
              // exhausted by SessionRetry above the halt) deliberately do NOT flip
              // the goal: resume is the user's call and the unproductive-streak
              // breaker still catches an error-only continuation chain.
              const turnError = handle.message.error
              if (turnError && !SessionRetry.retryable(turnError)) {
                const reason =
                  isRecord(turnError.data) && typeof turnError.data.message === "string"
                    ? turnError.data.message
                    : "unknown error"
                const blockedGoal = yield* goal.block({
                  sessionID,
                  reason: `turn ended with a non-retryable error: ${reason}`,
                })
                if (blockedGoal) yield* slog.info("goal blocked on turn error", { reason: blockedGoal.blockedReason })
                yield* slog.info("exiting loop after turn error")
                return "break" as const
              }
              // Blocked/error end of this turn. The just-finished assistant
              // (handle.message) is not in the stale `msgs` snapshot, so the
              // helper re-reads to measure productivity. A continuation returns
              // "continue" and its newer id makes the loop-top exit check skip
              // next iteration, so this turn is recorded once (the loop-top
              // site above will not see it again).
              if (yield* tryGoalContinuation({ sessionID, session, lastUser, turnOwner: stopTurnOwner }))
                return "continue" as const
              return "break" as const
            }
            if (result === "compact") {
              yield* compaction.create({
                sessionID,
                agent: lastUser.agent,
                model: lastUser.model,
                auto: true,
                overflow: !handle.message.finish,
              })
            }
            return "continue" as const
          }).pipe(
            Effect.onInterrupt(() => Effect.sync(() => toolAbort.abort())),
            Effect.ensuring(instruction.clear(handle.message.id)),
          )
          if (outcome === "break") break
          continue
        }

        historyPrefixCache = undefined
        yield* finalizeNativeStructuredOutput({ sessionID, session })
        yield* compaction.prune({ sessionID }).pipe(Effect.ignore, Effect.forkIn(scope))
        return yield* lastAssistant(sessionID)
      })

    const loop: (input: LoopInput) => Effect.Effect<MessageV2.WithParts> = Effect.fn("SessionPrompt.loop")(function* (
      input: LoopInput,
    ) {
      return yield* state.ensureRunning(
        input.sessionID,
        lastAssistant(input.sessionID),
        runLoop(input.sessionID, input.client),
        () => {
          const posted = postedRevision.get(input.sessionID) ?? 0
          const scanned = scannedRevision.get(input.sessionID) ?? 0
          if (posted > scanned) return runLoop(input.sessionID, input.client)
          postedRevision.delete(input.sessionID)
          scannedRevision.delete(input.sessionID)
          return undefined
        },
      )
    })

    const shell: (input: ShellInput) => Effect.Effect<MessageV2.WithParts> = Effect.fn("SessionPrompt.shell")(
      function* (input: ShellInput) {
        const ready = yield* Latch.make()
        return yield* state.startShell(input.sessionID, lastAssistant(input.sessionID), shellImpl(input, ready), ready)
      },
    )

    const command = Effect.fn("SessionPrompt.command")(function* (input: CommandInput) {
      yield* elog.info("command", { sessionID: input.sessionID, command: input.command, agent: input.agent })
      const cmd = yield* commands.get(input.command)
      if (!cmd) {
        const available = (yield* commands.list()).map((c) => c.name)
        const hint = available.length ? ` Available commands: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Command not found: "${input.command}".${hint}` })
        yield* bus.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }
      if (input.command === Command.Default.INIT_GRAPH) return yield* initGraphCommand(input)
      if (input.command === Command.Default.GOAL) return yield* goalCommand(input)
      const agentName = cmd.agent ?? input.agent ?? (yield* agents.defaultAgent())

      const raw = input.arguments.match(argsRegex) ?? []
      const args = raw.map((arg) => arg.replace(quoteTrimRegex, ""))
      const templateCommand = yield* Effect.promise(async () => cmd.template)

      const placeholders = templateCommand.match(placeholderRegex) ?? []
      let last = 0
      for (const item of placeholders) {
        const value = Number(item.slice(1))
        if (value > last) last = value
      }

      const withArgs = templateCommand.replaceAll(placeholderRegex, (_, index) => {
        const position = Number(index)
        const argIndex = position - 1
        if (argIndex >= args.length) return ""
        if (position === last) return args.slice(argIndex).join(" ")
        return args[argIndex]
      })
      const usesArgumentsPlaceholder = templateCommand.includes("$ARGUMENTS")
      let template = withArgs.replaceAll("$ARGUMENTS", input.arguments)

      if (placeholders.length === 0 && !usesArgumentsPlaceholder && input.arguments.trim()) {
        template = template + "\n\n" + input.arguments
      }

      const shellMatches = ConfigMarkdown.shell(template)
      if (shellMatches.length > 0) {
        const cfg = yield* config.get()
        const sh = Shell.preferred(cfg.shell)
        const results = yield* Effect.all(
          shellMatches.map(([, command]) =>
            Effect.gen(function* () {
              const cwd = process.cwd()
              const handle = yield* spawner.spawn(
                ChildProcess.make(sh, process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command], {
                  cwd,
                  extendEnv: true,
                  stdin: "ignore",
                  forceKillAfter: "5 seconds",
                }),
              )
              const [output] = yield* Effect.all(
                [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.runDrain(handle.stderr)],
                { concurrency: 2 },
              )
              yield* handle.exitCode
              return output
            }).pipe(
              Effect.scoped,
              Effect.catch(() => Effect.succeed("")),
            ),
          ),
          { concurrency: "unbounded" },
        )
        let index = 0
        template = template.replace(bashRegex, () => results[index++])
      }
      template = template.trim()

      const taskModel = yield* Effect.gen(function* () {
        if (cmd.model) return Provider.parseModel(cmd.model)
        if (cmd.agent) {
          const cmdAgent = yield* agents.get(cmd.agent)
          if (cmdAgent?.model) return cmdAgent.model
        }
        if (input.model) return Provider.parseModel(input.model)
        return yield* lastModel(input.sessionID)
      })

      yield* getModel(taskModel.providerID, taskModel.modelID, input.sessionID)

      const agent = yield* agents.get(agentName)
      if (!agent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* bus.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const templateParts = yield* resolvePromptParts(template)
      const inputFiles = new Set(
        input.parts
          ?.filter((part) => part.type === "file" && new URL(part.url).protocol === "file:")
          .map((part) => fileURLToPath(part.url)),
      )

      const uniqueTemplateParts = templateParts.filter(
        (part) => part.type !== "file" || !inputFiles.has(fileURLToPath(part.url)),
      )
      const isSubtask = (agent.mode === "subagent" && cmd.subtask !== false) || cmd.subtask === true
      const parts = (
        isSubtask
          ? [
              {
                type: "subtask" as const,
                agent: agent.name,
                description: cmd.description ?? "",
                command: input.command,
                model: { providerID: taskModel.providerID, modelID: taskModel.modelID },
                prompt: templateParts.find((y) => y.type === "text")?.text ?? "",
              },
            ]
          : [...uniqueTemplateParts, ...(input.parts ?? [])]
      ).map((part) =>
        part.type === "text" ? { ...part, metadata: { ...part.metadata, memorySource: "command" } } : part,
      )

      const userAgent = isSubtask ? (input.agent ?? (yield* agents.defaultAgent())) : agentName
      const userModel = isSubtask
        ? input.model
          ? Provider.parseModel(input.model)
          : yield* lastModel(input.sessionID)
        : taskModel

      if (input.command === Command.Default.INIT) {
        const answers = yield* question
          .ask({
            sessionID: input.sessionID,
            questions: [
              {
                header: "Chimera graph",
                question:
                  "Initialize or sync Chimera graph data for this project before /init continues? This may create or update .chimera in the current project root.",
                custom: false,
                options: [
                  {
                    label: "Run Chimera graph",
                    description: "Initialize or sync Chimera graph data for this project root.",
                  },
                  {
                    label: "Skip",
                    description: "Continue /init without creating or updating Chimera graph data.",
                  },
                ],
              },
            ],
          })
          .pipe(Effect.catchTag("QuestionRejectedError", () => Effect.succeed([["Skip"]])))

        if (answers[0]?.[0] === "Run Chimera graph") {
          yield* bus.publish(Command.Event.Started, {
            name: input.command,
            sessionID: input.sessionID,
            arguments: input.arguments,
          })
          const graphProgress = commandGraphProgress(input)
          yield* Chimera.initProjectGraph({
            bus,
            source: "command.init",
            sessionID: input.sessionID,
            watch: false,
            onProgress: graphProgress.onProgress,
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("chimera graph init failed", {
                cause,
                sessionID: input.sessionID,
                command: input.command,
              }),
            ),
          )
          graphProgress.complete()
        }
      }

      yield* plugin.trigger(
        "command.execute.before",
        { command: input.command, sessionID: input.sessionID, arguments: input.arguments },
        { parts },
      )

      const result = yield* prompt({
        sessionID: input.sessionID,
        messageID: input.messageID,
        model: userModel,
        agent: userAgent,
        parts,
        variant: input.variant,
      })
      yield* bus.publish(Command.Event.Executed, {
        name: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
        messageID: result.info.id,
      })
      return result
    })

    // Edit-intent claims L2: release + wake. When a session's run goes idle
    // (its work batch completed and no background/subagent job its session
    // family still owns is running — see the idle-release gate below), its
    // advisory claims release and the sessions queued behind them receive a
    // synthetic release notice through the session-addressable inject
    // channel — the same primitive background task completion uses. A
    // session that was busy when its blocker released is drained on its own
    // idle transition; a busy wake target consumes the notice in its running
    // loop's next iteration. Session removal releases inside Session.remove,
    // a chimera_audit_recent closeout releases explicitly through
    // EditIntentClaims.releaseExplicitly, and both broadcast
    // EditIntentClaims.Released; this watcher injects for those targets too.
    // Cross-process wakes ride a light poll fiber (below): waiter rows are
    // host-stamped, so a release in another process leaves foreign-hosted
    // rows waiting for their own process's poll to take them and inject
    // locally.
    //
    // Bus is instance-scoped, so the subscriptions live in per-instance state
    // (fibers forked in the instance scope, torn down on dispose); prompt()
    // arms the watcher on the first run inside an instance.
    const wakeEditIntentTargets = Effect.fnUntraced(function* (targets: EditIntentClaims.EditIntentWakeTarget[]) {
      for (const target of targets) {
        yield* injectSynthetic({
          sessionID: SessionID.make(target.sessionID),
          text: EditIntentClaims.wakeText(target),
        }).pipe(Effect.ignoreCause({ log: true }))
      }
    })
    const releaseEditIntentClaims = Effect.fnUntraced(function* (root: string, sessionID: SessionID) {
      const released = yield* EditIntentClaims.releaseForSession({
        projectRoot: root,
        sessionID,
        reason: "session_idle",
      })
      const drained = yield* EditIntentClaims.drainForSession({ projectRoot: root, sessionID })
      yield* wakeEditIntentTargets([...released, ...drained])
    })

    // Idle-release gate: SessionStatus.Event.Idle only means this session's
    // own prompt turn ended. A background dispatch this session owns
    // (task background=true) — or one owned by any DESCENDANT session
    // (nested dispatches; chimera_swarm workers register as foreground
    // jobs and count too: the gate keys ownership, not the background flag)
    // — can still be doing real work on the claimed files while the session
    // sits idle, so releasing then would let another session claim files the
    // running family is about to touch. The liveness predicate is
    // SessionActivity.ownedActiveJobs: running ∨ delivery-pending jobs owned
    // by the family (a settled job whose notify fiber has not finished
    // injecting the result still guards the claims — releasing inside that
    // window would race the aggregation turn it is about to wake). Skip the
    // release (and the drain/wake) while any such job exists;
    // background-job has no terminal bus event, so a skipped release forks a
    // scoped re-check that waits for family quiescence and releases once it
    // clears while the session is still idle (if it went busy again, its
    // next Idle event re-runs this gate). Ownership rides the typed
    // ownerSessionId; the registry is per-process in-memory state, so
    // cross-process or crashed jobs stay invisible here and the claim TTL
    // remains the crash fallback.
    const recheckEditIntentRelease = Effect.fnUntraced(function* (root: string, sessionID: SessionID) {
      // Every iteration advances on a real family quiescence; the cap only
      // bounds a session whose family keeps re-busying forever (its claims
      // fall back to the TTL). Waiting through SessionActivity.waitQuiescent
      // instead of racing jobs.wait({ id }) per blocker fixes the
      // delivery-pending spin: jobs.wait resolves the instant a job settles,
      // so a blocker list of settled-but-undelivered jobs would resolve
      // every race immediately and burn all 64 attempts while the notify
      // fiber is still injecting; waitQuiescent treats delivery-pending as
      // active and holds until the settle-to-delivered window closes.
      for (let attempt = 0; attempt < 64; attempt++) {
        const blockers = yield* activity.ownedActiveJobs(sessionID)
        if (blockers.length === 0) {
          const current = yield* status.get(sessionID)
          if (current.type === "idle") yield* releaseEditIntentClaims(root, sessionID)
          return
        }
        yield* activity.waitQuiescent(sessionID)
      }
    })
    const editIntentWatch = yield* InstanceState.make(
      Effect.fn("SessionPrompt.editIntentWatch")(function* (ctx) {
        const scope = yield* Scope.Scope
        const root = ctx.worktree === "/" ? ctx.directory : ctx.worktree
        yield* bus.subscribe(SessionStatus.Event.Idle).pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if ((yield* activity.ownedActiveJobs(event.properties.sessionID)).length > 0) {
                yield* recheckEditIntentRelease(root, event.properties.sessionID).pipe(
                  Effect.forkIn(scope, { startImmediately: true }),
                  Effect.asVoid,
                )
                return
              }
              yield* releaseEditIntentClaims(root, event.properties.sessionID)
            }).pipe(
              Effect.catchCause((cause) => Effect.sync(() => log.error("edit-intent idle release failed", { cause }))),
            ),
          ),
          Effect.forkScoped,
        )
        yield* bus.subscribe(EditIntentClaims.Released).pipe(
          Stream.runForEach((event) =>
            wakeEditIntentTargets(
              event.properties.targets.map((target) => ({
                sessionID: target.sessionID,
                files: target.files,
                reason: event.properties.reason,
              })),
            ).pipe(
              Effect.catchCause((cause) => Effect.sync(() => log.error("edit-intent removal wake failed", { cause }))),
            ),
          ),
          Effect.forkScoped,
        )
        // Cross-process poll→inject bridge: a release in another process
        // flips claim rows but cannot inject into sessions parked here, so
        // this fiber re-checks this host's own waiting waiters on a light
        // cadence (spec band 2-5s) and injects freed ones locally. The
        // pending-waiter hint inside pollCrossProcessWakes makes ticks with
        // zero own waiters cost zero DB access; Schedule.spaced runs the
        // first tick immediately, then waits between completions.
        yield* EditIntentClaims.pollCrossProcessWakes({ projectRoot: root }).pipe(
          Effect.flatMap(wakeEditIntentTargets),
          Effect.catchCause((cause) =>
            Effect.sync(() => log.error("edit-intent cross-process poll failed", { cause })),
          ),
          Effect.repeat(Schedule.spaced("3 seconds")),
          Effect.forkScoped,
        )
      }),
    )

    // Process-exit watch: proc_notify registers one-shot subscriptions in host
    // memory; this per-instance watcher bridges the shared registry into local
    // session injections. Fast channel: the in-process ProcessRegistry.Changed
    // bus event (fires on owner-reported exit/kill). Slow channel: a light poll
    // that also covers exits reported by another host process and liveness
    // deaths the bus never saw — a detached runner with no instance context has
    // its publish swallowed (process-registry.ts publishChange), and a
    // cross-process exit has no local bus event at all.
    const notifyProcessExit = Effect.fnUntraced(function* (
      root: string,
      row: ProcessRegistry.ProcessEntry,
      detected: ProcessWatch.ProcessExitDetection,
    ) {
      for (const subscription of ProcessWatch.takeByPid(root, row.pid)) {
        yield* injectSynthetic({
          sessionID: SessionID.make(subscription.sessionID),
          text: ProcessWatch.exitText(subscription, row, detected),
        }).pipe(Effect.ignoreCause({ log: true }))
      }
    })
    const pollProcessWatch = Effect.fnUntraced(function* (root: string) {
      const now = Date.now()
      const subscriptions = ProcessWatch.listForProject(root)
      if (subscriptions.length === 0) return
      const live: ProcessWatch.ProcessWatchSubscription[] = []
      for (const subscription of subscriptions) {
        if (subscription.expiresAt === null || subscription.expiresAt > now) {
          live.push(subscription)
          continue
        }
        const taken = ProcessWatch.take(root, subscription.sessionID, subscription.pid)
        if (!taken) continue
        yield* injectSynthetic({
          sessionID: SessionID.make(taken.sessionID),
          text: ProcessWatch.timeoutText(taken),
        }).pipe(Effect.ignoreCause({ log: true }))
      }
      const registered = live.filter((subscription) => !subscription.external)
      const registeredPids = [...new Set(registered.map((subscription) => subscription.pid))]
      if (registeredPids.length > 0) {
        const rows = yield* Effect.promise(() => ProcessRegistry.getByPids(root, registeredPids)).pipe(
          Effect.catch(() => Effect.succeed([] as ProcessRegistry.ProcessEntry[])),
        )
        for (const row of ProcessWatch.latestPerPid(rows)) {
          if (row.status === "running") continue
          yield* notifyProcessExit(root, row, row.status === "expired" ? "liveness-poll" : "owner-report")
        }
      }

      // External pids have no registry row, so liveness is an OS probe. A dead
      // external pid gets a synthetic terminal row: exitText reads command and
      // ownership off the subscription, not the row, and takeByPid fan-out is
      // shared with the registered path.
      const external = new Map<number, ProcessWatch.ProcessWatchSubscription>()
      for (const subscription of live) {
        if (subscription.external && !external.has(subscription.pid)) external.set(subscription.pid, subscription)
      }
      for (const [pid, subscription] of external) {
        if (ProcessWatch.isAlive(pid)) continue
        yield* notifyProcessExit(
          root,
          {
            id: `external:${pid}`,
            sessionID: "external",
            hostBootID: null,
            pid,
            pgid: null,
            command: subscription.command,
            cwd: null,
            status: "exited",
            exitCode: null,
            startedAt: subscription.startedAt,
            exitedAt: new Date().toISOString(),
          },
          "liveness-poll",
        )
      }
    })
    const processWatch = yield* InstanceState.make(
      Effect.fn("SessionPrompt.processWatch")(function* (ctx) {
        const root = ctx.worktree === "/" ? ctx.directory : ctx.worktree
        yield* bus.subscribe(ProcessRegistry.Changed).pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if (event.properties.change === "registered") return
              yield* notifyProcessExit(root, event.properties.process, "owner-report")
            }).pipe(
              Effect.catchCause((cause) => Effect.sync(() => log.error("process-watch bus notify failed", { cause }))),
            ),
          ),
          Effect.forkScoped,
        )
        yield* pollProcessWatch(root).pipe(
          Effect.catchCause((cause) => Effect.sync(() => log.error("process-watch poll failed", { cause }))),
          Effect.repeat(Schedule.spaced("3 seconds")),
          Effect.forkScoped,
        )
      }),
    )

    return Service.of({
      cancel,
      prompt,
      loop,
      shell,
      command,
      resolvePromptParts,
      injectSynthetic,
      kickGoalContinuation,
      resumeGoalOnOpen,
    })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    // BackgroundJob must enter through THIS chain, not as an app-level
    // mergeAll sibling: serviceOption(BackgroundJob.Service) above resolves at
    // layer-construction time and sibling layers are invisible there — the
    // Option was None in every production composition from its introduction
    // (2026-09-08) until this provide, silently disabling the Background Tasks
    // runtime-context section while harness tests stayed green (they wire
    // provideMerge straight into the inner layer). Merged into the Session
    // provide below because layer.pipe caps at 20 arguments; the shared
    // memoMap keeps one engine (SessionRunState/SessionActivity pattern).
    Layer.provide(SessionRunState.defaultLayer),
    Layer.provide(SessionStatus.defaultLayer),
    Layer.provide(SessionCompaction.defaultLayer),
    Layer.provide(RemoteCompaction.defaultLayer),
    Layer.provide(SessionProcessor.defaultLayer),
    Layer.provide(Command.defaultLayer),
    Layer.provide(Permission.defaultLayer),
    Layer.provide(MCP.defaultLayer),
    Layer.provide(LSP.defaultLayer),
    Layer.provide(ToolRegistry.defaultLayer),
    Layer.provide(Truncate.defaultLayer),
    Layer.provide(Provider.defaultLayer),
    Layer.provide(Layer.mergeAll(Config.defaultLayer, ConfigSubagentRouting.defaultLayer, Auth.defaultLayer)),
    Layer.provide(Instruction.defaultLayer),
    Layer.provide(AppFileSystem.defaultLayer),
    Layer.provide(Plugin.defaultLayer),
    Layer.provide(Question.defaultLayer),
    Layer.provide(
      Layer.mergeAll(
        Session.defaultLayer,
        SessionRevert.defaultLayer,
        SyncEvent.defaultLayer,
        SessionActivity.defaultLayer,
        BackgroundJob.defaultLayer,
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        SessionSummary.defaultLayer,
        WorkBrief.defaultLayer,
        Goal.defaultLayer,
        ToolSearch.defaultLayer,
        ChimeraPromptContext.defaultLayer,
        Memory.defaultLayer,
        Image.defaultLayer,
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        Agent.defaultLayer,
        SystemPrompt.defaultLayer,
        LLM.defaultLayer,
        Bus.layer,
        CrossSpawnSpawner.defaultLayer,
      ),
    ),
  ),
)
const ModelRef = Schema.Struct({
  providerID: ProviderID,
  modelID: ModelID,
})

export const PromptInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  model: Schema.optional(ModelRef),
  agent: Schema.optional(Schema.String),
  noReply: Schema.optional(Schema.Boolean),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)).annotate({
    description:
      "@deprecated tools and permissions have been merged, you can set permissions on the session itself now",
  }),
  format: Schema.optional(MessageV2.Format),
  system: Schema.optional(Schema.String),
  variant: Schema.optional(Schema.String),
  parts: Schema.Array(
    Schema.Union([
      MessageV2.TextPartInput,
      MessageV2.FilePartInput,
      MessageV2.AgentPartInput,
      MessageV2.SubtaskPartInput,
    ]).annotate({ discriminator: "type" }),
  ),
}).pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type PromptInput = Schema.Schema.Type<typeof PromptInput>

export class LoopInput extends Schema.Class<LoopInput>("SessionPrompt.LoopInput")({
  sessionID: SessionID,
  client: Schema.optional(Session.Client),
}) {
  static get zod() { return zod(this) }
}

export const ShellInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  agent: Schema.String,
  model: Schema.optional(ModelRef),
  command: Schema.String,
}).pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type ShellInput = Schema.Schema.Type<typeof ShellInput>

export const CommandInput = Schema.Struct({
  messageID: Schema.optional(MessageID),
  sessionID: SessionID,
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  arguments: Schema.String,
  command: Schema.String,
  variant: Schema.optional(Schema.String),
  // Inlined (no identifier annotation) to keep the original SDK output — the
  // PromptInput call site below references FilePartInput by ref via the
  // Schema export in message-v2.ts.
  parts: Schema.optional(
    Schema.Array(
      Schema.Union([
        Schema.Struct({
          id: Schema.optional(PartID),
          type: Schema.Literal("file"),
          mime: Schema.String,
          filename: Schema.optional(Schema.String),
          url: Schema.String,
          source: Schema.optional(MessageV2.FilePartSource),
        }),
      ]).annotate({ discriminator: "type" }),
    ),
  ),
}).pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type CommandInput = Schema.Schema.Type<typeof CommandInput>

/** @internal Exported for testing */
export function createStructuredOutputTool(input: {
  schema: Record<string, any>
  onSuccess: (output: unknown) => void
}): AITool {
  // Remove $schema property if present (not needed for tool input)
  const { $schema: _, ...toolSchema } = input.schema

  return tool({
    description: STRUCTURED_OUTPUT_DESCRIPTION,
    inputSchema: jsonSchema(toolSchema as JSONSchema7),
    async execute(args) {
      // AI SDK validates args against inputSchema before calling execute()
      input.onSuccess(args)
      return {
        output: "Structured output captured successfully.",
        title: "Structured Output",
        metadata: { valid: true },
      }
    },
    toModelOutput({ output }) {
      return {
        type: "text",
        value: output.output,
      }
    },
  })
}
const bashRegex = /!`([^`]+)`/g
// Match [Image N] as single token, quoted strings, or non-space sequences
const argsRegex = /(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi
const placeholderRegex = /\$(\d+)/g
const quoteTrimRegex = /^["']|["']$/g

// --- MCP resource tool support ---

const MCP_RESOURCE_TOOLS = {
  list: "list_mcp_resources",
  listTemplates: "list_mcp_resource_templates",
  read: "read_mcp_resource",
} as const

const MAX_MCP_RESOURCE_BLOB_BYTES = 10 * 1024 * 1024

const SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES = new Set([
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
])

function toRecord(value: unknown) {
  if (isRecord(value)) return value
  return {}
}

function optionalString(args: Record<string, unknown>, key: string) {
  const value = args[key]
  if (value === undefined || value === null || value === "") return undefined
  if (typeof value !== "string") throw new Error(`${key} must be a string`)
  return value
}

function requiredString(args: Record<string, unknown>, key: string) {
  const value = optionalString(args, key)
  if (value) return value
  throw new Error(`${key} is required`)
}

function parseListMcpResourcesArgs(value: unknown) {
  return { server: optionalString(toRecord(value), "server") }
}

function parseReadMcpResourceArgs(value: unknown) {
  const args = toRecord(value)
  return { server: requiredString(args, "server"), uri: requiredString(args, "uri") }
}

/** Rename the internal `client` field to `server` for model-facing output. */
function formatMcpCatalogEntry<T extends { client: string }>(entry: T) {
  const result = Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "client"))
  return { ...result, server: entry.client }
}

function base64Size(value: string) {
  const trimmed = value.replace(/\s/g, "")
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding)
}

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}

function formatMcpResourceContent(server: string, uri: string, content: { contents: unknown }) {
  const items = (Array.isArray(content.contents) ? content.contents : [content.contents]).filter(isRecord)
  const text: string[] = []
  const attachments: Omit<MessageV2.FilePart, "id" | "sessionID" | "messageID">[] = []

  for (const item of items) {
    const itemUri = typeof item.uri === "string" ? item.uri : uri
    const mime = typeof item.mimeType === "string" ? item.mimeType : "application/octet-stream"
    if (typeof item.text === "string") {
      text.push(`Resource: ${itemUri}\nMIME: ${mime}\n${item.text}`)
      continue
    }
    if (typeof item.blob === "string") {
      const size = base64Size(item.blob)
      if (!SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES.has(mime)) {
        text.push(
          `[Binary MCP resource omitted: ${itemUri} (${mime}, ${formatBytes(size)}) is not a supported attachment type]`,
        )
        continue
      }
      if (size > MAX_MCP_RESOURCE_BLOB_BYTES) {
        text.push(
          `[Binary MCP resource omitted: ${itemUri} (${mime}, ${formatBytes(size)}) exceeds ${formatBytes(MAX_MCP_RESOURCE_BLOB_BYTES)}]`,
        )
        continue
      }
      text.push(`[Binary MCP resource attached: ${itemUri} (${mime})]`)
      attachments.push({ type: "file", mime, url: `data:${mime};base64,${item.blob}`, filename: itemUri })
      continue
    }
    text.push(`[MCP resource content without text or blob: ${itemUri}]`)
  }

  return {
    contents: items.length,
    attachments,
    text: text.join("\n\n") || `MCP resource ${uri} from ${server} returned no contents.`,
  }
}

export * as SessionPrompt from "./prompt"
