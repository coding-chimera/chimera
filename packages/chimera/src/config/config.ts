import * as Log from "@opencode-ai/core/util/log"
import path from "path"
import { pathToFileURL } from "url"
import os from "os"
import z from "zod"
import { mergeDeep } from "remeda"
import { Global } from "@opencode-ai/core/global"
import fsNode from "fs/promises"
import { NamedError } from "@opencode-ai/core/util/error"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Auth } from "../auth"
import { Env } from "../env"
import { applyEdits, modify } from "jsonc-parser"
import { type InstanceContext } from "../project/instance"
import { InstallationLocal, InstallationVersion } from "@opencode-ai/core/installation/version"
import { existsSync } from "fs"
import { Account } from "@/account/account"
import { isRecord } from "@/util/record"
import type { ConsoleState } from "./console-state"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { InstanceState } from "@/effect/instance-state"
import { Context, Duration, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { containsPath } from "../project/instance-context"
import { zod } from "@/util/effect-zod"
import { NonNegativeInt, PositiveInt, withStatics, type DeepMutable } from "@/util/schema"
import { ConfigAgent } from "./agent"
import { ConfigAttachment } from "./attachment"
import { ConfigBrowser } from "./browser"
import { ConfigCommand } from "./command"
import { ConfigDelegation } from "./delegation"
import { ConfigDiagnostics } from "./diagnostics"
import { ConfigFormatter } from "./formatter"
import { ConfigLayout } from "./layout"
import { ConfigLSP } from "./lsp"
import { ConfigManaged } from "./managed"
import { ConfigMemory } from "./memory"
import { ConfigMCP } from "./mcp"
import { ConfigModelID } from "./model-id"
import { ConfigParse } from "./parse"
import { ConfigPaths } from "./paths"
import { ConfigPermission } from "./permission"
import { ConfigPlugin } from "./plugin"
import { ConfigProvider } from "./provider"
import { ConfigServer } from "./server"
import { ConfigSkills } from "./skills"
import { ConfigToolSearch } from "./tool-search"
import { ConfigV2Compat } from "./v2-compat"
import { ConfigVariable } from "./variable"
import { Npm } from "@opencode-ai/core/npm"

const log = Log.create({ service: "config" })

// Custom merge function that concatenates array fields instead of replacing them
// Keep remeda's deep conditional merge type out of hot config-loading paths; TS profiling showed it dominates here.
function mergeConfig(target: Info, source: Info): Info {
  return mergeDeep(target, source) as Info
}

function mergeConfigConcatArrays(target: Info, source: Info): Info {
  const merged = mergeConfig(target, source)
  if (target.instructions && source.instructions) {
    merged.instructions = Array.from(new Set([...target.instructions, ...source.instructions]))
  }
  if (target.remote_compaction_models && source.remote_compaction_models) {
    merged.remote_compaction_models = Array.from(new Set([...target.remote_compaction_models, ...source.remote_compaction_models]))
  }
  return merged
}

function normalizeLoadedConfig(data: unknown, source: string) {
  if (!isRecord(data)) return data
  const copy = { ...data }
  const hadLegacy = "theme" in copy || "keybinds" in copy || "tui" in copy
  if (!hadLegacy) return copy
  delete copy.theme
  delete copy.keybinds
  delete copy.tui
  log.warn("tui keys in opencode config are deprecated; move them to tui.json", { path: source })
  return copy
}

const lowerConfig = (input: unknown, source: string) =>
  ConfigV2Compat.lower(normalizeLoadedConfig(input, source), source)

const parseConfig = (input: unknown, source: string) =>
  ConfigParse.effectSchema(Info, lowerConfig(input, source).value, source)

const decodeConfig = Effect.fnUntraced(function* (input: unknown, source: string) {
  const result = lowerConfig(input, source)
  yield* Effect.forEach(result.diagnostics, (diagnostic) =>
    Effect.logWarning("configuration compatibility diagnostic", {
      source,
      path: diagnostic.path,
      kind: diagnostic.kind,
      action: diagnostic.message,
    }),
  )
  return ConfigParse.effectSchema(Info, result.value, source)
})

async function substituteWellKnownRemoteConfig(input: { value: unknown; dir: string; source: string }) {
  if (!isRecord(input.value) || typeof input.value.url !== "string") return

  const url = await ConfigVariable.substitute({
    text: input.value.url,
    type: "virtual",
    dir: input.dir,
    source: input.source,
  })
  const headers = isRecord(input.value.headers)
    ? Object.fromEntries(
        await Promise.all(
          Object.entries(input.value.headers)
            .filter((entry): entry is [string, string] => typeof entry[1] === "string")
            .map(async ([key, value]) => [
              key,
              await ConfigVariable.substitute({
                text: value,
                type: "virtual",
                dir: input.dir,
                source: input.source,
              }),
            ]),
        ),
      )
    : undefined

  return { url, headers }
}

async function resolveLoadedPlugins<T extends { plugin?: ConfigPlugin.Spec[] }>(config: T, filepath: string) {
  if (!config.plugin) return config
  for (let i = 0; i < config.plugin.length; i++) {
    // Normalize path-like plugin specs while we still know which config file declared them.
    // This prevents `./plugin.ts` from being reinterpreted relative to some later merge location.
    config.plugin[i] = await ConfigPlugin.resolvePluginSpec(config.plugin[i], filepath)
  }
  return config
}

export const Server = ConfigServer.Server.zod
export const Layout = ConfigLayout.Layout.zod
export type Layout = ConfigLayout.Layout

const LogLevelRef = Schema.Literals(["DEBUG", "INFO", "WARN", "ERROR"]).annotate({
  identifier: "LogLevel",
  description: "Log level",
})

// The Effect Schema is the canonical source of truth. The `.zod` compatibility
// surface is derived so existing Hono validators keep working without a parallel
// Zod definition.
//
// The walker emits `z.object({...})` which is non-strict by default. Config
// historically uses `.strict()` (additionalProperties: false in openapi.json),
// so layer that on after derivation.  Re-apply the Config ref afterward
// since `.strict()` strips the walker's meta annotation.
export const Info = Schema.Struct({
  $schema: Schema.optional(Schema.String).annotate({
    description: "JSON schema reference for configuration validation",
  }),
  shell: Schema.optional(Schema.String).annotate({
    description: "Default shell to use for terminal and bash tool",
  }),
  logLevel: Schema.optional(LogLevelRef).annotate({ description: "Log level" }),
  server: Schema.optional(ConfigServer.Server).annotate({
    description: "Server configuration for chimera serve and web commands",
  }),
  command: Schema.optional(Schema.Record(Schema.String, ConfigCommand.Info)).annotate({
    description: "Command configuration, see https://coding-chimera.github.io/chimera/docs/commands",
  }),
  skills: Schema.optional(ConfigSkills.Info).annotate({ description: "Additional skill folder paths" }),
  watcher: Schema.optional(
    Schema.Struct({
      ignore: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
    }),
  ),
  snapshot: Schema.optional(Schema.Boolean).annotate({
    description:
      "Enable or disable snapshot tracking. When false, filesystem snapshots are not recorded and undoing or reverting will not undo/redo file changes. Defaults to true.",
  }),
  // User-facing plugin config is stored as Specs; provenance gets attached later while configs are merged.
  plugin: Schema.optional(Schema.mutable(Schema.Array(ConfigPlugin.Spec))),
  share: Schema.optional(Schema.Literals(["manual", "auto", "disabled"])).annotate({
    description:
      "Control sharing behavior:'manual' allows manual sharing via commands, 'auto' enables automatic sharing, 'disabled' disables all sharing",
  }),
  autoshare: Schema.optional(Schema.Boolean).annotate({
    description: "@deprecated Use 'share' field instead. Share newly created sessions automatically",
  }),
  autoupdate: Schema.optional(Schema.Union([Schema.Boolean, Schema.Literal("notify")])).annotate({
    description:
      "Automatically update to the latest version. Set to true to auto-update, false to disable, or 'notify' to show update notifications",
  }),
  disabled_providers: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "Disable providers that are loaded automatically",
  }),
  enabled_providers: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "When set, ONLY these providers will be enabled. All other providers will be ignored",
  }),
  free_models: Schema.optional(Schema.Boolean).annotate({
    description:
      "Allow providers to expose free-of-charge models without a configured credential (currently the opencode provider's anonymous free tier). Set to false in restricted environments (for example corporate intranets) where external free models must not be used: without a credential the provider is not loaded at all, and with a credential its $0 models are hidden. Defaults to true",
  }),
  ultra_models: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description:
      "Deprecated: ultra is now advertised on every model, so this key no longer affects behavior. Kept only so existing configs parse without error; entries are ignored.",
  }),
  remote_compaction_models: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description:
      "Model names eligible for remote compaction (OpenAI Responses API compaction). Matched against the model api id exactly or as a versioned prefix (\"<entry>-...\"), case-insensitively; extends the built-in trusted defaults.",
  }),
  model_capabilities: Schema.optional(Schema.Record(Schema.String, ConfigProvider.ModelCapabilityOverrides)).annotate({
    description:
      "Global model capability overrides — the highest priority layer of the three-layer merge (models.dev < provider config < model_capabilities). Keys match case-insensitively as substrings against `<providerID>/<modelID>`, `<modelID>`, and the model api id; the longest matching key wins. Overrides sampling, reasoning_protocol, reasoning_efforts, backend_semantics, variants, default_variant, and default_effort.",
  }),
  model: Schema.optional(ConfigModelID).annotate({
    description: "Model to use in the format of provider/model, eg anthropic/claude-2",
  }),
  small_model: Schema.optional(ConfigModelID).annotate({
    description: "Small model to use for tasks like title generation in the format of provider/model",
  }),
  default_agent: Schema.optional(Schema.String).annotate({
    description:
      "Default agent to use when none is specified. Must be a primary agent. Falls back to 'build' if not set or if the specified agent is invalid.",
  }),
  subagent_depth: Schema.optional(NonNegativeInt).annotate({
    description:
      "Accepted for compatibility with OpenCode V2 configuration. Chimera controls delegation depth through `delegation.max_depth`; this field is parsed but has no runtime effect.",
  }),
  username: Schema.optional(Schema.String).annotate({
    description: "Custom username to display in conversations instead of system username",
  }),
  mode: Schema.optional(
    Schema.StructWithRest(
      Schema.Struct({
        build: Schema.optional(ConfigAgent.Info),
        plan: Schema.optional(ConfigAgent.Info),
      }),
      [Schema.Record(Schema.String, ConfigAgent.Info)],
    ),
  ).annotate({ description: "@deprecated Use `agent` field instead." }),
  agent: Schema.optional(
    Schema.StructWithRest(
      Schema.Struct({
        // primary
        plan: Schema.optional(ConfigAgent.Info),
        build: Schema.optional(ConfigAgent.Info),
        // subagent
        general: Schema.optional(ConfigAgent.Info),
        explore: Schema.optional(ConfigAgent.Info),
        // specialized
        title: Schema.optional(ConfigAgent.Info),
        summary: Schema.optional(ConfigAgent.Info),
        compaction: Schema.optional(ConfigAgent.Info),
      }),
      [Schema.Record(Schema.String, ConfigAgent.Info)],
    ),
  ).annotate({ description: "Agent configuration, see https://coding-chimera.github.io/chimera/docs/agents" }),
  provider: Schema.optional(Schema.Record(Schema.String, ConfigProvider.Info)).annotate({
    description: "Custom provider configurations and model overrides",
  }),
  mcp: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Union([
        ConfigMCP.Info,
        // Matches the legacy `{ enabled: false }` form used to disable a server.
        Schema.Struct({ enabled: Schema.Boolean }),
      ]),
    ),
  ).annotate({ description: "MCP (Model Context Protocol) server configurations" }),
  formatter: Schema.optional(ConfigFormatter.Info).annotate({
    description:
      "Enable or configure formatters. Omit or set to false to disable, true to enable built-ins, or an object to enable built-ins with overrides.",
  }),
  lsp: Schema.optional(ConfigLSP.Info).annotate({
    description:
      "Enable or configure LSP servers. Omit or set to false to disable, true to enable built-ins, or an object to enable built-ins with overrides.",
  }),
  diagnostics: Schema.optional(ConfigDiagnostics.Info).annotate({
    description:
      "Post-mutation LSP diagnostics rendering behavior. Display-only dedupe against what the model already saw; oracle evidence always records the full diagnostics.",
  }),
  instructions: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "Additional instruction files or patterns to include",
  }),
  layout: Schema.optional(ConfigLayout.Layout).annotate({ description: "@deprecated Always uses stretch layout." }),
  permission: Schema.optional(ConfigPermission.Info),
  delegation: Schema.optional(ConfigDelegation.Info).annotate({
    description: "Subagent model delegation: named model profiles and role routes",
  }),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  attachment: Schema.optional(ConfigAttachment.Info).annotate({
    description: "Attachment handling configuration",
  }),
  browser: Schema.optional(ConfigBrowser.Info).annotate({
    description: "Browser tool launch settings (headless/headed)",
  }),
  tool_search: Schema.optional(ConfigToolSearch.Info).annotate({
    description:
      "Progressive tool disclosure: global on/off plus per-model overrides (models.<id> = true|false). qwen4-max defaults to off, exposing every deferred tool directly.",
  }),
  enterprise: Schema.optional(
    Schema.Struct({
      url: Schema.optional(Schema.String).annotate({ description: "Enterprise URL" }),
    }),
  ),
  tool_output: Schema.optional(
    Schema.Struct({
      max_lines: Schema.optional(PositiveInt).annotate({
        description: "Maximum lines of tool output before it is truncated and saved to disk (default: 2000)",
      }),
      max_bytes: Schema.optional(PositiveInt).annotate({
        description: "Maximum bytes of tool output before it is truncated and saved to disk (default: 51200)",
      }),
    }),
  ).annotate({
    description:
      "Thresholds for truncating tool output. When output exceeds either limit, the full text is written to the truncation directory and a preview is returned.",
  }),
  compaction: Schema.optional(
    Schema.Struct({
      auto: Schema.optional(Schema.Boolean).annotate({
        description: "Enable automatic compaction when context is full (default: true)",
      }),
      prune: Schema.optional(Schema.Boolean).annotate({
        description: "Enable pruning of old tool outputs (default: true)",
      }),
      tail_turns: Schema.optional(NonNegativeInt).annotate({
        description:
          "Number of recent user turns, including their following assistant/tool responses, to keep verbatim during compaction (default: 2)",
      }),
      preserve_recent_tokens: Schema.optional(NonNegativeInt).annotate({
        description: "Maximum number of tokens from recent turns to preserve verbatim after compaction",
      }),
      reserved: Schema.optional(NonNegativeInt).annotate({
        description: "Token buffer for compaction. Leaves enough window to avoid overflow during compaction.",
      }),
      remote: Schema.optional(Schema.Literals(["auto", "on", "off"])).annotate({
        description:
          "Use remote compaction automatically for supported OpenAI OAuth sessions or explicitly capable providers. on never bypasses provider and model capability opt-in; off prevents future remote compaction.",
      }),
      remote_protocol: Schema.optional(Schema.Literals(["auto", "v2", "legacy"])).annotate({
        description:
          "Select the remote compaction wire protocol. auto uses the explicitly authorized provider protocol order, v2 uses only Responses compaction v2, and legacy uses only /responses/compact.",
      }),
    }),
  ),
  memories: Schema.optional(ConfigMemory.Info).annotate({
    description: "Cross-session memory configuration. Disabled unless explicitly enabled.",
  }),
  experimental: Schema.optional(
    Schema.Struct({
      disable_paste_summary: Schema.optional(Schema.Boolean),
      batch_tool: Schema.optional(Schema.Boolean).annotate({ description: "Enable the batch tool" }),
      openTelemetry: Schema.optional(Schema.Boolean).annotate({
        description: "Enable OpenTelemetry spans for AI SDK calls (using the 'experimental_telemetry' flag)",
      }),
      primary_tools: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
        description: "Tools that should only be available to primary agents.",
      }),
      continue_loop_on_deny: Schema.optional(Schema.Boolean).annotate({
        description: "Continue the agent loop when a tool call is denied",
      }),
      mcp_timeout: Schema.optional(PositiveInt).annotate({
        description: "Timeout in milliseconds for model context protocol (MCP) requests",
      }),
      system_context: Schema.optional(Schema.Boolean).annotate({
        description:
          "Enable SystemContext source tracking and context epoch persistence for the system prompt: the first turn stores the assembled baseline and later turns reuse it, injecting source changes as an extra system message instead of rebuilding the baseline. When off, assembly is byte-identical to the default path and no epoch DB access happens.",
      }),
      llm_runtime: Schema.optional(Schema.Boolean).annotate({
        description:
          "Route eligible providers through the native @coding-chimera/llm route runtime instead of the AI SDK HTTP transport. Currently piloted for DeepSeek on the openai-compatible chat wire with API-key auth only; every other provider keeps the AI SDK path. When off, the default path is byte-identical and the llm package runtime is never constructed.",
      }),
      rust_transport: Schema.optional(Schema.Boolean).annotate({
        description:
          "Route model requests through the native HTTP transport (the chimera-transport addon) instead of Bun fetch. Applies to every provider without a custom fetch; https is carried when the addon advertises the tls capability, otherwise https requests delegate to Bun fetch. Defaults to off; OPENCODE_RUST_TRANSPORT=0 is a process-wide kill switch. When off, or when the addon is missing/incompatible, the existing Bun fetch path is kept unchanged. The HTTP gate defaults to delegation.max_concurrent (256) concurrent requests per origin for every channel; an explicit provider maxConnections option or OPENCODE_PROVIDER_HTTP_MAX_CONNECTIONS always takes priority.",
      }),
      read_dedup: Schema.optional(
        Schema.Struct({
          gpt_6_astra: Schema.optional(Schema.Boolean).annotate({
            description:
              "Enable read dedup for GPT-6 Astra models. Omit to keep dedup enabled; set false to disable Astra dedup only.",
          }),
        }).annotate({ description: "Read deduplication behavior for models that support it." }),
      ),
      astra_shell_guard: Schema.optional(Schema.Boolean).annotate({
        description:
          "Enable the shell worker rollback guard for GPT-6 Astra models. Omit to keep the guard enabled; set false to roll it back.",
      }),
      http_scheduler: Schema.optional(
        Schema.Struct({
          mode: Schema.optional(Schema.Literals(["fifo", "cfs"])).annotate({
            description:
              "Queue discipline for the per-origin HTTP permit gate. cfs (default) schedules per session flow with permit-time fairness; fifo is an explicit downgrade to the historical single queue.",
          }),
          default_weight: Schema.optional(PositiveInt).annotate({
            description: "CFS weight for flows absent from weights (default 1024).",
          }),
          weights: Schema.optional(Schema.Record(Schema.String, PositiveInt)).annotate({
            description:
              "Management-plane flow weights keyed by session flow id (from x-parent-session-id / x-session-affinity request headers).",
          }),
          admission_granularity_ms: Schema.optional(PositiveInt).annotate({
            description:
              "Virtual-time charge per admission (ms at weight 1024) that rotates same-wall-clock batch grants across flows. Default 1.",
          }),
          wakeup_credit_ms: Schema.optional(NonNegativeInt).annotate({
            description:
              "Bounded head start for a waking flow: its vruntime is clamped to at least min_vruntime - credit. Default 50.",
          }),
          max_debt_ms: Schema.optional(NonNegativeInt).annotate({
            description:
              "Bounded lag for a waking flow: its vruntime is clamped to at most min_vruntime + max_debt, so a long-idle flow is never parked far behind. Default 500.",
          }),
          tick_ms: Schema.optional(NonNegativeInt).annotate({
            description: "Periodic CFS accounting settle interval in ms; 0 disables the tick. Default 50.",
          }),
          max_queue_length: Schema.optional(PositiveInt).annotate({
            description:
              "Global queued-request ceiling; overflow rejects pre-send with QueueOverflowError (fetch is never called).",
          }),
          max_queue_bytes: Schema.optional(PositiveInt).annotate({
            description: "Global queued-body byte ceiling (strings counted as UTF-8).",
          }),
          per_flow_queue_bytes: Schema.optional(PositiveInt).annotate({
            description: "Per-flow queued-body byte ceiling.",
          }),
          queue_wait_timeout_ms: Schema.optional(PositiveInt).annotate({
            description:
              "Maximum queue wait before a pre-send QueueWaitTimeoutError; the timed-out request never reaches fetch.",
          }),
          permit_lease_ms: Schema.optional(NonNegativeInt).annotate({
            description:
              "Hard permit hold limit: on expiry the upstream request is cancelled and the JS permit freed (covers abandoned response bodies). 0 (default) disables the lease.",
          }),
          flow_retention_ms: Schema.optional(NonNegativeInt).annotate({
            description:
              "Idle-flow reclamation delay in ms (CFS): a flow with no queued requests and no active permits is dropped after this long idle, freeing its accounting. 0 disables reclamation. A key returning after reclamation starts as a new flow at min_vruntime. Default 30000.",
          }),
        }),
      ).annotate({
        description:
          "Per-origin HTTP permit scheduler for model requests. Defaults to CFS per-session-flow permit-time fairness (vruntime accounting, weighted admission, bounded wakeup credit/debt) plus queue ceilings, wait timeouts and an optional permit lease; set mode fifo to explicitly downgrade to the historical single queue. Flow identity comes from x-parent-session-id / x-session-affinity request headers.",
      }),
    }),
  ),
})
  .annotate({ identifier: "Config" })
  .pipe(
    withStatics((s) => {
      let cached: z.ZodType<DeepMutable<Schema.Schema.Type<typeof s>>> | undefined
      return {
        get zod() {
          return (cached ??= (zod(s) as unknown as z.ZodObject<any>)
            .extend({ memories: ConfigMemory.Info.zod.optional() })
            .strict()
            .meta({ ref: "Config" }) as unknown as z.ZodType<DeepMutable<Schema.Schema.Type<typeof s>>>)
        },
      }
    }),
  )

