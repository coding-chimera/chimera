import { Context, Effect, Layer } from "effect"

import { ModelPolicy } from "@/provider/model-policy"
import { InstanceState } from "@/effect/instance-state"

import PROMPT_CLAUDE from "./prompt/claude.txt"
import PROMPT_CHIMERA from "./prompt/chimera.txt"
import PROMPT_DEFAULT from "./prompt/default.txt"
import PROMPT_WORKFLOW from "./prompt/workflow.txt"
import PROMPT_BROWSER from "./prompt/browser.txt"
import PROMPT_BROWSER_VISIBLE from "./prompt/browser-visible.txt"
import PROMPT_WORKBRIEF from "./prompt/workbrief.txt"
import PROMPT_GPT4 from "./prompt/gpt-4.txt"
import PROMPT_GEMINI from "./prompt/gemini.txt"
import PROMPT_GPT from "./prompt/gpt.txt"
import PROMPT_GPT55 from "./prompt/gpt-5.5.txt"
import PROMPT_ASTRA from "./prompt/gpt-astra.txt"
import PROMPT_KIMI from "./prompt/kimi.txt"
import PROMPT_DEEPSEEK from "./prompt/deepseek.txt"
import PROMPT_DEEPSEEK_OVERLAY from "./prompt/deepseek-overlay.txt"
import PROMPT_DEEPSEEK_ULTRA from "./prompt/deepseek-ultra.txt"
import PROMPT_ULTRA from "./prompt/ultra.txt"

import PROMPT_CODEX from "./prompt/codex.txt"
import PROMPT_TRINITY from "./prompt/trinity.txt"
import type { Provider } from "@/provider/provider"
import type { Agent } from "@/agent/agent"
import { Permission } from "@/permission"
import { Skill } from "@/skill"
import { MCP } from "@/mcp"

const PROMPT_ULTRA_AUTO_BACKGROUND = PROMPT_ULTRA.split("\n")
  .map((line) => {
    if (!line.startsWith("10. Prefer background for any dispatch")) return line
    return "10. Delegated dispatches run asynchronously by default: continue other work or end the turn; completion notifications wake you to synthesize. Never block the session with sleep, polling, or busy-waiting. Follow each tool's exposed schema and use a synchronous mode only when the result is strictly required inline. chimera_swarm is directly available; never use tool_search to find it."
  })
  .join("\n")

function ids(model: Provider.Model) {
  const apiID = model.api.id.toLowerCase()
  const providerID = model.providerID.toLowerCase()
  const modelSlug = apiID.split("/").at(-1) ?? apiID
  return { apiID, providerID, modelSlug }
}

type ModelIDs = ReturnType<typeof ids>

// Convention-based prompt layers. Entries are matched in order (first match
// wins). By default a key matches as a case-insensitive substring of the
// api id; `scope: "both"` also matches the provider id, `exact` restricts
// matching to the exact model slug, and `match` overrides the predicate.
// Adding a layer for a new model family is normally a new txt file plus
// one entry here.
//
// `key` is the stable SystemContext source attribution for the layer (for
// example `model/deepseek`); it identifies the layer across turns, not the
// resolved model slug.
type LayerEntry = {
  key: string
  keys: string[]
  content: string
  exact?: boolean
  scope?: "api" | "both"
  match?: (ids: ModelIDs) => boolean
}

// Render-surface guidance appended after the <env> block. The client value is
// frozen per session, so a WebUI session keeps its rich-Markdown/file-link
// guidance even if another client later takes over the conversation.
const WEBUI_RENDER_GUIDE =
  "Your output renders in the Chimera WebUI, a graphical chat interface with rich GitHub-flavored Markdown (code blocks, tables, inline images). File paths you mention — in plain text, inline code, or markdown links, relative or absolute, optionally with a :line suffix — become clickable links that open the file in the right-side panel, so when you produce artifacts, state their paths clearly. HTML files and fenced html code blocks can be previewed visually, making HTML a useful artifact format."
const TERMINAL_RENDER_GUIDE = "Your output renders in a CLI, so use GitHub-flavored Markdown when it helps."

