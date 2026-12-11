import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import * as Log from "@opencode-ai/core/util/log"
import * as LSPClient from "./client"
import path from "path"
import { pathToFileURL, fileURLToPath } from "url"
import * as LSPServer from "./server"
import z from "zod"
import { Config } from "@/config/config"
import { Flag } from "@opencode-ai/core/flag/flag"
import { spawn as lspspawn } from "./launch"
import { Effect, Layer, Context, Schema, Option, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Npm } from "@opencode-ai/core/npm"
import { InstanceState } from "@/effect/instance-state"
import { containsPath } from "@/project/instance-context"
import { NonNegativeInt, withStatics } from "@/util/schema"
import { zod, ZodOverride } from "@/util/effect-zod"
import { withTimeout } from "@/util/timeout"

const log = Log.create({ service: "lsp" })

// Cap on how long a single LSP request may take to be answered. A hung server
// must not stall the agent turn waiting on a request that will never resolve;
// a timeout lands on the same null/[] "no data" result the per-request error
// catches already produce, so callers need no new handling.
const REQUEST_TIMEOUT_MS = 10_000
const DEFAULT_LSP_IDLE_TIMEOUT_MS = 10 * 60_000

export function lspIdleTimeoutMs() {
  const raw = process.env.CHIMERA_LSP_IDLE_TIMEOUT_MS
  if (raw === undefined || raw === "") return DEFAULT_LSP_IDLE_TIMEOUT_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_LSP_IDLE_TIMEOUT_MS
  return Math.floor(parsed)
}

export const Event = {
  Updated: BusEvent.define("lsp.updated", Schema.Struct({})),
}

const Position = Schema.Struct({
  line: NonNegativeInt,
  character: NonNegativeInt,
})

