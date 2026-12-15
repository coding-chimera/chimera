import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"

export const DB_INLINE_MAX_BYTES = 2048
export const ATTACHMENT_INLINE_MAX_BYTES = 4096
export const PREVIEW_MAX_BYTES = 1024
export const DEFAULT_SESSION_SPOOL_TTL_MS = 7 * 24 * 60 * 60 * 1000

const LINUX_TMPFS_MAGIC = 0x01021994
const SPOOL_ATTACHMENT_PREFIX = "chimera-spool://attachment/"

type StatFsLike = { type?: number | bigint }
type StatFsFn = (target: string) => StatFsLike

let cachedDefaultRootKey: string | undefined
let cachedDefaultRoot: string | undefined

function sanitizeSegment(value: string) {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_")
}

export function isLinuxTmpfs(
  dir: string,
  options?: { platform?: NodeJS.Platform; statfs?: StatFsFn },
): boolean {
  const platform = options?.platform ?? process.platform
  if (platform !== "linux") return false
  const statfs = options?.statfs ?? ((target: string) => fs.statfsSync(target))
  try {
    const stat = statfs(dir)
    return Number(stat.type) === LINUX_TMPFS_MAGIC
  } catch {
    return true
  }
}

export function resolveRoot(options?: {
  platform?: NodeJS.Platform
  tmpdir?: string
  cacheDir?: string
  uid?: number | string
  statfs?: StatFsFn
}): string {
  if (!options) {
    const override = process.env.CHIMERA_TOOL_SPOOL_DIR?.trim()
    if (override) return path.resolve(override)
  }

  const platform = options?.platform ?? process.platform
  const tmpdir = options?.tmpdir ?? os.tmpdir()
  const cacheDir = options?.cacheDir ?? Global.Path.cache
  const uid = options?.uid ?? (typeof process.getuid === "function" ? process.getuid() : "user")
  const cacheKey = `${platform}\u0000${tmpdir}\u0000${cacheDir}\u0000${uid}`

  if (!options && cachedDefaultRootKey === cacheKey && cachedDefaultRoot) {
    return cachedDefaultRoot
  }

  const resolved =
    platform === "darwin" || (platform === "linux" && !isLinuxTmpfs(tmpdir, { platform, statfs: options?.statfs }))
      ? path.join(tmpdir, `chimera-${uid}`, "tool-results")
      : path.join(cacheDir, "tool-results")

  if (!options) {
    cachedDefaultRootKey = cacheKey
    cachedDefaultRoot = resolved
  }

  return resolved
}

export function sessionDir(sessionID: string): string {
  return path.join(resolveRoot(), sanitizeSegment(sessionID))
}

export function partOutputPath(sessionID: string, partID: string): string {
  return path.join(sessionDir(sessionID), `${sanitizeSegment(partID)}.out`)
}

export function partAttachmentPath(sessionID: string, partID: string, index: number): string {
  return path.join(sessionDir(sessionID), `${sanitizeSegment(partID)}.att-${index}.dat`)
}

export function isPersistedOutput(text: string): boolean {
  return text.startsWith("<persisted-output ") && text.endsWith("</persisted-output>")
}

export function isSpooledAttachmentUrl(url: string): boolean {
  return url.startsWith(SPOOL_ATTACHMENT_PREFIX)
}

function sliceUtf8Head(buf: Buffer, maxBytes: number): string {
  let end = Math.min(buf.length, maxBytes)
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--
  return buf.subarray(0, end).toString("utf8")
}

function sliceUtf8Tail(buf: Buffer, maxBytes: number): string {
  let start = Math.max(0, buf.length - maxBytes)
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++
  return buf.subarray(start).toString("utf8")
}

function countLines(text: string): number {
  if (text.length === 0) return 0
  let lines = 1
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++
  }
  return lines
}

