/**
 * OrchestrateRuntime — host-side seam for running a model-authored orchestration
 * program in a dedicated worker process.
 *
 * Two-phase contract:
 * - `resolve(request)` validates/normalizes everything (absolute cwd, clamped
 *   budgets, binding index) and returns a fully resolved spec.
 * - `run(spec)` spawns the worker and returns a result. A failing *program* is
 *   reported through `result.error`; only caller misuse rejects.
 *
 * The worker is a hostile peer: it runs arbitrary model code and can write
 * arbitrary stdout bytes. Every inbound line is re-parsed through
 * `protocol.ts`, and ids/bindings/args are re-validated here.
 */

import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Cause, Context, Deferred, Effect, Exit, Layer, Option, Queue, Schema, Scope, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import {
  DEFAULT_MAX_CONCURRENT,
  PROTOCOL_LIMITS,
  checkLosslessJson,
  encodeLosslessJson,
  isStrictlyIncreasingCallID,
  parseChildFrame,
  utf8ByteLength,
  type HostFrame,
  type JsonValue,
} from "@/orchestrate/protocol"

export type ErrorKind =
  | "exception"
  | "timeout"
  | "abort"
  | "worker-exit"
  | "invalid-output"
  | "output-limit"
  | "protocol"

export interface ResultError {
  readonly kind: ErrorKind
  readonly message: string
}

export interface Result {
  readonly value?: JsonValue
  readonly logs: string[]
  readonly error?: ResultError
}

/** A host-side binding exposed to the program under a namespace. */
export type Binding = (args: JsonValue) => JsonValue | Promise<JsonValue>

export type Bindings = Readonly<Record<string, Readonly<Record<string, Binding>>>>

export interface Request {
  readonly code: string
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly maxPending?: number
  readonly maxConcurrent?: number
  readonly maxLogBytes?: number
  readonly maxResultBytes?: number
  readonly signal?: AbortSignal
  readonly bindings?: Bindings
  /** Called once per program log line as it arrives; never used for the final result snapshot. */
  readonly onLog?: (line: string) => void
}

export interface Spec {
  readonly code: string
  readonly cwd: string
  readonly timeoutMs?: number
  readonly maxPending: number
  readonly maxConcurrent: number
  readonly maxLogBytes: number
  readonly maxResultBytes: number
  readonly signal?: AbortSignal
  readonly bindings: Bindings
  readonly namespaces: Readonly<Record<string, readonly string[]>>
  /** Binding name -> implementation. Names are globally unique across namespaces. */
  readonly bindingIndex: ReadonlyMap<string, Binding>
  readonly onLog?: (line: string) => void
}

export class OrchestrateConfigError extends Schema.TaggedErrorClass<OrchestrateConfigError>()(
  "OrchestrateConfigError",
  { message: Schema.String },
) {}

export interface Interface {
  readonly resolve: (request: Request) => Effect.Effect<Spec, OrchestrateConfigError>
  /** Program failures are returned as `result.error`; this effect never fails. */
  readonly run: (spec: Spec) => Effect.Effect<Result>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/OrchestrateRuntime") {}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const RESERVED = new Set(["__proto__", "prototype", "constructor"])
const POSIX_PASSTHROUGH = ["PATH", "HOME", "TMPDIR", "LANG"]
const WINDOWS_PASSTHROUGH = ["SystemRoot", "windir", "PATHEXT", "COMSPEC"]
const FORBIDDEN_ENV = ["BUN_BE_BUN", "BUN_OPTIONS", "NODE_OPTIONS"]
const CHILD_ERROR_KINDS = new Set<ErrorKind>(["exception", "protocol", "invalid-output", "output-limit"])
const DEFAULT_POOL_MAX_IDLE = 2
const DEFAULT_POOL_IDLE_MS = 60_000
const POST_RUN_READY_WAIT_MS = 500

function maxIdleWorkers() {
  const raw = process.env.CHIMERA_ORCH_POOL_MAX_IDLE
  if (raw === undefined || raw === "") return DEFAULT_POOL_MAX_IDLE
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_POOL_MAX_IDLE
  return Math.floor(parsed)
}

function poolIdleTtlMs() {
  const raw = process.env.CHIMERA_ORCH_POOL_IDLE_MS
  if (raw === undefined || raw === "") return DEFAULT_POOL_IDLE_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_POOL_IDLE_MS
  return Math.floor(parsed)
}

function clamp(value: number | undefined, fallback: number, min: number, max: number) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.trunc(value), min), max)
}

