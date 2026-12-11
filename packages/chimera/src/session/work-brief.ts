import { Effect, Layer, Context, Schema, Types } from "effect"
import { eq } from "drizzle-orm"
import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { Database } from "@/storage/db"
import { zod } from "@/util/effect-zod"
import { withStatics } from "@/util/schema"
import { SessionID } from "@/contracts/session-ids"
import { WorkBriefTable } from "@/storage/tables/session.sql"

const MAX_ITEMS = 12
const MAX_ITEM_CHARS = 300
const DEFAULT_CLOSEOUT = "Mutations are audited automatically at edit time; run the project's verification commands before claiming completion."

export const Info = Schema.Struct({
  intent: Schema.optional(Schema.String),
  confirmedDecisions: Schema.Array(Schema.String),
  constraints: Schema.Array(Schema.String),
  acceptanceCriteria: Schema.Array(Schema.String),
  openQuestions: Schema.Array(Schema.String),
  relevantEvidence: Schema.Array(Schema.String),
  closeout: Schema.Array(Schema.String),
})
  .annotate({ identifier: "WorkBrief" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type Info = Types.DeepMutable<Schema.Schema.Type<typeof Info>>

export const Event = {
  Updated: BusEvent.define(
    "work_brief.updated",
    Schema.Struct({
      sessionID: SessionID,
      brief: Info,
    }),
  ),
}

export interface Interface {
  readonly get: (sessionID: SessionID) => Effect.Effect<Info>
  readonly update: (input: { sessionID: SessionID; brief: Info }) => Effect.Effect<void>
  readonly render: (sessionID: SessionID) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionWorkBrief") {}

const empty = (): Info => ({
  confirmedDecisions: [],
  constraints: [],
  acceptanceCriteria: [],
  openQuestions: [],
  relevantEvidence: [],
  closeout: [],
})

function compact(input: string) {
  const value = input.replace(/\s+/g, " ").trim()
  return value.length > MAX_ITEM_CHARS ? `${value.slice(0, MAX_ITEM_CHARS - 3)}...` : value
}

function compactItems(items: ReadonlyArray<string> | undefined) {
  return [...new Set((items ?? []).map(compact).filter(Boolean))].slice(0, MAX_ITEMS)
}

export function normalize(input: Partial<Info> | undefined): Info {
  return {
    ...(input?.intent ? { intent: compact(input.intent) } : {}),
    confirmedDecisions: compactItems(input?.confirmedDecisions),
    constraints: compactItems(input?.constraints),
    acceptanceCriteria: compactItems(input?.acceptanceCriteria),
    openQuestions: compactItems(input?.openQuestions),
    relevantEvidence: compactItems(input?.relevantEvidence),
    closeout: compactItems(input?.closeout),
  }
}

function isEmpty(brief: Info) {
  return (
    !brief.intent &&
    brief.confirmedDecisions.length === 0 &&
    brief.constraints.length === 0 &&
    brief.acceptanceCriteria.length === 0 &&
    brief.openQuestions.length === 0 &&
    brief.relevantEvidence.length === 0 &&
    brief.closeout.length === 0
  )
}

function list(items: ReadonlyArray<string>, fallback = "None") {
  return items.length ? items.map((item) => `- ${item}`) : [`- ${fallback}`]
}

export function format(brief: Info) {
  if (isEmpty(brief)) return undefined
  return [
    "## Current Work Brief",
    "",
    "Intent:",
    ...(brief.intent ? [`- ${brief.intent}`] : ["- None recorded"]),
    "",
    "Confirmed Decisions:",
    ...list(brief.confirmedDecisions),
    "",
    "Constraints:",
    ...list(brief.constraints),
    "",
    "Acceptance Criteria:",
    ...list(brief.acceptanceCriteria),
    "",
    "Open Questions:",
    ...list(brief.openQuestions),
    "",
    "Relevant Evidence:",
    ...list(brief.relevantEvidence),
    "",
    "Closeout:",
    ...list(brief.closeout.length ? brief.closeout : [DEFAULT_CLOSEOUT]),
  ].join("\n")
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service

    const get = Effect.fn("WorkBrief.get")(function* (sessionID: SessionID) {
      const rows = yield* Effect.sync(() =>
        Database.use((db) => db.select().from(WorkBriefTable).where(eq(WorkBriefTable.session_id, sessionID)).limit(1).all()),
      )
      return normalize(rows[0]?.data)
    })

    const update = Effect.fn("WorkBrief.update")(function* (input: { sessionID: SessionID; brief: Info }) {
      const brief = normalize(input.brief)
      yield* Effect.sync(() =>
        Database.transaction((db) => {
          db.delete(WorkBriefTable).where(eq(WorkBriefTable.session_id, input.sessionID)).run()
          if (isEmpty(brief)) return
          db.insert(WorkBriefTable)
            .values([{ session_id: input.sessionID, data: brief }])
            .run()
        }),
      )
      yield* bus.publish(Event.Updated, { sessionID: input.sessionID, brief })
    })

    const render = Effect.fn("WorkBrief.render")(function* (sessionID: SessionID) {
      return format(yield* get(sessionID))
    })

    return Service.of({ get, update, render })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Bus.layer))

/**
 * Copy the source session's work brief row onto the target session. A fork
 * that never recorded a brief copies nothing (no empty row is written).
 * Standalone (not a service method) so Session.fork can snapshot the brief
 * without taking a WorkBrief layer dependency.
 */
export function copy(input: { from: SessionID; to: SessionID }) {
  return Database.transaction(
    (tx) => {
      const source = tx.select().from(WorkBriefTable).where(eq(WorkBriefTable.session_id, input.from)).get()
      if (!source) return
      tx.delete(WorkBriefTable).where(eq(WorkBriefTable.session_id, input.to)).run()
      tx.insert(WorkBriefTable).values([{ session_id: input.to, data: source.data }]).run()
    },
    { behavior: "immediate" },
  )
}

export * as WorkBrief from "./work-brief"
