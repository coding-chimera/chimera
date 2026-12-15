import { Effect, Fiber, FileSystem, Scope, Stream } from "effect"
import os from "os"
import * as Tool from "./tool"
import path from "path"
import * as Log from "@opencode-ai/core/util/log"
import { containsPath, type InstanceContext } from "../project/instance-context"
import { InstanceState } from "@/effect/instance-state"
import { Language, type Node } from "web-tree-sitter"

import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { fileURLToPath } from "url"
import { Config } from "@/config/config"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Shell } from "@/shell/shell"
import { ShellID } from "./shell/id"

import * as Truncate from "./truncate"
import { Plugin } from "@/plugin"
import { ChildProcess } from "effect/unstable/process"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import { ShellPrompt, type Parameters } from "./shell/prompt"
import { BashArity } from "@/permission/arity"
import { Chimera } from "@/chimera"
import { ShellPolicy } from "./shell/policy"
import { ProcessRegistry } from "@/chimera/process-registry"
import type { SubagentPromptOps } from "@/agent/subagent-dispatch"

export { Parameters } from "./shell/prompt"

const MAX_METADATA_LENGTH = 30_000
const METADATA_PUBLISH_INTERVAL_MS = 250
const DEFAULT_TIMEOUT = Flag.OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS || 2 * 60 * 1000
const CWD = new Set(["cd", "chdir", "popd", "pushd", "push-location", "set-location"])
const FILES = new Set([
  ...CWD,
  "rm",
  "cp",
  "mv",
  "mkdir",
  "touch",
  "chmod",
  "chown",
  "cat",
  // Leave PowerShell aliases out for now. Common ones like cat/cp/mv/rm/mkdir
  // already hit the entries above, and alias normalization should happen in one
  // place later so we do not risk double-prompting.
  "get-content",
  "set-content",
  "add-content",
  "copy-item",
  "move-item",
  "remove-item",
  "new-item",
  "rename-item",
])
const CMD_FILES = new Set([
  "copy",
  "del",
  "dir",
  "erase",
  "md",
  "mkdir",
  "move",
  "rd",
  "ren",
  "rename",
  "rmdir",
  "type",
])
const FLAGS = new Set(["-destination", "-literalpath", "-path"])
const SWITCHES = new Set(["-confirm", "-debug", "-force", "-nonewline", "-recurse", "-verbose", "-whatif"])

function isExpectedDiffInspectionExit(command: string, code: number | null) {
  if (code !== 1) return false
  const statements = command
    .split(/;|&&|\|\|/)
    .map((item) => item.trim())
    .filter(Boolean)
  if (statements.length === 0) return false
  return statements.every(
    (statement) =>
      /^git(?:\s+-C\s+(?:"[^"]+"|'[^']+'|\S+))?\s+diff\b/.test(statement) && /\s--no-index(?:\s|$)/.test(statement),
  )
}

function shellOracleStatus(command: string, code: number | null, expired: boolean, aborted: boolean) {
  if (expired || aborted) return "fail"
  if (code === 0 || isExpectedDiffInspectionExit(command, code)) return "pass"
  return "fail"
}

// Both spawner backends (Node platform and cross-spawn) fail `exitCode` with a
// PlatformError carrying "Process interrupted due to receipt of signal: 'X'"
// when a child dies from a signal. Extract the signal name for the process
// registry's external-kill classification; anything else keeps the existing
// failure behavior.
const SIGNAL_DEATH = /receipt of signal: '([A-Za-z0-9_]+)'/

function signalDeathName(error: unknown) {
  const nested = error instanceof Error && error.cause instanceof Error ? ` ${error.cause.message}` : ""
  return SIGNAL_DEATH.exec(`${String(error)}${nested}`)?.[1]
}

type Part = {
  type: string
  text: string
}

type Scan = {
  dirs: Set<string>
  patterns: Set<string>
  always: Set<string>
}

type Chunk = {
  text: string
  size: number
}

export const log = Log.create({ service: "shell-tool" })

function astraGuardEnabled(cfg: Config.Info) {
  return cfg.experimental?.astra_shell_guard !== false
}

const resolveWasm = (asset: string) => {
  if (asset.startsWith("file://")) return fileURLToPath(asset)
  if (asset.startsWith("/") || /^[a-z]:/i.test(asset)) return asset
  const url = new URL(asset, import.meta.url)
  return fileURLToPath(url)
}

function parts(node: Node) {
  const out: Part[] = []
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i)
    if (!child) continue
    if (child.type === "command_elements") {
      for (let j = 0; j < child.childCount; j++) {
        const item = child.child(j)
        if (!item || item.type === "command_argument_sep" || item.type === "redirection") continue
        out.push({ type: item.type, text: item.text })
      }
      continue
    }
    if (
      child.type !== "command_name" &&
      child.type !== "command_name_expr" &&
      child.type !== "word" &&
      child.type !== "string" &&
      child.type !== "raw_string" &&
      child.type !== "concatenation"
    ) {
      continue
    }
    out.push({ type: child.type, text: child.text })
  }
  return out
}