// Uses the shared `DeepMutable` from `@/util/schema`. See the definition
// there for why the local variant is needed over `Types.DeepMutable` from
// effect-smol (the upstream version collapses `unknown` to `{}`).
export type Info = DeepMutable<Schema.Schema.Type<typeof Info>> & {
  // plugin_origins is derived state, not a persisted config field. It keeps each winning plugin spec together
  // with the file and scope it came from so later runtime code can make location-sensitive decisions.
  plugin_origins?: ConfigPlugin.Origin[]
}

export type SourceCategory = "default" | "global" | "project" | "environment" | "account" | "managed"

export type ValueResolution = {
  value: unknown
  inherited: unknown
  source: SourceCategory
  inheritedSource: SourceCategory
  explicitAtWriteTarget: boolean
  writeTarget: {
    source: "project"
    format: "json" | "jsonc"
    exists: boolean
  }
}

type SourceEntry = {
  value: unknown
  source: SourceCategory
  writeTarget: boolean
}

type State = {
  config: Info
  directories: string[]
  deps: Fiber.Fiber<void, never>[]
  consoleState: ConsoleState
  sources: Map<string, SourceEntry[]>
  writeTarget: ValueResolution["writeTarget"]
}

export interface Interface {
  readonly get: () => Effect.Effect<Info>
  readonly getGlobal: () => Effect.Effect<Info>
  readonly getConsoleState: () => Effect.Effect<ConsoleState>
  readonly resolve: (path: string[]) => Effect.Effect<ValueResolution>
  readonly update: (config: Info) => Effect.Effect<void>
  readonly remove: (paths: string[][]) => Effect.Effect<void>
  readonly updateGlobal: (config: Info) => Effect.Effect<{ info: Info; changed: boolean }>
  readonly invalidate: () => Effect.Effect<void>
  readonly directories: () => Effect.Effect<string[]>
  readonly waitForDependencies: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Config") {}

function globalConfigFile() {
  const candidates = [
    `${ConfigPaths.APP_CONFIG_NAME}.jsonc`,
    `${ConfigPaths.APP_CONFIG_NAME}.json`,
    "opencode.jsonc",
    "opencode.json",
    "config.json",
  ].map((file) => path.join(Global.Path.config, file))
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  return candidates[0]
}

function projectConfigFile(dir: string) {
  const jsonc = path.join(dir, `${ConfigPaths.APP_CONFIG_NAME}.jsonc`)
  if (existsSync(jsonc)) return jsonc
  return path.join(dir, `${ConfigPaths.APP_CONFIG_NAME}.json`)
}

function patchJsonc(input: string, patch: unknown, path: string[] = []): string {
  if (!isRecord(patch)) {
    const edits = modify(input, path, patch, {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
      },
    })
    return applyEdits(input, edits)
  }