export const Range = Schema.Struct({
  start: Position,
  end: Position,
})
  .annotate({ identifier: "Range" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type Range = typeof Range.Type

export const Symbol = Schema.Struct({
  name: Schema.String,
  kind: NonNegativeInt,
  location: Schema.Struct({
    uri: Schema.String,
    range: Range,
  }),
})
  .annotate({ identifier: "Symbol" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type Symbol = typeof Symbol.Type

export const DocumentSymbol = Schema.Struct({
  name: Schema.String,
  detail: Schema.optional(Schema.String),
  kind: NonNegativeInt,
  range: Range,
  selectionRange: Range,
})
  .annotate({ identifier: "DocumentSymbol" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type DocumentSymbol = typeof DocumentSymbol.Type

export const Status = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  root: Schema.String,
  status: Schema.Literals(["connected", "error"]).annotate({
    [ZodOverride]: z.union([z.literal("connected"), z.literal("error")]),
  }),
})
  .annotate({ identifier: "LSPStatus" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type Status = typeof Status.Type

enum SymbolKind {
  File = 1,
  Module = 2,
  Namespace = 3,
  Package = 4,
  Class = 5,
  Method = 6,
  Property = 7,
  Field = 8,
  Constructor = 9,
  Enum = 10,
  Interface = 11,
  Function = 12,
  Variable = 13,
  Constant = 14,
  String = 15,
  Number = 16,
  Boolean = 17,
  Array = 18,
  Object = 19,
  Key = 20,
  Null = 21,
  EnumMember = 22,
  Struct = 23,
  Event = 24,
  Operator = 25,
  TypeParameter = 26,
}

const kinds = [
  SymbolKind.Class,
  SymbolKind.Function,
  SymbolKind.Method,
  SymbolKind.Interface,
  SymbolKind.Variable,
  SymbolKind.Constant,
  SymbolKind.Struct,
  SymbolKind.Enum,
]

const filterExperimentalServers = (servers: Record<string, LSPServer.Info>) => {
  if (Flag.OPENCODE_EXPERIMENTAL_LSP_TY) {
    if (servers["pyright"]) {
      log.info("LSP server pyright is disabled because OPENCODE_EXPERIMENTAL_LSP_TY is enabled")
      delete servers["pyright"]
    }
  } else {
    if (servers["ty"]) {
      delete servers["ty"]
    }
  }
}

type LocInput = { file: string; line: number; character: number }

interface State {
  clients: LSPClient.Info[]
  servers: Record<string, LSPServer.Info>
  broken: Set<string>
  spawning: Map<string, Promise<LSPClient.Info | undefined>>
  lastUsedAt: Map<LSPClient.Info, number>
  activeRequests: Map<LSPClient.Info, number>
  idleTimer?: ReturnType<typeof setInterval>
  disposed?: boolean
}

export interface Interface {
  readonly init: () => Effect.Effect<void>
  readonly status: () => Effect.Effect<Status[]>
  readonly hasClients: (file: string) => Effect.Effect<boolean>
  readonly touchFile: (
    input: string,
    diagnostics?: "document" | "full",
    opts?: { waitBudgetMs?: number },
  ) => Effect.Effect<boolean>
  readonly waitDiagnostics: (input: { file: string; mode?: "document" | "full"; budgetMs: number }) => Effect.Effect<boolean>
  readonly diagnostics: () => Effect.Effect<Record<string, LSPClient.Diagnostic[]>>
  readonly hover: (input: LocInput, timeoutMs?: number) => Effect.Effect<any>
  readonly definition: (input: LocInput) => Effect.Effect<any[]>
  readonly typeDefinition: (input: LocInput, timeoutMs?: number) => Effect.Effect<any[]>
  readonly references: (input: LocInput) => Effect.Effect<any[]>
  readonly implementation: (input: LocInput) => Effect.Effect<any[]>
  readonly documentSymbol: (uri: string) => Effect.Effect<(DocumentSymbol | Symbol)[]>
  readonly workspaceSymbol: (query: string) => Effect.Effect<Symbol[]>
  readonly prepareCallHierarchy: (input: LocInput) => Effect.Effect<any[]>
  readonly incomingCalls: (input: LocInput) => Effect.Effect<any[]>
  readonly outgoingCalls: (input: LocInput) => Effect.Effect<any[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/LSP") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const npm = yield* Npm.Service
    const command: LSPServer.CommandRunner = (cmd, opts) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make(cmd[0], cmd.slice(1), {
                cwd: opts?.cwd,
                env: opts?.env,
                extendEnv: true,
              }),
            )
            const [code, stdout, stderr] = yield* Effect.all(
              [
                handle.exitCode,
                Stream.mkString(Stream.decodeText(handle.stdout)),
                Stream.mkString(Stream.decodeText(handle.stderr)),
              ],
              { concurrency: 3 },
            )
            return { code: Number(code), stdout, stderr }
          }),
        ),
      )
    const install: LSPServer.InstallerCommand = (cmd, opts) => command(cmd, opts).then((result) => result.code)
    const resolveNpm: LSPServer.NpmCommand = (pkg, bin) =>
      Effect.runPromise(npm.which(pkg, bin).pipe(Effect.map(Option.getOrUndefined)))
    const state = yield* InstanceState.make<State>(
      Effect.fn("LSP.state")(function* (ctx) {
        const cfg = yield* config.get()

        const servers: Record<string, LSPServer.Info> = {}

        if (!cfg.lsp) {
          log.info("all LSPs are disabled")
        } else {
          for (const server of Object.values(LSPServer)) {
            servers[server.id] = server
          }

          filterExperimentalServers(servers)

          if (cfg.lsp !== true) {
            for (const [name, item] of Object.entries(cfg.lsp)) {
              const existing = servers[name]
              if (item.disabled) {
                log.info(`LSP server ${name} is disabled`)
                delete servers[name]
                continue
              }
              servers[name] = {
                ...existing,
                id: name,
                root: existing?.root ?? (async (_file, ctx) => ctx.directory),
                extensions: item.extensions ?? existing?.extensions ?? [],
                spawn: async (root) => ({
                  process: lspspawn(item.command[0], item.command.slice(1), {
                    cwd: root,
                    env: { ...process.env, ...item.env },
                  }),
                  initialization: item.initialization,
                }),
              }
            }
          }

          log.info("enabled LSP servers", {
            serverIds: Object.values(servers)
              .map((server) => server.id)
              .join(", "),
          })
        }

        const s: State = {
          clients: [],
          servers,
          broken: new Set(),
          spawning: new Map(),
          lastUsedAt: new Map(),
          activeRequests: new Map(),
        }

        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            s.disposed = true
            if (s.idleTimer) {
              clearInterval(s.idleTimer)
              s.idleTimer = undefined
            }
            s.lastUsedAt.clear()
            s.activeRequests.clear()
            await Promise.all(
              s.clients.map((client) =>
                client.shutdown().catch((err) => {
                  log.error("failed to shutdown LSP client", { err })
                }),
              ),
            )
          }),
        )

        return s
      }),
    )

    function stopIdleTimer(s: State) {
      if (!s.idleTimer) return
      clearInterval(s.idleTimer)
      s.idleTimer = undefined
    }

    function ensureIdleTimer(s: State) {
      if (s.disposed || s.idleTimer || s.clients.length === 0) return
      const timeoutMs = lspIdleTimeoutMs()
      if (timeoutMs <= 0) return
      const sweepMs = Math.max(100, Math.min(Math.floor(timeoutMs / 2), 60_000))
      const sweep = InstanceState.bind(() => {
        if (s.disposed) {
          stopIdleTimer(s)
          return
        }
        const liveTimeout = lspIdleTimeoutMs()
        if (liveTimeout <= 0 || s.clients.length === 0) {
          stopIdleTimer(s)
          return
        }
        const now = Date.now()
        const idle = s.clients.filter(
          (client) => (s.activeRequests.get(client) ?? 0) === 0 && now - (s.lastUsedAt.get(client) ?? 0) >= liveTimeout,
        )
        if (idle.length === 0) return
        const idleSet = new Set(idle)
        s.clients = s.clients.filter((client) => !idleSet.has(client))
        for (const client of idle) {
          s.lastUsedAt.delete(client)
          s.activeRequests.delete(client)
          void client.shutdown().catch((err) => {
            log.error("failed to shutdown idle LSP client", { err })
          })
        }
        if (s.clients.length === 0) stopIdleTimer(s)
        try {
          Bus.publish(Event.Updated, {})
        } catch {}
      })
      s.idleTimer = setInterval(sweep, sweepMs)
      s.idleTimer.unref?.()
    }

    function touchClient(s: State, client: LSPClient.Info) {
      s.lastUsedAt.set(client, Date.now())
      ensureIdleTimer(s)
    }

    async function trackClient<T>(s: State, client: LSPClient.Info, fn: (c: LSPClient.Info) => Promise<T>): Promise<T> {
      touchClient(s, client)
      s.activeRequests.set(client, (s.activeRequests.get(client) ?? 0) + 1)
      try {
        return await fn(client)
      } finally {
        const next = Math.max(0, (s.activeRequests.get(client) ?? 1) - 1)
        if (next === 0) s.activeRequests.delete(client)
        else s.activeRequests.set(client, next)
        if (s.clients.includes(client)) s.lastUsedAt.set(client, Date.now())
      }
    }

    const getClients = Effect.fnUntraced(function* (file: string) {
      const ctx = yield* InstanceState.context
      if (!containsPath(file, ctx)) return [] as LSPClient.Info[]
      const s = yield* InstanceState.get(state)
      return yield* Effect.promise(async () => {
        const extension = path.parse(file).ext || file
        const result: LSPClient.Info[] = []

        async function schedule(server: LSPServer.Info, root: string, key: string) {
          const handle = await server
            .spawn(root, ctx, install, resolveNpm, command)
            .then((value) => {
              if (!value) s.broken.add(key)
              return value
            })
            .catch((err) => {
              s.broken.add(key)
              log.error(`Failed to spawn LSP server ${server.id}`, { error: err })
              return undefined
            })

          if (!handle) return undefined
          log.info("spawned lsp server", { serverID: server.id, root })
          // Nothing awaits `exited` on the service path; an intentional teardown
          // kills the server with a signal, which fails that shared promise, so
          // keep the shutdown-time interruption from surfacing as an unhandled
          // rejection.
          void handle.process.exited.catch(() => {})

          const client = await LSPClient.create({
            serverID: server.id,
            server: handle,
            root,
            directory: ctx.directory,
          }).catch(async (err) => {
            s.broken.add(key)
            await handle.process.stop()
            log.error(`Failed to initialize LSP client ${server.id}`, { error: err })
            return undefined
          })

          if (!client) return undefined

          const existing = s.clients.find((x) => x.root === root && x.serverID === server.id)
          if (existing) {
            await handle.process.stop()
            touchClient(s, existing)
            return existing
          }

          s.clients.push(client)
          touchClient(s, client)
          return client
        }

        for (const server of Object.values(s.servers)) {
          if (server.extensions.length && !server.extensions.includes(extension)) continue

          const root = await server.root(file, ctx)
          if (!root) continue
          if (s.broken.has(root + server.id)) continue

          const match = s.clients.find((x) => x.root === root && x.serverID === server.id)
          if (match) {
            touchClient(s, match)
            result.push(match)
            continue
          }

          const inflight = s.spawning.get(root + server.id)
          if (inflight) {
            const client = await inflight
            if (!client) continue
            touchClient(s, client)
            result.push(client)
            continue
          }

          const task = schedule(server, root, root + server.id)
          s.spawning.set(root + server.id, task)

          task.finally(() => {
            if (s.spawning.get(root + server.id) === task) {
              s.spawning.delete(root + server.id)
            }
          })

          const client = await task
          if (!client) continue

          result.push(client)
          Bus.publish(Event.Updated, {})
        }

        return result
      })
    })

    const run = Effect.fnUntraced(function* <T>(file: string, fn: (client: LSPClient.Info) => Promise<T>) {
      const s = yield* InstanceState.get(state)
      const clients = yield* getClients(file)
      return yield* Effect.promise(() => Promise.all(clients.map((x) => trackClient(s, x, fn))))
    })

    const runAll = Effect.fnUntraced(function* <T>(fn: (client: LSPClient.Info) => Promise<T>) {
      const s = yield* InstanceState.get(state)
      return yield* Effect.promise(() => Promise.all(s.clients.map((x) => trackClient(s, x, fn))))
    })

    const init = Effect.fn("LSP.init")(function* () {
      yield* InstanceState.get(state)
    })

    const status = Effect.fn("LSP.status")(function* () {
      const ctx = yield* InstanceState.context
      const s = yield* InstanceState.get(state)
      const result: Status[] = []
      for (const client of s.clients) {
        result.push({
          id: client.serverID,
          name: s.servers[client.serverID].id,
          root: path.relative(ctx.directory, client.root),
          status: "connected",
        })
      }
      return result
    })

    const hasClients = Effect.fn("LSP.hasClients")(function* (file: string) {
      const ctx = yield* InstanceState.context
      const s = yield* InstanceState.get(state)
      return yield* Effect.promise(async () => {
        const extension = path.parse(file).ext || file
        for (const server of Object.values(s.servers)) {
          if (server.extensions.length && !server.extensions.includes(extension)) continue
          const root = await server.root(file, ctx)
          if (!root) continue
          if (s.broken.has(root + server.id)) continue
          return true
        }
        return false
      })
    })

    // Syncs the document to every matching client and (in a diagnostics mode)
    // waits for fresh results. Returns whether all clients reported fresh
    // diagnostics: `opts.waitBudgetMs` caps the wait (B3 inline phase) and a
    // false return lets the caller resume via `waitDiagnostics` without
    // re-syncing the document. Errors keep the legacy false-negative shape so
    // callers need no new handling.
    const touchFile = Effect.fn("LSP.touchFile")(function* (
      input: string,
      diagnostics?: "document" | "full",
      opts?: { waitBudgetMs?: number },
    ) {
      log.info("touching file", { file: input })
      const s = yield* InstanceState.get(state)
      const clients = yield* getClients(input)
      return yield* Effect.promise(() =>
        Promise.all(
          clients.map((client) =>
            trackClient(s, client, async (c) => {
              const after = Date.now()
              const version = await c.notify.open({ path: input })
              if (!diagnostics) return true
              return c.waitForDiagnostics({
                path: input,
                version,
                mode: diagnostics,
                after,
                timeoutMs: opts?.waitBudgetMs,
              })
            }),
          ),
        )
          .then((arrived) => arrived.every(Boolean))
          .catch((err) => {
            log.error("failed to touch file", { err, file: input })
            return false
          }),
      )
    })

    // Resumes the fresh-diagnostics wait for an already-synced document (B3
    // late phase): waits against each client's tracked document version with
    // the caller's remaining budget. Files no client has open resolve as
    // arrived — there is nothing to wait for and collection proceeds.
    const waitDiagnostics = Effect.fn("LSP.waitDiagnostics")(function* (input: {
      file: string
      mode?: "document" | "full"
      budgetMs: number
    }) {
      const s = yield* InstanceState.get(state)
      const clients = yield* getClients(input.file)
      return yield* Effect.promise(() =>
        Promise.all(
          clients.map((client) =>
            trackClient(s, client, async (c) => {
              const version = c.documentVersion({ path: input.file })
              if (version === undefined) return true
              return c.waitForDiagnostics({ path: input.file, version, mode: input.mode, timeoutMs: input.budgetMs })
            }),
          ),
        )
          .then((arrived) => arrived.every(Boolean))
          .catch((err) => {
            log.error("failed to wait for diagnostics", { err, file: input.file })
            return false
          }),
      )
    })

    const diagnostics = Effect.fn("LSP.diagnostics")(function* () {
      const results: Record<string, LSPClient.Diagnostic[]> = {}
      const all = yield* runAll(async (client) => client.diagnostics)
      for (const result of all) {
        for (const [p, diags] of result.entries()) {
          const arr = results[p] || []
          arr.push(...diags)
          results[p] = arr
        }
      }
      return results
    })

    const hover = Effect.fn("LSP.hover")(function* (input: LocInput, timeoutMs?: number) {
      return yield* run(input.file, (client) =>
        withTimeout(
          client.connection.sendRequest("textDocument/hover", {
            textDocument: { uri: pathToFileURL(input.file).href },
            position: { line: input.line, character: input.character },
          }),
          timeoutMs ?? REQUEST_TIMEOUT_MS,
        ).catch(() => null),
      )
    })

    const definition = Effect.fn("LSP.definition")(function* (input: LocInput) {
      const results = yield* run(input.file, (client) =>
        withTimeout(
          client.connection.sendRequest("textDocument/definition", {
            textDocument: { uri: pathToFileURL(input.file).href },
            position: { line: input.line, character: input.character },
          }),
          REQUEST_TIMEOUT_MS,
        ).catch(() => null),
      )
      return results.flat().filter(Boolean)
    })

    // typeDefinition is sent blindly like the other request types: a server
    // without the capability rejects or returns null and the result falls to an
    // empty location list, so no capability negotiation is needed here.
    const typeDefinition = Effect.fn("LSP.typeDefinition")(function* (input: LocInput, timeoutMs?: number) {
      const results = yield* run(input.file, (client) =>
        withTimeout(
          client.connection.sendRequest("textDocument/typeDefinition", {
            textDocument: { uri: pathToFileURL(input.file).href },
            position: { line: input.line, character: input.character },
          }),
          timeoutMs ?? REQUEST_TIMEOUT_MS,
        ).catch(() => null),
      )
      return results.flat().filter(Boolean)
    })

    const references = Effect.fn("LSP.references")(function* (input: LocInput) {
      const results = yield* run(input.file, (client) =>
        withTimeout(
          client.connection.sendRequest("textDocument/references", {
            textDocument: { uri: pathToFileURL(input.file).href },
            position: { line: input.line, character: input.character },
            context: { includeDeclaration: true },
          }),
          REQUEST_TIMEOUT_MS,
        ).catch(() => []),
      )
      return results.flat().filter(Boolean)
    })

    const implementation = Effect.fn("LSP.implementation")(function* (input: LocInput) {
      const results = yield* run(input.file, (client) =>
        withTimeout(
          client.connection.sendRequest("textDocument/implementation", {
            textDocument: { uri: pathToFileURL(input.file).href },
            position: { line: input.line, character: input.character },
          }),
          REQUEST_TIMEOUT_MS,
        ).catch(() => null),
      )
      return results.flat().filter(Boolean)
    })

    const documentSymbol = Effect.fn("LSP.documentSymbol")(function* (uri: string) {
      const file = fileURLToPath(uri)
      const results = yield* run(file, (client) =>
        withTimeout(
          client.connection.sendRequest("textDocument/documentSymbol", { textDocument: { uri } }),
          REQUEST_TIMEOUT_MS,
        ).catch(() => []),
      )
      return (results.flat() as (DocumentSymbol | Symbol)[]).filter(Boolean)
    })

    const workspaceSymbol = Effect.fn("LSP.workspaceSymbol")(function* (query: string) {
      const results = yield* runAll((client) =>
        withTimeout(client.connection.sendRequest<Symbol[]>("workspace/symbol", { query }), REQUEST_TIMEOUT_MS)
          .then((result) => result.filter((x) => kinds.includes(x.kind)).slice(0, 10))
          .catch(() => [] as Symbol[]),
      )
      return results.flat()
    })

    const prepareCallHierarchy = Effect.fn("LSP.prepareCallHierarchy")(function* (input: LocInput) {
      const results = yield* run(input.file, (client) =>
        withTimeout(
          client.connection.sendRequest("textDocument/prepareCallHierarchy", {
            textDocument: { uri: pathToFileURL(input.file).href },
            position: { line: input.line, character: input.character },
          }),
          REQUEST_TIMEOUT_MS,
        ).catch(() => []),
      )
      return results.flat().filter(Boolean)
    })

    const callHierarchyRequest = Effect.fnUntraced(function* (
      input: LocInput,
      direction: "callHierarchy/incomingCalls" | "callHierarchy/outgoingCalls",
    ) {
      const results = yield* run(input.file, async (client) => {
        const items = await withTimeout(
          client.connection.sendRequest<unknown[] | null>("textDocument/prepareCallHierarchy", {
            textDocument: { uri: pathToFileURL(input.file).href },
            position: { line: input.line, character: input.character },
          }),
          REQUEST_TIMEOUT_MS,
        ).catch(() => [] as unknown[])
        if (!items?.length) return []
        return withTimeout(client.connection.sendRequest(direction, { item: items[0] }), REQUEST_TIMEOUT_MS).catch(() =>
          [],
        )
      })
      return results.flat().filter(Boolean)
    })

    const incomingCalls = Effect.fn("LSP.incomingCalls")(function* (input: LocInput) {
      return yield* callHierarchyRequest(input, "callHierarchy/incomingCalls")
    })

    const outgoingCalls = Effect.fn("LSP.outgoingCalls")(function* (input: LocInput) {
      return yield* callHierarchyRequest(input, "callHierarchy/outgoingCalls")
    })

    return Service.of({
      init,
      status,
      hasClients,
      touchFile,
      waitDiagnostics,
      diagnostics,
      hover,
      definition,
      typeDefinition,
      references,
      implementation,
      documentSymbol,
      workspaceSymbol,
      prepareCallHierarchy,
      incomingCalls,
      outgoingCalls,
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Config.defaultLayer),
  Layer.provide(CrossSpawnSpawner.defaultLayer),
  Layer.provide(Npm.defaultLayer),
)

export * as Diagnostic from "./diagnostic"

export * as LSP from "./lsp"
