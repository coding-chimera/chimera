export * as HarnessMMAnchor from "./anchor"

import { Effect } from "effect"
import type { SessionID } from "@/contracts/session-ids"
import { WorkBrief } from "../work-brief"
import { hashJson, type WorkBriefAnchor } from "./contracts"

/**
 * The anchor covers the five semantic fields the model actually sees after
 * WorkBrief.normalize: truncation and dedupe are already applied by `get`, so a
 * difference the model cannot see never triggers an anchor drift. openQuestions
 * and relevantEvidence are deliberately excluded.
 */
type BriefView = {
  readonly intent?: string
  readonly confirmedDecisions: ReadonlyArray<string>
  readonly constraints: ReadonlyArray<string>
  readonly acceptanceCriteria: ReadonlyArray<string>
  readonly closeout: ReadonlyArray<string>
}

export function fromBrief(brief: BriefView, capturedAt: number): WorkBriefAnchor {
  const snapshot = {
    intent: brief.intent ?? null,
    confirmedDecisions: [...brief.confirmedDecisions],
    constraints: [...brief.constraints],
    acceptanceCriteria: [...brief.acceptanceCriteria],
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

export function hash(anchor: Pick<WorkBriefAnchor, "intent" | "confirmedDecisions" | "constraints" | "acceptanceCriteria" | "closeout">): string {
  return hashJson({
    intent: anchor.intent,
    confirmedDecisions: anchor.confirmedDecisions,
    constraints: anchor.constraints,
    acceptanceCriteria: anchor.acceptanceCriteria,
    closeout: anchor.closeout,
  })
}
