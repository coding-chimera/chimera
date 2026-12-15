import { Schema } from "effect"
import { zod } from "@/util/effect-zod"
import { PositiveInt, withStatics } from "@/util/schema"
import { CodexModel } from "@/provider/codex-model"

const BackendSemantics = Schema.Literals(["openai", "codex", "alibailian"])
const WireAPI = Schema.Literals(["chat", "responses"])
const ReasoningProtocol = Schema.Literals([
  "zhipuai_thinking",
  "dashscope_enable_thinking",
  "vllm_chat_template",
  "anthropic_thinking",
  "google_thinking_config",
])
// Effort vocabulary for default_effort: the codex effort tiers plus the
// Chimera product-level "ultra" tier advertised on every model.
const DefaultEffort = Schema.Literals([...CodexModel.REASONING_EFFORTS, "ultra"] as const)
export const ModelSampling = Schema.Struct({
  temperature: Schema.optional(Schema.Finite),
  top_p: Schema.optional(Schema.Finite),
  top_k: Schema.optional(Schema.Finite),
})
export const ModelCapabilityOverrides = Schema.Struct({
  sampling: Schema.optional(ModelSampling).annotate({
    description: "Default sampling parameters; overrides the built-in model defaults table",
  }),
  reasoning_protocol: Schema.optional(ReasoningProtocol).annotate({
    description: "Explicit reasoning protocol; overrides protocol inference from the built-in defaults table",
  }),
  default_variant: Schema.optional(Schema.String).annotate({
    description:
      "Advertised variant key to use when no variant is explicitly selected; overrides the lowest-effort fallback",
  }),
  default_effort: Schema.optional(DefaultEffort).annotate({
    description:
      "Default reasoning effort variant key applied when no variant is explicitly selected and default_variant is unset",
  }),
  reasoning_efforts: Schema.optional(
    Schema.mutable(Schema.Array(Schema.Literals(CodexModel.REASONING_EFFORTS))),
  ).annotate({
    description: "Reasoning effort values supported by this model; overrides inferred and models.dev efforts",
  }),
  backend_semantics: Schema.optional(BackendSemantics).annotate({
    description: "Capability semantics override for this model",
  }),
  variants: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.StructWithRest(
        Schema.Struct({
          disabled: Schema.optional(Schema.Boolean).annotate({ description: "Disable this variant for the model" }),
        }),
        [Schema.Record(Schema.String, Schema.Any)],
      ),
    ).annotate({ description: "Variant-specific configuration overrides" }),
  ),
})
export type ModelCapabilityOverrides = Schema.Schema.Type<typeof ModelCapabilityOverrides>

const RemoteCompaction = Schema.Struct({
  profile: Schema.Literal("codex-responses"),
  protocols: Schema.Union([
    Schema.mutable(Schema.Tuple([Schema.Literals(["v2", "legacy"])])),
    Schema.mutable(Schema.Tuple([Schema.Literal("v2"), Schema.Literal("legacy")])),
    Schema.mutable(Schema.Tuple([Schema.Literal("legacy"), Schema.Literal("v2")])),
  ]),
  auth: Schema.Literal("provider-bearer"),
  timeout: Schema.optional(PositiveInt).annotate({
    description:
      "Total time budget in milliseconds for the entire remote compaction operation, including retries and protocol fallbacks. The budget is not reset per attempt. When unset, the existing 60000ms per-attempt timeout applies.",
  }),
})

