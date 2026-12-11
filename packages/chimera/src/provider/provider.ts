import os from "os"
import fuzzysort from "fuzzysort"
import { Config } from "@/config/config"
import { mapValues, mergeDeep, omit, pickBy, sortBy } from "remeda"
import { NoSuchModelError } from "ai"
import * as Log from "@opencode-ai/core/util/log"
import { Npm } from "@opencode-ai/core/npm"
import { Hash } from "@opencode-ai/core/util/hash"
import { Plugin } from "../plugin"
import { type LanguageModelV3 } from "@ai-sdk/provider"
import * as ModelsDev from "./models"
import { Auth } from "../auth"
import { Env } from "../env"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { Flag } from "@opencode-ai/core/flag/flag"
import { zod } from "@/util/effect-zod"
import { namedSchemaError } from "@/util/named-schema-error"
import { iife } from "@/util/iife"
import { Global } from "@opencode-ai/core/global"
import path from "path"
import { pathToFileURL } from "url"
import * as fs from "fs"
import { Effect, Layer, Context, Schema, Types, Option, Semaphore } from "effect"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { isRecord } from "@/util/record"
import { optionalOmitUndefined, PositiveInt, withStatics } from "@/util/schema"

import * as ProviderTransform from "./transform"
import { ModelID, ProviderID } from "./schema"
import { CodexModel } from "./codex-model"
import { ModelDefaults } from "./model-defaults"
import { ResponsesTransport } from "./responses-transport"
import { HttpLimit, type HttpLimitOptions } from "./http-limit"
import { ConfigDelegation } from "@/config/delegation"
import { NativeTransport, type ConfigureTlsProfile } from "./sdk/native-transport"
import { NativeTransportGating } from "./sdk/native-transport/gating"
import { CAPABILITY } from "./sdk/native-transport/layout"
import {
  bindingFromTransportIdentity,
  inspectRemoteCompactionRequest,
  rewriteRemoteCompactionRequest,
} from "@/session/remote-compaction-codec"
import { ResponseMetadata } from "./response-metadata"
import { wrapSSE } from "./sse"

const log = Log.create({ service: "provider" })
// One warning per distinct gate conflict per process (limit / config), so a
// conflicting wrapper does not spam the log on every request.
const httpGateConflictWarned = new Set<string>()
const KIMI_FOR_CODING_ID = "kimi-for-coding"
const KIMI_FOR_CODING_NAME = "kimi-for-coding（Kimi-K2.7）"
const KIMI_FOR_CODING_FAST_ID = "kimi-for-coding-fast"
const KIMI_FOR_CODING_FAST_NAME = "kimi-for-coding-fast"
const K3_ID = "k3"
const K3_NAME = "k3"
const MODEL_DISCOVERY_TIMEOUT = 5_000
// Same value as the global headerTimeout default applied in resolveSDK. Kept
// as a provider-level option (as upstream does) so the OpenAI default stays
// visible in openai.options and config-overridable.
const OPENAI_HEADER_TIMEOUT_DEFAULT = 300_000

function shouldUseCopilotResponsesApi(modelID: string): boolean {
  const match = /^gpt-(\d+)/.exec(modelID)
  if (!match) return false
  return Number(match[1]) >= 5 && !modelID.startsWith("gpt-5-mini")
}

// wrapSSE lives in ./sse (verbatim move); re-exported so Provider.wrapSSE
// remains part of the public namespace and resolveSDK keeps calling it.
export { wrapSSE }

// W6 (responses-wire): relays may emit the standard OpenAI Responses
// "response.reasoning_text.delta"/".done" events. @ai-sdk/openai 3.0.88 has
// no mapping for them — they hit the unknown_chunk schema fallback and are
// silently dropped (3.0.88 dist/index.js:4283-4287). The SDK does decode
// "response.reasoning_summary_text.delta" (3.0.88 dist/index.js:4258-4263,
// 6734-6744), so the delta rename surfaces relay reasoning text as reasoning
// parts; the ".done" rename keeps the frame inside the known event family and
// it is then safely ignored like any unknown chunk. The summary event schema
// requires "summary_index", which the standard reasoning_text payload does not
// carry, so a valid JSON payload without it gets summary_index copied from
// content_index (or 0). Malformed frames fall back to the string rename and
// pass through without throwing (F11).
const RELAY_REASONING_EVENT_REWRITES: ReadonlyArray<readonly [string, string]> = [
  ["response.reasoning_text.delta", "response.reasoning_summary_text.delta"],
  ["response.reasoning_text.done", "response.reasoning_summary_text.done"],
]

function injectReasoningSummaryIndex(frame: string) {
  const lines = frame.split("\n")
  let changed = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.startsWith("data:")) continue
    const raw = line.slice(5).trimStart()
    if (!raw.includes('"response.reasoning_text.')) continue
    try {
      const payload = JSON.parse(raw)
      if (typeof payload !== "object" || payload === null) continue
      if (payload.summary_index !== undefined) continue
      payload.summary_index = typeof payload.content_index === "number" ? payload.content_index : 0
      lines[i] = "data: " + JSON.stringify(payload)
      changed = true
    } catch {
      // Malformed relay frame: keep the original data payload; string rename still applies.
    }
  }
  return changed ? lines.join("\n") : frame
}

function rewriteRelayReasoningFrame(frame: string) {
  if (!frame.includes("response.reasoning_text.")) return frame
  let rewritten = injectReasoningSummaryIndex(frame)
  for (const [from, to] of RELAY_REASONING_EVENT_REWRITES) {
    rewritten = rewritten.replaceAll(from, to)
  }
  return rewritten
}

export function rewriteRelayReasoningEvents(res: Response): Response {
  if (!res.body) return res
  if (!res.headers.get("content-type")?.includes("text/event-stream")) return res

  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ""
  const body = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true })
        // Only rewrite complete SSE frames so an event name split across
        // chunk boundaries can never escape the rename.
        let index = buffer.indexOf("\n\n")
        while (index >= 0) {
          const frame = buffer.slice(0, index + 2)
          buffer = buffer.slice(index + 2)
          controller.enqueue(encoder.encode(rewriteRelayReasoningFrame(frame)))
          index = buffer.indexOf("\n\n")
        }
      },
      flush(controller) {
        buffer += decoder.decode()
        if (buffer) controller.enqueue(encoder.encode(rewriteRelayReasoningFrame(buffer)))
      },
    }),
  )

  return ResponseMetadata.carry(res, new Response(body, { headers: new Headers(res.headers), status: res.status, statusText: res.statusText }))
}

function shouldRewriteRelayReasoningEvents(model: Model, wireAPI: string | undefined) {
  return wireAPI === "responses" && model.providerID !== "openai"
}

/** Normalize experimental.http_scheduler (snake_case) into HttpLimitOptions.
 *  CFS is the default even when the section is absent; raw.mode only overrides
 *  explicitly ("fifo" is the documented downgrade). */
function schedulerOptionsFromConfig(
  raw: NonNullable<Config.Info["experimental"]>["http_scheduler"],
): HttpLimitOptions {
  return {
    mode: raw?.mode ?? "cfs",
    defaultWeight: raw?.default_weight,
    weights: raw?.weights,
    admissionGranularityMs: raw?.admission_granularity_ms,
    wakeupCreditMs: raw?.wakeup_credit_ms,
    maxDebtMs: raw?.max_debt_ms,
    tickMs: raw?.tick_ms,
    maxQueueLength: raw?.max_queue_length,
    maxQueueBytes: raw?.max_queue_bytes,
    perFlowQueueBytes: raw?.per_flow_queue_bytes,
    queueWaitTimeoutMs: raw?.queue_wait_timeout_ms,
    permitLeaseMs: raw?.permit_lease_ms,
    flowRetentionMs: raw?.flow_retention_ms,
  }
}

type BundledSDK = {
  languageModel(modelId: string): LanguageModelV3
  responses?(modelId: string): LanguageModelV3
  chat?(modelId: string): LanguageModelV3
  chatModel?(modelId: string): LanguageModelV3
}

const BUNDLED_PROVIDERS: Record<string, () => Promise<(opts: any) => BundledSDK>> = {
  "@ai-sdk/amazon-bedrock": () => import("@ai-sdk/amazon-bedrock").then((m) => m.createAmazonBedrock),
  "@ai-sdk/amazon-bedrock/mantle": () => import("@ai-sdk/amazon-bedrock/mantle").then((m) => m.createBedrockMantle),
  "@ai-sdk/anthropic": () => import("@ai-sdk/anthropic").then((m) => m.createAnthropic),
  "@ai-sdk/azure": () => import("@ai-sdk/azure").then((m) => m.createAzure),
  "@ai-sdk/google": () => import("@ai-sdk/google").then((m) => m.createGoogleGenerativeAI),
  "@ai-sdk/google-vertex": () => import("@ai-sdk/google-vertex").then((m) => m.createVertex),
  "@ai-sdk/google-vertex/anthropic": () =>
    import("@ai-sdk/google-vertex/anthropic").then((m) => m.createVertexAnthropic),
  "@ai-sdk/openai": () => import("@ai-sdk/openai").then((m) => m.createOpenAI),
  "@ai-sdk/openai-compatible": () => import("@ai-sdk/openai-compatible").then((m) => m.createOpenAICompatible),
  "@openrouter/ai-sdk-provider": () => import("@openrouter/ai-sdk-provider").then((m) => m.createOpenRouter),
  "@ai-sdk/xai": () => import("@ai-sdk/xai").then((m) => m.createXai),
  "@ai-sdk/mistral": () => import("@ai-sdk/mistral").then((m) => m.createMistral),
  "@ai-sdk/groq": () => import("@ai-sdk/groq").then((m) => m.createGroq),
  "@ai-sdk/deepinfra": () => import("@ai-sdk/deepinfra").then((m) => m.createDeepInfra),
  "@ai-sdk/cerebras": () => import("@ai-sdk/cerebras").then((m) => m.createCerebras),
  "@ai-sdk/cohere": () => import("@ai-sdk/cohere").then((m) => m.createCohere),
  "@ai-sdk/gateway": () => import("@ai-sdk/gateway").then((m) => m.createGateway),
  "@ai-sdk/togetherai": () => import("@ai-sdk/togetherai").then((m) => m.createTogetherAI),
  "@ai-sdk/perplexity": () => import("@ai-sdk/perplexity").then((m) => m.createPerplexity),
  "@ai-sdk/vercel": () => import("@ai-sdk/vercel").then((m) => m.createVercel),
  "@ai-sdk/alibaba": () => import("@ai-sdk/alibaba").then((m) => m.createAlibaba),
  "gitlab-ai-provider": () => import("gitlab-ai-provider").then((m) => m.createGitLab),
  "@ai-sdk/github-copilot": () => import("./sdk/copilot/copilot-provider").then((m) => m.createOpenaiCompatible),
  "venice-ai-sdk-provider": () => import("venice-ai-sdk-provider").then((m) => m.createVenice),
}

type CustomModelLoader = (sdk: any, modelID: string, options?: Record<string, any>, model?: Model) => Promise<any>
type CustomVarsLoader = (options: Record<string, any>) => Record<string, string>
type CustomDiscoverModels = () => Promise<Record<string, Model>>
type CustomLoader = (provider: Info) => Effect.Effect<{
  autoload: boolean
  getModel?: CustomModelLoader
  vars?: CustomVarsLoader
  options?: Record<string, any>
  discoverModels?: CustomDiscoverModels
}>

type CustomDep = {
  auth: (id: string) => Effect.Effect<Auth.Info | undefined>
  config: () => Effect.Effect<Config.Info>
  env: () => Effect.Effect<Record<string, string | undefined>>
  get: (key: string) => Effect.Effect<string | undefined>
}

function useLanguageModel(sdk: any) {
  return sdk.responses === undefined && sdk.chat === undefined
}

function nonEmptyString(value: unknown) {
  if (typeof value !== "string") return
  const trimmed = value.trim()
  if (!trimmed) return
  return trimmed
}

function normalizeHeaders(...values: unknown[]) {
  const headers = new Map<string, [string, string]>()
  for (const value of values) {
    if (!value) continue
    if (value instanceof Headers) {
      value.forEach((header, name) => headers.set(name.toLowerCase(), [name, header]))
      continue
    }
    for (const [name, header] of Object.entries(value as Record<string, string>))
      headers.set(name.toLowerCase(), [name, header])
  }
  return Object.fromEntries(headers.values())
}

function defaultProviderNpm(wireAPI: "chat" | "responses" | undefined) {
  return wireAPI === "responses" ? "@ai-sdk/openai" : "@ai-sdk/openai-compatible"
}

function supportsOpenAICompatibleModelDiscovery(npm: string) {
  return npm === "@ai-sdk/openai" || npm === "@ai-sdk/openai-compatible"
}
function cleanOpenAICompatibleBaseURL(value: unknown) {
  const trimmed = nonEmptyString(value)?.replace(/\/+$/, "")
  if (!trimmed) return
  try {
    const url = new URL(trimmed)
    if (url.protocol !== "http:" && url.protocol !== "https:") return
    return url.toString().replace(/\/+$/, "")
  } catch {
    return
  }
}

function openAICompatibleModelBaseURLCandidates(value: unknown) {
  const baseURL = cleanOpenAICompatibleBaseURL(value)
  if (!baseURL) return []
  const candidates = [baseURL]
  if (!new URL(baseURL).pathname.replace(/\/+$/, "").endsWith("/v1")) candidates.push(`${baseURL}/v1`)
  return Array.from(new Set(candidates))
}

function parseOpenAICompatibleModelIDs(value: unknown) {
  const source = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.data)
      ? value.data
      : isRecord(value) && Array.isArray(value.models)
        ? value.models
        : []
  return Array.from(
    new Set(
      source.flatMap((item) => {
        if (typeof item === "string") return [item.trim()]
        if (!isRecord(item)) return []
        const id = item.id
        if (typeof id === "string") return [id.trim()]
        const model = item.model
        if (typeof model === "string") return [model.trim()]
        const name = item.name
        if (typeof name === "string") return [name.trim()]
        return []
      }),
    ),
  ).filter(Boolean)
}

const TENCENT_TOKENHUB_NON_CODING_MODEL_PATTERNS = [
  /(?:^|[-_/])(?:bge|e5|gte|jina|mt|asr|tts|ocr)(?:[-_/]|$)/,
  /embed|embedding|rerank|re-rank|reranker/,
  /whisper|speech|audio|voice|translate|translation/,
  /(?:^|[-_/])image(?:[-_/]|$)|image-generation|text-to-image|stable-diffusion|sdxl|flux|kolors|sora|veo|wan/,
  /moderation|safety|guard/,
]

const TENCENT_TOKENHUB_CODING_MODEL_PATTERNS = [
  /glm|deepseek|qwen|kimi|hunyuan|gpt|claude|gemini|minimax|mistral|llama|doubao|ernie|baichuan/,
  /coder|coding|code-latest|tc-code/,
]

