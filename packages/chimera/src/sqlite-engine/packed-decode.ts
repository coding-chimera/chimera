/**
 * Packed read wire decoder — shared TS half of the sqlite bridge "packed-read"
 * capability (`sqliteBridgeAllPacked` / `sqliteBridgeValuesPacked`).
 *
 * Byte-for-byte coupled to `chimera-session-data/src/sqlite_bridge.rs`.
 * Pure stdlib leaf so `graph/`, `storage/`, `session/`, and `cli/` can share
 * the decoder without crossing module layering boundaries.
 */

export const PACKED_LAYOUT_VERSION = 1
export const PACKED_HEADER_SIZE = 32
export const PACKED_CELL_SIZE = 12
const PACKED_NAME_ENTRY_SIZE = 8
const PACKED_FLAG_COLUMN_NAMES = 1
const PACKED_TAG_NULL = 0
const PACKED_TAG_F64 = 1
const PACKED_TAG_TEXT = 2
const PACKED_TAG_BLOB = 3
const PACKED_NONE = 0xffffffff

function fail(message: string): never {
  throw new Error(`sqlite bridge packed decode: ${message}`)
}

const textDecoder = new TextDecoder()

interface PackedHeader {
  flags: number
  columnCount: number
  rowCount: number
  gridOffset: number
  namesOffset: number
  namesLen: number
  arenaOffset: number
  arenaLen: number
}

function decodePackedHeader(buf: Uint8Array): PackedHeader {
  if (buf.length < PACKED_HEADER_SIZE) fail(`buffer too short: ${buf.length} < ${PACKED_HEADER_SIZE}`)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const version = view.getUint8(0)
  if (version !== PACKED_LAYOUT_VERSION) {
    fail(`wire layout version ${version} != expected ${PACKED_LAYOUT_VERSION}`)
  }
  const flags = view.getUint8(1)
  const columnCount = view.getUint16(2, true)
  const rowCount = view.getUint32(4, true)
  const gridOffset = view.getUint32(8, true)
  const gridLen = view.getUint32(12, true)
  const namesOffset = view.getUint32(16, true)
  const namesLen = view.getUint32(20, true)
  const arenaOffset = view.getUint32(24, true)
  const arenaLen = view.getUint32(28, true)

  const hasColumnNames = (flags & PACKED_FLAG_COLUMN_NAMES) !== 0
  if (hasColumnNames) {
    if (namesLen !== columnCount * PACKED_NAME_ENTRY_SIZE) {
      fail(`names_len ${namesLen} != column_count ${columnCount} * ${PACKED_NAME_ENTRY_SIZE}`)
    }
    if (namesOffset !== PACKED_HEADER_SIZE) fail(`names_offset ${namesOffset} != ${PACKED_HEADER_SIZE}`)
  } else {
    if (namesLen !== 0) fail(`names_len ${namesLen} != 0 for a values-shape buffer`)
    if (namesOffset !== PACKED_NONE) fail(`names_offset ${namesOffset} != NONE for a values-shape buffer`)
  }
  if (gridLen !== rowCount * columnCount * PACKED_CELL_SIZE) {
    fail(`grid_len ${gridLen} != row_count ${rowCount} * column_count ${columnCount} * ${PACKED_CELL_SIZE}`)
  }
  if (gridOffset !== PACKED_HEADER_SIZE + namesLen) fail(`grid_offset ${gridOffset} != ${PACKED_HEADER_SIZE + namesLen}`)
  if (arenaOffset !== gridOffset + gridLen) fail(`arena_offset ${arenaOffset} != ${gridOffset + gridLen}`)
  if (buf.length !== arenaOffset + arenaLen) fail(`buffer length ${buf.length} != arena end ${arenaOffset + arenaLen}`)
  return { flags, columnCount, rowCount, gridOffset, namesOffset, namesLen, arenaOffset, arenaLen }
}

function arenaText(buf: Uint8Array, header: PackedHeader) {
  const arena = buf.subarray(header.arenaOffset, header.arenaOffset + header.arenaLen)
  const whole = header.arenaLen > 0 ? textDecoder.decode(arena) : ""
  if (whole.length === header.arenaLen) {
    return (off: number, len: number) => whole.slice(off, off + len)
  }
  return (off: number, len: number) =>
    textDecoder.decode(buf.subarray(header.arenaOffset + off, header.arenaOffset + off + len))
}

function decodeCell(
  view: DataView,
  buf: Uint8Array,
  header: PackedHeader,
  at: number,
  text: (off: number, len: number) => string,
): unknown {
  const tag = view.getUint8(header.gridOffset + at)
  const payload = header.gridOffset + at + 4
  if (tag === PACKED_TAG_NULL) return null
  if (tag === PACKED_TAG_F64) return view.getFloat64(payload, true)
  const off = view.getUint32(payload, true)
  const len = view.getUint32(payload + 4, true)
  if (tag === PACKED_TAG_TEXT) return text(off, len)
  if (tag === PACKED_TAG_BLOB) {
    return buf.slice(header.arenaOffset + off, header.arenaOffset + off + len)
  }
  return fail(`unknown cell tag ${tag} at grid offset ${at}`)
}

function readColumns(
  view: DataView,
  header: PackedHeader,
  text: (off: number, len: number) => string,
): string[] {
  if ((header.flags & PACKED_FLAG_COLUMN_NAMES) === 0) {
    fail("buffer carries no column names but all() shape was requested")
  }
  const columns: string[] = new Array(header.columnCount)
  for (let i = 0; i < header.columnCount; i++) {
    const entry = header.namesOffset + i * PACKED_NAME_ENTRY_SIZE
    columns[i] = text(view.getUint32(entry, true), view.getUint32(entry + 4, true))
  }
  return columns
}

export function decodePackedAll(buf: Uint8Array): Record<string, unknown>[] {
  const header = decodePackedHeader(buf)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const text = arenaText(buf, header)
  const columns = readColumns(view, header, text)
  const rows: Record<string, unknown>[] = new Array(header.rowCount)
  for (let r = 0; r < header.rowCount; r++) {
    const row: Record<string, unknown> = {}
    const base = r * header.columnCount * PACKED_CELL_SIZE
    for (let col = 0; col < header.columnCount; col++) {
      row[columns[col]!] = decodeCell(view, buf, header, base + col * PACKED_CELL_SIZE, text)
    }
    rows[r] = row
  }
  return rows
}

export function* iteratePackedAll(buf: Uint8Array): IterableIterator<Record<string, unknown>> {
  const header = decodePackedHeader(buf)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const text = arenaText(buf, header)
  const columns = readColumns(view, header, text)
  for (let r = 0; r < header.rowCount; r++) {
    const row: Record<string, unknown> = {}
    const base = r * header.columnCount * PACKED_CELL_SIZE
    for (let col = 0; col < header.columnCount; col++) {
      row[columns[col]!] = decodeCell(view, buf, header, base + col * PACKED_CELL_SIZE, text)
    }
    yield row
  }
}

export function decodePackedValues(buf: Uint8Array): unknown[][] {
  const header = decodePackedHeader(buf)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const text = arenaText(buf, header)
  const rows: unknown[][] = new Array(header.rowCount)
  for (let r = 0; r < header.rowCount; r++) {
    const row: unknown[] = new Array(header.columnCount)
    const base = r * header.columnCount * PACKED_CELL_SIZE
    for (let col = 0; col < header.columnCount; col++) {
      row[col] = decodeCell(view, buf, header, base + col * PACKED_CELL_SIZE, text)
    }
    rows[r] = row
  }
  return rows
}
