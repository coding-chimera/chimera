import type { ModelMessage, ToolResultPart } from "ai"
import { mergeDeep, unique } from "remeda"
import type { JSONSchema7 } from "@ai-sdk/provider"
import type { JSONSchema } from "zod/v4/core"
import type * as Provider from "./provider"
import type * as ModelsDev from "./models"
import { iife } from "@/util/iife"
import { Flag } from "@opencode-ai/core/flag/flag"
import { CodexModel } from "./codex-model"
import { ModelDefaults } from "./model-defaults"

type Modality = NonNullable<ModelsDev.Model["modalities"]>["input"][number]

function mimeToModality(mime: string): Modality | undefined {
  if (mime.startsWith("image/")) return "image"
  if (mime.startsWith("audio/")) return "audio"
  if (mime.startsWith("video/")) return "video"
  if (mime === "application/pdf") return "pdf"
  return undefined
}

export const OUTPUT_TOKEN_MAX = Flag.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX || 65_536

export function sanitizeSurrogates(content: string) {
  if (typeof content.isWellFormed === "function" && content.isWellFormed()) return content
  return content.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD")
}

function mapCow<T>(items: T[], fn: (item: T, index: number) => T): T[] {
  let out: T[] | undefined
  for (let i = 0; i < items.length; i++) {
    const next = fn(items[i], i)
    if (out) {
      out.push(next)
      continue
    }
    if (next !== items[i]) {
      out = items.slice(0, i)
      out.push(next)
    }
  }
  return out ?? items
}

function stripEmptyMessages(msgs: ModelMessage[]): ModelMessage[] {
  const dirty = msgs.some((msg) => {
    if (typeof msg.content === "string") return msg.content === ""
    if (!Array.isArray(msg.content)) return false
    return msg.content.some((part) => (part.type === "text" || part.type === "reasoning") && part.text === "")
  })
  if (!dirty) return msgs
  return msgs
    .map((msg) => {
      if (typeof msg.content === "string") {
        if (msg.content === "") return undefined
        return msg
      }
      if (!Array.isArray(msg.content)) return msg
      const filtered = msg.content.filter((part) => {
        if (part.type === "text" || part.type === "reasoning") {
          return part.text !== ""
        }
        return true
      })
      if (filtered.length === 0) return undefined
      if (filtered.length === msg.content.length) return msg
      return { ...msg, content: filtered }
    })
    .filter((msg): msg is ModelMessage => msg !== undefined && msg.content !== "")
}

// Maps npm package to the key the AI SDK expects for providerOptions
function sdkKey(npm: string): string | undefined {
  switch (npm) {
    case "@ai-sdk/github-copilot":
      return "copilot"
    case "@ai-sdk/azure":
      return "azure"
    case "@ai-sdk/openai":
      return "openai"
    case "@ai-sdk/amazon-bedrock/mantle":
      return "openai"
    case "@ai-sdk/amazon-bedrock":
      return "bedrock"
    case "@ai-sdk/anthropic":
    case "@ai-sdk/google-vertex/anthropic":
      return "anthropic"
    case "@ai-sdk/google-vertex":
      return "vertex"
    case "@ai-sdk/google":
      return "google"
    case "@ai-sdk/gateway":
      return "gateway"
    case "@openrouter/ai-sdk-provider":
      return "openrouter"
    case "ai-gateway-provider":
      // ai-gateway-provider/unified wraps createOpenAICompatible({ name: "Unified" }),
      // and @ai-sdk/openai-compatible parses compatibleOptions from one of
      // "openai-compatible" / "openaiCompatible" / "Unified" / "unified". The
      // "openai-compatible" key emits a deprecation warning at runtime, so we
      // pick the camelCase form the SDK now treats as canonical.
      return "openaiCompatible"
  }
  return undefined
}