function boundedPreview(text: string, maxBytes = PREVIEW_MAX_BYTES): string {
  const buf = Buffer.from(text, "utf8")
  if (buf.length <= maxBytes) return text
  const half = Math.max(64, Math.floor((maxBytes - 48) / 2))
  const head = sliceUtf8Head(buf, half)
  const tail = sliceUtf8Tail(buf, half)
  const omitted = Math.max(0, buf.length - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8"))
  return `${head}\n...[omitted ${omitted} bytes]...\n${tail}`
}

export function spoolOutput(sessionID: string, partID: string, output: string): string {
  if (isPersistedOutput(output)) return output
  const bytes = Buffer.byteLength(output, "utf8")
  if (bytes <= DB_INLINE_MAX_BYTES) return output
  const target = partOutputPath(sessionID, partID)
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, output, "utf8")
  } catch {
    return output
  }
  const lines = countLines(output)
  const preview = boundedPreview(output, PREVIEW_MAX_BYTES)
  return `<persisted-output path="${target}" bytes="${bytes}" lines="${lines}">\n${preview}\n</persisted-output>`
}

export function hydrateOutput(sessionID: string, partID: string, storedOutput: string): string {
  if (!isPersistedOutput(storedOutput)) return storedOutput
  try {
    return fs.readFileSync(partOutputPath(sessionID, partID), "utf8")
  } catch {
    return storedOutput
  }
}

export function spoolAttachmentUrl(sessionID: string, partID: string, index: number, url: string): string {
  if (!url.startsWith("data:") || url.length <= ATTACHMENT_INLINE_MAX_BYTES) return url
  const target = partAttachmentPath(sessionID, partID, index)
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, url, "utf8")
    return `${SPOOL_ATTACHMENT_PREFIX}${sanitizeSegment(partID)}/${index}`
  } catch {
    return url
  }
}

export function hydrateAttachmentUrlFromSpool(
  sessionID: string,
  partID: string,
  index: number,
  storedUrl: string,
): string | undefined {
  if (!isSpooledAttachmentUrl(storedUrl)) return storedUrl
  const suffix = storedUrl.slice(SPOOL_ATTACHMENT_PREFIX.length)
  const slash = suffix.lastIndexOf("/")
  const parsed = slash >= 0 ? Number.parseInt(suffix.slice(slash + 1), 10) : index
  const targetIndex = Number.isInteger(parsed) && parsed >= 0 ? parsed : index
  try {
    return fs.readFileSync(partAttachmentPath(sessionID, partID, targetIndex), "utf8")
  } catch {
    return undefined
  }
}

export function unlinkPart(sessionID: string, partID: string): void {
  const safePart = sanitizeSegment(partID)
  try {
    fs.rmSync(partOutputPath(sessionID, partID), { force: true })
  } catch {
    // best-effort cleanup
  }
  const dir = sessionDir(sessionID)
  try {
    const entries = fs.readdirSync(dir)
    const prefix = `${safePart}.att-`
    for (const entry of entries) {
      if (entry.startsWith(prefix) && entry.endsWith(".dat")) {
        fs.rmSync(path.join(dir, entry), { force: true })
      }
    }
  } catch {
    // session spool dir absent or unreadable
  }
}

export function removeSession(sessionID: string): void {
  try {
    fs.rmSync(sessionDir(sessionID), { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
}

export function sweepExpiredSessions(options?: {
  now?: number
  maxAgeMs?: number
  protectedSessionIDs?: ReadonlySet<string>
}): number {
  const root = resolveRoot()
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return 0
  }
  const cutoff = (options?.now ?? Date.now()) - (options?.maxAgeMs ?? DEFAULT_SESSION_SPOOL_TTL_MS)
  let removed = 0
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (options?.protectedSessionIDs?.has(entry.name)) continue
    const full = path.join(root, entry.name)
    try {
      const stat = fs.statSync(full)
      if (stat.mtimeMs >= cutoff) continue
      fs.rmSync(full, { recursive: true, force: true })
      removed++
    } catch {
      // ignore concurrent deletion
    }
  }
  return removed
}

export * as ToolSpool from "./tool-spool"