/** Optional wall-clock budget: absent or non-positive means no timer at all; positive values floor at 1ms. */
function positiveMs(value: number | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  if (value <= 0) return undefined
  return Math.max(Math.trunc(value), 1)
}

function isStandaloneExecutable() {
  const bun = (globalThis as { Bun?: { isStandaloneExecutable?: boolean } }).Bun
  return bun?.isStandaloneExecutable === true
}

/**
 * Two argv shapes only:
 * - packaged single binary: re-enter self with the child flag
 * - source mode: bun <entry.ts> --orch-child (never read process.argv[1])
 */
function workerArgv() {
  if (isStandaloneExecutable()) return [process.execPath, "--orch-child"]
  return [process.execPath, fileURLToPath(new URL("../entry.ts", import.meta.url)), "--orch-child"]
}

/**
 * Full env replacement (never inherit): only OS/locale plumbing survives, plus
 * the worker marker and process role. Bun/Node option injection and every
 * credential variable are dropped by construction.
 */
function childEnv(token: string, pooled: boolean) {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    const allowed =
      POSIX_PASSTHROUGH.includes(key) ||
      key.startsWith("LC_") ||
      (process.platform === "win32" && WINDOWS_PASSTHROUGH.includes(key))
    if (allowed) env[key] = value
  }
  for (const key of FORBIDDEN_ENV) delete env[key]
  env.CHIMERA_ORCH_CHILD = token
  env.OPENCODE_PROCESS_ROLE = "worker"
  if (pooled) env.CHIMERA_ORCH_POOL = "1"
  return env
}

function childErrorMessage(error: unknown) {
  if (error instanceof Error) return error.message
  return String(error)
}

function normalizedKind(kind: string): ErrorKind {
  return CHILD_ERROR_KINDS.has(kind as ErrorKind) ? (kind as ErrorKind) : "exception"
}

const resolve = Effect.fn("OrchestrateRuntime.resolve")(function* (request: Request) {
  if (typeof request.code !== "string" || request.code.trim().length === 0) {
    return yield* new OrchestrateConfigError({ message: "code must be a non-empty string" })
  }

  const bindings: Record<string, Record<string, Binding>> = {}
  const bindingIndex = new Map<string, Binding>()
  const namespaces: Record<string, readonly string[]> = {}
  for (const [namespace, group] of Object.entries(request.bindings ?? {})) {
    if (!IDENTIFIER.test(namespace) || RESERVED.has(namespace)) {
      return yield* new OrchestrateConfigError({ message: `invalid namespace name: ${namespace}` })
    }
    const target: Record<string, Binding> = {}
    for (const [name, binding] of Object.entries(group)) {
      if (!IDENTIFIER.test(name) || RESERVED.has(name)) {
        return yield* new OrchestrateConfigError({ message: `invalid binding name: ${name}` })
      }
      if (typeof binding !== "function") {
        return yield* new OrchestrateConfigError({ message: `binding ${name} must be a function` })
      }
      // Call frames carry a bare name, so names must be globally unique.
      if (bindingIndex.has(name)) {
        return yield* new OrchestrateConfigError({ message: `duplicate binding name across namespaces: ${name}` })
      }
      target[name] = binding
      bindingIndex.set(name, binding)
    }
    bindings[namespace] = target
    namespaces[namespace] = Object.keys(target)
  }

  return {
    code: request.code,
    cwd: path.resolve(request.cwd ?? process.cwd()),
    timeoutMs: positiveMs(request.timeoutMs),
    maxPending: clamp(request.maxPending, PROTOCOL_LIMITS.maxPendingCalls, 1, PROTOCOL_LIMITS.maxPendingCalls),
    maxConcurrent: clamp(request.maxConcurrent, DEFAULT_MAX_CONCURRENT, 1, PROTOCOL_LIMITS.maxPendingCalls),
    maxLogBytes: clamp(request.maxLogBytes, PROTOCOL_LIMITS.defaultLogBytes, 1, PROTOCOL_LIMITS.maxFrameBytes),
    maxResultBytes: clamp(request.maxResultBytes, PROTOCOL_LIMITS.defaultResultBytes, 1, PROTOCOL_LIMITS.maxFrameBytes),
    ...(request.signal ? { signal: request.signal } : {}),
    ...(request.onLog ? { onLog: request.onLog } : {}),
    bindings,
    namespaces,
    bindingIndex,
  } satisfies Spec
})