function normalizeMessages(
  msgs: ModelMessage[],
  model: Provider.Model,
  _options: Record<string, unknown>,
): ModelMessage[] {
  const sanitizeToolResultOutput = (content: ToolResultPart): ToolResultPart => {
    if (content.output.type === "text" || content.output.type === "error-text") {
      const value = sanitizeSurrogates(content.output.value)
      if (value === content.output.value) return content
      return { ...content, output: { ...content.output, value } }
    }
    if (content.output.type === "content") {
      const value = mapCow(content.output.value, (item) => {
        if (item.type !== "text") return item
        const text = sanitizeSurrogates(item.text)
        return text === item.text ? item : { ...item, text }
      })
      if (value === content.output.value) return content
      return { ...content, output: { ...content.output, value } }
    }
    return content
  }

  msgs = mapCow(msgs, (msg) => {
    switch (msg.role) {
      case "tool": {
        if (!Array.isArray(msg.content)) return msg
        const content = mapCow(msg.content, (part) =>
          part.type === "tool-result" ? sanitizeToolResultOutput(part) : part,
        )
        return content === msg.content ? msg : { ...msg, content }
      }

      case "system": {
        const content = sanitizeSurrogates(msg.content)
        return content === msg.content ? msg : { ...msg, content }
      }

      case "user": {
        if (typeof msg.content === "string") {
          const content = sanitizeSurrogates(msg.content)
          return content === msg.content ? msg : { ...msg, content }
        }
        if (!Array.isArray(msg.content)) return msg
        const content = mapCow(msg.content, (part) => {
          if (part.type !== "text") return part
          const text = sanitizeSurrogates(part.text)
          return text === part.text ? part : { ...part, text }
        })
        return content === msg.content ? msg : { ...msg, content }
      }

      case "assistant": {
        if (typeof msg.content === "string") {
          const content = sanitizeSurrogates(msg.content)
          return content === msg.content ? msg : { ...msg, content }
        }
        if (!Array.isArray(msg.content)) return msg
        const content = mapCow(msg.content, (part) => {
          if (part.type === "text" || part.type === "reasoning") {
            const text = sanitizeSurrogates(part.text)
            return text === part.text ? part : { ...part, text }
          }
          if (part.type === "tool-result") {
            return sanitizeToolResultOutput(part)
          }
          return part
        })
        return content === msg.content ? msg : { ...msg, content }
      }
    }
  })

  // Anthropic and Bedrock reject messages with empty content - filter out empty
  // string messages and remove empty text/reasoning parts from array content
  if (model.api.npm === "@ai-sdk/anthropic" || model.api.npm === "@ai-sdk/amazon-bedrock") {
    msgs = stripEmptyMessages(msgs)
  }

  if (model.api.id.includes("claude")) {
    const scrub = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_")
    msgs = mapCow(msgs, (msg) => {
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        const content = mapCow(msg.content, (part) => {
          if (part.type !== "tool-call" && part.type !== "tool-result") return part
          const toolCallId = scrub(part.toolCallId)
          return toolCallId === part.toolCallId ? part : { ...part, toolCallId }
        })
        return content === msg.content ? msg : { ...msg, content }
      }
      if (msg.role === "tool" && Array.isArray(msg.content)) {
        const content = mapCow(msg.content, (part) => {
          if (part.type !== "tool-result") return part
          const toolCallId = scrub(part.toolCallId)
          return toolCallId === part.toolCallId ? part : { ...part, toolCallId }
        })
        return content === msg.content ? msg : { ...msg, content }
      }
      return msg
    })
  }
  if (["@ai-sdk/anthropic", "@ai-sdk/google-vertex/anthropic"].includes(model.api.npm)) {
    // Anthropic rejects assistant turns where tool_use blocks are followed by non-tool
    // content, e.g. [tool_use, tool_use, text], with:
    // `tool_use` ids were found without `tool_result` blocks immediately after...
    //
    // Reorder that invalid shape into [text] + [tool_use, tool_use]. Consecutive
    // assistant messages are later merged by the provider/SDK, so preserving the
    // original [tool_use...] then [text] order still produces the invalid payload.
    //
    // The root cause appears to be somewhere upstream where the stream is originally
    // processed. We were unable to locate an exact narrower reproduction elsewhere,
    // so we keep this transform in place for the time being.
    const needsReorder = msgs.some((msg) => {
      if (msg.role !== "assistant" || !Array.isArray(msg.content)) return false
      const first = msg.content.findIndex((part) => part.type === "tool-call")
      return first !== -1 && msg.content.slice(first).some((part) => part.type !== "tool-call")
    })
    if (needsReorder) {
      msgs = msgs.flatMap((msg) => {
        if (msg.role !== "assistant" || !Array.isArray(msg.content)) return [msg]

        const parts = msg.content
        const first = parts.findIndex((part) => part.type === "tool-call")
        if (first === -1) return [msg]
        if (!parts.slice(first).some((part) => part.type !== "tool-call")) return [msg]
        return [
          { ...msg, content: parts.filter((part) => part.type !== "tool-call") },
          { ...msg, content: parts.filter((part) => part.type === "tool-call") },
        ]
      })
    }
  }
  if (
    model.providerID === "mistral" ||
    model.api.id.toLowerCase().includes("mistral") ||
    model.api.id.toLocaleLowerCase().includes("devstral")
  ) {
    const scrub = (id: string) => {
      return id
        .replace(/[^a-zA-Z0-9]/g, "") // Remove non-alphanumeric characters
        .substring(0, 9) // Take first 9 characters
        .padEnd(9, "0") // Pad with zeros if less than 9 characters
    }
    const result: ModelMessage[] = []
    for (let i = 0; i < msgs.length; i++) {
      let msg = msgs[i]
      const nextMsg = msgs[i + 1]

      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        const content = mapCow(msg.content, (part) => {
          if (part.type !== "tool-call" && part.type !== "tool-result") return part
          const toolCallId = scrub(part.toolCallId)
          return toolCallId === part.toolCallId ? part : { ...part, toolCallId }
        })
        if (content !== msg.content) msg = { ...msg, content }
      }
      if (msg.role === "tool" && Array.isArray(msg.content)) {
        const content = mapCow(msg.content, (part) => {
          if (part.type !== "tool-result") return part
          const toolCallId = scrub(part.toolCallId)
          return toolCallId === part.toolCallId ? part : { ...part, toolCallId }
        })
        if (content !== msg.content) msg = { ...msg, content }
      }
      result.push(msg)

      // Fix message sequence: tool messages cannot be followed by user messages
      if (msg.role === "tool" && nextMsg?.role === "user") {
        result.push({
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Done.",
            },
          ],
        })
      }
    }
    return result
  }

  // Deepseek requires all assistant messages to have reasoning on them
  if (model.api.id.toLowerCase().includes("deepseek")) {
    msgs = mapCow(msgs, (msg) => {
      if (msg.role !== "assistant") return msg
      if (Array.isArray(msg.content)) {
        if (msg.content.some((part) => part.type === "reasoning")) return msg
        return { ...msg, content: [...msg.content, { type: "reasoning", text: "" }] }
      }
      return {
        ...msg,
        content: [
          ...(msg.content ? [{ type: "text" as const, text: msg.content }] : []),
          { type: "reasoning" as const, text: "" },
        ],
      }
    })
  }

  if (
    typeof model.capabilities.interleaved === "object" &&
    model.capabilities.interleaved.field &&
    model.api.npm !== "@openrouter/ai-sdk-provider"
  ) {
    const field = model.capabilities.interleaved.field
    return mapCow(msgs, (msg) => {
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        const reasoningParts = msg.content.filter((part: any) => part.type === "reasoning")
        const reasoningText = reasoningParts.map((part: any) => part.text).join("")

        // Filter out reasoning parts from content
        const filteredContent =
          reasoningParts.length > 0 ? msg.content.filter((part: any) => part.type !== "reasoning") : msg.content

        // Include reasoning_content | reasoning_details directly on the message for all assistant messages.
        // Always set the field even when empty — some providers (e.g. DeepSeek) may return empty
        // reasoning_content which still needs to be sent back in subsequent requests.
        return {
          ...msg,
          content: filteredContent,
          providerOptions: {
            ...msg.providerOptions,
            openaiCompatible: {
              ...msg.providerOptions?.openaiCompatible,
              [field]: reasoningText,
            },
          },
        }
      }

      return msg
    })
  }

  return msgs
}

function applyCaching(msgs: ModelMessage[], model: Provider.Model): ModelMessage[] {
  const systemIndices: number[] = []
  const finalIndices: number[] = []
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i].role === "system") {
      if (systemIndices.length < 2) systemIndices.push(i)
    } else {
      finalIndices.push(i)
      if (finalIndices.length > 2) finalIndices.shift()
    }
  }
  const targetIndices = unique([...systemIndices, ...finalIndices])
  if (targetIndices.length === 0) return msgs

  const providerOptions = {
    anthropic: {
      cacheControl: { type: "ephemeral" },
    },
    openrouter: {
      cacheControl: { type: "ephemeral" },
    },
    bedrock: {
      cachePoint: { type: "default" },
    },
    openaiCompatible: {
      cache_control: { type: "ephemeral" },
    },
    copilot: {
      copilot_cache_control: { type: "ephemeral" },
    },
    alibaba: {
      cacheControl: { type: "ephemeral" },
    },
  }

  const out = [...msgs]
  const useMessageLevelOptions =
    model.providerID === "anthropic" ||
    model.providerID.includes("bedrock") ||
    model.api.npm === "@ai-sdk/amazon-bedrock"

  for (const index of targetIndices) {
    const msg = out[index]
    const shouldUseContentOptions = !useMessageLevelOptions && Array.isArray(msg.content) && msg.content.length > 0

    if (shouldUseContentOptions && Array.isArray(msg.content)) {
      const lastIndex = msg.content.length - 1
      const lastContent = msg.content[lastIndex]
      if (
        lastContent &&
        typeof lastContent === "object" &&
        lastContent.type !== "tool-approval-request" &&
        lastContent.type !== "tool-approval-response"
      ) {
        const nextContent = [...msg.content]
        nextContent[lastIndex] = {
          ...lastContent,
          providerOptions: mergeDeep(lastContent.providerOptions ?? {}, providerOptions),
        } as (typeof nextContent)[number]
        out[index] = { ...msg, content: nextContent } as ModelMessage
        continue
      }
    }

    out[index] = {
      ...msg,
      providerOptions: mergeDeep(msg.providerOptions ?? {}, providerOptions),
    } as ModelMessage
  }

  return out
}