const SPECIALIZATIONS: LayerEntry[] = [
  { key: "model/gpt-4", keys: ["gpt-4", "o1", "o3"], content: PROMPT_GPT4 },
  { key: "model/gpt-5.5", keys: ["gpt-5.5"], content: PROMPT_GPT55, exact: true },
  // gpt-6 family (Astra). Ordered before model/codex and model/gpt to mirror
  // the upstream if-chain, where the gpt-6 check precedes both.
  { key: "model/gpt-astra", keys: ["gpt-6"], content: PROMPT_ASTRA },
  {
    key: "model/codex",
    keys: ["codex"],
    content: PROMPT_CODEX,
    match: (modelIDs) => modelIDs.apiID.includes("gpt") && modelIDs.apiID.includes("codex"),
  },
  { key: "model/gpt", keys: ["gpt"], content: PROMPT_GPT },
  { key: "model/gemini", keys: ["gemini"], content: PROMPT_GEMINI },
  { key: "model/claude", keys: ["claude"], content: PROMPT_CLAUDE },
  { key: "model/trinity", keys: ["trinity"], content: PROMPT_TRINITY },
  {
    key: "model/kimi",
    keys: ["kimi"],
    content: PROMPT_KIMI,
    match: (modelIDs) => {
      // The layer text is written for the Kimi K2.7 generation. Match K2-family
      // api ids plus the kimi-for-coding provider's K2.7 entry points, but never
      // the newer k3 generation (api id "k3" or "kimi-k3...").
      const slug = modelIDs.modelSlug
      if (slug === "k3" || slug.startsWith("kimi-k3")) return false
      if (slug.includes("kimi-k2")) return true
      return modelIDs.providerID.startsWith("kimi-for-coding")
    },
  },
  { key: "model/deepseek", keys: ["deepseek"], content: PROMPT_DEEPSEEK, scope: "both" },
]

const OVERLAYS: LayerEntry[] = [
  { key: "overlay/deepseek", keys: ["deepseek"], content: PROMPT_DEEPSEEK_OVERLAY, scope: "both" },
]

const ULTRA_LAYERS: LayerEntry[] = [
  { key: "variant/ultra-deepseek", keys: ["deepseek"], content: PROMPT_DEEPSEEK_ULTRA, scope: "both" },
]

function matches(entry: LayerEntry, modelIDs: ModelIDs) {
  if (entry.match) return entry.match(modelIDs)
  if (entry.exact) return entry.keys.includes(modelIDs.modelSlug)
  const haystacks = entry.scope === "both" ? [modelIDs.apiID, modelIDs.providerID] : [modelIDs.apiID]
  return entry.keys.some((key) => haystacks.some((haystack) => haystack.includes(key)))
}

function matchLayer(entries: LayerEntry[], model: Provider.Model) {
  const modelIDs = ids(model)
  return entries.find((entry) => matches(entry, modelIDs))
}

// One attributed prompt segment in the system assembly order.
export interface Segment {
  readonly key: string
  readonly content: string
}

// (R1 hotspot-4) Memo for the pure segment assembly. Layer contents are
// module-level constants and matching is a deterministic function of the model
// ids (and variant), so re-assembling per step only allocated the same arrays
// again. Caches are bounded with FIFO eviction. Memoized arrays are shared:
// consumers must treat them as read-only (all current consumers spread or map).
const SEGMENT_MEMO_MAX = 64

function memoSegments(cache: Map<string, Segment[]>, key: string, build: () => Segment[]): Segment[] {
  const hit = cache.get(key)
  if (hit) return hit
  const built = build()
  cache.set(key, built)
  for (const stale of cache.keys()) {
    if (cache.size <= SEGMENT_MEMO_MAX) break
    cache.delete(stale)
  }
  return built
}

function modelKey(model: Provider.Model) {
  return `${model.providerID}\u0000${model.api.id}`
}

const providerSegmentsMemo = new Map<string, Segment[]>()

export function providerSegments(model: Provider.Model): Segment[] {
  return memoSegments(providerSegmentsMemo, modelKey(model), () => {
    const tuned = matchLayer(SPECIALIZATIONS, model)
    return [
      { key: "core/default", content: PROMPT_DEFAULT },
      { key: "core/workflow", content: PROMPT_WORKFLOW },
      ...(tuned ? [{ key: tuned.key, content: tuned.content }] : []),
    ]
  })
}

// Capability layers are injected conditionally based on the tools present in
// the (permission-filtered) tool set for the turn.

export function capabilitySegments(
  tools: Record<string, unknown>,
  model?: Provider.Model,
  toolSearch?: ModelPolicy.ToolSearchDisclosureConfig,
): Segment[] {
  // When progressive disclosure is off for this model, every deferred tool is
  // directly available, so the browser layer must teach direct use instead of
  // the reveal-then-call flow.
  const browser =
    model && !ModelPolicy.disclosureEnabled(model, toolSearch)
      ? `${PROMPT_BROWSER.trimEnd()}\n\n${PROMPT_BROWSER_VISIBLE.trimEnd()}`
      : PROMPT_BROWSER
  return [
    ...(Object.keys(tools).some((name) => name.startsWith("chimera_"))
      ? [{ key: "core/chimera", content: PROMPT_CHIMERA }]
      : []),
    ...(tools["workbrief"] ? [{ key: "core/workbrief", content: PROMPT_WORKBRIEF }] : []),
    ...(tools["browser_open"] ? [{ key: "core/browser", content: browser }] : []),
  ]
}

