// Reader DB-backed dual-arm parity oracle (W3 stage2).
//
// Per CONTRACT-reader.md §3, each authoritative `cases/<id>.json` seed is
// materialized into two PHYSICALLY ISOLATED databases:
//   - TS arm: the live `MessageV2` readers over the test preload's in-memory
//     DB (`OPENCODE_DB=:memory:`), forced onto the pure TS reference path with
//     `CHIMERA_SESSION_DATA_READER=0`.
//   - Rust arm: a `bun:sqlite` `rust.db` copy of the same row set, loaded
//     through the staged `.node` (`history_rebuild` -> `reader_page` /
//     `reader_parts` / `reader_parts_tail` / `reader_media_blob`).
// Neither arm shares a mutable file: the TS arm may run reconcile writes on its
// own :memory: copy, and the Rust arm reads an independent on-disk copy.
//
// Reconciliation follows the schedule-core precedent: canon(TS) == canon(Rust)
// == the checked-in golden, with canon = recursively sorted object keys,
// preserved array order, JS number normalization. Each query is reconciled
// individually and failures report the first divergent byte (diff_report).
//
// Deferred stage1 queries (`expected: null`, `expected_source:
// "stage2_dual_arm"`) are covered by deterministic post-processing transforms:
//   - media=omit: Rust output == transform(TS full) with placeholder slots and
//     a MediaOmission sidecar (CONTRACT §2.4).
//   - prune_compacted=true: Rust output == prune transform(TS full) using the
//     CLEARED_TOOL_OUTPUT rule (CONTRACT §2.6).
//
// Hard gate: SESSION_DATA_READER_RUST_EXPECT=1 turns a missing native driver
// into a hard failure instead of a skip (CONTRACT §3.5). The Rust arm's
// canonical output is written to fixtures/reader/out/ (gitignored).
// The suite stages chimera-session-data/target/{release,debug} as the shared
// loader path at module scope (data-plane.test.ts pattern), so the native arm
// actually runs instead of skipping under the default ts engine; with no
// build it skips.
//
// Run from packages/chimera:
//   SESSION_DATA_READER_RUST_EXPECT=1 bun test --timeout 30000 test/session/reader-parity.test.ts

import { afterAll, describe, expect, test } from "bun:test"
import { Database as BunDatabase } from "bun:sqlite"
import { Cause, Effect, Exit } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { MessageID, SessionID } from "../../src/contracts/session-ids"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionDataPlane } from "../../src/session/data-plane"
import { Database } from "../../src/storage/db"
import { resetSessionAddonForTests } from "../../src/storage/session-addon"
import { ProjectTable } from "../../src/project/project.sql"
import { MessageTable, PartTable, SessionTable } from "../../src/storage/tables/session.sql"
import { cases, type FixtureQuery, type FixtureSeed } from "./reader-fixtures"
import { resetDatabase } from "../fixture/db"

const fixturesDir = path.join(import.meta.dirname, "../../../../chimera-session-data/fixtures/reader")
const casesDir = path.join(fixturesDir, "cases")
const outDir = path.join(fixturesDir, "out")

const CLEARED_TOOL_OUTPUT = "[Old tool result content cleared]"

// ---------------------------------------------------------------------------
// canon (mirrors crates/chimera-schedule-core/src/json.rs canon_string:
// recursively sorted keys, preserved array order, JS-normalized numbers).
// Object keys in this corpus are ASCII, so JS's default UTF-16 sort matches the
// Rust `utf16_compare` key ordering.
// ---------------------------------------------------------------------------
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, sortKeys(item)]),
    )
  }
  return value
}

const canon = (value: unknown) => JSON.stringify(sortKeys(value))

/** None = parity; Some = first-divergence report (mirrors parity.rs). */
function diffReport(computed: unknown, expected: unknown): string | undefined {
  const a = canon(computed)
  const b = canon(expected)
  if (a === b) return
  const pos = firstDiff(a, b)
  const window = (s: string) => {
    const start = Math.max(0, pos - 60)
    const end = Math.min(s.length, pos + 60)
    return s.slice(start, end)
  }
  return `first divergence at byte ${pos}\n  actual:   …${window(a)}…\n  expected: …${window(b)}…\n  actual len ${a.length} vs expected len ${b.length}`
}

function firstDiff(a: string, b: string) {
  const max = Math.min(a.length, b.length)
  for (let i = 0; i < max; i++) if (a[i] !== b[i]) return i
  return max
}

function expectCanon(actual: unknown, expected: unknown, label: string) {
  const diff = diffReport(actual, expected)
  if (diff) throw new Error(`${label}: ${diff}`)
}