function unsupportedParts(msgs: ModelMessage[], model: Provider.Model): ModelMessage[] {
  return mapCow(msgs, (msg) => {
    if (msg.role !== "user" || !Array.isArray(msg.content)) return msg

    const filtered = mapCow(msg.content, (part) => {
      if (part.type !== "file" && part.type !== "image") return part

      // Check for empty base64 image data
      if (part.type === "image") {
        const imageStr = String(part.image)
        if (imageStr.startsWith("data:")) {
          const match = imageStr.match(/^data:([^;]+);base64,(.*)$/)
          if (match && (!match[2] || match[2].length === 0)) {
            return {
              type: "text" as const,
              text: "ERROR: Image file is empty or corrupted. Please provide a valid image.",
            }
          }
        }
      }

      const mime = part.type === "image" ? String(part.image).split(";")[0].replace("data:", "") : part.mediaType
      const filename = part.type === "file" ? part.filename : undefined
      const modality = mimeToModality(mime)
      if (!modality) return part
      if (model.capabilities.input[modality]) return part

      const name = filename ? `"${filename}"` : modality
      return {
        type: "text" as const,
        text: `ERROR: Cannot read ${name} (this model does not support ${modality} input). Inform the user.`,
      }
    })

    return filtered === msg.content ? msg : { ...msg, content: filtered }
  })
}


// W3 (responses-wire): relays serving the OpenAI responses wire through
// @ai-sdk/openai typically implement no server-side item store, so hosted
// tool items from earlier turns (web_search) cannot replay as item_reference.
// Instead of dropping them (the codex-responses replay path filters), the
// hosted results are materialized as text parts carrying sources and status
// so follow-up requests still see what was searched and found. Reasoning
// parts are deliberately not materialized: the SDK already skips reasoning
// items without encrypted_content when store=false (@ai-sdk/openai 3.0.88
// dist/index.js:3676-3685).
const HOSTED_REPLAY_TOOLS = new Set(["web_search"])

function replayCompensationActive(model: Provider.Model, options: Record<string, unknown>) {
  // Policy: "auto" (identity rule), "always", or "never" (opt-out for relays
  // that implement real item_reference replay).
  const policy = options["replay_compensation"]
  if (policy === "never") return false
  if (policy === "always") return true
  return model.api.npm === "@ai-sdk/openai" && model.wire_api === "responses" && model.providerID !== "openai"
}

function hostedPartItemID(part: { providerOptions?: Record<string, any> }) {
  return Object.values(part.providerOptions ?? {})
    .filter((ns): ns is Record<string, any> => typeof ns === "object" && ns !== null)
    .map((ns) => ns["itemId"])
    .find((id): id is string => typeof id === "string")
}

function isHostedReplayToolCall(part: any) {
  if (part.type !== "tool-call" || !HOSTED_REPLAY_TOOLS.has(part.toolName)) return false
  return (
    part.providerExecuted === true ||
    String(part.toolCallId ?? "").startsWith("ws_") ||
    hostedPartItemID(part)?.startsWith("ws_") === true
  )
}

function isHostedReplayToolResult(part: any, hostedCallIDs: Set<string>) {
  if (part.type !== "tool-result" || !HOSTED_REPLAY_TOOLS.has(part.toolName)) return false
  return (
    hostedCallIDs.has(part.toolCallId) ||
    String(part.toolCallId ?? "").startsWith("ws_") ||
    hostedPartItemID(part)?.startsWith("ws_") === true
  )
}

function hostedOutputValue(output: unknown) {
  if (typeof output !== "object" || output === null) return undefined
  const record = output as Record<string, any>
  return "value" in record ? record.value : record
}

function materializeHostedToolResult(part: any) {
  const output = part.output
  const status = typeof output === "object" && output !== null && (output as any).type === "error" ? "error" : "completed"
  const value = hostedOutputValue(output)
  const query = typeof value?.action?.query === "string"
    ? value.action.query
    : Array.isArray(value?.action?.queries)
      ? value.action.queries.filter((q: unknown) => typeof q === "string").join(", ")
      : undefined
  const rawSources = Array.isArray(value?.sources) ? value.sources : Array.isArray(value?.annotations) ? value.annotations : []
  const lines = [`[hosted ${part.toolName}] status: ${status}`]
  if (query) lines.push(`query: ${query}`)
  for (const source of rawSources) {
    if (typeof source?.url !== "string") continue
    lines.push(`- ${typeof source.title === "string" && source.title ? source.title : source.url} (${source.url})`)
  }
  return { type: "text" as const, text: lines.join("\n") }
}

export function replayCompensation(msgs: ModelMessage[], model: Provider.Model, options: Record<string, unknown>) {
  if (!replayCompensationActive(model, options)) return msgs
  const hasHosted = msgs.some((msg) => {
    if (!Array.isArray(msg.content)) return false
    const content = msg.content as any[]
    const hostedCallIDs = new Set(content.filter(isHostedReplayToolCall).map((part) => part.toolCallId))
    return content.some((part) => isHostedReplayToolCall(part) || isHostedReplayToolResult(part, hostedCallIDs))
  })
  if (!hasHosted) return msgs
  return msgs.flatMap((msg) => {
    if (!Array.isArray(msg.content)) return [msg]
    const content = msg.content as any[]
    const hostedCallIDs = new Set(content.filter(isHostedReplayToolCall).map((part) => part.toolCallId))
    if (!content.some((part) => isHostedReplayToolCall(part) || isHostedReplayToolResult(part, hostedCallIDs))) {
      return [msg]
    }
    const rewritten = content.flatMap((part) => {
      if (isHostedReplayToolCall(part)) return []
      if (isHostedReplayToolResult(part, hostedCallIDs)) return [materializeHostedToolResult(part)]
      return [part]
    })
    if (rewritten.length === 0) return []
    return [{ ...msg, content: rewritten } as typeof msg]
  })
}

export function message(msgs: ModelMessage[], model: Provider.Model, options: Record<string, unknown>) {
  msgs = unsupportedParts(msgs, model)
  msgs = normalizeMessages(msgs, model, options)
  msgs = replayCompensation(msgs, model, options)
  if (
    (model.providerID === "anthropic" ||
      model.providerID === "google-vertex-anthropic" ||
      model.api.id.includes("anthropic") ||
      model.api.id.includes("claude") ||
      model.id.includes("anthropic") ||
      model.id.includes("claude") ||
      model.api.npm === "@ai-sdk/anthropic" ||
      model.api.npm === "@ai-sdk/alibaba") &&
    model.api.npm !== "@ai-sdk/gateway"
  ) {
    msgs = applyCaching(msgs, model)
  }

  // Remap providerOptions keys from stored providerID to expected SDK key
  const key = model.providerID === "opencode" ? "chimera" : sdkKey(model.api.npm)
  if (key && key !== model.providerID) {
    const remap = (opts: Record<string, any> | undefined) => {
      if (!opts) return opts
      if (!(model.providerID in opts)) return opts
      const result = { ...opts }
      result[key] = result[model.providerID]
      delete result[model.providerID]
      return result
    }

    type RemappablePart = { type: string; providerOptions?: Record<string, any> }
    msgs = mapCow(msgs, (msg) => {
      const providerOptions = remap(msg.providerOptions)
      if (!Array.isArray(msg.content)) {
        return providerOptions === msg.providerOptions ? msg : ({ ...msg, providerOptions } as typeof msg)
      }
      const parts = msg.content as RemappablePart[]
      const content = mapCow(parts, (part) => {
        if (part.type === "tool-approval-request" || part.type === "tool-approval-response") {
          return part
        }
        const nextPartOptions = remap(part.providerOptions)
        return nextPartOptions === part.providerOptions ? part : { ...part, providerOptions: nextPartOptions }
      })
      if (providerOptions === msg.providerOptions && content === parts) return msg
      return { ...msg, providerOptions, content } as typeof msg
    })
  }

  return msgs
}

