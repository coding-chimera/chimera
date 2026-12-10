export * as HarnessMMCompiler from "./compiler"

import { Effect } from "effect"
import {
  canonicalJson,
  hashJson,
  isCarrierTool,
  isSessionStateTool,
  SUPPORTED_GUARD_KEYS,
  type ChiselCandidate,
  type CompileRejection,
  type CompileRule,
  type CompiledBank,
  type CompiledNode,
  type GuardExpr,
} from "./contracts"
import { validate } from "./schema-check"

const PLACEHOLDER = /\{\{[^}]*\}\}/

function reject(code: CompileRule, detail: string, nodeID?: string): CompileRejection {
  return { code, detail, ...(nodeID ? { nodeID } : {}) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// A detached root would outlive the turn while the bank already treated it as
// complete. `&&` is a sequencing operator, not detachment; only a bare `&`,
// nohup/disown, or a Windows `start` invocation detaches. Redirections
// (`2>&1`, `&>file`, `>&file`) and quoted ampersands do not.
export function isSelfDetaching(command: string): boolean {
  let quote: '"' | "'" | undefined
  for (let index = 0; index < command.length; index++) {
    const char = command[index]
    if (quote) {
      if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char !== "&") continue
    const previous = command[index - 1]
    const next = command[index + 1]
    if (previous === "\\" || previous === "&" || next === "&") continue
    if (previous === ">" || next === ">") continue
    return true
  }
  if (/\b(nohup|disown)\b/.test(command)) return true
  if (/^\s*start(\s|$)/i.test(command)) return true
  return false
}

function hasPlaceholder(value: unknown): string | undefined {
  if (typeof value === "string") return PLACEHOLDER.test(value) ? value : undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = hasPlaceholder(item)
      if (found) return found
    }
    return undefined
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) {
      const found = hasPlaceholder(item)
      if (found) return found
    }
  }
  return undefined
}

