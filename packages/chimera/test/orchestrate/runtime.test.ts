import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Effect, Fiber } from "effect"
import { parseChildFrame, parseHostFrame, type ChildFrame, type JsonValue } from "@/orchestrate/protocol"
import { OrchestrateRuntime } from "@/orchestrate/runtime"
import { testEffect } from "../lib/effect"

/**
 * Real-process coverage for the orchestrate seam. Two layers:
 * - a direct host harness speaks the stdio protocol to child-main.ts itself
 *   (handshake, bindings, console shim, missing marker);
 * - OrchestrateRuntime tests exercise the production spawn path
 *   (entry.ts --orch-child -> child-main) for budgets and failure kinds.
 */

const projectRoot = path.join(import.meta.dir, "../..")
const childMain = path.join(projectRoot, "src/orchestrate/child-main.ts")
const TIMEOUT = 60_000

const budgets = {
  timeoutMs: 10_000,
  maxPending: 16,
  maxLogBytes: 64 * 1024,
  maxResultBytes: 64 * 1024,
  maxFrameBytes: 4 * 1024 * 1024,
}

function childEnv(extra: Record<string, string>) {
  const env: Record<string, string> = {}
  for (const key of ["PATH", "HOME", "TMPDIR", "LANG"]) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  return { ...env, ...extra }
}

function spawnWorker(env: Record<string, string>) {
  return Bun.spawn({
    cmd: [process.execPath, childMain, "--orch-child"],
    cwd: projectRoot,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: childEnv(env),
  })
}

/** Interactive host: reads protocol frames line by line and writes replies. */
function directHost() {
  const child = spawnWorker({ CHIMERA_ORCH_CHILD: "test-nonce" })
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let buffer = ""

  const send = async (frame: unknown) => {
    child.stdin.write(JSON.stringify(frame) + "\n")
    await child.stdin.flush()
  }

  const nextFrame = async (): Promise<ChildFrame> => {
    while (true) {
      const index = buffer.indexOf("\n")
      if (index !== -1) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (line.trim().length === 0) continue
        const parsed = parseChildFrame(line)
        if (!parsed.ok) throw new Error(`invalid child frame: ${parsed.message} (${line})`)
        return parsed.frame
      }
      const chunk = await reader.read()
      if (chunk.done) throw new Error("child closed stdout before a frame arrived")
      buffer += decoder.decode(chunk.value, { stream: true })
    }
  }

  const close = async () => {
    child.kill()
    await child.exited
  }

  return { child, send, nextFrame, close }
}

const it = testEffect(OrchestrateRuntime.defaultLayer)

function trackedBinding(delayMs = 1) {
  let active = 0
  let peak = 0
  let calls = 0
  return {
    binding: async (args: JsonValue) => {
      calls += 1
      active += 1
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      active -= 1
      return args
    },
    stats: () => ({ calls, peak }),
  }
}