// Sampling defaults come from the built-in data table in model-defaults.ts;
export function temperature(model: Provider.Model) {
  return model.sampling?.temperature ?? ModelDefaults.samplingDefault(model.id, "temperature")
}

export function topP(model: Provider.Model) {
  return model.sampling?.top_p ?? ModelDefaults.samplingDefault(model.id, "top_p")
}

export function topK(model: Provider.Model) {
  return model.sampling?.top_k ?? ModelDefaults.samplingDefault(model.id, "top_k")
}

// Only @ai-sdk/openai-compatible spreads unknown providerOptions keys verbatim onto the wire; strict SDKs drop or reject them.
export function samplingOptions(
  model: Provider.Model,
  sampling: { topK?: number; minP?: number; repetitionPenalty?: number },
) {
  if (model.api.npm !== "@ai-sdk/openai-compatible") return {}
  return {
    ...(sampling.topK != null ? { top_k: sampling.topK } : {}),
    ...(sampling.minP != null ? { min_p: sampling.minP } : {}),
    ...(sampling.repetitionPenalty != null ? { repetition_penalty: sampling.repetitionPenalty } : {}),
  }
}

const WIDELY_SUPPORTED_EFFORTS = ModelDefaults.WIDELY_SUPPORTED_EFFORTS
const OPENAI_EFFORTS = ModelDefaults.OPENAI_EFFORTS
const NVIDIA_KIMI_K26_EFFORTS = ModelDefaults.NVIDIA_KIMI_K26_EFFORTS

const OPENAI_NONE_EFFORT_RELEASE_DATE = ModelDefaults.OPENAI_NONE_EFFORT_RELEASE_DATE
const OPENAI_XHIGH_EFFORT_RELEASE_DATE = ModelDefaults.OPENAI_XHIGH_EFFORT_RELEASE_DATE
const GPT5_FAMILY_RE = ModelDefaults.GPT5_FAMILY_RE

// Computes the reasoning_effort tiers an OpenAI (or OpenAI-compatible upstream
// routed through it, e.g. cf-ai-gateway) model exposes. Returns null for models
// with no tunable effort knob (gpt-5-pro). Effort order: weakest to strongest.
function openaiReasoningEfforts(apiId: string, releaseDate: string): string[] | null {
  const id = apiId.toLowerCase()
  if (id === "gpt-5-pro" || id === "openai/gpt-5-pro") return null
  if (id.includes("codex")) {
    if (id.includes("5.2") || id.includes("5.3")) return [...WIDELY_SUPPORTED_EFFORTS, "xhigh"]
    return [...WIDELY_SUPPORTED_EFFORTS]
  }
  const efforts = [...WIDELY_SUPPORTED_EFFORTS]
  if (GPT5_FAMILY_RE.test(id)) efforts.unshift("minimal")
  if (releaseDate >= OPENAI_NONE_EFFORT_RELEASE_DATE) efforts.unshift("none")
  if (releaseDate >= OPENAI_XHIGH_EFFORT_RELEASE_DATE) efforts.push("xhigh")
  return efforts
}

const anthropicAdaptiveEfforts = ModelDefaults.anthropicAdaptiveEfforts

export function codexLimit(apiId: string) {
  return CodexModel.limit(apiId)
}

function codexReasoningEfforts(model: Provider.Model) {
  const capabilityID = model.capability_model_id ?? CodexModel.capabilityModelID(model.api.id)
  if (!capabilityID) return []
  return CodexModel.reasoningEfforts(capabilityID, model.reasoning_efforts)
}

function isNvidiaKimiK26(model: Provider.Model) {
  return (
    model.providerID === "nvidia" &&
    model.capabilities.reasoning &&
    model.api.npm === "@ai-sdk/openai-compatible" &&
    model.api.id.toLowerCase().includes("kimi-k2.6")
  )
}

// xAI grok effort generations are data-table driven (ModelDefaults.GROK_EFFORT_RULES).
function grokModelKey(model: Provider.Model) {
  return `${model.id} ${model.api.id}`.toLowerCase()
}

const isGrok45Family = ModelDefaults.isGrok45Family

function grokReasoningEfforts(model: Provider.Model): string[] | null {
  return ModelDefaults.grokReasoningEfforts(grokModelKey(model))
}

function grokEffortOptions(model: Provider.Model, effort: string) {
  if (model.api.npm === "@openrouter/ai-sdk-provider") {
    return { reasoning: { effort } }
  }
  return { reasoningEffort: effort }
}

