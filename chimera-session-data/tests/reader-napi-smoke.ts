#!/usr/bin/env bun
// Staged-addon smoke for the generic session reader faces (W3).
//
// Loads the already-staged prebuilt `chimera-session-data.node` directly (no
// cargo build, no TS src import), seeds an isolated `rust.db` from the
// authoritative `fixtures/reader/cases/*.json` seeds, and asserts:
//   1. `contractInfo()` reports abiMajor=1 plus reader.page.v1/parts.v1/media.v1.
//   2. The napi OBJECT return equals the checked-in golden canon byte-for-byte
//      for every non-deferred page/parts/partsTail query and for the whole
//      newest-first transcript (CONTRACT-reader.md §2.3/§3.2).
//   3. The media omit face returns placeholders + a sidecar (CONTRACT §2.4).
//
// Run from the repo root or anywhere:
//   bun chimera-session-data/tests/reader-napi-smoke.ts
//
// Exit code 0 = all green; 1 = any divergence (printed with a first-diff report).

import { Database as BunDatabase } from "bun:sqlite"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"

const here = import.meta.dirname
const addonPath = path.join(here, "..", "prebuilds", `${process.platform}-${process.arch}`, "chimera-session-data.node")
const casesDir = path.join(here, "..", "fixtures", "reader", "cases")

if (!fs.existsSync(addonPath)) {
  console.error(`reader-napi-smoke: staged addon missing at ${addonPath}`)
  process.exit(1)
}

const native = createRequire(import.meta.url)(addonPath) as {
  contractInfo(): { abiMajor: number; abiMinor: number; capabilities: string[] }
  historyRebuild(sessionID: string, dbPath: string): Promise<number>
  historyDrop(handle: number): boolean
  readerPage(handle: number, options: Record<string, unknown>): NativePage
  readerParts(handle: number, messageID: string, media?: string): NativeParts
  readerPartsTail(handle: number, messageID: string, limit: number, media?: string): NativeParts
}

type WithParts = { info: Record<string, unknown>; parts: Array<Record<string, unknown>> }
type NativeCursor = { id: string; time: number }
type NativePage = {
  items: WithParts[]
  more: boolean
  next?: NativeCursor
  sessionExists?: boolean
  media: NativeMedia[]
}
type NativeParts = { parts: Array<Record<string, unknown>>; media: NativeMedia[] }
type NativeMedia = {
  partId: string
  attachmentIndex?: number | null
  mime: string
  bytes: number
  filename?: string | null
}

type CaseQuery = Record<string, unknown> & {
  kind: string
  expected?: unknown
  deferred?: boolean
}

type CaseJson = {
  id: string
  golden_order: string
  seed: {
    session: { id: string } | null
    messages: Array<{ id: string; time_created: number; time_updated: number; data: Record<string, unknown> }>
    parts: Array<{
      id: string
      message_id: string
      time_created: number
      time_updated: number
      data: Record<string, unknown>
    }>
  }
  queries: CaseQuery[]
  golden: WithParts[] | null
  golden_error?: { name: string; message: string }
}

// --- canon (mirrors crates/chimera-schedule-core json.rs canon_string) ------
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

function firstDiff(a: string, b: string) {
  const max = Math.min(a.length, b.length)
  for (let i = 0; i < max; i++) if (a[i] !== b[i]) return i
  return max
}

function diffReport(actual: unknown, expected: unknown): string | undefined {
  const a = canon(actual)
  const b = canon(expected)
  if (a === b) return
  const pos = firstDiff(a, b)
  const window = (s: string) => s.slice(Math.max(0, pos - 60), Math.min(s.length, pos + 60))
  return `first divergence at byte ${pos}\n  actual:   …${window(a)}…\n  expected: …${window(b)}…`
}

let failures = 0
function check(actual: unknown, expected: unknown, label: string) {
  const diff = diffReport(actual, expected)
  if (!diff) return
  failures++
  console.error(`FAIL ${label}: ${diff}`)
}

function encodeCursor(cursor: NativeCursor) {
  return Buffer.from(JSON.stringify({ id: cursor.id, time: cursor.time })).toString("base64url")
}

