import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { gzipSync } from "node:zlib"
import { Flag } from "@opencode-ai/core/flag/flag"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Effect } from "effect"
import { HttpServerResponse } from "effect/unstable/http"
import { csp, cspForHtml } from "./ui"

declare const CHIMERA_BUNDLED_RUNTIME: boolean | undefined

const WEBUI_PACKAGE_NAMES = ["@coding-chimera/chimera-webui", "chimera-webui"] as const
const EXTERNAL_STAT_TTL_MS = 1000

const MISSING_EMBEDDED_NEW_WEB_UI_MESSAGE =
  "Chimera NewWeb assets are not installed. Install @coding-chimera/chimera-webui, set CHIMERA_WEBUI_DIR to a built NewWeb dist directory, or run the NewWeb dev server separately."

/**
 * `assets/*` filenames carry a content hash from the WebUI build, so a release
 * can never mutate one; everything else (the SPA document, manifest, service
 * worker, icons) has to revalidate because its name is stable across releases.
 */
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable"
const REVALIDATE_CACHE_CONTROL = "no-cache"
/** Mirrors the server compression middleware threshold. */
const GZIP_MIN_BYTES = 1024
/** Upper bound for cached asset bytes (raw + gzip) per process. */
const CACHE_BYTE_BUDGET = 64 * 1024 * 1024

type CachedAsset = {
  body: Uint8Array
  etag: string
  headers: Headers
  gzip?: Uint8Array
  bytes: number
}

type CachedExternalManifest = {
  distDir: string
  stamp: string
  checkedAt: number
  manifest: Record<string, string>
}

// Keyed by cache policy + file path, so a document and an asset can never
// share an entry. Reset wholesale when a different manifest is served, which
// keeps test manifests and hot-upgraded `@coding-chimera/chimera-webui`
// installs from serving stale bytes without restarting `chimera web`.
const assets = new Map<string, CachedAsset>()
let manifest: Record<string, string> | undefined
let cachedBytes = 0
let cachedExternal: CachedExternalManifest | undefined

async function resolveDistDirectory(candidate: string): Promise<string | null> {
  const directIndex = path.join(candidate, "index.html")
  const directStat = await fs.stat(directIndex).catch(() => null)
  if (directStat?.isFile()) return candidate

  const nestedDist = path.join(candidate, "dist")
  const nestedStat = await fs.stat(path.join(nestedDist, "index.html")).catch(() => null)
  if (nestedStat?.isFile()) return nestedDist

  return null
}