function source(node: Node) {
  return (node.parent?.type === "redirected_statement" ? node.parent.text : node.text).trim()
}

function commands(node: Node) {
  return node.descendantsOfType("command").filter((child): child is Node => Boolean(child))
}

function unquote(text: string) {
  if (text.length < 2) return text
  const first = text[0]
  const last = text[text.length - 1]
  if ((first === '"' || first === "'") && first === last) return text.slice(1, -1)
  return text
}

function home(text: string) {
  if (text === "~") return os.homedir()
  if (text.startsWith("~/") || text.startsWith("~\\")) return path.join(os.homedir(), text.slice(2))
  return text
}

function envValue(key: string) {
  if (process.platform !== "win32") return process.env[key]
  const name = Object.keys(process.env).find((item) => item.toLowerCase() === key.toLowerCase())
  return name ? process.env[name] : undefined
}

function auto(key: string, cwd: string, shell: string) {
  const name = key.toUpperCase()
  if (name === "HOME") return os.homedir()
  if (name === "PWD") return cwd
  if (name === "PSHOME") return path.dirname(shell)
}

function expand(text: string, cwd: string, shell: string) {
  const out = unquote(text)
    .replace(/\$\{env:([^}]+)\}/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$(HOME|PWD|PSHOME)(?=$|[\\/])/gi, (_, key: string) => auto(key, cwd, shell) || "")
  return home(out)
}

function provider(text: string) {
  const match = text.match(/^([A-Za-z]+)::(.*)$/)
  if (match) {
    if (match[1].toLowerCase() !== "filesystem") return
    return match[2]
  }
  const prefix = text.match(/^([A-Za-z]+):(.*)$/)
  if (!prefix) return text
  if (prefix[1].length === 1) return text
  return
}

function dynamic(text: string, ps: boolean) {
  if (text.startsWith("(") || text.startsWith("@(")) return true
  if (text.includes("$(") || text.includes("${") || text.includes("`")) return true
  if (ps) return /\$(?!env:)/i.test(text)
  return text.includes("$")
}

