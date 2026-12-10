export * as HarnessMMContracts from "./contracts"

import { createHash } from "crypto"

export type GuardExpr =
  | { readonly return_code: number }
  | { readonly stdout_contains: string }
  | { readonly stdout_equals: string }
  | { readonly stderr_empty: boolean }
  | { readonly json_equals: { readonly path?: string; readonly value: unknown } }
  | { readonly diagnostics_clean: true }
  | { readonly file_hash_eq: { readonly path: string; readonly hash: string } }
  | { readonly roi_pixel_hash_eq: { readonly region: [number, number, number, number]; readonly hash: string } }
  | { readonly all: ReadonlyArray<GuardExpr> }

export type GuardResult =
  | { readonly status: "true"; readonly detail?: string }
  | { readonly status: "false"; readonly detail?: string }
  | { readonly status: "unsupported"; readonly detail: string }

export type ChiselCandidate = {
  readonly candidate_id: string
  readonly predecessor_id: "root" | string
  readonly tool: string
  readonly arguments: Record<string, unknown>
  readonly guard: GuardExpr
  readonly required_receipt_fields?: ReadonlyArray<string>
}

export type ChiselPlan = { readonly candidates: ReadonlyArray<ChiselCandidate> }

export type ReceiptOutcome = "completed" | "failed" | "denied" | "timeout" | "aborted" | "interrupted"

export type AuthenticatedReceipt = {
  readonly source: "builtin" | "shell" | "task" | "plugin" | "mcp"
  readonly trusted: boolean
  readonly sessionID: string
  readonly messageID: string
  readonly callID: string
  readonly tool: string
  readonly exactArgs: Record<string, unknown>
  readonly outcome: ReceiptOutcome
  readonly exitCode: number | null
  readonly signal: string | null
  readonly httpStatus: number | null
  readonly stdout?: string
  readonly stderr?: string
  readonly structured?: unknown
  readonly contentHash?: string
  readonly pixelHash?: string
  readonly bytes?: number
  readonly finishedAt: number
}

export type CompileRule =
  | "empty"
  | "root_fg_sync"
  | "bounds"
  | "dag"
  | "no_root_duplicate"
  | "session_state"
  | "tool_and_args"
  | "guard_keys"

export type CompileRejection = { readonly code: CompileRule; readonly detail: string; readonly nodeID?: string }

export type CompiledNode = {
  readonly candidateID: string
  readonly predecessorID: "root" | string
  readonly tool: string
  readonly args: Record<string, unknown>
  readonly argsHash: string
  readonly guard: GuardExpr
}

export type WorkBriefAnchor = {
  readonly anchorHash: string
  readonly intent: string | null
  readonly confirmedDecisions: ReadonlyArray<string>
  readonly constraints: ReadonlyArray<string>
  readonly acceptanceCriteria: ReadonlyArray<string>
  readonly openQuestions: ReadonlyArray<string>
  readonly closeout: ReadonlyArray<string>
  readonly capturedAt: number
}

export type CompiledBank = {
  readonly version: 1
  readonly graphHash: string
  readonly epoch: string
  readonly root: { readonly tool: string; readonly args: Record<string, unknown>; readonly callID: string }
  readonly nodes: ReadonlyArray<CompiledNode>
  readonly limits: {
    readonly maximumCandidates: number
    readonly maximumFastSteps: number
    readonly minimumChain: number
  }
  readonly createdAt: number
  readonly anchor?: WorkBriefAnchor
}

export type HarnessMMRoute = {
  readonly providerID: string
  readonly modelID: string
  readonly agentName: string
  readonly variant?: string
}

export type BankKey = {
  readonly sessionID: string
  readonly turnKey: string
  readonly routeHash: string
  readonly epoch: string
  // Disambiguates several plans admitted in one turn: the root tool call id is
  // recorded inside the bank, so lookup can select the graph the caller owns.
  readonly rootCallID?: string
}

export type NodeState = "unresolved" | "eligible" | "dispatched" | "completed" | "invalidated"

export type EligibleSet = { readonly nodes: ReadonlyArray<CompiledNode>; readonly receiptsHash: string }

export type InvalidateReason =
  | "interrupt"
  | "deny"
  | "timeout"
  | "policy"
  | "compaction"
  | "cancel"
  | "remote-compaction"
  | "route-change"
  | "prefix-drift"
  | "anchor-drift"

// The same shape is injected into tool metadata by every production surface.
// `trusted` is true only when the host itself produced every field: builtins and
// the shell tool. Plugin and MCP results are untrusted unless they opt in with a
// complete receipt.
export type HarnessMMReceipt = {
  readonly version: 1
  readonly source: "builtin" | "shell" | "task" | "plugin" | "mcp"
  readonly trusted: boolean
  readonly outcome: "completed" | "failed" | "denied" | "timeout" | "aborted" | "interrupted" | "unknown"
  readonly exitCode: number | null
  readonly signal: string | null
  readonly httpStatus: number | null
  readonly contentHash: string | null
  readonly diagnostics?: { readonly errors: number; readonly warnings: number }
}

