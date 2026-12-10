export * as HarnessMMAnchor from "./anchor"

import { Effect } from "effect"
import type { SessionID } from "@/contracts/session-ids"
import { WorkBrief } from "../work-brief"
import { hashJson, type WorkBriefAnchor } from "./contracts"

/**
 * The anchor covers the semantic fields that steer the next step after
 * WorkBrief.normalize: truncation and dedupe are already applied by `get`, so a
 * difference the model cannot see never triggers an anchor drift. openQuestions
 * participates because an unresolved question must stop the fast path;
 * relevantEvidence is the only deliberate exclusion — it is an append-only log,
 * and recording new evidence must not invalidate an otherwise valid plan.
 */
type BriefView = {
  readonly intent?: string
  readonly confirmedDecisions: ReadonlyArray<string>
  readonly constraints: ReadonlyArray<string>
  readonly acceptanceCriteria: ReadonlyArray<string>
  readonly openQuestions: ReadonlyArray<string>
  readonly closeout: ReadonlyArray<string>
}

export function fromBrief(brief: BriefView, capturedAt: number): WorkBriefAnchor {
  const snapshot = {
    // WorkBrief.normalize drops an empty intent, so an empty string must hash
    // the same as an absent one.
    intent: brief.intent ? brief.intent : null,
    confirmedDecisions: [...brief.confirmedDecisions],
    constraints: [...brief.constraints],
    acceptanceCriteria: [...brief.acceptanceCriteria],
    openQuestions: [...brief.openQuestions],
    closeout: [...brief.closeout],
  }
  return {
    anchorHash: hashJson(snapshot),
    ...snapshot,
    capturedAt,
  }
}

export function capture(workBrief: WorkBrief.Interface, sessionID: SessionID): Effect.Effect<WorkBriefAnchor> {
  return Effect.map(workBrief.get(sessionID), (brief) => fromBrief(brief, Date.now()))
}

export function hash(
  anchor: Pick<
    WorkBriefAnchor,
    "intent" | "confirmedDecisions" | "constraints" | "acceptanceCriteria" | "openQuestions" | "closeout"
  >,
): string {
  return hashJson({
    intent: anchor.intent,
    confirmedDecisions: anchor.confirmedDecisions,
    constraints: anchor.constraints,
    acceptanceCriteria: anchor.acceptanceCriteria,
    openQuestions: anchor.openQuestions,
    closeout: anchor.closeout,
  })
}