async function discoverExecAdjacentWebUiDir(execPath = process.execPath): Promise<string | null> {
  let current = path.dirname(execPath)
  for (;;) {
    for (const pkgName of WEBUI_PACKAGE_NAMES) {
      const sibling = path.join(current, pkgName, "dist")
      const siblingStat = await fs.stat(path.join(sibling, "index.html")).catch(() => null)
      if (siblingStat?.isFile()) return sibling

      const nested = path.join(current, "node_modules", pkgName, "dist")
      const nestedStat = await fs.stat(path.join(nested, "index.html")).catch(() => null)
      if (nestedStat?.isFile()) return nested
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

async function resolveWebUiDistDir(): Promise<string | null> {
  const explicitDir = Flag.OPENCODE_WEBUI_DIR?.trim()
  if (explicitDir) {
    return resolveDistDirectory(path.resolve(explicitDir))
  }

  const launcherDir = Flag.OPENCODE_WEBUI_PACKAGE_DIR?.trim()
  if (launcherDir) {
    const resolved = await resolveDistDirectory(path.resolve(launcherDir))
    if (resolved) return resolved
  }

  const adjacent = await discoverExecAdjacentWebUiDir()
  if (adjacent) return adjacent

  if (typeof CHIMERA_BUNDLED_RUNTIME === "undefined") {
    const checkoutDist = path.resolve(import.meta.dir, "../../../../newweb/dist")
    const resolved = await resolveDistDirectory(checkoutDist)
    if (resolved) return resolved
  }

  return null
}

export async function loadNewWebUIManifestFromDir(
  distDir: string,
  options?: { forceRefresh?: boolean },
): Promise<Record<string, string> | null> {
  const normalizedDir = path.resolve(distDir)
  const now = performance.now()
  if (
    !options?.forceRefresh &&
    cachedExternal &&
    cachedExternal.distDir === normalizedDir &&
    now - cachedExternal.checkedAt < EXTERNAL_STAT_TTL_MS
  ) {
    return cachedExternal.manifest
  }

  const indexStat = await fs.stat(path.join(normalizedDir, "index.html")).catch(() => null)
  if (!indexStat?.isFile()) return null

  const stamp = `${normalizedDir}\u0000${indexStat.mtimeMs}\u0000${indexStat.size}`
  if (!options?.forceRefresh && cachedExternal && cachedExternal.distDir === normalizedDir && cachedExternal.stamp === stamp) {
    cachedExternal.checkedAt = now
    return cachedExternal.manifest
  }

  const entries = await fs.readdir(normalizedDir, { recursive: true, withFileTypes: true }).catch(() => null)
  if (!entries) return null

  const nextManifest: Record<string, string> = {}
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.endsWith(".map")) continue
    const fullPath = path.join(entry.parentPath, entry.name)
    const rel = path.relative(normalizedDir, fullPath).replaceAll("\\", "/")
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue
    nextManifest[rel] = fullPath
  }

  if (!Object.hasOwn(nextManifest, "index.html")) return null

  cachedExternal = {
    distDir: normalizedDir,
    stamp,
    checkedAt: now,
    manifest: nextManifest,
  }
  return nextManifest
}

export function resetNewWebUICache() {
  cachedExternal = undefined
  manifest = undefined
  assets.clear()
  cachedBytes = 0
}

export async function embeddedNewWebUI(): Promise<Record<string, string> | null> {
  if (Flag.OPENCODE_DISABLE_EMBEDDED_WEB_UI) return null
  const distDir = await resolveWebUiDistDir()
  if (!distDir) return null
  return loadNewWebUIManifestFromDir(distDir)
}

export function newWebAssetPath(requestPath: string) {
  const stripped = requestPath.replace(/^\//, "")
  if (!stripped) return "index.html"
  return stripped
}

export function resolveNewWebUIFile(requestPath: string, embeddedWebUI: Record<string, string>) {
  const assetPath = newWebAssetPath(requestPath)
  const file = Object.hasOwn(embeddedWebUI, assetPath) ? embeddedWebUI[assetPath] : undefined
  if (file) return file
  if (assetPath.startsWith("assets/") || assetPath.split("/").at(-1)?.includes(".")) return null
  return Object.hasOwn(embeddedWebUI, "index.html") ? embeddedWebUI["index.html"]! : null
}

function missingEmbeddedNewWebUI() {
  return HttpServerResponse.text(MISSING_EMBEDDED_NEW_WEB_UI_MESSAGE, {
    status: 503,
    headers: new Headers({
      "content-type": "text/plain; charset=utf-8",
      "content-security-policy": csp(),
    }),
  })
}

function notFound() {
  return HttpServerResponse.jsonUnsafe({ error: "Not Found" }, { status: 404 })
}

function isCompressible(mime: string) {
  return (
    mime.startsWith("text/") ||
    mime === "application/javascript" ||
    mime === "application/json" ||
    mime === "application/manifest+json" ||
    mime === "image/svg+xml"
  )
}

function evict(needed: number) {
  for (const key of assets.keys()) {
    if (cachedBytes + needed <= CACHE_BYTE_BUDGET) return
    const entry = assets.get(key)
    assets.delete(key)
    if (entry) cachedBytes -= entry.bytes
  }
}

function cacheAsset(key: string, file: string, assetPath: string, body: Uint8Array) {
  const mime = AppFileSystem.mimeType(file)
  const etag = `"${createHash("sha256").update(body).digest("base64url").slice(0, 32)}"`
  const headers = new Headers({
    "content-type": mime,
    "cache-control": assetPath.startsWith("assets/") ? IMMUTABLE_CACHE_CONTROL : REVALIDATE_CACHE_CONTROL,
    etag,
  })
  if (isCompressible(mime)) headers.set("vary", "accept-encoding")
  // The CSP hashes the document's inline scripts, so it is derived once per
  // asset instead of on every request.
  if (mime.startsWith("text/html")) headers.set("content-security-policy", cspForHtml(new TextDecoder().decode(body)))

  const entry: CachedAsset = { body, etag, headers, bytes: body.byteLength }
  evict(entry.bytes)
  assets.set(key, entry)
  cachedBytes += entry.bytes
  return entry
}

function gzipOf(entry: CachedAsset) {
  if (entry.gzip) return entry.gzip
  const gzip = gzipSync(entry.body)
  // Serving a larger body than the raw one would be a regression, so only the
  // paying variant is cached.
  if (gzip.byteLength >= entry.body.byteLength) return gzip
  evict(gzip.byteLength)
  entry.gzip = gzip
  entry.bytes += gzip.byteLength
  cachedBytes += gzip.byteLength
  return gzip
}

function matchesEtag(header: string | undefined, etag: string) {
  if (!header) return false
  if (header.trim() === "*") return true
  return header.split(",").some((candidate) => candidate.trim() === etag)
}

export type NewWebAsset = {
  status: number
  headers: Headers
  /** Absent for a 304, which must not carry a body. */
  body?: Uint8Array
}

type RequestHeaders = { headers?: Record<string, string | undefined> }

function assetResult(entry: CachedAsset, request?: RequestHeaders): NewWebAsset {
  if (matchesEtag(request?.headers?.["if-none-match"], entry.etag)) {
    return { status: 304, headers: entry.headers }
  }

  const mime = entry.headers.get("content-type") ?? ""
  if (
    entry.body.byteLength >= GZIP_MIN_BYTES &&
    isCompressible(mime) &&
    request?.headers?.["accept-encoding"]?.toLowerCase().includes("gzip")
  ) {
    const gzip = gzipOf(entry)
    if (gzip.byteLength < entry.body.byteLength) {
      // Setting content-encoding makes both compression middlewares (the Effect
      // one and hono/compress) skip the response, so a cached asset is never
      // re-gzipped per request.
      const headers = new Headers(entry.headers)
      headers.set("content-encoding", "gzip")
      return { status: 200, headers, body: gzip }
    }
  }

  return { status: 200, headers: entry.headers, body: entry.body }
}

function syncManifest(embeddedWebUI: Record<string, string>) {
  if (manifest === embeddedWebUI) return
  manifest = embeddedWebUI
  assets.clear()
  cachedBytes = 0
}

function assetKey(requestPath: string, file: string) {
  return `${newWebAssetPath(requestPath).startsWith("assets/") ? "immutable" : "revalidate"}\u0000${file}`
}

/**
 * Cached response for a WebUI asset, or undefined when its bytes are not
 * cached yet and the caller has to read them with its own filesystem and pass
 * them to `cacheNewWebAsset`. Both HTTP backends share this policy so their
 * cache headers cannot drift apart.
 */
export function cachedNewWebAsset(requestPath: string, embeddedWebUI: Record<string, string>, request?: RequestHeaders) {
  syncManifest(embeddedWebUI)
  const file = resolveNewWebUIFile(requestPath, embeddedWebUI)
  if (!file) return
  const hit = assets.get(assetKey(requestPath, file))
  if (!hit) return
  return assetResult(hit, request)
}

/** Cache freshly read asset bytes and build this request's response. */
export function cacheNewWebAsset(
  requestPath: string,
  embeddedWebUI: Record<string, string>,
  file: string,
  body: Uint8Array,
  request?: RequestHeaders,
) {
  syncManifest(embeddedWebUI)
  return assetResult(cacheAsset(assetKey(requestPath, file), file, newWebAssetPath(requestPath), body), request)
}

function effectResponse(asset: NewWebAsset) {
  if (!asset.body) return HttpServerResponse.empty({ status: asset.status, headers: asset.headers })
  return HttpServerResponse.raw(asset.body, { status: asset.status, headers: asset.headers })
}

export function serveEmbeddedNewWebUIEffect(
  requestPath: string,
  appFs: AppFileSystem.Interface,
  embeddedWebUI: Record<string, string>,
  request?: RequestHeaders,
) {
  const file = resolveNewWebUIFile(requestPath, embeddedWebUI)
  if (!file) return Effect.succeed(notFound())

  const hit = cachedNewWebAsset(requestPath, embeddedWebUI, request)
  if (hit) return Effect.succeed(effectResponse(hit))

  return appFs.readFile(file).pipe(
    Effect.map((body) => effectResponse(cacheNewWebAsset(requestPath, embeddedWebUI, file, body, request))),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(notFound())),
  )
}

export function serveNewWebUIEffect(
  request: { url: string; headers?: Record<string, string | undefined> },
  services: { fs: AppFileSystem.Interface },
) {
  return Effect.gen(function* () {
    const embeddedWebUI = yield* Effect.promise(() => embeddedNewWebUI())
    const requestPath = new URL(request.url, "http://localhost").pathname
    if (embeddedWebUI) return yield* serveEmbeddedNewWebUIEffect(requestPath, services.fs, embeddedWebUI, request)
    return missingEmbeddedNewWebUI()
  })
}

export { MISSING_EMBEDDED_NEW_WEB_UI_MESSAGE }
