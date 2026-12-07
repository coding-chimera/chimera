import { SessionAddon } from "@/storage/session-addon"

export interface ContractInfo {
  abiMajor: number
  abiMinor: number
  capabilities: string[]
}

export interface SpoolOptions {
  filePath: string
  maxLines: number
  maxBytes: number
  direction: "head" | "tail"
}

export interface SpoolFinish {
  content: string
  truncated: boolean
  outputPath?: string
  removed: number
  unit: "bytes" | "lines"
  totalBytes: number
  totalLines: number
}

export interface HistoryMessageInput {
  id: string
  timeCreated: number
  timeUpdated: number
  data: string
  eventId?: string
  eventData?: string
}

export interface HistoryPartInput {
  id: string
  messageId: string
  timeCreated: number
  timeUpdated: number
  data: string
  eventId?: string
  eventData?: string
}
export interface HistoryView {
  historyHash: string
  json: string
}

export interface CompactionView extends HistoryView {
  hasRemoteCompaction: boolean
}

export interface RemoveMessageInput {
  messageId: string
  timeUpdated: number
  eventId?: string
  eventData?: string
}

export interface RemovePartInput {
  partId: string
  messageId: string
  timeUpdated: number
  eventId?: string
  eventData?: string
}

export interface HistoryCounts {
  messages: number
  parts: number
}

export interface HistoryDriver {
  historyNew(sessionID: string): number
  historyRebuild(sessionID: string, dbPath: string): Promise<number>
  historyUpsertMessage(id: number, input: HistoryMessageInput): boolean
  historyUpsertPart(id: number, input: HistoryPartInput): boolean
  historyRemoveMessage(id: number, messageID: string): boolean
  historyRemovePart(id: number, partID: string): boolean
  historyHash(id: number): string
  historyCounts(id: number): HistoryCounts
  historyView(id: number, expectedHistoryHash?: string): HistoryView
  historyCompactionView(id: number, mode: "local" | "text", expectedHistoryHash?: string): CompactionView
  historyDrop(id: number): boolean
}

export interface ReaderCursor {
  id: string
  time: number
}

export interface ReaderPageOptions {
  limit: number
  before?: ReaderCursor
  pruneCompacted: boolean
  media?: "full" | "omit"
  probeSession: boolean
  hydrateBatch?: number
}

export interface ReaderMediaOmission {
  partId: string
  attachmentIndex?: number
  mime: string
  bytes: number
  filename?: string
}

export interface ReaderItem {
  info: unknown
  parts: unknown[]
}

export interface ReaderPage {
  items: ReaderItem[]
  more: boolean
  next?: ReaderCursor
  sessionExists?: boolean
  media: ReaderMediaOmission[]
}

export interface ReaderPageJson {
  json: string
  more: boolean
  next?: ReaderCursor
  sessionExists?: boolean
  media: ReaderMediaOmission[]
}

export interface ReaderParts {
  parts: unknown[]
  media: ReaderMediaOmission[]
}

export interface MediaBlob {
  url: string
  mime: string
  bytes: number
}

export interface ReaderDriver {
  readerPage(id: number, options: ReaderPageOptions): ReaderPage
  /** Additive raw-passthrough face (CONTRACT-reader.md §2.7); optional so an
   * older addon without it still serves the object face. */
  readerPageJson?(id: number, options: ReaderPageOptions): ReaderPageJson
  readerParts(id: number, messageID: string, media?: "full" | "omit"): ReaderParts
  readerPartsTail(id: number, messageID: string, limit: number, media?: "full" | "omit"): ReaderParts
  readerMediaBlob(id: number, partID: string, attachmentIndex?: number): MediaBlob
}

export interface SpoolDriver {
  contractInfo(): ContractInfo
  spoolStart(options: SpoolOptions): number
  spoolAppend(id: number, chunk: Uint8Array): Promise<void>
  spoolFinish(id: number): Promise<SpoolFinish>
  spoolAbort(id: number): void
}

export interface WriterOptions {
  dbPath: string
  sessionId: string
  expectedHistoryHash?: string
  eventV2: boolean
  workspaces: boolean
  failAfterCommit?: boolean
}

export interface SessionMetadataInput {
  data: string
  timeUpdated: number
  eventId?: string
  eventData?: string
}

export interface ToolResultInput {
  partId: string
  messageId: string
  timeCreated: number
  timeUpdated: number
  partData: string
  partEventId?: string
  partEventData?: string
  v2EventId?: string
  v2EventData?: string
  success: boolean
}