export const CARRIER_TOOLS = ["bash", "edit", "write", "apply_patch"] as const
export type CarrierTool = (typeof CARRIER_TOOLS)[number]

// Tools that mutate session steering state rather than physical state. A plan
// node must never target one: executing the workbrief tool publishes
// WorkBrief.Event.Updated, which invalidates the very graph that dispatched it.
export const SESSION_STATE_TOOLS = ["workbrief"] as const

export function isSessionStateTool(tool: string): boolean {
  return (SESSION_STATE_TOOLS as ReadonlyArray<string>).includes(tool)
}

export const GUARD_KEYS = [
  "return_code",
  "stdout_contains",
  "stdout_equals",
  "stderr_empty",
  "json_equals",
  "diagnostics_clean",
  "file_hash_eq",
  "roi_pixel_hash_eq",
  "all",
] as const

// Guard primitives whose fields the host actually populates in this build.
// The others stay in the type union for future producers, but plans cannot
// select them: a guard that can never leave "unsupported" would silently
// disable the fast path instead of failing fast.
export const SUPPORTED_GUARD_KEYS = ["return_code", "json_equals", "diagnostics_clean", "all"] as const

export function isCarrierTool(tool: string): tool is CarrierTool {
  return (CARRIER_TOOLS as ReadonlyArray<string>).includes(tool)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// The plan instance rides the root tool-call arguments and is removed before
// persistence. The root tool must receive byte-identical native arguments.
export function stripPlan(tool: string, input: unknown): unknown {
  if (!isCarrierTool(tool) || !isRecord(input) || !("chisel_plan" in input)) return input
  const { chisel_plan: _plan, ...native } = input
  return native
}

export function readPlan(tool: string, input: unknown): unknown {
  if (!isCarrierTool(tool) || !isRecord(input)) return undefined
  return input.chisel_plan
}

// Constant tool-schema extension. It is added at the end, never touches
// `required`, and stays byte-identical for the whole session.
export const PLAN_SCHEMA = {
  type: "object",
  description: "Optional executable decision graph for the deterministic fast path.",
  properties: {
    candidates: {
      type: "array",
      description: "Literal, complete candidate calls.",
      maxItems: 16,
      items: {
        type: "object",
        properties: {
          candidate_id: { type: "string", description: "Unique id inside this graph." },
          predecessor_id: { type: "string", description: '"root" or another candidate_id.' },
          tool: { type: "string", description: "A live tool id available in this session." },
          arguments: { type: "object", description: "Exact native arguments for that tool." },
          guard: { type: "object", description: "Guard expression over the predecessor receipt." },
        },
        required: ["candidate_id", "predecessor_id", "tool", "arguments", "guard"],
        additionalProperties: false,
      },
    },
  },
  required: ["candidates"],
  additionalProperties: false,
} as const

export function augmentPlanSchema(schema: unknown): unknown {
  if (!isRecord(schema)) return schema
  const properties = isRecord(schema.properties) ? schema.properties : {}
  return {
    ...schema,
    properties: { ...properties, chisel_plan: PLAN_SCHEMA },
  }
}

export const CONTRACT_TEXT = [
  "<harnessmm_contract>",
  "A tool call may carry an optional `chisel_plan` object describing a small dependency graph of follow-up tool calls whose arguments are already fully known.",
  "Rules: the graph must be literal (no placeholders), acyclic, within the configured candidate limit (hard ceiling 16), and every candidate must name a tool visible in this session; `predecessor_id` is either `root` or another candidate id.",
  "A plan is subordinate to the session Work Brief. If the brief records a constraint or acceptance criterion the plan would violate, or leaves an open question unresolved, omit `chisel_plan` instead of planning past it; plan candidates may not target `workbrief` itself.",
  "A candidate guard may only use host receipt fields this build can produce: return_code, json_equals, diagnostics_clean, or all of these. Other guard keys are rejected at compile time.",
  "Omit `chisel_plan` whenever any argument is still unknown. An omitted, empty, or rejected plan runs the normal tool call unchanged; the plan itself is never shown back to you in history.",
  "</harnessmm_contract>",
].join("\n")

export function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex")
}

export function canonicalJson(value: unknown): string {
  if (value === undefined) return "undefined"
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`
}

export function hashJson(value: unknown): string {
  return sha256(canonicalJson(value))
}

export function routeHash(route: HarnessMMRoute): string {
  return hashJson({
    providerID: route.providerID,
    modelID: route.modelID,
    agentName: route.agentName,
    variant: route.variant ?? null,
  })
}

export function epochId(input: {
  compactionSeq: number
  remoteReplay: number
  baselineHash: string
  routeHash: string
}): string {
  return hashJson({
    compactionSeq: input.compactionSeq,
    remoteReplay: input.remoteReplay,
    baselineHash: input.baselineHash,
    routeHash: input.routeHash,
  })
}