function baseVariants(model: Provider.Model): Record<string, Record<string, any>> {
  // Tencent TokenHub GLM-5.2 is discovered via the /models endpoint without
  // capability metadata, so capabilities.reasoning defaults to false. It does
  // support reasoning_effort, so let it through the guard below.
  const isClaudeCompatibleModel =
    model.api.npm === "@ai-sdk/openai-compatible" &&
    model.api.id.toLowerCase().includes("claude")

  const isTencentGlm52 =
    model.providerID.includes("tencent") &&
    model.api.id.toLowerCase().includes("glm-5.2") &&
    model.api.npm === "@ai-sdk/openai-compatible"
  // Same discovery gap for custom openai-compatible proxies (e.g. aijws/grok-4.5).
  const grokEfforts = grokReasoningEfforts(model)
  const isGrokEffortModel = grokEfforts !== null
  const codexEfforts = model.backend_semantics === "codex" ? codexReasoningEfforts(model) : []
  if (!model.capabilities.reasoning && !isTencentGlm52 && !isGrokEffortModel && !isClaudeCompatibleModel && codexEfforts.length === 0) return {}
  if (codexEfforts.length > 0) {
    // Ultra is a Chimera product profile: its advertised options already carry the
    // model's highest supported effort, so transports never see a raw "ultra" effort.
    const top = CodexModel.highestReasoningEffort(codexEfforts)
    return Object.fromEntries(
      codexEfforts.map((effort) => [effort, { reasoningEffort: effort === "ultra" ? top ?? "max" : effort }]),
    )
  }

  const id = model.id.toLowerCase()
  const apiID = model.api.id.toLowerCase()
  const adaptiveEfforts = anthropicAdaptiveEfforts(model.api.id)
  if (isNvidiaKimiK26(model)) {
    return Object.fromEntries(NVIDIA_KIMI_K26_EFFORTS.map((effort) => [effort, { reasoningEffort: effort }]))
  }

  // Models with an explicit reasoning_efforts list (e.g. GLM-5.2 with
  // high/max) generate effort variants directly from that list. This covers
  // zhipuai/zai/tencent and any custom provider (e.g. dahetao) that inherits
  // reasoning_efforts via findKnownModelMetadata, replacing the former
  // TENCENT_GLM52_EFFORTS hardcode.
  if (model.reasoning_efforts?.length && model.api.npm === "@ai-sdk/openai-compatible") {
    return Object.fromEntries(model.reasoning_efforts.map((effort) => [effort, { reasoningEffort: effort }]))
  }
  if (
    ModelDefaults.matchesVariantSuppression(
      ModelDefaults.VARIANT_SUPPRESSION_RULES,
      id,
      apiID,
      Boolean(model.reasoning_efforts?.length),
    )
  )
    return {}

  if (grokEfforts) {
    return Object.fromEntries(grokEfforts.map((effort) => [effort, grokEffortOptions(model, effort)]))
  }
  if (ModelDefaults.matchesVariantSuppression(ModelDefaults.GROK_VARIANT_SUPPRESSION_RULES, id, apiID, false))
    return {}

  switch (model.api.npm) {
    case "@openrouter/ai-sdk-provider":
      if (!model.id.includes("gpt") && !model.id.includes("gemini-3") && !model.id.includes("claude")) return {}
      return Object.fromEntries(OPENAI_EFFORTS.map((effort) => [effort, { reasoning: { effort } }]))

    case "ai-gateway-provider": {
      // Cloudflare AI Gateway routes every upstream through its OpenAI-compatible
      // /v1/compat endpoint, so the body is always OAI-shaped. The gateway
      // translates `reasoning_effort` to the upstream provider's native control
      // (e.g. Anthropic thinking budgets) when needed. Variants therefore stay
      // OAI-style for all upstreams, with an extended effort set for OpenAI
      // models that support it.
      if (model.api.id.startsWith("openai/")) {
        const efforts = openaiReasoningEfforts(model.api.id, model.release_date)
        if (!efforts) return {}
        return Object.fromEntries(efforts.map((effort) => [effort, { reasoningEffort: effort }]))
      }
      return Object.fromEntries(WIDELY_SUPPORTED_EFFORTS.map((effort) => [effort, { reasoningEffort: effort }]))
    }

    case "@ai-sdk/gateway":
      if (model.id.includes("anthropic")) {
        if (adaptiveEfforts) {
          return Object.fromEntries(
            adaptiveEfforts.map((effort) => [
              effort,
              {
                thinking: {
                  type: "adaptive",
                },
                effort,
              },
            ]),
          )
        }
        return {
          high: {
            thinking: {
              type: "enabled",
              budgetTokens: 16000,
            },
          },
          max: {
            thinking: {
              type: "enabled",
              budgetTokens: 31999,
            },
          },
        }
      }
      if (model.id.includes("google")) {
        if (id.includes("2.5")) {
          return {
            high: {
              thinkingConfig: {
                includeThoughts: true,
                thinkingBudget: 16000,
              },
            },
            max: {
              thinkingConfig: {
                includeThoughts: true,
                thinkingBudget: 24576,
              },
            },
          }
        }
        return Object.fromEntries(
          ["low", "high"].map((effort) => [
            effort,
            {
              includeThoughts: true,
              thinkingLevel: effort,
            },
          ]),
        )
      }
      return Object.fromEntries(OPENAI_EFFORTS.map((effort) => [effort, { reasoningEffort: effort }]))

    case "@ai-sdk/github-copilot":
      if (model.id.includes("gemini")) {
        // currently github copilot only returns thinking
        return {}
      }
      if (model.id.includes("claude")) {
        return Object.fromEntries(WIDELY_SUPPORTED_EFFORTS.map((effort) => [effort, { reasoningEffort: effort }]))
      }
      const copilotEfforts = iife(() => {
        if (id.includes("5.1-codex-max") || id.includes("5.2") || id.includes("5.3"))
          return [...WIDELY_SUPPORTED_EFFORTS, "xhigh"]
        const arr = [...WIDELY_SUPPORTED_EFFORTS]
        if (id.includes("gpt-5") && model.release_date >= "2025-12-04") arr.push("xhigh")
        return arr
      })
      return Object.fromEntries(
        copilotEfforts.map((effort) => [
          effort,
          {
            reasoningEffort: effort,
            reasoningSummary: "auto",
            include: ["reasoning.encrypted_content"],
          },
        ]),
      )

    case "@ai-sdk/cerebras":
    // https://v5.ai-sdk.dev/providers/ai-sdk-providers/cerebras
    case "@ai-sdk/togetherai":
    // https://v5.ai-sdk.dev/providers/ai-sdk-providers/togetherai
    case "@ai-sdk/xai":
    // https://v5.ai-sdk.dev/providers/ai-sdk-providers/xai
    case "@ai-sdk/deepinfra":
    // https://v5.ai-sdk.dev/providers/ai-sdk-providers/deepinfra
    case "venice-ai-sdk-provider":
    // https://docs.venice.ai/overview/guides/reasoning-models#reasoning-effort
    case "@ai-sdk/openai-compatible":
      if (apiID.includes("north-mini-code")) {
        return Object.fromEntries(["none", "high"].map((effort) => [effort, { reasoningEffort: effort }]))
      }
      const efforts = [...WIDELY_SUPPORTED_EFFORTS]
      if (apiID.includes("deepseek-v4") || isClaudeCompatibleModel) {
        efforts.push("max")
      }
      if (model.release_date >= "2025-12-04" || GPT5_FAMILY_RE.test(apiID)) {
        efforts.push("xhigh")
      }
      return Object.fromEntries(efforts.map((effort) => [effort, { reasoningEffort: effort }]))

    case "@ai-sdk/azure":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/azure
      if (id === "o1-mini") return {}
      const azureEfforts = ["low", "medium", "high"]
      if (id.includes("gpt-5-") || id === "gpt-5") {
        azureEfforts.unshift("minimal")
      }
      return Object.fromEntries(
        azureEfforts.map((effort) => [
          effort,
          {
            reasoningEffort: effort,
            reasoningSummary: "auto",
            include: ["reasoning.encrypted_content"],
          },
        ]),
      )
    case "@ai-sdk/amazon-bedrock/mantle":
    case "@ai-sdk/openai": {
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/openai
      const efforts = openaiReasoningEfforts(model.api.id, model.release_date)
      if (!efforts) return {}
      return Object.fromEntries(
        efforts.map((effort) => [
          effort,
          {
            reasoningEffort: effort,
            reasoningSummary: "auto",
            include: ["reasoning.encrypted_content"],
          },
        ]),
      )
    }

    case "@ai-sdk/anthropic":
    // https://v5.ai-sdk.dev/providers/ai-sdk-providers/anthropic
    case "@ai-sdk/google-vertex/anthropic":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/google-vertex#anthropic-provider
      if (adaptiveEfforts) {
        let efforts = [...adaptiveEfforts]
        if (model.providerID === "github-copilot") {
          if (model.api.id.includes("opus-4.7")) {
            efforts = ["medium"]
          }
          // Efforts currently supported are: low, medium, high
          efforts = efforts.filter((v) => v !== "max" && v !== "xhigh")
        }
        return Object.fromEntries(
          efforts.map((effort) => [
            effort,
            {
              thinking: {
                type: "adaptive",
                ...(model.api.id.includes("opus-4-7") || model.api.id.includes("opus-4.7")
                  ? { display: "summarized" }
                  : {}),
              },
              effort,
            },
          ]),
        )
      }

      return {
        high: {
          thinking: {
            type: "enabled",
            budgetTokens: Math.min(16_000, Math.floor(model.limit.output / 2 - 1)),
          },
        },
        max: {
          thinking: {
            type: "enabled",
            budgetTokens: Math.min(31_999, model.limit.output - 1),
          },
        },
      }

    case "@ai-sdk/amazon-bedrock":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/amazon-bedrock
      if (adaptiveEfforts) {
        return Object.fromEntries(
          adaptiveEfforts.map((effort) => [
            effort,
            {
              reasoningConfig: {
                type: "adaptive",
                maxReasoningEffort: effort,
                ...(model.api.id.includes("opus-4-7") || model.api.id.includes("opus-4.7")
                  ? { display: "summarized" }
                  : {}),
              },
            },
          ]),
        )
      }
      // For Anthropic models on Bedrock, use reasoningConfig with budgetTokens
      if (model.api.id.includes("anthropic")) {
        return {
          high: {
            reasoningConfig: {
              type: "enabled",
              budgetTokens: 16000,
            },
          },
          max: {
            reasoningConfig: {
              type: "enabled",
              budgetTokens: 31999,
            },
          },
        }
      }

      // For Amazon Nova models, use reasoningConfig with maxReasoningEffort
      return Object.fromEntries(
        WIDELY_SUPPORTED_EFFORTS.map((effort) => [
          effort,
          {
            reasoningConfig: {
              type: "enabled",
              maxReasoningEffort: effort,
            },
          },
        ]),
      )

    case "@ai-sdk/google-vertex":
    // https://v5.ai-sdk.dev/providers/ai-sdk-providers/google-vertex
    case "@ai-sdk/google":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/google-generative-ai
      if (id.includes("2.5")) {
        return {
          high: {
            thinkingConfig: {
              includeThoughts: true,
              thinkingBudget: 16000,
            },
          },
          max: {
            thinkingConfig: {
              includeThoughts: true,
              thinkingBudget: 24576,
            },
          },
        }
      }
      let levels = ["low", "high"]
      if (id.includes("3.1")) {
        levels = ["low", "medium", "high"]
      }

      return Object.fromEntries(
        levels.map((effort) => [
          effort,
          {
            thinkingConfig: {
              includeThoughts: true,
              thinkingLevel: effort,
            },
          },
        ]),
      )

    case "@ai-sdk/mistral":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/mistral
      // https://docs.mistral.ai/capabilities/reasoning/adjustable
      if (!model.capabilities.reasoning) return {}
      // Only models in the built-in reasoning id table support adjustable reasoning
      const mistralId = model.api.id.toLowerCase()
      if (!ModelDefaults.MISTRAL_REASONING_IDS.some((id) => mistralId.includes(id))) return {}
      return {
        high: { reasoningEffort: "high" },
      }

    case "@ai-sdk/cohere":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/cohere
      return {}

    case "@ai-sdk/groq":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/groq
      const groqEffort = ["none", ...WIDELY_SUPPORTED_EFFORTS]
      return Object.fromEntries(
        groqEffort.map((effort) => [
          effort,
          {
            reasoningEffort: effort,
          },
        ]),
      )

    case "@ai-sdk/perplexity":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/perplexity
      return {}

    case "@jerome-benoit/sap-ai-provider-v2":
      if (model.api.id.includes("anthropic")) {
        if (adaptiveEfforts) {
          return Object.fromEntries(
            adaptiveEfforts.map((effort) => [
              effort,
              {
                thinking: {
                  type: "adaptive",
                },
                effort,
              },
            ]),
          )
        }
        return {
          high: {
            thinking: {
              type: "enabled",
              budgetTokens: 16000,
            },
          },
          max: {
            thinking: {
              type: "enabled",
              budgetTokens: 31999,
            },
          },
        }
      }
      if (model.api.id.includes("gemini") && id.includes("2.5")) {
        return {
          high: {
            thinkingConfig: {
              includeThoughts: true,
              thinkingBudget: 16000,
            },
          },
          max: {
            thinkingConfig: {
              includeThoughts: true,
              thinkingBudget: 24576,
            },
          },
        }
      }
      if (model.api.id.includes("gpt") || /\bo[1-9]/.test(model.api.id)) {
        return Object.fromEntries(WIDELY_SUPPORTED_EFFORTS.map((effort) => [effort, { reasoningEffort: effort }]))
      }
      return {}

    case "gitlab-ai-provider": {
      // GitLab Duo routes GPT models through reasoningEffort and Claude models
      // through adaptive thinking (upstream 7c2199d84a). family comes from
      // models.dev for static entries and is derived from the workflow ref at
      // discovery for dynamic entries; efforts come from models.dev
      // reasoning_options (normalized to reasoning_efforts) when present.
      const gitlabEfforts = model.reasoning_efforts?.length ? model.reasoning_efforts : WIDELY_SUPPORTED_EFFORTS
      if (model.family?.startsWith("gpt"))
        return Object.fromEntries(gitlabEfforts.map((effort) => [effort, { reasoningEffort: effort }]))
      if (model.family?.startsWith("claude"))
        return Object.fromEntries(
          gitlabEfforts.map((effort) => [effort, { thinking: { type: "adaptive", effort } }]),
        )
      return {}
    }
  }
  return {}
}

