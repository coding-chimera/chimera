import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import * as Session from "./session"
import { SessionID, MessageID, PartID } from "@/contracts/session-ids"
import { Provider } from "@/provider/provider"
import { MessageV2 } from "./message-v2"
import z from "zod"
import { Token } from "@/util/token"
import * as Log from "@opencode-ai/core/util/log"
import { SessionProcessor } from "./processor"
import { Agent } from "@/agent/agent"
import { Plugin } from "@/plugin"
import { Config } from "@/config/config"
import { NotFoundError } from "@/storage/storage"
import { ModelID, ProviderID } from "@/provider/schema"
import { Effect, Layer, Context, Schema } from "effect"
import * as DateTime from "effect/DateTime"
import { InstanceState } from "@/effect/instance-state"
import { isOverflow as overflow, usable } from "./overflow"
import { makeRuntime } from "@/effect/run-service"
import { fn } from "@/util/fn"
import { EventV2 } from "@/v2/event"
import { SessionEvent } from "@/v2/session-event"
import { SyncEvent } from "@/sync"
import { RemoteCompaction } from "./remote-compaction"
import { bindingFromMetadata, sameRemoteCompactionBinding } from "./remote-compaction-codec"
import { ToolSpool } from "@/util/tool-spool"

const log = Log.create({ service: "session.compaction" })

export const Event = {
  Compacted: BusEvent.define(
    "session.compacted",
    Schema.Struct({
      sessionID: SessionID,
    }),
  ),
}

export const PRUNE_MINIMUM = 20_000
export const PRUNE_PROTECT = 40_000
const TOOL_OUTPUT_MAX_CHARS = 2_000
const PRUNE_PROTECTED_TOOLS = ["skill"]
const DEFAULT_TAIL_TURNS = 2
const MIN_PRESERVE_RECENT_TOKENS = 2_000
const MAX_PRESERVE_RECENT_TOKENS = 8_000
const SUMMARY_TEMPLATE = `Output exactly the Markdown structure shown inside <template> and keep the section order unchanged. Do not include the <template> tags in your response.
<template>
## Goal
- [single-sentence task summary]

## Constraints & Preferences
- [user constraints, preferences, specs, or "(none)"]

## Progress
### Done
- [completed work or "(none)"]

### In Progress
- [current work or "(none)"]

### Blocked
- [blockers or "(none)"]

## Key Decisions
- [decision and why, or "(none)"]

## Next Steps
- [ordered next actions or "(none)"]

## Critical Context
- [important technical facts, errors, open questions, or "(none)"]

## Relevant Files
- [file or directory path: why it matters, or "(none)"]
</template>

Rules:
- Keep every section, even when empty.
- Use terse bullets, not prose paragraphs.
- Preserve exact file paths, commands, error strings, and identifiers when known.
- Do not mention the summary process or that context was compacted.`
type Turn = {
  start: number
  end: number
  id: MessageID
}

type Tail = {
  start: number
  id: MessageID
}

type Replay = {
  info: MessageV2.User
  parts: MessageV2.Part[]
}

type CompletedCompaction = {
  userIndex: number
  assistantIndex: number
  summary: string | undefined
}

function summaryText(message: MessageV2.WithParts) {
  const text = message.parts
    .filter((part): part is MessageV2.TextPart => part.type === "text")
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join("\n\n")
    .trim()
  return text || undefined
}

function completedCompactions(messages: MessageV2.WithParts[]) {
  const users = new Map<MessageID, number>()
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.info.role !== "user") continue
    if (!msg.parts.some((part) => part.type === "compaction")) continue
    users.set(msg.info.id, i)
  }

  return messages.flatMap((msg, assistantIndex): CompletedCompaction[] => {
    if (msg.info.role !== "assistant") return []
    if (!msg.info.summary || !msg.info.finish || msg.info.error) return []
    const userIndex = users.get(msg.info.parentID)
    if (userIndex === undefined) return []
    return [{ userIndex, assistantIndex, summary: summaryText(msg) }]
  })
}