describe("orchestrate child worker (direct protocol)", () => {
  test(
    "handshakes and returns the program value",
    async () => {
      const host = directHost()
      try {
        expect(await host.nextFrame()).toEqual({ type: "ready" })
        await host.send({ type: "boot", program: "return { ok: true, n: 1 }", namespaces: {}, budgets })
        expect(await host.nextFrame()).toEqual({ type: "done", value: { ok: true, n: 1 } })
      } finally {
        await host.close()
      }
    },
    TIMEOUT,
  )

  test(
    "round-trips a binding call",
    async () => {
      const host = directHost()
      try {
        expect(await host.nextFrame()).toEqual({ type: "ready" })
        await host.send({
          type: "boot",
          program: "const orchestratingNs = orche.echo; return await orchestratingNs.echo({ msg: 'hi' })",
          namespaces: { echo: ["echo"] },
          budgets,
        })
        const call = await host.nextFrame()
        if (call.type !== "call") throw new Error(`expected call, got ${call.type}`)
        expect(call.name).toBe("echo")
        expect(call.args).toEqual({ msg: "hi" })
        await host.send({ type: "reply", id: call.id, ok: true, value: { echoed: call.args } })
        expect(await host.nextFrame()).toEqual({ type: "done", value: { echoed: { msg: "hi" } } })
      } finally {
        await host.close()
      }
    },
    TIMEOUT,
  )

  test(
    "surfaces a binding failure as a catchable named error",
    async () => {
      const host = directHost()
      try {
        expect(await host.nextFrame()).toEqual({ type: "ready" })
        await host.send({
          type: "boot",
          program:
            "const ns = orche.echo; try { await ns.fail({}); return 'unreachable' } catch (error) { return { name: error.name, message: error.message } }",
          namespaces: { echo: ["fail"] },
          budgets,
        })
        const call = await host.nextFrame()
        if (call.type !== "call") throw new Error(`expected call, got ${call.type}`)
        await host.send({ type: "reply", id: call.id, ok: false, message: "binding exploded" })
        expect(await host.nextFrame()).toEqual({
          type: "done",
          value: { name: "fail", message: "binding exploded" },
        })
      } finally {
        await host.close()
      }
    },
    TIMEOUT,
  )

  test(
    "streams console.log into log frames",
    async () => {
      const host = directHost()
      try {
        expect(await host.nextFrame()).toEqual({ type: "ready" })
        await host.send({
          type: "boot",
          program: "console.log('hello', { a: 1 }); return 'ok'",
          namespaces: {},
          budgets,
        })
        const log = await host.nextFrame()
        if (log.type !== "log") throw new Error(`expected log, got ${log.type}`)
        expect(log.text).toContain("hello")
        expect(await host.nextFrame()).toEqual({ type: "done", value: "ok" })
      } finally {
        await host.close()
      }
    },
    TIMEOUT,
  )

  test(
    "refuses to run without the CHIMERA_ORCH_CHILD marker",
    async () => {
      const child = spawnWorker({})
      const code = await child.exited
      await new Response(child.stderr).text()
      expect(code).toBe(2)
    },
    TIMEOUT,
  )
})

describe("OrchestrateRuntime", () => {
  it.live(
    "runs a program through the production entry route",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        const spec = yield* runtime.resolve({ code: "return 41 + 1" })
        const result = yield* runtime.run(spec)
        expect(result.error).toBeUndefined()
        expect(result.value).toBe(42)
      }),
    TIMEOUT,
  )

  it.live(
    "streams every program log line through onLog",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        const lines: string[] = []
        const spec = yield* runtime.resolve({
          code: "console.log('first'); console.log('second'); return 'done'",
          onLog: (line) => lines.push(line),
        })
        const result = yield* runtime.run(spec)
        expect(result.value).toBe("done")
        expect(lines).toEqual(["first", "second"])
        expect(result.logs).toEqual(["first", "second"])
      }),
    TIMEOUT,
  )

  it.live(
    "routes a host binding through the worker",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        const spec = yield* runtime.resolve({
          code: "const ns = orche.echo; return await ns.echo({ value: 7 })",
          bindings: { echo: { echo: async (args) => args } },
        })
        const result = yield* runtime.run(spec)
        expect(result.error).toBeUndefined()
        expect(result.value).toEqual({ value: 7 })
      }),
    TIMEOUT,
  )

  it.live(
    "reports a program exception as a result error",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        const spec = yield* runtime.resolve({ code: "throw new Error('boom')" })
        const result = yield* runtime.run(spec)
        expect(result.error?.kind).toBe("exception")
        expect(result.error?.message).toContain("boom")
      }),
    TIMEOUT,
  )

  it.live(
    "times out a non-terminating program",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        const spec = yield* runtime.resolve({ code: "while (true) {}", timeoutMs: 300 })
        const result = yield* runtime.run(spec)
        expect(result.error?.kind).toBe("timeout")
      }),
    30_000,
  )

  it.live(
    "enforces the log byte budget",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        const spec = yield* runtime.resolve({
          code: "console.log('x'.repeat(5000)); return 1",
          maxLogBytes: 1000,
        })
        const result = yield* runtime.run(spec)
        expect(result.error?.kind).toBe("output-limit")
      }),
    TIMEOUT,
  )
})