export function variants(model: Provider.Model): Record<string, Record<string, any>> {
  // Ultra is a Chimera product profile advertised universally: every model with
  // effort variants gains it at its highest supported effort (value copy preserves
  // each transport's shape), and models with no tunable effort advertise the pure
  // orchestration profile { ultra: {} }. The proactive multi-agent policy is
  // resolved from this advertised variant in session/llm.
  const advertised = baseVariants(model)
  const entries = Object.entries(advertised)
  if (entries.length === 0) return { ultra: {} }
  if (Object.prototype.hasOwnProperty.call(advertised, "ultra")) return advertised
  const top = CodexModel.highestReasoningEffort(entries.map(([effort]) => effort)) ?? entries[entries.length - 1][0]
  return { ...advertised, ultra: { ...advertised[top] } }
}

export function options(input: {
  model: Provider.Model
  sessionID: string
  providerOptions?: Record<string, any>
}): Record<string, any> {
  const result: Record<string, any> = {}

  if (
    input.model.api.npm === "@ai-sdk/google-vertex/anthropic" ||
    (!input.model.api.id.includes("claude") && input.model.api.npm === "@ai-sdk/anthropic")
  ) {
    result["toolStreaming"] = false
  }

  // openai and providers using openai package should set store to false by default.
  if (
    input.model.providerID === "openai" ||
    input.model.api.npm === "@ai-sdk/openai" ||
    input.model.api.npm === "@ai-sdk/github-copilot" ||
    input.model.api.npm === "@ai-sdk/amazon-bedrock/mantle"
  ) {
    result["store"] = false
  }

  if (input.model.api.npm === "@ai-sdk/azure") {
    result["store"] = false
    result["promptCacheKey"] = input.sessionID
  }

  // provider.<id>.options.store passthrough (responses wire): the defaults above
  // keep store=false; an explicit provider-level boolean overrides them, and the
  // session/llm.ts merge chain layers model.options and the variant profile on
  // top (later merges win). Only meaningful for the OpenAI responses wire.
  if (typeof input.providerOptions?.store === "boolean") {
    result["store"] = input.providerOptions.store
  }
  // W3 (responses-wire): replay_compensation is an internal policy key routed
  // through the same merge chain as store; it never reaches the wire.
  if (typeof input.providerOptions?.replay_compensation === "string") {
    result["replay_compensation"] = input.providerOptions.replay_compensation
  }
  // Parallel tool calls default on for the two OpenAI SDK npm packages. The key
  // shape is provider-specific: @ai-sdk/openai-compatible spreads unknown
  // providerOptions keys verbatim into the request body (snake_case wire name),
  // while @ai-sdk/openai reads a typed camelCase option it maps to the wire name.
  // A provider-level boolean in either spelling overrides the default; later
  // merge layers (model/agent/profile options) still win, so explicit false disables it.
  const configuredParallel = input.providerOptions?.parallel_tool_calls ?? input.providerOptions?.parallelToolCalls
  const parallelToolCalls = typeof configuredParallel === "boolean" ? configuredParallel : true
  if (input.model.api.npm === "@ai-sdk/openai-compatible") {
    result["parallel_tool_calls"] = parallelToolCalls
  }
  if (input.model.api.npm === "@ai-sdk/openai") {
    result["parallelToolCalls"] = parallelToolCalls
  }

  if (input.model.api.npm === "@openrouter/ai-sdk-provider" || input.model.api.npm === "@llmgateway/ai-sdk-provider") {
    result["usage"] = {
      include: true,
    }
    if (input.model.api.id.includes("gemini-3")) {
      result["reasoning"] = { effort: "high" }
    }
  }

  const modelId = input.model.api.id.toLowerCase()
  const protocol = input.model.capabilities.reasoning_protocol

  // Protocol-driven thinking injection. The reasoning_protocol capability
  // (inferred in normalizeCatalog or inherited via findKnownModelMetadata)
  // replaces the former providerID whitelist so custom providers that proxy
  // the same upstream model get the same thinking treatment automatically.
  switch (protocol) {
    case "vllm_chat_template":
      result["chat_template_args"] = { enable_thinking: true }
      break
    case "zhipuai_thinking":
      result["thinking"] = { type: "enabled", clear_thinking: false }
      break
    case "google_thinking_config":
      result["thinkingConfig"] = { includeThoughts: true }
      if (modelId.includes("gemini-3")) result["thinkingConfig"]["thinkingLevel"] = "high"
      break
    case "anthropic_thinking":
      result["thinking"] = {
        type: "enabled",
        budgetTokens: Math.min(16_000, Math.floor(input.model.limit.output / 2 - 1)),
      }
      break
    case "dashscope_enable_thinking":
      result["enable_thinking"] = true
      break
  }

  if (input.model.providerID === "openai" || input.providerOptions?.setCacheKey) {
    result["promptCacheKey"] = input.sessionID
  }

  // Enable thinking by default for kimi models using anthropic SDK
  if (isNvidiaKimiK26(input.model)) {
    result["reasoningEffort"] = "medium"
  }

  // grok-4.5 defaults to high effort when no variant is selected.
  // Compatible proxies (aijws) and xAI map reasoningEffort -> reasoning_effort.
  if (isGrok45Family(grokModelKey(input.model))) {
    if (input.model.api.npm === "@openrouter/ai-sdk-provider") {
      result["reasoning"] = { effort: "high" }
    } else {
      result["reasoningEffort"] = "high"
    }
  }

  if (input.model.api.id.includes("gpt-5") && !input.model.api.id.includes("gpt-5-chat")) {
    if (!input.model.api.id.includes("gpt-5-pro")) {
      result["reasoningEffort"] = "medium"
      // Only inject reasoningSummary for providers that support it natively.
      // @ai-sdk/openai-compatible proxies (e.g. LiteLLM) do not understand this
      // parameter and return "Unknown parameter: 'reasoningSummary'".
      if (
        input.model.api.npm === "@ai-sdk/openai" ||
        input.model.api.npm === "@ai-sdk/azure" ||
        input.model.api.npm === "@ai-sdk/github-copilot" ||
        input.model.api.npm === "@ai-sdk/amazon-bedrock/mantle"
      ) {
        result["reasoningSummary"] = "auto"
      }
      if (input.model.api.npm === "@ai-sdk/openai" || input.model.api.npm === "@ai-sdk/amazon-bedrock/mantle") {
        result["include"] = ["reasoning.encrypted_content"]
      }
    }

    // Generic OpenAI-compatible APIs do not necessarily support OpenAI's verbosity parameter.
    // Only enable the default for integrations known to implement it.
    if (
      input.model.api.id.includes("gpt-5.") &&
      !input.model.api.id.includes("codex") &&
      !input.model.api.id.includes("-chat") &&
      (input.model.api.npm === "@ai-sdk/openai" || input.model.api.npm === "@ai-sdk/amazon-bedrock/mantle")
    ) {
      result["textVerbosity"] = "low"
    }

    if (input.model.providerID.startsWith("opencode")) {
      result["promptCacheKey"] = input.sessionID
      result["include"] = ["reasoning.encrypted_content"]
      result["reasoningSummary"] = "auto"
    }
  }

  // Codex-semantics models of any id (gpt-6 family, codex-auto-review) also ask
  // for a reasoning summary and encrypted content; the npm allowlist still gates
  // which transports understand these parameters. Live-probed 2026-10-20: the
  // Codex backend returns summary_text plus encrypted_content on gpt-6-astra.
  if (input.model.backend_semantics === "codex") {
    if (
      (input.model.api.npm === "@ai-sdk/openai" ||
        input.model.api.npm === "@ai-sdk/azure" ||
        input.model.api.npm === "@ai-sdk/github-copilot" ||
        input.model.api.npm === "@ai-sdk/amazon-bedrock/mantle") &&
      result["reasoningSummary"] === undefined
    ) {
      result["reasoningSummary"] = "auto"
    }
    if (input.model.api.npm === "@ai-sdk/openai" || input.model.api.npm === "@ai-sdk/amazon-bedrock/mantle") {
      const include = Array.isArray(result["include"]) ? [...result["include"]] : []
      if (!include.includes("reasoning.encrypted_content")) include.push("reasoning.encrypted_content")
      result["include"] = include
    }
  }

  if (input.model.providerID === "venice") {
    result["promptCacheKey"] = input.sessionID
  }

  if (input.model.providerID === "openrouter") {
    result["prompt_cache_key"] = input.sessionID
  }
  if (input.model.api.npm === "@ai-sdk/gateway") {
    result["gateway"] = {
      caching: "auto",
    }
  }

  return result
}

