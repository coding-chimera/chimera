/**
 * Orchestrate worker bootstrap.
 *
 * HARD CONSTRAINT: this file may import Node/Bun builtins only. It is bundled
 * into the single-file executable, so any import from `src/` could transitively
 * pull in modules with top-level await and break the compile. The protocol
 * vocabulary is therefore duplicated in miniature here (frame shapes only, no
 * shared module import).
 *
 * Lifecycle: verify the CHIMERA_ORCH_CHILD marker -> `ready` -> read `boot` ->
 * expose the declared bindings as async functions on a null-prototype `orche`
 * object -> run the program -> emit exactly one `done` frame and flush stdout.
 */

import { createInterface } from "node:readline"
import { inspect } from "node:util"

const MAX_FRAME_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_PENDING = 128
const DEFAULT_MAX_CONCURRENT = 16
const DEFAULT_LOG_BYTES = 64 * 1024
const DEFAULT_RESULT_BYTES = 1024 * 1024
const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug"] as const
const MAX_POOL_RUNS = 32
const MAX_POOL_RSS_BYTES = 128 * 1024 * 1024

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

interface Boot {
  readonly program: string
  readonly cwd?: string
  readonly namespaces: Record<string, readonly string[]>
  readonly maxPending: number
  readonly maxConcurrent: number
  readonly maxLogBytes: number
  readonly maxResultBytes: number
}

const marker = process.env.CHIMERA_ORCH_CHILD
if (!marker) {
  process.stderr.write("orchestrate worker: missing CHIMERA_ORCH_CHILD\n")
  process.exit(2)
}

let writeChain: Promise<void> = Promise.resolve()

function writeFrame(frame: unknown): Promise<void> {
  const line = JSON.stringify(frame) + "\n"
  return new Promise((resolve, reject) => {
    process.stdout.write(line, (error?: Error | null) => (error ? reject(error) : resolve()))
  })
}

/** Serialized frame writer; write failures (host gone) are swallowed. */
function emit(frame: unknown) {
  writeChain = writeChain.then(() => writeFrame(frame)).catch(() => {})
  return writeChain
}

function lossless(value: unknown, path = "$", seen = new WeakSet<object>()): string | undefined {
  if (value === null) return undefined
  switch (typeof value) {
    case "boolean":
    case "string":
      return undefined
    case "number":
      return Number.isFinite(value) ? undefined : `${path}: non-finite number`
    case "object":
      break
    default:
      return `${path}: ${typeof value} is not JSON`
  }
  const object = value as object
  if (seen.has(object)) return `${path}: circular reference`
  seen.add(object)
  if (Array.isArray(object)) {
    for (let index = 0; index < object.length; index++) {
      if (!(index in object)) return `${path}[${index}]: sparse array`
      const problem = lossless(object[index], `${path}[${index}]`, seen)
      if (problem) return problem
    }
    seen.delete(object)
    return undefined
  }
  const prototype = Object.getPrototypeOf(object)
  if (prototype !== Object.prototype && prototype !== null) return `${path}: non-plain object`
  for (const key of Reflect.ownKeys(object)) {
    if (typeof key !== "string") return `${path}: non-string key`
    const problem = lossless((object as Record<string, unknown>)[key], `${path}.${key}`, seen)
    if (problem) return problem
  }
  seen.delete(object)
  return undefined
}

