// Reader performance gate (CONTRACT-reader.md §6.4 / §2.3).
//
// Standalone benchmark — NOT a `bun test` file (`.bench.ts` is not auto-discovered
// and running it with plain `bun` skips the test preload, so we control
// OPENCODE_DB / flags before importing src/).
// Measures the native object-return reader face against the pure-TS reference
// arm and against JSON.parse on the same payload:
//   1. native reader_page (object return) vs pure-TS page (CHIMERA_SESSION_DATA_READER=0)
//   2. napi object construction vs JSON.parse(serialized WithParts JSON)
//   3. media omission FFI bytes (full base64 in object vs placeholder + sidecar)
//   4. small payload + pagination-boundary pages (avoid big-payload-only bias)
//
// Methodology: fixed seed DB in a temp file, native replica warmed through
// warmNativeHistory, warmup iterations discarded, `rounds` rounds of `iterations`
// timed calls per (scenario, arm), report median/mean/p95 over all samples plus
// per-round medians. Wall-clock = performance.now(). Peak RSS comes from an
// outer `/usr/bin/time -l` run (one process per arm).
//
// Run from packages/chimera:
//   bun test/session/reader-perf.bench.ts --arm=both
//   bun test/session/reader-perf.bench.ts --arm=native   (under /usr/bin/time -l)
//   bun test/session/reader-perf.bench.ts --arm=ts       (under /usr/bin/time -l)

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// ---------------------------------------------------------------------------
// args + env must be set BEFORE any src/ import (db Path / Flag read at import).
// ---------------------------------------------------------------------------
function arg(name: string, fallback: string) {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}

const arm = arg("arm", "both") as "both" | "native" | "ts"
const iterations = Number(arg("iterations", "100"))
const rounds = Number(arg("rounds", "3"))
const warmup = Number(arg("warmup", "50"))
if (!["both", "native", "ts"].includes(arm)) throw new Error(`unknown --arm=${arm}`)

const dbPath = path.join(os.tmpdir(), `chimera-reader-perf-${process.pid}-${arm}.db`)
process.env["OPENCODE_DB"] = dbPath
process.env["CHIMERA_SESSION_DATA_PLANE"] = "1"
process.env["CHIMERA_SESSION_DATA_WRITER"] = "1"
process.env["CHIMERA_SESSION_DATA_READER"] = arm === "ts" ? "0" : "1"
// Native page requires the writer-sync guard; experimental flags disable it.
delete process.env["OPENCODE_EXPERIMENTAL"]
delete process.env["OPENCODE_EXPERIMENTAL_EVENT_SYSTEM"]
delete process.env["OPENCODE_EXPERIMENTAL_WORKSPACES"]

const { Database } = await import("../../src/storage/db")
const { SessionDataPlane } = await import("../../src/session/data-plane")
const { MessageV2 } = await import("../../src/session/message-v2")
const { SessionID } = await import("../../src/contracts/session-ids")
const { ProjectTable } = await import("../../src/project/project.sql")
const { SessionTable, MessageTable, PartTable } = await import("../../src/storage/tables/session.sql")
const { largeToolOutput } = await import("./reader-fixtures")

// ---------------------------------------------------------------------------
// deterministic fixture builders
// ---------------------------------------------------------------------------
const PROJECT_ID = "proj_perf"
const BASE = 1_700_000_000_000

type MessageSeed = { id: string; time: number; data: Record<string, unknown> }
type PartSeed = { id: string; messageID: string; time: number; data: Record<string, unknown> }
type ScenarioSeed = {
  id: string
  label: string
  sessionID: string
  limit: number
  messages: MessageSeed[]
  parts: PartSeed[]
}

function userInfo(time: number, id: string) {
  return {
    role: "user",
    time: { created: time },
    agent: "test-agent",
    model: { providerID: "test-provider", modelID: "test-model" },
    tools: {},
    id,
  }
}