function prefix(text: string) {
  const match = /[?*[]/.exec(text)
  if (!match) return text
  if (match.index === 0) return
  return text.slice(0, match.index)
}

function pathArgs(list: Part[], ps: boolean, cmd = false) {
  if (!ps) {
    return list
      .slice(1)
      .filter(
        (item) =>
          !item.text.startsWith("-") &&
          !(cmd && item.text.startsWith("/")) &&
          !(list[0]?.text === "chmod" && item.text.startsWith("+")),
      )
      .map((item) => item.text)
  }

  const out: string[] = []
  let want = false
  for (const item of list.slice(1)) {
    if (want) {
      out.push(item.text)
      want = false
      continue
    }
    if (item.type === "command_parameter") {
      const flag = item.text.toLowerCase()
      if (SWITCHES.has(flag)) continue
      want = FLAGS.has(flag)
      continue
    }
    out.push(item.text)
  }
  return out
}

function preview(text: string) {
  if (text.length <= MAX_METADATA_LENGTH) return text
  return "...\n\n" + text.slice(-MAX_METADATA_LENGTH)
}

function tail(text: string, maxLines: number, maxBytes: number) {
  const lines = text.split("\n")
  if (lines.length <= maxLines && Buffer.byteLength(text, "utf-8") <= maxBytes) {
    return {
      text,
      cut: false,
    }
  }

  const out: string[] = []
  let bytes = 0
  for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
    const size = Buffer.byteLength(lines[i], "utf-8") + (out.length > 0 ? 1 : 0)
    if (bytes + size > maxBytes) {
      if (out.length === 0) {
        const buf = Buffer.from(lines[i], "utf-8")
        let start = buf.length - maxBytes
        if (start < 0) start = 0
        while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++
        out.unshift(buf.subarray(start).toString("utf-8"))
      }
      break
    }
    out.unshift(lines[i])
    bytes += size
  }
  return {
    text: out.join("\n"),
    cut: true,
  }
}

const ask = Effect.fn("ShellTool.ask")(function* (ctx: Tool.Context, scan: Scan) {
  if (scan.dirs.size > 0) {
    const globs = Array.from(scan.dirs).map((dir) => {
      if (process.platform === "win32") return AppFileSystem.normalizePathPattern(path.join(dir, "*"))
      return path.join(dir, "*")
    })
    yield* ctx.ask({
      permission: "external_directory",
      patterns: globs,
      always: globs,
      metadata: {},
    })
  }

  if (scan.patterns.size === 0) return
  yield* ctx.ask({
    permission: ShellID.ToolID,
    patterns: Array.from(scan.patterns),
    always: Array.from(scan.always),
    metadata: {},
  })
})

function cmd(shell: string, command: string, cwd: string, env: NodeJS.ProcessEnv) {
  if (process.platform === "win32" && Shell.ps(shell)) {
    return ChildProcess.make(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
      cwd,
      env,
      stdin: "ignore",
      detached: false,
    })
  }

  return ChildProcess.make(command, [], {
    shell,
    cwd,
    env,
    stdin: "ignore",
    detached: process.platform !== "win32",
  })
}
const loadParsers = Effect.promise(async () => {
  const { Parser } = await import("web-tree-sitter")
  const { default: treeWasm } = await import("web-tree-sitter/tree-sitter.wasm" as string, {
    with: { type: "wasm" },
  })
  const treePath = resolveWasm(treeWasm)
  await Parser.init({
    locateFile() {
      return treePath
    },
  })
  const { default: bashWasm } = await import("tree-sitter-bash/tree-sitter-bash.wasm" as string, {
    with: { type: "wasm" },
  })
  const { default: psWasm } = await import("tree-sitter-powershell/tree-sitter-powershell.wasm" as string, {
    with: { type: "wasm" },
  })
  const bashPath = resolveWasm(bashWasm)
  const psPath = resolveWasm(psWasm)
  const [bashLanguage, psLanguage] = await Promise.all([Language.load(bashPath), Language.load(psPath)])
  const bash = new Parser()
  bash.setLanguage(bashLanguage)
  const ps = new Parser()
  ps.setLanguage(psLanguage)
  return { bash, ps }
})

