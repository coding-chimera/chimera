import path from "path"
import { Deferred, Effect, Layer, Context, Option } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { Flag } from "@opencode-ai/core/flag/flag"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { withTransientReadRetry } from "@/util/effect-http-client"
import { Global } from "@opencode-ai/core/global"
import { Hash } from "@opencode-ai/core/util/hash"
import type { MessageV2 } from "./message-v2"
import type { MessageID } from "@/contracts/session-ids"

const FILES = [
  "AGENTS.md",
  ...(Flag.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT ? [] : ["CLAUDE.md"]),
  "CONTEXT.md", // deprecated
]

function extract(messages: MessageV2.WithParts[]) {
  const paths = new Set<string>()
  for (const msg of messages) {
    for (const part of msg.parts) {
      if (part.type === "tool" && part.tool === "read" && part.state.status === "completed") {
        if (part.state.time.compacted) continue
        const loaded = part.state.metadata?.loaded
        if (!loaded || !Array.isArray(loaded)) continue
        for (const p of loaded) {
          if (typeof p === "string") paths.add(p)
        }
      }
    }
  }
  return paths
}

export interface Interface {
  readonly clear: (messageID: MessageID) => Effect.Effect<void>
  readonly systemPaths: () => Effect.Effect<Set<string>, AppFileSystem.Error>
  readonly system: () => Effect.Effect<string[], AppFileSystem.Error>
  readonly find: (dir: string) => Effect.Effect<string | undefined, AppFileSystem.Error>
  readonly resolve: (
    messages: MessageV2.WithParts[],
    filepath: string,
    messageID: MessageID,
  ) => Effect.Effect<{ filepath: string; content: string }[], AppFileSystem.Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Instruction") {}

export const layer: Layer.Layer<
  Service,
  never,
  AppFileSystem.Service | Config.Service | Global.Service | HttpClient.HttpClient
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const cfg = yield* Config.Service
    const fs = yield* AppFileSystem.Service
    const global = yield* Global.Service
    const http = HttpClient.filterStatusOk(withTransientReadRetry(yield* HttpClient.HttpClient))
    const globalFiles = [
      path.join(global.config, "AGENTS.md"),
      ...(!Flag.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT ? [path.join(global.home, ".claude", "CLAUDE.md")] : []),
    ]

    const SYSTEM_CACHE_TTL_MS = 5_000

    type SystemCacheEntry = {
      configKey: string
      paths: string[]
      mtimes: string
      value: string[]
      expiresAt: number
    }

    const state = yield* InstanceState.make(
      Effect.fn("Instruction.state")(() =>
        Effect.succeed({
          // Track which instruction files have already been attached for a given assistant message.
          claims: new Map<MessageID, Set<string>>(),
          systemCache: undefined as SystemCacheEntry | undefined,
          systemInflight: undefined as
            | { configKey: string; deferred: Deferred.Deferred<string[], AppFileSystem.Error> }
            | undefined,
        }),
      ),
    )

    const relative = Effect.fnUntraced(function* (instruction: string) {
      const ctx = yield* InstanceState.context
      if (!Flag.OPENCODE_DISABLE_PROJECT_CONFIG) {
        return yield* fs
          .globUp(instruction, ctx.directory, ctx.worktree)
          .pipe(Effect.catch(() => Effect.succeed([] as string[])))
      }
      return yield* fs
        .globUp(instruction, global.config, global.config)
        .pipe(Effect.catch(() => Effect.succeed([] as string[])))
    })

    const CONTENT_INTERN_CAP = 128
    const contentIntern = new Map<string, string>()

    const read = Effect.fnUntraced(function* (filepath: string) {
      const content = yield* fs.readFileString(filepath).pipe(Effect.catch(() => Effect.succeed("")))
      if (!content) return ""
      const key = Hash.fast(content)
      const cached = contentIntern.get(key)
      if (cached === content) return cached
      if (contentIntern.size >= CONTENT_INTERN_CAP) {
        const oldest = contentIntern.keys().next().value
        if (oldest !== undefined) contentIntern.delete(oldest)
      }
      contentIntern.set(key, content)
      return content
    })

    const fetch = Effect.fnUntraced(function* (url: string) {
      const res = yield* http.execute(HttpClientRequest.get(url)).pipe(
        Effect.timeout(5000),
        Effect.catch(() => Effect.succeed(null)),
      )
      if (!res) return ""
      const body = yield* res.arrayBuffer.pipe(Effect.catch(() => Effect.succeed(new ArrayBuffer(0))))
      return new TextDecoder().decode(body)
    })

    const clear = Effect.fn("Instruction.clear")(function* (messageID: MessageID) {
      const s = yield* InstanceState.get(state)
      s.claims.delete(messageID)
    })

