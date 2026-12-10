import { Cause, Deferred, Effect, Exit, Layer, Context, Option, Scope } from "effect"
import * as Stream from "effect/Stream"
import { Agent } from "@/agent/agent"
import { Bus } from "@/bus"
import { Config } from "@/config/config"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { Snapshot } from "@/snapshot"
import * as Session from "./session"
import { LLM } from "./llm"
import { MessageV2 } from "./message-v2"
import { StreamingPreview } from "./streaming-preview"
import { isOverflow } from "./overflow"
import { Token } from "@/util/token"
import { PartID } from "@/contracts/session-ids"
import type { SessionID } from "@/contracts/session-ids"
import { SessionRetry } from "./retry"
import { SessionStatus } from "./status"
import { SessionSummary } from "./summary"
import { AstraToolPolicyViolation } from "./policy"
import type { Provider } from "@/provider/provider"
import { Question } from "@/question"
import { errorMessage } from "@/util/error"
import * as Log from "@opencode-ai/core/util/log"
import { isRecord } from "@/util/record"
import { SessionToolMetadata } from "@/chimera/session-tool-metadata"
import { EventV2 } from "@/v2/event"
import { SessionEvent } from "@/v2/session-event"
import { SyncEvent } from "@/sync"
import { Modelv2 } from "@/v2/model"
import * as DateTime from "effect/DateTime"
import { MemoryCitation } from "@/memory/citation"
import { getNote, markSessionPolluted, projectScope, recordNoteUsage, recordStage1Usage } from "@/memory/store"
import type { ProjectID } from "@/project/schema"
import { Image } from "@/image/image"
import { ConfigHarnessMM } from "@/config/harnessmm"
import { WorkBrief } from "./work-brief"
import { HarnessMM } from "./harnessmm/service"
import { HarnessMMAnchor } from "./harnessmm/anchor"
import { HarnessMMBypass } from "./harnessmm/bypass"
import { readPlan, routeHash, stripPlan, type AuthenticatedReceipt } from "./harnessmm/contracts"
import * as HarnessMMLedger from "./harnessmm/ledger"
import { HarnessMMReceipts } from "./harnessmm/receipts"

const DOOM_LOOP_THRESHOLD = 3
const log = Log.create({ service: "session.processor" })

function isAbortError(error: unknown) {
  return error instanceof Error && error.name === "AbortError"
}

function mergeMemoryMetadata(
  current: MessageV2.Assistant["memory"],
  next: NonNullable<MessageV2.Assistant["memory"]>,
) {
  return {
    version: 1 as const,
    entries: [
      ...new Map(
        [...(current?.entries ?? []), ...next.entries].map((entry) => [
          `${entry.path}\0${entry.lineStart}\0${entry.lineEnd}\0${entry.note}`,
          entry,
        ]),
      ).values(),
    ],
    rolloutIDs: [...new Set([...(current?.rolloutIDs ?? []), ...next.rolloutIDs])],
    sessionIDs: [...new Set([...(current?.sessionIDs ?? []), ...next.sessionIDs])],
    noteIDs: [...new Set([...(current?.noteIDs ?? []), ...next.noteIDs])],
  }
}

type CompleteToolOutput = {
  title: string
  metadata: Record<string, any>
  output: string
  attachments?: MessageV2.FilePart[]
}

function jsonSafe(value: unknown) {
  const serialized = JSON.stringify(value)
  return serialized === undefined ? null : JSON.parse(serialized)
}

function stringifyToolOutput(output: unknown) {
  if (typeof output === "string") return output
  return JSON.stringify(jsonSafe(output))
}

// Streaming accumulators buffer chunks instead of re-concatenating the whole
// text per delta; the joined string is materialized once when a consumer needs
// it (text-end plugin/persistence, cleanup, preview finalize).
function joined(chunks: readonly string[], length = chunks.reduce((sum, chunk) => sum + chunk.length, 0)) {
  if (length === 0) return ""
  return chunks.length === 1 ? chunks[0] : chunks.join("")
}

export function serializeLength(input: unknown): number {
  if (input === undefined) return 0
  if (typeof input === "string") return input.length
  // Recurse per element so a large array (e.g. the full message history) never
  // materializes as one giant transient string; the largest single stringify is
  // then the biggest element, not the whole collection. Structural JSON
  // characters (array brackets, separators) are dropped, which is negligible
  // under the chars/4 token heuristic.
  if (Array.isArray(input)) return input.reduce((sum, item) => sum + serializeLength(item), 0)
  return JSON.stringify(input).length
}

function estimateInputTokens(
  input: Pick<LLM.StreamInput, "system" | "messages" | "tools">,
  // Per-turn history prefix cache length (see prompt.ts historyPrefixCache).
  // `historyLength` is serializeLength of the leading `historyCount` messages,
  // so the remaining messages still serialize per element. Summing the same
  // per-element lengths keeps the compaction-threshold estimate byte-identical
  // to the uncached path while skipping the O(history) reserialization each step.
  precomputed?: { historyLength: number; historyCount: number },
) {
  // `Token.estimate` is a chars/4 heuristic; summing per-element serialized
  // lengths is equivalent to serializing the whole `{system,messages,tools}`
  // payload up to the structural JSON characters the composite wrapper and
  // array separators add (a few tokens). This only feeds the compaction
  // threshold, so the negligible drift is acceptable and we avoid building a
  // giant string every step.
  const length =
    serializeLength(input.system) +
    (precomputed
      ? precomputed.historyLength + serializeLength(input.messages.slice(precomputed.historyCount))
      : serializeLength(input.messages)) +
    serializeLength(
      Object.entries(input.tools).map(([name, tool]) => ({
        name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      })),
    )
  return Token.estimateLength(length)
}

function isCompleteToolOutput(output: unknown): output is CompleteToolOutput {
  return (
    isRecord(output) &&
    typeof output.title === "string" &&
    typeof output.output === "string" &&
    isRecord(output.metadata)
  )
}

function normalizeToolOutput(part: MessageV2.ToolPart | undefined, output: unknown): CompleteToolOutput {
  if (isCompleteToolOutput(output)) return output
  return {
    title: `${part?.tool ?? "Tool"} result`,
    metadata: part?.metadata?.providerExecuted ? { providerOutput: jsonSafe(output) } : {},
    output: stringifyToolOutput(output),
  }
}

function isUnfinishedToolPart(part: MessageV2.Part): part is MessageV2.ToolPart {
  return part.type === "tool" && (part.state.status === "pending" || part.state.status === "running")
}

