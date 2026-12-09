import { Config } from "effect"
import { InstallationChannel } from "../installation/version"

const CHIMERA_OPENCODE_ENV_ALIASES = [
  "AUTO_SHARE",
  "AUTO_HEAP_SNAPSHOT",
  "GIT_BASH_PATH",
  "CONFIG",
  "CONFIG_CONTENT",
  "DISABLE_AUTOUPDATE",
  "ALWAYS_NOTIFY_UPDATE",
  "DISABLE_PRUNE",
  "DISABLE_TERMINAL_TITLE",
  "SHOW_TTFD",
  "PERMISSION",
  "DISABLE_DEFAULT_PLUGINS",
  "DISABLE_LSP_DOWNLOAD",
  "ENABLE_EXPERIMENTAL_MODELS",
  "DISABLE_AUTOCOMPACT",
  "DISABLE_MODELS_FETCH",
  "DISABLE_MOUSE",
  "DISABLE_CLAUDE_CODE",
  "DISABLE_CLAUDE_CODE_PROMPT",
  "DISABLE_CLAUDE_CODE_SKILLS",
  "DISABLE_EXTERNAL_SKILLS",
  "FAKE_VCS",
  "SERVER_PASSWORD",
  "SERVER_USERNAME",
  "GLOBAL_SSE_MAX_CONNECTIONS",
  "PROVIDER_HTTP_MAX_CONNECTIONS",
  "SERVER_HONO",
  "ENABLE_QUESTION_TOOL",
  "EXPERIMENTAL",
  "EXPERIMENTAL_FILEWATCHER",
  "EXPERIMENTAL_DISABLE_FILEWATCHER",
  "EXPERIMENTAL_ICON_DISCOVERY",
  "EXPERIMENTAL_DISABLE_COPY_ON_SELECT",
  "ENABLE_EXA",
  "EXPERIMENTAL_EXA",
  "EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS",
  "EXPERIMENTAL_OUTPUT_TOKEN_MAX",
  "EXPERIMENTAL_OXFMT",
  "EXPERIMENTAL_LSP_TY",
  "EXPERIMENTAL_LSP_TOOL",
  "EXPERIMENTAL_PLAN_MODE",
  "EXPERIMENTAL_MARKDOWN",
  "MODELS_URL",
  "MODELS_PATH",
  "DISABLE_EMBEDDED_WEB_UI",
  "WEBUI_DIR",
  "WEBUI_PACKAGE_DIR",
  "DB",
  "DISABLE_CHANNEL_DB",
  "SKIP_MIGRATIONS",
  "STRICT_CONFIG_DEPS",
  "WORKSPACE_ID",
  "EXPERIMENTAL_HTTPAPI",
  "EXPERIMENTAL_WORKSPACES",
  "EXPERIMENTAL_EVENT_SYSTEM",
  "DISABLE_PROJECT_CONFIG",
  "TUI_CONFIG",
  "CONFIG_DIR",
  "PURE",
  "PLUGIN_META_FILE",
  "CLIENT",
] as const

for (const key of CHIMERA_OPENCODE_ENV_ALIASES) {
  const chimeraKey = `CHIMERA_${key}`
  const opencodeKey = `OPENCODE_${key}`
  const value = process.env[chimeraKey]
  if (value === undefined) continue
  if (process.env[opencodeKey] !== undefined && process.env[opencodeKey] !== value) {
    console.warn(`${chimeraKey} overrides ${opencodeKey}`)
  }
  process.env[opencodeKey] = value
}

function truthy(key: string) {
  const value = process.env[key]?.toLowerCase()
  return value === "true" || value === "1"
}

function falsy(key: string) {
  const value = process.env[key]?.toLowerCase()
  return value === "false" || value === "0"
}

// Channels that default to the new effect-httpapi server backend. The legacy
// hono backend remains the default for stable (`prod`/`latest`) installs.
const HTTPAPI_DEFAULT_ON_CHANNELS = new Set(["dev", "beta", "local"])

