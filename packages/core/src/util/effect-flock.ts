import path from "path"
import os from "os"
import nodeFs from "fs"
import { randomUUID } from "crypto"
import { Context, Effect, Function, Layer, Option, Schedule, Schema } from "effect"
import type { FileSystem, Scope } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { AppFileSystem } from "../filesystem"
import { Global } from "../global"
import { Hash } from "./hash"

export class LockTimeoutError extends Schema.TaggedErrorClass<LockTimeoutError>()("LockTimeoutError", {
  key: Schema.String,
}) {}

export class LockCompromisedError extends Schema.TaggedErrorClass<LockCompromisedError>()("LockCompromisedError", {
  detail: Schema.String,
}) {}

class ReleaseError extends Schema.TaggedErrorClass<ReleaseError>()("ReleaseError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.detail
  }
}

class NotAcquired extends Schema.TaggedErrorClass<NotAcquired>()("NotAcquired", {}) {}

export type LockError = LockTimeoutError | LockCompromisedError

export interface Timing {
  readonly staleMs: number
  readonly timeoutMs: number
  readonly baseDelayMs: number
  readonly maxDelayMs: number
  readonly heartbeatMs: number
}

const defaultTiming: Timing = {
  staleMs: 60_000,
  timeoutMs: 5 * 60_000,
  baseDelayMs: 100,
  maxDelayMs: 2_000,
  heartbeatMs: 20_000,
}

const LockMetaJson = Schema.fromJsonString(
  Schema.Struct({
    token: Schema.String,
    pid: Schema.Number,
    hostname: Schema.String,
    createdAt: Schema.String,
  }),
)

const decodeMeta = Schema.decodeUnknownSync(LockMetaJson)
const encodeMeta = Schema.encodeSync(LockMetaJson)

export interface Interface {
  readonly acquire: (key: string, dir?: string) => Effect.Effect<void, LockError, Scope.Scope>
  readonly withLock: {
    (key: string, dir?: string): <A, E, R>(body: Effect.Effect<A, E, R>) => Effect.Effect<A, E | LockError, R>
    <A, E, R>(body: Effect.Effect<A, E, R>, key: string, dir?: string): Effect.Effect<A, E | LockError, R>
  }
}

export class Service extends Context.Service<Service, Interface>()("EffectFlock") {}

function isLocalPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== "EPERM") return false
  }
  if (process.platform !== "linux") return true
  try {
    const raw = nodeFs.readFileSync(`/proc/${pid}/stat`, "utf8")
    const closeParen = raw.lastIndexOf(")")
    if (closeParen !== -1) {
      const state = raw.slice(closeParen + 1).trimStart()[0]
      if (state === "Z" || state === "X" || state === "x") return false
    }
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ESRCH") return false
    return true
  }
}

const mtimeMs = (info: FileSystem.File.Info) => Option.getOrElse(info.mtime, () => new Date(0)).getTime()

const isPathGone = (e: PlatformError) => e.reason._tag === "NotFound" || e.reason._tag === "Unknown"

export const layerWithTiming = (input: Partial<Timing> = {}): Layer.Layer<
  Service,
  never,
  Global.Service | AppFileSystem.Service