export const ShellTool = Tool.define(
  ShellID.ToolID,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const spawner = yield* ChildProcessSpawner
    const fs = yield* AppFileSystem.Service
    const trunc = yield* Truncate.Service
    const plugin = yield* Plugin.Service

    const parsers = yield* Effect.cached(loadParsers)
    const parse = Effect.fn("ShellTool.parse")(function* (command: string, ps: boolean) {
      const parser = yield* parsers
      const tree = (ps ? parser.ps : parser.bash).parse(command)
      if (!tree) throw new Error("Failed to parse command")
      return tree
    })
    const cygpath = Effect.fn("ShellTool.cygpath")(function* (shell: string, text: string) {
      const lines = yield* spawner
        .lines(ChildProcess.make(shell, ["-lc", 'cygpath -w -- "$1"', "_", text]))
        .pipe(Effect.catch(() => Effect.succeed([] as string[])))
      const file = lines[0]?.trim()
      if (!file) return
      return AppFileSystem.normalizePath(file)
    })

    const resolvePath = Effect.fn("ShellTool.resolvePath")(function* (text: string, root: string, shell: string) {
      if (process.platform === "win32") {
        if (Shell.posix(shell) && text.startsWith("/") && AppFileSystem.windowsPath(text) === text) {
          const file = yield* cygpath(shell, text)
          if (file) return file
        }
        return AppFileSystem.normalizePath(path.resolve(root, AppFileSystem.windowsPath(text)))
      }
      return path.resolve(root, text)
    })

    const argPath = Effect.fn("ShellTool.argPath")(function* (arg: string, cwd: string, ps: boolean, shell: string) {
      const text = ps ? expand(arg, cwd, shell) : home(unquote(arg))
      const file = text && prefix(text)
      if (!file || dynamic(file, ps)) return
      const next = ps ? provider(file) : file
      if (!next) return
      return yield* resolvePath(next, cwd, shell)
    })

    const collect = Effect.fn("ShellTool.collect")(function* (
      root: Node,
      cwd: string,
      ps: boolean,
      shell: string,
      instance: InstanceContext,
    ) {
      const scan: Scan = {
        dirs: new Set<string>(),
        patterns: new Set<string>(),
        always: new Set<string>(),
      }
      const shellKind = ShellID.toKind(Shell.name(shell))

      for (const node of commands(root)) {
        const command = parts(node)
        const tokens = command.map((item) => item.text)
        const cmd = ps || shellKind === "cmd" ? tokens[0]?.toLowerCase() : tokens[0]

        if (cmd && (FILES.has(cmd) || (shellKind === "cmd" && CMD_FILES.has(cmd)))) {
          for (const arg of pathArgs(command, ps, shellKind === "cmd")) {
            const resolved = yield* argPath(arg, cwd, ps, shell)
            log.info("resolved path", { arg, resolved })
            if (!resolved || containsPath(resolved, instance)) continue
            const dir = (yield* fs.isDir(resolved)) ? resolved : path.dirname(resolved)
            scan.dirs.add(dir)
          }
        }

        if (tokens.length && (!cmd || !CWD.has(cmd))) {
          scan.patterns.add(source(node))
          scan.always.add(BashArity.prefix(tokens).join(" ") + " *")
        }
      }

      return scan
    })

    const shellEnv = Effect.fn("ShellTool.shellEnv")(function* (ctx: Tool.Context, cwd: string) {
      const extra = yield* plugin.trigger(
        "shell.env",
        { cwd, sessionID: ctx.sessionID, callID: ctx.callID },
        { env: {} },
      )
      return {
        ...process.env,
        ...extra.env,
        // Process registry attribution marker on the bash tool's spawns only
        CHIMERA_SESSION: ctx.sessionID,
      }
    })

    const run = Effect.fn("ShellTool.run")(function* (
      input: {
        shell: string
        command: string
        cwd: string
        env: NodeJS.ProcessEnv
        timeout: number
        description: string
        projectRoot: string
      },
      ctx: Tool.Context,
    ) {
      const limits = yield* trunc.limits()
      const keep = limits.maxBytes * 2
      const startedAt = new Date().toISOString()
      let full = ""
      let last = ""
      const list: Chunk[] = []
      let used = 0
      let file = ""
      let sink: FileSystem.File | undefined
      const encoder = new TextEncoder()
      let cut = false
      let expired = false
      let aborted = false

      yield* ctx.metadata({
        metadata: {
          output: "",
          description: input.description,
        },
      })

      const code: number | null = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(cmd(input.shell, input.command, input.cwd, input.env))

          // Process registry: record the child so other sessions can see the
          // ownership, gate cross-session kills, and detect external signal
          // deaths. Spawn is detached on POSIX, so the child leads its own
          // process group and pgid === pid.
          const registered = yield* Effect.promise(() =>
            ProcessRegistry.register({
              projectRoot: input.projectRoot,
              sessionID: ctx.sessionID,
              pid: Number(handle.pid),
              pgid: process.platform === "win32" ? null : Number(handle.pid),
              command: input.command,
              cwd: input.cwd,
            }),
          ).pipe(Effect.catch(() => Effect.succeed(undefined)))
          let settled = false
          // Safety net: every scope outcome (normal, timeout/abort, defect, or
          // interruption) deregisters exactly once; the guarded UPDATE in the
          // store also dedupes against the classification path below.
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              if (settled || !registered) return
              settled = true
              yield* Effect.promise(() => ProcessRegistry.markExited(input.projectRoot, registered.id, null)).pipe(
                Effect.catch(() => Effect.void),
              )
            }),
          )

          const scope = yield* Scope.Scope
          let lastMetadataAt = 0
          let metadataDirty = false
          let flushFiber: Fiber.Fiber<void, never> | undefined
          const publishProgress = (force: boolean): Effect.Effect<void> =>
            Effect.gen(function* () {
              const now = Date.now()
              if (!force && lastMetadataAt > 0 && now - lastMetadataAt < METADATA_PUBLISH_INTERVAL_MS) {
                metadataDirty = true
                if (!flushFiber) {
                  const waitMs = Math.max(1, METADATA_PUBLISH_INTERVAL_MS - (now - lastMetadataAt))
                  flushFiber = yield* Effect.sleep(`${waitMs} millis`).pipe(
                    Effect.andThen(
                      Effect.gen(function* () {
                        flushFiber = undefined
                        if (metadataDirty) yield* publishProgress(true)
                      }),
                    ),
                    Effect.forkIn(scope, { startImmediately: true }),
                  )
                }
                return
              }
              if (flushFiber) {
                const pending = flushFiber
                flushFiber = undefined
                yield* Fiber.interrupt(pending).pipe(Effect.ignore)
              }
              lastMetadataAt = now
              metadataDirty = false
              yield* ctx.metadata({
                metadata: {
                  output: last,
                  description: input.description,
                },
              })
            })

          const output = yield* Effect.forkScoped(
            Stream.runForEach(Stream.decodeText(handle.all), (chunk) => {
              const size = Buffer.byteLength(chunk, "utf-8")
              list.push({ text: chunk, size })
              used += size
              while (used > keep && list.length > 1) {
                const item = list.shift()
                if (!item) break
                used -= item.size
                cut = true
              }

              last = preview(last + chunk)

              if (file) {
                return sink!.writeAll(encoder.encode(chunk)).pipe(Effect.andThen(publishProgress(false)))
              }

              full += chunk
              if (Buffer.byteLength(full, "utf-8") > limits.maxBytes) {
                return Effect.gen(function* () {
                  file = yield* trunc.write(full)
                  cut = true
                  sink = yield* fs.open(file, { flag: "a" })
                  full = ""
                  yield* publishProgress(false)
                })
              }

              return publishProgress(false)
            }),
          )

          const abort = Effect.callback<void>((resume) => {
            if (ctx.abort.aborted) return resume(Effect.void)
            const handler = () => resume(Effect.void)
            ctx.abort.addEventListener("abort", handler, { once: true })
            return Effect.sync(() => ctx.abort.removeEventListener("abort", handler))
          })

          const timeout = Effect.sleep(`${input.timeout + 100} millis`)

          const exit = yield* Effect.raceAll([
            handle.exitCode.pipe(
              Effect.map((code) => ({ kind: "exit" as const, code, signal: undefined as string | undefined })),
              // Signal death arrives as a PlatformError failure carrying the signal
              // name; fold it into a null code plus signal for the registry, while
              // any other platform error keeps failing the tool like before.
              Effect.catch((error) => {
                const signal = signalDeathName(error)
                if (!signal) return Effect.fail(error)
                return Effect.succeed({ kind: "exit" as const, code: null, signal })
              }),
            ),
            abort.pipe(Effect.map(() => ({ kind: "abort" as const, code: null, signal: undefined }))),
            timeout.pipe(Effect.map(() => ({ kind: "timeout" as const, code: null, signal: undefined }))),
          ])

          if (exit.kind === "abort") {
            aborted = true
            yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.orDie)
          }
          if (exit.kind === "timeout") {
            expired = true
            yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.orDie)
          }

          // Registry transition for the race outcome: the tool's own timeout or
          // abort kill is owner-initiated and records a plain exit; a signal
          // death the tool did not initiate is an external kill — flip the row
          // to 'killed' and notify the owning session through the synthetic
          // inject channel, never failing the shell tool over a notification hiccup.
          if (registered && !settled) {
            settled = true
            if (exit.kind === "exit" && exit.signal) {
              const killed = yield* Effect.promise(() => ProcessRegistry.markKilled(input.projectRoot, registered.id)).pipe(
                Effect.catch(() => Effect.succeed(undefined)),
              )
              const injectSynthetic = (ctx.extra?.promptOps as SubagentPromptOps | undefined)?.injectSynthetic
              if (killed && injectSynthetic) {
                yield* injectSynthetic({
                  sessionID: ctx.sessionID,
                  text: `<process_killed>Registered process pid ${registered.pid} ("${registered.command}") was killed externally (signal ${exit.signal}).</process_killed>`,
                }).pipe(Effect.ignoreCause({ log: true }))
              }
            } else {
              yield* Effect.promise(() =>
                ProcessRegistry.markExited(input.projectRoot, registered.id, exit.kind === "exit" ? exit.code : null),
              ).pipe(Effect.catch(() => Effect.void))
            }
          }

          yield* Fiber.join(output)
          if (flushFiber) {
            const pending = flushFiber
            flushFiber = undefined
            yield* Fiber.interrupt(pending).pipe(Effect.ignore)
          }
          if (metadataDirty) yield* publishProgress(true)
          if (sink) yield* sink.sync

          return exit.kind === "exit" ? exit.code : null
        }),
      ).pipe(Effect.orDie)

      const meta: string[] = []
      if (expired) {
        meta.push(
          `shell tool terminated command after exceeding timeout ${input.timeout} ms. If this command is expected to take longer and is not waiting for interactive input, retry with a larger timeout value in milliseconds.`,
        )
      }
      if (aborted) meta.push("User aborted the command")
      const raw = list.map((item) => item.text).join("")
      const end = tail(raw, limits.maxLines, limits.maxBytes)
      if (end.cut) cut = true
      if (!file && end.cut) {
        file = yield* trunc.write(raw)
      }

      let output = end.text
      if (!output) output = "(no output)"

      if (cut && file) {
        output = `...output truncated...\n\nFull output saved to: ${file}\n\n` + output
      }

      if (meta.length > 0) {
        output += "\n\n<shell_metadata>\n" + meta.join("\n") + "\n</shell_metadata>"
      }

      const result = {
        title: input.description,
        metadata: {
          output: last || preview(output),
          exit: code,
          description: input.description,
          truncated: cut,
          // The tail above is already bounded to the configured output limits and
          // the full text is saved to `outputPath`; skipping the unified limit keeps
          // the `Full output saved to` header from being truncated a second time.
          ...(cut && { outputTruncated: true }),
          ...(cut && file ? { outputPath: file } : {}),
        },
        output,
      }
      const finishedAt = new Date().toISOString()
      const oracleOutput = tail(output, 25, 1024).text
      yield* Chimera.recordToolOracle({
        kind: "shell",
        toolID: ShellID.ToolID,
        ctx,
        status: shellOracleStatus(input.command, code, expired, aborted),
        startedAt,
        finishedAt,
        payload: {
          shell: {
            command: input.command,
            cwd: input.cwd,
            description: input.description,
            exit: code,
            output: oracleOutput,
            outputBytes: Buffer.byteLength(output, "utf-8"),
            truncated: cut,
            timeout: input.timeout,
            expired,
            aborted,
            ...(cut && file ? { outputPath: file } : {}),
          },
        },
      }).pipe(Effect.ignore)
      return result
    })

    return () =>
      Effect.gen(function* () {
        const cfg = yield* config.get()
        const shell = Shell.acceptable(cfg.shell)
        const name = Shell.name(shell)
        const limits = yield* trunc.limits()
        const prompt = ShellPrompt.render(name, process.platform, limits)
        log.info("shell tool using shell", { shell })

        return {
          description: prompt.description,
          parameters: prompt.parameters,
          execute: (params: Parameters, ctx: Tool.Context) =>
            Effect.gen(function* () {
              const executeInstance = yield* InstanceState.context
              const projectRoot = executeInstance.worktree === "/" ? executeInstance.directory : executeInstance.worktree
              const cwd = params.workdir
                ? yield* resolvePath(params.workdir, executeInstance.directory, shell)
                : executeInstance.directory
              if (params.timeout !== undefined && params.timeout < 0) {
                throw new Error(`Invalid timeout value: ${params.timeout}. Timeout must be a positive number.`)
              }
              const timeout = params.timeout ?? DEFAULT_TIMEOUT
              const ps = Shell.ps(shell)
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const tree = yield* Effect.acquireRelease(parse(params.command, ps), (tree) =>
                    Effect.sync(() => tree.delete()),
                  )
                  if (ShellPolicy.isAstraModel(ctx.extra?.model) && astraGuardEnabled(cfg)) {
                    const violation = ShellPolicy.classify({ root: tree.rootNode, cwd, instance: executeInstance })
                    if (violation) throw violation
                  }
                  const scan = yield* collect(tree.rootNode, cwd, ps, shell, executeInstance)
                  if (!containsPath(cwd, executeInstance)) scan.dirs.add(cwd)
                  yield* ask(ctx, scan)
                }),
              )

              // Kill gate: a direct numeric-pid kill aimed at another session's
              // registered process is refused until the command re-confirms with
              // CHIMERA_KILL_CONFIRM=1 (which extractKillTargets treats as a pass).
              // Degrade-open: registry or storage trouble never blocks execution.
              const killTargets = ProcessRegistry.extractKillTargets(params.command)
              if (killTargets.length > 0) {
                const active = yield* Effect.promise(() => ProcessRegistry.listActive(projectRoot)).pipe(
                  Effect.catch(() => Effect.succeed([] as ProcessRegistry.ProcessEntry[])),
                )
                const foreign = ProcessRegistry.findForeignKillTarget(active, killTargets, ctx.sessionID)
                if (foreign)
                  throw new Error(
                    `Blocked: pid ${foreign.pid} is registered to Chimera session ${foreign.sessionID} ("${foreign.command}", started ${foreign.startedAt}). To confirm you intend to kill another session's process, re-run with CHIMERA_KILL_CONFIRM=1 set (e.g. CHIMERA_KILL_CONFIRM=1 kill ${foreign.pid}).`,
                  )
              }

              return yield* run(
                {
                  shell,
                  command: params.command,
                  cwd,
                  env: yield* shellEnv(ctx, cwd),
                  timeout,
                  description: params.description,
                  projectRoot,
                },
                ctx,
              )
            }),
        }
      })
  }),
)
