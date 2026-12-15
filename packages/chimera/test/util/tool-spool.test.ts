import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Layer } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { MessageID, PartID } from "@/contracts/session-ids"
import { ModelID, ProviderID } from "@/provider/schema"
import { LiveToolParts } from "@/session/live-tool-parts"
import { MessageV2 } from "@/session/message-v2"
import { Session } from "@/session/session"
import { SessionCompaction } from "@/session/compaction"
import { Database, eq } from "@/storage/db"
import { PartTable } from "@/storage/tables/session.sql"
import {
  ATTACHMENT_INLINE_MAX_BYTES,
  DB_INLINE_MAX_BYTES,
  ToolSpool,
} from "@/util/tool-spool"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

void Log.init({ print: false })

const ref = {
  providerID: ProviderID.make("test"),
  modelID: ModelID.make("test-model"),
}

const it = testEffect(Layer.mergeAll(Session.defaultLayer, SessionCompaction.defaultLayer))

afterEach(() => {
  delete process.env.CHIMERA_TOOL_SPOOL_DIR
})

describe("ToolSpool + LiveToolParts", () => {
  test("resolveRoot selects tmpdir on non-tmpfs Linux / macOS and cacheDir on Linux tmpfs", () => {
    const TMPFS_MAGIC = 0x01021994
    const EXT4_MAGIC = 0xef53

    expect(
      ToolSpool.isLinuxTmpfs("/tmp", {
        platform: "linux",
        statfs: () => ({ type: TMPFS_MAGIC }),
      }),
    ).toBe(true)

    expect(
      ToolSpool.isLinuxTmpfs("/tmp", {
        platform: "linux",
        statfs: () => ({ type: EXT4_MAGIC }),
      }),
    ).toBe(false)

    expect(
      ToolSpool.resolveRoot({
        platform: "linux",
        tmpdir: "/tmp",
        cacheDir: "/var/cache/chimera",
        uid: 1000,
        statfs: () => ({ type: TMPFS_MAGIC }),
      }),
    ).toBe(path.join("/var/cache/chimera", "tool-results"))

    expect(
      ToolSpool.resolveRoot({
        platform: "linux",
        tmpdir: "/tmp",
        cacheDir: "/var/cache/chimera",
        uid: 1000,
        statfs: () => ({ type: EXT4_MAGIC }),
      }),
    ).toBe(path.join("/tmp", "chimera-1000", "tool-results"))

    expect(
      ToolSpool.resolveRoot({
        platform: "darwin",
        tmpdir: "/tmp",
        cacheDir: "/var/cache/chimera",
        uid: 501,
      }),
    ).toBe(path.join("/tmp", "chimera-501", "tool-results"))
  })

  it.instance(
    "spools large outputs and attachments off-table, hydrates seamlessly, degrades when expired, and cleans on prune/remove",
    () =>
      Effect.gen(function* () {
        const project = yield* TestInstance
        const spoolDir = yield* Effect.acquireRelease(
          Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "chimera-spool-test-"))),
          (dir) => Effect.sync(() => fs.rmSync(dir, { recursive: true, force: true })),
        )
        process.env.CHIMERA_TOOL_SPOOL_DIR = spoolDir

        const sessions = yield* Session.Service
        const compaction = yield* SessionCompaction.Service

        const session = yield* sessions.create({})
        const userMsg = yield* sessions.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          sessionID: session.id,
          time: { created: Date.now() },
          agent: "build",
          model: ref,
        })
        const assistantMsg = yield* sessions.updateMessage({
          id: MessageID.ascending(),
          role: "assistant",
          sessionID: session.id,
          parentID: userMsg.id,
          modelID: ref.modelID,
          providerID: ref.providerID,
          mode: "build",
          agent: "build",
          path: { cwd: project.directory, root: project.directory },
          cost: 0,
          tokens: { input: 100, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: Date.now(), completed: Date.now() },
        })

        // 1. Short output (<= DB_INLINE_MAX_BYTES) stays inline with 0 temp files.
        const shortPartID = PartID.ascending()
        const shortOutput = "short inline output"
        yield* sessions.updatePart({
          id: shortPartID,
          sessionID: session.id,
          messageID: assistantMsg.id,
          type: "tool",
          callID: "call_short",
          tool: "read",
          state: {
            status: "completed",
            input: { filePath: "a.ts" },
            output: shortOutput,
            title: "read a.ts",
            metadata: {},
            time: { start: 1, end: 2 },
          },
        })
        expect(fs.existsSync(ToolSpool.partOutputPath(session.id, shortPartID))).toBe(false)

        // 2. Large bash output (> DB_INLINE_MAX_BYTES) + inline data attachment (> ATTACHMENT_INLINE_MAX_BYTES)
        // spool to disk, keep PartTable compact, strip duplicate metadata.output, and hydrate back intact.
        const largePartID = PartID.ascending()
        const largeOutput = "line-item-0123456789\n".repeat(900)
        expect(Buffer.byteLength(largeOutput, "utf8")).toBeGreaterThan(DB_INLINE_MAX_BYTES)
        const largeDataUrl = `data:text/plain;base64,${"A".repeat(ATTACHMENT_INLINE_MAX_BYTES + 512)}`

        yield* sessions.updatePart({
          id: largePartID,
          sessionID: session.id,
          messageID: assistantMsg.id,
          type: "tool",
          callID: "call_large",
          tool: "bash",
          state: {
            status: "completed",
            input: { command: "echo big" },
            output: largeOutput,
            title: "echo big",
            metadata: { output: largeOutput, exit: 0 },
            time: { start: 10, end: 20 },
            attachments: [
              {
                id: PartID.ascending(),
                sessionID: session.id,
                messageID: assistantMsg.id,
                type: "file",
                mime: "text/plain",
                url: largeDataUrl,
              },
            ],
          },
        })

        const spoolOutFile = ToolSpool.partOutputPath(session.id, largePartID)
        const spoolAttFile = ToolSpool.partAttachmentPath(session.id, largePartID, 0)
        expect(fs.existsSync(spoolOutFile)).toBe(true)
        expect(fs.existsSync(spoolAttFile)).toBe(true)

        const rawRow = Database.use((db) => db.select().from(PartTable).where(eq(PartTable.id, largePartID)).get())
        expect(rawRow).toBeDefined()
        expect(Buffer.byteLength(JSON.stringify(rawRow!.data), "utf8")).toBeLessThan(DB_INLINE_MAX_BYTES)
        const rawState = (
          rawRow!.data as unknown as {
            state: { output: string; metadata?: Record<string, unknown>; attachments?: Array<{ url: string }> }
          }
        ).state
        expect(ToolSpool.isPersistedOutput(rawState.output)).toBe(true)
        expect(rawState.metadata?.output).toBeUndefined()
        expect(ToolSpool.isSpooledAttachmentUrl(rawState.attachments?.[0]?.url ?? "")).toBe(true)

        // Hydrated reads restore full output, restored bash metadata.output, and full data URL.
        const gotPart = yield* sessions.getPart({ sessionID: session.id, messageID: assistantMsg.id, partID: largePartID })
        expect(gotPart?.type).toBe("tool")
        if (gotPart?.type === "tool" && gotPart.state.status === "completed") {
          expect(gotPart.state.output).toBe(largeOutput)
          expect(gotPart.state.metadata?.output).toBe(largeOutput)
          expect(gotPart.state.attachments?.[0]?.url).toBe(largeDataUrl)
        }

        const listedParts = MessageV2.parts(assistantMsg.id)
        const hydratedListed = listedParts.find((p) => p.id === largePartID)
        expect(hydratedListed?.type).toBe("tool")
        if (hydratedListed?.type === "tool" && hydratedListed.state.status === "completed") {
          expect(hydratedListed.state.output).toBe(largeOutput)
        }

        // 3. LiveToolParts overlays in-memory running tool metadata without DB writes.
        const livePartID = PartID.ascending()
        yield* sessions.updatePart({
          id: livePartID,
          sessionID: session.id,
          messageID: assistantMsg.id,
          type: "tool",
          callID: "call_live",
          tool: "bash",
          state: {
            status: "running",
            input: { command: "tail -f" },
            title: "tail -f",
            metadata: { output: "initial" },
            time: { start: 100 },
          },
        })
        LiveToolParts.set({
          id: livePartID,
          sessionID: session.id,
          messageID: assistantMsg.id,
          type: "tool",
          callID: "call_live",
          tool: "bash",
          state: {
            status: "running",
            input: { command: "tail -f" },
            title: "tail -f",
            metadata: { output: "streamed in memory" },
            time: { start: 100 },
          },
        })
        const rawLive = Database.use((db) => db.select().from(PartTable).where(eq(PartTable.id, livePartID)).get())
        expect((rawLive?.data as { state?: { metadata?: { output?: string } } })?.state?.metadata?.output).toBe("initial")
        const overlaid = yield* sessions.getPart({ sessionID: session.id, messageID: assistantMsg.id, partID: livePartID })
        expect((overlaid as MessageV2.ToolPart).state.status).toBe("running")
        expect(((overlaid as MessageV2.ToolPart).state as MessageV2.ToolStateRunning).metadata?.output).toBe("streamed in memory")
        LiveToolParts.remove(session.id, livePartID)

        // 4. Deleting the spool file degrades gracefully to the <persisted-output> preview.
        fs.rmSync(spoolOutFile, { force: true })
        fs.rmSync(spoolAttFile, { force: true })
        const degraded = yield* sessions.getPart({ sessionID: session.id, messageID: assistantMsg.id, partID: largePartID })
        if (degraded?.type === "tool" && degraded.state.status === "completed") {
          expect(ToolSpool.isPersistedOutput(degraded.state.output)).toBe(true)
          expect(degraded.state.attachments ?? []).toHaveLength(0)
        }

        // 5. Re-create spool file and test SessionCompaction.prune physical clear + unlink, then Session.remove.
        const pruneTargetID = PartID.ascending()
        const hugeForPrune = "prune-token-payload-segment\n".repeat(10_000)
        yield* sessions.updatePart({
          id: pruneTargetID,
          sessionID: session.id,
          messageID: assistantMsg.id,
          type: "tool",
          callID: "call_prune",
          tool: "read",
          state: {
            status: "completed",
            input: { filePath: "huge.ts" },
            output: hugeForPrune,
            title: "read huge.ts",
            metadata: {},
            time: { start: 30, end: 40 },
          },
        })
        // Add three later user+assistant turns so PRUNE_PROTECT threshold triggers on pruneTargetID.
        for (let turn = 0; turn < 3; turn++) {
          const u = yield* sessions.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: session.id,
            time: { created: Date.now() },
            agent: "build",
            model: ref,
          })
          const a = yield* sessions.updateMessage({
            id: MessageID.ascending(),
            role: "assistant",
            sessionID: session.id,
            parentID: u.id,
            modelID: ref.modelID,
            providerID: ref.providerID,
            mode: "build",
            agent: "build",
            path: { cwd: project.directory, root: project.directory },
            cost: 0,
            tokens: { input: 100, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: Date.now(), completed: Date.now() },
          })
          yield* sessions.updatePart({
            id: PartID.ascending(),
            sessionID: session.id,
            messageID: a.id,
            type: "tool",
            callID: `call_recent_${turn}`,
            tool: "read",
            state: {
              status: "completed",
              input: { filePath: `recent_${turn}.ts` },
              output: "recent-protect-padding\n".repeat(4500),
              title: `read recent_${turn}.ts`,
              metadata: {},
              time: { start: 50 + turn, end: 60 + turn },
            },
          })
        }

        expect(fs.existsSync(ToolSpool.partOutputPath(session.id, pruneTargetID))).toBe(true)
        yield* compaction.prune({ sessionID: session.id })
        expect(fs.existsSync(ToolSpool.partOutputPath(session.id, pruneTargetID))).toBe(false)
        const prunedRow = Database.use((db) => db.select().from(PartTable).where(eq(PartTable.id, pruneTargetID)).get())
        expect((prunedRow?.data as { state?: { output?: string } })?.state?.output).toBe(MessageV2.CLEARED_TOOL_OUTPUT)

        // Session.remove deletes the entire session spool directory.
        expect(fs.existsSync(ToolSpool.sessionDir(session.id))).toBe(true)
        yield* sessions.remove(session.id)
        expect(fs.existsSync(ToolSpool.sessionDir(session.id))).toBe(false)
      }),
    { git: true, config: { compaction: { prune: true } } },
  )
})