function assistantInfo(time: number, id: string, parentID: string) {
  return {
    role: "assistant",
    time: { created: time, completed: time + 1 },
    parentID,
    modelID: "test-model",
    providerID: "test-provider",
    mode: "test",
    agent: "test-agent",
    path: { cwd: "/tmp", root: "/tmp" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    id,
  }
}

function textPart(id: string, messageID: string, time: number, text: string): PartSeed {
  return { id, messageID, time, data: { type: "text", text } }
}

function buildScenarios(): ScenarioSeed[] {
  const scenarios: ScenarioSeed[] = []

  // S1: 2MB tool output (the §6.4 fixture payload).
  {
    const sessionID = "ses_perf_2mb"
    const big = largeToolOutput(2 * 1024 * 1024)
    const m1 = `${sessionID}_m1`
    const m2 = `${sessionID}_m2`
    scenarios.push({
      id: "2mb-tool",
      label: "2MB tool output page",
      sessionID,
      limit: 10,
      messages: [
        { id: m1, time: BASE + 1, data: userInfo(BASE + 1, m1) },
        { id: m2, time: BASE + 2, data: assistantInfo(BASE + 2, m2, m1) },
      ],
      parts: [
        textPart(`${sessionID}_p1`, m1, BASE + 1, "run the large tool"),
        {
          id: `${sessionID}_p2`,
          messageID: m2,
          time: BASE + 2,
          data: {
            type: "tool",
            callID: "call-large",
            tool: "bash",
            state: {
              status: "completed",
              input: { command: "test-command" },
              output: big,
              title: "test tool",
              metadata: {},
              time: { start: BASE + 2, end: BASE + 3 },
            },
          },
        },
      ],
    })
  }

  // S2: base64 media (file part + completed tool attachment) for media-omit FFI.
  {
    const sessionID = "ses_perf_media"
    const base64 = Buffer.alloc(512 * 1024, "a").toString("base64")
    const dataURL = `data:image/png;base64,${base64}`
    const m1 = `${sessionID}_m1`
    const m2 = `${sessionID}_m2`
    scenarios.push({
      id: "media-512k",
      label: "512KB base64 media page",
      sessionID,
      limit: 10,
      messages: [
        { id: m1, time: BASE + 10, data: userInfo(BASE + 10, m1) },
        { id: m2, time: BASE + 11, data: assistantInfo(BASE + 11, m2, m1) },
      ],
      parts: [
        {
          id: `${sessionID}_p1`,
          messageID: m1,
          time: BASE + 10,
          data: { type: "file", mime: "image/png", filename: "test.png", url: dataURL },
        },
        {
          id: `${sessionID}_p2`,
          messageID: m2,
          time: BASE + 11,
          data: {
            type: "tool",
            callID: "call-media",
            tool: "read",
            state: {
              status: "completed",
              input: { command: "test-command" },
              output: "attachment captured",
              title: "test tool",
              metadata: {},
              time: { start: BASE + 11, end: BASE + 12 },
              attachments: [
                {
                  id: `${sessionID}_att0`,
                  sessionID,
                  messageID: m2,
                  type: "file",
                  mime: "image/png",
                  filename: "attachment.png",
                  url: dataURL,
                },
              ],
            },
          },
        },
      ],
    })
  }

  // S3: small payload (5 messages, short text parts).
  {
    const sessionID = "ses_perf_small"
    const messages: MessageSeed[] = []
    const parts: PartSeed[] = []
    for (let i = 0; i < 5; i++) {
      const mid = `${sessionID}_m${i}`
      const time = BASE + 100 + i
      messages.push({ id: mid, time, data: i % 2 === 0 ? userInfo(time, mid) : assistantInfo(time, mid, `${sessionID}_m${i - 1}`) })
      parts.push(textPart(`${sessionID}_p${i}`, mid, time, `small message ${i} payload`))
    }
    scenarios.push({ id: "small", label: "small payload page (5 msgs)", sessionID, limit: 10, messages, parts })
  }

  // S4: pagination boundary (120 messages, page limit 50 -> more=true).
  {
    const sessionID = "ses_perf_pages"
    const messages: MessageSeed[] = []
    const parts: PartSeed[] = []
    for (let i = 0; i < 120; i++) {
      const mid = `${sessionID}_m${String(i).padStart(3, "0")}`
      const time = BASE + 1000 + i
      messages.push({ id: mid, time, data: i % 2 === 0 ? userInfo(time, mid) : assistantInfo(time, mid, `${sessionID}_m${String(i - 1).padStart(3, "0")}`) })
      parts.push(textPart(`${sessionID}_p${String(i).padStart(3, "0")}`, mid, time, `boundary message ${i}`))
    }
    scenarios.push({ id: "page-boundary-120", label: "pagination boundary (limit 50 of 120)", sessionID, limit: 50, messages, parts })
  }

  return scenarios
}

// ---------------------------------------------------------------------------
// seed DB
// ---------------------------------------------------------------------------
function seedDatabase(scenarios: ScenarioSeed[]) {
  Database.transaction((db) => {
    db.insert(ProjectTable)
      .values({
        id: PROJECT_ID,
        worktree: "/tmp/chimera-reader-perf",
        sandboxes: [],
        time_created: BASE,
        time_updated: BASE,
      } as never)
      .run()
    for (const scenario of scenarios) {
      db.insert(SessionTable)
        .values({
          id: scenario.sessionID,
          project_id: PROJECT_ID,
          slug: "reader-perf",
          directory: "/tmp/chimera-reader-perf",
          title: "Reader Perf",
          version: "test",
          time_created: BASE,
          time_updated: BASE,
        } as never)
        .run()
      for (const message of scenario.messages)
        db.insert(MessageTable)
          .values({
            id: message.id,
            session_id: scenario.sessionID,
            time_created: message.time,
            time_updated: message.time,
            data: message.data,
          } as never)
          .run()
      for (const part of scenario.parts)
        db.insert(PartTable)
          .values({
            id: part.id,
            message_id: part.messageID,
            session_id: scenario.sessionID,
            time_created: part.time,
            time_updated: part.time,
            data: part.data,
          } as never)
          .run()
    }
  })
}

// ---------------------------------------------------------------------------
// stats
// ---------------------------------------------------------------------------
type Stats = { n: number; median: number; mean: number; p95: number; min: number; max: number }

function stats(samples: number[]): Stats {
  const sorted = [...samples].sort((a, b) => a - b)
  const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))]
  return {
    n: sorted.length,
    median: round(q(0.5)),
    mean: round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
    p95: round(q(0.95)),
    min: round(sorted[0]),
    max: round(sorted[sorted.length - 1]),
  }
}

