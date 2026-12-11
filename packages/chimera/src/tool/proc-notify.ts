import { Effect, Schema } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { ProcessRegistry } from "@/chimera/process-registry"
import { ProcessWatch } from "@/chimera/process-watch"
import { PositiveInt } from "@/util/schema"
import * as Tool from "./tool"
import DESCRIPTION from "./proc_notify.txt"

export const Parameters = Schema.Struct({
  pid: PositiveInt.annotate({
    description:
      "The OS pid to watch: a registered process pid, or any live OS pid (for example a nohup/& detached child whose pid you captured with $!).",
  }),
  timeout_s: Schema.optional(PositiveInt).annotate({
    description: "Optional bound in seconds; on expiry a <process_watch_timeout> notice is injected instead.",
  }),
})
type ProcNotifyMetadata = { pid: number; status: string; subscribed: boolean; timeout_s?: number | null; external?: boolean }

export const ProcNotifyTool = Tool.define(
  "proc_notify",
  Effect.gen(function* () {
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const projectRoot = instance.worktree === "/" ? instance.directory : instance.worktree
          const pid = params.pid
          const timeoutMs = params.timeout_s === undefined ? undefined : params.timeout_s * 1000
          const timeoutNote =
            timeoutMs === undefined
              ? ""
              : ` A ${params.timeout_s}s timeout will inject a <process_watch_timeout> notice instead if it is still running.`
          const rows = yield* Effect.promise(() => ProcessRegistry.getByPids(projectRoot, [pid])).pipe(
            Effect.catch(() => Effect.succeed([] as ProcessRegistry.ProcessEntry[])),
          )
          const resolution = ProcessWatch.resolveWatchTarget(rows)

          if (resolution.kind === "missing") {
            if (!ProcessWatch.isAlive(pid)) {
              const metadata: ProcNotifyMetadata = { pid, status: "not-found", subscribed: false, external: true }
              yield* ctx.metadata({ title: `proc_notify: pid ${pid}`, metadata })
              return {
                title: `proc_notify: pid ${pid}`,
                metadata,
                output: `pid ${pid} has no registered process row in this project and the OS liveness probe reports it is not running (already exited or never existed) — no subscription created, so no exit details are available.`,
              }
            }
            const described = ProcessWatch.describeExternalProcess(pid)
            ProcessWatch.subscribe({
              projectRoot,
              sessionID: ctx.sessionID,
              pid,
              command: described.command,
              ownerSession: "external",
              startedAt: described.startedAt,
              timeoutMs,
              external: true,
            })
            const metadata: ProcNotifyMetadata = {
              pid,
              status: "watching",
              subscribed: true,
              timeout_s: params.timeout_s ?? null,
              external: true,
            }
            yield* ctx.metadata({ title: `proc_notify: pid ${pid}`, metadata })
            return {
              title: `proc_notify: pid ${pid}`,
              metadata,
              output: `Subscribed to pid ${pid} ("${described.command}") by OS liveness polling at roughly 3s granularity — it is not in this project's process registry, so the exit code is unknown (the notice reports exit_code="-") and the command is a ps best-effort snapshot. You will receive a one-shot <process_exited> notice when it exits — no polling needed.${timeoutNote}`,
            }
          }

          if (resolution.kind === "terminal") {
            const entry = resolution.entry
            const metadata: ProcNotifyMetadata = { pid, status: entry.status, subscribed: false }
            yield* ctx.metadata({ title: `proc_notify: pid ${pid}`, metadata })
            return {
              title: `proc_notify: pid ${pid}`,
              metadata,
              output: `pid ${pid} ("${entry.command}") is already terminal (status ${entry.status}, exit code ${entry.exitCode ?? "-"}, exited_at ${entry.exitedAt ?? "-"}) — no subscription created.`,
            }
          }

          const entry = resolution.entry
          ProcessWatch.subscribe({
            projectRoot,
            sessionID: ctx.sessionID,
            pid: entry.pid,
            command: entry.command,
            ownerSession: entry.sessionID,
            startedAt: entry.startedAt,
            timeoutMs,
          })
          const metadata: ProcNotifyMetadata = { pid, status: "watching", subscribed: true, timeout_s: params.timeout_s ?? null }
          yield* ctx.metadata({ title: `proc_notify: pid ${pid}`, metadata })
          return {
            title: `proc_notify: pid ${pid}`,
            metadata,
            output: `Subscribed to pid ${pid} ("${entry.command}", owned by session ${entry.sessionID}). You will receive a one-shot <process_exited> notice when it exits — no polling needed.${timeoutNote}`,
          }
        }).pipe(Effect.orDie),
    }
  }),
)