function guardKeysValid(guard: unknown): string | undefined {
  if (!isRecord(guard)) return "guard must be an object"
  const keys = Object.keys(guard)
  if (keys.length !== 1) return `guard must contain exactly one key, got ${keys.join(", ")}`
  const key = keys[0]
  if (!(SUPPORTED_GUARD_KEYS as ReadonlyArray<string>).includes(key))
    return `guard key "${key}" is not supported by host receipts`
  const value = guard[key]
  if (key === "all") {
    if (!Array.isArray(value) || value.length === 0) return "all must be a non-empty array"
    for (const item of value) {
      const error = guardKeysValid(item)
      if (error) return error
    }
    return undefined
  }
  if (key === "return_code" && (typeof value !== "number" || !Number.isInteger(value)))
    return "return_code must be an integer"
  if ((key === "stdout_contains" || key === "stdout_equals") && typeof value !== "string")
    return `${key} must be a string`
  if (key === "stderr_empty" && typeof value !== "boolean") return "stderr_empty must be a boolean"
  if (key === "diagnostics_clean" && value !== true) return "diagnostics_clean must be true"
  if (key === "json_equals") {
    if (!isRecord(value) || !("value" in value)) return "json_equals requires a value"
    if ("path" in value && typeof value.path !== "string") return "json_equals.path must be a string"
  }
  if (key === "file_hash_eq") {
    if (!isRecord(value) || typeof value.path !== "string" || typeof value.hash !== "string")
      return "file_hash_eq requires path and hash"
  }
  if (key === "roi_pixel_hash_eq") {
    if (!isRecord(value) || !Array.isArray(value.region) || value.region.length !== 4 || typeof value.hash !== "string")
      return "roi_pixel_hash_eq requires a four-number region and hash"
  }
  return undefined
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function depths(nodes: ReadonlyArray<ChiselCandidate>): Map<string, number> {
  const byID = new Map(nodes.map((node) => [node.candidate_id, node]))
  const memo = new Map<string, number>()
  const visiting = new Set<string>()
  const depth = (id: string): number => {
    const cached = memo.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return Number.POSITIVE_INFINITY
    visiting.add(id)
    const node = byID.get(id)
    const value = !node ? 1 : node.predecessor_id === "root" ? 1 : 1 + depth(node.predecessor_id)
    visiting.delete(id)
    memo.set(id, value)
    return value
  }
  for (const node of nodes) depth(node.candidate_id)
  return memo
}

export type CompileInput = {
  readonly plan: unknown
  readonly root: { readonly tool: string; readonly args: Record<string, unknown>; readonly callID: string }
  readonly liveSchemas: ReadonlyMap<string, unknown>
  readonly limits: {
    readonly maximumCandidates: number
    readonly maximumFastSteps: number
    readonly minimumChain: number
  }
  readonly now: number
}

export function compile(input: CompileInput): Effect.Effect<CompiledBank, CompileRejection> {
  if (!isRecord(input.plan) || !Array.isArray(input.plan.candidates))
    return Effect.fail(reject("tool_and_args", "plan must contain a candidates array"))
  const candidates = input.plan.candidates as ReadonlyArray<ChiselCandidate>

  if (!isCarrierTool(input.root.tool))
    return Effect.fail(reject("root_fg_sync", `root tool ${input.root.tool} is not a foreground carrier`))
  if (input.root.tool === "bash" && typeof input.root.args.command === "string" && isSelfDetaching(input.root.args.command))
    return Effect.fail(reject("root_fg_sync", "root shell command detaches from the turn"))

  if (candidates.length === 0) return Effect.fail(reject("empty", "plan has no candidates"))
  if (candidates.length > input.limits.maximumCandidates)
    return Effect.fail(reject("bounds", `candidate count ${candidates.length} exceeds ${input.limits.maximumCandidates}`))
  if (candidates.length > 16) return Effect.fail(reject("bounds", "candidate count exceeds the hard ceiling 16"))

  const ids = new Set<string>()
  const byID = new Map<string, ChiselCandidate>()
  for (const candidate of candidates) {
    if (!isRecord(candidate) || typeof candidate.candidate_id !== "string" || candidate.candidate_id.length === 0)
      return Effect.fail(reject("dag", "every candidate needs a non-empty candidate_id"))
    if (candidate.candidate_id === "root")
      return Effect.fail(reject("dag", `candidate_id "root" is reserved`, candidate.candidate_id))
    if (ids.has(candidate.candidate_id)) return Effect.fail(reject("dag", `duplicate candidate_id ${candidate.candidate_id}`))
    ids.add(candidate.candidate_id)
    byID.set(candidate.candidate_id, candidate)
  }
  for (const candidate of candidates) {
    if (candidate.predecessor_id !== "root" && !ids.has(candidate.predecessor_id))
      return Effect.fail(
        reject("dag", `predecessor ${candidate.predecessor_id} does not exist`, candidate.candidate_id),
      )
  }
  const depth = depths(candidates)
  for (const candidate of candidates) {
    const value = depth.get(candidate.candidate_id) ?? Number.POSITIVE_INFINITY
    if (!Number.isFinite(value)) return Effect.fail(reject("dag", "plan contains a cycle", candidate.candidate_id))
    if (value > input.limits.maximumFastSteps)
      return Effect.fail(
        reject("bounds", `chain length ${value} exceeds ${input.limits.maximumFastSteps}`, candidate.candidate_id),
      )
  }
  const longestChain = Math.max(...candidates.map((candidate) => depth.get(candidate.candidate_id) ?? 0))
  if (longestChain < input.limits.minimumChain)
    return Effect.fail(reject("bounds", `chain length ${longestChain} is below ${input.limits.minimumChain}`))

  const nodes: CompiledNode[] = []
  for (const candidate of candidates) {
    if (!isRecord(candidate.arguments))
      return Effect.fail(reject("tool_and_args", "candidate arguments must be an object", candidate.candidate_id))
    if (
      candidate.tool === input.root.tool &&
      canonicalJson(candidate.arguments) === canonicalJson(input.root.args)
    )
      return Effect.fail(
        reject("no_root_duplicate", "candidate duplicates the root call", candidate.candidate_id),
      )

    const schema = input.liveSchemas.get(candidate.tool)
    if (schema === undefined)
      return Effect.fail(reject("tool_and_args", `tool ${candidate.tool} is not available`, candidate.candidate_id))
    // Session-state tools publish WorkBrief.Event.Updated, which is the anchor
    // drift trigger; a plan node targeting one would invalidate its own graph.
    if (isSessionStateTool(candidate.tool))
      return Effect.fail(
        reject("session_state", `tool ${candidate.tool} mutates session state and cannot run in a plan`, candidate.candidate_id),
      )
    const placeholder = hasPlaceholder(candidate.arguments)
    if (placeholder)
      return Effect.fail(
        reject("tool_and_args", `unclosed placeholder ${placeholder}`, candidate.candidate_id),
      )
    const schemaError = validate(schema, candidate.arguments)
    if (schemaError)
      return Effect.fail(reject("tool_and_args", schemaError, candidate.candidate_id))

    const guardError = guardKeysValid(candidate.guard)
    if (guardError) return Effect.fail(reject("guard_keys", guardError, candidate.candidate_id))

    const args = cloneJson(candidate.arguments)
    nodes.push({
      candidateID: candidate.candidate_id,
      predecessorID: candidate.predecessor_id,
      tool: candidate.tool,
      args,
      argsHash: hashJson(args),
      guard: candidate.guard as GuardExpr,
    })
  }

  const graphHash = hashJson({
    version: 1,
    root: { tool: input.root.tool, args: input.root.args },
    nodes: [...nodes]
      .sort((a, b) => a.candidateID.localeCompare(b.candidateID))
      .map((node) => ({
        candidateID: node.candidateID,
        predecessorID: node.predecessorID,
        tool: node.tool,
        args: node.args,
        guard: node.guard,
      })),
  })

  return Effect.succeed({
    version: 1,
    graphHash,
    epoch: "",
    root: { tool: input.root.tool, args: cloneJson(input.root.args), callID: input.root.callID },
    nodes,
    limits: input.limits,
    createdAt: input.now,
  })
}