const round = (value: number) => Math.round(value * 1000) / 1000

/// Median of the per-round medians. The headline comparison uses this instead
/// of `all.median` so a single GC-heavy round cannot dominate the ratio.
const roundMedianMs = (value: { roundMedians: number[] }) => stats(value.roundMedians).median

let sink = 0

/** Warmup + `rounds` rounds of `iterations` timed calls; returns per-round medians + all samples. */
function measure(run: () => number) {
  // Force a full GC before each timing block so a previous arm's retained
  // payloads cannot bias this block's samples.
  if (typeof Bun !== "undefined") Bun.gc(true)
  for (let i = 0; i < warmup; i++) sink += run()
  const roundMedians: number[] = []
  const all: number[] = []
  for (let r = 0; r < rounds; r++) {
    const samples: number[] = []
    for (let i = 0; i < iterations; i++) {
      const start = performance.now()
      sink += run()
      samples.push(performance.now() - start)
    }
    roundMedians.push(stats(samples).median)
    all.push(...samples)
  }
  return { all: stats(all), roundMedians }
}

// ---------------------------------------------------------------------------
// runners
// ---------------------------------------------------------------------------
function setReaderNative() {
  process.env["CHIMERA_SESSION_DATA_READER"] = "1"
}
function setReaderTs() {
  process.env["CHIMERA_SESSION_DATA_READER"] = "0"
}

function directNativePage(scenario: ScenarioSeed, media: "full" | "omit" = "full") {
  return SessionDataPlane.readNativePage(dbPath, SessionID.make(scenario.sessionID), {
    limit: scenario.limit,
    pruneCompacted: false,
    media,
    probeSession: true,
  })
}

/** format:json raw-passthrough direct arm (CONTRACT-reader.md §2.7); the timed
 * call includes the single JSON.parse. */
