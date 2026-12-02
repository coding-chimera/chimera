// Reader DB-oracle fixture generator (W3 stage1).
//
// Run only with the generator switch set, from packages/chimera:
//   SESSION_DATA_READER_GEN=1 bun test --timeout 30000 test/session/reader-fixtures.gen.test.ts
//
// The generator materializes each `cases` seed into an isolated in-memory DB
// (the test preload pins OPENCODE_DB=:memory:, so Database.close() resets to a
// fresh migrated database between cases) and then calls the LIVE TS readers in
// src/session/message-v2.ts — page/parts/partsTail/stream/recent/tail and
// scanCompactedEffect. It never re-implements projection logic: whatever the
// reference reader returns is the golden.
//
// Determinism: seeds use fixed ids/timestamps and deterministic payloads, the
// assistant rows carry `time.completed` (so orphan reconciliation never stamps
// a wall-clock value), and the artifacts are written with a stable key order.

import { describe, expect } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { MessageID, SessionID } from "../../src/contracts/session-ids"
import { MessageV2 } from "../../src/session/message-v2"
import { Database } from "../../src/storage/db"
import { ProjectTable } from "../../src/project/project.sql"
import { MessageTable, PartTable, SessionTable } from "../../src/storage/tables/session.sql"
import { it } from "../lib/effect"
import {
  cases,
  largeToolOutput,
  perfCases,
  type FixtureCase,
  type FixtureQuery,
  type FixtureSeed,
  type PerfCase,
} from "./reader-fixtures"

const enabled = process.env.SESSION_DATA_READER_GEN === "1"
const suite = enabled ? describe : describe.skip

const outDir = path.join(import.meta.dirname, "../../../../chimera-session-data/fixtures/reader/cases")

type QueryResult = { expected: unknown; deferred?: boolean; expected_source?: string }

function errShape(error: unknown) {
  if (error instanceof Error) return { name: error.name, message: error.message }
  return { name: "UnknownError", message: String(error) }
}

function seedDatabase(seed: FixtureSeed) {
  Database.transaction((db) => {
    db.insert(ProjectTable)
      .values(seed.project as never)
      .run()
    if (!seed.session) return
    db.insert(SessionTable)
      .values(seed.session as never)
      .run()
    for (const message of seed.messages) {
      db.insert(MessageTable)
        .values({
          id: message.id,
          session_id: seed.session.id,
          time_created: message.time_created,
          time_updated: message.time_updated,
          data: message.data,
        } as never)
        .run()
    }
    for (const part of seed.parts) {
      db.insert(PartTable)
        .values({
          id: part.id,
          message_id: part.message_id,
          session_id: seed.session.id,
          time_created: part.time_created,
          time_updated: part.time_updated,
          data: part.data,
        } as never)
        .run()
    }
  })
}

function isDeferred(query: FixtureQuery) {
  if (query.kind === "page") return query.prune_compacted === true || query.media === "omit"
  if (query.kind === "parts" || query.kind === "partsTail") return query.media === "omit"
  return false
}

function stopPredicate(query: Extract<FixtureQuery, { kind: "tail" }>) {
  if (query.stopMode === "id-eq") return (message: MessageV2.WithParts) => message.info.id === query.stopMessageID
  return (message: MessageV2.WithParts) => message.info.id <= query.stopMessageID
}

function compactionScan(sessionID: SessionID, remoteCompaction?: "encoded" | "text") {
  const exit = Effect.runSync(
    Effect.exit(
      MessageV2.scanCompactedEffect(sessionID, remoteCompaction ? { remoteCompaction } : undefined),
    ),
  )
  if (Exit.isSuccess(exit)) {
    return {
      expected: {
        messages: exit.value.messages,
        raw: exit.value.raw,
        hasRemoteCompaction: exit.value.hasRemoteCompaction,
      },
    }
  }
  return { expected: { error: errShape(Cause.squash(exit.cause)) } }
}

function runQuery(sessionID: SessionID, query: FixtureQuery): QueryResult {
  if (isDeferred(query)) return { expected: null, deferred: true, expected_source: "stage2_dual_arm" }
  try {
    switch (query.kind) {
      case "page": {
        const before = query.before
          ? MessageV2.cursor.encode({ id: MessageID.make(query.before.id), time: query.before.time })
          : undefined
        const result = MessageV2.page({ sessionID, limit: query.limit, before })
        return {
          expected: {
            items: result.items,
            more: result.more,
            cursor: result.cursor ?? null,
            next: result.cursor ? MessageV2.cursor.decode(result.cursor) : null,
          },
        }
      }
      case "parts":
        return { expected: { parts: MessageV2.parts(MessageID.make(query.messageID)) } }
      case "partsTail":
        return {
          expected: { parts: MessageV2.partsTail(MessageID.make(query.messageID), query.limit) },
        }
      case "recent":
        return { expected: { items: MessageV2.recent({ sessionID, limit: query.limit }) } }
      case "stream":
        return { expected: { items: Array.from(MessageV2.stream(sessionID)) } }
      case "tail":
        return { expected: { items: MessageV2.tail({ sessionID, stop: stopPredicate(query) }) } }
      case "compaction":
        return compactionScan(sessionID, query.remoteCompaction)
    }
  } catch (error) {
    return { expected: { error: errShape(error) } }
  }
}

function materialize(fixture: FixtureCase) {
  // Reset the process-wide :memory: client so every case starts from a fresh
  // migrated DB (no rows bleed between seeds).
  Database.close()
  seedDatabase(fixture.seed)

  const sessionID = SessionID.make(fixture.seed.session?.id ?? "ses_test_missing")
  const queries = fixture.queries.map((query) => ({ query, result: runQuery(sessionID, query) }))

  let golden: MessageV2.WithParts[] | null = null
  let goldenError: ReturnType<typeof errShape> | null = null
  try {
    golden = Array.from(MessageV2.stream(sessionID))
  } catch (error) {
    goldenError = errShape(error)
  }

  return {
    id: fixture.id,
    description: fixture.description,
    // Shape frozen by CONTRACT-reader.md §3.1/§3.3. `golden` is the whole
    // session materialized through stream(), so its order is newest-first.
    golden_order: "stream_newest_first",
    seed: fixture.seed,
    queries: queries.map(({ query, result }) => ({ ...query, ...result })),
    golden,
    ...(goldenError ? { golden_error: goldenError } : {}),
    ...(fixture.notes ? { notes: fixture.notes } : {}),
  }
}

function perfManifest(perf: PerfCase) {
  const text = largeToolOutput(perf.bytes)
  return {
    id: perf.id,
    description: perf.description,
    golden: null,
    tool_output_bytes: Buffer.byteLength(text),
    tool_output_sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
    seed_recipe: { kind: "large-tool-output", builder: "largeToolOutput(bytes)", bytes: perf.bytes },
    note: perf.note,
  }
}

suite("reader fixture generator", () => {
  it.instance("writes deterministic reader cases", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => mkdir(outDir, { recursive: true }))

      for (const fixture of cases) {
        const artifact = yield* Effect.sync(() => materialize(fixture))
        yield* Effect.promise(() =>
          writeFile(path.join(outDir, `${fixture.id}.json`), `${JSON.stringify(artifact, null, 2)}\n`),
        )
      }

      for (const perf of perfCases) {
        const artifact = yield* Effect.sync(() => perfManifest(perf))
        yield* Effect.promise(() =>
          writeFile(path.join(outDir, `${perf.id}.json`), `${JSON.stringify(artifact, null, 2)}\n`),
        )
      }

      expect(cases.length).toBeGreaterThan(0)
    }),
  )
})