    const systemPaths = Effect.fn("Instruction.systemPaths")(function* () {
      const config = yield* cfg.get()
      const ctx = yield* InstanceState.context
      const paths = new Set<string>()

      for (const file of globalFiles) {
        if (yield* fs.existsSafe(file)) {
          paths.add(path.resolve(file))
          break
        }
      }

      // The first project-level match wins so we don't stack AGENTS.md/CLAUDE.md from every ancestor.
      if (!Flag.OPENCODE_DISABLE_PROJECT_CONFIG) {
        for (const file of FILES) {
          const matches = yield* fs.findUp(file, ctx.directory, ctx.worktree)
          if (matches.length > 0) {
            matches.forEach((item) => paths.add(path.resolve(item)))
            break
          }
        }
      }

      if (config.instructions) {
        for (const raw of config.instructions) {
          if (raw.startsWith("https://") || raw.startsWith("http://")) continue
          const instruction = raw.startsWith("~/") ? path.join(global.home, raw.slice(2)) : raw
          const matches = yield* (
            path.isAbsolute(instruction)
              ? fs.glob(path.basename(instruction), {
                  cwd: path.dirname(instruction),
                  absolute: true,
                  include: "file",
                })
              : relative(instruction)
          ).pipe(Effect.catch(() => Effect.succeed([] as string[])))
          matches.forEach((item) => paths.add(path.resolve(item)))
        }
      }

      return paths
    })

    const statSignature = Effect.fnUntraced(function* (filepaths: readonly string[]) {
      const stats = yield* Effect.forEach(
        filepaths,
        (filepath) =>
          fs.stat(filepath).pipe(
            Effect.map((info) =>
              `${info.size}:${Option.match(info.mtime, { onNone: () => 0, onSome: (d) => d.getTime() })}`,
            ),
            Effect.catch(() => Effect.succeed("missing")),
          ),
        { concurrency: 8 },
      )
      return stats.join("|")
    })

    const system = Effect.fn("Instruction.system")(function* () {
      const config = yield* cfg.get()
      const s = yield* InstanceState.get(state)
      const instructions = config.instructions ?? []
      const configKey = JSON.stringify(instructions)
      const cached = s.systemCache
      if (cached && cached.configKey === configKey && Date.now() < cached.expiresAt) {
        return cached.value
      }
      if (s.systemInflight && s.systemInflight.configKey === configKey) {
        return yield* Deferred.await(s.systemInflight.deferred)
      }

      const deferred = yield* Deferred.make<string[], AppFileSystem.Error>()
      const inflight = { configKey, deferred }
      s.systemInflight = inflight

      return yield* Effect.gen(function* () {
        const paths = Array.from(yield* systemPaths())
        const urls = instructions.filter((item) => item.startsWith("https://") || item.startsWith("http://"))
        const mtimes = yield* statSignature(paths)
        const latest = s.systemCache
        if (
          latest &&
          latest.configKey === configKey &&
          urls.length === 0 &&
          latest.paths.length === paths.length &&
          latest.paths.every((p, i) => p === paths[i]) &&
          latest.mtimes === mtimes
        ) {
          latest.expiresAt = Date.now() + SYSTEM_CACHE_TTL_MS
          yield* Deferred.succeed(deferred, latest.value).pipe(Effect.ignore)
          return latest.value
        }

        const files = yield* Effect.forEach(paths, read, { concurrency: 8 })
        const remote = yield* Effect.forEach(urls, fetch, { concurrency: 4 })
        const value = [
          ...paths.flatMap((item, i) => (files[i] ? [`Instructions from: ${item}\n${files[i]}`] : [])),
          ...urls.flatMap((item, i) => (remote[i] ? [`Instructions from: ${item}\n${remote[i]}`] : [])),
        ]
        s.systemCache = {
          configKey,
          paths,
          mtimes,
          value,
          expiresAt: Date.now() + SYSTEM_CACHE_TTL_MS,
        }
        yield* Deferred.succeed(deferred, value).pipe(Effect.ignore)
        return value
      }).pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            if (s.systemInflight === inflight) s.systemInflight = undefined
            if (exit._tag === "Failure") {
              yield* Deferred.failCause(deferred, exit.cause).pipe(Effect.ignore)
            }
          }),
        ),
      )
    })

    const find = Effect.fn("Instruction.find")(function* (dir: string) {
      for (const file of FILES) {
        const filepath = path.resolve(path.join(dir, file))
        if (yield* fs.existsSafe(filepath)) return filepath
      }
      return undefined
    })

    const resolve = Effect.fn("Instruction.resolve")(function* (
      messages: MessageV2.WithParts[],
      filepath: string,
      messageID: MessageID,
    ) {
      const sys = yield* systemPaths()
      const already = extract(messages)
      const results: { filepath: string; content: string }[] = []
      const s = yield* InstanceState.get(state)
      const root = path.resolve(yield* InstanceState.directory)

      const target = path.resolve(filepath)
      let current = path.dirname(target)

      // Walk upward from the file being read and attach nearby instruction files once per message.
      while (current.startsWith(root) && current !== root) {
        const found = yield* find(current)
        if (!found || found === target || sys.has(found) || already.has(found)) {
          current = path.dirname(current)
          continue
        }

        let set = s.claims.get(messageID)
        if (!set) {
          set = new Set()
          s.claims.set(messageID, set)
        }
        if (set.has(found)) {
          current = path.dirname(current)
          continue
        }

        set.add(found)
        const content = yield* read(found)
        if (content) {
          results.push({ filepath: found, content: `Instructions from: ${found}\n${content}` })
        }

        current = path.dirname(current)
      }

      return results
    })

    return Service.of({ clear, systemPaths, system, find, resolve })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Config.defaultLayer),
  Layer.provide(Global.layer),
  Layer.provide(AppFileSystem.defaultLayer),
  Layer.provide(FetchHttpClient.layer),
)

export function loaded(messages: MessageV2.WithParts[]) {
  return extract(messages)
}

export * as Instruction from "./instruction"
