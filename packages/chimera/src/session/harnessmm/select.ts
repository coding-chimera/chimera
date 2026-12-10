export * as HarnessMMSelect from "./select"

import type { CompiledNode } from "./contracts"
import { specificity } from "./guards"

export type Selection =
  | { readonly kind: "selected"; readonly node: CompiledNode }
  | { readonly kind: "abstain"; readonly reason: "no-candidate" | "multiple-candidates" | "no-unique-strong" }

/**
 * Tier 1 is the MVP default: exactly one eligible candidate or nothing. Tier 2
 * additionally requires that the single winner carries a strictly stronger
 * guard than every other eligible candidate; equal guards abstain.
 */
export function select(nodes: ReadonlyArray<CompiledNode>, tier: 1 | 2): Selection {
  if (nodes.length === 0) return { kind: "abstain", reason: "no-candidate" }
  if (nodes.length === 1) return { kind: "selected", node: nodes[0] }
  if (tier === 1) return { kind: "abstain", reason: "multiple-candidates" }
  const scored = nodes
    .map((node) => ({ node, score: specificity(node.guard) }))
    .sort((a, b) => b.score - a.score)
  if (scored[0].score > scored[1].score) return { kind: "selected", node: scored[0].node }
  return { kind: "abstain", reason: "no-unique-strong" }
}