export function smallOptions(model: Provider.Model) {
  const codexEffort =
    model.backend_semantics === "codex"
      ? CodexModel.smallReasoningEffort(
          model.capability_model_id ?? model.api.id,
          model.reasoning_efforts,
        )
      : undefined
  if (
    model.providerID === "openai" ||
    model.api.npm === "@ai-sdk/openai" ||
    model.api.npm === "@ai-sdk/github-copilot"
  ) {
    if (model.api.id.includes("gpt-5")) {
      if (codexEffort) return { store: false, reasoningEffort: codexEffort }
      if (model.api.id.includes("5.") || model.api.id.includes("5-mini")) {
        return { store: false, reasoningEffort: "low" }
      }
      return { store: false, reasoningEffort: "minimal" }
    }
    return { store: false }
  }
  if (codexEffort) return { reasoningEffort: codexEffort }
  if (model.providerID === "google") {
    // gemini-3 uses thinkingLevel, gemini-2.5 uses thinkingBudget
    if (model.api.id.includes("gemini-3")) {
      return { thinkingConfig: { thinkingLevel: "minimal" } }
    }
    return { thinkingConfig: { thinkingBudget: 0 } }
  }
  if (model.providerID === "openrouter" || model.providerID === "llmgateway") {
    if (model.api.id.includes("google")) {
      return { reasoning: { enabled: false } }
    }
    return { reasoningEffort: "minimal" }
  }

  if (model.providerID === "venice") {
    return { veniceParameters: { disableThinking: true } }
  }

  return {}
}