function directNativePageJson(scenario: ScenarioSeed) {
  const page = SessionDataPlane.readNativePageJson(dbPath, SessionID.make(scenario.sessionID), {
    limit: scenario.limit,
    pruneCompacted: false,
    media: "full",
    probeSession: true,
  })
  if (!page) return
  return { items: JSON.parse(page.json) as unknown[], more: page.more, next: page.next, media: page.media }
}
function e2ePage(scenario: ScenarioSeed) {
  return MessageV2.page({ sessionID: SessionID.make(scenario.sessionID), limit: scenario.limit })
}

type ScenarioResult = {
  id: string
  label: string
  itemCount: number
  e2e: Stats & { roundMedians: number[] }
  directNative?: Stats & { roundMedians: number[] }
  directJson?: Stats & { roundMedians: number[] }
  jsonParse?: Stats & { roundMedians: number[] }
  ts?: Stats & { roundMedians: number[] }
  /// Cross-arm headline ratios computed from round-median medians (never
  /// `directNative/ts`: the e2e wrapper is the consumer-facing path).
  ratios?: { e2eOverTs: number; directOverTs: number; jsonOverTs: number; e2eOverJsonParse: number }
}

function measureScenario(scenario: ScenarioSeed, includeTs: boolean): ScenarioResult {
  setReaderNative()
  const direct = directNativePage(scenario)
  if (!direct) throw new Error(`native reader_page returned null for ${scenario.id}`)
  const itemCount = direct.items.length
  const serialized = JSON.stringify(direct.items)
  const payloadBytes = Buffer.byteLength(serialized, "utf8")

  // TS reference arm first on the least-churned heap; each measure() forces a
  // full GC so a preceding arm cannot bias the next one.
  let tsE2e: ReturnType<typeof measure> | undefined
  if (includeTs) {
    setReaderTs()
    tsE2e = measure(() => e2ePage(scenario).items.length)
    setReaderNative()
  }

  // End-to-end native through MessageV2.page (same wrapper overhead as TS arm).
  const nativeE2e = measure(() => e2ePage(scenario).items.length)

  // Direct reader_page (object return, no wrapper reconcile).
  const nativeDirect = measure(() => {
    const page = directNativePage(scenario)
    return page ? page.items.length : 0
  })

  // Direct reader_page_json (raw-passthrough, timing includes JSON.parse).
  const nativeJsonDirect = measure(() => {
    const page = directNativePageJson(scenario)
    return page ? page.items.length : 0
  })

  // JSON.parse baseline on the same serialized payload.
  const jsonParse = measure(() => (JSON.parse(serialized) as unknown[]).length)

  const result = {
    id: scenario.id,
    label: scenario.label,
    itemCount,
    payloadBytes,
    e2e: { ...nativeE2e.all, roundMedians: nativeE2e.roundMedians },
    directNative: { ...nativeDirect.all, roundMedians: nativeDirect.roundMedians },
    directJson: { ...nativeJsonDirect.all, roundMedians: nativeJsonDirect.roundMedians },
    jsonParse: { ...jsonParse.all, roundMedians: jsonParse.roundMedians },
    ...(tsE2e ? { ts: { ...tsE2e.all, roundMedians: tsE2e.roundMedians } } : {}),
  } as ScenarioResult & { ts?: Stats & { roundMedians: number[] } }
  if (tsE2e) {
    result.ratios = {
      e2eOverTs: round(roundMedianMs(nativeE2e) / roundMedianMs(tsE2e)),
      directOverTs: round(roundMedianMs(nativeDirect) / roundMedianMs(tsE2e)),
      jsonOverTs: round(roundMedianMs(nativeJsonDirect) / roundMedianMs(tsE2e)),
      e2eOverJsonParse: round(roundMedianMs(nativeE2e) / roundMedianMs(jsonParse)),
    }
  }
  return result
}

function measureTsScenario(scenario: ScenarioSeed) {
  setReaderTs()
  const e2e = measure(() => e2ePage(scenario).items.length)
  return { ...e2e.all, roundMedians: e2e.roundMedians }
}