> => {
  const timing = { ...defaultTiming, ...input }
  const retrySchedule = Schedule.exponential(timing.baseDelayMs, 1.7).pipe(
    Schedule.either(Schedule.spaced(timing.maxDelayMs)),
    Schedule.jittered,
    Schedule.while((meta) => meta.elapsed < timing.timeoutMs),
  )

  return Layer.effect(
    Service,
    Effect.gen(function* () {
      const global = yield* Global.Service
      const fs = yield* AppFileSystem.Service
      const lockRoot = path.join(global.state, "locks")
      const hostname = os.hostname()
      const ensuredDirs = new Set<string>()

      const safeStat = (file: string) =>
        fs.stat(file).pipe(
          Effect.catchIf(isPathGone, () => Effect.void),
          Effect.orDie,
        )

      const forceRemove = (target: string) => fs.remove(target, { recursive: true }).pipe(Effect.ignore)

      const atomicMkdir = (dir: string) =>
        fs.makeDirectory(dir, { mode: 0o700 }).pipe(
          Effect.as(true),
          Effect.catchIf(
            (e) => e.reason._tag === "AlreadyExists",
            () => Effect.succeed(false),
          ),
          Effect.orDie,
        )

      const exclusiveWrite = (filePath: string, content: string, lockDir: string, detail: string) =>
        fs.writeFileString(filePath, content, { flag: "wx" }).pipe(
          Effect.catch(() =>
            Effect.gen(function* () {
              yield* forceRemove(lockDir)
              return yield* new LockCompromisedError({ detail })
            }),
          ),
        )

      const cleanStaleBreaker = Effect.fnUntraced(function* (breakerPath: string) {
        const bs = yield* safeStat(breakerPath)
        if (bs && Date.now() - mtimeMs(bs) > timing.staleMs) yield* forceRemove(breakerPath)
        return false
      })

      const ensureDir = Effect.fnUntraced(function* (dir: string) {
        if (ensuredDirs.has(dir)) return
        yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.orDie)
        ensuredDirs.add(dir)
      })

      const hasLiveLocalOwner = Effect.fnUntraced(function* (metaPath: string) {
        const raw = yield* fs.readFileString(metaPath).pipe(Effect.option)
        if (Option.isNone(raw)) return false
        try {
          const parsed = decodeMeta(raw.value)
          return parsed.hostname === hostname && isLocalPidAlive(parsed.pid)
        } catch {
          return false
        }
      })

      const isStale = Effect.fnUntraced(function* (lockDir: string, heartbeatPath: string, metaPath: string) {
        const now = Date.now()

        const hb = yield* safeStat(heartbeatPath)
        if (hb) {
          if (now - mtimeMs(hb) <= timing.staleMs) return false
          return !(yield* hasLiveLocalOwner(metaPath))
        }

        const meta = yield* safeStat(metaPath)
        if (meta) {
          if (now - mtimeMs(meta) <= timing.staleMs) return false
          return !(yield* hasLiveLocalOwner(metaPath))
        }

        const dir = yield* safeStat(lockDir)
        if (!dir) return false

        if (now - mtimeMs(dir) <= timing.staleMs) return false
        return !(yield* hasLiveLocalOwner(metaPath))
      })

      type Handle = { token: string; metaPath: string; heartbeatPath: string; lockDir: string }

      const tryAcquireLockDir = (lockDir: string, key: string) =>
        Effect.gen(function* () {
          const token = randomUUID()
          const metaPath = path.join(lockDir, "meta.json")
          const heartbeatPath = path.join(lockDir, "heartbeat")
          const created = yield* atomicMkdir(lockDir)

          if (!created) {
            if (!(yield* isStale(lockDir, heartbeatPath, metaPath))) return yield* new NotAcquired()

            const breakerPath = lockDir + ".breaker"
            const claimed = yield* fs.makeDirectory(breakerPath, { mode: 0o700 }).pipe(
              Effect.as(true),
              Effect.catchIf(
                (e) => e.reason._tag === "AlreadyExists",
                () => cleanStaleBreaker(breakerPath),
              ),
              Effect.catchIf(isPathGone, () => Effect.succeed(false)),
              Effect.orDie,
            )

            if (!claimed) return yield* new NotAcquired()

            const recreated = yield* Effect.gen(function* () {
              if (!(yield* isStale(lockDir, heartbeatPath, metaPath))) return false
              yield* forceRemove(lockDir)
              return yield* atomicMkdir(lockDir)
            }).pipe(Effect.ensuring(forceRemove(breakerPath)))

            if (!recreated) return yield* new NotAcquired()
          }

          yield* exclusiveWrite(heartbeatPath, "", lockDir, "heartbeat already existed")
          const metaJson = encodeMeta({ token, pid: process.pid, hostname, createdAt: new Date().toISOString() })
          yield* exclusiveWrite(metaPath, metaJson, lockDir, "meta.json already existed")
          return { token, metaPath, heartbeatPath, lockDir } satisfies Handle
        }).pipe(
          Effect.uninterruptible,
          Effect.withSpan("EffectFlock.tryAcquire", {
            attributes: { key },
          }),
        )

      const acquireHandle = (lockfile: string, key: string): Effect.Effect<Handle, LockError> =>
        tryAcquireLockDir(lockfile, key).pipe(
          Effect.retry({
            while: (err) => err._tag === "NotAcquired",
            schedule: retrySchedule,
          }),
          Effect.catchTag("NotAcquired", () => Effect.fail(new LockTimeoutError({ key }))),
        )

      const release = (handle: Handle) =>
        Effect.gen(function* () {
          const raw = yield* fs.readFileString(handle.metaPath).pipe(
            Effect.catch((err) => {
              if (isPathGone(err)) return Effect.die(new ReleaseError({ detail: "metadata missing" }))
              return Effect.die(err)
            }),
          )

          const parsed = yield* Effect.try({
            try: () => decodeMeta(raw),
            catch: (cause) => new ReleaseError({ detail: "metadata invalid", cause }),
          }).pipe(Effect.orDie)

          if (parsed.token !== handle.token) return yield* Effect.die(new ReleaseError({ detail: "token mismatch" }))
          yield* forceRemove(handle.lockDir)
        })

      const acquire = Effect.fn("EffectFlock.acquire")(function* (key: string, dir?: string) {
        const lockDir = dir ?? lockRoot
        yield* ensureDir(lockDir)
        const lockfile = path.join(lockDir, Hash.fast(key) + ".lock")
        const handle = yield* Effect.acquireRelease(acquireHandle(lockfile, key).pipe(Effect.interruptible), release)
        yield* fs
          .utimes(handle.heartbeatPath, new Date(), new Date())
          .pipe(Effect.ignore, Effect.repeat(Schedule.spaced(timing.heartbeatMs)), Effect.forkScoped)
      })

      const withLock: Interface["withLock"] = Function.dual(
        (args) => Effect.isEffect(args[0]),
        <A, E, R>(body: Effect.Effect<A, E, R>, key: string, dir?: string): Effect.Effect<A, E | LockError, R> =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* acquire(key, dir)
              return yield* body
            }),
          ),
      )

      return Service.of({ acquire, withLock })
    }),
  )
}

export const layer = layerWithTiming()

export const defaultLayer = layer.pipe(Layer.provide(AppFileSystem.defaultLayer), Layer.provide(Global.layer))

export * as EffectFlock from "./effect-flock"
