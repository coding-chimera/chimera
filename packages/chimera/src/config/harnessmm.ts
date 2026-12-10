export * as ConfigHarnessMM from "./harnessmm"

import { Schema } from "effect"
import { zod } from "@/util/effect-zod"
import { NonNegativeInt, PositiveInt, withStatics } from "@/util/schema"

// Hard ceiling from the EDG compiler contract. The configurable value may only
// lower it; a plan that exceeds either number is rejected, never truncated.
export const HARD_MAXIMUM_CANDIDATES = 16

export const Info = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean).annotate({
    description:
      "Enable the HarnessMM deterministic-reuse kernel. Defaults to false; when false no contract segment, tool-schema field, ledger write, or bypass path is active.",
  }),
  maximumCandidates: Schema.optional(PositiveInt).annotate({
    description: `Maximum candidates accepted in one chisel_plan graph. Defaults to 8; values above ${HARD_MAXIMUM_CANDIDATES} are clamped to the hard ceiling.`,
  }),
  maximumFastSteps: Schema.optional(PositiveInt).annotate({
    description: "Maximum consecutive fast-path steps before the loop must return to the model. Defaults to 8.",
  }),
  minimumChain: Schema.optional(NonNegativeInt).annotate({
    description: "Minimum candidate-chain length required to keep a compiled bank. Defaults to 1.",
  }),
  abstainOnOpenQuestions: Schema.optional(Schema.Boolean).annotate({
    description:
      "Abstain from admitting a plan while the session Work Brief still has open questions. Defaults to true: the brief's unresolved questions must stop the fast path.",
  }),
  tier: Schema.optional(Schema.Literals([1, 2])).annotate({
    description: "Selector tier. Tier 1 abstains unless exactly one candidate is eligible; tier 2 also requires a unique strong candidate. Defaults to 1.",
  }),
  bypass: Schema.optional(Schema.Boolean).annotate({
    description:
      "Enable certified callback substitution. Defaults to true when the kernel is enabled. Set false for the A1 ablation (plans compile and admit, but the model always executes).",
  }),
  oncePerGraph: Schema.optional(Schema.Boolean).annotate({
    description:
      "Allow at most one bypass per compiled graph, then discard the remaining nodes. Defaults to false; set true for the A2 ablation.",
  }),
}).pipe(withStatics((s) => ({ zod: zod(s) })))

export type Info = Schema.Schema.Type<typeof Info>

export const Defaults = {
  enabled: false,
  maximumCandidates: 8,
  maximumFastSteps: 8,
  minimumChain: 1,
  abstainOnOpenQuestions: true,
  tier: 1 as const,
  bypass: true,
  oncePerGraph: false,
}

export type Resolved = {
  readonly enabled: boolean
  readonly maximumCandidates: number
  readonly maximumFastSteps: number
  readonly minimumChain: number
  readonly abstainOnOpenQuestions: boolean
  readonly tier: 1 | 2
  readonly bypass: boolean
  readonly oncePerGraph: boolean
}

export function resolve(input: Info | undefined): Resolved {
  return {
    enabled: input?.enabled ?? Defaults.enabled,
    maximumCandidates: Math.min(input?.maximumCandidates ?? Defaults.maximumCandidates, HARD_MAXIMUM_CANDIDATES),
    maximumFastSteps: input?.maximumFastSteps ?? Defaults.maximumFastSteps,
    minimumChain: input?.minimumChain ?? Defaults.minimumChain,
    abstainOnOpenQuestions: input?.abstainOnOpenQuestions ?? Defaults.abstainOnOpenQuestions,
    tier: input?.tier ?? Defaults.tier,
    bypass: input?.bypass ?? Defaults.bypass,
    oncePerGraph: input?.oncePerGraph ?? Defaults.oncePerGraph,
  }
}