function encodeResult(value: unknown) {
  const problem = lossless(value)
  if (problem) return { ok: false as const, message: problem }
  try {
    return { ok: true as const, text: JSON.stringify(value) }
  } catch (error) {
    return { ok: false as const, message: error instanceof Error ? error.message : String(error) }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseBoot(line: string): Boot | undefined {
  if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isRecord(parsed) || parsed.type !== "boot") return undefined
  if (typeof parsed.program !== "string") return undefined
  if (parsed.cwd !== undefined && (typeof parsed.cwd !== "string" || parsed.cwd.length === 0)) return undefined
  if (!isRecord(parsed.namespaces)) return undefined
  const namespaces: Record<string, readonly string[]> = {}
  for (const [namespace, names] of Object.entries(parsed.namespaces)) {
    if (!Array.isArray(names) || names.some((name) => typeof name !== "string" || name.length === 0)) return undefined
    namespaces[namespace] = [...(names as string[])]
  }
  const budgets = parsed.budgets
  if (!isRecord(budgets)) return undefined
  const maxPending = budgets.maxPending
  const maxConcurrent = budgets.maxConcurrent
  const maxLogBytes = budgets.maxLogBytes
  const maxResultBytes = budgets.maxResultBytes
  return {
    program: parsed.program,
    ...(parsed.cwd === undefined ? {} : { cwd: parsed.cwd }),
    namespaces,
    maxPending:
      typeof maxPending === "number" && Number.isFinite(maxPending)
        ? Math.max(1, Math.trunc(maxPending))
        : DEFAULT_MAX_PENDING,
    maxConcurrent:
      typeof maxConcurrent === "number" && Number.isFinite(maxConcurrent)
        ? Math.max(1, Math.trunc(maxConcurrent))
        : DEFAULT_MAX_CONCURRENT,
    maxLogBytes: typeof maxLogBytes === "number" && Number.isFinite(maxLogBytes) ? maxLogBytes : DEFAULT_LOG_BYTES,
    maxResultBytes:
      typeof maxResultBytes === "number" && Number.isFinite(maxResultBytes) ? maxResultBytes : DEFAULT_RESULT_BYTES,
  }
}

function messageOf(error: unknown) {
  if (error instanceof Error) return error.message
  return String(error)
}

function bindingError(name: string, message: string) {
  const error = new Error(message)
  error.name = name
  return error
}

function formatValue(value: unknown) {
  if (typeof value === "string") return value
  return inspect(value, { depth: 4, breakLength: Infinity, maxArrayLength: 100, maxStringLength: 10_000 })
}

function snapshotGlobals() {
  return new Set(Object.getOwnPropertyNames(globalThis))
}

function sameGlobals(baseline: Set<string>) {
  const current = Object.getOwnPropertyNames(globalThis)
  if (current.length !== baseline.size) return false
  for (const name of current) {
    if (!baseline.has(name)) return false
  }
  return true
}

function snapshotListeners() {
  const counts = new Map<string | symbol, number>()
  for (const name of process.eventNames()) {
    counts.set(name, process.listenerCount(name))
  }
  return counts
}

function sameListeners(baseline: Map<string | symbol, number>) {
  const names = process.eventNames()
  if (names.length !== baseline.size) return false
  for (const name of names) {
    if (process.listenerCount(name) !== baseline.get(name)) return false
  }
  return true
}

async function main() {
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const lines = reader[Symbol.asyncIterator]()
  const pooled = process.env.CHIMERA_ORCH_POOL === "1"
  const initialCwd = process.cwd()

  let lineHandler: ((line: string) => void) | undefined
  const lineQueue: string[] = []
  let lineWaiter: ((line: string | undefined) => void) | undefined
  let stdinEnded = false

  const pump = (async () => {
    while (true) {
      const next = await lines.next()
      if (next.done) {
        stdinEnded = true
        if (lineWaiter) {
          const resolve = lineWaiter
          lineWaiter = undefined
          resolve(undefined)
        }
        return
      }
      if (lineHandler) {
        lineHandler(next.value)
      } else if (lineWaiter) {
        const resolve = lineWaiter
        lineWaiter = undefined
        resolve(next.value)
      } else {
        lineQueue.push(next.value)
      }
    }
  })()

  const readNextLine = (): Promise<string | undefined> => {
    if (lineQueue.length > 0) return Promise.resolve(lineQueue.shift()!)
    if (stdinEnded) return Promise.resolve(undefined)
    return new Promise((resolve) => {
      lineWaiter = resolve
    })
  }

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => (...args: unknown[]) => Promise<unknown>

  let runCount = 0

  while (true) {
    // Handshake first: the host waits for `ready` before it will send `boot`.
    await emit({ type: "ready" })

    const first = await readNextLine()
    if (first === undefined) {
      reader.close()
      await writeChain
      return process.exit(0)
    }

    const boot = parseBoot(first)
    if (!boot) {
      await emit({ type: "done", error: { kind: "protocol", message: "worker expected a boot frame" } })
      await writeChain
      reader.close()
      return process.exit(1)
    }

    runCount += 1
    let finished = false
    let nextID = 1
    let logBytes = 0
    let logsOverflow = false
    let protocolFailure: string | undefined
    const pending = new Map<
      number,
      { name: string; resolve: (value: JsonValue) => void; reject: (error: Error) => void }
    >()

    const failPending = (message: string) => {
      for (const entry of pending.values()) entry.reject(bindingError(entry.name, message))
      pending.clear()
    }

    const emitLog = (text: string) => {
      if (finished || logsOverflow) return
      const bytes = Buffer.byteLength(text, "utf8")
      if (logBytes + bytes > boot.maxLogBytes) {
        logsOverflow = true
        return
      }
      logBytes += bytes
      void emit({ type: "log", text })
    }

    const shim: Record<string, (...args: unknown[]) => void> = {}
    for (const method of CONSOLE_METHODS) {
      shim[method] = (...args: unknown[]) => emitLog(args.map(formatValue).join(" "))
    }

    const makeBinding = (name: string) => async (args: unknown) => {
      const problem = lossless(args)
      if (problem) throw bindingError(name, `arguments are not lossless JSON: ${problem}`)
      if (finished) throw bindingError(name, "orchestration worker is shutting down")
      const id = nextID++
      const promise = new Promise<JsonValue>((resolve, reject) => pending.set(id, { name, resolve, reject }))
      await emit({ type: "call", id, name, args })
      return promise
    }

    const orche: Record<string, unknown> = Object.create(null)
    for (const [namespace, names] of Object.entries(boot.namespaces)) {
      const bindings: Record<string, unknown> = Object.create(null)
      for (const name of names) bindings[name] = makeBinding(name)
      orche[namespace] = bindings
    }

    // The host bindings live under the `orche` namespace, but the program's
    // primary surface is the `orche` object itself (`orche.agent(...)`,
    // `orche.parallel(...)`). Flatten that one namespace onto the container;
    // other namespaces keep their `orche.<namespace>.<name>` shape.
    const orcheNamespace = isRecord(orche.orche) ? (orche.orche as Record<string, unknown>) : undefined
    if (orcheNamespace) {
      for (const [name, binding] of Object.entries(orcheNamespace)) {
        if (!(name in orche)) orche[name] = binding
      }
    }

    type PoolSettled = { readonly ok: true; readonly value: unknown } | { readonly ok: false }

    /** Bounded FIFO workers preserve input order and stop claiming work after a failure. */
    function workerPool(
      items: readonly unknown[],
      concurrency: number,
      run: (item: unknown, index: number) => unknown | Promise<unknown>,
      prepare?: (item: unknown, fail: (error: unknown) => void) => unknown,
    ) {
      const results = new Array<unknown>(items.length)
      let next = 0
      let failed = false
      let failure: unknown
      const fail = (error: unknown) => {
        if (failed) return
        failed = true
        failure = error
      }
      const prepared = prepare ? Array.from(items, (item) => prepare(item, fail)) : [...items]
      const workers = Array.from({ length: Math.min(concurrency, prepared.length) }, async () => {
        while (!failed) {
          const index = next
          if (index >= prepared.length) return
          next += 1
          try {
            results[index] = await run(prepared[index], index)
          } catch (error) {
            fail(error)
          }
        }
      })
      return Promise.all(workers).then(() => {
        if (failed) throw failure
        return results
      })
    }

    const helpers: Record<string, unknown> = {
      parallel: (tasks: unknown) => {
        if (!Array.isArray(tasks)) throw bindingError("parallel", "orche.parallel expects an array")
        return workerPool(
          tasks,
          Math.min(boot.maxConcurrent, boot.maxPending),
          async (task) => {
            if (typeof task === "function") return (task as () => unknown)()
            const settled = (await task) as PoolSettled
            if (!settled.ok) return undefined
            return settled.value
          },
          (task, fail) => {
            if (typeof task === "function") return task
            return Promise.resolve(task).then(
              (value): PoolSettled => ({ ok: true, value }),
              (error): PoolSettled => {
                fail(error)
                return { ok: false }
              },
            )
          },
        )
      },
      pipeline: (stages: unknown) => {
        if (!Array.isArray(stages)) throw bindingError("pipeline", "orche.pipeline expects an array of stages")
        return async (items: unknown) => {
          if (!Array.isArray(items)) throw bindingError("pipeline", "orche.pipeline(...) expects an array of items")
          return workerPool(items, Math.min(boot.maxConcurrent, boot.maxPending), async (item) => {
            let value: unknown = item
            for (const stage of stages) {
              if (typeof stage !== "function") {
                throw bindingError("pipeline", "orche.pipeline stages must be functions")
              }
              try {
                value = await (stage as (input: unknown) => unknown)(value)
              } catch {
                return null
              }
              if (value === null) return null
            }
            return value
          })
        }
      },
      log: (...args: unknown[]) => {
        shim.log(...args)
      },
    }
    for (const [name, helper] of Object.entries(helpers)) {
      if (!(name in orche)) orche[name] = helper
    }

    const handleHostLine = (line: string) => {
      if (finished) return
      if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) {
        protocolFailure = "host frame exceeds the size limit"
        failPending(protocolFailure)
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        protocolFailure = "host frame is not valid JSON"
        failPending(protocolFailure)
        return
      }
      if (!isRecord(parsed) || parsed.type !== "reply") {
        protocolFailure = "host sent an unexpected frame"
        failPending(protocolFailure)
        return
      }
      const id = parsed.id
      if (typeof id !== "number" || !Number.isSafeInteger(id)) {
        protocolFailure = "reply.id must be a safe integer"
        failPending(protocolFailure)
        return
      }
      const entry = pending.get(id)
      if (!entry) {
        protocolFailure = `reply for unknown call id ${id}`
        failPending(protocolFailure)
        return
      }
      pending.delete(id)
      if (parsed.ok === true) {
        entry.resolve((Object.hasOwn(parsed, "value") ? parsed.value : null) as JsonValue)
        return
      }
      if (parsed.ok === false && typeof parsed.message === "string") {
        entry.reject(bindingError(entry.name, parsed.message))
        return
      }
      protocolFailure = "malformed reply frame"
      failPending(protocolFailure)
    }

    const baselineGlobals = pooled ? snapshotGlobals() : undefined
    const baselineListeners = pooled ? snapshotListeners() : undefined
    let outcome: { value?: unknown; error?: string } = {}
    lineHandler = handleHostLine
    try {
      if (boot.cwd) process.chdir(boot.cwd)
      outcome = { value: await new AsyncFunction("orche", "console", boot.program)(orche, shim) }
    } catch (error) {
      outcome = { error: messageOf(error) }
    } finally {
      finished = true
      lineHandler = undefined
      failPending("orchestration run finished")
    }

    let outputValid = true
    let doneFrame: Record<string, unknown> = { type: "done" }
    if (protocolFailure) {
      outputValid = false
      doneFrame = { type: "done", error: { kind: "protocol", message: protocolFailure } }
    } else if (logsOverflow) {
      outputValid = false
      doneFrame = {
        type: "done",
        error: { kind: "output-limit", message: `console output exceeded ${boot.maxLogBytes} bytes` },
      }
    } else if (outcome.error !== undefined) {
      outputValid = false
      doneFrame = { type: "done", error: { kind: "exception", message: outcome.error } }
    } else if (outcome.value !== undefined) {
      const encoded = encodeResult(outcome.value)
      if (!encoded.ok) {
        outputValid = false
        doneFrame = {
          type: "done",
          error: { kind: "invalid-output", message: `program result is not lossless JSON: ${encoded.message}` },
        }
      } else if (Buffer.byteLength(encoded.text, "utf8") > boot.maxResultBytes) {
        outputValid = false
        doneFrame = {
          type: "done",
          error: { kind: "output-limit", message: `program result exceeded ${boot.maxResultBytes} bytes` },
        }
      } else {
        doneFrame = { type: "done", value: JSON.parse(encoded.text) }
      }
    }

    let restoredCwd = true
    if (pooled && outputValid) {
      try {
        process.chdir(initialCwd)
      } catch {
        restoredCwd = false
      }
    }

    const reusable =
      pooled &&
      outputValid &&
      restoredCwd &&
      runCount < MAX_POOL_RUNS &&
      !stdinEnded &&
      baselineGlobals !== undefined &&
      sameGlobals(baselineGlobals) &&
      baselineListeners !== undefined &&
      sameListeners(baselineListeners) &&
      process.memoryUsage().rss < MAX_POOL_RSS_BYTES

    await emit(doneFrame)
    await writeChain

    if (reusable) continue

    reader.close()
    void pump.catch(() => {})
    return process.exit(0)
  }
}

await main()
