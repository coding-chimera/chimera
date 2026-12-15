export interface ModelPolicyRef {
  id?: string
  api?: {
    id?: string
  }
  capability_model_id?: string
}

export interface AstraReadDedupConfig {
  gpt_6_astra?: boolean
}

// Progressive-disclosure override surface (config `tool_search`). `models`
// keys match the normalized model id exactly or as a versioned prefix
// (`entry-...`); the longest matching key wins.
export interface ToolSearchDisclosureConfig {
  enabled?: boolean
  models?: Record<string, boolean>
}

const ASTRA_ID = /^gpt-6(?:\.\d+)?-astra(?:$|[-.])/

function normalizeModelID(value: string | undefined) {
  const trimmed = value?.trim().toLowerCase()
  if (!trimmed) return undefined
  return (trimmed.split("/").at(-1) ?? trimmed).replace(/^openai[._:-]+/, "")
}

function isAstraID(value: string | undefined) {
  const id = normalizeModelID(value)
  return id ? ASTRA_ID.test(id) : false
}

function primaryModelID(model: ModelPolicyRef | undefined) {
  return normalizeModelID(model?.capability_model_id) ?? normalizeModelID(model?.api?.id) ?? normalizeModelID(model?.id)
}

export function modelID(model: ModelPolicyRef | undefined) {
  return primaryModelID(model)
}

export function isGpt6Astra(model: ModelPolicyRef | undefined) {
  return isAstraID(primaryModelID(model))
}

export function isKimiSwarmAutoBackground(model: ModelPolicyRef | undefined) {
  return primaryModelID(model) === "kimi-k3.1-pro-prime"
}

export function isKimiNextRead(model: ModelPolicyRef | undefined) {
  return primaryModelID(model) === "kimi-k3.1-pro-prime"
}

export function isQwen4Max(model: ModelPolicyRef | undefined) {
  const id = primaryModelID(model)
  return id === "qwen4-max" || (id?.startsWith("qwen4-max-") ?? false)
}

// Built-in default: qwen4-max cannot emit tool names absent from the wire tool
// array, so progressive disclosure is off for it (every deferred tool is
// visible). Every other model keeps disclosure on. Config precedence:
// per-model `models` override (longest match) ?? global `enabled` ?? default.
export function disclosureEnabled(
  model: ModelPolicyRef | undefined,
  config?: ToolSearchDisclosureConfig | undefined,
) {
  const id = primaryModelID(model)
  if (id && config?.models) {
    let best: { length: number; value: boolean } | undefined
    for (const [rawKey, value] of Object.entries(config.models)) {
      if (typeof value !== "boolean") continue
      const key = normalizeModelID(rawKey)
      if (!key) continue
      if (id !== key && !id.startsWith(`${key}-`)) continue
      if (!best || key.length > best.length) best = { length: key.length, value }
    }
    if (best) return best.value
  }
  if (typeof config?.enabled === "boolean") return config.enabled
  return !isQwen4Max(model)
}

export function astraReadDedupEnabled(config: AstraReadDedupConfig | undefined) {
  return config?.gpt_6_astra !== false
}

export * as ModelPolicy from "./model-policy"