describe("orchestrate worker pools", () => {
  it.live(
    "queues 300 parallel calls without exceeding 16 in flight",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        const tracker = trackedBinding()
        const spec = yield* runtime.resolve({
          code: [
            "const results = await orche.parallel(Array.from({ length: 300 }, (_, index) => () => orche.worker({ index })));",
            "return { count: results.length, first: results[0].index, last: results[299].index };",
          ].join("\n"),
          bindings: { orche: { worker: tracker.binding } },
        })

        const result = yield* runtime.run(spec)
        expect(result.error).toBeUndefined()
        expect(result.value).toEqual({ count: 300, first: 0, last: 299 })
        expect(tracker.stats()).toEqual({ calls: 300, peak: 16 })
      }),
    TIMEOUT,
  )

  it.live(
    "queues 300 two-stage pipeline items without exceeding 16 in flight",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        const tracker = trackedBinding()
        const spec = yield* runtime.resolve({
          code: [
            "const results = await orche.pipeline([",
            "  (index) => orche.worker({ index, stage: 1 }),",
            "  (value) => orche.worker({ index: value.index, stage: 2 }),",
            "])(Array.from({ length: 300 }, (_, index) => index));",
            "return { count: results.length, first: results[0], last: results[299] };",
          ].join("\n"),
          bindings: { orche: { worker: tracker.binding } },
        })

        const result = yield* runtime.run(spec)
        expect(result.error).toBeUndefined()
        expect(result.value).toEqual({
          count: 300,
          first: { index: 0, stage: 2 },
          last: { index: 299, stage: 2 },
        })
        expect(tracker.stats()).toEqual({ calls: 600, peak: 16 })
      }),
    TIMEOUT,
  )

  it.live(
    "observes delayed rejections and stops claiming work with maxPending 1",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        const tracker = trackedBinding(25)
        const spec = yield* runtime.resolve({
          code: [
            "const unhandled = [];",
            "process.on('unhandledRejection', (reason) => unhandled.push(reason?.message ?? String(reason)));",
            "let started = 0;",
            "const delayed = new Promise((_, reject) => setTimeout(() => reject(new Error('delayed rejection')), 10));",
            "const slow = () => { started += 1; return orche.worker({ index: 0 }); };",
            "const never = () => { started += 1; return orche.worker({ index: started }); };",
            "let message = '';",
            "try { await orche.parallel([slow, delayed, never, never]); } catch (error) { message = error.message; }",
            "await new Promise((resolve) => setTimeout(resolve, 25));",
            "return { started, message, unhandled };",
          ].join("\n"),
          maxPending: 1,
          bindings: { orche: { worker: tracker.binding } },
        })

        const result = yield* runtime.run(spec)
        expect(result.error).toBeUndefined()
        expect(result.value).toEqual({ started: 1, message: "delayed rejection", unhandled: [] })
        expect(tracker.stats()).toEqual({ calls: 1, peak: 1 })
      }),
    TIMEOUT,
  )

  it.live(
    "uses the model-set maxConcurrent window when the protocol budget allows",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        const tracker = trackedBinding()
        const spec = yield* runtime.resolve({
          code: [
            "const tasks = Array.from({ length: 300 }, (_, index) => () => orche.worker({ index }));",
            "const results = await orche.parallel(tasks);",
            "return results.length;",
          ].join("\n"),
          maxConcurrent: 32,
          maxPending: 128,
          bindings: { orche: { worker: tracker.binding } },
        })
        expect(spec.maxConcurrent).toBe(32)

        const result = yield* runtime.run(spec)
        expect(result.error).toBeUndefined()
        expect(result.value).toBe(300)
        expect(tracker.stats()).toEqual({ calls: 300, peak: 32 })
      }),
    TIMEOUT,
  )

  it.live(
    "clamps a maxConcurrent above the protocol pending-call ceiling",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        const spec = yield* runtime.resolve({ code: "return 1", maxConcurrent: 200 })
        expect(spec.maxConcurrent).toBe(128)
      }),
    TIMEOUT,
  )

  it.live(
    "keeps the protocol pending budget as the tighter window",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        const tracker = trackedBinding()
        const spec = yield* runtime.resolve({
          code: [
            "const results = await orche.parallel(Array.from({ length: 300 }, (_, index) => () => orche.worker({ index })));",
            "return results.length;",
          ].join("\n"),
          maxConcurrent: 32,
          maxPending: 8,
          bindings: { orche: { worker: tracker.binding } },
        })

        const result = yield* runtime.run(spec)
        expect(result.error).toBeUndefined()
        expect(result.value).toBe(300)
        expect(tracker.stats()).toEqual({ calls: 300, peak: 8 })
      }),
    TIMEOUT,
  )

  it.live(
    "defaults maxConcurrent to 16 when the request omits it",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        const spec = yield* runtime.resolve({ code: "return 1" })
        expect(spec.maxConcurrent).toBe(16)
      }),
    TIMEOUT,
  )
})