// --- seed rust.db from a case seed ----------------------------------------
let counter = 0
function seedRustDb(dbPath: string, seed: CaseJson["seed"]) {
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
      insertMessage.run(message.id, seed.session.id, message.time_created, message.time_updated, JSON.stringify(message.data))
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

function tempDbPath(caseID: string) {
  return path.join(os.tmpdir(), `chimera-reader-smoke-${process.pid}-${caseID}-${counter++}.db`)
}

class SmokeNotFound extends Error {
  constructor() {
    super("NotFoundError")
    this.name = "NotFoundError"
  }
}

function pageResult(page: NativePage) {
  return {
    items: page.items,
    more: page.more,
    cursor: page.more && page.next ? encodeCursor(page.next) : null,
    next: page.more && page.next ? page.next : null,
  }
}

function streamAll(handle: number): WithParts[] {
  const items: WithParts[] = []
  let before: NativeCursor | undefined
  for (;;) {
    const page = native.readerPage(handle, {
      limit: 50,
      before,
      pruneCompacted: false,
      media: "full",
      probeSession: before === undefined,
    })
    if (page.items.length === 0) {
      if (page.sessionExists === false) throw new SmokeNotFound()
      break
    }
    for (let i = page.items.length - 1; i >= 0; i--) items.push(page.items[i])
    if (!page.more || !page.next) break
    before = page.next
  }
  return items
}

function errShape(error: unknown) {
  if (error instanceof Error) return { name: error.name, message: error.message }
  return { name: "UnknownError", message: String(error) }
}

// --- capabilities ---------------------------------------------------------
const contract = native.contractInfo()
check(contract.abiMajor, 1, "capabilities abiMajor")
check(typeof contract.abiMinor, "number", "capabilities abiMinor type")
for (const capability of ["reader.page.v1", "reader.parts.v1", "reader.media.v1"]) {
  if (!contract.capabilities.includes(capability)) {
    failures++
    console.error(`FAIL capabilities: missing ${capability}`)
  }
}

// --- per-case golden reconciliation ---------------------------------------
const caseFiles = fs
  .readdirSync(casesDir)
  .filter((name) => name.endsWith(".json"))
  .sort()

let caseCount = 0
for (const file of caseFiles) {
  const fixture = JSON.parse(fs.readFileSync(path.join(casesDir, file), "utf8")) as CaseJson
  if (fixture.golden === null && !fixture.golden_error) continue // perf manifest
  caseCount++
  const sessionID = fixture.seed.session?.id ?? "ses_test_missing"
  const dbPath = tempDbPath(fixture.id)
  seedRustDb(dbPath, fixture.seed)
  const handle = await native.historyRebuild(sessionID, dbPath)
  try {
    // transcript golden (newest-first)
    try {
      const streamed = streamAll(handle)
      check(streamed, fixture.golden, `${fixture.id}: transcript golden`)
    } catch (error) {
      check(errShape(error), fixture.golden_error, `${fixture.id}: transcript error`)
    }

    fixture.queries.forEach((query, index) => {
      if (query.deferred) return
      if (query.kind === "page") {
        const page = native.readerPage(handle, {
          limit: query.limit,
          before: query.before,
          pruneCompacted: query.prune_compacted ?? false,
          media: (query.media as string | undefined) ?? "full",
          probeSession: query.probe_session ?? true,
          hydrateBatch: query.hydrate_batch,
        })
        if (page.items.length === 0 && page.sessionExists === false) {
          check({ error: { name: "NotFoundError", message: "NotFoundError" } }, query.expected, `${fixture.id}: page[${index}]`)
          return
        }
        check(pageResult(page), query.expected, `${fixture.id}: page[${index}]`)
        return
      }
      if (query.kind === "parts") {
        const parts = native.readerParts(handle, query.messageID as string, query.media as string | undefined)
        check({ parts: parts.parts }, query.expected, `${fixture.id}: parts[${index}]`)
        return
      }
      if (query.kind === "partsTail") {
        const parts = native.readerPartsTail(
          handle,
          query.messageID as string,
          query.limit as number,
          query.media as string | undefined,
        )
        check({ parts: parts.parts }, query.expected, `${fixture.id}: partsTail[${index}]`)
      }
    })

    // media omit smoke: placeholders + sidecar shape on media-image.
    if (fixture.id === "media-image") {
      const omit = native.readerPage(handle, {
        limit: 10,
        pruneCompacted: false,
        media: "omit",
        probeSession: true,
      })
      const urls = omit.items.flatMap((item) => item.parts).map((part) => part.url)
      if (!urls.some((url) => typeof url === "string" && url.startsWith("chimera-media://omitted/"))) {
        failures++
        console.error("FAIL media-image: omit page produced no chimera-media placeholders")
      }
      if (omit.media.length === 0) {
        failures++
        console.error("FAIL media-image: omit page produced no MediaOmission sidecar")
      }
      for (const entry of omit.media) {
        if (typeof entry.partId !== "string" || typeof entry.mime !== "string" || typeof entry.bytes !== "number") {
          failures++
          console.error(`FAIL media-image: malformed MediaOmission ${JSON.stringify(entry)}`)
        }
      }
    }
  } finally {
    native.historyDrop(handle)
    fs.rmSync(dbPath, { force: true })
    fs.rmSync(`${dbPath}-wal`, { force: true })
    fs.rmSync(`${dbPath}-shm`, { force: true })
  }
}

if (failures > 0) {
  console.error(`\nreader-napi-smoke: ${failures} failure(s) across ${caseCount} cases`)
  process.exit(1)
}
console.log(`reader-napi-smoke: ${caseCount} cases green; capabilities ${contract.capabilities.filter((c) => c.startsWith("reader.")).join(", ")}`)