function number(key: string) {
  const value = process.env[key]
  if (!value) return undefined
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

const OPENCODE_EXPERIMENTAL = truthy("OPENCODE_EXPERIMENTAL")
const OPENCODE_DISABLE_CLAUDE_CODE = truthy("OPENCODE_DISABLE_CLAUDE_CODE")
const OPENCODE_DISABLE_CLAUDE_CODE_SKILLS =
  OPENCODE_DISABLE_CLAUDE_CODE || truthy("OPENCODE_DISABLE_CLAUDE_CODE_SKILLS")
const copy = process.env["OPENCODE_EXPERIMENTAL_DISABLE_COPY_ON_SELECT"]

export const Flag = {
  OTEL_EXPORTER_OTLP_ENDPOINT: process.env["OTEL_EXPORTER_OTLP_ENDPOINT"],
  OTEL_EXPORTER_OTLP_HEADERS: process.env["OTEL_EXPORTER_OTLP_HEADERS"],

  OPENCODE_AUTO_SHARE: truthy("OPENCODE_AUTO_SHARE"),
  OPENCODE_AUTO_HEAP_SNAPSHOT: truthy("OPENCODE_AUTO_HEAP_SNAPSHOT"),
  OPENCODE_GIT_BASH_PATH: process.env["OPENCODE_GIT_BASH_PATH"],
  OPENCODE_CONFIG: process.env["OPENCODE_CONFIG"],
  OPENCODE_CONFIG_CONTENT: process.env["OPENCODE_CONFIG_CONTENT"],
  OPENCODE_DISABLE_AUTOUPDATE: truthy("OPENCODE_DISABLE_AUTOUPDATE"),
  OPENCODE_ALWAYS_NOTIFY_UPDATE: truthy("OPENCODE_ALWAYS_NOTIFY_UPDATE"),
  OPENCODE_DISABLE_PRUNE: truthy("OPENCODE_DISABLE_PRUNE"),
  OPENCODE_DISABLE_TERMINAL_TITLE: truthy("OPENCODE_DISABLE_TERMINAL_TITLE"),
  OPENCODE_SHOW_TTFD: truthy("OPENCODE_SHOW_TTFD"),

  OPENCODE_DISABLE_DEFAULT_PLUGINS: truthy("OPENCODE_DISABLE_DEFAULT_PLUGINS"),
  OPENCODE_DISABLE_LSP_DOWNLOAD: truthy("OPENCODE_DISABLE_LSP_DOWNLOAD"),
  OPENCODE_ENABLE_EXPERIMENTAL_MODELS: truthy("OPENCODE_ENABLE_EXPERIMENTAL_MODELS"),
  OPENCODE_DISABLE_AUTOCOMPACT: truthy("OPENCODE_DISABLE_AUTOCOMPACT"),
  OPENCODE_DISABLE_MODELS_FETCH: truthy("OPENCODE_DISABLE_MODELS_FETCH"),
  OPENCODE_DISABLE_MOUSE: truthy("OPENCODE_DISABLE_MOUSE"),
  OPENCODE_DISABLE_CLAUDE_CODE,
  OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: OPENCODE_DISABLE_CLAUDE_CODE || truthy("OPENCODE_DISABLE_CLAUDE_CODE_PROMPT"),
  OPENCODE_DISABLE_CLAUDE_CODE_SKILLS,
  OPENCODE_DISABLE_EXTERNAL_SKILLS: truthy("OPENCODE_DISABLE_EXTERNAL_SKILLS"),
  OPENCODE_FAKE_VCS: process.env["OPENCODE_FAKE_VCS"],
  OPENCODE_SERVER_PASSWORD: process.env["OPENCODE_SERVER_PASSWORD"],
  OPENCODE_SERVER_USERNAME: process.env["OPENCODE_SERVER_USERNAME"],
  // Short-lived escape hatch while effect-httpapi rolls out as the default server backend.
  OPENCODE_SERVER_HONO: truthy("OPENCODE_SERVER_HONO"),
  OPENCODE_ENABLE_QUESTION_TOOL: truthy("OPENCODE_ENABLE_QUESTION_TOOL"),

  // Experimental
  OPENCODE_EXPERIMENTAL,
  OPENCODE_EXPERIMENTAL_FILEWATCHER: Config.boolean("OPENCODE_EXPERIMENTAL_FILEWATCHER").pipe(
    Config.withDefault(false),
  ),
  OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: Config.boolean("OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER").pipe(
    Config.withDefault(false),
  ),
  OPENCODE_EXPERIMENTAL_ICON_DISCOVERY: OPENCODE_EXPERIMENTAL || truthy("OPENCODE_EXPERIMENTAL_ICON_DISCOVERY"),
  OPENCODE_EXPERIMENTAL_DISABLE_COPY_ON_SELECT:
    copy === undefined ? process.platform === "win32" : truthy("OPENCODE_EXPERIMENTAL_DISABLE_COPY_ON_SELECT"),
  OPENCODE_ENABLE_EXA: truthy("OPENCODE_ENABLE_EXA") || OPENCODE_EXPERIMENTAL || truthy("OPENCODE_EXPERIMENTAL_EXA"),
  OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS: number("OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS"),
  OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX: number("OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX"),
  OPENCODE_EXPERIMENTAL_OXFMT: OPENCODE_EXPERIMENTAL || truthy("OPENCODE_EXPERIMENTAL_OXFMT"),
  OPENCODE_EXPERIMENTAL_LSP_TY: truthy("OPENCODE_EXPERIMENTAL_LSP_TY"),
  OPENCODE_EXPERIMENTAL_LSP_TOOL: OPENCODE_EXPERIMENTAL || truthy("OPENCODE_EXPERIMENTAL_LSP_TOOL"),
  OPENCODE_EXPERIMENTAL_PLAN_MODE: OPENCODE_EXPERIMENTAL || truthy("OPENCODE_EXPERIMENTAL_PLAN_MODE"),
  OPENCODE_EXPERIMENTAL_MARKDOWN: !falsy("OPENCODE_EXPERIMENTAL_MARKDOWN"),
  OPENCODE_MODELS_URL: process.env["OPENCODE_MODELS_URL"],
  OPENCODE_MODELS_PATH: process.env["OPENCODE_MODELS_PATH"],
  OPENCODE_DISABLE_EMBEDDED_WEB_UI: truthy("OPENCODE_DISABLE_EMBEDDED_WEB_UI"),
  get OPENCODE_WEBUI_DIR() {
    return process.env["CHIMERA_WEBUI_DIR"] ?? process.env["OPENCODE_WEBUI_DIR"]
  },
  get OPENCODE_WEBUI_PACKAGE_DIR() {
    return process.env["CHIMERA_WEBUI_PACKAGE_DIR"] ?? process.env["OPENCODE_WEBUI_PACKAGE_DIR"]
  },
  OPENCODE_DB: process.env["OPENCODE_DB"],
  OPENCODE_DISABLE_CHANNEL_DB: truthy("OPENCODE_DISABLE_CHANNEL_DB"),
  OPENCODE_SKIP_MIGRATIONS: truthy("OPENCODE_SKIP_MIGRATIONS"),
  OPENCODE_STRICT_CONFIG_DEPS: truthy("OPENCODE_STRICT_CONFIG_DEPS"),

  OPENCODE_WORKSPACE_ID: process.env["OPENCODE_WORKSPACE_ID"],
  // Legacy compatibility flag: explicit true still selects effect-httpapi. The server
  // backend now defaults to effect-httpapi on every channel; use SERVER_HONO as the
  // short-lived rollback switch while the Hono fallback remains available.
  // Channel-derived values remain for compatibility with existing dev/beta installs.
  OPENCODE_EXPERIMENTAL_HTTPAPI:
    truthy("OPENCODE_EXPERIMENTAL_HTTPAPI") ||
    (!falsy("OPENCODE_EXPERIMENTAL_HTTPAPI") && HTTPAPI_DEFAULT_ON_CHANNELS.has(InstallationChannel)),
  OPENCODE_EXPERIMENTAL_WORKSPACES: OPENCODE_EXPERIMENTAL || truthy("OPENCODE_EXPERIMENTAL_WORKSPACES"),
  OPENCODE_EXPERIMENTAL_EVENT_SYSTEM: OPENCODE_EXPERIMENTAL || truthy("OPENCODE_EXPERIMENTAL_EVENT_SYSTEM"),

  // Evaluated at access time (not module load) because tests, the CLI, and
  // external tooling set these env vars at runtime.
  get OPENCODE_PERMISSION() {
    return process.env["OPENCODE_PERMISSION"]
  },
  get OPENCODE_DISABLE_PROJECT_CONFIG() {
    return truthy("OPENCODE_DISABLE_PROJECT_CONFIG")
  },
  // Hard cap on concurrent global SSE event connections (server/global-event-stream.ts).
  // Evaluated at access time so operators and tests can change it without a rebuild;
  // unset or invalid values fall back to the server-side default.
  get OPENCODE_GLOBAL_SSE_MAX_CONNECTIONS() {
    return number("OPENCODE_GLOBAL_SSE_MAX_CONNECTIONS")
  },
  // Per-origin cap on concurrent model HTTP requests (provider SDK fetch wrapper).
  // Evaluated at access time so operators and tests can change it without a rebuild;
  // unset or invalid values fall back to the provider default (64).
  get OPENCODE_PROVIDER_HTTP_MAX_CONNECTIONS() {
    return number("OPENCODE_PROVIDER_HTTP_MAX_CONNECTIONS")
  },
  get OPENCODE_TUI_CONFIG() {
    return process.env["OPENCODE_TUI_CONFIG"]
  },
  get OPENCODE_CONFIG_DIR() {
    return process.env["OPENCODE_CONFIG_DIR"]
  },
  get OPENCODE_PURE() {
    return truthy("OPENCODE_PURE")
  },
  get OPENCODE_PLUGIN_META_FILE() {
    return process.env["OPENCODE_PLUGIN_META_FILE"]
  },
  get OPENCODE_CLIENT() {
    return process.env["OPENCODE_CLIENT"] ?? "cli"
  },
}