  return Object.entries(patch).reduce((result, [key, value]) => patchJsonc(result, value, [...path, key]), input)
}

function valueAtPath(input: unknown, path: string[]) {
  return path.reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), input)
}

function sourceKey(path: string[]) {
  return JSON.stringify(path)
}

function recordSources(
  target: Map<string, SourceEntry[]>,
  input: unknown,
  source: SourceCategory,
  writeTarget: boolean,
  path: string[] = [],
) {
  if (isRecord(input)) {
    for (const [key, value] of Object.entries(input)) recordSources(target, value, source, writeTarget, [...path, key])
    return
  }
  target.set(sourceKey(path), [...(target.get(sourceKey(path)) ?? []), { value: input, source, writeTarget }])
}

function removeJsonc(input: string, paths: string[][], source: string) {
  return paths.reduce((text, path) => {
    if (valueAtPath(ConfigParse.jsonc(text, source), path) === undefined) return text
    const removed = patchJsonc(text, undefined, path)
    return path.slice(0, -1).reduceRight((result, _key, index) => {
      const parent = path.slice(0, index + 1)
      const value = valueAtPath(ConfigParse.jsonc(result, source), parent)
      if (!isRecord(value) || Object.keys(value).length) return result
      return patchJsonc(result, undefined, parent)
    }, removed)
  }, input)
}

