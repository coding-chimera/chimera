export * as HarnessMMPrefix from "./prefix"

import { sha256 } from "./contracts"

export type PrefixManifest = {
  readonly systemHash: string
  readonly toolsHash: string
  readonly prefixHash: string
  readonly segments: ReadonlyArray<{ readonly key: string; readonly hash: string }>
}

type ToolShape = { readonly description?: string; readonly inputSchema?: unknown }

function toolSummary(tools: Record<string, ToolShape>) {
  return Object.entries(tools)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([id, tool]) => ({ id, description: tool.description, inputSchema: tool.inputSchema }))
}

/**
 * Byte-stable prefix manifest: system prompt segments and the permission-filtered
 * tool array. Only these two surfaces participate; runtime-context tails and
 * message history are intentionally absent.
 */
export function compute(system: ReadonlyArray<string>, tools: Record<string, ToolShape>): PrefixManifest {
  const segments = system.map((content, index) => ({ key: `system/${index}`, hash: sha256(content) }))
  const systemHash = sha256(system.join("\n"))
  const toolsHash = sha256(JSON.stringify(toolSummary(tools)))
  return {
    systemHash,
    toolsHash,
    prefixHash: sha256(`${systemHash}:${toolsHash}`),
    segments,
  }
}

export type PrefixComparison =
  | { readonly ok: true }
  | { readonly ok: false; readonly changed: ReadonlyArray<string> }

export function compare(baseline: PrefixManifest, current: PrefixManifest): PrefixComparison {
  const changed: string[] = []
  if (baseline.systemHash !== current.systemHash) changed.push("system")
  if (baseline.toolsHash !== current.toolsHash) changed.push("tools")
  const baselineSegments = new Map(baseline.segments.map((segment) => [segment.key, segment.hash]))
  for (const segment of current.segments) {
    if (baselineSegments.get(segment.key) !== segment.hash) changed.push(segment.key)
  }
  for (const segment of baseline.segments) {
    if (!current.segments.some((item) => item.key === segment.key)) changed.push(segment.key)
  }
  return changed.length === 0 ? { ok: true } : { ok: false, changed }
}