function isTencentTokenHubCodingModel(modelID: string) {
  const normalized = modelID.toLowerCase()
  if (TENCENT_TOKENHUB_NON_CODING_MODEL_PATTERNS.some((pattern) => pattern.test(normalized))) return false
  return TENCENT_TOKENHUB_CODING_MODEL_PATTERNS.some((pattern) => pattern.test(normalized))
}

function filterDiscoveredOpenAICompatibleModels(providerID: ProviderID, models: string[]) {
  if (providerID !== ProviderID.make("tencent-tokenhub")) return models
  return models.filter(isTencentTokenHubCodingModel)
}

async function discoverOpenAICompatibleModelIDs(input: { baseURL: string; apiKey?: string }) {
  for (const baseURL of openAICompatibleModelBaseURLCandidates(input.baseURL)) {
    const response = await fetch(`${baseURL.replace(/\/+$/, "")}/models`, {
      headers: {
        Accept: "application/json",
        ...(input.apiKey ? { Authorization: `Bearer ${input.apiKey}` } : {}),
      },
      signal: AbortSignal.timeout(MODEL_DISCOVERY_TIMEOUT),
    }).catch((error) => {
      log.debug("openai-compatible model discovery request failed", {
        baseURL,
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    })
    if (!response?.ok) continue
    const models = parseOpenAICompatibleModelIDs(await response.json().catch(() => undefined))
    if (models.length > 0) return { baseURL, models }
  }
}

function selectAzureLanguageModel(sdk: any, modelID: string, useChat: boolean) {
  if (useChat && sdk.chat) return sdk.chat(modelID)
  if (sdk.responses) return sdk.responses(modelID)
  if (sdk.messages) return sdk.messages(modelID)
  if (sdk.chat) return sdk.chat(modelID)
  return sdk.languageModel(modelID)
}

function selectBedrockMantleLanguageModel(sdk: BundledSDK, modelID: string) {
  if (modelID === "openai.gpt-oss-safeguard-20b" || modelID === "openai.gpt-oss-safeguard-120b")
    return sdk.chat?.(modelID) ?? sdk.languageModel(modelID)
  return sdk.responses?.(modelID) ?? sdk.languageModel(modelID)
}

function custom(dep: CustomDep): Record<string, CustomLoader> {
  return {
    anthropic: () =>
      Effect.succeed({
        autoload: false,
        options: {
          headers: {
            "anthropic-beta": "interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14",
          },
        },
      }),
    opencode: Effect.fnUntraced(function* (input: Info) {
      const env = yield* dep.env()
      const hasKey = iife(() => {
        if (input.env.some((item) => env[item])) return true
        return false
      })
      const cfg = yield* dep.config()
      const ok =
        hasKey || Boolean(yield* dep.auth(input.id)) || Boolean(cfg.provider?.["opencode"]?.options?.apiKey)

      if (!ok) {
        for (const [key, value] of Object.entries(input.models)) {
          if (value.cost.input === 0) continue
          delete input.models[key]
        }
      }

      if (cfg.free_models === false) {
        for (const [key, value] of Object.entries(input.models)) {
          if (value.cost.input !== 0) continue
          delete input.models[key]
        }
      }

      return {
        autoload: Object.keys(input.models).length > 0,
        options: ok ? {} : { apiKey: "public" },
      }
    }),
    openai: () =>
      Effect.succeed({
        autoload: false,
        async getModel(sdk: any, modelID: string, _options?: Record<string, any>) {
          return sdk.responses(modelID)
        },
        options: { headerTimeout: OPENAI_HEADER_TIMEOUT_DEFAULT },
      }),
    xai: () =>
      Effect.succeed({
        autoload: false,
        async getModel(sdk: any, modelID: string, _options?: Record<string, any>) {
          return sdk.responses(modelID)
        },
        options: {},
      }),
    "github-copilot": () =>
      Effect.succeed({
        autoload: false,
        async getModel(sdk: any, modelID: string, _options?: Record<string, any>, model?: Model) {
          if (useLanguageModel(sdk)) return sdk.languageModel(modelID)
          if (model && "endpoint" in model.api) {
            if (model.api.endpoint === "responses" && sdk.responses) return sdk.responses(modelID)
            if (model.api.endpoint === "chat" && sdk.chat) return sdk.chat(modelID)
          }
          return shouldUseCopilotResponsesApi(modelID) ? sdk.responses(modelID) : sdk.chat(modelID)
        },
        options: {},
      }),
    azure: Effect.fnUntraced(function* (provider: Info) {
      const env = yield* dep.env()
      const auth = yield* dep.auth(provider.id)
      const resource = iife(() => {
        return [
          provider.options?.resourceName,
          auth?.type === "api" ? auth.metadata?.resourceName : undefined,
          env["AZURE_RESOURCE_NAME"],
        ].find((name) => typeof name === "string" && name.trim() !== "")
      })

      if (!resource && !provider.options?.baseURL) {
        return {
          autoload: false,
          async getModel() {
            throw new Error(
              "AZURE_RESOURCE_NAME is missing, set it using env var or reconnecting the azure provider and setting it",
            )
          },
        }
      }

      return {
        autoload: false,
        async getModel(sdk: any, modelID: string, options?: Record<string, any>) {
          return selectAzureLanguageModel(sdk, modelID, Boolean(options?.["useCompletionUrls"]))
        },
        options: {
          resourceName: resource,
        },
        vars(_options): Record<string, string> {
          if (resource) {
            return {
              AZURE_RESOURCE_NAME: resource,
            }
          }
          return {}
        },
      }
    }),
    "azure-cognitive-services": Effect.fnUntraced(function* () {
      const resourceName = yield* dep.get("AZURE_COGNITIVE_SERVICES_RESOURCE_NAME")
      return {
        autoload: false,
        async getModel(sdk: any, modelID: string, options?: Record<string, any>) {
          return selectAzureLanguageModel(sdk, modelID, Boolean(options?.["useCompletionUrls"]))
        },
        options: {
          baseURL: resourceName ? `https://${resourceName}.cognitiveservices.azure.com/openai` : undefined,
        },
      }
    }),
    "amazon-bedrock": Effect.fnUntraced(function* () {
      const providerConfig = (yield* dep.config()).provider?.["amazon-bedrock"]
      const auth = yield* dep.auth("amazon-bedrock")
      const env = yield* dep.env()

      // Region precedence: 1) config file, 2) env var, 3) default
      const configRegion = providerConfig?.options?.region
      const envRegion = env["AWS_REGION"]
      const defaultRegion = configRegion ?? envRegion ?? "us-east-1"

      // Profile: config file takes precedence over env var
      const configProfile = providerConfig?.options?.profile
      const envProfile = env["AWS_PROFILE"]
      const profile = configProfile ?? envProfile

      const awsAccessKeyId = env["AWS_ACCESS_KEY_ID"]

      // TODO: Using process.env directly because Env.set only updates a process.env shallow copy,
      // until the scope of the Env API is clarified (test only or runtime?)
      const awsBearerToken = iife(() => {
        const envToken = process.env.AWS_BEARER_TOKEN_BEDROCK
        if (envToken) return envToken
        if (auth?.type === "api") {
          process.env.AWS_BEARER_TOKEN_BEDROCK = auth.key
          return auth.key
        }
        return undefined
      })

      const awsWebIdentityTokenFile = env["AWS_WEB_IDENTITY_TOKEN_FILE"]

      const containerCreds = Boolean(
        process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI || process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI,
      )

      if (!profile && !awsAccessKeyId && !awsBearerToken && !awsWebIdentityTokenFile && !containerCreds)
        return { autoload: false }

      const { fromNodeProviderChain } = yield* Effect.promise(() => import("@aws-sdk/credential-providers"))

      const providerOptions: Record<string, any> = {
        region: defaultRegion,
      }

      // Only use credential chain if no bearer token exists
      // Bearer token takes precedence over credential chain (profiles, access keys, IAM roles, web identity tokens)
      if (!awsBearerToken) {
        // Build credential provider options (only pass profile if specified)
        const credentialProviderOptions = profile ? { profile } : {}

        providerOptions.credentialProvider = fromNodeProviderChain(credentialProviderOptions)
      }

      // Add custom endpoint if specified (endpoint takes precedence over baseURL)
      const endpoint = providerConfig?.options?.endpoint ?? providerConfig?.options?.baseURL
      if (endpoint) {
        providerOptions.baseURL = endpoint
      }

      return {
        autoload: true,
        options: providerOptions,
        async getModel(sdk: any, modelID: string, options?: Record<string, any>, model?: Model) {
          if (model?.api.npm === "@ai-sdk/amazon-bedrock/mantle") return selectBedrockMantleLanguageModel(sdk, modelID)

          // Skip region prefixing if model already has a cross-region inference profile prefix
          // Models from models.dev may already include prefixes like us., eu., global., etc.
          if (modelID.startsWith("arn:")) {
            return sdk.languageModel(modelID)
          }

          const crossRegionPrefixes = ["global.", "us.", "eu.", "jp.", "apac.", "au."]
          if (crossRegionPrefixes.some((prefix) => modelID.startsWith(prefix))) {
            return sdk.languageModel(modelID)
          }

          // Region resolution precedence (highest to lowest):
          // 1. options.region from chimera.json provider config
          // 2. defaultRegion from AWS_REGION environment variable
          // 3. Default "us-east-1" (baked into defaultRegion)
          const region = options?.region ?? defaultRegion

          let regionPrefix = region.split("-")[0]

          switch (regionPrefix) {
            case "us": {
              const modelRequiresPrefix = [
                "nova-micro",
                "nova-lite",
                "nova-pro",
                "nova-premier",
                "nova-2",
                "claude",
                "deepseek.r1",
              ].some((m) => modelID.includes(m))
              const isGovCloud = region.startsWith("us-gov")
              if (modelRequiresPrefix && !isGovCloud) {
                modelID = `${regionPrefix}.${modelID}`
              }
              break
            }
            case "eu": {
              const regionRequiresPrefix = [
                "eu-west-1",
                "eu-west-2",
                "eu-west-3",
                "eu-north-1",
                "eu-central-1",
                "eu-south-1",
                "eu-south-2",
              ].some((r) => region.includes(r))
              const modelRequiresPrefix = ["claude", "nova-lite", "nova-micro", "llama3", "pixtral"].some((m) =>
                modelID.includes(m),
              )
              if (regionRequiresPrefix && modelRequiresPrefix) {
                modelID = `${regionPrefix}.${modelID}`
              }
              break
            }
            case "ap": {
              const isAustraliaRegion = ["ap-southeast-2", "ap-southeast-4"].includes(region)
              const isTokyoRegion = region === "ap-northeast-1"
              if (
                isAustraliaRegion &&
                ["anthropic.claude-sonnet-4-5", "anthropic.claude-haiku"].some((m) => modelID.includes(m))
              ) {
                regionPrefix = "au"
                modelID = `${regionPrefix}.${modelID}`
              } else if (isTokyoRegion) {
                // Tokyo region uses jp. prefix for cross-region inference
                const modelRequiresPrefix = ["claude", "nova-lite", "nova-micro", "nova-pro"].some((m) =>
                  modelID.includes(m),
                )
                if (modelRequiresPrefix) {
                  regionPrefix = "jp"
                  modelID = `${regionPrefix}.${modelID}`
                }
              } else {
                // Other APAC regions use apac. prefix
                const modelRequiresPrefix = ["claude", "nova-lite", "nova-micro", "nova-pro"].some((m) =>
                  modelID.includes(m),
                )
                if (modelRequiresPrefix) {
                  regionPrefix = "apac"
                  modelID = `${regionPrefix}.${modelID}`
                }
              }
              break
            }
          }

          return sdk.languageModel(modelID)
        },
      }
    }),
    llmgateway: () =>
      Effect.succeed({
        autoload: false,
        options: {
          headers: {
            "HTTP-Referer": "https://coding-chimera.github.io/chimera/",
            "X-Title": "chimera",
            "X-Source": "chimera",
          },
        },
      }),
    openrouter: () =>
      Effect.succeed({
        autoload: false,
        options: {
          headers: {
            "HTTP-Referer": "https://coding-chimera.github.io/chimera/",
            "X-Title": "chimera",
          },
        },
      }),
    nvidia: () =>
      Effect.succeed({
        autoload: false,
        options: {
          headers: {
            "HTTP-Referer": "https://coding-chimera.github.io/chimera/",
            "X-Title": "chimera",
          },
        },
      }),
    vercel: () =>
      Effect.succeed({
        autoload: false,
        options: {
          headers: {
            "http-referer": "https://coding-chimera.github.io/chimera/",
            "x-title": "chimera",
          },
        },
      }),
    "google-vertex": Effect.fnUntraced(function* (provider: Info) {
      const env = yield* dep.env()
      const project =
        provider.options?.project ?? env["GOOGLE_CLOUD_PROJECT"] ?? env["GCP_PROJECT"] ?? env["GCLOUD_PROJECT"]

      const location = String(
        provider.options?.location ??
          env["GOOGLE_VERTEX_LOCATION"] ??
          env["GOOGLE_CLOUD_LOCATION"] ??
          env["VERTEX_LOCATION"] ??
          "us-central1",
      )

      const autoload = Boolean(project)
      if (!autoload) return { autoload: false }
      return {
        autoload: true,
        vars(_options: Record<string, any>) {
          const endpoint = location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`
          return {
            ...(project && { GOOGLE_VERTEX_PROJECT: project }),
            GOOGLE_VERTEX_LOCATION: location,
            GOOGLE_VERTEX_ENDPOINT: endpoint,
          }
        },
        options: {
          project,
          location,
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const { GoogleAuth } = await import("google-auth-library")
            const auth = new GoogleAuth()
            const client = await auth.getApplicationDefault()
            const token = await client.credential.getAccessToken()

            const headers = new Headers(init?.headers)
            headers.set("Authorization", `Bearer ${token.token}`)

            return fetch(input, { ...init, headers })
          },
        },
        async getModel(sdk: any, modelID: string) {
          const id = String(modelID).trim()
          return sdk.languageModel(id)
        },
      }
    }),
    "google-vertex-anthropic": Effect.fnUntraced(function* () {
      const env = yield* dep.env()
      const project = env["GOOGLE_CLOUD_PROJECT"] ?? env["GCP_PROJECT"] ?? env["GCLOUD_PROJECT"]
      const location = env["GOOGLE_CLOUD_LOCATION"] ?? env["VERTEX_LOCATION"] ?? "global"
      const autoload = Boolean(project)
      if (!autoload) return { autoload: false }
      return {
        autoload: true,
        options: {
          project,
          location,
        },
        async getModel(sdk: any, modelID) {
          const id = String(modelID).trim()
          return sdk.languageModel(id)
        },
      }
    }),
    "sap-ai-core": Effect.fnUntraced(function* () {
      const auth = yield* dep.auth("sap-ai-core")
      // TODO: Using process.env directly because Env.set only updates a shallow copy (not process.env),
      // until the scope of the Env API is clarified (test only or runtime?)
      const envServiceKey = iife(() => {
        const envAICoreServiceKey = process.env.AICORE_SERVICE_KEY
        if (envAICoreServiceKey) return envAICoreServiceKey
        if (auth?.type === "api") {
          process.env.AICORE_SERVICE_KEY = auth.key
          return auth.key
        }
        return undefined
      })
      const deploymentId = process.env.AICORE_DEPLOYMENT_ID
      const resourceGroup = process.env.AICORE_RESOURCE_GROUP

      return {
        autoload: !!envServiceKey,
        options: envServiceKey ? { deploymentId, resourceGroup } : {},
        async getModel(sdk: any, modelID: string) {
          return sdk(modelID)
        },
      }
    }),
    zenmux: () =>
      Effect.succeed({
        autoload: false,
        options: {
          headers: {
            "HTTP-Referer": "https://coding-chimera.github.io/chimera/",
            "X-Title": "chimera",
          },
        },
      }),
    gitlab: Effect.fnUntraced(function* (input: Info) {
      const {
        VERSION: GITLAB_PROVIDER_VERSION,
        isWorkflowModel,
        discoverWorkflowModels,
      } = yield* Effect.promise(() => import("gitlab-ai-provider"))

      const instanceUrl = (yield* dep.get("GITLAB_INSTANCE_URL")) || "https://gitlab.com"

      const auth = yield* dep.auth(input.id)
      const apiKey = yield* Effect.sync(() => {
        if (auth?.type === "oauth") return auth.access
        if (auth?.type === "api") return auth.key
        return undefined
      })
      const token = apiKey ?? (yield* dep.get("GITLAB_TOKEN"))

      const providerConfig = (yield* dep.config()).provider?.["gitlab"]
      const directory = yield* InstanceState.directory

      const aiGatewayHeaders = {
        "User-Agent": `opencode/${InstallationVersion} gitlab-ai-provider/${GITLAB_PROVIDER_VERSION} (${os.platform()} ${os.release()}; ${os.arch()})`,
        "anthropic-beta": "context-1m-2025-08-07",
        ...providerConfig?.options?.aiGatewayHeaders,
      }

      const featureFlags = {
        duo_agent_platform_agentic_chat: true,
        duo_agent_platform: true,
        ...providerConfig?.options?.featureFlags,
      }

      return {
        autoload: !!token,
        options: {
          instanceUrl,
          apiKey: token,
          aiGatewayHeaders,
          featureFlags,
        },
        async getModel(sdk: any, modelID: string, options?: Record<string, any>) {
          if (modelID.startsWith("duo-workflow-")) {
            const workflowRef = typeof options?.workflowRef === "string" ? options.workflowRef : undefined
            // Use the static mapping if it exists, otherwise use duo-workflow with selectedModelRef
            const sdkModelID = isWorkflowModel(modelID) ? modelID : "duo-workflow"
            const workflowDefinition =
              typeof options?.workflowDefinition === "string" ? options.workflowDefinition : undefined
            const model = sdk.workflowChat(sdkModelID, {
              featureFlags,
              workflowDefinition,
            })
            if (workflowRef) {
              model.selectedModelRef = workflowRef
            }
            return model
          }
          return sdk.agenticChat(modelID, {
            aiGatewayHeaders,
            featureFlags,
          })
        },
        async discoverModels(): Promise<Record<string, Model>> {
          if (!apiKey) {
            log.info("gitlab model discovery skipped: no apiKey")
            return {}
          }

          try {
            const token = apiKey
            const getHeaders = (): Record<string, string> =>
              auth?.type === "api" ? { "PRIVATE-TOKEN": token } : { Authorization: `Bearer ${token}` }

            log.info("gitlab model discovery starting", { instanceUrl })
            const result = await discoverWorkflowModels({ instanceUrl, getHeaders }, { workingDirectory: directory })

            if (!result.models.length) {
              log.info("gitlab model discovery skipped: no models found", {
                project: result.project
                  ? {
                      id: result.project.id,
                      path: result.project.pathWithNamespace,
                    }
                  : null,
              })
              return {}
            }

            const models: Record<string, Model> = {}
            for (const m of result.models) {
              if (!input.models[m.id]) {
                // GitLab workflow discovery does not surface a models.dev-style
                // family; derive the prefix the transform.ts gitlab reasoning-
                // variants case keys on (gpt* -> reasoningEffort, claude* ->
                // adaptive thinking, upstream 7c2199d84a). Refs look like
                // "claude_sonnet_4_6" / "gpt_5_6_sol"; ids like
                // "duo-workflow-sonnet-4-6".
                const familyKey = `${m.ref} ${m.id} ${m.name}`.toLowerCase()
                const family = familyKey.includes("gpt")
                  ? "gpt"
                  : familyKey.includes("claude") ||
                      familyKey.includes("sonnet") ||
                      familyKey.includes("opus") ||
                      familyKey.includes("haiku")
                    ? "claude"
                    : ""
                models[m.id] = {
                  id: ModelID.make(m.id),
                  providerID: ProviderID.make("gitlab"),
                  name: `Agent Platform (${m.name})`,
                  family,
                  api: {
                    id: m.id,
                    url: instanceUrl,
                    npm: "gitlab-ai-provider",
                  },
                  status: "active",
                  headers: {},
                  options: { workflowRef: m.ref },
                  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
                  limit: { context: m.context, output: m.output },
                  capabilities: {
                    temperature: false,
                    reasoning: true,
                    attachment: true,
                    toolcall: true,
                    input: {
                      text: true,
                      audio: false,
                      image: true,
                      video: false,
                      pdf: true,
                    },
                    output: {
                      text: true,
                      audio: false,
                      image: false,
                      video: false,
                      pdf: false,
                    },
                    interleaved: false,
                  },
                  release_date: "",
                  variants: {},
                }
              }
            }

            log.info("gitlab model discovery complete", {
              count: Object.keys(models).length,
              models: Object.keys(models),
            })
            return models
          } catch (e) {
            log.warn("gitlab model discovery failed", { error: e })
            return {}
          }
        },
      }
    }),
    "cloudflare-workers-ai": Effect.fnUntraced(function* (input: Info) {
      // When baseURL is already configured (e.g. corporate config routing through a proxy/gateway),
      // skip the account ID check because the URL is already fully specified.
      if (input.options?.baseURL) return { autoload: false }

      const auth = yield* dep.auth(input.id)
      const env = yield* dep.env()
      const accountId = env["CLOUDFLARE_ACCOUNT_ID"] || (auth?.type === "api" ? auth.metadata?.accountId : undefined)
      if (!accountId)
        return {
          autoload: false,
          async getModel() {
            throw new Error(
              "CLOUDFLARE_ACCOUNT_ID is missing. Set it with: export CLOUDFLARE_ACCOUNT_ID=<your-account-id>",
            )
          },
        }

      const apiKey = yield* Effect.gen(function* () {
        const envToken = env["CLOUDFLARE_API_KEY"]
        if (envToken) return envToken
        if (auth?.type === "api") return auth.key
        return undefined
      })

      return {
        autoload: !!apiKey,
        options: {
          apiKey,
          headers: {
            "User-Agent": `opencode/${InstallationVersion} cloudflare-workers-ai (${os.platform()} ${os.release()}; ${os.arch()})`,
          },
        },
        async getModel(sdk: any, modelID: string) {
          return sdk.languageModel(modelID)
        },
        vars(_options) {
          return {
            CLOUDFLARE_ACCOUNT_ID: accountId,
          }
        },
      }
    }),
    "cloudflare-ai-gateway": Effect.fnUntraced(function* (input: Info) {
      // When baseURL is already configured (e.g. corporate config), skip the ID checks.
      if (input.options?.baseURL) return { autoload: false }

      const auth = yield* dep.auth(input.id)
      const env = yield* dep.env()
      const accountId = env["CLOUDFLARE_ACCOUNT_ID"] || (auth?.type === "api" ? auth.metadata?.accountId : undefined)
      const gateway = env["CLOUDFLARE_GATEWAY_ID"] || (auth?.type === "api" ? auth.metadata?.gatewayId : undefined)

      if (!accountId || !gateway) {
        const missing = [
          !accountId ? "CLOUDFLARE_ACCOUNT_ID" : undefined,
          !gateway ? "CLOUDFLARE_GATEWAY_ID" : undefined,
        ].filter((x): x is string => Boolean(x))
        return {
          autoload: false,
          async getModel() {
            throw new Error(
              `${missing.join(" and ")} missing. Set with: ${missing.map((x) => `export ${x}=<value>`).join(" && ")}`,
            )
          },
        }
      }

      // Get API token from env or auth - required for authenticated gateways
      const apiToken = yield* Effect.gen(function* () {
        const envToken = env["CLOUDFLARE_API_TOKEN"] || env["CF_AIG_TOKEN"]
        if (envToken) return envToken
        if (auth?.type === "api") return auth.key
        return undefined
      })

      if (!apiToken) {
        throw new Error(
          "CLOUDFLARE_API_TOKEN (or CF_AIG_TOKEN) is required for Cloudflare AI Gateway. " +
            "Set it via environment variable or run `opencode auth cloudflare-ai-gateway`.",
        )
      }

      // Use official ai-gateway-provider package (v2.x for AI SDK v5 compatibility)
      const { createAiGateway } = yield* Effect.promise(() => import("ai-gateway-provider"))
      const { createUnified } = yield* Effect.promise(() => import("ai-gateway-provider/providers/unified"))

      const metadata = iife(() => {
        if (input.options?.metadata) return input.options.metadata
        try {
          return JSON.parse(input.options?.headers?.["cf-aig-metadata"])
        } catch {
          return undefined
        }
      })
      const opts = {
        metadata,
        cacheTtl: input.options?.cacheTtl,
        cacheKey: input.options?.cacheKey,
        skipCache: input.options?.skipCache,
        collectLog: input.options?.collectLog,
        headers: {
          "User-Agent": `opencode/${InstallationVersion} cloudflare-ai-gateway (${os.platform()} ${os.release()}; ${os.arch()})`,
        },
      }

      const aigateway = createAiGateway({
        accountId,
        gateway,
        apiKey: apiToken,
        ...(Object.values(opts).some((v) => v !== undefined) ? { options: opts } : {}),
      })
      const unified = createUnified()

      return {
        autoload: true,
        async getModel(_sdk: any, modelID: string, _options?: Record<string, any>) {
          // Model IDs use Unified API format: provider/model (e.g., "anthropic/claude-sonnet-4-5")
          return aigateway(unified(modelID))
        },
        options: {},
      }
    }),
    cerebras: () =>
      Effect.succeed({
        autoload: false,
        options: {
          headers: {
            "X-Cerebras-3rd-Party-Integration": "opencode",
          },
        },
      }),
    kilo: () =>
      Effect.succeed({
        autoload: false,
        options: {
          headers: {
            "HTTP-Referer": "https://coding-chimera.github.io/chimera/",
            "X-Title": "chimera",
          },
        },
      }),
  }
}

const ProviderApiInfo = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  npm: Schema.String,
})

const ProviderModalities = Schema.Struct({
  text: Schema.Boolean,
  audio: Schema.Boolean,
  image: Schema.Boolean,
  video: Schema.Boolean,
  pdf: Schema.Boolean,
})

const ProviderInterleaved = Schema.Union([
  Schema.Boolean,
  Schema.Struct({
    field: Schema.Literals(["reasoning_content", "reasoning_details"]),
  }),
])

const ReasoningProtocol = Schema.Literals([
  "zhipuai_thinking",
  "dashscope_enable_thinking",
  "vllm_chat_template",
  "anthropic_thinking",
  "google_thinking_config",
])

const ProviderCapabilities = Schema.Struct({
  temperature: Schema.Boolean,
  reasoning: Schema.Boolean,
  attachment: Schema.Boolean,
  toolcall: Schema.Boolean,
  input: ProviderModalities,
  output: ProviderModalities,
  interleaved: ProviderInterleaved,
  reasoning_protocol: optionalOmitUndefined(ReasoningProtocol),
})

const ProviderCacheCost = Schema.Struct({
  read: Schema.Finite,
  write: Schema.Finite,
})

const ProviderCostTier = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cache: ProviderCacheCost,
  tier: Schema.Struct({
    type: Schema.Literal("context"),
    size: Schema.Finite,
  }),
})

const ProviderCost = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cache: ProviderCacheCost,
  tiers: optionalOmitUndefined(Schema.Array(ProviderCostTier)),
  experimentalOver200K: optionalOmitUndefined(
    Schema.Struct({
      input: Schema.Finite,
      output: Schema.Finite,
      cache: ProviderCacheCost,
    }),
  ),
})


const ProviderLimit = Schema.Struct({
  context: Schema.Finite,
  input: optionalOmitUndefined(Schema.Finite),
  output: Schema.Finite,
})

const BackendSemantics = Schema.Literals(["openai", "codex", "alibailian"])
const WireAPI = Schema.Literals(["chat", "responses"])
const RemoteCompactionCapability = Schema.Struct({
  profile: Schema.Literal("codex-responses"),
  protocols: Schema.Union([
    Schema.Tuple([Schema.Literals(["v2", "legacy"])]),
    Schema.Tuple([Schema.Literal("v2"), Schema.Literal("legacy")]),
    Schema.Tuple([Schema.Literal("legacy"), Schema.Literal("v2")]),
  ]),
  auth: Schema.Literal("provider-bearer"),
  timeout: optionalOmitUndefined(PositiveInt),
})

export const Model = Schema.Struct({
  id: ModelID,
  providerID: ProviderID,
  api: ProviderApiInfo,
  name: Schema.String,
  family: optionalOmitUndefined(Schema.String),
  wire_api: optionalOmitUndefined(WireAPI),
  remote_compaction: optionalOmitUndefined(Schema.Boolean),
  backend_semantics: optionalOmitUndefined(BackendSemantics),
  hosted_web_search: optionalOmitUndefined(Schema.Boolean),
  capability_model_id: optionalOmitUndefined(Schema.String),
  reasoning_efforts: optionalOmitUndefined(Schema.Array(Schema.Literals(CodexModel.REASONING_EFFORTS))),
  sampling: optionalOmitUndefined(
    Schema.Struct({
      temperature: optionalOmitUndefined(Schema.Finite),
      top_p: optionalOmitUndefined(Schema.Finite),
      top_k: optionalOmitUndefined(Schema.Finite),
    }),
  ),
  default_variant: optionalOmitUndefined(Schema.String),
  default_effort: optionalOmitUndefined(Schema.String),
  capabilities: ProviderCapabilities,
  cost: ProviderCost,
  limit: ProviderLimit,
  status: Schema.Literals(["alpha", "beta", "deprecated", "active"]),
  options: Schema.Record(Schema.String, Schema.Any),
  headers: Schema.Record(Schema.String, Schema.String),
  release_date: Schema.String,
  variants: optionalOmitUndefined(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Any))),
})
  .annotate({ identifier: "Model" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type Model = Types.DeepMutable<Schema.Schema.Type<typeof Model>>

export const Info = Schema.Struct({
  id: ProviderID,
  name: Schema.String,
  source: Schema.Literals(["env", "config", "custom", "api"]),
  wire_api: optionalOmitUndefined(WireAPI),
  remote_compaction: optionalOmitUndefined(RemoteCompactionCapability),
  backend_semantics: optionalOmitUndefined(BackendSemantics),
  search_model: optionalOmitUndefined(Schema.String),
  hosted_web_search: optionalOmitUndefined(Schema.Boolean),
  env: Schema.Array(Schema.String),
  key: optionalOmitUndefined(Schema.String),
  options: Schema.Record(Schema.String, Schema.Any),
  models: Schema.Record(Schema.String, Model),
})
  .annotate({ identifier: "Provider" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type Info = Types.DeepMutable<Schema.Schema.Type<typeof Info>>

const DefaultModelIDs = Schema.Record(Schema.String, Schema.String)

export const ListResult = Schema.Struct({
  all: Schema.Array(Info),
  default: DefaultModelIDs,
  connected: Schema.Array(Schema.String),
}).pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type ListResult = Types.DeepMutable<Schema.Schema.Type<typeof ListResult>>

export const ConfigProvidersResult = Schema.Struct({
  providers: Schema.Array(Info),
  default: DefaultModelIDs,
}).pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type ConfigProvidersResult = Types.DeepMutable<Schema.Schema.Type<typeof ConfigProvidersResult>>

export function defaultModelIDs<T extends { models: Record<string, { id: string }> }>(providers: Record<string, T>) {
  // A provider with zero models (e.g. catalog still warming up after a host
  // restart) is skipped instead of throwing, so /config/providers stays 200.
  return Object.fromEntries(
    Object.entries(providers).flatMap(([providerID, item]) => {
      const [model] = sort(Object.values(item.models))
      return model ? [[providerID, model.id] as const] : []
    }),
  )
}

export interface Interface {
  readonly list: (options?: { includeExperimental?: boolean }) => Effect.Effect<Record<ProviderID, Info>>
  readonly invalidate: () => Effect.Effect<void>
  readonly getProvider: (providerID: ProviderID) => Effect.Effect<Info>
  readonly getModel: (providerID: ProviderID, modelID: ModelID) => Effect.Effect<Model>
  readonly getLanguage: (model: Model) => Effect.Effect<LanguageModelV3>
  /**
   * Resolve the same provider request options the AI SDK path consumes
   * (baseURL/apiKey/headers after config+env merge) without instantiating an
   * SDK model. Used by the native llm runtime pilot (experimental.llm_runtime)
   * so both transports address the same endpoint with the same credentials.
   */
  readonly getRequestOptions: (
    model: Model,
  ) => Effect.Effect<{
    baseURL: string | undefined
    apiKey: string | undefined
    headers: Record<string, string> | undefined
  }>
  readonly getResponsesTransport: (
    providerID: ProviderID,
    modelID: ModelID,
  ) => Effect.Effect<ResponsesTransport.Transport>
  readonly closest: (
    providerID: ProviderID,
    query: string[],
  ) => Effect.Effect<{ providerID: ProviderID; modelID: string } | undefined>
  readonly getSmallModel: (providerID: ProviderID) => Effect.Effect<Model | undefined>
  readonly defaultModel: () => Effect.Effect<{ providerID: ProviderID; modelID: ModelID }>
}

/** Immutable native-transport profile resolved for one provider option set. */
type TransportProfile = {
  readonly profileId: number
  readonly httpVersion: "auto" | "http1"
  readonly usable: boolean
}

interface State {
  models: Map<string, LanguageModelV3>
  providers: Record<ProviderID, Info>
  experimentalProviders: Record<ProviderID, Info>
  rustTransportEnabled: boolean
  maxConnectionsDefault: number
  schedulerOptions: HttpLimitOptions | undefined
  transportProfiles: Map<string, TransportProfile>
  sdk: Map<string, BundledSDK>
  modelLoaders: Record<string, CustomModelLoader>
  varsLoaders: Record<string, CustomVarsLoader>
  sourceRevisions: {
    auth: number
    models: number
  }
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Provider") {}

/** Read a TLS option that may be inline PEM or a filesystem path. */
function pemValue(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null
  return value.includes("-----BEGIN ") ? value : fs.readFileSync(value, "utf8")
}

/** Resolve provider-level tls/proxy/httpVersion into one immutable addon
 *  profile, cached per fingerprint so configureTls runs once per distinct
 *  configuration. `usable` is false when the loaded addon cannot honor the
 *  configuration (pinned proxy or custom trust), so the provider stays on the
 *  fallback fetch instead of silently bypassing it. */
function transportProfileFor(providerID: ProviderID, options: Record<string, any>, s: State): TransportProfile {
  const httpVersion: "auto" | "http1" = options["httpVersion"] === "http1" ? "http1" : "auto"
  const tls = isRecord(options["tls"]) ? options["tls"] : undefined
  const proxy = typeof options["proxy"] === "string" && options["proxy"].trim() !== "" ? options["proxy"].trim() : null
  if (tls === undefined && proxy === null) return { profileId: 0, httpVersion, usable: true }

  const profile: ConfigureTlsProfile = {
    caPem: pemValue(tls?.ca),
    certPem: pemValue(tls?.cert),
    keyPem: pemValue(tls?.key),
    rejectUnauthorized: typeof tls?.rejectUnauthorized === "boolean" ? tls.rejectUnauthorized : null,
    serverName: typeof tls?.serverName === "string" && tls.serverName !== "" ? tls.serverName : null,
    proxy,
  }
  const fingerprint = JSON.stringify({ profile, httpVersion })
  const cached = s.transportProfiles.get(fingerprint)
  if (cached) return cached

  const capabilities = NativeTransport.capabilities() ?? []
  const has = (capability: string) => capabilities.includes(capability)
  const usable =
    (proxy === null || has(CAPABILITY.proxySystem)) &&
    (profile.caPem === null || has(CAPABILITY.tlsCustomCa)) &&
    (profile.certPem === null || has(CAPABILITY.mtls)) &&
    (profile.keyPem === null || has(CAPABILITY.mtls))
  const result = usable ? NativeTransport.configureTls(profile) : null
  if (!usable || result === null) {
    log.warn("native transport cannot honor the configured tls/proxy profile; keeping the fallback fetch", {
      providerID,
      pinnedProxy: proxy !== null,
      registrationFailed: usable && result === null,
    })
  }
  const resolved: TransportProfile = { profileId: result?.profileId ?? 0, httpVersion, usable: usable && result !== null }
  s.transportProfiles.set(fingerprint, resolved)
  return resolved
}

function cost(c: ModelsDev.Model["cost"]): Model["cost"] {
  const result: Model["cost"] = {
    input: c?.input ?? 0,
    output: c?.output ?? 0,
    cache: {
      read: c?.cache_read ?? 0,
      write: c?.cache_write ?? 0,
    },
  }
  if (c?.tiers) {
    result.tiers = c.tiers.map((item) => ({
      input: item.input,
      output: item.output,
      cache: {
        read: item.cache_read ?? 0,
        write: item.cache_write ?? 0,
      },
      tier: item.tier,
    }))
  }
  if (c?.context_over_200k) {
    result.experimentalOver200K = {
      cache: {
        read: c.context_over_200k.cache_read ?? 0,
        write: c.context_over_200k.cache_write ?? 0,
      },
      input: c.context_over_200k.input,
      output: c.context_over_200k.output,
    }
  }
  return result
}

function fromModelsDevModel(provider: ModelsDev.Provider, model: ModelsDev.Model): Model {
  const base: Model = {
    id: ModelID.make(model.id),
    providerID: ProviderID.make(provider.id),
    name: model.name,
    family: model.family,
    backend_semantics: model.backend_semantics,
    capability_model_id: model.capability_model_id,
    reasoning_efforts: model.reasoning_efforts ? [...model.reasoning_efforts] : undefined,
    api: {
      id: model.id,
      url: model.provider?.api ?? provider.api ?? "",
      npm: model.provider?.npm ?? provider.npm ?? "@ai-sdk/openai-compatible",
    },
    status: model.status ?? "active",
    headers: {},
    options: {},
    cost: cost(model.cost),
    limit: {
      context: model.limit.context,
      input: model.limit.input,
      output: model.limit.output,
    },
    capabilities: {
      temperature: model.temperature ?? false,
      reasoning: model.reasoning ?? false,
      attachment: model.attachment ?? false,
      toolcall: model.tool_call ?? true,
      input: {
        text: model.modalities?.input?.includes("text") ?? false,
        audio: model.modalities?.input?.includes("audio") ?? false,
        image: model.modalities?.input?.includes("image") ?? false,
        video: model.modalities?.input?.includes("video") ?? false,
        pdf: model.modalities?.input?.includes("pdf") ?? false,
      },
      output: {
        text: model.modalities?.output?.includes("text") ?? false,
        audio: model.modalities?.output?.includes("audio") ?? false,
        image: model.modalities?.output?.includes("image") ?? false,
        video: model.modalities?.output?.includes("video") ?? false,
        pdf: model.modalities?.output?.includes("pdf") ?? false,
      },
      interleaved: model.interleaved ?? false,
      reasoning_protocol: model.reasoning_protocol,
    },
    release_date: model.release_date ?? "",
    variants: {},
  }

  return {
    ...base,
    variants: mapValues(ProviderTransform.variants(base), (v) => v),
  }
}

const MODEL_METADATA_PROVIDER_PRIORITY = [
  ProviderID.openai,
  ProviderID.make("opencode"),
  ProviderID.make("zenmux"),
  ProviderID.openrouter,
  ProviderID.githubCopilot,
]

function deepSeekV4MaxAliasCandidates(value: string) {
  const match = value.match(/^(.*deepseek-v4-(?:flash|pro))-max$/)
  if (!match?.[1]) return []
  return [match[1]]
}

function claudeOpusAliasCandidates(value: string) {
  return Array.from(
    new Set(
      [
        ...Array.from(value.matchAll(/claude-opus-4-\d{8}/g), (match) => match[0]),
        ...Array.from(value.matchAll(/claude-opus-4[-.]\d(?!\d)(?:-\d{8})?/g), (match) => match[0]),
        ...Array.from(value.matchAll(/claude-opus-4(?![-.]\d|-\d{8})/g), (match) => match[0]),
      ].flatMap((id) => [
        id,
        id.replace(/^(claude-opus-4)-(\d)(.*)$/, "$1.$2$3"),
        id.replace(/^(claude-opus-4)\.(\d)(.*)$/, "$1-$2$3"),
      ]),
    ),
  )
}

function knownModelIDCandidates(value: string) {
  const lower = value.trim().toLowerCase()
  const last = lower.split("/").at(-1) ?? lower
  return Array.from(
    new Set([
      lower,
      last,
      last.replace(/^(openai|codex)[-_.:]+/, ""),
      ...deepSeekV4MaxAliasCandidates(lower),
      ...deepSeekV4MaxAliasCandidates(last),
      ...claudeOpusAliasCandidates(lower),
      ...claudeOpusAliasCandidates(last),
    ]),
  )
}

function modelMetadataProviders(database: Record<string, Info>) {
  return [
    ...MODEL_METADATA_PROVIDER_PRIORITY.flatMap((providerID) => (database[providerID] ? [database[providerID]] : [])),
    ...Object.entries(database)
      .filter(([providerID]) => !MODEL_METADATA_PROVIDER_PRIORITY.includes(ProviderID.make(providerID)))
      .map(([, provider]) => provider),
  ]
}

function modelMatchesValues(modelID: string, model: Model, values: Set<string>) {
  return (
    values.has(modelID.trim().toLowerCase()) ||
    values.has(model.id.trim().toLowerCase()) ||
    values.has(model.api.id.trim().toLowerCase())
  )
}

export function findKnownModelMetadata(database: Record<string, Info>, ...ids: (string | undefined)[]) {
  const exact = new Set(ids.filter((id): id is string => Boolean(id?.trim())).map((id) => id.trim().toLowerCase()))
  const normalized = new Set([...exact].flatMap(knownModelIDCandidates))
  const providers = modelMetadataProviders(database)
  const find = (values: Set<string>) => {
    for (const provider of providers) {
      for (const [modelID, model] of Object.entries(provider.models)) {
        if (modelMatchesValues(modelID, model, values)) return model
      }
    }
    return undefined
  }
  return find(exact) ?? find(normalized)
}

type IndexedModelEntry = {
  readonly rank: number
  readonly order: number
  readonly providerID: string
  readonly modelKey: string
  readonly materializeProvider: boolean
}

type ModelsDevMetadataIndex = {
  readonly providerRanks: Map<string, number>
  readonly priorityIDs: string[]
  readonly otherProviderIDs: string[]
  readonly byId: Map<string, IndexedModelEntry[]>
  readonly convertedModels: Map<string, Model>
  readonly convertedProviders: Map<string, Info>
}

const modelsDevMetadataIndexCache = new WeakMap<Record<string, ModelsDev.Provider>, ModelsDevMetadataIndex>()

function addIndexEntry(byId: Map<string, IndexedModelEntry[]>, rawKey: string, entry: IndexedModelEntry) {
  const normalizedKey = rawKey.trim().toLowerCase()
  if (!normalizedKey) return
  const bucket = byId.get(normalizedKey)
  if (bucket) {
    bucket.push(entry)
    return
  }
  byId.set(normalizedKey, [entry])
}

function getModelsDevMetadataIndex(catalog: Record<string, ModelsDev.Provider>): ModelsDevMetadataIndex {
  const cached = modelsDevMetadataIndexCache.get(catalog)
  if (cached) return cached

  const prioritySet = new Set<string>(MODEL_METADATA_PROVIDER_PRIORITY)
  const priorityIDs = MODEL_METADATA_PROVIDER_PRIORITY.filter((id) => catalog[id] !== undefined).map(String)
  const otherProviderIDs = Object.keys(catalog).filter((id) => !prioritySet.has(id))
  const orderedProviderIDs = [...priorityIDs, ...otherProviderIDs]

  const providerRanks = new Map<string, number>()
  const byId = new Map<string, IndexedModelEntry[]>()

  for (let rank = 0; rank < orderedProviderIDs.length; rank++) {
    const providerID = orderedProviderIDs[rank]
    providerRanks.set(providerID, rank)
    const provider = catalog[providerID]
    const isKimiForCoding = provider.id === KIMI_FOR_CODING_ID
    let order = 0
    for (const [modelKey, model] of Object.entries(provider.models)) {
      const entry: IndexedModelEntry = {
        rank,
        order: order++,
        providerID,
        modelKey,
        materializeProvider: isKimiForCoding,
      }
      addIndexEntry(byId, modelKey, entry)
      addIndexEntry(byId, model.id, entry)
      for (const mode of Object.keys(model.experimental?.modes ?? {})) {
        const modeID = `${model.id}-${mode}`
        addIndexEntry(byId, modeID, {
          rank,
          order: order++,
          providerID,
          modelKey: modeID,
          materializeProvider: true,
        })
      }
    }
    if (isKimiForCoding && Object.keys(provider.models).length > 0 && !provider.models[KIMI_FOR_CODING_ID]) {
      addIndexEntry(byId, KIMI_FOR_CODING_ID, {
        rank,
        order,
        providerID,
        modelKey: KIMI_FOR_CODING_ID,
        materializeProvider: true,
      })
    }
  }

  const index: ModelsDevMetadataIndex = {
    providerRanks,
    priorityIDs,
    otherProviderIDs,
    byId,
    convertedModels: new Map(),
    convertedProviders: new Map(),
  }
  modelsDevMetadataIndexCache.set(catalog, index)
  return index
}

function materializeIndexedModel(
  catalog: Record<string, ModelsDev.Provider>,
  index: ModelsDevMetadataIndex,
  entry: IndexedModelEntry,
): Model | undefined {
  const cacheKey = `${entry.providerID}\0${entry.modelKey}`
  const cached = index.convertedModels.get(cacheKey)
  if (cached) return cached
  const rawProvider = catalog[entry.providerID]
  if (!rawProvider) return undefined
  if (entry.materializeProvider) {
    let converted = index.convertedProviders.get(entry.providerID)
    if (!converted) {
      converted = fromModelsDevProvider(rawProvider)
      index.convertedProviders.set(entry.providerID, converted)
    }
    const model = converted.models[entry.modelKey]
    if (model) index.convertedModels.set(cacheKey, model)
    return model
  }
  const rawModel = rawProvider.models[entry.modelKey]
  if (!rawModel) return undefined
  const model = fromModelsDevModel(rawProvider, rawModel)
  index.convertedModels.set(cacheKey, model)
  return model
}

export function findKnownModelMetadataInCatalog(
  catalog: Record<string, ModelsDev.Provider>,
  materialized: Record<string, Info>,
  ...ids: (string | undefined)[]
): Model | undefined {
  const exact = new Set(ids.filter((id): id is string => Boolean(id?.trim())).map((id) => id.trim().toLowerCase()))
  const normalized = new Set([...exact].flatMap(knownModelIDCandidates))
  const index = getModelsDevMetadataIndex(catalog)
  const catalogRankCount = index.providerRanks.size
  const customRanks = new Map<string, number>()
  let customOffset = 0
  for (const providerID of Object.keys(materialized)) {
    if (!index.providerRanks.has(providerID)) {
      customRanks.set(providerID, catalogRankCount + customOffset++)
    }
  }
  const rankOf = (providerID: string) =>
    index.providerRanks.get(providerID) ?? customRanks.get(providerID) ?? catalogRankCount

  const find = (values: Set<string>) => {
    let bestRank = Number.POSITIVE_INFINITY
    let bestOrder = Number.POSITIVE_INFINITY
    let bestModel: Model | undefined
    let bestEntry: IndexedModelEntry | undefined

    for (const [providerID, provider] of Object.entries(materialized)) {
      const rank = rankOf(providerID)
      if (rank > bestRank) continue
      let order = 0
      for (const [modelID, model] of Object.entries(provider.models)) {
        if (modelMatchesValues(modelID, model, values)) {
          if (rank < bestRank || (rank === bestRank && order < bestOrder)) {
            bestRank = rank
            bestOrder = order
            bestModel = model
            bestEntry = undefined
          }
          break
        }
        order += 1
      }
    }

    for (const candidate of values) {
      const bucket = index.byId.get(candidate)
      if (!bucket) continue
      for (const entry of bucket) {
        if (entry.rank > bestRank) break
        if (Object.prototype.hasOwnProperty.call(materialized, entry.providerID)) continue
        if (entry.rank < bestRank || (entry.rank === bestRank && entry.order < bestOrder)) {
          bestRank = entry.rank
          bestOrder = entry.order
          bestModel = undefined
          bestEntry = entry
        }
        break
      }
    }

    if (bestEntry) return materializeIndexedModel(catalog, index, bestEntry)
    return bestModel
  }

  return find(exact) ?? find(normalized)
}

const readOnlyProviderCache = new WeakMap<Record<string, ModelsDev.Provider>, Map<string, Info>>()
const listCatalogResultCache = new WeakMap<
  Record<string, ModelsDev.Provider>,
  WeakMap<Record<string, Info>, Map<string, ListResult>>
>()
const LIST_RESULT_CACHE_LIMIT = 8

export function listCatalogResult(input: {
  catalog: Record<string, ModelsDev.Provider>
  connected: Record<string, Info>
  enabledProviders?: readonly string[]
  disabledProviders?: readonly string[]
}): ListResult {
  const filterKey = JSON.stringify([input.enabledProviders ?? null, input.disabledProviders ?? []])
  let byConnected = listCatalogResultCache.get(input.catalog)
  if (!byConnected) {
    byConnected = new WeakMap()
    listCatalogResultCache.set(input.catalog, byConnected)
  }
  let byFilter = byConnected.get(input.connected)
  if (!byFilter) {
    byFilter = new Map()
    byConnected.set(input.connected, byFilter)
  }
  const hit = byFilter.get(filterKey)
  if (hit) return hit

  let convertedByID = readOnlyProviderCache.get(input.catalog)
  if (!convertedByID) {
    convertedByID = new Map()
    readOnlyProviderCache.set(input.catalog, convertedByID)
  }

  const disabled = new Set(input.disabledProviders ?? [])
  const enabled = input.enabledProviders ? new Set(input.enabledProviders) : undefined
  const providers: Record<string, Info> = {}
  for (const [key, item] of Object.entries(input.catalog)) {
    if ((enabled ? enabled.has(key) : true) && !disabled.has(key)) {
      let info = convertedByID.get(key)
      if (!info) {
        info = fromModelsDevProvider(item)
        convertedByID.set(key, info)
      }
      providers[key] = info
    }
  }
  Object.assign(providers, input.connected)

  const result: ListResult = {
    all: Object.values(providers),
    default: defaultModelIDs(providers),
    connected: Object.keys(input.connected),
  }
  if (byFilter.size >= LIST_RESULT_CACHE_LIMIT) {
    const oldest = byFilter.keys().next().value
    if (oldest !== undefined) byFilter.delete(oldest)
  }
  byFilter.set(filterKey, result)
  return result
}

function exposeKimiForCodingModel(provider: ModelsDev.Provider, models: Record<string, Model>) {
  if (provider.id !== KIMI_FOR_CODING_ID) return

  function normalize(
    model: Model,
    id: ModelID,
    status: Model["status"],
    name: string,
    apiID: string,
  ): Model {
    const normalized: Model = {
      ...model,
      id,
      name,
      family: model.family ?? KIMI_FOR_CODING_ID,
      api: {
        ...model.api,
        id: apiID,
        url: provider.api ?? model.api.url,
        npm: "@ai-sdk/openai-compatible",
      },
      status,
      capabilities: {
        ...model.capabilities,
        temperature: false,
        reasoning: true,
        toolcall: true,
        input: {
          ...model.capabilities.input,
          text: true,
        },
        output: {
          ...model.capabilities.output,
          text: true,
        },
        interleaved: { field: "reasoning_content" },
      },
      limit: {
        ...model.limit,
        context: Math.max(model.limit.context, 262_144),
        output: Math.max(model.limit.output, 32_768),
      },
      variants: {},
    }
    normalized.variants = mapValues(ProviderTransform.variants(normalized), (v) => v)
    return normalized
  }

  const fallback =
    models[KIMI_FOR_CODING_ID] ??
    models["k2p6"] ??
    models["k2p5"] ??
    models["kimi-k2-thinking"] ??
    Object.values(models)[0]
  if (!fallback) return

  const activeIDs = new Set([KIMI_FOR_CODING_ID, KIMI_FOR_CODING_FAST_ID, K3_ID])

  for (const [id, model] of Object.entries(models)) {
    if (activeIDs.has(id)) continue
    models[id] = normalize(model, model.id, "deprecated", KIMI_FOR_CODING_NAME, KIMI_FOR_CODING_ID)
  }

  models[KIMI_FOR_CODING_ID] = normalize(
    fallback,
    ModelID.make(KIMI_FOR_CODING_ID),
    "active",
    KIMI_FOR_CODING_NAME,
    KIMI_FOR_CODING_ID,
  )

  const fast = models[KIMI_FOR_CODING_FAST_ID]
  if (fast) {
    models[KIMI_FOR_CODING_FAST_ID] = normalize(
      fast,
      ModelID.make(KIMI_FOR_CODING_FAST_ID),
      "active",
      fast.name || KIMI_FOR_CODING_FAST_NAME,
      KIMI_FOR_CODING_FAST_ID,
    )
  }

  const k3 = models[K3_ID]
  if (k3) {
    models[K3_ID] = normalize(
      k3,
      ModelID.make(K3_ID),
      "active",
      k3.name || K3_NAME,
      K3_ID,
    )
  }
}

export function fromModelsDevProvider(provider: ModelsDev.Provider): Info {
  const models: Record<string, Model> = {}
  for (const [key, model] of Object.entries(provider.models)) {
    models[key] = fromModelsDevModel(provider, model)
    for (const [mode, opts] of Object.entries(model.experimental?.modes ?? {})) {
      const id = `${model.id}-${mode}`
      const base = fromModelsDevModel(provider, model)
      models[id] = {
        ...base,
        id: ModelID.make(id),
        name: `${model.name} ${mode[0].toUpperCase()}${mode.slice(1)}`,
        cost: opts.cost ? mergeDeep(base.cost, cost(opts.cost)) : base.cost,
        options: opts.provider?.body
          ? Object.fromEntries(
              Object.entries(opts.provider.body).map(([k, v]) => [
                k.replace(/_([a-z])/g, (_, c) => c.toUpperCase()),
                v,
              ]),
            )
          : base.options,
        headers: opts.provider?.headers ?? base.headers,
      }
    }
  }
  exposeKimiForCodingModel(provider, models)
  return {
    id: ProviderID.make(provider.id),
    source: "custom",
    name: provider.name,
    env: [...(provider.env ?? [])],
    options: {},
    models,
  }
}

const layer: Layer.Layer<
  Service,
  never,
  Config.Service | Auth.Service | Plugin.Service | AppFileSystem.Service | Env.Service | ModelsDev.Service | Npm.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const config = yield* Config.Service
    const auth = yield* Auth.Service
    const env = yield* Env.Service
    const plugin = yield* Plugin.Service
    const modelsDevSvc = yield* ModelsDev.Service
    const npm = yield* Npm.Service

    const readSourceRevisions = Effect.fnUntraced(function* () {
      return {
        auth: yield* auth.revision(),
        models: yield* modelsDevSvc.revision(),
      }
    })

    const sharedProjectStates = new Map<string, { state: State; refCount: number }>()

    const state = yield* InstanceState.make<State>((ctx) =>
      Effect.gen(function* () {
        const sourceRevisions = yield* readSourceRevisions()
        using _ = log.time("state")
        const bridge = yield* EffectBridge.make()
        const cfg = yield* config.get()
        const envs = yield* env.all()
        const rustTransportEnabled = cfg.experimental?.rust_transport === true
        const maxConnectionsDefault = cfg.delegation?.max_concurrent ?? ConfigDelegation.DEFAULT_MAX_CONCURRENT
        const schedulerOptions = schedulerOptionsFromConfig(cfg.experimental?.http_scheduler)

        // Built-in internal plugins only depend on auth/config/env rather than per-worktree state;
        // external plugins may close over ctx.directory in provider/auth hooks, so opt out when present.
        const hasExternalPlugins = !Flag.OPENCODE_PURE && (cfg.plugin_origins?.length ?? 0) > 0
        const canShareProjectState = ctx.project.id !== "global" && !hasExternalPlugins
        const shareKey = canShareProjectState
          ? Hash.fast(
              JSON.stringify(
                {
                  projectID: ctx.project.id,
                  sourceRevisions,
                  provider: cfg.provider,
                  disabled: cfg.disabled_providers,
                  enabled: cfg.enabled_providers,
                  freeModels: cfg.free_models,
                  caps: cfg.model_capabilities,
                  maxConn: cfg.delegation?.max_concurrent,
                  rustTransport: cfg.experimental?.rust_transport,
                  httpSched: cfg.experimental?.http_scheduler,
                  env: Object.entries(envs).sort(([a], [b]) => a.localeCompare(b)),
                },
                (_key, value) => (typeof value === "function" ? undefined : value),
              ),
            )
          : undefined

        if (shareKey) {
          const cached = sharedProjectStates.get(shareKey)
          if (cached) {
            cached.refCount += 1
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                const current = sharedProjectStates.get(shareKey)
                if (!current || current.state !== cached.state) return
                current.refCount -= 1
                if (current.refCount <= 0) sharedProjectStates.delete(shareKey)
              }),
            )
            return cached.state
          }
        }

        const plugins = yield* plugin.list()

        const modelsDev = yield* modelsDevSvc.get()
        const materialized: Record<string, Info> = {}
        const getDatabaseProvider = (providerID: string): Info | undefined => {
          const existing = materialized[providerID]
          if (existing) return existing
          const raw = modelsDev[providerID]
          if (!raw) return undefined
          const converted = fromModelsDevProvider(raw)
          materialized[providerID] = converted
          return converted
        }

        const providers: Record<ProviderID, Info> = {} as Record<ProviderID, Info>
        const experimentalProviders: Record<ProviderID, Info> = {} as Record<ProviderID, Info>
        const languages = new Map<string, LanguageModelV3>()
        const modelLoaders: {
          [providerID: string]: CustomModelLoader
        } = {}
        const varsLoaders: {
          [providerID: string]: CustomVarsLoader
        } = {}
        const sdk = new Map<string, BundledSDK>()
        const discoveryLoaders: {
          [providerID: string]: CustomDiscoverModels
        } = {}
        const dep = {
          auth: (id: string) => auth.get(id).pipe(Effect.orDie),
          config: () => config.get(),
          env: () => env.all(),
          get: (key: string) => env.get(key),
        }

        log.info("init")

        function mergeProvider(providerID: ProviderID, provider: Partial<Info>) {
          const existing = providers[providerID]
          if (existing) {
            // @ts-expect-error
            providers[providerID] = mergeDeep(existing, provider)
            return
          }
          const match = getDatabaseProvider(providerID)
          if (!match) return
          // @ts-expect-error
          providers[providerID] = mergeDeep(match, provider)
        }

        // now read config providers - includes any modifications from plugin config() hook
        const configProviders = Object.entries(cfg.provider ?? {})
        const disabled = new Set(cfg.disabled_providers ?? [])
        const enabled = cfg.enabled_providers ? new Set(cfg.enabled_providers) : null
        const discoveredBaseURLs: Record<string, string> = {}

        function isProviderAllowed(providerID: ProviderID): boolean {
          if (enabled && !enabled.has(providerID)) return false
          if (disabled.has(providerID)) return false
          return true
        }

        for (const hook of plugins) {
          const p = hook.provider
          const models = p?.models
          if (!p || !models) continue

          const providerID = ProviderID.make(p.id)
          if (disabled.has(providerID)) continue

          const provider = getDatabaseProvider(providerID)
          if (!provider) continue
          const pluginAuth = yield* auth.get(providerID).pipe(Effect.orDie)

          provider.models = yield* Effect.promise(async () => {
            const next = await models(provider, { auth: pluginAuth })
            return Object.fromEntries(
              Object.entries(next).map(([id, model]) => [
                id,
                {
                  ...model,
                  id: ModelID.make(id),
                  providerID,
                },
              ]),
            )
          })
        }

        // extend database from config
        for (const [providerID, provider] of configProviders) {
          const existing = getDatabaseProvider(providerID)
          const id = ProviderID.make(providerID)
          const isCustomProvider = !existing
          const userAgentHeaders =
            isCustomProvider && provider.userAgent ? { "User-Agent": provider.userAgent } : {}
          const parsed: Info = {
            id,
            name: provider.name ?? existing?.name ?? providerID,
            env: provider.env ?? existing?.env ?? [],
            options: mergeDeep(existing?.options ?? {}, provider.options ?? {}),
            source: "config",
            wire_api: provider.wire_api ?? existing?.wire_api,
            remote_compaction: provider.remote_compaction ?? existing?.remote_compaction,
            backend_semantics: provider.backend_semantics ?? existing?.backend_semantics,
            search_model: provider.search_model ?? existing?.search_model,
            hosted_web_search: provider.hosted_web_search ?? existing?.hosted_web_search,
            models: existing?.models ?? {},
          }
          const configuredModels = { ...(provider.models ?? {}) }
          if (
            isProviderAllowed(id) &&
            Object.keys(configuredModels).length === 0 &&
            supportsOpenAICompatibleModelDiscovery(provider.npm ?? defaultProviderNpm(provider.wire_api))
          ) {
            const baseURL = nonEmptyString(provider.options?.baseURL) ?? nonEmptyString(provider.api)
            if (baseURL) {
              const stored = yield* auth.get(id).pipe(Effect.orDie)
              const apiKey =
                nonEmptyString(provider.options?.apiKey) ??
                nonEmptyString(stored?.type === "api" ? stored.key : undefined) ??
                parsed.env.map((item) => nonEmptyString(envs[item])).find(Boolean)
              const hasStaticModels = Object.keys(parsed.models).length > 0
              if (!hasStaticModels || apiKey) {
                const discovered = yield* Effect.promise(() => discoverOpenAICompatibleModelIDs({ baseURL, apiKey }))
                if (discovered) {
                  const discoveredModels = filterDiscoveredOpenAICompatibleModels(id, discovered.models)
                  if (discoveredModels.length > 0) {
                    parsed.options.baseURL = discovered.baseURL
                    discoveredBaseURLs[providerID] = discovered.baseURL
                    for (const modelID of discoveredModels) configuredModels[modelID] = {}
                  }
                }
              }
            }
          }

          for (const [modelID, model] of Object.entries(configuredModels)) {
            const existingModel = parsed.models[model.id ?? modelID]
            const apiID = model.id ?? existingModel?.api.id ?? modelID
            const capabilityModelID = model.capability_model_id ?? CodexModel.capabilityModelID(apiID)
            const knownMetadata = findKnownModelMetadataInCatalog(modelsDev, materialized, model.id, modelID, capabilityModelID)
            const metadataModel = existingModel ?? knownMetadata
            const wireAPI = model.wire_api ?? parsed.wire_api ?? existingModel?.wire_api
            const apiNpm =
              model.provider?.npm ??
              provider.npm ??
              (wireAPI === "responses"
                ? "@ai-sdk/openai"
                : existingModel?.api.npm ?? modelsDev[providerID]?.npm ?? defaultProviderNpm(wireAPI))
            const name = iife(() => {
              if (model.name) return model.name
              if (model.id && model.id !== modelID) return modelID
              return metadataModel?.name ?? modelID
            })
            const parsedModel: Model = {
              id: ModelID.make(modelID),
              api: {
                id: apiID,
                npm: apiNpm,
                url: model.provider?.api ?? provider?.api ?? existingModel?.api.url ?? modelsDev[providerID]?.api ?? "",
              },
              status: model.status ?? metadataModel?.status ?? "active",
              name,
              providerID: ProviderID.make(providerID),
              wire_api: wireAPI,
              remote_compaction: model.remote_compaction ?? existingModel?.remote_compaction,
              backend_semantics:
                model.backend_semantics ??
                provider.backend_semantics ??
                metadataModel?.backend_semantics ??
                knownMetadata?.backend_semantics,
              hosted_web_search: model.hosted_web_search ?? provider.hosted_web_search,
              capability_model_id:
                capabilityModelID ?? metadataModel?.capability_model_id ?? knownMetadata?.capability_model_id,
              reasoning_efforts:
                model.reasoning_efforts ?? metadataModel?.reasoning_efforts ?? knownMetadata?.reasoning_efforts,
              sampling: model.sampling,
              default_variant: model.default_variant,
              default_effort: model.default_effort,
              capabilities: {
                temperature: model.temperature ?? metadataModel?.capabilities.temperature ?? false,
                reasoning: model.reasoning ?? metadataModel?.capabilities.reasoning ?? false,
                attachment: model.attachment ?? metadataModel?.capabilities.attachment ?? false,
                toolcall: model.tool_call ?? metadataModel?.capabilities.toolcall ?? true,
                input: {
                  text: model.modalities?.input?.includes("text") ?? metadataModel?.capabilities.input.text ?? true,
                  audio: model.modalities?.input?.includes("audio") ?? metadataModel?.capabilities.input.audio ?? false,
                  image: model.modalities?.input?.includes("image") ?? metadataModel?.capabilities.input.image ?? false,
                  video: model.modalities?.input?.includes("video") ?? metadataModel?.capabilities.input.video ?? false,
                  pdf: model.modalities?.input?.includes("pdf") ?? metadataModel?.capabilities.input.pdf ?? false,
                },
                output: {
                  text: model.modalities?.output?.includes("text") ?? metadataModel?.capabilities.output.text ?? true,
                  audio:
                    model.modalities?.output?.includes("audio") ?? metadataModel?.capabilities.output.audio ?? false,
                  image:
                    model.modalities?.output?.includes("image") ?? metadataModel?.capabilities.output.image ?? false,
                  video:
                    model.modalities?.output?.includes("video") ?? metadataModel?.capabilities.output.video ?? false,
                  pdf: model.modalities?.output?.includes("pdf") ?? metadataModel?.capabilities.output.pdf ?? false,
                },
                interleaved:
                  model.interleaved ??
                  existingModel?.capabilities.interleaved ??
                  (!existingModel && apiNpm === "@ai-sdk/openai-compatible" && apiID.includes("deepseek")
                    ? { field: "reasoning_content" }
                    : metadataModel?.capabilities.interleaved ?? false),
                reasoning_protocol:
                  model.reasoning_protocol ??
                  existingModel?.capabilities.reasoning_protocol ??
                  // Do not inherit reasoning_protocol from knownMetadata or
                  // metadataModel for custom providers: the protocol describes
                  // how the request body must be shaped to enable thinking, which
                  // depends on the provider's backend implementation, not the
                  // upstream model. A custom proxy (e.g. dahetao) speaking the
                  // OpenAI-compatible shape should use reasoning_effort (via
                  // variant), not the zhipuai-native `thinking` field it may
                  // not understand.
                  (existingModel
                    ? metadataModel?.capabilities.reasoning_protocol ?? knownMetadata?.capabilities.reasoning_protocol
                    : undefined),
              },
              cost: {
                input: model?.cost?.input ?? metadataModel?.cost?.input ?? 0,
                output: model?.cost?.output ?? metadataModel?.cost?.output ?? 0,
                cache: {
                  read: model?.cost?.cache_read ?? metadataModel?.cost?.cache.read ?? 0,
                  write: model?.cost?.cache_write ?? metadataModel?.cost?.cache.write ?? 0,
                },
                ...iife(() => {
                  if (model.cost?.tiers)
                    return {
                      tiers: model.cost.tiers.map((item) => ({
                        input: item.input,
                        output: item.output,
                        cache: {
                          read: item.cache_read ?? 0,
                          write: item.cache_write ?? 0,
                        },
                        tier: item.tier,
                      })),
                    }
                  if (metadataModel?.cost.tiers) return { tiers: metadataModel.cost.tiers }
                  return {}
                }),
                ...iife(() => {
                  const over200K = model.cost?.context_over_200k
                  if (over200K)
                    return {
                      experimentalOver200K: {
                        input: over200K.input,
                        output: over200K.output,
                        cache: {
                          read: over200K.cache_read ?? 0,
                          write: over200K.cache_write ?? 0,
                        },
                      },
                    }
                  if (metadataModel?.cost.experimentalOver200K)
                    return { experimentalOver200K: metadataModel.cost.experimentalOver200K }
                  return {}
                }),
              },
              options: mergeDeep(existingModel?.options ?? {}, model.options ?? {}),
              limit: {
                context: model.limit?.context ?? metadataModel?.limit?.context ?? 0,
                input: model.limit?.input ?? metadataModel?.limit?.input,
                output: model.limit?.output ?? metadataModel?.limit?.output ?? 0,
              },
              headers: normalizeHeaders(existingModel?.headers, userAgentHeaders, model.headers),
              family: model.family ?? metadataModel?.family ?? "",
              release_date: model.release_date ?? metadataModel?.release_date ?? "",
              variants: {},
            }
            const merged = mergeDeep(ProviderTransform.variants(parsedModel), model.variants ?? {})
            parsedModel.variants = mapValues(
              pickBy(merged, (v) => !v.disabled),
              (v) => omit(v, ["disabled"]),
            )
            parsed.models[modelID] = parsedModel
          }
          materialized[providerID] = parsed
        }

        // load env
        for (const id of new Set([...Object.keys(modelsDev), ...Object.keys(materialized)])) {
          const providerID = ProviderID.make(id)
          if (disabled.has(providerID)) continue
          const envList = materialized[id]?.env ?? modelsDev[id]?.env ?? []
          const apiKey = envList.map((item) => envs[item]).find(Boolean)
          if (!apiKey) continue
          mergeProvider(providerID, {
            source: "env",
            key: envList.length === 1 ? apiKey : undefined,
          })
        }

        // load apikeys
        const auths = yield* auth.all().pipe(Effect.orDie)
        for (const [id, provider] of Object.entries(auths)) {
          const providerID = ProviderID.make(id)
          if (disabled.has(providerID)) continue
          if (provider.type === "api") {
            mergeProvider(providerID, {
              source: "api",
              key: provider.key,
            })
          }

        // discover models for OpenAI-compatible providers that have API keys
        // but were not configured with explicit custom models
        for (const [providerID, provider] of Object.entries(providers)) {
          const id = ProviderID.make(providerID)
          if (!isProviderAllowed(id)) continue
          const apiKey = provider.key
          if (!apiKey) continue

          const devEntry = modelsDev[providerID]
          if (!devEntry) continue
          const npm =
            cfg.provider?.[providerID]?.npm ??
            (provider.wire_api === "responses"
              ? "@ai-sdk/openai"
              : devEntry.npm ?? defaultProviderNpm(provider.wire_api))
          if (!supportsOpenAICompatibleModelDiscovery(npm)) continue

          // skip if user already configured custom models for this provider
          if (Object.keys(cfg.provider?.[providerID]?.models ?? {}).length > 0) continue

          const baseURL =
            nonEmptyString(provider.options?.baseURL) ??
            nonEmptyString(devEntry.api)
          if (!baseURL) continue

          const discovered = yield* Effect.promise(() =>
            discoverOpenAICompatibleModelIDs({ baseURL, apiKey }),
          )
          if (!discovered) continue
          const discoveredModels = filterDiscoveredOpenAICompatibleModels(id, discovered.models)
          if (discoveredModels.length === 0) continue

          provider.options = { ...provider.options, baseURL: discovered.baseURL }

          for (const modelID of discoveredModels) {
            if (provider.models[modelID]) continue
            const capabilityModelID = CodexModel.capabilityModelID(modelID)
            const metadataModel = findKnownModelMetadataInCatalog(modelsDev, materialized, modelID, capabilityModelID)
            provider.models[modelID] = {
              id: ModelID.make(modelID),
              providerID: id,
              name: metadataModel?.name ?? modelID,
              family: metadataModel?.family ?? "",
              backend_semantics: metadataModel?.backend_semantics,
              capability_model_id: metadataModel?.capability_model_id ?? capabilityModelID,
              reasoning_efforts: metadataModel?.reasoning_efforts,
              api: { id: modelID, url: devEntry.api ?? "", npm },
              status: "active",
              headers: {},
              options: {},
              cost: metadataModel?.cost ?? { input: 0, output: 0, cache: { read: 0, write: 0 } },
              limit: {
                context: metadataModel?.limit?.context ?? 131072,
                output: metadataModel?.limit?.output ?? 16384,
              },
              capabilities: {
                temperature: metadataModel?.capabilities?.temperature ?? true,
                reasoning: metadataModel?.capabilities?.reasoning ?? false,
                attachment: metadataModel?.capabilities?.attachment ?? false,
                toolcall: metadataModel?.capabilities?.toolcall ?? true,
                input: {
                  text: metadataModel?.capabilities?.input?.text ?? true,
                  audio: metadataModel?.capabilities?.input?.audio ?? false,
                  image: metadataModel?.capabilities?.input?.image ?? false,
                  video: metadataModel?.capabilities?.input?.video ?? false,
                  pdf: metadataModel?.capabilities?.input?.pdf ?? false,
                },
                output: {
                  text: metadataModel?.capabilities?.output?.text ?? true,
                  audio: metadataModel?.capabilities?.output?.audio ?? false,
                  image: metadataModel?.capabilities?.output?.image ?? false,
                  video: metadataModel?.capabilities?.output?.video ?? false,
                  pdf: metadataModel?.capabilities?.output?.pdf ?? false,
                },
                interleaved: metadataModel?.capabilities?.interleaved ?? false,
                // Do not inherit reasoning_protocol for API-discovered models:
                // the protocol is backend-specific and should not cross providers.
                reasoning_protocol: undefined,
              },
              release_date: metadataModel?.release_date ?? "",
              variants: {},
            }
          }
        }
        }

        // plugin auth loader - database now has entries for config providers
        for (const plugin of plugins) {
          if (!plugin.auth) continue
          const providerID = ProviderID.make(plugin.auth.provider)
          if (disabled.has(providerID)) continue

          const stored = yield* auth.get(providerID).pipe(Effect.orDie)
          if (!stored) continue
          if (!plugin.auth.loader) continue

          const options = yield* Effect.promise(() =>
            plugin.auth!.loader!(
              () => bridge.promise(auth.get(providerID).pipe(Effect.orDie)) as any,
              getDatabaseProvider(plugin.auth!.provider)!,
            ),
          )
          const opts = options ?? {}
          const patch: Partial<Info> = providers[providerID] ? { options: opts } : { source: "custom", options: opts }
          mergeProvider(providerID, patch)
        }

        for (const [id, fn] of Object.entries(custom(dep))) {
          const providerID = ProviderID.make(id)
          if (disabled.has(providerID)) continue
          const data = getDatabaseProvider(providerID)
          if (!data) {
            log.error("Provider does not exist in model list " + providerID)
            continue
          }
          const result = yield* fn(data)
          if (result && (result.autoload || providers[providerID])) {
            if (result.getModel) modelLoaders[providerID] = result.getModel
            if (result.vars) varsLoaders[providerID] = result.vars
            if (result.discoverModels) discoveryLoaders[providerID] = result.discoverModels
            const opts = result.options ?? {}
            const patch: Partial<Info> = providers[providerID] ? { options: opts } : { source: "custom", options: opts }
            mergeProvider(providerID, patch)
          }
        }

        // load config - re-apply with updated data
        for (const [id, provider] of configProviders) {
          const providerID = ProviderID.make(id)
          const partial: Partial<Info> = { source: "config" }
          if (provider.env) partial.env = provider.env
          if (provider.name) partial.name = provider.name
          if (provider.wire_api) partial.wire_api = provider.wire_api
          if (provider.backend_semantics) partial.backend_semantics = provider.backend_semantics
          if (provider.search_model) partial.search_model = provider.search_model
          if (provider.hosted_web_search !== undefined) partial.hosted_web_search = provider.hosted_web_search
          if (provider.options || discoveredBaseURLs[id])
            partial.options = mergeDeep(provider.options ?? {}, discoveredBaseURLs[id] ? { baseURL: discoveredBaseURLs[id] } : {})
          mergeProvider(providerID, partial)
        }

        const gitlab = ProviderID.make("gitlab")
        if (discoveryLoaders[gitlab] && providers[gitlab] && isProviderAllowed(gitlab)) {
          yield* Effect.promise(async () => {
            try {
              const discovered = await discoveryLoaders[gitlab]()
              for (const [modelID, model] of Object.entries(discovered)) {
                if (!providers[gitlab].models[modelID]) {
                  providers[gitlab].models[modelID] = model
                }
              }
            } catch (e) {
              log.warn("state discovery error", { id: "gitlab", error: e })
            }
          })
        }

        for (const [id, provider] of Object.entries(providers)) {
          const providerID = ProviderID.make(id)
          if (!isProviderAllowed(providerID)) {
            delete providers[providerID]
            continue
          }

          const configProvider = cfg.provider?.[providerID]

          for (const [modelID, model] of Object.entries(provider.models)) {
            model.api.id = model.api.id ?? model.id ?? modelID
            const removed =
              modelID === "gpt-5-chat-latest" ||
              (providerID === ProviderID.openrouter && modelID === "openai/gpt-5-chat") ||
              model.status === "deprecated" ||
              (configProvider?.blacklist && configProvider.blacklist.includes(modelID)) ||
              (configProvider?.whitelist && !configProvider.whitelist.includes(modelID))
            if (removed) delete provider.models[modelID]
            if (model.status === "alpha") {
              if (!removed) {
                const experimental = experimentalProviders[providerID] ?? { ...provider, models: {} }
                experimental.models[modelID] = model
                experimentalProviders[providerID] = experimental
              }
              if (!Flag.OPENCODE_ENABLE_EXPERIMENTAL_MODELS) delete provider.models[modelID]
            }

            const configModel = configProvider?.models?.[modelID]
            const configuredBackendSemantics = configModel?.backend_semantics ?? configProvider?.backend_semantics
            if (configuredBackendSemantics) model.backend_semantics = configuredBackendSemantics

            const configuredHostedWebSearch = configModel?.hosted_web_search ?? configProvider?.hosted_web_search
            if (configuredHostedWebSearch !== undefined) model.hosted_web_search = configuredHostedWebSearch

            // Global model_capabilities — highest layer of the three-layer merge
            // (models.dev < provider config < model_capabilities). Matched entries
            // arrive least-specific first; apply in order so the longest key wins.
            const capabilityEntries = ModelDefaults.matchModelCapabilityEntries(cfg.model_capabilities, {
              providerID,
              modelID,
              apiID: model.api.id ?? model.id ?? modelID,
            })
            let capabilityVariants: Record<string, any> | undefined
            let capabilitiesOverrideVariants = false
            for (const entry of capabilityEntries) {
              if (entry.backend_semantics) {
                model.backend_semantics = entry.backend_semantics
                capabilitiesOverrideVariants = true
              }
              if (entry.reasoning_efforts) {
                model.reasoning_efforts = [...entry.reasoning_efforts]
                capabilitiesOverrideVariants = true
              }
              if (entry.reasoning_protocol) model.capabilities.reasoning_protocol = entry.reasoning_protocol
              if (entry.sampling) model.sampling = { ...model.sampling, ...entry.sampling }
              if (entry.default_variant) model.default_variant = entry.default_variant
              if (entry.default_effort) model.default_effort = entry.default_effort
              if (entry.variants) {
                capabilityVariants = mergeDeep(capabilityVariants ?? {}, entry.variants)
                capabilitiesOverrideVariants = true
              }
            }

            if (configuredBackendSemantics || capabilitiesOverrideVariants) {
              model.variants = mapValues(ProviderTransform.variants(model), (v) => v)
            } else if (!model.variants || Object.keys(model.variants).length === 0) {
              model.variants = mapValues(ProviderTransform.variants(model), (v) => v)
            }

            const codexLimit =
              model.backend_semantics === "codex" && !configModel?.limit
                ? ProviderTransform.codexLimit(model.capability_model_id ?? model.api.id)
                : undefined
            if (codexLimit) model.limit = codexLimit

            const variantOverrides = mergeDeep(configModel?.variants ?? {}, capabilityVariants ?? {})
            if (Object.keys(variantOverrides).length > 0 && model.variants) {
              const merged = mergeDeep(model.variants, variantOverrides)
              model.variants = mapValues(
                pickBy(merged, (v) => !v.disabled),
                (v) => omit(v, ["disabled"]),
              )
            }
          }

          if (Object.keys(provider.models).length === 0) {
            delete providers[providerID]
            continue
          }

          log.info("found", { providerID })
        }

        const builtState: State = {
          models: languages,
          providers,
          experimentalProviders,
          sdk,
          modelLoaders,
          varsLoaders,
          sourceRevisions,
          rustTransportEnabled,
          maxConnectionsDefault,
          transportProfiles: new Map(),
          schedulerOptions,
        }
        if (shareKey && !sharedProjectStates.has(shareKey)) {
          sharedProjectStates.set(shareKey, { state: builtState, refCount: 1 })
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              const current = sharedProjectStates.get(shareKey)
              if (!current || current.state !== builtState) return
              current.refCount -= 1
              if (current.refCount <= 0) sharedProjectStates.delete(shareKey)
            }),
          )
        }
        return builtState
      }),
    )

    const freshness = Semaphore.makeUnsafe(1)
    const resolveFreshState = (): Effect.Effect<State> =>
      Effect.gen(function* () {
        const current = yield* InstanceState.get(state)
        const latest = yield* readSourceRevisions()
        if (
          current.sourceRevisions.auth === latest.auth &&
          current.sourceRevisions.models === latest.models
        )
          return current
        yield* InstanceState.invalidate(state)
        return yield* Effect.suspend(resolveFreshState)
      })
    const freshState = Effect.fnUntraced(function* () {
      const current = yield* InstanceState.get(state)
      const latest = yield* readSourceRevisions()
      if (
        current.sourceRevisions.auth === latest.auth &&
        current.sourceRevisions.models === latest.models
      )
        return current
      return yield* freshness.withPermits(1)(resolveFreshState())
    })

    const list = Effect.fn("Provider.list")(function* (options?: { includeExperimental?: boolean }) {
      const current = yield* freshState()
      if (!options?.includeExperimental) return current.providers
      const providers = { ...current.providers }
      for (const [providerID, experimental] of Object.entries(current.experimentalProviders)) {
        const id = ProviderID.make(providerID)
        const provider = providers[id]
        providers[id] = provider
          ? { ...provider, models: { ...provider.models, ...experimental.models } }
          : experimental
      }
      return providers
    })
    const invalidate = Effect.fn("Provider.invalidate")(() => InstanceState.invalidate(state))

    function resolveProviderRequestOptions(model: Model, s: State, envs: Record<string, string | undefined>) {
      const provider = s.providers[model.providerID]
      const options = { ...provider.options }

      if (model.providerID === "google-vertex" && !model.api.npm.includes("@ai-sdk/openai-compatible")) {
        delete options.fetch
      }

      if (model.api.npm.includes("@ai-sdk/openai-compatible") && options["includeUsage"] !== false) {
        options["includeUsage"] = true
      }

      const baseURL = iife(() => {
        let url = typeof options["baseURL"] === "string" && options["baseURL"] !== "" ? options["baseURL"] : model.api.url
        if (!url) return

        const loader = s.varsLoaders[model.providerID]
        if (loader) {
          const vars = loader(options)
          for (const [key, value] of Object.entries(vars)) {
            const field = "${" + key + "}"
            url = url.replaceAll(field, value)
          }
        }

        return url.replace(/\$\{([^}]+)\}/g, (item, key) => envs[String(key)] ?? item)
      })

      if (baseURL !== undefined) options["baseURL"] = baseURL
      if (options["apiKey"] === undefined && provider.key) options["apiKey"] = provider.key
      options["headers"] = normalizeHeaders(options["headers"], model.headers)
      return { provider, options }
    }

    async function resolveSDK(model: Model, s: State, envs: Record<string, string | undefined>) {
      try {
        using _ = log.time("getSDK", {
          providerID: model.providerID,
        })
        const { provider, options } = resolveProviderRequestOptions(model, s, envs)

        // Native Rust transport (experimental.rust_transport). Every provider
        // is eligible; a provider custom fetch always keeps its exact
        // HttpLimit-wrapped path — never the addon. Per-request Bun extensions
        // (tls/proxy/unix/verbose and unknown keys) still delegate inside the
        // adapter; provider-level tls/proxy options map to an immutable addon
        // profile instead. The off path never constructs the addon.
        const providerFetch: typeof fetch | undefined =
          typeof options["fetch"] === "function" ? options["fetch"] : undefined
        const nativeEligible =
          providerFetch === undefined && NativeTransportGating.eligible({ enabled: s.rustTransportEnabled })
        const profile = nativeEligible ? transportProfileFor(model.providerID, options, s) : undefined
        // A pinned proxy must never be silently bypassed. When the addon cannot
        // register the profile (an old addon without configureTls) the request falls
        // back to Bun fetch, and delegated requests (FormData/Request inputs) always
        // do; inject the pinned proxy into that fallback so every path honors it.
        // Bun fetch supports init.proxy for http and https (CONNECT).
        const pinnedProxy =
          nativeEligible && typeof options["proxy"] === "string" && options["proxy"].trim() !== ""
            ? options["proxy"].trim()
            : null
        const fallbackFetch: typeof fetch = (() => {
          if (pinnedProxy === null) return fetch
          const wrapped = (input: RequestInfo | URL, init?: RequestInit) =>
            fetch(input, { ...init, proxy: pinnedProxy } as RequestInit)
          const preconnect = (fetch as unknown as { preconnect?: unknown }).preconnect
          if (typeof preconnect === "function") Object.assign(wrapped, { preconnect: preconnect.bind(fetch) })
          return wrapped as typeof fetch
        })()
        const baseFetch =
          providerFetch ??
          NativeTransport.resolveFetch({
            enabled: profile?.usable ?? false,
            fallback: fallbackFetch,
            tlsProfile: profile?.profileId,
            httpVersion: profile?.httpVersion,
          })
        // Provider-level transport options are consumed here; never leak them
        // into an SDK factory that does not understand them.
        delete options["tls"]
        delete options["proxy"]
        delete options["httpVersion"]

        // The channel marker rides the SDK cache key so a rust-backed SDK is
        // never reused for the Bun/custom path (or vice versa) across flag or
        // addon-state flips; the tls profile, http version and pinned proxy ride it too so
        // distinct transport configurations never share an SDK.
        const transport = providerFetch !== undefined ? "custom" : profile?.usable === true ? "rust" : pinnedProxy !== null ? "bun-proxy" : "bun"

        // One shared default for every channel: delegation.max_concurrent
        // (128). An explicit provider option or the env flag still wins.
        const maxConnections = HttpLimit.resolveMaxConnections(options["maxConnections"], s.maxConnectionsDefault)
        delete options["maxConnections"]

        const key = Hash.fast(
          JSON.stringify({
            providerID: model.providerID,
            npm: model.api.npm,
            options,
            transport,
            tlsProfile: profile?.profileId ?? 0,
            httpVersion: profile?.httpVersion ?? "auto",
            pinnedProxy,
          }),
        )
        const existing = s.sdk.get(key)
        if (existing) return existing

        const chunkTimeout = options["chunkTimeout"] ?? 300_000
        const rawHeaderTimeout = options["headerTimeout"]
        delete options["chunkTimeout"]
        delete options["headerTimeout"]
        // G1: the header deadline now lives INSIDE HttpLimit.wrapFetch, after
        // permit grant — queue wait no longer consumes the header budget.
        const headerTimeoutMs: number | false | undefined =
          rawHeaderTimeout === false
            ? false
            : typeof rawHeaderTimeout === "number"
              ? rawHeaderTimeout
              : rawHeaderTimeout == null
                ? 300_000
                : undefined
        const customFetch = HttpLimit.wrapFetch(baseFetch, maxConnections, {
          ...s.schedulerOptions,
          headerTimeoutMs,
          hooks: {
            onLimitConflict: (kept, requested) => {
              const key = `limit\0${kept}\0${requested}`
              if (httpGateConflictWarned.has(key)) return
              httpGateConflictWarned.add(key)
              log.warn("http gate limit conflict: keeping the creation-time limit", {
                providerID: model.providerID,
                kept,
                requested,
              })
            },
            onConfigConflict: (origin, kept, requested) => {
              const key = `config\0${origin}\0${kept}\0${requested}`
              if (httpGateConflictWarned.has(key)) return
              httpGateConflictWarned.add(key)
              log.warn("http gate config conflict: keeping the creation-time scheduler config; restart to change it", {
                providerID: model.providerID,
                origin,
                kept,
                requested,
              })
            },
          },
        })
        const replayTransport = () =>
          ResponsesTransport.make({
            providerID: model.providerID,
            modelID: model.id,
            wireModelID: model.api.id,
            baseURL: options["baseURL"],
            apiKey: options["apiKey"],
            headers: options["headers"],
            // Replay keeps the PRE-GATE fetch: HttpLimit.wrapFetch is always a
            // function and ResponsesTransport structurally rejects any custom
            // fetch for provider-v2 replay. The gate bounds the main model path;
            // replay preserves its pre-gate semantics (chimera deviation from
            // alchimia, which wired the wrapped fetch here).
            fetch: providerFetch,
            timeout: options["timeout"],
            chunkTimeout,
          })

        options["fetch"] = async (input: any, init?: BunFetchRequestInit) => {
          const fetchFn = customFetch ?? fetch
          const opts = init ?? {}
          const chunkAbortCtl = typeof chunkTimeout === "number" && chunkTimeout > 0 ? new AbortController() : undefined

          const signals: AbortSignal[] = []

          if (opts.signal) signals.push(opts.signal)
          if (chunkAbortCtl) signals.push(chunkAbortCtl.signal)

          if (options["timeout"] !== undefined && options["timeout"] !== null && options["timeout"] !== false)
            signals.push(AbortSignal.timeout(options["timeout"]))

          const combined = signals.length === 0 ? null : signals.length === 1 ? signals[0] : AbortSignal.any(signals)
          if (combined) opts.signal = combined
          const remoteCompaction =
            opts.method === "POST" && typeof opts.body === "string"
              ? inspectRemoteCompactionRequest(opts.body)
              : "none"
          if (remoteCompaction !== "none" && (model.wire_api ?? provider.wire_api) !== "responses") {
            throw new Error("Remote compaction replay requires the Responses wire API")
          }
          if (remoteCompaction !== "none" && typeof opts.body === "string") {
            const transport = replayTransport()
            const rewritten = rewriteRemoteCompactionRequest(
              opts.body,
              bindingFromTransportIdentity(transport.identity),
            )
            if (rewritten.envelope === "provider-v2" && !transport.identity.replay.eligible) {
              throw new Error(`Remote compaction replay is unavailable: ${transport.identity.replay.reason}`)
            }
            opts.body = rewritten.body
            if (rewritten.envelope === "provider-v2") {
              const headers = new Headers(opts.headers)
              headers.set("x-codex-beta-features", "remote_compaction_v2")
              opts.headers = headers
            }
          }

          // Strip openai itemId metadata following what codex does
          if (
            (model.api.npm === "@ai-sdk/openai" ||
              model.api.npm === "@ai-sdk/azure" ||
              model.api.npm === "@ai-sdk/amazon-bedrock/mantle" ||
              model.api.npm === "@ai-sdk/github-copilot") &&
            opts.body &&
            opts.method === "POST"
          ) {
            const body = JSON.parse(opts.body as string)
            const keepIds = body.store === true
            if (!keepIds && Array.isArray(body.input)) {
              for (const item of body.input) {
                if ("id" in item) {
                  delete item.id
                }
              }
              opts.body = JSON.stringify(body)
            }
          }
          if (provider.source === "config" && model.headers) {
            const userAgent = new Headers(model.headers).get("user-agent")
            if (userAgent) opts.headers = normalizeHeaders(opts.headers, { "user-agent": userAgent })
          }

          const res = await fetchFn(input, {
            ...opts,
            // @ts-ignore see here: https://github.com/oven-sh/bun/issues/16682
            timeout: false,
          })

          const rewrittenRes = shouldRewriteRelayReasoningEvents(model, model.wire_api ?? provider.wire_api)
            ? rewriteRelayReasoningEvents(res)
            : res

          if (!chunkAbortCtl) return rewrittenRes
          return wrapSSE(rewrittenRes, chunkTimeout, chunkAbortCtl)
        }

        const bundledLoader = BUNDLED_PROVIDERS[model.api.npm]
        if (bundledLoader) {
          log.info("using bundled provider", {
            providerID: model.providerID,
            pkg: model.api.npm,
          })
          const factory = await bundledLoader()
          const loaded = factory({
            name: model.providerID,
            ...options,
          })
          s.sdk.set(key, loaded)
          return loaded as BundledSDK
        }

        let installedPath: string
        if (!model.api.npm.startsWith("file://")) {
          const item = await Effect.runPromise(npm.add(model.api.npm))
          const entrypoint = Option.getOrUndefined(item.entrypoint)
          if (!entrypoint) throw new Error(`Package ${model.api.npm} has no import entrypoint`)
          installedPath = entrypoint
        } else {
          log.info("loading local provider", { pkg: model.api.npm })
          installedPath = model.api.npm
        }

        // `installedPath` is a local entry path or an existing `file://` URL. Normalize
        // only path inputs so Node on Windows accepts the dynamic import.
        const importSpec = installedPath.startsWith("file://") ? installedPath : pathToFileURL(installedPath).href
        const mod = await import(importSpec)

        const fn = mod[Object.keys(mod).find((key) => key.startsWith("create"))!]
        const loaded = fn({
          name: model.providerID,
          ...options,
        })
        s.sdk.set(key, loaded)
        return loaded as BundledSDK
      } catch (e) {
        throw new InitError({ providerID: model.providerID }, { cause: e })
      }
    }

    const getProvider = Effect.fn("Provider.getProvider")(function* (providerID: ProviderID) {
      return (yield* freshState()).providers[providerID]
    })

    const getModel = Effect.fn("Provider.getModel")(function* (providerID: ProviderID, modelID: ModelID) {
      const s = yield* freshState()
      const provider = s.providers[providerID]
      if (!provider) {
        const available = Object.keys(s.providers)
        const matches = fuzzysort.go(providerID, available, { limit: 3, threshold: -10000 })
        throw new ModelNotFoundError({ providerID, modelID, suggestions: matches.map((m) => m.target) })
      }

      const info = provider.models[modelID]
      if (!info) {
        const available = Object.keys(provider.models)
        const matches = fuzzysort.go(modelID, available, { limit: 3, threshold: -10000 })
        throw new ModelNotFoundError({ providerID, modelID, suggestions: matches.map((m) => m.target) })
      }
      return info
    })

    const getRequestOptions = Effect.fn("Provider.getRequestOptions")(function* (model: Model) {
      const s = yield* freshState()
      const envs = yield* env.all()
      const { options } = resolveProviderRequestOptions(model, s, envs)
      return {
        baseURL: typeof options["baseURL"] === "string" ? options["baseURL"] : undefined,
        apiKey: typeof options["apiKey"] === "string" ? options["apiKey"] : undefined,
        headers: options["headers"] as Record<string, string> | undefined,
      }
    })

    const getResponsesTransport = Effect.fn("Provider.getResponsesTransport")(function* (
      providerID: ProviderID,
      modelID: ModelID,
    ) {
      const s = yield* freshState()
      const provider = s.providers[providerID]
      const model = provider?.models[modelID]
      if (!model) throw new ModelNotFoundError({ providerID, modelID })
      const envs = yield* env.all()
      const resolved = resolveProviderRequestOptions(model, s, envs)
      return ResponsesTransport.make({
        providerID,
        modelID,
        wireModelID: model.api.id,
        baseURL: resolved.options["baseURL"],
        apiKey: resolved.options["apiKey"],
        headers: resolved.options["headers"],
        fetch: resolved.options["fetch"],
        timeout: resolved.options["timeout"],
        chunkTimeout: resolved.options["chunkTimeout"],
      })
    })
    const getLanguage = Effect.fn("Provider.getLanguage")(function* (model: Model) {
      const s = yield* freshState()
      const provider = s.providers[model.providerID]
      const canonical =
        provider?.models[model.id] ?? Object.values(provider?.models ?? {}).find((item) => item.id === model.id)
      if (!canonical) throw new ModelNotFoundError({ providerID: model.providerID, modelID: model.id })
      const envs = yield* env.all()
      const key = `${canonical.providerID}/${canonical.id}`
      if (s.models.has(key)) return s.models.get(key)!

      return yield* Effect.promise(async () => {
        const sdk = await resolveSDK(canonical, s, envs)

        try {
          const language = await (async () => {
            const wireAPI = canonical.wire_api ?? provider.wire_api
            if (wireAPI === "responses") {
              if (!sdk.responses)
                throw new Error(
                  `Provider ${canonical.providerID} uses wire_api \"responses\", but ${canonical.api.npm} does not expose a responses model`,
                )
              return sdk.responses(canonical.api.id)
            }
            if (wireAPI === "chat") {
              if (sdk.chat) return sdk.chat(canonical.api.id)
              if (sdk.chatModel) return sdk.chatModel(canonical.api.id)
              return sdk.languageModel(canonical.api.id)
            }
            if (s.modelLoaders[canonical.providerID])
              return s.modelLoaders[canonical.providerID](
                sdk,
                canonical.api.id,
                {
                  ...provider.options,
                  ...canonical.options,
                },
                canonical,
              )
            return sdk.languageModel(canonical.api.id)
          })()
          s.models.set(key, language)
          return language
        } catch (e) {
          if (e instanceof NoSuchModelError)
            throw new ModelNotFoundError(
              {
                modelID: canonical.id,
                providerID: canonical.providerID,
              },
              { cause: e },
            )
          throw e
        }
      })
    })

    const closest = Effect.fn("Provider.closest")(function* (providerID: ProviderID, query: string[]) {
      const s = yield* freshState()
      const provider = s.providers[providerID]
      if (!provider) return undefined
      for (const item of query) {
        for (const modelID of Object.keys(provider.models)) {
          if (modelID.includes(item)) return { providerID, modelID }
        }
      }
      return undefined
    })

    const getSmallModel = Effect.fn("Provider.getSmallModel")(function* (providerID: ProviderID) {
      const s = yield* freshState()
      const cfg = yield* config.get()

      if (cfg.small_model) {
        const parsed = parseModel(cfg.small_model)
        return yield* getModel(parsed.providerID, parsed.modelID)
      }

      const provider = s.providers[providerID]
      if (!provider) return undefined

      const experimental = yield* plugin.trigger<"experimental.provider.small_model">(
        "experimental.provider.small_model",
        { provider },
        { model: undefined },
      )
      if (experimental.model) {
        return {
          ...experimental.model,
          id: ModelID.make(experimental.model.id),
          providerID: ProviderID.make(experimental.model.providerID),
        }
      }

      let priority = [
        "claude-haiku-4-5",
        "claude-haiku-4.5",
        "3-5-haiku",
        "3.5-haiku",
        "gemini-3-flash",
        "gemini-2.5-flash",
        "gpt-5-nano",
      ]
      if (providerID.startsWith("opencode")) {
        priority = ["gpt-5-nano"]
      }
      if (providerID.startsWith("github-copilot")) {
        priority = ["gpt-5-mini", "claude-haiku-4.5", ...priority]
      }
      for (const item of priority) {
        if (providerID === ProviderID.amazonBedrock) {
          const crossRegionPrefixes = ["global.", "us.", "eu."]
          const candidates = Object.keys(provider.models).filter((m) => m.includes(item))

          const globalMatch = candidates.find((m) => m.startsWith("global."))
          if (globalMatch) return yield* getModel(providerID, ModelID.make(globalMatch))

          const region = provider.options?.region
          if (region) {
            const regionPrefix = region.split("-")[0]
            if (regionPrefix === "us" || regionPrefix === "eu") {
              const regionalMatch = candidates.find((m) => m.startsWith(`${regionPrefix}.`))
              if (regionalMatch) return yield* getModel(providerID, ModelID.make(regionalMatch))
            }
          }

          const unprefixed = candidates.find((m) => !crossRegionPrefixes.some((p) => m.startsWith(p)))
          if (unprefixed) return yield* getModel(providerID, ModelID.make(unprefixed))
        } else {
          for (const model of Object.keys(provider.models)) {
            if (model.includes(item)) return yield* getModel(providerID, ModelID.make(model))
          }
        }
      }

      return undefined
    })

    const defaultModel = Effect.fn("Provider.defaultModel")(function* () {
      const s = yield* freshState()
      const cfg = yield* config.get()
      if (cfg.model) return parseModel(cfg.model)

      const recent = yield* fs.readJson(path.join(Global.Path.state, "model.json")).pipe(
        Effect.map((x): { providerID: ProviderID; modelID: ModelID }[] => {
          if (!isRecord(x) || !Array.isArray(x.recent)) return []
          return x.recent.flatMap((item) => {
            if (!isRecord(item)) return []
            if (typeof item.providerID !== "string") return []
            if (typeof item.modelID !== "string") return []
            return [{ providerID: ProviderID.make(item.providerID), modelID: ModelID.make(item.modelID) }]
          })
        }),
        Effect.catch(() => Effect.succeed([] as { providerID: ProviderID; modelID: ModelID }[])),
      )
      for (const entry of recent) {
        const provider = s.providers[entry.providerID]
        if (!provider) continue
        if (!provider.models[entry.modelID]) continue
        return { providerID: entry.providerID, modelID: entry.modelID }
      }

      const provider = Object.values(s.providers).find((p) => !cfg.provider || Object.keys(cfg.provider).includes(p.id))
      if (!provider) throw new Error("no providers found")
      const [model] = sort(Object.values(provider.models))
      if (!model) throw new Error("no models found")
      return {
        providerID: provider.id,
        modelID: model.id,
      }
    })

    return Service.of({
      list,
      invalidate,
      getProvider,
      getModel,
      getLanguage,
      getRequestOptions,
      getResponsesTransport,
      closest,
      getSmallModel,
      defaultModel,
    })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    Layer.provide(AppFileSystem.defaultLayer),
    Layer.provide(Env.defaultLayer),
    Layer.provide(Config.defaultLayer),
    Layer.provide(Auth.defaultLayer),
    Layer.provide(Plugin.defaultLayer),
    Layer.provide(ModelsDev.defaultLayer),
    Layer.provide(Npm.defaultLayer),
  ),
)

/**
 * Test-only escape hatch: the raw provider layer without bundled dependencies.
 * Lets focused tests substitute a custom `ModelsDev` service (for example to
 * drive catalog refresh) without touching the process-global app runtime.
 */
export const baseLayer = layer

const priority = ["gpt-5", "claude-sonnet-4", "big-pickle", "gemini-3-pro"]
export function sort<T extends { id: string }>(models: T[]) {
  return sortBy(
    models,
    [(model) => priority.findIndex((filter) => model.id.includes(filter)), "desc"],
    [(model) => (model.id.includes("latest") ? 0 : 1), "asc"],
    [(model) => model.id, "desc"],
  )
}

export function parseModel(model: string) {
  const [providerID, ...rest] = model.split("/")
  return {
    providerID: ProviderID.make(providerID),
    modelID: ModelID.make(rest.join("/")),
  }
}

export const ModelNotFoundError = namedSchemaError("ProviderModelNotFoundError", {
  providerID: ProviderID,
  modelID: ModelID,
  suggestions: Schema.optional(Schema.Array(Schema.String)),
})

export const InitError = namedSchemaError("ProviderInitError", {
  providerID: ProviderID,
})

export * as Provider from "./provider"