function buildPrompt(input: { previousSummary?: string; context: string[] }) {
  const anchor = input.previousSummary
    ? [
        "Update the anchored summary below using the conversation history above.",
        "Preserve still-true details, remove stale details, and merge in the new facts.",
        "<previous-summary>",
        input.previousSummary,
        "</previous-summary>",
      ].join("\n")
    : "Create a new anchored summary from the conversation history above."
  return [anchor, SUMMARY_TEMPLATE, ...input.context].join("\n\n")
}

function preserveRecentBudget(input: { cfg: Config.Info; model: Provider.Model }) {
  return (
    input.cfg.compaction?.preserve_recent_tokens ??
    Math.min(MAX_PRESERVE_RECENT_TOKENS, Math.max(MIN_PRESERVE_RECENT_TOKENS, Math.floor(usable(input) * 0.25)))
  )
}

function turns(messages: MessageV2.WithParts[]) {
  const result: Turn[] = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.info.role !== "user") continue
    if (msg.parts.some((part) => part.type === "compaction")) continue
    result.push({
      start: i,
      end: messages.length,
      id: msg.info.id,
    })
  }
  for (let i = 0; i < result.length - 1; i++) {
    result[i].end = result[i + 1].start
  }
  return result
}

function splitTurn(input: {
  messages: MessageV2.WithParts[]
  turn: Turn
  model: Provider.Model
  budget: number
  estimate: (input: { messages: MessageV2.WithParts[]; model: Provider.Model }) => Effect.Effect<number>
}) {
  return Effect.gen(function* () {
    if (input.budget <= 0) return undefined
    if (input.turn.end - input.turn.start <= 1) return undefined
    // (R1 hotspot-2) The serialized size of messages.slice(start, turn.end) is
    // monotonically non-increasing as `start` advances (strict suffixes), so the
    // first fitting split point is found with a binary search instead of
    // converting + serializing every suffix once (O(n) full estimates, each
    // O(suffix) — quadratic on long turns). Same result: the smallest start
    // whose suffix fits the budget, or undefined when none does.
    const fits = (start: number) =>
      input.estimate({ messages: input.messages.slice(start, input.turn.end), model: input.model }).pipe(
        Effect.map((size) => size <= input.budget),
      )
    let lo = input.turn.start + 1
    let hi = input.turn.end - 1
    if (!(yield* fits(hi))) return undefined
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (yield* fits(mid)) hi = mid
      else lo = mid + 1
    }
    return {
      start: lo,
      id: input.messages[lo]!.info.id,
    } satisfies Tail
  })
}