function errorToolPart(part: MessageV2.ToolPart, error: unknown, end = Date.now()): MessageV2.ToolPart {
  const metadata = "metadata" in part.state && isRecord(part.state.metadata) ? part.state.metadata : {}
  const interrupted = isAbortError(error)
  return {
    ...part,
    state: {
      status: "error",
      input: part.state.input,
      error: errorMessage(error),
      ...(interrupted || Object.keys(metadata).length
        ? { metadata: interrupted ? { ...metadata, interrupted: true } : metadata }
        : {}),
      time: { start: "time" in part.state ? part.state.time.start : end, end },
    },
  }
}

type ReasoningKind = "summary" | "raw"

// Curated reasoning summaries (OpenAI Responses summary_text, fork codex/copilot parsers) are
// distinguishable from raw chain-of-thought only by the provider metadata they carry: the fork
// parsers tag summary events explicitly, while genuine OpenAI reasoning always arrives as a
// summary. Responses-wire passthrough renames raw reasoning_text to summary frames upstream,
// so itemId alone is trusted only where the backend was asked for summaries: the openai
// provider, or codex-semantics models which get reasoningSummary=auto (ProviderTransform.options).
function reasoningKind(providerMetadata: Record<string, unknown> | undefined, model: Provider.Model): ReasoningKind {
  const openai = isRecord(providerMetadata?.openai) ? providerMetadata.openai : undefined
  const copilot = isRecord(providerMetadata?.copilot) ? providerMetadata.copilot : undefined
  if (openai?.reasoningSummary === true || copilot?.reasoningSummary === true) return "summary"
  const summaryBackend = model.providerID === "openai" || model.backend_semantics === "codex"
  if (openai?.itemId !== undefined && summaryBackend) return "summary"
  return "raw"
}

// Classification is established once at reasoning-start and carried through metadata
// replacements: summary parsers send their tag on start but not on every delta, so
// recomputing from a later payload would flip codex/copilot summaries to "raw".
export function reasoningPartMetadata(
  providerMetadata: Record<string, unknown> | undefined,
  model: Provider.Model,
  previous?: MessageV2.ReasoningPart["metadata"],
): Record<string, unknown> {
  return {
    ...providerMetadata,
    chimera: previous?.chimera ?? { reasoning: reasoningKind(providerMetadata, model) },
  }
}

export type Result = "compact" | "stop" | "continue"

export type Event = LLM.Event

export interface Handle {
  readonly message: MessageV2.Assistant
  readonly updateToolCall: (
    toolCallID: string,
    update: (part: MessageV2.ToolPart) => MessageV2.ToolPart,
  ) => Effect.Effect<MessageV2.ToolPart | undefined>
  readonly completeToolCall: (
    toolCallID: string,
    output: unknown,
  ) => Effect.Effect<void>
  readonly failToolCall: (toolCallID: string, error: unknown, input?: unknown) => Effect.Effect<boolean>
  readonly terminated: boolean
  readonly process: (
    streamInput: LLM.StreamInput,
    precomputed?: { historyLength: number; historyCount: number },
  ) => Effect.Effect<Result>
}

type Input = {
  assistantMessage: MessageV2.Assistant
  sessionID: SessionID
  model: Provider.Model
  memory?: {
    projectID: ProjectID
    allowedAliases: ReadonlyMap<string, number>
  }
}

export interface Interface {
  readonly create: (input: Input) => Effect.Effect<Handle>
}

type ToolCall = {
  partID: MessageV2.ToolPart["id"]
  messageID: MessageV2.ToolPart["messageID"]
  sessionID: MessageV2.ToolPart["sessionID"]
  done: Deferred.Deferred<void>
  // Raw argument chunks, joined only when the live edit/apply_patch preview
  // needs the full text; tools without a preview tracker never read this.
  rawChunks: string[]
  rawLength: number
  preview: StreamingPreview.Tracker | undefined
}
// Temporary bridge: Copilot billing survives only in raw provider chunks here.
export function copilotTotalNanoAiu(value: unknown) {
  if (!value || typeof value !== "object") return
  const raw = value as Record<string, unknown>
  const response =
    raw.response && typeof raw.response === "object" ? (raw.response as Record<string, unknown>) : undefined
  const usage = raw.copilot_usage ?? response?.copilot_usage
  if (!usage || typeof usage !== "object") return
  const total = (usage as Record<string, unknown>).total_nano_aiu
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return
  return total
}

interface ProcessorContext extends Input {
  toolcalls: Record<string, ToolCall>
  shouldBreak: boolean
  snapshot: string | undefined
  blocked: boolean
  terminated: boolean
  needsCompaction: boolean
  estimatedInputTokens: number
  currentText: MessageV2.TextPart | undefined
  // Default text path: deltas are buffered as chunks and joined once at
  // text-end/cleanup instead of re-copying the full text per delta.
  currentTextChunks: string[]
  currentTextLength: number
  // Memory citations must be stripped from every delta, which needs the full
  // raw answer each time — a deliberate slow path used only when memory is on.
  currentTextRaw: string | undefined
  reasoningMap: Record<string, MessageV2.ReasoningPart>
  reasoningChunks: Record<string, string[]>
  copilotTotalNanoAiu: number | undefined
}

type StreamEvent = Event

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionProcessor") {}

