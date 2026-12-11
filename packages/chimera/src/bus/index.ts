import { Effect, Exit, Layer, PubSub, Scope, Context, Stream, Schema } from "effect"
import { EffectBridge } from "@/effect/bridge"
import * as Log from "@opencode-ai/core/util/log"
import { BusEvent } from "./bus-event"
import { GlobalBus } from "./global"
import { InstanceState } from "@/effect/instance-state"
import { makeRuntime } from "@/effect/run-service"
import { Identifier } from "@/id/id"

const log = Log.create({ service: "bus" })

// (R1) A2: bound the per-instance PubSub buffers. `PubSub.unbounded` grows without limit
// when any subscriber stalls (a slow SSE fan-out fiber, a suspended callback bridge); on a
// 20h server run that is pure JSC heap growth. `sliding` keeps the newest events and drops
// the oldest on overflow, matching the drop-oldest semantics the SSE AsyncQueue downstream
// already applies at 1024. 8192 is far above any healthy subscriber lag, so only a
// pathological consumer ever sees drops.
const PUBSUB_CAPACITY = 1_024

// (R1) A2: hard cap on the typed PubSub map. Keys are BusEvent schema types (finite, ~65),
// so the cap is never reached in practice; exceeding it means dynamically-generated event
// types are leaking one PubSub each, and failing loudly beats unbounded resident growth.
const MAX_TYPED_PUBSUBS = 256

type BusProperties<D extends BusEvent.Definition<string, Schema.Top>> = Schema.Schema.Type<D["properties"]>

export const InstanceDisposed = BusEvent.define(
  "server.instance.disposed",
  Schema.Struct({
    directory: Schema.String,
  }),
)

type Payload<D extends BusEvent.Definition = BusEvent.Definition> = {
  id: string
  type: D["type"]
  properties: BusProperties<D>
}

type State = {
  wildcard: PubSub.PubSub<Payload> | undefined
  typed: Map<string, PubSub.PubSub<Payload>>
}