// Maps model ID prefix to provider slug used in providerOptions.
// Example: "amazon/nova-2-lite" → "bedrock"
const SLUG_OVERRIDES: Record<string, string> = {
  amazon: "bedrock",
}

// Defensive backstop: a raw "ultra" effort must never reach the wire. Ultra variants
// already store the provider-legal maximum, so resolve through the advertised profile
// first and only then fall back to the Codex maximum.
function lowerUltraEffort(model: Provider.Model, options: { [x: string]: any }) {
  if (options.reasoningEffort !== "ultra") return options
  const advertised = model.variants?.ultra?.reasoningEffort
  if (typeof advertised === "string") return { ...options, reasoningEffort: advertised }
  if (model.backend_semantics === "codex") return { ...options, reasoningEffort: "max" }
  return options
}

export function providerOptions(model: Provider.Model, options: { [x: string]: any }) {
  // replay_compensation is the internal W3 policy key routed through the merge
  // chain; strip it here so it never reaches any wire namespace.
  const { replay_compensation: _replayCompensation, ...wireOptions } = lowerUltraEffort(model, options)
  if (model.api.npm === "@ai-sdk/gateway") {
    // Gateway providerOptions are split across two namespaces:
    // - `gateway`: gateway-native routing/caching controls (order, only, byok, etc.)
    // - `<upstream slug>`: provider-specific model options (anthropic/openai/...)
    // We keep `gateway` as-is and route every other top-level option under the
    // model-derived upstream slug.
    const i = model.api.id.indexOf("/")
    const rawSlug = i > 0 ? model.api.id.slice(0, i) : undefined
    const slug = rawSlug ? (SLUG_OVERRIDES[rawSlug] ?? rawSlug) : undefined
    const gateway = wireOptions.gateway
    const rest = Object.fromEntries(Object.entries(wireOptions).filter(([k]) => k !== "gateway"))
    const has = Object.keys(rest).length > 0

    const result: Record<string, any> = {}
    if (gateway !== undefined) result.gateway = gateway

    if (has) {
      if (slug) {
        // Route model-specific options under the provider slug
        result[slug] = rest
      } else if (gateway && typeof gateway === "object" && !Array.isArray(gateway)) {
        result.gateway = { ...gateway, ...rest }
      } else {
        result.gateway = rest
      }
    }

    return result
  }

  // AI SDK packages that resolve providerOptionsName by splitting the
  // provider name on "." (e.g. "wafer.ai" -> "wafer") need the same
  // logic here so the key we write matches the key they read.
  // Other SDKs (xai, mistral, groq, cohere, etc.) use hardcoded keys
  // like "xai" or "cohere" - applying .split(".")[0] would break those.
  const usesDotSplitOptions =
    model.api.npm === "@ai-sdk/openai-compatible" ||
    model.api.npm === "@ai-sdk/openai" ||
    model.api.npm === "@ai-sdk/anthropic"
  const key = sdkKey(model.api.npm) ?? (usesDotSplitOptions ? model.providerID.split(".")[0] : model.providerID)
  // @ai-sdk/azure delegates to OpenAIChatLanguageModel which reads from
  // providerOptions["openai"], but OpenAIResponsesLanguageModel checks
  // "azure" first. Pass both so model options work on either code path.
  if (model.api.npm === "@ai-sdk/azure") {
    return { openai: wireOptions, azure: wireOptions }
  }
  return { [key]: wireOptions }
}

export function maxOutputTokens(model: Provider.Model): number {
  return Math.min(model.limit.output, OUTPUT_TOKEN_MAX) || OUTPUT_TOKEN_MAX
}

export function schema(model: Provider.Model, schema: JSONSchema.BaseSchema | JSONSchema7): JSONSchema7 {
  /*
  if (["openai", "azure"].includes(providerID)) {
    if (schema.type === "object" && schema.properties) {
      for (const [key, value] of Object.entries(schema.properties)) {
        if (schema.required?.includes(key)) continue
        schema.properties[key] = {
          anyOf: [
            value as JSONSchema.JSONSchema,
            {
              type: "null",
            },
          ],
        }
      }
    }
  }
  */

  if (model.providerID === "moonshotai" || model.api.id.toLowerCase().includes("kimi")) {
    const sanitizeMoonshot = (obj: unknown): unknown => {
      if (obj === null || typeof obj !== "object") return obj
      if (Array.isArray(obj)) return obj.map(sanitizeMoonshot)
      // Moonshot expands $ref before validation and rejects sibling keywords like description on the same node.
      if ("$ref" in obj && typeof obj.$ref === "string") return { $ref: obj.$ref }
      const result = Object.fromEntries(Object.entries(obj).map(([key, value]) => [key, sanitizeMoonshot(value)]))
      // MFJS does not support tuple-style `items` arrays; it requires one schema object for all array items.
      if (Array.isArray(result.items)) result.items = result.items[0] ?? {}
      return result
    }

    schema = sanitizeMoonshot(schema) as JSONSchema.BaseSchema | JSONSchema7
  }

  // Convert integer enums to string enums for Google/Gemini
  if (model.providerID === "google" || model.api.id.includes("gemini")) {
    const isPlainObject = (node: unknown): node is Record<string, any> =>
      typeof node === "object" && node !== null && !Array.isArray(node)
    const hasCombiner = (node: unknown) =>
      isPlainObject(node) && (Array.isArray(node.anyOf) || Array.isArray(node.oneOf) || Array.isArray(node.allOf))
    const hasSchemaIntent = (node: unknown) => {
      if (!isPlainObject(node)) return false
      if (hasCombiner(node)) return true
      return [
        "type",
        "properties",
        "items",
        "prefixItems",
        "enum",
        "const",
        "$ref",
        "additionalProperties",
        "patternProperties",
        "required",
        "not",
        "if",
        "then",
        "else",
      ].some((key) => key in node)
    }

    const sanitizeGemini = (obj: any): any => {
      if (obj === null || typeof obj !== "object") {
        return obj
      }

      if (Array.isArray(obj)) {
        return obj.map(sanitizeGemini)
      }

      const result: any = {}
      for (const [key, value] of Object.entries(obj)) {
        if (key === "enum" && Array.isArray(value)) {
          // Convert all enum values to strings
          result[key] = value.map((v) => String(v))
          // If we have integer type with enum, change type to string
          if (result.type === "integer" || result.type === "number") {
            result.type = "string"
          }
        } else if (typeof value === "object" && value !== null) {
          result[key] = sanitizeGemini(value)
        } else {
          result[key] = value
        }
      }

      // Filter required array to only include fields that exist in properties
      if (result.type === "object" && result.properties && Array.isArray(result.required)) {
        result.required = result.required.filter((field: any) => field in result.properties)
      }

      if (result.type === "array" && !hasCombiner(result)) {
        if (result.items == null) {
          result.items = {}
        }
        // Ensure items has a type only when it's still schema-empty.
        if (isPlainObject(result.items) && !hasSchemaIntent(result.items)) {
          result.items.type = "string"
        }
      }

      // Remove properties/required from non-object types (Gemini rejects these)
      if (result.type && result.type !== "object" && !hasCombiner(result)) {
        delete result.properties
        delete result.required
      }

      return result
    }

    schema = sanitizeGemini(schema)
  }

  return schema as JSONSchema7
}

export * as ProviderTransform from "./transform"