export const layer: Layer.Layer<
  Service,
  never,
  | Session.Service
  | Config.Service
  | Bus.Service
  | Snapshot.Service
  | Agent.Service
  | LLM.Service
  | Permission.Service
  | Plugin.Service
  | SessionSummary.Service
  | SessionStatus.Service
  | SyncEvent.Service
  | Image.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const session = yield* Session.Service
    const config = yield* Config.Service
    const bus = yield* Bus.Service
    const snapshot = yield* Snapshot.Service
    const agents = yield* Agent.Service
    const llm = yield* LLM.Service
    const permission = yield* Permission.Service
    const plugin = yield* Plugin.Service
    const image = yield* Image.Service
    const summary = yield* SessionSummary.Service
    const scope = yield* Scope.Scope
    const status = yield* SessionStatus.Service
    const sync = yield* SyncEvent.Service
    const harnessmm = Option.getOrUndefined(yield* Effect.serviceOption(HarnessMM.Service))
    const workBrief = Option.getOrUndefined(yield* Effect.serviceOption(WorkBrief.Service))

    const create = Effect.fn("SessionProcessor.create")(function* (input: Input) {
      if (input.memory && !input.assistantMessage.memory) {
        input.assistantMessage.memory = { version: 1, entries: [], rolloutIDs: [], sessionIDs: [], noteIDs: [] }
      }
      // Pre-capture snapshot before the LLM stream starts. The AI SDK
      // may execute tools internally before emitting start-step events,
      // so capturing inside the event handler can be too late.
      const initialSnapshot = yield* snapshot.track()
      const ctx: ProcessorContext = {
        assistantMessage: input.assistantMessage,
        sessionID: input.sessionID,
        model: input.model,
        memory: input.memory,
        toolcalls: {},
        shouldBreak: false,
        snapshot: initialSnapshot,
        blocked: false,
        terminated: false,
        needsCompaction: false,
        estimatedInputTokens: 0,
        currentText: undefined,
        currentTextChunks: [],
        currentTextLength: 0,
        currentTextRaw: undefined,
        reasoningMap: {},
        reasoningChunks: {},
        copilotTotalNanoAiu: undefined,
      }
      let aborted = false
      let currentInput: LLM.StreamInput | undefined
      let rootCallID: string | undefined
      let lastReceipt: AuthenticatedReceipt | undefined
      const slog = log.clone().tag("session.id", input.sessionID).tag("messageID", input.assistantMessage.id)

      const parse = (e: unknown) =>
        MessageV2.fromError(e, {
          providerID: input.model.providerID,
          aborted,
        })

      const settleToolCall = Effect.fn("SessionProcessor.settleToolCall")(function* (toolCallID: string) {
        const done = ctx.toolcalls[toolCallID]?.done
        delete ctx.toolcalls[toolCallID]
        if (done) yield* Deferred.succeed(done, undefined).pipe(Effect.ignore)
      })

      const readToolCall = Effect.fn("SessionProcessor.readToolCall")(function* (toolCallID: string) {
        const call = ctx.toolcalls[toolCallID]
        if (!call) return
        const part = yield* session.getPart({
          partID: call.partID,
          messageID: call.messageID,
          sessionID: call.sessionID,
        })
        if (!part || part.type !== "tool") {
          delete ctx.toolcalls[toolCallID]
          return
        }
        return { call, part }
      })

      const updateToolCall = Effect.fn("SessionProcessor.updateToolCall")(function* (
        toolCallID: string,
        update: (part: MessageV2.ToolPart) => MessageV2.ToolPart,
      ) {
        const match = yield* readToolCall(toolCallID)
        if (!match) return
        const part = yield* session.updatePart(update(match.part))
        ctx.toolcalls[toolCallID] = {
          ...match.call,
          partID: part.id,
          messageID: part.messageID,
          sessionID: part.sessionID,
        }
        return part
      })

      const receiptOf = (input: {
        part: MessageV2.ToolPart
        exactArgs: Record<string, unknown>
        metadata: Record<string, unknown>
        outcome?: AuthenticatedReceipt["outcome"]
      }) => {
        const authenticated = HarnessMMReceipts.toAuthenticated({
          receipt: HarnessMMReceipts.read(input.metadata),
          sessionID: ctx.sessionID,
          messageID: ctx.assistantMessage.id,
          callID: input.part.callID,
          tool: input.part.tool,
          exactArgs: input.exactArgs,
          finishedAt: Date.now(),
        })
        return input.outcome ? { ...authenticated, outcome: input.outcome } : authenticated
      }

      const noteTerminal = Effect.fnUntraced(function* (input: {
        part: MessageV2.ToolPart
        args: Record<string, unknown>
        metadata: Record<string, unknown>
        outcome?: AuthenticatedReceipt["outcome"]
      }) {
        const cfg = yield* config.get()
        if (!ConfigHarnessMM.resolve(cfg.experimental?.harnessmm).enabled) return
        const receipt = receiptOf({
          part: input.part,
          exactArgs: input.args,
          metadata: input.metadata,
          outcome: input.outcome,
        })
        // Only the root call anchors the graph. A bypassed node receipt is
        // already stored under its candidate id by observeSettled; treating it
        // as the root would let a sibling node borrow its predecessor.
        const isRoot = input.part.callID === rootCallID
        if (isRoot) lastReceipt = receipt
        const streamInput = currentInput
        if (!streamInput || !harnessmm) return
        const turnKey = streamInput.user.id
        const rh = routeHash({
          providerID: streamInput.model.providerID,
          modelID: streamInput.model.id,
          agentName: streamInput.agent.name,
          variant: streamInput.user.model.variant,
        })
        const epoch = yield* harnessmm.epochFor({ sessionID: streamInput.sessionID, routeHash: rh })
        // Ledger writes hit SQLite synchronously; a lock or I/O failure must
        // not become an unhandled defect on the tool-settle path.
        yield* Effect.sync(() =>
          HarnessMMLedger.recordCallback({
            id: `harnessmm:tool:${input.part.callID}`,
            sessionID: streamInput.sessionID,
            turnKey,
            routeHash: rh,
            epoch,
            tool: input.part.tool,
            argsHash: HarnessMMLedger.hashArgs(input.args),
            now: Date.now(),
          }),
        ).pipe(Effect.ignoreCause({ log: true }))
        if (isRoot)
          yield* harnessmm
            .noteRootReceipt({
              key: { sessionID: streamInput.sessionID, turnKey, routeHash: rh, epoch },
              receipt,
            })
            .pipe(Effect.ignoreCause({ log: true }))
        yield* harnessmm.observeSettled({ callID: input.part.callID, receipt }).pipe(Effect.ignoreCause({ log: true }))
      })

      const completeToolCall = Effect.fn("SessionProcessor.completeToolCall")(function* (
        toolCallID: string,
        output: unknown,
      ) {
        const match = yield* readToolCall(toolCallID)
        if (!match || match.part.state.status !== "running") return
        const normalized = normalizeToolOutput(match.part, output)
        yield* session.updatePart({
          ...match.part,
          state: {
            status: "completed",
            input: match.part.state.input,
            output: normalized.output,
            metadata: SessionToolMetadata.forPersistence(match.part.tool, normalized.metadata),
            title: normalized.title,
            time: { start: match.part.state.time.start, end: Date.now() },
            attachments: normalized.attachments,
          },
        })
        yield* noteTerminal({
          part: match.part,
          args: isRecord(match.part.state.input) ? match.part.state.input : {},
          metadata: normalized.metadata,
        })
        yield* settleToolCall(toolCallID)
      })

      const failToolCall = Effect.fn("SessionProcessor.failToolCall")(function* (toolCallID: string, error: unknown, input?: unknown) {
        const match = yield* readToolCall(toolCallID)
        if (!match || !isUnfinishedToolPart(match.part)) return false
        // A fast-failing tool races the streamed tool-call event and lands here while
        // the part is still pending with the placeholder `input: {}`; the executing
        // fiber holds the real arguments, so patch them in before settling.
        const part =
          input !== undefined && isRecord(input) && match.part.state.status === "pending"
            ? { ...match.part, state: { ...match.part.state, input } }
            : match.part
        yield* session.updatePart(errorToolPart(part, error))
        yield* noteTerminal({
          part,
          args: isRecord(input) ? input : isRecord(part.state.input) ? part.state.input : {},
          metadata: "metadata" in part.state && isRecord(part.state.metadata) ? part.state.metadata : {},
          outcome:
            error instanceof Permission.RejectedError || error instanceof Question.RejectedError
              ? "denied"
              : AstraToolPolicyViolation.is(error)
                ? "denied"
                : isAbortError(error)
                  ? "interrupted"
                  : error instanceof Error && error.name === "TimeoutError"
                    ? "timeout"
                    : "failed",
        })
        if (AstraToolPolicyViolation.is(error)) {
          // A tool policy violation is terminal for this run: settle the call as
          // an error, publish through the existing halt path, and stop the
          // provider stream. `continue_loop_on_deny` must not soften this.
          if (!ctx.terminated) {
            ctx.terminated = true
            yield* halt(error)
          }
        } else if (error instanceof Permission.RejectedError || error instanceof Question.RejectedError) {
          ctx.blocked = ctx.shouldBreak
        }
        yield* settleToolCall(toolCallID)
        return true
      })

      const publishPreview = Effect.fnUntraced(function* (call: ToolCall, force: boolean) {
        const tracker = call.preview
        if (!tracker) return
        if (force) call.preview = undefined
        // StreamingPreview only reparses after PARSE_MIN_GROWTH (256) new chars;
        // skip materializing the full raw text for deltas it would ignore.
        if (!force && call.rawLength - tracker.parsedLength < 256) return
        const raw = joined(call.rawChunks, call.rawLength)
        const hunks = yield* (force ? StreamingPreview.finalize(tracker, raw) : StreamingPreview.update(tracker, raw))
        for (const hunk of hunks) {
          yield* session.updatePartDelta({
            sessionID: call.sessionID,
            messageID: call.messageID,
            partID: call.partID,
            field: "hunk",
            delta: JSON.stringify(hunk),
          })
        }
      })

      const handleEvent = Effect.fnUntraced(function* (value: StreamEvent) {
        switch (value.type) {
          case "start":
            yield* status.set(ctx.sessionID, { type: "busy" })
            return

          case "reasoning-start":
            if (value.id in ctx.reasoningMap) return
            // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
            yield* EventV2.run(sync, SessionEvent.Reasoning.Started.Sync, {
              sessionID: ctx.sessionID,
              assistantMessageID: SessionEvent.messageID(ctx.assistantMessage.id),
              reasoningID: value.id,
              timestamp: DateTime.makeUnsafe(Date.now()),
            })
            ctx.reasoningMap[value.id] = {
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "reasoning",
              text: "",
              time: { start: Date.now() },
              metadata: reasoningPartMetadata(value.providerMetadata, ctx.model),
            }
            ctx.reasoningChunks[value.id] = []
            yield* session.updatePart(ctx.reasoningMap[value.id])
            return

          case "reasoning-delta":
            if (!(value.id in ctx.reasoningMap)) return
            ctx.reasoningChunks[value.id]?.push(value.text)
            if (value.providerMetadata)
              ctx.reasoningMap[value.id].metadata = reasoningPartMetadata(
                value.providerMetadata,
                ctx.model,
                ctx.reasoningMap[value.id].metadata,
              )
            yield* session.updatePartDelta({
              sessionID: ctx.reasoningMap[value.id].sessionID,
              messageID: ctx.reasoningMap[value.id].messageID,
              partID: ctx.reasoningMap[value.id].id,
              field: "text",
              delta: value.text,
            })
            return

          case "reasoning-end":
            if (!(value.id in ctx.reasoningMap)) return
            // Materialize the buffered deltas once; this replaces the previous
            // reactivity self-assign (the part text is only read here, in the
            // Ended event, and in cleanup — all after the last delta).
            ctx.reasoningMap[value.id].text = joined(ctx.reasoningChunks[value.id] ?? [])
            // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
            yield* EventV2.run(sync, SessionEvent.Reasoning.Ended.Sync, {
              sessionID: ctx.sessionID,
              assistantMessageID: SessionEvent.messageID(ctx.assistantMessage.id),
              reasoningID: value.id,
              text: ctx.reasoningMap[value.id].text,
              timestamp: DateTime.makeUnsafe(Date.now()),
            })
            ctx.reasoningMap[value.id].time = { ...ctx.reasoningMap[value.id].time, end: Date.now() }
            if (value.providerMetadata)
              ctx.reasoningMap[value.id].metadata = reasoningPartMetadata(
                value.providerMetadata,
                ctx.model,
                ctx.reasoningMap[value.id].metadata,
              )
            yield* session.updatePart(ctx.reasoningMap[value.id])
            delete ctx.reasoningMap[value.id]
            delete ctx.reasoningChunks[value.id]
            return

          case "tool-input-start":
            if (ctx.assistantMessage.summary) {
              throw new Error(`Tool call not allowed while generating summary: ${value.toolName}`)
            }
            // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
            yield* EventV2.run(sync, SessionEvent.Tool.Input.Started.Sync, {
              sessionID: ctx.sessionID,
              assistantMessageID: SessionEvent.messageID(ctx.assistantMessage.id),
              callID: value.id,
              name: value.toolName,
              timestamp: DateTime.makeUnsafe(Date.now()),
            })
            if (value.providerExecuted && /(?:web|search|browser|fetch)/i.test(value.toolName)) {
              const cfg = yield* config.get()
              if (cfg.memories?.enabled === true && cfg.memories.disable_on_external_context !== false) {
                markSessionPolluted({ sessionID: ctx.sessionID, watermark: Date.now(), reason: `provider tool: ${value.toolName}` })
              }
            }
            const part = yield* session.updatePart({
              id: ctx.toolcalls[value.id]?.partID ?? PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "tool",
              tool: value.toolName,
              callID: value.id,
              state: { status: "pending", input: {}, raw: "" },
              metadata: value.providerExecuted ? { providerExecuted: true } : undefined,
            } satisfies MessageV2.ToolPart)
            ctx.toolcalls[value.id] = {
              done: yield* Deferred.make<void>(),
              partID: part.id,
              messageID: part.messageID,
              sessionID: part.sessionID,
              rawChunks: [],
              rawLength: 0,
              preview: StreamingPreview.create(value.toolName, ctx.assistantMessage.path.cwd),
            }
            return

          case "tool-input-delta": {
            const call = ctx.toolcalls[value.id]
            if (!call) return
            // Only the edit/apply_patch live preview reads the raw arguments,
            // so other tools skip the per-delta full-string accumulation.
            if (call.preview && value.delta) {
              call.rawChunks.push(value.delta)
              call.rawLength += value.delta.length
            }
            yield* session.updatePartDelta({
              sessionID: call.sessionID,
              messageID: call.messageID,
              partID: call.partID,
              field: "raw",
              delta: value.delta,
            })
            // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
            yield* EventV2.run(sync, SessionEvent.Tool.Input.Delta.Sync, {
              sessionID: ctx.sessionID,
              assistantMessageID: SessionEvent.messageID(ctx.assistantMessage.id),
              callID: value.id,
              delta: value.delta,
              timestamp: DateTime.makeUnsafe(Date.now()),
            })
            yield* publishPreview(call, false)
            return
          }

          case "tool-input-end": {
            // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
            yield* EventV2.run(sync, SessionEvent.Tool.Input.Ended.Sync, {
              sessionID: ctx.sessionID,
              assistantMessageID: SessionEvent.messageID(ctx.assistantMessage.id),
              callID: value.id,
              text: "",
              timestamp: DateTime.makeUnsafe(Date.now()),
            })
            const ended = ctx.toolcalls[value.id]
            if (ended) yield* publishPreview(ended, true)
            return
          }

          case "tool-call": {
            if (ctx.assistantMessage.summary) {
              throw new Error(`Tool call not allowed while generating summary: ${value.toolName}`)
            }
            const toolCall = yield* readToolCall(value.toolCallId)
            // The plan rides the root tool-call arguments and must never reach
            // persistence or history replay; the root tool itself receives the
            // stripped object from the execute closure.
            const persistedInput = stripPlan(value.toolName, value.input)
            const persistedRecord = isRecord(persistedInput) ? persistedInput : {}
            if (readPlan(value.toolName, value.input) !== undefined && rootCallID === undefined)
              rootCallID = value.toolCallId
            // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
            yield* EventV2.run(sync, SessionEvent.Tool.Called.Sync, {
              sessionID: ctx.sessionID,
              assistantMessageID: SessionEvent.messageID(ctx.assistantMessage.id),
              callID: value.toolCallId,
              tool: value.toolName,
              input: persistedRecord,
              provider: {
                executed: toolCall?.part.metadata?.providerExecuted === true,
                ...(value.providerMetadata ? { metadata: value.providerMetadata } : {}),
              },
              timestamp: DateTime.makeUnsafe(Date.now()),
            })
            yield* updateToolCall(value.toolCallId, (match) => ({
              ...match,
              tool: value.toolName,
              state: {
                ...match.state,
                status: "running",
                input: persistedRecord,
                time: { start: Date.now() },
              },
              metadata: match.metadata?.providerExecuted
                ? { ...value.providerMetadata, providerExecuted: true }
                : value.providerMetadata,
            }))
            // A tool-call arriving after the part already settled (an out-of-band
            // failure won the race against the stream) finds no live call; heal the
            // placeholder input on the error part so history replay keeps the real
            // arguments.
            if (!toolCall && isRecord(persistedInput)) {
              const settled = MessageV2.parts(ctx.assistantMessage.id).find(
                (part): part is MessageV2.ToolPart => part.type === "tool" && part.callID === value.toolCallId,
              )
              if (
                settled?.state.status === "error" &&
                JSON.stringify(settled.state.input) === "{}" &&
                JSON.stringify(persistedInput) !== "{}"
              ) {
                yield* session.updatePart({ ...settled, state: { ...settled.state, input: persistedInput } })
              }
            }
            // the doom-loop check only ever looks at the last DOOM_LOOP_THRESHOLD parts.
            const recentParts = MessageV2.partsTail(ctx.assistantMessage.id, DOOM_LOOP_THRESHOLD)

            if (
              recentParts.length !== DOOM_LOOP_THRESHOLD ||
              !recentParts.every(
                (part) =>
                  part.type === "tool" &&
                  part.tool === value.toolName &&
                  part.state.status !== "pending" &&
                  JSON.stringify(part.state.input) === JSON.stringify(persistedInput),
              )
            ) {
              return
            }

            const agent = yield* agents.get(ctx.assistantMessage.agent)
            // Merge the persisted session permission slots (same assembly as the
            // main ask path) so "always" approvals survive host restarts.
            const current = yield* session.get(ctx.sessionID).pipe(Effect.catch(() => Effect.succeed(undefined)))
            yield* permission.ask({
              permission: "doom_loop",
              patterns: [value.toolName],
              sessionID: ctx.assistantMessage.sessionID,
              metadata: { tool: value.toolName, input: persistedRecord },
              always: [value.toolName],
              ruleset: Permission.merge(agent.permission, current?.permission ?? []),
            })
            return
          }

          case "tool-result": {
            const toolCall = yield* readToolCall(value.toolCallId)
            const output = normalizeToolOutput(toolCall?.part, value.output)
            const toolAttachments: MessageV2.FilePart[] = (Array.isArray(output.attachments) ? output.attachments : []).filter(
              (attachment: unknown): attachment is MessageV2.FilePart =>
                isRecord(attachment) &&
                attachment.type === "file" &&
                typeof attachment.mime === "string" &&
                typeof attachment.url === "string",
            )
            const normalized = yield* Effect.forEach(toolAttachments, (attachment) =>
              attachment.mime.startsWith("image/")
                ? image
                    .normalize(attachment)
                    .pipe(
                      Effect.catchIf(
                        (error) => error instanceof Image.ResizerUnavailableError,
                        () => Effect.succeed(attachment),
                      ),
                      Effect.exit,
                    )
                : Effect.succeed(Exit.succeed<MessageV2.FilePart>(attachment)),
            )
            const omitted = normalized.filter(Exit.isFailure).length
            const attachments = normalized.filter(Exit.isSuccess).map((item) => item.value)
            const toolOutput = {
              ...output,
              output:
                omitted === 0
                  ? output.output
                  : `${output.output}\n\n[${omitted} image${omitted === 1 ? "" : "s"} omitted: could not be resized below the image size limit.]`,
              attachments: attachments?.length ? attachments : undefined,
            }
            // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
            yield* EventV2.run(sync, SessionEvent.Tool.Success.Sync, {
              sessionID: ctx.sessionID,
              assistantMessageID: SessionEvent.messageID(ctx.assistantMessage.id),
              callID: value.toolCallId,
              structured: SessionToolMetadata.forPersistence(toolCall?.part.tool ?? value.toolName, toolOutput.metadata),
              content: [
                {
                  type: "text",
                  text: toolOutput.output,
                },
                ...(toolOutput.attachments?.map((item: MessageV2.FilePart) => ({
                  type: "file" as const,
                  uri: item.url,
                  mime: item.mime,
                  name: item.filename,
                })) ?? []),
              ],
              provider: {
                executed: toolCall?.part.metadata?.providerExecuted === true,
              },
              timestamp: DateTime.makeUnsafe(Date.now()),
            })
            yield* completeToolCall(value.toolCallId, toolOutput)
            return
          }


          case "tool-error": {
            const toolCall = yield* readToolCall(value.toolCallId)
            // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
            yield* EventV2.run(sync, SessionEvent.Tool.Failed.Sync, {
              sessionID: ctx.sessionID,
              assistantMessageID: SessionEvent.messageID(ctx.assistantMessage.id),
              callID: value.toolCallId,
              error: {
                type: "unknown",
                message: errorMessage(value.error),
              },
              provider: {
                executed: toolCall?.part.metadata?.providerExecuted === true,
              },
              timestamp: DateTime.makeUnsafe(Date.now()),
            })
            yield* failToolCall(value.toolCallId, value.error)
            return
          }

          case "error":
            throw value.error

          case "start-step":
            if (!ctx.snapshot) ctx.snapshot = yield* snapshot.track()
            if (!ctx.assistantMessage.summary) {
              // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
              yield* EventV2.run(sync, SessionEvent.Step.Started.Sync, {
                sessionID: ctx.sessionID,
                assistantMessageID: SessionEvent.messageID(ctx.assistantMessage.id),
                agent: input.assistantMessage.agent,
                model: SessionEvent.modelRef({
                  id: Modelv2.ID.make(ctx.model.id),
                  providerID: Modelv2.ProviderID.make(ctx.model.providerID),
                  variant: Modelv2.VariantID.make(input.assistantMessage.variant ?? "default"),
                }),
                snapshot: ctx.snapshot,
                timestamp: DateTime.makeUnsafe(Date.now()),
              })
            }
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.sessionID,
              snapshot: ctx.snapshot,
              type: "step-start",
            })
            return

          case "finish-step": {
            const completedSnapshot = yield* snapshot.track()
            const metadata =
              ctx.copilotTotalNanoAiu === undefined
                ? value.providerMetadata
                : {
                    ...value.providerMetadata,
                    copilot: {
                      ...value.providerMetadata?.copilot,
                      totalNanoAiu: ctx.copilotTotalNanoAiu,
                    },
                  }
            ctx.copilotTotalNanoAiu = undefined
            const usage = Session.getUsage({
              model: ctx.model,
              usage: value.usage,
              metadata,
              estimatedInputTokens: ctx.estimatedInputTokens,
            })
            if (!ctx.assistantMessage.summary) {
              // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
              yield* EventV2.run(sync, SessionEvent.Step.Ended.Sync, {
                sessionID: ctx.sessionID,
                assistantMessageID: SessionEvent.messageID(ctx.assistantMessage.id),
                finish: value.finishReason,
                cost: usage.cost,
                tokens: usage.tokens,
                snapshot: completedSnapshot,
                timestamp: DateTime.makeUnsafe(Date.now()),
              })
            }
            ctx.assistantMessage.finish = value.finishReason
            ctx.assistantMessage.cost += usage.cost
            ctx.assistantMessage.tokens = usage.tokens
            yield* session.updatePart({
              id: PartID.ascending(),
              reason: value.finishReason,
              snapshot: completedSnapshot,
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "step-finish",
              tokens: usage.tokens,
              cost: usage.cost,
            })
            yield* session.recordUsage({
              sessionID: ctx.sessionID,
              tokens: usage.tokens,
              cost: usage.cost,
              modelContextWindow: Math.max(0, Math.floor(ctx.model.limit.context)),
            })
            yield* session.updateMessage(ctx.assistantMessage)
            if (ctx.snapshot) {
              const patch = yield* snapshot.patch(ctx.snapshot)
              if (patch.files.length) {
                yield* session.updatePart({
                  id: PartID.ascending(),
                  messageID: ctx.assistantMessage.id,
                  sessionID: ctx.sessionID,
                  type: "patch",
                  hash: patch.hash,
                  files: patch.files,
                })
              }
              ctx.snapshot = undefined
            }
            yield* summary
              .summarize({
                sessionID: ctx.sessionID,
                messageID: ctx.assistantMessage.parentID,
              })
              .pipe(Effect.ignore, Effect.forkIn(scope))
            if (
              !ctx.assistantMessage.summary &&
              isOverflow({ cfg: yield* config.get(), tokens: usage.tokens, model: ctx.model })
            ) {
              ctx.needsCompaction = true
            }
            return
          }

          case "text-start": {
            const textID = PartID.ascending()
            if (!ctx.assistantMessage.summary) {
              // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
              yield* EventV2.run(sync, SessionEvent.Text.Started.Sync, {
                sessionID: ctx.sessionID,
                assistantMessageID: SessionEvent.messageID(ctx.assistantMessage.id),
                textID,
                timestamp: DateTime.makeUnsafe(Date.now()),
              })
            }
            ctx.currentText = {
              id: textID,
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "text",
              text: "",
              time: { start: Date.now() },
              metadata: value.providerMetadata,
            }
            yield* session.updatePart(ctx.currentText)
            ctx.currentTextChunks = []
            ctx.currentTextLength = 0
            ctx.currentTextRaw = ctx.memory ? "" : undefined
            return
          }

          case "text-delta": {
            if (!ctx.currentText) return
            if (value.providerMetadata) ctx.currentText.metadata = value.providerMetadata
            if (ctx.memory) {
              // Citation markup can be split across deltas, so hiding it needs
              // the full raw answer on every delta. Memory is off by default and
              // this is the only path that keeps re-deriving the whole text.
              const raw = (ctx.currentTextRaw ?? ctx.currentText.text) + value.text
              const text = MemoryCitation.visibleText(raw).trimEnd()
              const delta = text.slice(ctx.currentText.text.length)
              ctx.currentTextRaw = raw
              ctx.currentText.text = text
              if (!delta) return
              yield* session.updatePartDelta({
                sessionID: ctx.currentText.sessionID,
                messageID: ctx.currentText.messageID,
                partID: ctx.currentText.id,
                field: "text",
                delta,
              })
              return
            }
            // Default path: the delta is published as-is and buffered for the
            // single join at text-end, so no full-text string is built per delta.
            if (!value.text) return
            ctx.currentTextChunks.push(value.text)
            ctx.currentTextLength += value.text.length
            yield* session.updatePartDelta({
              sessionID: ctx.currentText.sessionID,
              messageID: ctx.currentText.messageID,
              partID: ctx.currentText.id,
              field: "text",
              delta: value.text,
            })
            return
          }

          case "text-end":
            if (!ctx.currentText) return
            {
              const raw = ctx.memory
                ? (ctx.currentTextRaw ?? ctx.currentText.text)
                : joined(ctx.currentTextChunks, ctx.currentTextLength)
              // Materialize the buffered deltas into the part. This replaces the
              // previous reactivity self-assign: the part text is only read
              // here and in cleanup, both of which persist it.
              ctx.currentText.text = raw
              const citation = ctx.memory ? MemoryCitation.strip(raw) : undefined
              const completed = (yield* plugin.trigger(
                "experimental.text.complete",
                {
                  sessionID: ctx.sessionID,
                  messageID: ctx.assistantMessage.id,
                  partID: ctx.currentText.id,
                },
                { text: citation?.text ?? raw },
              )).text
              ctx.currentText.text = ctx.memory ? MemoryCitation.visibleText(completed).trimEnd() : completed
              if (ctx.memory && citation) {
                const validCitation = MemoryCitation.validate(citation, ctx.memory.allowedAliases)
                if (validCitation) {
                  const previous = ctx.assistantMessage.memory
                  const previousSourceIDs = new Set([...(previous?.sessionIDs ?? []), ...(previous?.rolloutIDs ?? [])])
                  const previousNoteIDs = new Set(previous?.noteIDs ?? [])
                  const project = projectScope(ctx.memory.projectID)
                  const sourceIDs = [...validCitation.sessionIDs, ...validCitation.rolloutIDs].filter(
                    (id): id is SessionID => !previousSourceIDs.has(id),
                  )
                  const noteIDs = validCitation.noteIDs.filter((id) => !previousNoteIDs.has(id))
                  recordStage1Usage({ scope: "global" }, sourceIDs)
                  recordStage1Usage(project, sourceIDs)
                  recordNoteUsage({ scope: "global" }, noteIDs.filter((id) => getNote({ scope: "global" }, id) !== undefined))
                  recordNoteUsage(project, noteIDs.filter((id) => getNote(project, id) !== undefined))
                  ctx.assistantMessage.memory = mergeMemoryMetadata(previous, validCitation)
                }
              }
            }
            if (!ctx.assistantMessage.summary) {
              // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
              yield* EventV2.run(sync, SessionEvent.Text.Ended.Sync, {
                sessionID: ctx.sessionID,
                assistantMessageID: SessionEvent.messageID(ctx.assistantMessage.id),
                textID: ctx.currentText.id,
                text: ctx.currentText.text,
                timestamp: DateTime.makeUnsafe(Date.now()),
              })
            }
            {
              const end = Date.now()
              ctx.currentText.time = { start: ctx.currentText.time?.start ?? end, end }
            }
            if (value.providerMetadata) ctx.currentText.metadata = value.providerMetadata
            yield* session.updatePart(ctx.currentText)
            ctx.currentTextChunks = []
            ctx.currentTextLength = 0
            ctx.currentTextRaw = undefined
            ctx.currentText = undefined
            return

          case "raw":
            ctx.copilotTotalNanoAiu = copilotTotalNanoAiu(value.rawValue) ?? ctx.copilotTotalNanoAiu
            return

          case "finish":
            return

          default:
            slog.info("unhandled", { event: value.type, value })
            return
        }
      })

      const emitSynthetic = (value: Record<string, unknown>) =>
        handleEvent(value as unknown as StreamEvent)

      // A bypass step is a complete, deterministic step: it emits the same
      // event family the provider would have emitted and reuses the regular
      // handleEvent path for persistence, permission and ledger accounting.
      const runBypass = Effect.fnUntraced(function* (bypass: HarnessMM.Bypass, streamInput: LLM.StreamInput) {
        const tool = streamInput.tools[bypass.node.tool]
        for (const event of HarnessMMBypass.planOf(bypass)) yield* emitSynthetic(event)
        const result: HarnessMMBypass.BypassResult = !tool?.execute
          ? {
              ok: false,
              error: new Error(`HarnessMM bypass target ${bypass.node.tool} has no execute path`),
            }
          : yield* Effect.exit(
              Effect.tryPromise({
                try: async () =>
                  tool.execute!(bypass.node.args, {
                    toolCallId: bypass.callID,
                    messages: streamInput.messages,
                    abortSignal: streamInput.abort,
                  }),
                catch: (error) => error,
              }),
            ).pipe(
              Effect.map((exit): HarnessMMBypass.BypassResult =>
                Exit.isSuccess(exit)
                  ? { ok: true, value: exit.value }
                  : { ok: false, error: Cause.squash(exit.cause) },
              ),
            )
        for (const event of HarnessMMBypass.finishEvents({ callID: bypass.callID, result })) yield* emitSynthetic(event)
      })

      const cleanup = Effect.fn("SessionProcessor.cleanup")(function* () {
        if (ctx.snapshot) {
          const patch = yield* snapshot.patch(ctx.snapshot)
          if (patch.files.length) {
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.sessionID,
              type: "patch",
              hash: patch.hash,
              files: patch.files,
            })
          }
          ctx.snapshot = undefined
        }

        if (ctx.currentText) {
          const end = Date.now()
          if (ctx.memory) {
            ctx.currentText.text = MemoryCitation.visibleText(
              MemoryCitation.strip(ctx.currentTextRaw ?? ctx.currentText.text).text,
            )
          } else {
            ctx.currentText.text = joined(ctx.currentTextChunks, ctx.currentTextLength)
          }
          ctx.currentText.time = { start: ctx.currentText.time?.start ?? end, end }
          yield* session.updatePart(ctx.currentText)
          ctx.currentText = undefined
          ctx.currentTextChunks = []
          ctx.currentTextLength = 0
          ctx.currentTextRaw = undefined
        }

        for (const [id, part] of Object.entries(ctx.reasoningMap)) {
          const end = Date.now()
          yield* session.updatePart({
            ...part,
            text: joined(ctx.reasoningChunks[id] ?? []),
            time: { start: part.time.start ?? end, end },
          })
        }
        ctx.reasoningMap = {}
        ctx.reasoningChunks = {}

        yield* Effect.forEach(
          Object.values(ctx.toolcalls),
          (call) => Deferred.await(call.done).pipe(Effect.timeout("250 millis"), Effect.ignore),
          { concurrency: "unbounded" },
        )

        const end = Date.now()
        const abort = new DOMException("Tool execution aborted", "AbortError")
        for (const part of MessageV2.parts(ctx.assistantMessage.id).filter(isUnfinishedToolPart)) {
          yield* session.updatePart(errorToolPart(part, abort, end))
        }
        for (const toolCallID of Object.keys(ctx.toolcalls)) {
          yield* settleToolCall(toolCallID)
        }
        ctx.assistantMessage.time.completed = Date.now()
        yield* session.updateMessage(ctx.assistantMessage)
      })

      const halt = Effect.fn("SessionProcessor.halt")(function* (e: unknown) {
        slog.error("process", { error: errorMessage(e), stack: e instanceof Error ? e.stack : undefined })
        const error = parse(e)
        if (MessageV2.ContextOverflowError.isInstance(error)) {
          ctx.needsCompaction = true
          yield* bus.publish(Session.Event.Error, { sessionID: ctx.sessionID, error })
          return
        }
        if (!ctx.assistantMessage.summary) {
          // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
          yield* EventV2.run(sync, SessionEvent.Step.Failed.Sync, {
            sessionID: ctx.sessionID,
            assistantMessageID: SessionEvent.messageID(ctx.assistantMessage.id),
            error: {
              type: "unknown",
              message: errorMessage(e),
            },
            timestamp: DateTime.makeUnsafe(Date.now()),
          })
        }
        ctx.assistantMessage.error = error
        yield* bus.publish(Session.Event.Error, {
          sessionID: ctx.assistantMessage.sessionID,
          error: ctx.assistantMessage.error,
        })
        yield* status.set(ctx.sessionID, { type: "idle" })
      })

      const process = Effect.fn("SessionProcessor.process")(function* (
        streamInput: LLM.StreamInput,
        precomputed?: { historyLength: number; historyCount: number },
      ) {
        slog.info("process")
        ctx.needsCompaction = false
        ctx.estimatedInputTokens = estimateInputTokens(streamInput, precomputed)
        ctx.shouldBreak = (yield* config.get()).experimental?.continue_loop_on_deny !== true
        ctx.terminated = false
        currentInput = streamInput

        return yield* Effect.gen(function* () {
          const mmCfg = ConfigHarnessMM.resolve((yield* config.get()).experimental?.harnessmm)
          const turnKey = streamInput.user.id
          const rh = routeHash({
            providerID: streamInput.model.providerID,
            modelID: streamInput.model.id,
            agentName: streamInput.agent.name,
            variant: streamInput.user.model.variant,
          })
          const mm = harnessmm
          const bypass =
            mm !== undefined && mmCfg.enabled && !streamInput.small && !ctx.assistantMessage.summary
              ? yield* Effect.gen(function* () {
                  // Dispatch-time anchor check: read the brief from the single
                  // source of truth instead of trusting the event subscription,
                  // so a missed WorkBrief update cannot keep a stale plan alive.
                  const currentAnchorHash = workBrief
                    ? HarnessMMAnchor.fromBrief(
                        yield* workBrief.get(streamInput.sessionID as SessionID),
                        Date.now(),
                      ).anchorHash
                    : undefined
                  return yield* mm.intercept({
                    key: {
                      sessionID: streamInput.sessionID,
                      turnKey,
                      routeHash: rh,
                      epoch: yield* mm.epochFor({ sessionID: streamInput.sessionID, routeHash: rh }),
                    },
                    receipt: lastReceipt,
                    currentAnchorHash,
                  })
                }).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
              : undefined
          if (bypass) {
            // A bypass step replaces the provider call, but it must reach the
            // same terminal state as one: cleanup always runs, errors halt the
            // turn, and a blocked or compaction-flagged step reports stop.
            yield* Effect.gen(function* () {
              yield* runBypass(bypass, streamInput)
            }).pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) => Effect.fail(Cause.squash(cause)),
              ),
              Effect.catch(halt),
              Effect.ensuring(cleanup()),
            )
            if (ctx.needsCompaction) return "compact" as const
            if (ctx.blocked || ctx.assistantMessage.error) return "stop" as const
            return "continue" as const
          }
          yield* Effect.gen(function* () {
            ctx.currentText = undefined
            ctx.currentTextChunks = []
            ctx.currentTextLength = 0
            ctx.currentTextRaw = undefined
            ctx.reasoningMap = {}
            ctx.reasoningChunks = {}
            const stream = llm.stream(streamInput)

            yield* stream.pipe(
              Stream.tap((event) => handleEvent(event)),
              Stream.takeUntil(() => ctx.needsCompaction || ctx.terminated),
              Stream.runDrain,
            )
          }).pipe(
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                aborted = true
                if (!ctx.assistantMessage.error) {
                  yield* halt(new DOMException("Aborted", "AbortError"))
                }
              }),
            ),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) => Effect.fail(Cause.squash(cause)),
            ),
            Effect.retry(
              SessionRetry.policy({
                parse,
                set: (info) => {
                  return EventV2.run(sync, SessionEvent.Retried.Sync, {
                    sessionID: ctx.sessionID,
                    attempt: info.attempt,
                    error: {
                      message: info.message,
                      isRetryable: true,
                    },
                    timestamp: DateTime.makeUnsafe(Date.now()),
                  }).pipe(
                    Effect.andThen(
                      status.set(ctx.sessionID, {
                        type: "retry",
                        attempt: info.attempt,
                        message: info.message,
                        next: info.next,
                      }),
                    ),
                  )
                },
              }),
            ),
            Effect.catch(halt),
            Effect.ensuring(cleanup()),
          )

          if (ctx.needsCompaction) return "compact"
          if (ctx.blocked || ctx.assistantMessage.error) return "stop"
          return "continue"
        })
      })

      return {
        get message() {
          return ctx.assistantMessage
        },
        updateToolCall,
        completeToolCall,
        failToolCall,
        get terminated() {
          return ctx.terminated
        },
        process,
      } satisfies Handle
    })

    return Service.of({ create })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    Layer.provide(Session.defaultLayer),
    Layer.provide(Snapshot.defaultLayer),
    Layer.provide(Agent.defaultLayer),
    Layer.provide(LLM.defaultLayer),
    Layer.provide(Permission.defaultLayer),
    Layer.provide(Plugin.defaultLayer),
    Layer.provide(SessionSummary.defaultLayer),
    Layer.provide(SessionStatus.defaultLayer),
    Layer.provide(SyncEvent.defaultLayer),
    Layer.provide(Image.defaultLayer),
    Layer.provide(Bus.layer),
    Layer.provide(SyncEvent.defaultLayer),
    Layer.provide(Bus.layer),
    Layer.provide(Config.defaultLayer),
    Layer.provide(HarnessMM.defaultLayer),
    Layer.provide(WorkBrief.defaultLayer.pipe(Layer.provide(Bus.layer))),
  ),
)

export * as SessionProcessor from "./processor"