export interface WriterResult {
  status: "committed" | "already_committed" | "revision_conflict"
  changed: boolean
  historyHash?: string
  aggregateSeq?: number
}

export interface WriterDriver {
  writerNew(options: WriterOptions): number
  writerHistoryHash(id: number): Promise<string>
  writerUpsertMessage(id: number, input: HistoryMessageInput): Promise<WriterResult>
  writerUpsertPart(id: number, input: HistoryPartInput): Promise<WriterResult>
  writerRemoveMessage(id: number, input: RemoveMessageInput): Promise<WriterResult>
  writerRemovePart(id: number, input: RemovePartInput): Promise<WriterResult>
  writerProbeMessage(id: number, input: HistoryMessageInput): Promise<WriterResult>
  writerProbePart(id: number, input: HistoryPartInput): Promise<WriterResult>
  writerProbeRemoveMessage(id: number, input: RemoveMessageInput): Promise<WriterResult>
  writerProbeRemovePart(id: number, input: RemovePartInput): Promise<WriterResult>
  writerCommitToolResult(id: number, input: ToolResultInput): Promise<WriterResult>
  writerCreateSession(id: number, input: SessionMetadataInput): Promise<WriterResult>
  writerPatchSession(id: number, input: SessionMetadataInput): Promise<WriterResult>
  writerDeleteSession(id: number, input: SessionMetadataInput): Promise<WriterResult>
  writerProbeCreateSession(id: number, input: SessionMetadataInput): Promise<WriterResult>
  writerProbePatchSession(id: number, input: SessionMetadataInput): Promise<WriterResult>
  writerProbeDeleteSession(id: number, input: SessionMetadataInput): Promise<WriterResult>
  writerDrop(id: number): boolean
}

type NativeDriver = SpoolDriver & Partial<HistoryDriver & WriterDriver & ReaderDriver>

let spoolDriver: SpoolDriver | null | undefined
let historyDriver: HistoryDriver | null | undefined
let writerDriver: WriterDriver | null | undefined
let readerDriver: ReaderDriver | null | undefined
let writerTestDouble = false
let readerTestDouble = false



// The addon is located and dlopen'd exactly once by the shared resolver so
// the SQL bridge (storage/db-bridge.ts) and this plane share ONE module
// instance (CONTRACT-engine.md §4). Driver getters keep their own
// capability gates and kill-switch semantics.
//
// Engine gate (DESIGN §1.3): native faces exist only in the boot-frozen native
// engine. In ts mode load() is null, so every getter below falls back to the
// legacy drizzle path over the bun:sqlite main connection — never a native
// writer alongside a Bun Database main connection (dual engine).
function load(): NativeDriver | null {
  if (SessionAddon.engineMode() !== "native") return null
  return SessionAddon.loadSessionAddon() as NativeDriver | null
}

export function getSpoolDriver() {
  if (spoolDriver === undefined) {
    const loaded = load()
    spoolDriver = loaded?.contractInfo().capabilities.includes("tool-output.spool.v1") ? loaded : null
  }
  return spoolDriver
}

export function setSpoolDriverForTests(value: SpoolDriver | null | undefined) {
  spoolDriver = value
}

export function getHistoryDriver() {
  if (historyDriver === undefined) {
    const loaded = load()
    historyDriver = loaded && "historyNew" in loaded ? (loaded as HistoryDriver) : null
  }
  return historyDriver
}

export function setHistoryDriverForTests(value: HistoryDriver | null | undefined) {
  historyDriver = value
}

export function getWriterDriver() {
  if (writerDriver === undefined) {
    const loaded = load()
    const methods = [
      "writerNew",
      "writerUpsertMessage",
      "writerUpsertPart",
      "writerRemoveMessage",
      "writerRemovePart",
      "writerProbeMessage",
      "writerProbePart",
      "writerProbeRemoveMessage",
      "writerProbeRemovePart",
      "writerCreateSession",
      "writerPatchSession",
      "writerDeleteSession",
      "writerProbeCreateSession",
      "writerProbePatchSession",
      "writerProbeDeleteSession",
      "writerDrop",
    ] as const
    writerDriver =
      loaded && methods.every((method) => typeof loaded[method] === "function") ? (loaded as WriterDriver) : null
  }
  return writerDriver
}

export function setWriterDriverForTests(value: WriterDriver | null | undefined) {
  writerTestDouble = value !== undefined
  writerDriver = value
}

export function isWriterDriverTestDouble() {
  return writerTestDouble
}