// ---------------------------------------------------------------------------
// media FFI bytes: full vs omit (whole reader_page payload crossing FFI).
// ---------------------------------------------------------------------------
function mediaFfiBytes(scenario: ScenarioSeed) {
  setReaderNative()
  const full = directNativePage(scenario, "full")
  const omit = directNativePage(scenario, "omit")
  if (!full || !omit) throw new Error("native reader_page returned null for media scenario")
  const fullBytes = Buffer.byteLength(JSON.stringify(full), "utf8")
  const omitBytes = Buffer.byteLength(JSON.stringify(omit), "utf8")
  const sidecarBytes = omit.media.reduce((sum, entry) => sum + entry.bytes, 0)
  // Contract §2.4: sidecar.bytes is the original data URL UTF-8 byte count, so
  // the omitted payload size equals the sum of sidecar bytes.
  const fullTiming = measure(() => {
    const page = directNativePage(scenario, "full")
    return page ? page.items.length : 0
  })
  const omitTiming = measure(() => {
    const page = directNativePage(scenario, "omit")
    return page ? page.items.length : 0
  })
  return {
    fullBytes,
    omitBytes,
    sidecarBytes,
    originalDataUrlBytes: sidecarBytes,
    reduction: round(1 - omitBytes / fullBytes),
    fullTiming: { ...fullTiming.all, roundMedians: fullTiming.roundMedians },
    omitTiming: { ...omitTiming.all, roundMedians: omitTiming.roundMedians },
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
const scenarios = buildScenarios()
seedDatabase(scenarios)

// Only probe the native driver in arms that intend to use it, so the TS arm's
// peak RSS reflects the pure-TS path (no .node dlopen).
const nativeRequested = arm !== "ts"
const nativeActive =
  nativeRequested &&
  process.env["CHIMERA_SESSION_DATA_READER"] !== "0" &&
  SessionDataPlane.getReaderDriver() !== null &&
  SessionDataPlane.getWriterDriver() !== null

const result: Record<string, unknown> = {
  arm,
  iterations,
  rounds,
  warmup,
  dbPath,
  databasePath: Database.Path,
  nativeActive,
  readerDriver: nativeRequested && SessionDataPlane.getReaderDriver() !== null,
  writerDriver: nativeRequested && SessionDataPlane.getWriterDriver() !== null,
  scenarios: [],
}

try {
  if (arm === "native" || arm === "both") {
    await SessionDataPlane.warmNativeHistory(dbPath, SessionID.make(scenarios[0].sessionID))
    for (const scenario of scenarios) {
      const handle = await SessionDataPlane.warmNativeHistory(dbPath, SessionID.make(scenario.sessionID))
      if (handle === undefined) throw new Error(`native history rebuild failed for ${scenario.sessionID}`)
    }
  }

  const scenarioResults: unknown[] = []
  for (const scenario of scenarios) {
    if (arm === "ts") {
      scenarioResults.push({
        id: scenario.id,
        label: scenario.label,
        itemCount: e2ePage(scenario).items.length,
        ts: measureTsScenario(scenario),
      })
      continue
    }
    scenarioResults.push(measureScenario(scenario, arm === "both"))
  }
  result["scenarios"] = scenarioResults
  // Headline = end-to-end native vs end-to-end TS (never direct/ts): the
  // consumer-facing path is MessageV2.page, so wrapper cost is part of the
  // comparison. Ratios use round-median medians to absorb GC outliers.
  result["headline"] = (scenarioResults as ScenarioResult[]).flatMap((item) => {
    if (!item.ratios) return []
    const ts = item.ts
    if (!ts) return []
    return [
      {
        id: item.id,
        e2eMs: roundMedianMs(item.e2e),
        tsMs: roundMedianMs(ts),
        directNativeMs: item.directNative ? roundMedianMs(item.directNative) : undefined,
        directJsonMs: item.directJson ? roundMedianMs(item.directJson) : undefined,
        e2eOverTs: item.ratios.e2eOverTs,
        directOverTs: item.ratios.directOverTs,
        jsonOverTs: item.ratios.jsonOverTs,
      },
    ]
  })

  if (arm !== "ts") result["media"] = mediaFfiBytes(scenarios.find((s) => s.id === "media-512k")!)
  result["sink"] = sink
} finally {
  SessionDataPlane.resetNativeHistoriesForTests()
  Database.close()
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${dbPath}${suffix}`, { force: true })
}

console.log("__READER_PERF_JSON__")
console.log(JSON.stringify(result))
console.log("__READER_PERF_END__")