export const Model = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  family: Schema.optional(Schema.String),
  wire_api: Schema.optional(WireAPI).annotate({
    description: "Wire protocol for this model; takes precedence over the provider default",
  }),
  remote_compaction: Schema.optional(Schema.Boolean).annotate({
    description: "Explicitly enable or disable provider remote compaction for this model",
  }),
  backend_semantics: Schema.optional(BackendSemantics).annotate({
    description: "Capability semantics to apply independently of the configured transport",
  }),
  hosted_web_search: Schema.optional(Schema.Boolean).annotate({
    description:
      "Inject the provider-hosted web_search tool for this model; overrides the provider-level switch. Only applies to OpenAI responses-wire capable backends",
  }),
  capability_model_id: Schema.optional(Schema.String).annotate({
    description: "Canonical model ID used for capability lookup without changing the request model ID",
  }),
  size_class: Schema.optional(Schema.Literals(["S", "M", "L", "XL"])).annotate({
    description: "Size class for subagent scheduling; overrides the size inferred from the model identity",
  }),
  reasoning_efforts: Schema.optional(
    Schema.mutable(Schema.Array(Schema.Literals(CodexModel.REASONING_EFFORTS))),
  ).annotate({
    description: "Reasoning effort values supported by this provider model",
  }),
  sampling: Schema.optional(ModelSampling).annotate({
    description: "Default sampling parameters; overrides the built-in model defaults table",
  }),
  reasoning_protocol: Schema.optional(ReasoningProtocol).annotate({
    description: "Explicit reasoning protocol; overrides protocol inference from the built-in defaults table",
  }),
  default_variant: Schema.optional(Schema.String).annotate({
    description:
      "Advertised variant key to use when no variant is explicitly selected; overrides the lowest-effort fallback",
  }),
  default_effort: Schema.optional(DefaultEffort).annotate({
    description:
      "Default reasoning effort variant key applied when no variant is explicitly selected and default_variant is unset",
  }),
  release_date: Schema.optional(Schema.String),
  attachment: Schema.optional(Schema.Boolean),
  reasoning: Schema.optional(Schema.Boolean),
  temperature: Schema.optional(Schema.Boolean),
  tool_call: Schema.optional(Schema.Boolean),
  interleaved: Schema.optional(
    Schema.Union([
      Schema.Literal(true),
      Schema.Struct({
        field: Schema.Literals(["reasoning_content", "reasoning_details"]),
      }),
    ]),
  ),
  cost: Schema.optional(
    Schema.Struct({
      input: Schema.Finite,
      output: Schema.Finite,
      cache_read: Schema.optional(Schema.Finite),
      cache_write: Schema.optional(Schema.Finite),
      tiers: Schema.optional(
        Schema.Array(
          Schema.Struct({
            input: Schema.Finite,
            output: Schema.Finite,
            cache_read: Schema.optional(Schema.Finite),
            cache_write: Schema.optional(Schema.Finite),
            tier: Schema.Struct({
              type: Schema.Literal("context"),
              size: Schema.Finite,
            }),
          }),
        ),
      ).annotate({
        description:
          "Context-threshold price tiers; the highest tier whose size is below the request context wins",
      }),
      context_over_200k: Schema.optional(
        Schema.Struct({
          input: Schema.Finite,
          output: Schema.Finite,
          cache_read: Schema.optional(Schema.Finite),
          cache_write: Schema.optional(Schema.Finite),
        }),
      ),
    }),
  ),
  limit: Schema.optional(
    Schema.Struct({
      context: Schema.Finite,
      input: Schema.optional(Schema.Finite),
      output: Schema.Finite,
    }),
  ),
  modalities: Schema.optional(
    Schema.Struct({
      input: Schema.mutable(Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"]))),
      output: Schema.mutable(Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"]))),
    }),
  ),
  experimental: Schema.optional(Schema.Boolean),
  status: Schema.optional(Schema.Literals(["alpha", "beta", "deprecated"])),
  provider: Schema.optional(
    Schema.Struct({ npm: Schema.optional(Schema.String), api: Schema.optional(Schema.String) }),
  ),
  options: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  variants: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.StructWithRest(
        Schema.Struct({
          disabled: Schema.optional(Schema.Boolean).annotate({ description: "Disable this variant for the model" }),
        }),
        [Schema.Record(Schema.String, Schema.Any)],
      ),
    ).annotate({ description: "Variant-specific configuration" }),
  ),
}).pipe(withStatics((s) => ({ get zod() { return zod(s) } })))