const READER_CAPABILITIES = ["reader.page.v1", "reader.parts.v1", "reader.media.v1"] as const
const READER_METHODS = ["readerPage", "readerParts", "readerPartsTail", "readerMediaBlob"] as const

/**
 * Fail-closed reader selection (CONTRACT-reader.md §2.1/§2.6): a reader face is
 * only used when the addon advertises every reader capability and exports every
 * reader method. Missing ABI major is already rejected by load(); a missing
 * capability or method means the TS reference arm serves that read.
 */
export function getReaderDriver() {
  if (readerDriver === undefined) {
    const loaded = load()
    const capabilities = loaded?.contractInfo().capabilities ?? []
    readerDriver =
      loaded &&
      READER_CAPABILITIES.every((capability) => capabilities.includes(capability)) &&
      READER_METHODS.every((method) => typeof loaded[method] === "function")
        ? (loaded as ReaderDriver)
        : null
  }
  return readerDriver
}

export function setReaderDriverForTests(value: ReaderDriver | null | undefined) {
  readerTestDouble = value !== undefined
  readerDriver = value
  readerJsonAvailable = undefined
}

export function isReaderDriverTestDouble() {
  return readerTestDouble
}

let readerJsonAvailable: boolean | undefined

/**
 * Additive `format:json` face (CONTRACT-reader.md §2.7): reader.page-json.v1 is
 * deliberately NOT part of READER_CAPABILITIES, so an older addon without the
 * json export still serves the object face instead of failing the whole reader
 * driver closed. Page reads prefer this face and fall back to the object face,
 * then the TS reference arm.
 */
function readerJsonSupported(): boolean {
  if (readerJsonAvailable !== undefined) return readerJsonAvailable
  const loaded = load()
  const capabilities = loaded?.contractInfo().capabilities ?? []
  readerJsonAvailable =
    loaded !== null && capabilities.includes("reader.page-json.v1") && typeof loaded.readerPageJson === "function"
  return readerJsonAvailable
}


type HistoryEntry = {
  driver: HistoryDriver
  handle?: number
  rebuilding?: Promise<number>
  lastUsed: number
  active: number
  // Set when the entry was removed from the map while a native call still
  // borrowed the handle; the handle is dropped once active returns to zero.
  dropWhenIdle?: boolean
}

const histories = new Map<string, HistoryEntry>()
const blockedHistories = new Set<string>()
const blockedWriters = new Set<string>()
// Monotonic last-use stamp; a sequence avoids same-millisecond ties in LRU
// ordering.
let historyUseSeq = 0

function historyKey(dbPath: string, sessionID: string) {
  return `${dbPath}\0${sessionID}`
}

