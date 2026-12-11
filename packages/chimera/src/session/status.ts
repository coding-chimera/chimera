import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { InstanceState } from "@/effect/instance-state"
import { SessionID } from "@/contracts/session-ids"
import { zod } from "@/util/effect-zod"
import { NonNegativeInt, withStatics } from "@/util/schema"
import { Effect, Layer, Context, Schema } from "effect"
import z from "zod"

export const Info = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("idle"),
  }),
  Schema.Struct({
    type: Schema.Literal("retry"),
    attempt: NonNegativeInt,
    message: Schema.String,
    next: NonNegativeInt,
  }),
  Schema.Struct({
    type: Schema.Literal("busy"),
  }),
])
  .annotate({ identifier: "SessionStatus" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type Info = Schema.Schema.Type<typeof Info>

export const Event = {
  Status: BusEvent.define(
    "session.status",
    Schema.Struct({
      sessionID: SessionID,
      status: Info,
    }),
  ),
  // deprecated
  Idle: BusEvent.define(
    "session.idle",
    Schema.Struct({
      sessionID: SessionID,
    }),
  ),
}

export interface Interface {
  readonly get: (sessionID: SessionID) => Effect.Effect<Info>
  readonly list: () => Effect.Effect<Map<SessionID, Info>>
  readonly set: (sessionID: SessionID, status: Info) => Effect.Effect<void>
  readonly isBusyAnywhere?: (sessionID: SessionID) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionStatus") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const busyCounts = new Map<SessionID, number>()
    const markBusy = (sessionID: SessionID) => {
      busyCounts.set(sessionID, (busyCounts.get(sessionID) ?? 0) + 1)
    }
    const unmarkBusy = (sessionID: SessionID) => {
      const next = (busyCounts.get(sessionID) ?? 0) - 1
      if (next <= 0) {
        busyCounts.delete(sessionID)
        return
      }
      busyCounts.set(sessionID, next)
    }

    const state = yield* InstanceState.make(
      Effect.fn("SessionStatus.state")(function* () {
        const data = new Map<SessionID, Info>()
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const id of data.keys()) unmarkBusy(id)
            data.clear()
          }),
        )
        return data
      }),
    )

    const get = Effect.fn("SessionStatus.get")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      return data.get(sessionID) ?? { type: "idle" as const }
    })

    const list = Effect.fn("SessionStatus.list")(function* () {
      return new Map(yield* InstanceState.get(state))
    })

    const set = Effect.fn("SessionStatus.set")(function* (sessionID: SessionID, status: Info) {
      const data = yield* InstanceState.get(state)
      const wasBusy = data.has(sessionID)
      yield* bus.publish(Event.Status, { sessionID, status })
      if (status.type === "idle") {
        yield* bus.publish(Event.Idle, { sessionID })
        if (wasBusy) unmarkBusy(sessionID)
        data.delete(sessionID)
        return
      }
      if (!wasBusy) markBusy(sessionID)
      data.set(sessionID, status)
    })

    const isBusyAnywhere = (sessionID: SessionID) => Effect.sync(() => (busyCounts.get(sessionID) ?? 0) > 0)

    return Service.of({ get, list, set, isBusyAnywhere })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Bus.layer))

export * as SessionStatus from "./status"