// ---------------------------------------------------------------------------
// fixture loading
// ---------------------------------------------------------------------------
type CaseQuery = FixtureQuery & {
  expected?: unknown
  deferred?: boolean
  expected_source?: string
}

type CaseJson = {
  id: string
  description: string
  golden_order: string
  seed: FixtureSeed
  queries: CaseQuery[]
  golden: MessageV2.WithParts[] | null
  golden_error?: { name: string; message: string }
  notes?: string[]
}

function loadCase(id: string): CaseJson {
  return JSON.parse(fs.readFileSync(path.join(casesDir, `${id}.json`), "utf8")) as CaseJson
}

const caseFiles = cases.map((item) => loadCase(item.id))

// ---------------------------------------------------------------------------
// TS reference arm (pure TS, in-memory DB)
// ---------------------------------------------------------------------------
async function seedTsDatabase(seed: FixtureSeed) {
  await resetDatabase()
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

function errShape(error: unknown) {
  if (error instanceof Error) return { name: error.name, message: error.message }
  return { name: "UnknownError", message: String(error) }
}

function stopPredicate(query: Extract<FixtureQuery, { kind: "tail" }>) {
  if (query.stopMode === "id-eq") return (message: MessageV2.WithParts) => message.info.id === query.stopMessageID
  return (message: MessageV2.WithParts) => message.info.id <= query.stopMessageID
}

function compactionScan(sessionID: SessionID, remoteCompaction?: "encoded" | "text") {
  const exit = Effect.runSync(
    Effect.exit(MessageV2.scanCompactedEffect(sessionID, remoteCompaction ? { remoteCompaction } : undefined)),
  )
  if (Exit.isSuccess(exit))
    return {
      messages: exit.value.messages,
      raw: exit.value.raw,
      hasRemoteCompaction: exit.value.hasRemoteCompaction,
    }
  return { error: errShape(Cause.squash(exit.cause)) }
}

/** The pure-TS reference result. `page`/`parts` ignore prune/media options,
 * so a deferred query yields the FULL reference the transforms operate on. */
function tsRunQuery(sessionID: SessionID, query: FixtureQuery): unknown {
  try {
    switch (query.kind) {
      case "page": {
        const before = query.before
          ? MessageV2.cursor.encode({ id: MessageID.make(query.before.id), time: query.before.time })
          : undefined
        const result = MessageV2.page({ sessionID, limit: query.limit, before })
        return {
          items: result.items,
          more: result.more,
          cursor: result.cursor ?? null,
          next: result.cursor ? MessageV2.cursor.decode(result.cursor) : null,
        }
      }
      case "parts":
        return { parts: MessageV2.parts(MessageID.make(query.messageID)) }
      case "partsTail":
        return { parts: MessageV2.partsTail(MessageID.make(query.messageID), query.limit) }
      case "recent":
        return { items: MessageV2.recent({ sessionID, limit: query.limit }) }
      case "stream":
        return { items: Array.from(MessageV2.stream(sessionID)) }
      case "tail":
        return { items: MessageV2.tail({ sessionID, stop: stopPredicate(query) }) }
      case "compaction":
        return compactionScan(sessionID, query.remoteCompaction)
    }
  } catch (error) {
    return { error: errShape(error) }
  }
}

function tsGolden(sessionID: SessionID): { golden: MessageV2.WithParts[] | null; error?: { name: string; message: string } } {
  try {
    return { golden: Array.from(MessageV2.stream(sessionID)) }
  } catch (error) {
    return { golden: null, error: errShape(error) }
  }
}

// ---------------------------------------------------------------------------
// Rust arm (independent on-disk rust.db via the staged .node)
// ---------------------------------------------------------------------------
let rustDbCounter = 0

function rustDbPath(caseID: string) {
  return path.join(
    os.tmpdir(),
    `chimera-reader-parity-${process.pid}-${caseID.replace(/[^a-z0-9_-]/gi, "_")}-${rustDbCounter++}.db`,
  )
}

function seedRustDatabase(dbPath: string, seed: FixtureSeed) {
  const db = new BunDatabase(dbPath, { create: true })
  try {
    db.exec(
      `CREATE TABLE session (id TEXT PRIMARY KEY);
       CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
       CREATE TABLE part (id TEXT, session_id TEXT, message_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);`,
    )
    if (!seed.session) return
    db.prepare("INSERT INTO session (id) VALUES (?)").run(seed.session.id)
    const insertMessage = db.prepare(
      "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)",
    )
    for (const message of seed.messages)
      insertMessage.run(
        message.id,
        seed.session.id,
        message.time_created,
        message.time_updated,
        JSON.stringify(message.data),
      )
    const insertPart = db.prepare(
      "INSERT INTO part (id, session_id, message_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)",
    )
    for (const part of seed.parts)
      insertPart.run(
        part.id,
        seed.session.id,
        part.message_id,
        part.time_created,
        part.time_updated,
        JSON.stringify(part.data),
      )
  } finally {
    db.close()
  }
}

class NativeNotFoundError extends Error {
  constructor() {
    super("NotFoundError")
    this.name = "NotFoundError"
  }
}

function nativePageResult(
  dbPath: string,
  sessionID: string,
  query: Extract<FixtureQuery, { kind: "page" }>,
): { result: unknown; media: SessionDataPlane.ReaderMediaOmission[] } {
  const page = SessionDataPlane.readNativePage(dbPath, sessionID, {
    limit: query.limit,
    before: query.before,
    pruneCompacted: query.prune_compacted ?? false,
    media: query.media ?? "full",
    probeSession: query.probe_session ?? true,
    hydrateBatch: query.hydrate_batch,
  })
  if (!page) throw new Error("native reader_page returned no result")
  if (page.items.length === 0 && page.sessionExists === false) throw new NativeNotFoundError()
  const cursor =
    page.more && page.next
      ? MessageV2.cursor.encode({ id: MessageID.make(page.next.id), time: page.next.time })
      : null
  return {
    result: {
      items: page.items,
      more: page.more,
      cursor,
      next: page.more && page.next ? page.next : null,
    },
    media: page.media,
  }
}

/** format:json arm (CONTRACT-reader.md §2.7): raw-passthrough for full media,
 * serde fallback for omit/prune. Parses the single JSON string into items. */
function nativePageJsonResult(
  dbPath: string,
  sessionID: string,
  query: Extract<FixtureQuery, { kind: "page" }>,
): RustArmResult | undefined {
  const page = SessionDataPlane.readNativePageJson(dbPath, sessionID, {
    limit: query.limit,
    before: query.before,
    pruneCompacted: query.prune_compacted ?? false,
    media: query.media ?? "full",
    probeSession: query.probe_session ?? true,
    hydrateBatch: query.hydrate_batch,
  })
  if (!page) return undefined
  const items = JSON.parse(page.json) as unknown[]
  if (items.length === 0 && page.sessionExists === false) throw new NativeNotFoundError()
  const cursor =
    page.more && page.next
      ? MessageV2.cursor.encode({ id: MessageID.make(page.next.id), time: page.next.time })
      : null
  return {
    result: {
      items,
      more: page.more,
      cursor,
      next: page.more && page.next ? page.next : null,
    },
    media: page.media,
  }
}

function nativePartsResult(
  dbPath: string,
  sessionID: string,
  query: Extract<FixtureQuery, { kind: "parts" | "partsTail" }>,
): { result: unknown; media: SessionDataPlane.ReaderMediaOmission[] } {
  const result =
    query.kind === "parts"
      ? SessionDataPlane.readNativeParts(dbPath, sessionID, query.messageID, query.media)
      : SessionDataPlane.readNativePartsTail(dbPath, sessionID, query.messageID, query.limit, query.media)
  if (!result) throw new Error("native reader parts returned no result")
  return { result: { parts: result.parts }, media: result.media }
}

/** Compose stream from native pages exactly like the TS wrapper: page 50,
 * newest-first within each page, ascending pages older-first. */
function nativeStream(dbPath: string, sessionID: string): MessageV2.WithParts[] {
  const items: MessageV2.WithParts[] = []
  let before: { id: string; time: number } | undefined
  for (;;) {
    const page = SessionDataPlane.readNativePage(dbPath, sessionID, {
      limit: 50,
      before,
      pruneCompacted: false,
      media: "full",
      probeSession: before === undefined,
    })
    if (!page) throw new Error("native reader_page returned no result")
    if (page.items.length === 0) {
      if (page.sessionExists === false) throw new NativeNotFoundError()
      break
    }
    for (let i = page.items.length - 1; i >= 0; i--) items.push(page.items[i] as unknown as MessageV2.WithParts)
    if (!page.more || !page.next) break
    before = { id: page.next.id, time: page.next.time }
  }
  return items
}

function nativeRecent(dbPath: string, sessionID: string, limit: number): MessageV2.WithParts[] {
  const page = SessionDataPlane.readNativePage(dbPath, sessionID, {
    limit,
    pruneCompacted: false,
    media: "full",
    probeSession: true,
  })
  if (!page) throw new Error("native reader_page returned no result")
  if (page.items.length === 0 && page.sessionExists === false) throw new NativeNotFoundError()
  return page.items as unknown as MessageV2.WithParts[]
}

function nativeTail(
  dbPath: string,
  sessionID: string,
  query: Extract<FixtureQuery, { kind: "tail" }>,
): MessageV2.WithParts[] {
  const collected: MessageV2.WithParts[] = []
  let before: { id: string; time: number } | undefined
  for (;;) {
    const page = SessionDataPlane.readNativePage(dbPath, sessionID, {
      limit: 50,
      before,
      pruneCompacted: false,
      media: "full",
      probeSession: before === undefined,
    })
    if (!page) throw new Error("native reader_page returned no result")
    if (page.items.length === 0) {
      if (page.sessionExists === false) throw new NativeNotFoundError()
      break
    }
    for (let i = page.items.length - 1; i >= 0; i--) {
      const message = page.items[i] as unknown as MessageV2.WithParts
      collected.push(message)
      if (stopPredicate(query)(message)) return collected.reverse()
    }
    if (!page.more || !page.next) break
    before = { id: page.next.id, time: page.next.time }
  }
  return collected.reverse()
}

async function nativeCompaction(
  dbPath: string,
  sessionID: string,
  sessionMissing: boolean,
  query: Extract<FixtureQuery, { kind: "compaction" }>,
): Promise<unknown> {
  // The compaction view is the pre-existing reader face; a missing session maps
  // to NotFound in the TS wrapper, so mirror that boundary here.
  if (sessionMissing) throw new NativeNotFoundError()
  const view = await SessionDataPlane.readNativeCompaction(dbPath, sessionID, query.remoteCompaction === "text" ? "text" : "local")
  if (!view) throw new Error("native compaction view returned no result")
  return { messages: JSON.parse(view.json), hasRemoteCompaction: view.hasRemoteCompaction }
}

type RustArmResult = { result: unknown; media: SessionDataPlane.ReaderMediaOmission[] }

async function rustRunQuery(
  dbPath: string,
  sessionID: string,
  sessionMissing: boolean,
  query: FixtureQuery,
): Promise<RustArmResult> {
  try {
    switch (query.kind) {
      case "page":
        return nativePageResult(dbPath, sessionID, query)
      case "parts":
      case "partsTail":
        return nativePartsResult(dbPath, sessionID, query)
      case "recent":
        return { result: { items: nativeRecent(dbPath, sessionID, query.limit) }, media: [] }
      case "stream":
        return { result: { items: nativeStream(dbPath, sessionID) }, media: [] }
      case "tail":
        return { result: { items: nativeTail(dbPath, sessionID, query) }, media: [] }
      case "compaction":
        return { result: await nativeCompaction(dbPath, sessionID, sessionMissing, query), media: [] }
    }
  } catch (error) {
    return { result: { error: errShape(error) }, media: [] }
  }
}

/** format:json arm wrapper: NotFound maps to an error result like the object
 * arm; a missing face is only fatal under the EXPECT gate. */
async function rustJsonQuery(
  dbPath: string,
  sessionID: string,
  query: Extract<FixtureQuery, { kind: "page" }>,
): Promise<RustArmResult | undefined> {
  try {
    const result = nativePageJsonResult(dbPath, sessionID, query)
    if (result) return result
    if (expectNative) throw new Error("reader.page-json.v1 face missing")
    return undefined
  } catch (error) {
    if (error instanceof NativeNotFoundError) return { result: { error: errShape(error) }, media: [] }
    throw error
  }
}

type RustArm = {
  results: RustArmResult[]
  jsonResults: (RustArmResult | undefined)[]
  golden: MessageV2.WithParts[] | null
  goldenError?: { name: string; message: string }
}

async function buildRustArm(fixture: CaseJson): Promise<RustArm> {
  const dbPath = rustDbPath(fixture.id)
  seedRustDatabase(dbPath, fixture.seed)
  const sessionID = SessionID.make(fixture.seed.session?.id ?? "ses_test_missing")
  SessionDataPlane.resetNativeHistoriesForTests()
  try {
    const handle = await SessionDataPlane.warmNativeHistory(dbPath, sessionID)
    if (handle === undefined) throw new Error("native history rebuild failed")
    const results: RustArmResult[] = []
    const jsonResults: (RustArmResult | undefined)[] = []
    for (const query of fixture.queries) {
      results.push(await rustRunQuery(dbPath, sessionID, fixture.seed.session === null, query))
      jsonResults.push(query.kind === "page" ? await rustJsonQuery(dbPath, sessionID, query) : undefined)
    }
    let golden: MessageV2.WithParts[] | null = null
    let goldenError: { name: string; message: string } | undefined
    try {
      golden = nativeStream(dbPath, sessionID)
    } catch (error) {
      goldenError = errShape(error)
    }
    return { results, jsonResults, golden, ...(goldenError ? { goldenError } : {}) }
  } finally {
    SessionDataPlane.resetNativeHistoriesForTests()
    fs.rmSync(dbPath, { force: true })
    fs.rmSync(`${dbPath}-wal`, { force: true })
    fs.rmSync(`${dbPath}-shm`, { force: true })
  }
}

// ---------------------------------------------------------------------------
// deterministic post-processing transforms (CONTRACT §2.4/§2.6)
// ---------------------------------------------------------------------------
type Sidecar = {
  partId: string
  attachmentIndex?: number
  mime: string
  bytes: number
  filename?: string
}

function dataUrlMime(url: string): string | undefined {
  if (!url.startsWith("data:")) return
  const rest = url.slice("data:".length)
  const semicolon = rest.indexOf(";")
  const comma = rest.indexOf(",")
  const end = semicolon === -1 ? comma : comma === -1 ? semicolon : Math.min(semicolon, comma)
  const mime = end === -1 ? rest : rest.slice(0, end)
  return mime.length > 0 ? mime : undefined
}

function omitPart(part: Record<string, unknown>, omissions: Sidecar[]) {
  if (part.type === "file" && typeof part.url === "string" && part.url.startsWith("data:")) {
    const url = part.url
    const mime = (typeof part.mime === "string" ? part.mime : undefined) ?? dataUrlMime(url) ?? ""
    const entry: Sidecar = { partId: String(part.id), mime, bytes: Buffer.byteLength(url, "utf8") }
    if (typeof part.filename === "string") entry.filename = part.filename
    omissions.push(entry)
    part.url = `chimera-media://omitted/${part.id}/self`
  }
  if (part.type !== "tool") return
  const state = part.state as Record<string, unknown> | undefined
  if (!state || state.status !== "completed" || !Array.isArray(state.attachments)) return
  state.attachments.forEach((attachment: Record<string, unknown>, index: number) => {
    const url = attachment?.url
    if (typeof url !== "string" || !url.startsWith("data:")) return
    const mime = (typeof attachment.mime === "string" ? attachment.mime : undefined) ?? dataUrlMime(url) ?? ""
    const entry: Sidecar = {
      partId: String(part.id),
      attachmentIndex: index,
      mime,
      bytes: Buffer.byteLength(url, "utf8"),
    }
    if (typeof attachment.filename === "string") entry.filename = attachment.filename
    omissions.push(entry)
    attachment.url = `chimera-media://omitted/${part.id}/${index}`
  })
}

function omitItems(items: unknown[]) {
  const cloned = structuredClone(items) as Array<{ parts: Array<Record<string, unknown>> }>
  const omissions: Sidecar[] = []
  for (const item of cloned) for (const part of item.parts) omitPart(part, omissions)
  return { items: cloned, media: sortSidecar(omissions) }
}

function omitParts(parts: unknown[]) {
  const cloned = structuredClone(parts) as Array<Record<string, unknown>>
  const omissions: Sidecar[] = []
  for (const part of cloned) omitPart(part, omissions)
  return { parts: cloned, media: sortSidecar(omissions) }
}

function pruneItems(items: unknown[]) {
  const cloned = structuredClone(items) as Array<{ parts: Array<Record<string, unknown>> }>
  for (const item of cloned)
    for (const part of item.parts) {
      if (part.type !== "tool") continue
      const state = part.state as Record<string, unknown> | undefined
      const time = state?.time as Record<string, unknown> | undefined
      if (!state || time?.compacted == null) continue
      state.output = CLEARED_TOOL_OUTPUT
      delete state.attachments
    }
  return cloned
}

function sortSidecar(media: Sidecar[]): Sidecar[] {
  return [...media].sort((a, b) => {
    const left = `${a.partId}#${a.attachmentIndex ?? "self"}`
    const right = `${b.partId}#${b.attachmentIndex ?? "self"}`
    return left < right ? -1 : left > right ? 1 : 0
  })
}

function normalizeSidecar(media: SessionDataPlane.ReaderMediaOmission[]): Sidecar[] {
  return sortSidecar(
    media.map((entry) => ({
      partId: entry.partId,
      ...(entry.attachmentIndex === undefined || entry.attachmentIndex === null
        ? {}
        : { attachmentIndex: entry.attachmentIndex }),
      mime: entry.mime,
      bytes: entry.bytes,
      ...(entry.filename === undefined || entry.filename === null ? {} : { filename: entry.filename }),
    })),
  )
}

// ---------------------------------------------------------------------------
// suite
// ---------------------------------------------------------------------------
// Stage a bridge-capable build as the shared loader path (the
// data-plane.test.ts pattern) so the native reader arm actually executes
// instead of the default ts engine silently skipping the dual-arm oracle.
// With no build the suite skips, exactly like the real-binary suites in
// db-bridge.test.ts.
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..", "..")
const savedAddonPath = process.env.CHIMERA_SESSION_DATA_PLANE_PATH
const savedAddonPlane = process.env.CHIMERA_SESSION_DATA_PLANE
const savedAddonBridge = process.env.CHIMERA_SQLITE_BRIDGE
const stagedAddonDir = (() => {
  const library = process.platform === "darwin" ? "dylib" : process.platform === "win32" ? "dll" : "so"
  const candidates = ["release", "debug"].map((profile) =>
    path.join(repoRoot, "chimera-session-data", "target", profile, `libchimera_session_data.${library}`),
  )
  const built = candidates.find((candidate) => fs.existsSync(candidate))
  if (!built) return undefined
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chimera-reader-parity-"))
  const staged = path.join(dir, "chimera-session-data.node")
  fs.copyFileSync(built, staged)
  process.env.CHIMERA_SESSION_DATA_PLANE_PATH = staged
  delete process.env.CHIMERA_SESSION_DATA_PLANE
  delete process.env.CHIMERA_SQLITE_BRIDGE
  resetSessionAddonForTests()
  // Drop any driver cached before this file staged the addon so the getters
  // re-resolve against the shared staged instance instead of an earlier one.
  SessionDataPlane.setReaderDriverForTests(undefined)
  SessionDataPlane.setHistoryDriverForTests(undefined)
  SessionDataPlane.setWriterDriverForTests(undefined)
  return dir
})()

const nativeAvailable = SessionDataPlane.getReaderDriver() !== null
const expectNative = process.env.SESSION_DATA_READER_RUST_EXPECT === "1"

afterAll(async () => {
  await resetDatabase()
  if (savedAddonPath === undefined) delete process.env.CHIMERA_SESSION_DATA_PLANE_PATH
  else process.env.CHIMERA_SESSION_DATA_PLANE_PATH = savedAddonPath
  if (savedAddonPlane === undefined) delete process.env.CHIMERA_SESSION_DATA_PLANE
  else process.env.CHIMERA_SESSION_DATA_PLANE = savedAddonPlane
  if (savedAddonBridge === undefined) delete process.env.CHIMERA_SQLITE_BRIDGE
  else process.env.CHIMERA_SQLITE_BRIDGE = savedAddonBridge
  // Never leave a driver bound to the staged temp-dir module for later files.
  SessionDataPlane.setReaderDriverForTests(undefined)
  SessionDataPlane.setHistoryDriverForTests(undefined)
  SessionDataPlane.setWriterDriverForTests(undefined)
  resetSessionAddonForTests()
  Database.close()
  if (stagedAddonDir) fs.rmSync(stagedAddonDir, { recursive: true, force: true })
})

if (expectNative && !nativeAvailable) {
  test("SESSION_DATA_READER_RUST_EXPECT=1 requires the native reader driver", () => {
    throw new Error(
      "SESSION_DATA_READER_RUST_EXPECT=1 but the staged chimera-session-data.node reader face was not found — " +
        "run the parity suite from packages/chimera so the ../../chimera-session-data/prebuilds candidate resolves, " +
        "or rebuild/stage the addon; refusing to silently skip the reader dual-arm oracle",
    )
  })
}

describe.skipIf(!nativeAvailable)("reader dual-arm parity", () => {
  for (const fixture of caseFiles) {
    test(`case ${fixture.id}`, async () => {
      const sessionID = SessionID.make(fixture.seed.session?.id ?? "ses_test_missing")

      // --- TS arm (pure TS reference over its own :memory: copy) ---
      await seedTsDatabase(fixture.seed)
      const previous = process.env.CHIMERA_SESSION_DATA_READER
      process.env.CHIMERA_SESSION_DATA_READER = "0"
      let tsResults: unknown[]
      let tsGoldenResult: { golden: MessageV2.WithParts[] | null; error?: { name: string; message: string } }
      try {
        tsResults = fixture.queries.map((query) => tsRunQuery(sessionID, query))
        tsGoldenResult = tsGolden(sessionID)
      } finally {
        if (previous === undefined) delete process.env.CHIMERA_SESSION_DATA_READER
        else process.env.CHIMERA_SESSION_DATA_READER = previous
      }

      // --- Rust arm (independent rust.db via the staged .node) ---
      const rust = await buildRustArm(fixture)

      // --- transcript golden (whole session via stream, newest-first) ---
      expect(fixture.golden_order).toBe("stream_newest_first")
      if (fixture.golden === null) {
        expect(tsGoldenResult.golden).toBeNull()
        expectCanon(tsGoldenResult.error, fixture.golden_error, `${fixture.id}: TS transcript error vs golden`)
        expect(rust.golden).toBeNull()
        expectCanon(rust.goldenError, fixture.golden_error, `${fixture.id}: Rust transcript error vs golden`)
      } else {
        expectCanon(tsGoldenResult.golden, fixture.golden, `${fixture.id}: TS transcript vs golden`)
        expectCanon(rust.golden, fixture.golden, `${fixture.id}: Rust transcript vs golden`)
        expectCanon(rust.golden, tsGoldenResult.golden, `${fixture.id}: Rust transcript vs TS`)
      }

      // --- per-query reconciliation ---
      fixture.queries.forEach((query, index) => {
        const label = `${fixture.id}: query[${index}] ${query.kind}${query.deferred ? " (deferred)" : ""}`
        const ts = tsResults[index]
        const rustResult = rust.results[index]
        // format:json arm (CONTRACT-reader.md §2.7): both raw-passthrough
        // (full,!prune) and serde fallback (omit/prune) must canon-equal the
        // object arm. A missing face is a hard failure under the EXPECT gate.
        if (query.kind === "page") {
          const jsonResult = rust.jsonResults[index]
          if (!jsonResult && expectNative) throw new Error(`${label}: reader.page-json.v1 face missing`)
          if (jsonResult) {
            expectCanon(jsonResult.result, rustResult.result, `${label} json vs object`)
            expectCanon(
              normalizeSidecar(jsonResult.media),
              normalizeSidecar(rustResult.media),
              `${label} json sidecar vs object`,
            )
          }
        }
        if (!query.deferred) {
          expectCanon(ts, query.expected, `${label} TS vs golden`)
          if (query.kind === "compaction") {
            // Rust compaction view is the pre-existing face: compare the message
            // list and remote flag; the `raw` scan prefix stays TS-owned.
            const expected = query.expected as { messages: unknown; hasRemoteCompaction: boolean }
            const actual = rustResult.result as { messages: unknown; hasRemoteCompaction: boolean }
            expectCanon(actual.messages, expected.messages, `${label} Rust messages vs golden`)
            expect(actual.hasRemoteCompaction).toBe(expected.hasRemoteCompaction)
            return
          }
          expectCanon(rustResult.result, query.expected, `${label} Rust vs golden`)
          expectCanon(rustResult.result, ts, `${label} Rust vs TS`)
          return
        }

        // Deferred stage1 query: reconcile Rust against a deterministic
        // transform of the FULL TS reference.
        if (query.kind === "page" && query.prune_compacted === true) {
          const full = ts as { items: unknown[]; more: boolean; cursor: string | null; next: unknown }
          const native = rustResult.result as { items: unknown[]; more: boolean; cursor: string | null; next: unknown }
          expectCanon(native.items, pruneItems(full.items), `${label} Rust prune vs transform(TS full)`)
          expect(native.more).toBe(full.more)
          expectCanon(native.next, full.next, `${label} Rust prune cursor vs TS`)
          return
        }

        const deferredMedia = "media" in query ? query.media : undefined
        if (deferredMedia === "omit") {
          if (query.kind === "page") {
            const full = ts as { items: unknown[]; more: boolean; cursor: string | null; next: unknown }
            const transformed = omitItems(full.items)
            const native = rustResult.result as { items: unknown[]; more: boolean; cursor: string | null; next: unknown }
            expectCanon(native.items, transformed.items, `${label} Rust omit items vs transform(TS full)`)
            expectCanon(normalizeSidecar(rustResult.media), transformed.media, `${label} Rust omit sidecar vs transform`)
            expect(native.more).toBe(full.more)
            expectCanon(native.next, full.next, `${label} Rust omit cursor vs TS`)
            return
          }
          if (query.kind === "parts" || query.kind === "partsTail") {
            const full = ts as { parts: unknown[] }
            const transformed = omitParts(full.parts)
            const native = rustResult.result as { parts: unknown[] }
            expectCanon(native.parts, transformed.parts, `${label} Rust omit parts vs transform(TS full)`)
            expectCanon(normalizeSidecar(rustResult.media), transformed.media, `${label} Rust omit sidecar vs transform`)
            return
          }
        }

        throw new Error(`${label}: no deferred reconciliation strategy`)
      })

      // --- Rust arm artifact (gitignored out/) ---
      fs.mkdirSync(outDir, { recursive: true })
      fs.writeFileSync(
        path.join(outDir, `${fixture.id}.json`),
        `${JSON.stringify(
          {
            id: fixture.id,
            golden: rust.golden,
            ...(rust.goldenError ? { golden_error: rust.goldenError } : {}),
            queries: fixture.queries.map((query, index) => ({
              kind: query.kind,
              ...(query.deferred ? { deferred: true } : {}),
              result: rust.results[index].result,
              media: rust.results[index].media,
            })),
          },
          null,
          2,
        )}\n`,
      )
    })
  }

  // -------------------------------------------------------------------------
  // negative cases: the harness must fail loudly (CONTRACT §3.4)
  // -------------------------------------------------------------------------
  test("negative: tampered part text reports a diff", async () => {
    const fixture = loadCase("unicode")
    const rust = await buildRustArm(fixture)
    const parts = rust.results[1].result as { parts: Array<{ text?: string }> }
    const tampered = structuredClone(parts)
    tampered.parts[0].text = "TAMPERED"
    expect(canon(tampered)).not.toBe(canon(parts))
  })

  test("negative: swapping parts inside one message reports a diff", async () => {
    const fixture = loadCase("unicode")
    const rust = await buildRustArm(fixture)
    const parts = rust.results[1].result as { parts: unknown[] }
    expect(parts.parts.length).toBeGreaterThan(1)
    const tampered = structuredClone(parts)
    ;[tampered.parts[0], tampered.parts[1]] = [tampered.parts[1], tampered.parts[0]]
    expect(canon(tampered)).not.toBe(canon(parts))
  })

  test("negative: swapping two page messages reports a diff", async () => {
    const fixture = loadCase("page-boundary-120")
    const rust = await buildRustArm(fixture)
    const page = rust.results[6].result as { items: unknown[] } // limit 51
    expect(page.items.length).toBeGreaterThan(1)
    const tampered = structuredClone(page)
    ;[tampered.items[0], tampered.items[1]] = [tampered.items[1], tampered.items[0]]
    expect(canon(tampered)).not.toBe(canon(page))
  })

  test("negative: a 1-ulp numeric change reports a diff", () => {
    const base = { info: { cost: 0.1 } }
    const tampered = { info: { cost: 0.10000000000000002 } }
    expect(canon(tampered)).not.toBe(canon(base))
  })

  test("negative: shifting a message time_created by 1 reports a diff", async () => {
    const fixture = loadCase("cross-page")
    const rust = await buildRustArm(fixture)
    const page = rust.results[0].result as { items: Array<{ info: { time: { created: number } } }> }
    const tampered = structuredClone(page)
    tampered.items[0].info.time.created += 1
    expect(canon(tampered)).not.toBe(canon(page))
  })

  test("negative: deleting a MediaOmission sidecar entry reports a diff", async () => {
    const fixture = loadCase("media-image")
    const rust = await buildRustArm(fixture)
    const omit = rust.results[2] // page media=omit
    expect(omit.media.length).toBeGreaterThan(0)
    const tampered = structuredClone(omit.media)
    tampered.pop()
    expect(canon(tampered)).not.toBe(canon(omit.media))
  })

  test("negative: changing a media placeholder slot reports a diff", async () => {
    const fixture = loadCase("media-image")
    const rust = await buildRustArm(fixture)
    const omit = rust.results[2].result as { items: Array<{ parts: Array<{ url?: string }> }> }
    const tampered = structuredClone(omit)
    const part = tampered.items.flatMap((item) => item.parts).find((item) => item.url?.startsWith("chimera-media://"))
    expect(part).toBeDefined()
    part!.url = part!.url!.replace(/\/(self|\d+)$/, "/99")
    expect(canon(tampered)).not.toBe(canon(omit))
  })

  test("canon self-check vector matches the Rust canon bytes", () => {
    // Rust `canon_string` pin: json.rs canon_normalizes_numbers_and_sorts_keys.
    const value = { b: 1.0, a: -0.0, c: [3, 1.5, 2] }
    expect(canon(value)).toBe('{"a":0,"b":1,"c":[3,1.5,2]}')
    // Key reordering is absorbed; array order is preserved.
    expect(canon({ a: 1, b: 2 })).toBe(canon({ b: 2, a: 1 }))
    expect(canon([1, 2])).not.toBe(canon([2, 1]))
  })
})