export function provider(model: Provider.Model) {
  return providerSegments(model).map((segment) => segment.content)
}

const overlaySegmentsMemo = new Map<string, Segment[]>()

export function overlaySegments(model: Provider.Model): Segment[] {
  return memoSegments(overlaySegmentsMemo, modelKey(model), () => {
    const found = matchLayer(OVERLAYS, model)
    return found ? [{ key: found.key, content: found.content }] : []
  })
}

export function overlay(model: Provider.Model) {
  return overlaySegments(model).map((segment) => segment.content)
}

// Ultra root sessions always receive the generic ultra layer, plus a
// model-specific ultra layer when one is registered for the model.
const ultraVariantSegmentsMemo = new Map<string, Segment[]>()

export function ultraVariantSegments(model: Provider.Model, variant: string | undefined): Segment[] {
  if (variant !== "ultra") return []
  return memoSegments(ultraVariantSegmentsMemo, `${modelKey(model)}\u0000ultra`, () => {
    const specific = matchLayer(ULTRA_LAYERS, model)
    return [
      {
        key: "variant/ultra",
        content: ModelPolicy.isKimiSwarmAutoBackground(model) ? PROMPT_ULTRA_AUTO_BACKGROUND : PROMPT_ULTRA,
      },
      ...(specific ? [{ key: specific.key, content: specific.content }] : []),
    ]
  })
}

export function ultraVariant(model: Provider.Model, variant: string | undefined) {
  return ultraVariantSegments(model, variant).map((segment) => segment.content)
}

export interface Interface {
  readonly environment: (model: Provider.Model, client?: string) => Effect.Effect<string[]>
  readonly skills: (agent: Agent.Info) => Effect.Effect<string | undefined>
  readonly mcp: (agent: Agent.Info, permission?: Permission.Ruleset) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SystemPrompt") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const skill = yield* Skill.Service
    const mcp = yield* MCP.Service

    return Service.of({
      environment: Effect.fn("SystemPrompt.environment")(function* (model: Provider.Model, client?: string) {
        const ctx = yield* InstanceState.context
        const webui = client === "webui"
        return [
          [
            `You are powered by the model named ${model.api.id}. The exact model ID is ${model.providerID}/${model.api.id}`,
            `Here is some useful information about the environment you are running in:`,
            `<env>`,
            `  Working directory: ${ctx.directory}`,
            `  Workspace root folder: ${ctx.worktree}`,
            `  Is directory a git repo: ${ctx.project.vcs === "git" ? "yes" : "no"}`,
            `  Platform: ${process.platform}`,
            `  Today's date: ${new Date().toDateString()}`,
            `  Client: ${webui ? "Chimera WebUI (graphical chat interface)" : "terminal (CLI/TUI)"}`,
            `</env>`,
            webui ? WEBUI_RENDER_GUIDE : TERMINAL_RENDER_GUIDE,
          ].join("\n"),
        ]
      }),

      skills: Effect.fn("SystemPrompt.skills")(function* (agent: Agent.Info) {
        if (Permission.disabled(["skill"], agent.permission).has("skill")) return

        const list = yield* skill.available(agent)

        return [
          "Skills are loaded on demand. The index below contains names only.",
          "Use the skill tool with an exact listed name when that skill clearly matches the task.",
          Skill.fmt(list),
        ].join("\n")
      }),

      // Instructions a server sent at initialize time, gated on whether the agent can
      // still see at least one of the tools they describe.
      mcp: Effect.fn("SystemPrompt.mcp")(function* (agent: Agent.Info, permission?: Permission.Ruleset) {
        const ruleset = Permission.merge(agent.permission, permission ?? [])
        const instructions = (yield* mcp.instructions()).filter(
          (item) => item.tools.length === 0 || Permission.disabled(item.tools, ruleset).size < item.tools.length,
        )
        if (instructions.length === 0) return

        return [
          "<mcp_instructions>",
          ...instructions.flatMap((item) => [
            `  <server name="${item.name}">`,
            ...item.instructions.split("\n").map((line) => `    ${line}`),
            "  </server>",
          ]),
          "</mcp_instructions>",
        ].join("\n")
      }),
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Skill.defaultLayer), Layer.provide(MCP.defaultLayer))

export * as SystemPrompt from "./system"