function writable(info: Info) {
  const { plugin_origins: _plugin_origins, ...next } = info
  return next
}

function writableGlobal(info: Info) {
  const next = writable(info)
  // When a user changes config from a value back to default in the Desktop app, we don't want to leave a blank `"shell": "",` key
  if ("shell" in next && next.shell === "") return { ...next, shell: undefined }
  return next
}

export const ConfigDirectoryTypoError = NamedError.create(
  "ConfigDirectoryTypoError",
  z.object({
    path: z.string(),
    dir: z.string(),
    suggestion: z.string(),
  }),
)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const authSvc = yield* Auth.Service
    const accountSvc = yield* Account.Service
    const env = yield* Env.Service
    const npmSvc = yield* Npm.Service

    const readConfigFile = (filepath: string) => fs.readFileStringSafe(filepath).pipe(Effect.orDie)

    const loadConfig = Effect.fnUntraced(function* (
      text: string,
      options: { path: string } | { dir: string; source: string },
    ) {
      const source = "path" in options ? options.path : options.source
      const expanded = yield* Effect.promise(() =>
        ConfigVariable.substitute(
          "path" in options ? { text, type: "path", path: options.path } : { text, type: "virtual", ...options },
        ),
      )
      const parsed = ConfigParse.jsonc(expanded, source)
      const data = yield* decodeConfig(parsed, source)
      if (!("path" in options)) return data

      yield* Effect.promise(() => resolveLoadedPlugins(data, options.path))
      if (!data.$schema) {
        data.$schema = "https://coding-chimera.github.io/chimera/schemas/config.json"
        const updated = text.replace(/^\s*\{/, '{\n  "$schema": "https://coding-chimera.github.io/chimera/schemas/config.json",')
        yield* fs.writeFileString(options.path, updated).pipe(Effect.catch(() => Effect.void))
      }
      return data
    })

    const loadFile = Effect.fnUntraced(function* (filepath: string) {
      log.info("loading", { path: filepath })
      const text = yield* readConfigFile(filepath)
      if (!text) return {} as Info
      return yield* loadConfig(text, { path: filepath })
    })

    const loadGlobal = Effect.fnUntraced(function* () {
      let result: Info = {}
      // Seed the default global config with the schema for editor completion, but avoid writing when the user
      // explicitly routes config through env-provided paths or content.
      if (!Flag.OPENCODE_CONFIG && !Flag.OPENCODE_CONFIG_DIR && !Flag.OPENCODE_CONFIG_CONTENT) {
        const file = globalConfigFile()
        if (!existsSync(file)) {
          yield* fs
            .writeWithDirs(file, JSON.stringify({ $schema: "https://coding-chimera.github.io/chimera/schemas/config.json" }, null, 2))
            .pipe(Effect.catch(() => Effect.void))
        }
      }
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, "config.json")))
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, "opencode.json")))
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, "opencode.jsonc")))
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, `${ConfigPaths.APP_CONFIG_NAME}.json`)))
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, `${ConfigPaths.APP_CONFIG_NAME}.jsonc`)))

      const legacy = path.join(Global.Path.config, "config")
      if (existsSync(legacy)) {
        yield* Effect.promise(() =>
          import(pathToFileURL(legacy).href, { with: { type: "toml" } })
            .then(async (mod) => {
              const { provider, model, ...rest } = mod.default
              if (provider && model) result.model = `${provider}/${model}`
              result["$schema"] = "https://coding-chimera.github.io/chimera/schemas/config.json"
              result = mergeConfig(result, rest)
              await fsNode.writeFile(path.join(Global.Path.config, "config.json"), JSON.stringify(result, null, 2))
              await fsNode.unlink(legacy)
            })
            .catch(() => {}),
        )
      }

      return result
    })

    const [cachedGlobal, invalidateGlobal] = yield* Effect.cachedInvalidateWithTTL(
      loadGlobal().pipe(
        Effect.tapError((error) =>
          Effect.sync(() => log.error("failed to load global config, using defaults", { error: String(error) })),
        ),
        Effect.orElseSucceed((): Info => ({})),
      ),
      Duration.infinity,
    )

    const getGlobal = Effect.fn("Config.getGlobal")(function* () {
      return yield* cachedGlobal
    })

    const ensureGitignore = Effect.fn("Config.ensureGitignore")(function* (dir: string) {
      const gitignore = path.join(dir, ".gitignore")
      const hasIgnore = yield* fs.existsSafe(gitignore)
      if (!hasIgnore) {
        yield* fs
          .writeFileString(
            gitignore,
            ["node_modules", "package.json", "package-lock.json", "bun.lock", ".gitignore"].join("\n"),
          )
          .pipe(
            Effect.catchIf(
              (e) => e.reason._tag === "PermissionDenied",
              () => Effect.void,
            ),
          )
      }
    })

    const loadInstanceState = Effect.fn("Config.loadInstanceState")(
      function* (ctx: InstanceContext) {
        const auth = yield* authSvc.all().pipe(Effect.orDie)

        let result: Info = {}
        const sources = new Map<string, SourceEntry[]>()
        const writeTargetFile = projectConfigFile(ctx.directory)
        const consoleManagedProviders = new Set<string>()
        let activeOrgName: string | undefined
        const pluginScopeForSource = Effect.fnUntraced(function* (source: string) {
          if (source.startsWith("http://") || source.startsWith("https://")) return "global"
          if (source === "OPENCODE_CONFIG_CONTENT") return "local"
          if (containsPath(source, ctx)) return "local"
          return "global"
        })

        const mergePluginOrigins = Effect.fnUntraced(function* (
          source: string,
          // mergePluginOrigins receives raw Specs from one config source, before provenance for this merge step
          // is attached.
          list: ConfigPlugin.Spec[] | undefined,
          // Scope can be inferred from the source path, but some callers already know whether the config should
          // behave as global or local and can pass that explicitly.
          kind?: ConfigPlugin.Scope,
        ) {
          if (!list?.length) return
          const hit = kind ?? (yield* pluginScopeForSource(source))
          // Merge newly seen plugin origins with previously collected ones, then dedupe by plugin identity while
          // keeping the winning source/scope metadata for downstream installs, writes, and diagnostics.
          const plugins = ConfigPlugin.deduplicatePluginOrigins([
            ...(result.plugin_origins ?? []),
            ...list.map((spec) => ({ spec, source, scope: hit })),
          ])
          result.plugin = plugins.map((item) => item.spec)
          result.plugin_origins = plugins
        })

        const merge = (
          source: string,
          next: Info,
          category: SourceCategory,
          kind?: ConfigPlugin.Scope,
        ) => {
          result = mergeConfigConcatArrays(result, next)
          recordSources(sources, next, category, source === writeTargetFile)
          return mergePluginOrigins(source, next.plugin, kind)
        }

        for (const [key, value] of Object.entries(auth)) {
          if (value.type === "wellknown") {
            const url = key.replace(/\/+$/, "")
            process.env[value.key] = value.token
            log.debug("fetching remote config", { url: `${url}/.well-known/chimera` })
            const response = yield* Effect.promise(() => fetch(`${url}/.well-known/chimera`))
            if (!response.ok) {
              throw new Error(`failed to fetch remote config from ${url}: ${response.status}`)
            }
            const wellknown = (yield* Effect.promise(() => response.json())) as {
              config?: Record<string, unknown>
              remote_config?: unknown
            }
            const remote = yield* Effect.promise(() =>
              substituteWellKnownRemoteConfig({
                value: wellknown.remote_config,
                dir: url,
                source: `${url}/.well-known/chimera`,
              }),
            )
            const fetchedConfig = remote
              ? ((yield* Effect.promise(async () => {
                  log.debug("fetching remote config", { url: remote.url })
                  const response = await fetch(remote.url, { headers: remote.headers })
                  if (!response.ok)
                    throw new Error(`failed to fetch remote config from ${remote.url}: ${response.status}`)
                  const data = await response.json()
                  return isRecord(data) && isRecord(data.config) ? data.config : data
                })) as Record<string, unknown>)
              : {}
            const remoteConfig = mergeConfig(wellknown.config ?? {}, fetchedConfig as Info)
            if (!remoteConfig.$schema) remoteConfig.$schema = "https://coding-chimera.github.io/chimera/schemas/config.json"
            const source = `${url}/.well-known/chimera`
            const next = yield* loadConfig(JSON.stringify(remoteConfig), {
              dir: path.dirname(source),
              source,
            })
            yield* merge(source, next, "managed", "global")
            log.debug("loaded remote config from well-known", { url })
          }
        }

        const global = yield* getGlobal()
        yield* merge(Global.Path.config, global, "global", "global")

        if (Flag.OPENCODE_CONFIG) {
          yield* merge(Flag.OPENCODE_CONFIG, yield* loadFile(Flag.OPENCODE_CONFIG), "environment")
          log.debug("loaded custom config", { path: Flag.OPENCODE_CONFIG })
        }

        if (!Flag.OPENCODE_DISABLE_PROJECT_CONFIG) {
          for (const name of ["opencode", ConfigPaths.APP_CONFIG_NAME]) {
            for (const file of yield* ConfigPaths.files(name, ctx.directory, ctx.worktree).pipe(Effect.orDie)) {
              yield* merge(file, yield* loadFile(file), "project", "local")
            }
          }
        }

        result.agent = result.agent || {}
        result.mode = result.mode || {}
        result.plugin = result.plugin || []

        const directories = yield* ConfigPaths.directories(ctx.directory, ctx.worktree)

        if (Flag.OPENCODE_CONFIG_DIR) {
          log.debug("loading config from OPENCODE_CONFIG_DIR", { path: Flag.OPENCODE_CONFIG_DIR })
        }

        const deps: Fiber.Fiber<void, never>[] = []

        for (const dir of directories) {
          if (dir.endsWith(ConfigPaths.APP_CONFIG_DIR) || dir === Flag.OPENCODE_CONFIG_DIR) {
            for (const file of ConfigPaths.APP_CONFIG_FILES) {
              const source = path.join(dir, file)
              log.debug(`loading config from ${source}`)
              yield* merge(source, yield* loadFile(source), "project")
              result.agent ??= {}
              result.mode ??= {}
              result.plugin ??= []
            }
          }

          yield* ensureGitignore(dir).pipe(Effect.orDie)

          const dep = yield* npmSvc
            .install(dir, {
              add: [
                {
                  name: "@opencode-ai/plugin",
                  version: InstallationLocal ? undefined : InstallationVersion,
                },
              ],
            })
            .pipe(
              Effect.exit,
              Effect.tap((exit) =>
                Exit.isFailure(exit)
                  ? Effect.sync(() => {
                      log.warn("background dependency install failed", { dir, error: String(exit.cause) })
                    })
                  : Effect.void,
              ),
              Effect.asVoid,
              Effect.forkDetach,
            )
          deps.push(dep)

          result.command = mergeDeep(result.command ?? {}, yield* Effect.promise(() => ConfigCommand.load(dir)))
          result.agent = mergeDeep(result.agent ?? {}, yield* Effect.promise(() => ConfigAgent.load(dir)))
          result.agent = mergeDeep(result.agent ?? {}, yield* Effect.promise(() => ConfigAgent.loadMode(dir)))
          // Auto-discovered plugins under `.chimera/plugin(s)` are already local files, so ConfigPlugin.load
          // returns normalized Specs and we only need to attach origin metadata here.
          const list = yield* Effect.promise(() => ConfigPlugin.load(dir))
          yield* mergePluginOrigins(dir, list)
        }

        if (process.env.OPENCODE_CONFIG_CONTENT) {
          const source = "OPENCODE_CONFIG_CONTENT"
          const next = yield* loadConfig(process.env.OPENCODE_CONFIG_CONTENT, {
            dir: ctx.directory,
            source,
          })
          yield* merge(source, next, "environment", "local")
          log.debug("loaded custom config from OPENCODE_CONFIG_CONTENT")
        }

        const activeAccount = Option.getOrUndefined(
          yield* accountSvc.active().pipe(Effect.catch(() => Effect.succeed(Option.none()))),
        )
        if (activeAccount?.active_org_id) {
          const accountID = activeAccount.id
          const orgID = activeAccount.active_org_id
          const url = activeAccount.url
          yield* Effect.gen(function* () {
            const [configOpt, tokenOpt] = yield* Effect.all(
              [accountSvc.config(accountID, orgID), accountSvc.token(accountID)],
              { concurrency: 2 },
            )
            if (Option.isSome(tokenOpt)) {
              process.env["OPENCODE_CONSOLE_TOKEN"] = tokenOpt.value
              yield* env.set("OPENCODE_CONSOLE_TOKEN", tokenOpt.value)
            }

            if (Option.isSome(configOpt)) {
              const source = `${url}/api/config`
              const next = yield* loadConfig(JSON.stringify(configOpt.value), {
                dir: path.dirname(source),
                source,
              })
              for (const providerID of Object.keys(next.provider ?? {})) {
                consoleManagedProviders.add(providerID)
              }
              yield* merge(source, next, "account", "global")
            }
          }).pipe(
            Effect.withSpan("Config.loadActiveOrgConfig"),
            Effect.catch((err) => {
              log.debug("failed to fetch remote account config", {
                error: err instanceof Error ? err.message : String(err),
              })
              return Effect.void
            }),
          )
        }

        const managedDir = ConfigManaged.managedConfigDir()
        if (existsSync(managedDir)) {
          for (const file of ConfigPaths.APP_CONFIG_FILES) {
            const source = path.join(managedDir, file)
            yield* merge(source, yield* loadFile(source), "managed", "global")
          }
        }

        // macOS managed preferences (.mobileconfig deployed via MDM) override everything
        const managed = yield* Effect.promise(() => ConfigManaged.readManagedPreferences())
        if (managed) {
          const next = yield* loadConfig(managed.text, {
            dir: path.dirname(managed.source),
            source: managed.source,
          })
          result = mergeConfigConcatArrays(result, next)
          recordSources(sources, next, "managed", false)
        }

        for (const [name, mode] of Object.entries(result.mode ?? {})) {
          result.agent = mergeDeep(result.agent ?? {}, {
            [name]: {
              ...mode,
              mode: "primary" as const,
            },
          })
        }

        if (Flag.OPENCODE_PERMISSION) {
          try {
            result.permission = mergeDeep(result.permission ?? {}, JSON.parse(Flag.OPENCODE_PERMISSION))
          } catch (err) {
            log.warn("OPENCODE_PERMISSION contains invalid JSON, skipping", { err })
          }
        }

        if (result.tools) {
          const perms: Record<string, ConfigPermission.Action> = {}
          for (const [tool, enabled] of Object.entries(result.tools)) {
            const action: ConfigPermission.Action = enabled ? "allow" : "deny"
            if (tool === "write" || tool === "edit" || tool === "patch") {
              perms.edit = action
              continue
            }
            perms[tool] = action
          }
          result.permission = mergeDeep(perms, result.permission ?? {})
        }

        if (!result.username) result.username = os.userInfo().username

        if (result.autoshare === true && !result.share) {
          result.share = "auto"
        }

        if (Flag.OPENCODE_DISABLE_AUTOCOMPACT) {
          result.compaction = { ...result.compaction, auto: false }
        }
        if (Flag.OPENCODE_DISABLE_PRUNE) {
          result.compaction = { ...result.compaction, prune: false }
        }

        return {
          config: result,
          directories,
          deps,
          sources,
          writeTarget: {
            source: "project" as const,
            format: writeTargetFile.endsWith(".jsonc") ? "jsonc" as const : "json" as const,
            exists: existsSync(writeTargetFile),
          },
          consoleState: {
            consoleManagedProviders: Array.from(consoleManagedProviders),
            activeOrgName,
            switchableOrgCount: 0,
          },
        }
      },
      Effect.provideService(AppFileSystem.Service, fs),
    )

    const state = yield* InstanceState.make<State>(
      Effect.fn("Config.state")(function* (ctx) {
        return yield* loadInstanceState(ctx).pipe(Effect.orDie)
      }),
    )

    const get = Effect.fn("Config.get")(function* () {
      return yield* InstanceState.use(state, (s) => s.config)
    })

    const resolve = Effect.fn("Config.resolve")(function* (path: string[]) {
      return yield* InstanceState.use(state, (s): ValueResolution => {
        const entries = s.sources.get(sourceKey(path)) ?? []
        const effective = entries.at(-1)
        const inherited = entries.filter((entry) => !entry.writeTarget).at(-1)
        return {
          value: valueAtPath(s.config, path),
          inherited: inherited?.value,
          source: effective?.source ?? "default",
          inheritedSource: inherited?.source ?? "default",
          explicitAtWriteTarget: entries.some((entry) => entry.writeTarget),
          writeTarget: s.writeTarget,
        }
      })
    })

    const directories = Effect.fn("Config.directories")(function* () {
      return yield* InstanceState.use(state, (s) => s.directories)
    })

    const getConsoleState = Effect.fn("Config.getConsoleState")(function* () {
      return yield* InstanceState.use(state, (s) => s.consoleState)
    })

    const waitForDependencies = Effect.fn("Config.waitForDependencies")(function* () {
      yield* InstanceState.useEffect(state, (s) =>
        Effect.forEach(s.deps, Fiber.join, { concurrency: "unbounded" }).pipe(Effect.asVoid),
      )
    })

    const update = Effect.fn("Config.update")(function* (config: Info) {
      const dir = yield* InstanceState.directory
      const file = projectConfigFile(dir)
      const before = (yield* readConfigFile(file)) || "{}"
      const patch = writable(config)
      if (!file.endsWith(".jsonc")) {
        const original = ConfigParse.jsonc(before, file)
        yield* fs
          .writeFileString(file, JSON.stringify(mergeDeep(isRecord(original) ? original : {}, patch), null, 2))
          .pipe(Effect.orDie)
        yield* InstanceState.invalidate(state)
        return
      }
      const updated = patchJsonc(before, patch)
      parseConfig(ConfigParse.jsonc(updated, file), file)
      yield* fs.writeFileString(file, updated).pipe(Effect.orDie)
      yield* InstanceState.invalidate(state)
    })

    const remove = Effect.fn("Config.remove")(function* (paths: string[][]) {
      if (!paths.length) return
      const file = projectConfigFile(yield* InstanceState.directory)
      const before = (yield* readConfigFile(file)) || "{}"
      const updated = removeJsonc(before, paths, file)
      if (updated === before) return
      parseConfig(ConfigParse.jsonc(updated, file), file)
      yield* fs.writeFileString(file, updated).pipe(Effect.orDie)
      yield* InstanceState.invalidate(state)
    })

    const invalidate = Effect.fn("Config.invalidate")(function* () {
      yield* invalidateGlobal
    })

    const updateGlobal = Effect.fn("Config.updateGlobal")(function* (config: Info) {
      const file = globalConfigFile()
      const before = (yield* readConfigFile(file)) ?? "{}"
      const patch = writableGlobal(config)

      let next: Info
      let changed: boolean
      if (!file.endsWith(".jsonc")) {
        const existing = ConfigParse.jsonc(before, file)
        parseConfig(existing, file)
        const merged = mergeDeep(isRecord(existing) ? existing : {}, patch)
        const serialized = JSON.stringify(merged, null, 2)
        changed = serialized !== before
        if (changed) yield* fs.writeFileString(file, serialized).pipe(Effect.orDie)
        next = yield* decodeConfig(merged, file)
      } else {
        const updated = patchJsonc(before, patch)
        next = yield* decodeConfig(ConfigParse.jsonc(updated, file), file)
        changed = updated !== before
        if (changed) yield* fs.writeFileString(file, updated).pipe(Effect.orDie)
      }

      if (changed) yield* invalidate()
      return { info: next, changed }
    })

    return Service.of({
      get,
      getGlobal,
      getConsoleState,
      resolve,
      update,
      remove,
      updateGlobal,
      invalidate,
      directories,
      waitForDependencies,
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(EffectFlock.defaultLayer),
  Layer.provide(AppFileSystem.defaultLayer),
  Layer.provide(Env.defaultLayer),
  Layer.provide(Auth.defaultLayer),
  Layer.provide(Account.defaultLayer),
  Layer.provide(Npm.defaultLayer),
)

export * as Config from "./config"