export const Info = Schema.Struct({
  api: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  env: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  id: Schema.optional(Schema.String),
  npm: Schema.optional(Schema.String),
  wire_api: Schema.optional(WireAPI).annotate({
    description: "Wire protocol for model requests; independent of backend_semantics",
  }),
  remote_compaction: Schema.optional(RemoteCompaction).annotate({
    description: "Explicit provider authorization for remote compaction; required for non-OpenAI providers",
  }),
  backend_semantics: Schema.optional(BackendSemantics).annotate({
    description:
      'Default capability semantics for models in this provider; model values take precedence. Use "codex" for Codex-backed relays and "alibailian" for Ali Bailian (Model Studio) backed endpoints or relays',
  }),
  search_model: Schema.optional(Schema.String).annotate({
    description:
      'Model ID used for unified websearch aggregation when backend_semantics is "alibailian"; defaults to qwen3.8-flash. The model must support Chat Completions enable_search (Qwen/DeepSeek families on Bailian); Kimi/GLM support web_search only on the Responses/Anthropic protocol, so configuring them here has no effect',
  }),
  hosted_web_search: Schema.optional(Schema.Boolean).annotate({
    description:
      "Inject the provider-hosted web_search tool for models of this provider (default: enabled for openai and for alibailian-semantics models on the responses wire; models can override)",
  }),
  userAgent: Schema.optional(Schema.String),
  whitelist: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  blacklist: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  options: Schema.optional(
    Schema.StructWithRest(
      Schema.Struct({
        apiKey: Schema.optional(Schema.String),
        baseURL: Schema.optional(Schema.String),
        enterpriseUrl: Schema.optional(Schema.String).annotate({
          description: "GitHub Enterprise URL for copilot authentication",
        }),
        setCacheKey: Schema.optional(Schema.Boolean).annotate({
          description: "Enable promptCacheKey for this provider (default false)",
        }),
        timeout: Schema.optional(
          Schema.Union([PositiveInt, Schema.Literal(false)]).annotate({
            description:
              "Timeout in milliseconds for full requests to this provider. Set to false to disable timeout.",
          }),
        ).annotate({
          description: "Timeout in milliseconds for full requests to this provider. Set to false to disable timeout.",
        }),
        headerTimeout: Schema.optional(
          Schema.Union([PositiveInt, Schema.Literal(false)]).annotate({
            description:
              "Timeout in milliseconds to wait for response headers (default: 300000). Set to false to disable timeout.",
          }),
        ).annotate({
          description:
            "Timeout in milliseconds to wait for response headers (default: 300000). Set to false to disable timeout.",
        }),
        chunkTimeout: Schema.optional(
          Schema.Union([PositiveInt, Schema.Literal(false)]).annotate({
            description:
              "Timeout in milliseconds between streamed SSE chunks for this provider (default: 300000). If no chunk arrives within this window, the request is aborted. Set to false to disable timeout.",
          }),
        ).annotate({
          description:
            "Timeout in milliseconds between streamed SSE chunks for this provider (default: 300000). If no chunk arrives within this window, the request is aborted. Set to false to disable timeout.",
        }),
        tls: Schema.optional(
          Schema.Struct({
            ca: Schema.optional(Schema.String).annotate({
              description:
                "Custom CA certificate for native-transport requests: inline PEM or a path to a PEM file. Requires the addon tls-custom-ca capability. Trusted additively alongside OS platform trust; a chain anchored at this CA is verified against it even when OS policy (e.g. macOS leaf-validity limits) would reject it.",
            }),
            cert: Schema.optional(Schema.String).annotate({
              description:
                "Client certificate for mTLS on native-transport requests: inline PEM or a path to a PEM file. Requires the addon mtls capability.",
            }),
            key: Schema.optional(Schema.String).annotate({
              description:
                "Client private key for mTLS on native-transport requests: inline PEM or a path to a PEM file. Requires the addon mtls capability.",
            }),
            rejectUnauthorized: Schema.optional(Schema.Boolean).annotate({
              description:
                "Set false to disable TLS certificate verification for this provider. Only honored through an explicit immutable native-transport profile — never via env or global settings.",
            }),
            serverName: Schema.optional(Schema.String).annotate({
              description: "Override the TLS certificate verification server name for this provider (SNI still follows the request URL; reqwest exposes no SNI override). This path trusts bundled webpki + env + provided CA roots rather than the OS store, so an OS-only enterprise CA must be supplied via ca.",
            }),
          }).annotate({
            description:
              "TLS profile for this provider's native-transport requests (requires experimental.rust_transport). Profiles are immutable; a changed fingerprint creates a new profile.",
          }),
        ),
        proxy: Schema.optional(Schema.String).annotate({
          description:
            "Explicit proxy URL for this provider's native-transport requests. Pinned: route fallback never bypasses an explicitly configured proxy. Env proxies are discovered by the addon when it advertises proxy-system.",
        }),
        httpVersion: Schema.optional(Schema.Literals(["auto", "http1"])).annotate({
          description:
            'HTTP protocol preference for the native transport: "auto" (ALPN-negotiated h2 with http1 fallback, default) or "http1".',
        }),
        maxConnections: Schema.optional(PositiveInt).annotate({
          description:
            "Maximum number of concurrent HTTP requests to a single origin for this provider's model calls (default: delegation.max_concurrent, 256). Requests beyond the cap are queued (per-flow CFS by default), never rejected; queue ceilings are opt-in. A queued request aborts with its caller.",
        }),
      }),
      [Schema.Record(Schema.String, Schema.Any)],
    ),
  ),
  models: Schema.optional(Schema.Record(Schema.String, Model)),
})
  .annotate({ identifier: "ProviderConfig" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type Info = Schema.Schema.Type<typeof Info>

export * as ConfigProvider from "./provider"