export interface Interface {
  readonly publish: <D extends BusEvent.Definition>(
    def: D,
    properties: BusProperties<D>,
    options?: { id?: string },
  ) => Effect.Effect<void>
  readonly subscribe: <D extends BusEvent.Definition>(def: D) => Stream.Stream<Payload<D>>
  readonly subscribeAll: () => Stream.Stream<Payload>
  readonly subscribeCallback: <D extends BusEvent.Definition>(
    def: D,
    callback: (event: Payload<D>) => unknown,
  ) => Effect.Effect<() => void>
  readonly subscribeAllCallback: (callback: (event: any) => unknown) => Effect.Effect<() => void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Bus") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const state = yield* InstanceState.make<State>(
      Effect.fn("Bus.state")(function* (ctx) {
        const s: State = {
          wildcard: undefined,
          typed: new Map(),
        }

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            if (s.wildcard) {
              // Publish InstanceDisposed before shutting down so subscribers see it
              yield* PubSub.publish(s.wildcard, {
                type: InstanceDisposed.type,
                id: createID(),
                properties: { directory: ctx.directory },
              })
              yield* PubSub.shutdown(s.wildcard)
            }
            for (const ps of s.typed.values()) {
              yield* PubSub.shutdown(ps)
            }
          }),
        )

        return s
      }),
    )

    function getOrCreateWildcard(s: State) {
      return Effect.gen(function* () {
        if (!s.wildcard) {
          s.wildcard = yield* PubSub.sliding<Payload>(PUBSUB_CAPACITY)
        }
        return s.wildcard
      })
    }

    function getOrCreate<D extends BusEvent.Definition>(state: State, def: D) {
      return Effect.gen(function* () {
        let ps = state.typed.get(def.type)
        if (!ps) {
          if (state.typed.size >= MAX_TYPED_PUBSUBS) {
            log.error("typed pubsub capacity exceeded", { type: def.type, capacity: MAX_TYPED_PUBSUBS })
            return yield* Effect.die(
              new Error(`Bus typed PubSub capacity exceeded (${MAX_TYPED_PUBSUBS}) subscribing to ${def.type}`),
            )
          }
          ps = yield* PubSub.sliding<Payload>(PUBSUB_CAPACITY)
          state.typed.set(def.type, ps)
        }
        return ps as unknown as PubSub.PubSub<Payload<D>>
      })
    }

    function publish<D extends BusEvent.Definition>(def: D, properties: BusProperties<D>, options?: { id?: string }) {
      return Effect.gen(function* () {
        const s = yield* InstanceState.get(state)
        const payload: Payload = { id: options?.id ?? createID(), type: def.type, properties }
        // No per-event logging here: publish is the hottest path in the runtime
        // (every streamed token publishes), and a log line per event dominated
        // server CPU and log volume during multi-session streaming.

        const ps = s.typed.get(def.type)
        if (ps) yield* PubSub.publish(ps, payload)
        if (s.wildcard) yield* PubSub.publish(s.wildcard, payload)

        const dir = yield* InstanceState.directory
        const context = yield* InstanceState.context
        const workspace = yield* InstanceState.workspaceID

        GlobalBus.emit("event", {
          directory: dir,
          project: context.project.id,
          workspace,
          payload,
        })
      })
    }

    function subscribe<D extends BusEvent.Definition>(def: D): Stream.Stream<Payload<D>> {
      log.info("subscribing", { type: def.type })
      return Stream.unwrap(
        Effect.gen(function* () {
          const s = yield* InstanceState.get(state)
          const ps = yield* getOrCreate(s, def)
          return Stream.fromPubSub(ps)
        }),
      ).pipe(Stream.ensuring(Effect.sync(() => log.info("unsubscribing", { type: def.type }))))
    }

    function subscribeAll(): Stream.Stream<Payload> {
      log.info("subscribing", { type: "*" })
      return Stream.unwrap(
        Effect.gen(function* () {
          const s = yield* InstanceState.get(state)
          const wildcard = yield* getOrCreateWildcard(s)
          return Stream.fromPubSub(wildcard)
        }),
      ).pipe(Stream.ensuring(Effect.sync(() => log.info("unsubscribing", { type: "*" }))))
    }

    function on<T>(pubsub: PubSub.PubSub<T>, type: string, callback: (event: T) => unknown) {
      return Effect.gen(function* () {
        log.info("subscribing", { type })
        const bridge = yield* EffectBridge.make()
        const scope = yield* Scope.make()
        const subscription = yield* Scope.provide(scope)(PubSub.subscribe(pubsub))

        yield* Scope.provide(scope)(
          Stream.fromSubscription(subscription).pipe(
            Stream.runForEach((msg) =>
              Effect.tryPromise({
                try: () => Promise.resolve().then(() => callback(msg)),
                catch: (cause) => {
                  log.error("subscriber failed", { type, cause })
                },
              }).pipe(Effect.ignore),
            ),
            Effect.forkScoped,
          ),
        )

        return () => {
          log.info("unsubscribing", { type })
          bridge.fork(Scope.close(scope, Exit.void))
        }
      })
    }

    const subscribeCallback = Effect.fn("Bus.subscribeCallback")(function* <D extends BusEvent.Definition>(
      def: D,
      callback: (event: Payload<D>) => unknown,
    ) {
      const s = yield* InstanceState.get(state)
      const ps = yield* getOrCreate(s, def)
      return yield* on(ps, def.type, callback)
    })

    const subscribeAllCallback = Effect.fn("Bus.subscribeAllCallback")(function* (callback: (event: any) => unknown) {
      const s = yield* InstanceState.get(state)
      const wildcard = yield* getOrCreateWildcard(s)
      return yield* on(wildcard, "*", callback)
    })

    return Service.of({ publish, subscribe, subscribeAll, subscribeCallback, subscribeAllCallback })
  }),
)

export const defaultLayer = layer

const { runPromise, runSync } = makeRuntime(Service, layer)

// runSync is safe here because the subscribe chain (InstanceState.get, PubSub.subscribe,
// Scope.make, Effect.forkScoped) is entirely synchronous. If any step becomes async, this will throw.
export function createID() {
  return Identifier.create("evt", "ascending")
}

export async function publish<D extends BusEvent.Definition>(
  def: D,
  properties: BusProperties<D>,
  options?: { id?: string },
) {
  return runPromise((svc) => svc.publish(def, properties, options))
}

export function subscribe<D extends BusEvent.Definition>(def: D, callback: (event: Payload<D>) => unknown) {
  return runSync((svc) => svc.subscribeCallback(def, callback))
}

export function subscribeAll(callback: (event: any) => unknown) {
  return runSync((svc) => svc.subscribeAllCallback(callback))
}

export * as Bus from "."