export interface Interface {
  readonly isOverflow: (input: {
    tokens: MessageV2.Assistant["tokens"]
    model: Provider.Model
  }) => Effect.Effect<boolean>
  readonly prune: (input: { sessionID: SessionID }) => Effect.Effect<void>
  readonly process: (input: {
    parentID: MessageID
    messages: MessageV2.WithParts[]
    sessionID: SessionID
    auto: boolean
    overflow?: boolean
  }) => Effect.Effect<"continue" | "stop">
  readonly create: (input: {
    sessionID: SessionID
    agent: string
    model: { providerID: ProviderID; modelID: ModelID }
    auto: boolean
    overflow?: boolean
  }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionCompaction") {}

export const layer: Layer.Layer<
  Service,
  never,
  | Bus.Service
  | Config.Service
  | Session.Service
  | Agent.Service
  | Plugin.Service
  | SessionProcessor.Service
  | Provider.Service
  | RemoteCompaction.Service
  | SyncEvent.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const config = yield* Config.Service
    const session = yield* Session.Service
    const agents = yield* Agent.Service
    const plugin = yield* Plugin.Service
    const processors = yield* SessionProcessor.Service
    const provider = yield* Provider.Service
    const remote = yield* RemoteCompaction.Service
    const sync = yield* SyncEvent.Service

    // Optional-chained because Session.Interface declares setCompacting as
    // optional (partial mocks outside the session module); the real layer
    // always provides it.
    const markCompacting = (sessionID: SessionID, time: number | null) =>
      session.setCompacting?.({ sessionID, time }) ?? Effect.void

    const isOverflow = Effect.fn("SessionCompaction.isOverflow")(function* (input: {
      tokens: MessageV2.Assistant["tokens"]
      model: Provider.Model
    }) {
      return overflow({ cfg: yield* config.get(), tokens: input.tokens, model: input.model })
    })

    const estimate = Effect.fn("SessionCompaction.estimate")(function* (input: {
      messages: MessageV2.WithParts[]
      model: Provider.Model
    }) {
      const msgs = yield* MessageV2.toModelMessagesEffect(input.messages, input.model)
      // (R1 hotspot-2) Same number as Token.estimate(JSON.stringify(msgs)) without
      // materializing the giant concatenated payload: an array serializes as
      // "[" + elements joined by "," + "]", so the length is exactly
      // 2 + Σ element lengths + (n-1). Model messages are always objects, so no
      // element can serialize to the bare `undefined` form.
      return Token.estimateLength(
        msgs.length === 0
          ? 2
          : 2 + (msgs.length - 1) + msgs.reduce((total, msg) => total + JSON.stringify(msg).length, 0),
      )
    })

    const select = Effect.fn("SessionCompaction.select")(function* (input: {
      messages: MessageV2.WithParts[]
      cfg: Config.Info
      model: Provider.Model
    }) {
      const limit = input.cfg.compaction?.tail_turns ?? DEFAULT_TAIL_TURNS
      if (limit <= 0) return { head: input.messages, tail_start_id: undefined }
      const budget = preserveRecentBudget({ cfg: input.cfg, model: input.model })
      const all = turns(input.messages)
      if (!all.length) return { head: input.messages, tail_start_id: undefined }
      const recent = all.slice(-limit)
      const sizes = yield* Effect.forEach(
        recent,
        (turn) =>
          estimate({
            messages: input.messages.slice(turn.start, turn.end),
            model: input.model,
          }),
        { concurrency: 1 },
      )

      let total = 0
      let keep: Tail | undefined
      for (let i = recent.length - 1; i >= 0; i--) {
        const turn = recent[i]!
        const size = sizes[i]
        if (total + size <= budget) {
          total += size
          keep = { start: turn.start, id: turn.id }
          continue
        }
        const remaining = budget - total
        const split = yield* splitTurn({
          messages: input.messages,
          turn,
          model: input.model,
          budget: remaining,
          estimate,
        })
        if (split) keep = split
        else if (!keep) log.info("tail fallback", { budget, size, total })
        break
      }

      if (!keep || keep.start === 0) return { head: input.messages, tail_start_id: undefined }
      return {
        head: input.messages.slice(0, keep.start),
        tail_start_id: keep.id,
      }
    })

    // goes backwards through parts until there are PRUNE_PROTECT tokens worth of tool
    // calls, then erases output of older tool calls to free context space.
    // Note: prune intentionally does NOT mark time_compacting — the prompt
    // loop forks it fire-and-forget, so it can overlap a summarize window and
    // a clear-on-exit here would race the process() window's flag.
    const prune = Effect.fn("SessionCompaction.prune")(function* (input: { sessionID: SessionID }) {
      const cfg = yield* config.get()
      if (!cfg.compaction?.prune) return
      log.info("pruning")

      const msgs = yield* session
        .messages({ sessionID: input.sessionID })
        .pipe(Effect.catchIf(NotFoundError.isInstance, () => Effect.succeed(undefined)))
      if (!msgs) return

      let total = 0
      let pruned = 0
      const toPrune: MessageV2.ToolPart[] = []
      let turns = 0

      loop: for (let msgIndex = msgs.length - 1; msgIndex >= 0; msgIndex--) {
        const msg = msgs[msgIndex]
        if (msg.info.role === "user") turns++
        if (turns < 2) continue
        if (msg.info.role === "assistant" && msg.info.summary) break loop
        for (let partIndex = msg.parts.length - 1; partIndex >= 0; partIndex--) {
          const part = msg.parts[partIndex]
          if (part.type !== "tool") continue
          if (part.state.status !== "completed") continue
          if (PRUNE_PROTECTED_TOOLS.includes(part.tool)) continue
          if (part.state.time.compacted) break loop
          const estimate = Token.estimate(part.state.output)
          total += estimate
          if (total <= PRUNE_PROTECT) continue
          pruned += estimate
          toPrune.push(part)
        }
      }

      log.info("found", { pruned, total })
      if (pruned > PRUNE_MINIMUM) {
        for (const part of toPrune) {
          if (part.state.status === "completed") {
            part.state.time.compacted = Date.now()
            part.state.output = MessageV2.CLEARED_TOOL_OUTPUT
            delete part.state.attachments
            ToolSpool.unlinkPart(part.sessionID, part.id)
            yield* session.updatePart(part)
          }
        }
        log.info("pruned", { count: toPrune.length })
      }
    })

    const autoContinue = Effect.fn("SessionCompaction.autoContinue")(function* (input: {
      auto: boolean
      replay?: Replay
      userMessage: MessageV2.User
      sessionID: SessionID
      overflow?: boolean
    }) {
      if (!input.auto) return
      if (input.replay) {
        const original = input.replay.info
        const replayMsg = yield* session.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          sessionID: input.sessionID,
          time: { created: Date.now() },
          agent: original.agent,
          model: original.model,
          format: original.format,
          tools: original.tools,
          system: original.system,
        })
        for (const part of input.replay.parts) {
          if (part.type === "compaction") continue
          const replayPart =
            part.type === "file" && MessageV2.isMedia(part.mime)
              ? { type: "text" as const, text: `[Attached ${part.mime}: ${part.filename ?? "file"}]` }
              : part
          yield* session.updatePart({
            ...replayPart,
            id: PartID.ascending(),
            messageID: replayMsg.id,
            sessionID: input.sessionID,
          })
        }
        return
      }

      const info = yield* provider.getProvider(input.userMessage.model.providerID)
      if (
        !(yield* plugin.trigger(
          "experimental.compaction.autocontinue",
          {
            sessionID: input.sessionID,
            agent: input.userMessage.agent,
            model: yield* provider.getModel(input.userMessage.model.providerID, input.userMessage.model.modelID),
            provider: {
              source: info.source,
              info,
              options: info.options,
            },
            message: input.userMessage,
            overflow: input.overflow === true,
          },
          { enabled: true },
        )).enabled
      ) {
        return
      }
      const continueMsg = yield* session.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        sessionID: input.sessionID,
        time: { created: Date.now() },
        agent: input.userMessage.agent,
        model: input.userMessage.model,
      })
      const text =
        (input.overflow
          ? "The previous request exceeded the provider's size limit due to large media attachments. The conversation was compacted and media files were removed from context. If the user was asking about attached images or files, explain that the attachments were too large to process and suggest they try again with smaller or fewer files.\n\n"
          : "") +
        "Continue the interrupted task from the compacted conversation state. Do not treat compaction as task completion. If more repository evidence is needed, use the available search, read, Chimera graph, or task/explore tools before answering. Stop only when the task is complete or genuinely blocked."
      yield* session.updatePart({
        id: PartID.ascending(),
        messageID: continueMsg.id,
        sessionID: input.sessionID,
        type: "text",
        metadata: { compaction_continue: true },
        synthetic: true,
        text,
        time: {
          start: Date.now(),
          end: Date.now(),
        },
      })
    })

    const runCompaction = Effect.fnUntraced(function* (input: {
      parentID: MessageID
      messages: MessageV2.WithParts[]
      sessionID: SessionID
      auto: boolean
      overflow?: boolean
    }) {
      const parent = input.messages.findLast((m) => m.info.id === input.parentID)
      if (!parent || parent.info.role !== "user") {
        throw new Error(`Compaction parent must be a user message: ${input.parentID}`)
      }
      const userMessage = parent.info
      const compactionPart = parent.parts.find((part): part is MessageV2.CompactionPart => part.type === "compaction")

      let messages = input.messages
      let replay: Replay | undefined
      if (input.overflow) {
        const idx = input.messages.findIndex((m) => m.info.id === input.parentID)
        for (let i = idx - 1; i >= 0; i--) {
          const msg = input.messages[i]
          if (msg.info.role === "user" && !msg.parts.some((p) => p.type === "compaction")) {
            replay = { info: msg.info, parts: msg.parts }
            messages = input.messages.slice(0, i)
            break
          }
        }
        const hasContent =
          replay && messages.some((m) => m.info.role === "user" && !m.parts.some((p) => p.type === "compaction"))
        if (!hasContent) {
          replay = undefined
          messages = input.messages
        }
      }

      const agent = yield* agents.get("compaction")
      const model = agent.model
        ? yield* provider.getModel(agent.model.providerID, agent.model.modelID)
        : yield* provider.getModel(userMessage.model.providerID, userMessage.model.modelID)
      const cfg = yield* config.get()
      const history = compactionPart && messages.at(-1)?.info.id === input.parentID ? messages.slice(0, -1) : messages
      const prior = completedCompactions(history)
      const hidden = new Set(prior.flatMap((item) => [item.userIndex, item.assistantIndex]))
      const previousSummary = prior.at(-1)?.summary
      const selected = yield* select({
        messages: history.filter((_, index) => !hidden.has(index)),
        cfg,
        model,
      })
      // Allow plugins to inject context or replace compaction prompt.
      const compacting = yield* plugin.trigger(
        "experimental.session.compacting",
        { sessionID: input.sessionID },
        { context: [], prompt: undefined },
      )
      const nextPrompt = compacting.prompt ?? buildPrompt({ previousSummary, context: compacting.context })
      const msgs = structuredClone(selected.head)
      yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })
      const ctx = yield* InstanceState.context
      const makeSummaryMessage = (): MessageV2.Assistant => ({
        id: MessageID.ascending(),
        role: "assistant",
        parentID: input.parentID,
        sessionID: input.sessionID,
        mode: "compaction",
        agent: "compaction",
        variant: userMessage.model.variant,
        summary: true,
        path: {
          cwd: ctx.directory,
          root: ctx.worktree,
        },
        cost: 0,
        tokens: {
          output: 0,
          input: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        modelID: model.id,
        providerID: model.providerID,
        time: {
          created: Date.now(),
        },
      })

      const producerResolution = yield* remote.resolve({ model })
      const replayModel =
        model.providerID === userMessage.model.providerID && model.id === userMessage.model.modelID
          ? model
          : yield* provider.getModel(userMessage.model.providerID, userMessage.model.modelID)
      const replayResolution = replayModel === model ? producerResolution : yield* remote.resolve({ model: replayModel })
      const producerMatchesReplay =
        producerResolution.target !== "provider" ||
        (replayResolution.target === "provider" &&
          producerResolution.binding !== undefined &&
          replayResolution.binding !== undefined &&
          sameRemoteCompactionBinding(producerResolution.binding, replayResolution.binding))
      if (compactionPart && producerMatchesReplay && producerResolution.mode === "remote") {
        const result = yield* remote
          .compact({
            sessionID: input.sessionID,
            model,
            messages: msgs,
            instructions: nextPrompt,
          })
          .pipe(
            Effect.map((metadata) => {
              if (
                metadata.endpoint === "provider" &&
                (!replayResolution.binding ||
                  !sameRemoteCompactionBinding(bindingFromMetadata(metadata), replayResolution.binding))
              )
                return {
                  ok: false as const,
                  error: new RemoteCompaction.RemoteCompactionError({
                    message: "provider remote compaction binding changed before installation",
                    implementation: metadata.implementation,
                  }),
                }
              return { ok: true as const, metadata }
            }),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
          )
        if (result.ok) {
          yield* session.updatePart({
            ...compactionPart,
            tail_start_id: selected.tail_start_id,
            remote: result.metadata,
            remote_error: undefined,
          })
          const msg = makeSummaryMessage()
          msg.finish = "end_turn"
          msg.time.completed = Date.now()
          yield* session.updateMessage(msg)
          const text = result.metadata.endpoint === "codex" ? "Remote Codex compaction installed." : "Remote compaction installed."
          yield* session.updatePart({
            id: PartID.ascending(),
            messageID: msg.id,
            sessionID: input.sessionID,
            type: "text",
            text,
          })
          yield* autoContinue({
            auto: input.auto,
            replay,
            userMessage,
            sessionID: input.sessionID,
            overflow: input.overflow,
          })
          yield* EventV2.run(sync, SessionEvent.Compaction.Ended.Sync, {
            sessionID: input.sessionID,
            messageID: SessionEvent.messageID(input.parentID),
            timestamp: DateTime.makeUnsafe(Date.now()),
            reason: input.auto ? "auto" : "manual",
            text,
            recent: selected.tail_start_id ?? "",
          })
          yield* bus.publish(Event.Compacted, { sessionID: input.sessionID })
          return "continue"
        }
        log.warn("remote compaction failed", {
          attempts: result.error.attempts,
          error: result.error.message,
          retryable: result.error.retryable,
          status: result.error.status,
        })
        compactionPart.remote_error = RemoteCompaction.failureMetadata({ model, error: result.error })
        compactionPart.tail_start_id = selected.tail_start_id
        yield* session.updatePart(compactionPart)
        const attempts = result.error.attempts && result.error.attempts > 1 ? ` after ${result.error.attempts} attempts` : ""
        log.info("local compaction fallback", { attempts: result.error.attempts, status: result.error.status })
        yield* session.updatePart({
          id: PartID.ascending(),
          messageID: compactionPart.messageID,
          sessionID: input.sessionID,
          type: "text",
          text: `Remote compaction failed${attempts}${result.error.status ? ` with status ${result.error.status}` : ""}; falling back to local compaction.`,
          synthetic: true,
          ignored: true,
          metadata: { remote_compaction_failure: true },
          time: {
            start: Date.now(),
            end: Date.now(),
          },
        })
      }

      const modelMessages = yield* MessageV2.toModelMessagesEffect(msgs, model, {
        stripMedia: true,
        toolOutputMaxChars: TOOL_OUTPUT_MAX_CHARS,
      })
      const msg = makeSummaryMessage()
      yield* session.updateMessage(msg)
      const processor = yield* processors.create({
        assistantMessage: msg,
        sessionID: input.sessionID,
        model,
      })
      const result = yield* processor.process({
        user: userMessage,
        agent,
        sessionID: input.sessionID,
        tools: {},
        system: [],
        messages: [
          ...modelMessages,
          {
            role: "user",
            content: [{ type: "text", text: nextPrompt }],
          },
        ],
        model,
      })

      if (result === "compact") {
        processor.message.error = new MessageV2.ContextOverflowError({
          message: replay
            ? "Conversation history too large to compact - exceeds model context limit"
            : "Session too large to compact - context exceeds model limit even after stripping media",
        }).toObject()
        processor.message.finish = "error"
        yield* session.updateMessage(processor.message)
        return "stop"
      }

      if (compactionPart && selected.tail_start_id && compactionPart.tail_start_id !== selected.tail_start_id) {
        yield* session.updatePart({
          ...compactionPart,
          tail_start_id: selected.tail_start_id,
        })
      }

      if (result === "continue") {
        yield* autoContinue({
          auto: input.auto,
          replay,
          userMessage,
          sessionID: input.sessionID,
          overflow: input.overflow,
        })
      }

      if (processor.message.error) return "stop"
      if (result === "continue") {
        // Single-message read: the summary message was just created above, so
        // there is no reason to hydrate the whole session to find it.
        const summaryMessage = yield* Effect.sync(() =>
          MessageV2.get({ sessionID: input.sessionID, messageID: msg.id }),
        ).pipe(Effect.catchIf(NotFoundError.isInstance, () => Effect.succeed({ info: msg, parts: [] })))
        const summary = summaryText(summaryMessage)
        yield* EventV2.run(sync, SessionEvent.Compaction.Ended.Sync, {
          sessionID: input.sessionID,
          messageID: SessionEvent.messageID(input.parentID),
          timestamp: DateTime.makeUnsafe(Date.now()),
          reason: input.auto ? "auto" : "manual",
          text: summary ?? "",
          recent: selected.tail_start_id ?? "",
        })
        yield* bus.publish(Event.Compacted, { sessionID: input.sessionID })
      }
      return result
    })

    const processCompaction = Effect.fn("SessionCompaction.process")(function* (input: {
      parentID: MessageID
      messages: MessageV2.WithParts[]
      sessionID: SessionID
      auto: boolean
      overflow?: boolean
    }) {
      // Mark the compaction window so memory stage1 skips this session while
      // its messages are in flux (listStage1Candidates filters on
      // isNull(time_compacting)). Re-stamping on entry also self-heals a
      // stale flag left behind by a host crash during an earlier compaction.
      // Residual risk: if the host crashes mid-compaction the flag stays set
      // and memory stage1 keeps skipping the session until it compacts again.
      yield* markCompacting(input.sessionID, Date.now())
      return yield* runCompaction(input).pipe(
        // Clear on success, failure, AND interruption so the exclusion window
        // can never outlive the compaction itself.
        Effect.ensuring(markCompacting(input.sessionID, null).pipe(Effect.ignoreCause({ log: true }))),
      )
    })

    const create = Effect.fn("SessionCompaction.create")(function* (input: {
      sessionID: SessionID
      agent: string
      model: { providerID: ProviderID; modelID: ModelID }
      auto: boolean
      overflow?: boolean
    }) {
      const msg = yield* session.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        model: input.model,
        sessionID: input.sessionID,
        agent: input.agent,
        time: { created: Date.now() },
      })
      yield* session.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID: msg.sessionID,
        type: "compaction",
        auto: input.auto,
        overflow: input.overflow,
      })
      yield* EventV2.run(sync, SessionEvent.Compaction.Started.Sync, {
        sessionID: input.sessionID,
        messageID: SessionEvent.messageID(msg.id),
        timestamp: DateTime.makeUnsafe(Date.now()),
        reason: input.auto ? "auto" : "manual",
      })
      // Open the compaction window here; process() re-stamps on entry and
      // clears on exit, so this only covers the gap until the prompt loop
      // picks the compaction task up. If the loop never reaches process()
      // (host crash), the flag is stale until the next compaction re-stamps
      // and clears it — accepted residual risk, see processCompaction.
      yield* markCompacting(input.sessionID, Date.now())
    })

    return Service.of({
      isOverflow,
      prune,
      process: processCompaction,
      create,
    })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    Layer.provide(Provider.defaultLayer),
    Layer.provide(Session.defaultLayer),
    Layer.provide(SessionProcessor.defaultLayer),
    Layer.provide(Agent.defaultLayer),
    Layer.provide(Plugin.defaultLayer),
    Layer.provide(Bus.layer),
    Layer.provide(Config.defaultLayer),
    Layer.provide(RemoteCompaction.defaultLayer),
    Layer.provide(SyncEvent.defaultLayer),
  ),
)

const { runPromise } = makeRuntime(Service, defaultLayer)

export async function isOverflow(input: { tokens: MessageV2.Assistant["tokens"]; model: Provider.Model }) {
  return runPromise((svc) => svc.isOverflow(input))
}

export async function prune(input: { sessionID: SessionID }) {
  return runPromise((svc) => svc.prune(input))
}

export const create = fn(
  z.object({
    sessionID: SessionID.zod,
    agent: z.string(),
    model: z.object({ providerID: ProviderID.zod, modelID: ModelID.zod }),
    auto: z.boolean(),
    overflow: z.boolean().optional(),
  }),
  (input) => runPromise((svc) => svc.create(input)),
)

export * as SessionCompaction from "./compaction"