function historyCap() {
  const parsed = Number.parseInt(process.env.CHIMERA_SESSION_HISTORY_CAP ?? "", 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 64
}

function dropHistory(key: string) {
  const entry = histories.get(key)
  if (!entry) return
  histories.delete(key)
  // A native call still holds the handle (useHistory). Dropping it now would
  // yank it out from under the in-flight call (T4 drop_safety), so defer the
  // native drop until the last borrow returns. The entry is already out of the
  // map, so no new caller can reach this handle.
  if (entry.active > 0) {
    entry.dropWhenIdle = true
    return
  }
  if (entry.handle !== undefined) entry.driver.historyDrop(entry.handle)
}

// LRU cap for the process-wide replica map. Entries with an in-flight rebuild
// or a native call still holding the handle are never evicted; keepKey is the
// entry the caller just created. Returns the number of handles dropped.
function evictHistories(keepKey: string, capOverride?: number) {
  const cap = capOverride ?? historyCap()
  if (histories.size <= cap) return 0
  const candidates = [...histories.entries()]
    .filter(([key, entry]) => key !== keepKey && entry.active === 0 && entry.rebuilding === undefined)
    .sort((a, b) => a[1].lastUsed - b[1].lastUsed)
  let dropped = 0
  for (const [key] of candidates) {
    if (histories.size <= cap) break
    dropHistory(key)
    dropped += 1
  }
  return dropped
}

/**
 * Pressure trim (L2): evict cold replica handles down to an aggressive cap with no
 * keepKey. Same active/rebuilding guards as the LRU cap; each drop releases the
 * native handle (ReturnToOS via the existing release_unused_memory side effect).
 * Returns the number of handles dropped.
 */
export function reclaimColdHistories(cap: number) {
  return evictHistories("", Math.max(0, cap))
}

/**
 * Instance-dispose reverse lookup: the replica map is process-wide and keyed by
 * dbPath+sessionID, so disposing a directory must drop the handles of its sessions.
 * Entries with an in-flight rebuild or an active native call are skipped. Returns
 * the number of handles dropped.
 */
export function dropHistoriesForSessions(dbPath: string, sessionIDs: readonly string[]) {
  let dropped = 0
  for (const sessionID of sessionIDs) {
    const key = historyKey(dbPath, sessionID)
    const entry = histories.get(key)
    if (!entry || entry.active > 0 || entry.rebuilding !== undefined) continue
    dropHistory(key)
    dropped += 1
  }
  return dropped
}

function useHistory<T>(entry: HistoryEntry, run: () => T): T {
  entry.active += 1
  try {
    return run()
  } finally {
    entry.active -= 1
    // A drop requested while this call was in flight is now safe: the native
    // call has returned and no other caller can reach the removed entry.
    if (entry.active === 0 && entry.dropWhenIdle) {
      entry.dropWhenIdle = false
      if (entry.handle !== undefined) entry.driver.historyDrop(entry.handle)
    }
  }
}

// Synchronous handle acquisition for the reader face. The napi reader exports
// are synchronous (CONTRACT-reader.md §2.2/§6.8), but building a replica goes
// through the async `historyRebuild` (spawn_blocking). When no handle exists
// yet, this read falls back to the TS arm while warming the replica in the
// background; later reads then use the cached handle. Returns undefined when
// blocked, unbuilt, or on a failed rebuild.
function syncHistoryHandle(dbPath: string, sessionID: string) {
  const key = historyKey(dbPath, sessionID)
  if (blockedHistories.has(key)) return
  const driver = getHistoryDriver()
  if (!driver) return
  let entry = histories.get(key)
  if (!entry) {
    entry = { driver, lastUsed: ++historyUseSeq, active: 0 }
    histories.set(key, entry)
    evictHistories(key)
  }
  entry.lastUsed = ++historyUseSeq
  if (entry.handle !== undefined) return entry.handle
  if (entry.rebuilding === undefined) {
    const created = entry
    created.rebuilding = driver.historyRebuild(sessionID, dbPath).then((handle) => {
      if (histories.get(key) !== created) {
        driver.historyDrop(handle)
        throw new Error("history invalidated during rebuild")
      }
      created.handle = handle
      created.rebuilding = undefined
      return handle
    })
    // Fire-and-forget warmup must not surface an unhandled rejection.
    created.rebuilding.catch(() => {
      if (histories.get(key) === created) dropHistory(key)
    })
  }
  return
}

async function historyHandle(dbPath: string, sessionID: string) {
  const key = historyKey(dbPath, sessionID)
  const handle = syncHistoryHandle(dbPath, sessionID)
  if (handle !== undefined) return handle
  const entry = histories.get(key)
  if (!entry) return
  const rebuilding = entry.rebuilding
  if (!rebuilding) return
  try {
    return await rebuilding
  } catch {
    // syncHistoryHandle already drops the failed entry; a stale awaiter must
    // not cascade away a newer rebuild on the same entry.
    return
  }
}

function currentHistory(key: string, handle: number) {
  const entry = histories.get(key)
  return entry?.handle === handle ? entry : undefined
}

function checkHistory(key: string, driver: HistoryDriver, handle: number, expected?: string) {
  if (!expected || driver.historyHash(handle) === expected) return true
  dropHistory(key)
  return false
}

export async function recordNativeMessage(
  dbPath: string,
  sessionID: string,
  input: HistoryMessageInput,
  expectedHistoryHash?: string,
) {
  const key = historyKey(dbPath, sessionID)
  const handle = await historyHandle(dbPath, sessionID)
  if (handle === undefined) return false
  const entry = currentHistory(key, handle)
  if (!entry) return false
  try {
    return useHistory(entry, () => {
      entry.driver.historyUpsertMessage(handle, input)
      return checkHistory(key, entry.driver, handle, expectedHistoryHash)
    })
  } catch {
    dropHistory(key)
    return false
  }
}

export async function recordNativePart(
  dbPath: string,
  sessionID: string,
  input: HistoryPartInput,
  expectedHistoryHash?: string,
) {
  const key = historyKey(dbPath, sessionID)
  const handle = await historyHandle(dbPath, sessionID)
  if (handle === undefined) return false
  const entry = currentHistory(key, handle)
  if (!entry) return false
  try {
    return useHistory(entry, () => {
      entry.driver.historyUpsertPart(handle, input)
      return checkHistory(key, entry.driver, handle, expectedHistoryHash)
    })
  } catch {
    dropHistory(key)
    return false
  }
}

export async function recordNativeRemoveMessage(
  dbPath: string,
  sessionID: string,
  messageID: string,
  expected?: string,
) {
  const key = historyKey(dbPath, sessionID)
  const handle = await historyHandle(dbPath, sessionID)
  if (handle === undefined) return false
  const entry = currentHistory(key, handle)
  if (!entry) return false
  try {
    return useHistory(entry, () => {
      entry.driver.historyRemoveMessage(handle, messageID)
      return checkHistory(key, entry.driver, handle, expected)
    })
  } catch {
    dropHistory(key)
    return false
  }
}

export async function recordNativeRemovePart(dbPath: string, sessionID: string, partID: string, expected?: string) {
  const key = historyKey(dbPath, sessionID)
  const handle = await historyHandle(dbPath, sessionID)
  if (handle === undefined) return false
  const entry = currentHistory(key, handle)
  if (!entry) return false
  try {
    return useHistory(entry, () => {
      entry.driver.historyRemovePart(handle, partID)
      return checkHistory(key, entry.driver, handle, expected)
    })
  } catch {
    dropHistory(key)
    return false
  }
}

export async function readNativeHistory(dbPath: string, sessionID: string, expectedHistoryHash?: string) {
  const key = historyKey(dbPath, sessionID)
  const handle = await historyHandle(dbPath, sessionID)
  if (handle === undefined) return
  const entry = currentHistory(key, handle)
  if (!entry || typeof entry.driver.historyView !== "function") {
    dropHistory(key)
    return
  }
  try {
    return useHistory(entry, () => entry.driver.historyView(handle, expectedHistoryHash))
  } catch {
    dropHistory(key)
    return
  }
}

export async function readNativeCompaction(
  dbPath: string,
  sessionID: string,
  mode: "local" | "text",
  expectedHistoryHash?: string,
) {
  const key = historyKey(dbPath, sessionID)
  const handle = await historyHandle(dbPath, sessionID)
  if (handle === undefined) return
  const entry = currentHistory(key, handle)
  if (!entry || typeof entry.driver.historyCompactionView !== "function") {
    dropHistory(key)
    return
  }
  try {
    return useHistory(entry, () => entry.driver.historyCompactionView(handle, mode, expectedHistoryHash))
  } catch {
    dropHistory(key)
    return
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function isReaderItem(value: unknown): value is ReaderItem {
  return isRecord(value) && isRecord(value.info) && Array.isArray(value.parts)
}

function isReaderMedia(value: unknown): value is ReaderMediaOmission {
  if (!isRecord(value)) return false
  return (
    typeof value.partId === "string" &&
    (value.attachmentIndex === undefined || typeof value.attachmentIndex === "number") &&
    typeof value.mime === "string" &&
    typeof value.bytes === "number" &&
    (value.filename === undefined || typeof value.filename === "string")
  )
}

function isReaderPage(value: unknown): value is ReaderPage {
  if (!isRecord(value)) return false
  if (!Array.isArray(value.items) || !value.items.every(isReaderItem)) return false
  if (typeof value.more !== "boolean") return false
  if (
    value.more &&
    !(isRecord(value.next) && typeof value.next.id === "string" && typeof value.next.time === "number")
  )
    return false
  if (value.sessionExists !== undefined && typeof value.sessionExists !== "boolean") return false
  return Array.isArray(value.media) && value.media.every(isReaderMedia)
}

function isReaderPageJson(value: unknown): value is ReaderPageJson {
  if (!isRecord(value)) return false
  if (typeof value.json !== "string" || typeof value.more !== "boolean") return false
  if (value.sessionExists !== undefined && typeof value.sessionExists !== "boolean") return false
  return Array.isArray(value.media) && value.media.every(isReaderMedia)
}

function isReaderParts(value: unknown): value is ReaderParts {
  if (!isRecord(value)) return false
  return Array.isArray(value.parts) && Array.isArray(value.media) && value.media.every(isReaderMedia)
}

function isMediaBlob(value: unknown): value is MediaBlob {
  return (
    isRecord(value) &&
    typeof value.url === "string" &&
    typeof value.mime === "string" &&
    typeof value.bytes === "number"
  )
}

/**
 * Shared fail-closed reader call (CONTRACT-reader.md §2.6): the reader kill
 * switch short-circuits to the TS arm, capability selection is fail-closed via
 * getReaderDriver, and any throw or non-conforming payload drops the handle and
 * returns undefined so the caller serves the TS reference arm instead of handing
 * an illegal result to consumers.
 */
function nativeReader<T>(
  dbPath: string,
  sessionID: string,
  call: (driver: ReaderDriver, handle: number) => unknown,
  valid: (value: unknown) => value is T,
  guard?: () => boolean,
): T | undefined {
  if (process.env.CHIMERA_SESSION_DATA_READER === "0") return
  if (guard && !guard()) return
  const driver = getReaderDriver()
  if (!driver) return
  const key = historyKey(dbPath, sessionID)
  const handle = syncHistoryHandle(dbPath, sessionID)
  if (handle === undefined) return
  const entry = currentHistory(key, handle)
  if (!entry) return
  try {
    const result = useHistory(entry, () => call(driver, handle))
    if (!valid(result)) {
      dropHistory(key)
      return
    }
    return result
  } catch {
    dropHistory(key)
    return
  }
}

export function readNativePage(dbPath: string, sessionID: string, options: ReaderPageOptions) {
  return nativeReader(dbPath, sessionID, (driver, handle) => driver.readerPage(handle, options), isReaderPage)
}

/** Additive raw-passthrough page read (CONTRACT-reader.md §2.7). Gated on the
 * reader.page-json.v1 capability via readerJsonSupported; a missing json face
 * falls back to readNativePage, then the TS reference arm. */
export function readNativePageJson(dbPath: string, sessionID: string, options: ReaderPageOptions) {
  return nativeReader(
    dbPath,
    sessionID,
    (driver, handle) => driver.readerPageJson!(handle, options),
    isReaderPageJson,
    readerJsonSupported,
  )
}

export function readNativeParts(dbPath: string, sessionID: string, messageID: string, media?: "full" | "omit") {
  return nativeReader(
    dbPath,
    sessionID,
    (driver, handle) => driver.readerParts(handle, messageID, media),
    isReaderParts,
  )
}

export function readNativePartsTail(
  dbPath: string,
  sessionID: string,
  messageID: string,
  limit: number,
  media?: "full" | "omit",
) {
  return nativeReader(
    dbPath,
    sessionID,
    (driver, handle) => driver.readerPartsTail(handle, messageID, limit, media),
    isReaderParts,
  )
}

export function readNativeMediaBlob(dbPath: string, sessionID: string, partID: string, attachmentIndex?: number) {
  return nativeReader(
    dbPath,
    sessionID,
    (driver, handle) => driver.readerMediaBlob(handle, partID, attachmentIndex),
    isMediaBlob,
  )
}

export function disableNativeWriter(dbPath: string, sessionID: string) {
  blockedWriters.add(historyKey(dbPath, sessionID))
  disableNativeHistory(dbPath, sessionID)
}

export function isNativeWriterDisabled(dbPath: string, sessionID: string) {
  return blockedWriters.has(historyKey(dbPath, sessionID))
}

export function disableNativeHistory(dbPath: string, sessionID: string) {
  const key = historyKey(dbPath, sessionID)
  blockedHistories.add(key)
  dropHistory(key)
}

export function invalidateNativeHistory(dbPath: string, sessionID: string) {
  dropHistory(historyKey(dbPath, sessionID))
}

export function resetNativeHistoriesForTests() {
  for (const key of [...histories.keys()]) dropHistory(key)
  blockedHistories.clear()
  blockedWriters.clear()
}

export async function spoolChunks(
  driver: SpoolDriver,
  options: SpoolOptions,
  chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
) {
  const id = driver.spoolStart(options)
  try {
    for await (const chunk of chunks) await driver.spoolAppend(id, chunk)
    return await driver.spoolFinish(id)
  } catch (error) {
    driver.spoolAbort(id)
    throw error
  }
}

export function stringChunks(text: string, chunkBytes = 64 * 1024): Iterable<Uint8Array> {
  const bytes = Buffer.from(text, "utf-8")
  return {
    *[Symbol.iterator]() {
      for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
        yield bytes.subarray(offset, Math.min(offset + chunkBytes, bytes.length))
      }
    },
  }
}

export * as SessionDataPlane from "./data-plane"
/**
 * Await the reader replica build so the next synchronous read can use the
 * native arm. Production warms the handle through the writer path; this is the
 * explicit pre-warm used by parity tests and any caller that wants a sync read
 * to hit native on the first call.
 */
export function warmNativeHistory(dbPath: string, sessionID: string) {
  return historyHandle(dbPath, sessionID)
}