function waitForAbort(signal: AbortSignal) {
  return Effect.callback<void>((resume) => {
    if (signal.aborted) {
      resume(Effect.void)
      return
    }
    const onAbort = () => resume(Effect.void)
    signal.addEventListener("abort", onAbort, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", onAbort))
  })
}

interface ActiveWorkerRun {
  booted: boolean
  stderr: string
  isDone: () => boolean
  handleLine: (line: string) => Effect.Effect<void>
  failProtocol: (message: string) => Effect.Effect<void>
  onStdoutEnd: () => Effect.Effect<void>
}

interface PooledWorker {
  readonly scope: Scope.Closeable
  readonly handle: ChildProcessSpawner.ChildProcessHandle
  readonly inbox: Queue.Queue<Uint8Array, Cause.Done>
  readonly exitCode: Deferred.Deferred<number>
  readonly pid: number
  alive: boolean
  terminated: boolean
  readyBuffered: boolean
  idleTimer?: ReturnType<typeof setTimeout>
  readyDeferred?: Deferred.Deferred<boolean>
  activeRun?: ActiveWorkerRun
}

const makeRun = (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"], layerScope: Scope.Scope) => {
  const encoder = new TextEncoder()
  const idlePool: PooledWorker[] = []

  const signalProcess = (handle: ChildProcessSpawner.ChildProcessHandle, name: "SIGTERM" | "SIGKILL") =>
    Effect.suspend(() => {
      if (process.platform === "win32") return handle.kill({ killSignal: name }).pipe(Effect.ignore)
      try {
        process.kill(-Number(handle.pid), name)
        return Effect.void
      } catch {
        return handle.kill({ killSignal: name }).pipe(Effect.ignore)
      }
    })

  const terminateWorker = (worker: PooledWorker): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (worker.terminated) return
      worker.terminated = true
      worker.alive = false
      if (worker.idleTimer) {
        clearTimeout(worker.idleTimer)
        worker.idleTimer = undefined
      }
      if (worker.readyDeferred) {
        yield* Deferred.succeed(worker.readyDeferred, false).pipe(Effect.ignore)
        worker.readyDeferred = undefined
      }
      yield* Queue.end(worker.inbox).pipe(Effect.ignore)
      const running = yield* worker.handle.isRunning.pipe(Effect.catch(() => Effect.succeed(false)))
      if (running) {
        yield* signalProcess(worker.handle, "SIGTERM")
        const exited = yield* worker.handle.exitCode.pipe(
          Effect.timeoutOption("3 seconds"),
          Effect.catch(() => Effect.succeed(Option.none())),
        )
        if (Option.isNone(exited)) {
          yield* signalProcess(worker.handle, "SIGKILL")
          yield* worker.handle.exitCode.pipe(Effect.ignore)
        }
      }
      yield* Scope.close(worker.scope, Exit.void).pipe(Effect.ignore)
    })

  const shutdownIdlePool = Effect.suspend(() =>
    Effect.forEach(idlePool.splice(0, idlePool.length), terminateWorker, {
      concurrency: "unbounded",
      discard: true,
    }),
  )

  const markWorkerReady = (worker: PooledWorker) =>
    Effect.gen(function* () {
      if (worker.readyDeferred) {
        const d = worker.readyDeferred
        worker.readyDeferred = undefined
        worker.readyBuffered = false
        yield* Deferred.succeed(d, true).pipe(Effect.ignore)
        return
      }
      worker.readyBuffered = true
    })

  const awaitWorkerReady = (worker: PooledWorker, timeoutMs: number): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (worker.readyBuffered) {
        worker.readyBuffered = false
        return true
      }
      if (!worker.alive || worker.terminated) return false
      const d = worker.readyDeferred ?? (yield* Deferred.make<boolean>())
      worker.readyDeferred = d
      const ok = yield* Deferred.await(d).pipe(
        Effect.timeoutOption(`${timeoutMs} millis`),
        Effect.map((opt) => Option.getOrElse(opt, () => false)),
        Effect.catch(() => Effect.succeed(false)),
      )
      if (worker.readyDeferred === d) worker.readyDeferred = undefined
      return ok
    })

  const spawnWorker = (cwd: string, pooled: boolean) =>
    Effect.gen(function* () {
      const workerScope = yield* Scope.make()
      const inbox = yield* Queue.unbounded<Uint8Array, Cause.Done>()
      const exitCode = yield* Deferred.make<number>()
      const readyDeferred = yield* Deferred.make<boolean>()
      const [command, ...args] = workerArgv()
      const handle = yield* Scope.provide(workerScope)(
        spawner.spawn(
          ChildProcess.make(command, args, {
            cwd,
            env: childEnv(randomUUID(), pooled),
            extendEnv: false,
            stdin: Stream.fromQueue(inbox),
            stdout: "pipe",
            stderr: "pipe",
            detached: process.platform !== "win32",
          }),
        ),
      )

      const worker: PooledWorker = {
        scope: workerScope,
        handle,
        inbox,
        exitCode,
        pid: Number(handle.pid),
        alive: true,
        terminated: false,
        readyBuffered: false,
        readyDeferred,
      }

      yield* Scope.provide(workerScope)(
        Effect.forkScoped(
          handle.exitCode.pipe(
            Effect.map((code) => Number(code)),
            Effect.catch(() => Effect.succeed(-1)),
            Effect.flatMap((code) => Deferred.succeed(exitCode, code)),
            Effect.asVoid,
          ),
        ),
      )

      yield* Scope.provide(workerScope)(
        Effect.forkScoped(
          Stream.decodeText(handle.stderr).pipe(
            Stream.runForEach((chunk) =>
              Effect.sync(() => {
                const run = worker.activeRun
                if (!run) return
                if (utf8ByteLength(run.stderr) >= PROTOCOL_LIMITS.maxStderrBytes) return
                run.stderr += chunk
              }),
            ),
            Effect.catchCause(() => Effect.void),
          ),
        ),
      )

      yield* Scope.provide(workerScope)(
        Effect.forkScoped(
          Stream.decodeText(handle.stdout).pipe(
            Stream.splitLines,
            Stream.runForEach((line) =>
              Effect.gen(function* () {
                const run = worker.activeRun
                if (!run || run.isDone()) {
                  if (utf8ByteLength(line) <= PROTOCOL_LIMITS.maxFrameBytes) {
                    const parsed = parseChildFrame(line)
                    if (parsed.ok && parsed.frame.type === "ready") {
                      yield* markWorkerReady(worker)
                      return
                    }
                  }
                  if (worker.readyDeferred) {
                    const d = worker.readyDeferred
                    worker.readyDeferred = undefined
                    yield* Deferred.succeed(d, false).pipe(Effect.ignore)
                  }
                  return
                }
                yield* run.handleLine(line)
              }),
            ),
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                if (worker.readyDeferred) {
                  const d = worker.readyDeferred
                  worker.readyDeferred = undefined
                  yield* Deferred.succeed(d, false).pipe(Effect.ignore)
                }
                if (worker.activeRun) {
                  yield* worker.activeRun.failProtocol(Cause.pretty(cause))
                }
              }),
            ),
            Effect.andThen(
              Effect.gen(function* () {
                worker.alive = false
                if (worker.readyDeferred) {
                  const d = worker.readyDeferred
                  worker.readyDeferred = undefined
                  yield* Deferred.succeed(d, false).pipe(Effect.ignore)
                }
                if (worker.activeRun) {
                  yield* worker.activeRun.onStdoutEnd()
                }
              }),
            ),
          ),
        ),
      )

      return worker
    })

  const acquireWorker = (
    specCwd: string,
    onWorker: (w: PooledWorker) => void,
  ) =>
    Effect.gen(function* () {
      const cap = maxIdleWorkers()
      while (cap > 0 && idlePool.length > 0) {
        const candidate = idlePool.pop()!
        if (candidate.idleTimer) {
          clearTimeout(candidate.idleTimer)
          candidate.idleTimer = undefined
        }
        onWorker(candidate)
        const running = candidate.alive
          ? yield* candidate.handle.isRunning.pipe(Effect.catch(() => Effect.succeed(false)))
          : false
        if (running) {
          return { worker: candidate, ready: true }
        }
        yield* terminateWorker(candidate)
      }
      const pooled = cap > 0
      const spawnCwd = pooled ? process.cwd() : specCwd
      const worker = yield* spawnWorker(spawnCwd, pooled)
      onWorker(worker)
      const initialReady = yield* awaitWorkerReady(worker, 15_000)
      return { worker, ready: initialReady }
    })

  const releaseToPoolOrTerminate = (worker: PooledWorker, ok: boolean): Effect.Effect<void> =>
    Effect.gen(function* () {
      const cap = maxIdleWorkers()
      if (!ok || cap <= 0 || !worker.alive || worker.terminated || idlePool.length >= cap) {
        yield* terminateWorker(worker)
        return
      }
      const isReady = yield* awaitWorkerReady(worker, POST_RUN_READY_WAIT_MS)
      if (!isReady || !worker.alive || worker.terminated || idlePool.length >= cap) {
        yield* terminateWorker(worker)
        return
      }
      const ttl = poolIdleTtlMs()
      worker.idleTimer = setTimeout(() => {
        const idx = idlePool.indexOf(worker)
        if (idx !== -1) idlePool.splice(idx, 1)
        void Effect.runPromise(terminateWorker(worker)).catch(() => undefined)
      }, ttl)
      worker.idleTimer.unref?.()
      idlePool.push(worker)
    })

  const run = Effect.fn("OrchestrateRuntime.run")(function* (spec: Spec) {
    const logs: string[] = []
    let worker: PooledWorker | undefined
    let outcome: Result | undefined
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const runScope = yield* Scope.Scope
        const acquired = yield* acquireWorker(spec.cwd, (w) => {
          worker = w
        })
        const activeWorker = acquired.worker
        if (!acquired.ready) {
          const code = yield* Deferred.await(activeWorker.exitCode).pipe(
            Effect.timeoutOption("200 millis"),
            Effect.map((option) => Option.getOrUndefined(option)),
            Effect.catch(() => Effect.succeed(undefined)),
          )
          yield* terminateWorker(activeWorker)
          worker = undefined
          return {
            logs: [...logs],
            error: {
              kind: "worker-exit",
              message: `orchestration worker exited${code === undefined ? "" : ` with code ${code}`} before completing`,
            },
          } satisfies Result
        }

        let logBytes = 0
        let lastCallID = 0
        let settled = false
        const pending = new Set<number>()
        const finished = yield* Deferred.make<Result>()

        const result = (extra: { value?: JsonValue; error?: ResultError }): Result => {
          const snapshot: Result = { logs: [...logs] }
          if (extra.error) return { ...snapshot, error: extra.error }
          return extra.value === undefined ? snapshot : { ...snapshot, value: extra.value }
        }

        const complete = (extra: { value?: JsonValue; error?: ResultError }) =>
          Effect.gen(function* () {
            settled = true
            yield* Deferred.succeed(finished, result(extra))
          })

        const fail = (error: ResultError) => complete({ error })
        const send = (frame: HostFrame) => Queue.offer(activeWorker.inbox, encoder.encode(JSON.stringify(frame) + "\n"))

        const invokeBinding = (id: number, name: string, binding: Binding, args: JsonValue): Effect.Effect<void> =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(
              Effect.tryPromise({
                try: () => Promise.resolve(binding(args)),
                catch: (error) => error,
              }),
            )
            pending.delete(id)
            if (yield* Deferred.isDone(finished)) return
            if (Exit.isFailure(exit)) {
              yield* send({ type: "reply", id, ok: false, message: childErrorMessage(Cause.squash(exit.cause)) })
              return
            }
            const problem = checkLosslessJson(exit.value)
            if (problem) {
              yield* send({
                type: "reply",
                id,
                ok: false,
                message: `binding ${name} returned non-lossless JSON: ${problem}`,
              })
              return
            }
            yield* send({ type: "reply", id, ok: true, value: exit.value as JsonValue })
          })

        const activeRun: ActiveWorkerRun = {
          booted: true,
          stderr: "",
          isDone: () => settled,
          failProtocol: (message) => fail({ kind: "protocol", message }),
          onStdoutEnd: () =>
            Effect.gen(function* () {
              const code = yield* Deferred.await(activeWorker.exitCode).pipe(
                Effect.timeoutOption("1 second"),
                Effect.map((option) => Option.getOrUndefined(option)),
                Effect.catch(() => Effect.succeed(undefined)),
              )
              const detail = activeRun.stderr.trim()
              settled = true
              yield* Deferred.succeed(
                finished,
                result({
                  error: {
                    kind: "worker-exit",
                    message: `orchestration worker exited${
                      code === undefined ? "" : ` with code ${code}`
                    } before completing${detail ? `: ${detail}` : ""}`,
                  },
                }),
              )
            }),
          handleLine: (line) =>
            Effect.gen(function* () {
              if (yield* Deferred.isDone(finished)) return
              if (utf8ByteLength(line) > PROTOCOL_LIMITS.maxFrameBytes) {
                return yield* fail({
                  kind: "protocol",
                  message: `worker frame exceeds ${PROTOCOL_LIMITS.maxFrameBytes} bytes`,
                })
              }
              const parsed = parseChildFrame(line)
              if (!parsed.ok) return yield* fail({ kind: "protocol", message: parsed.message })
              const frame = parsed.frame

              if (frame.type === "ready") {
                return yield* fail({ kind: "protocol", message: "duplicate ready frame" })
              }

              if (frame.type === "log") {
                const bytes = utf8ByteLength(frame.text)
                if (logBytes + bytes > spec.maxLogBytes) {
                  return yield* fail({ kind: "output-limit", message: `logs exceeded ${spec.maxLogBytes} bytes` })
                }
                logBytes += bytes
                logs.push(frame.text)
                // A host callback must never break protocol handling: swallow any defect it throws.
                yield* Effect.sync(() => spec.onLog?.(frame.text)).pipe(Effect.catchCause(() => Effect.void))
                return
              }

              if (frame.type === "call") {
                if (!isStrictlyIncreasingCallID(lastCallID, frame.id)) {
                  return yield* fail({ kind: "protocol", message: `call id ${frame.id} is not strictly increasing` })
                }
                const binding = spec.bindingIndex.get(frame.name)
                if (!binding) return yield* fail({ kind: "protocol", message: `unknown binding: ${frame.name}` })
                const argsProblem = checkLosslessJson(frame.args)
                if (argsProblem) {
                  return yield* fail({ kind: "protocol", message: `call args are not lossless JSON: ${argsProblem}` })
                }
                if (pending.size >= spec.maxPending) {
                  return yield* fail({ kind: "protocol", message: `pending calls exceeded ${spec.maxPending}` })
                }
                lastCallID = frame.id
                pending.add(frame.id)
                yield* Effect.forkIn(invokeBinding(frame.id, frame.name, binding, frame.args), runScope)
                return
              }

              // done
              if (frame.error) {
                return yield* complete({
                  error: { kind: normalizedKind(frame.error.kind), message: frame.error.message },
                })
              }
              if (frame.value === undefined) return yield* complete({})
              const problem = checkLosslessJson(frame.value)
              if (problem) {
                return yield* fail({ kind: "invalid-output", message: `program result is not lossless JSON: ${problem}` })
              }
              const encoded = encodeLosslessJson(frame.value)
              if (!encoded.ok) return yield* fail({ kind: "invalid-output", message: encoded.message })
              if (utf8ByteLength(encoded.text) > spec.maxResultBytes) {
                return yield* fail({
                  kind: "output-limit",
                  message: `program result exceeded ${spec.maxResultBytes} bytes`,
                })
              }
              return yield* complete({ value: frame.value })
            }),
        }

        activeWorker.activeRun = activeRun

        yield* send({
          type: "boot",
          program: spec.code,
          cwd: spec.cwd,
          namespaces: spec.namespaces,
          budgets: {
            ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
            maxPending: spec.maxPending,
            maxConcurrent: spec.maxConcurrent,
            maxLogBytes: spec.maxLogBytes,
            maxResultBytes: spec.maxResultBytes,
            maxFrameBytes: PROTOCOL_LIMITS.maxFrameBytes,
          },
        })

        if (spec.timeoutMs !== undefined) {
          const timeoutMs = spec.timeoutMs
          yield* Effect.forkScoped(
            Effect.sleep(timeoutMs).pipe(
              Effect.andThen(fail({ kind: "timeout", message: `orchestration exceeded ${timeoutMs}ms` })),
              Effect.asVoid,
            ),
          )
        }

        if (spec.signal) {
          yield* Effect.forkScoped(
            waitForAbort(spec.signal).pipe(
              Effect.andThen(fail({ kind: "abort", message: "orchestration aborted" })),
              Effect.asVoid,
            ),
          )
        }

        outcome = yield* Deferred.await(finished)
        return outcome
      }),
    ).pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          if (!worker) return
          worker.activeRun = undefined
          const reusable = Exit.isSuccess(exit) && outcome !== undefined && !outcome.error
          yield* releaseToPoolOrTerminate(worker, reusable)
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.succeed({
          logs: [...logs],
          error: { kind: "worker-exit", message: Cause.pretty(cause) },
        } satisfies Result),
      ),
    )
  })

  return { run, shutdown: shutdownIdlePool, layerScope }
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const layerScope = yield* Scope.Scope
    const runtime = makeRun(spawner, layerScope)
    yield* Effect.addFinalizer(() => runtime.shutdown)
    return Service.of({ resolve, run: runtime.run })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(CrossSpawnSpawner.defaultLayer))

export * as OrchestrateRuntime from "./runtime"