describe("orchestrate timeout budgets", () => {
  it.live(
    "starts no timer when timeoutMs is omitted",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        const spec = yield* runtime.resolve({ code: "return 'done'" })
        expect(spec.timeoutMs).toBeUndefined()
        const result = yield* runtime.run(spec)
        expect(result.error).toBeUndefined()
        expect(result.value).toBe("done")
      }),
    TIMEOUT,
  )

  it.live(
    "treats non-positive timeoutMs as unlimited and floors positive values at 1ms",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        expect((yield* runtime.resolve({ code: "return 1", timeoutMs: 0 })).timeoutMs).toBeUndefined()
        expect((yield* runtime.resolve({ code: "return 1", timeoutMs: -50 })).timeoutMs).toBeUndefined()
        expect((yield* runtime.resolve({ code: "return 1", timeoutMs: Number.NaN })).timeoutMs).toBeUndefined()
        expect((yield* runtime.resolve({ code: "return 1", timeoutMs: 0.5 })).timeoutMs).toBe(1)
        expect((yield* runtime.resolve({ code: "return 1", timeoutMs: 900_000 })).timeoutMs).toBe(900_000)
      }),
    TIMEOUT,
  )

  it.live(
    "runs a waiting program to completion when timeoutMs is explicitly 0 or negative",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        for (const timeoutMs of [0, -50]) {
          const spec = yield* runtime.resolve({
            code: "await new Promise((resolve) => setTimeout(resolve, 50)); return 'waited'",
            timeoutMs,
          })
          expect(spec.timeoutMs).toBeUndefined()
          const result = yield* runtime.run(spec)
          expect(result.error).toBeUndefined()
          expect(result.value).toBe("waited")
        }
      }),
    30_000,
  )

  it.live(
    "still honors an abort signal when timeoutMs is explicitly unlimited",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        const controller = new AbortController()
        const spec = yield* runtime.resolve({
          code: "await new Promise((resolve) => setTimeout(resolve, 60_000)); return 1",
          timeoutMs: 0,
          signal: controller.signal,
        })
        expect(spec.timeoutMs).toBeUndefined()
        const fiber = yield* runtime.run(spec).pipe(Effect.forkChild)
        yield* Effect.sleep(100)
        controller.abort()
        const result = yield* Fiber.join(fiber)
        expect(result.error?.kind).toBe("abort")
      }),
    30_000,
  )

  it.live(
    "aborts a sleeping program when an explicit timeoutMs elapses",
    () =>
      Effect.gen(function* () {
        const runtime = yield* OrchestrateRuntime.Service
        const spec = yield* runtime.resolve({
          code: "await new Promise((resolve) => setTimeout(resolve, 60_000)); return 1",
          timeoutMs: 200,
        })
        const result = yield* runtime.run(spec)
        expect(result.error?.kind).toBe("timeout")
      }),
    30_000,
  )

  test("accepts a boot frame without timeoutMs", () => {
    const parsed = parseHostFrame(
      JSON.stringify({
        type: "boot",
        program: "return 1",
        namespaces: {},
        budgets: { maxPending: 16, maxLogBytes: 1024, maxResultBytes: 1024, maxFrameBytes: 1024 },
      }),
    )
    expect(parsed.ok).toBe(true)
    if (parsed.ok && parsed.frame.type === "boot") expect(parsed.frame.budgets.timeoutMs).toBeUndefined()
    if (parsed.ok && parsed.frame.type === "boot") expect(parsed.frame.budgets.maxConcurrent).toBeUndefined()
  })

  test("parses an optional boot maxConcurrent budget", () => {
    const parsed = parseHostFrame(
      JSON.stringify({
        type: "boot",
        program: "return 1",
        namespaces: {},
        budgets: {
          maxPending: 16,
          maxConcurrent: 32,
          maxLogBytes: 1024,
          maxResultBytes: 1024,
          maxFrameBytes: 1024,
        },
      }),
    )
    expect(parsed.ok).toBe(true)
    if (parsed.ok && parsed.frame.type === "boot") expect(parsed.frame.budgets.maxConcurrent).toBe(32)
  })

  test("rejects a non-numeric boot maxConcurrent budget", () => {
    const parsed = parseHostFrame(
      JSON.stringify({
        type: "boot",
        program: "return 1",
        namespaces: {},
        budgets: {
          maxPending: 16,
          maxConcurrent: "lots",
          maxLogBytes: 1024,
          maxResultBytes: 1024,
          maxFrameBytes: 1024,
        },
      }),
    )
    expect(parsed.ok).toBe(false)
  })
})
