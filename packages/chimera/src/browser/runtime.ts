export * as BrowserRuntime from "./runtime"

import { Context, Effect, FileSystem, Layer, Schema, Semaphore } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { pathToFileURL } from "url"
import { ulid } from "ulid"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { registerSessionRemoveHook } from "@/util/session-cleanup-hooks"
import { ProcessRegistry } from "@/chimera/process-registry"
import { BrowserArtifact } from "./artifact"
import { BrowserDiscovery } from "./discovery"
import { BrowserSnapshot } from "./snapshot"

export interface LaunchOptions {
  readonly cdpUrl?: string
  readonly executablePath?: string
  readonly headless?: boolean
  readonly locale?: string
  readonly timeout?: number
}

export interface OpenInput {
  readonly sessionID: string
  readonly url?: string
  readonly launch?: LaunchOptions
}

export interface TabInput {
  readonly sessionID: string
  readonly tabID?: string
}

export interface RefInput extends TabInput {
  readonly ref: string
  readonly timeout?: number
}

export interface TabInfo {
  readonly id: string
  readonly sessionID: string
  readonly url: string
  readonly title: string
  readonly current: boolean
}

export interface OpenResult extends TabInfo {
  /** True when this open relaunched the browser because an explicit launch.headless
   * conflicted with the live local connection; previous tabs were closed. */
  readonly relaunched?: boolean
}

export interface SnapshotResult extends BrowserSnapshot.Result {
  readonly tabID: string
  readonly generation: number
  readonly title: string
}

export interface EvaluateResult {
  readonly tabID: string
  readonly value: unknown
  readonly url: string
  readonly title: string
  readonly generation: number
}

export interface ScreenshotResult {
  readonly artifact: BrowserArtifact.Artifact
  readonly attachment: BrowserArtifact.Attachment
  /** Server-relative URL the WebUI can load the artifact from (markdown-friendly). */
  readonly url: string
}

export class RuntimeError extends Schema.TaggedErrorClass<RuntimeError>()("BrowserRuntimeError", {
  operation: Schema.String,
  message: Schema.String,
}) {}

export interface LocatorLike {
  readonly click: (options?: { readonly timeout?: number }) => Promise<void>
  readonly fill: (value: string, options?: { readonly timeout?: number }) => Promise<void>
}

export interface PageLike {
  readonly goto: (
    url: string,
    options?: {
      readonly timeout?: number
      readonly waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit"
    },
  ) => Promise<unknown>
  readonly url: () => string
  readonly title: () => Promise<string>
  readonly close: () => Promise<void>
  /** Lifecycle subscription; optional so page fakes can omit it. */
  readonly on?: (event: "close" | "crash", handler: () => void) => void
  readonly screenshot: (options?: { readonly fullPage?: boolean; readonly type?: "png" }) => Promise<Uint8Array>
  readonly locator: (selector: string) => LocatorLike
  readonly evaluate: <A>(expression: string) => Promise<A>
}

export interface BrowserContextLike {
  readonly newPage: () => Promise<PageLike>
  readonly close: () => Promise<void>
}

export interface BrowserLike {
  readonly newContext: (options?: { readonly locale?: string }) => Promise<BrowserContextLike>
  readonly close: () => Promise<void>
}

export interface Driver {
  readonly launch: (options: {
    readonly executablePath: string
    readonly headless: boolean
    readonly timeout: number
  }) => Promise<BrowserLike>
  readonly connectOverCDP: (endpoint: string, options?: { readonly timeout?: number }) => Promise<BrowserLike>
  /** Local browser process pid; null when the driver cannot observe one (e.g. remote CDP). */
  readonly pid: (browser: BrowserLike) => number | null
  /** Subscribe to the browser-level disconnect signal (headed window closed by the user). */
  readonly onDisconnected: (browser: BrowserLike, handler: () => void) => void
}

export interface Interface {
  readonly open: (input: OpenInput) => Effect.Effect<OpenResult, RuntimeError>
  readonly tabs: (sessionID: string) => Effect.Effect<readonly TabInfo[], RuntimeError>
  readonly select: (sessionID: string, tabID: string) => Effect.Effect<void, RuntimeError>
  readonly snapshot: (
    input: TabInput & { readonly options?: BrowserSnapshot.Options },
  ) => Effect.Effect<SnapshotResult, RuntimeError>
  readonly evaluate: (input: TabInput & { readonly script: string }) => Effect.Effect<EvaluateResult, RuntimeError>
  readonly click: (input: RefInput) => Effect.Effect<void, RuntimeError>
  readonly type: (input: RefInput & { readonly text: string }) => Effect.Effect<void, RuntimeError>
  readonly screenshot: (
    input: TabInput & { readonly fullPage?: boolean; readonly name?: string },
  ) => Effect.Effect<ScreenshotResult, RuntimeError>
  readonly closeTab: (input: TabInput) => Effect.Effect<void, RuntimeError>
  readonly closeSession: (sessionID: string) => Effect.Effect<void, RuntimeError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/BrowserRuntime") {}

type Connection = {
  readonly mode: "remote" | "local"
  readonly browser: BrowserLike
  readonly pid?: number
  /** Launch mode of a local connection; remote (CDP) has no headless concept. */
  readonly headless?: boolean
  registry?: { readonly projectRoot: string; readonly entryID: string }
  ownerSessionID?: string
}

// An explicit launch.headless request wins over a live local connection launched
// in the other mode: the browser must be relaunched headed/headless instead of
// silently reusing the mismatched connection. Undefined means "caller did not
// ask", which keeps the existing reuse behavior regardless of config/env drift.
const headlessConflict = (connection: Connection | undefined, launch: LaunchOptions) =>
  connection?.mode === "local" && launch.headless !== undefined && launch.headless !== connection.headless

type TabState = {
  readonly id: string
  readonly page: PageLike
  generation: number
  refs: Map<string, BrowserSnapshot.Target>
}

type SessionState = {
  readonly context: BrowserContextLike
  readonly tabs: Map<string, TabState>
  current?: string
}

type State = {
  readonly lock: Semaphore.Semaphore
  readonly sessions: Map<string, SessionState>
  connection?: Connection
  lastActivityAt: number
  idleTimer?: ReturnType<typeof setTimeout>
}

const DEFAULT_TIMEOUT = 15_000
const DEFAULT_BROWSER_IDLE_TIMEOUT_MS = 5 * 60_000

function browserIdleTimeoutMs() {
  const raw = process.env.CHIMERA_BROWSER_IDLE_TIMEOUT_MS
  if (raw === undefined || raw === "") return DEFAULT_BROWSER_IDLE_TIMEOUT_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_BROWSER_IDLE_TIMEOUT_MS
  return Math.floor(parsed)
}

// Descriptive command text for the session process registry entry of a locally
// launched browser (the registry row is shared with bash-tool child processes).
const BROWSER_PROCESS_COMMAND = "chromium (chimera browser)"

// playwright-core is external at build time (bun cannot inline its dynamic
// requires), so load it lazily: startup never touches it and a missing
// package surfaces as a per-operation RuntimeError instead of crashing.
const loadChromium = async () => {
  const entry = process.env.CHIMERA_PLAYWRIGHT_CORE_ENTRY
  if (entry) return ((await import(pathToFileURL(entry).href)) as typeof import("playwright-core")).chromium
  return (await import("playwright-core")).chromium
}

const PLAYWRIGHT_DRIVER: Driver = {
  launch: async (options) => (await loadChromium()).launch(options) as unknown as BrowserLike,
  connectOverCDP: async (endpoint, options) =>
    (await loadChromium()).connectOverCDP(endpoint, options) as unknown as BrowserLike,
  // playwright Browser.process() is null for CDP connections, so remote mode
  // never registers a pid it cannot observe.
  pid: (browser) => (browser as { process?: () => { pid?: number } | null }).process?.()?.pid ?? null,
  onDisconnected: (browser, handler) => {
    const emitter = browser as { on?: (event: "disconnected", listener: () => void) => void }
    emitter.on?.("disconnected", handler)
  },
}

export const layerWith = (driver: Driver) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const artifacts = yield* BrowserArtifact.Service
      const config = yield* Config.Service

      const attempt = <A>(operation: string, run: () => Promise<A>) =>
        Effect.tryPromise({
          try: run,
          catch: (cause) => new RuntimeError({ operation, message: errorMessage(cause) }),
        })

      const cleanupSession = (session: SessionState) =>
        Effect.gen(function* () {
          yield* Effect.forEach(
            Array.from(session.tabs.values()),
            (tab) => attempt("close tab", () => tab.page.close()).pipe(Effect.ignore),
            { concurrency: "unbounded" },
          )
          session.tabs.clear()
          yield* attempt("close browser context", () => session.context.close()).pipe(Effect.ignore)
        })

      const cleanupState = (current: State) =>
        Effect.gen(function* () {
          if (current.idleTimer) {
            clearTimeout(current.idleTimer)
            current.idleTimer = undefined
          }
          yield* Effect.forEach(Array.from(current.sessions.values()), cleanupSession, { concurrency: "unbounded" })
          current.sessions.clear()
          const connection = current.connection
          if (!connection) return
          current.connection = undefined
          yield* attempt("close browser connection", () => connection.browser.close()).pipe(Effect.ignore)
          const registry = connection.registry
          if (registry)
            yield* Effect.promise(() => ProcessRegistry.markExited(registry.projectRoot, registry.entryID, null)).pipe(
              Effect.catch(() => Effect.void),
            )
        })

      const touchIdleTimer = (current: State) => {
        current.lastActivityAt = Date.now()
        if (current.idleTimer) {
          clearTimeout(current.idleTimer)
          current.idleTimer = undefined
        }
        const timeoutMs = browserIdleTimeoutMs()
        if (timeoutMs <= 0 || !current.connection) return
        const schedule = (delay: number) => {
          current.idleTimer = setTimeout(() => {
            current.idleTimer = undefined
            const liveTimeout = browserIdleTimeoutMs()
            if (liveTimeout <= 0 || !current.connection) return
            const remaining = current.lastActivityAt + liveTimeout - Date.now()
            if (remaining > 0) {
              schedule(remaining)
              return
            }
            void Effect.runPromise(
              current.lock.withPermits(1)(
                Effect.gen(function* () {
                  if (!current.connection) return
                  const stillRemaining = current.lastActivityAt + liveTimeout - Date.now()
                  if (stillRemaining > 0) {
                    schedule(stillRemaining)
                    return
                  }
                  yield* cleanupState(current)
                }),
              ),
            ).catch(() => undefined)
          }, delay)
          current.idleTimer.unref?.()
        }
        schedule(timeoutMs)
      }

      const state = yield* InstanceState.make<State>(() =>
        Effect.gen(function* () {
          const current: State = {
            lock: Semaphore.makeUnsafe(1),
            sessions: new Map(),
            lastActivityAt: Date.now(),
          }
          const offRemove = registerSessionRemoveHook(async (sessionID) => {
            if (!current.sessions.has(sessionID)) return
            await Effect.runPromise(
              current.lock.withPermits(1)(
                Effect.gen(function* () {
                  const session = current.sessions.get(sessionID)
                  if (!session) return
                  yield* cleanupSession(session)
                  current.sessions.delete(sessionID)
                  touchIdleTimer(current)
                }),
              ),
            )
          })
          yield* Effect.addFinalizer(() => Effect.sync(offRemove).pipe(Effect.andThen(cleanupState(current))))
          return current
        }),
      )

      const connect = (endpoint: string, timeout: number) =>
        attempt("connect to browser CDP", () => driver.connectOverCDP(endpoint, { timeout }))

      const currentProjectRoot = () =>
        InstanceState.context.pipe(Effect.map((ctx) => (ctx.worktree === "/" ? ctx.directory : ctx.worktree)))

      // The connection is a per-directory singleton shared across sessions. When a
      // different session reuses it and the original registry entry is already
      // terminal/released (sweep, TTL, or session removal), re-register the live
      // browser pid under the new session so cross-session visibility and the kill
      // gate keep working. Degrade-open: registry trouble never blocks the browser.
      const refreshRegistryOwner = (connection: Connection, sessionID: string) =>
        Effect.gen(function* () {
          const pid = connection.pid
          if (connection.mode !== "local" || pid === undefined) return
          if (connection.ownerSessionID === sessionID) return
          const existing = connection.registry
          if (existing) {
            const rows = yield* Effect.promise(() => ProcessRegistry.getByPids(existing.projectRoot, [pid])).pipe(
              Effect.catch(() => Effect.succeed([] as ProcessRegistry.ProcessEntry[])),
            )
            if (rows.some((row) => row.id === existing.entryID && row.status === "running")) return
          }
          const projectRoot = yield* currentProjectRoot()
          const registered = yield* registerBrowserProcess(projectRoot, sessionID, pid)
          if (!registered) return
          connection.registry = { projectRoot, entryID: registered.id }
          connection.ownerSessionID = sessionID
        })

      const ensureConnection = (current: State, sessionID: string, launch: LaunchOptions = {}) =>
        current.lock.withPermits(1)(
          Effect.gen(function* () {
            const existing = current.connection
            if (existing && !headlessConflict(existing, launch)) {
              yield* refreshRegistryOwner(existing, sessionID)
              return { connection: existing, relaunched: false }
            }
            // The explicit headless request conflicts with the live local
            // connection: tear it down (closing every session's tabs) and relaunch
            // below. cleanupState drops current.connection before closing the old
            // browser, so the old onDisconnected callback's stale-connection guard
            // keeps its cleanup from racing this one.
            const relaunched = existing !== undefined
            if (relaunched) yield* cleanupState(current)
            const timeout = launch.timeout ?? DEFAULT_TIMEOUT
            const cdpUrl = launch.cdpUrl ?? process.env.CHIMERA_BROWSER_CDP_URL
            if (cdpUrl) {
              const connection = { mode: "remote" as const, browser: yield* connect(cdpUrl, timeout) }
              current.connection = connection
              return { connection, relaunched }
            }

            const discovered = yield* BrowserDiscovery.discover({
              executablePath: launch.executablePath ?? process.env.CHIMERA_BROWSER_EXECUTABLE_PATH,
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.mapError((cause) => new RuntimeError({ operation: "discover browser", message: cause.message })),
            )
            // Priority: explicit launch option > config browser.headless > env > headless.
            const configured = yield* config.get().pipe(
              Effect.map((info) => info.browser?.headless),
              Effect.catch(() => Effect.succeed(undefined)),
            )
            const headless = launch.headless ?? configured ?? process.env.CHIMERA_BROWSER_HEADLESS !== "false"
            const browser = yield* attempt("launch browser", () =>
              driver.launch({
                executablePath: discovered.path,
                headless,
                timeout,
              }),
            )
            const pid = driver.pid(browser)
            const connection: Connection = { mode: "local", browser, headless, ...(pid === null ? {} : { pid }) }
            current.connection = connection
            if (pid === null) return { connection, relaunched }
            // Session process registry: record the launched browser so concurrent
            // sessions see it, the kill gate covers it, and proc_notify can watch it.
            // Degrade-open exactly like the shell tool: failure never blocks launch.
            const projectRoot = yield* currentProjectRoot()
            const registered = yield* registerBrowserProcess(projectRoot, sessionID, pid)
            if (!registered) return { connection, relaunched }
            connection.registry = { projectRoot, entryID: registered.id }
            connection.ownerSessionID = sessionID
            driver.onDisconnected(browser, () => {
              void ProcessRegistry.markExited(projectRoot, registered.id, null).catch(() => undefined)
              // A headed window closed by the user kills every context; drop the dead
              // connection so the next open relaunches.
              if (current.connection !== connection) return
              current.connection = undefined
              current.sessions.clear()
            })
            return { connection, relaunched }
          }),
        )

      const getSession = (current: State, sessionID: string, launch?: LaunchOptions) =>
        Effect.gen(function* () {
          // A conflicting headless request must reach ensureConnection even when
          // this session already holds a context on the old browser; the teardown
          // clears current.sessions, so a fresh session is created below.
          if (!headlessConflict(current.connection, launch ?? {})) {
            const hit = current.sessions.get(sessionID)
            if (hit) return { session: hit, relaunched: false }
          }
          const ensured = yield* ensureConnection(current, sessionID, launch)
          const session: SessionState = {
            context: yield* attempt("create browser context", () =>
              ensured.connection.browser.newContext(launch?.locale ? { locale: launch.locale } : undefined),
            ),
            tabs: new Map<string, TabState>(),
          }
          current.sessions.set(sessionID, session)
          return { session, relaunched: ensured.relaunched }
        })

      const getTab = (current: State, input: TabInput) =>
        Effect.gen(function* () {
          const session = current.sessions.get(input.sessionID)
          if (!session)
            return yield* new RuntimeError({
              operation: "resolve tab",
              message: `Browser session not found: ${input.sessionID}`,
            })
          const id = input.tabID ?? session.current
          const tab = id ? session.tabs.get(id) : undefined
          if (!tab)
            return yield* new RuntimeError({
              operation: "resolve tab",
              message: `Browser tab not found for session: ${input.sessionID}`,
            })
          return { session, tab }
        })

      const info = (sessionID: string, session: SessionState, tab: TabState) =>
        Effect.gen(function* () {
          return {
            id: tab.id,
            sessionID,
            url: tab.page.url(),
            title: yield* attempt("read browser title", () => tab.page.title()),
            current: session.current === tab.id,
          } satisfies TabInfo
        })

      const invalidate = (tab: TabState) => {
        tab.generation += 1
        tab.refs.clear()
      }

      // A page can die (closed by the user, renderer crash) without the tab
      // being closed through closeTab, and every later info() probe then
      // rejects. Evict it and re-point `current` at the newest survivor so a
      // single dead tab cannot poison the whole session.
      const dropTab = (session: SessionState, tabID: string) => {
        session.tabs.delete(tabID)
        if (session.current !== tabID) return
        session.current = Array.from(session.tabs.keys()).at(-1)
      }

      // Enumerate with tolerance: a tab whose info() fails is dead, so evict it
      // and keep going. `current` flags are recomputed after eviction because
      // the surviving `current` may have been enumerated before the dead tab.
      const collectTabs = (sessionID: string, session: SessionState) =>
        Effect.forEach(Array.from(session.tabs.values()), (tab) =>
          info(sessionID, session, tab).pipe(
            Effect.catchCause(() =>
              Effect.sync(() => {
                dropTab(session, tab.id)
                return undefined
              }),
            ),
          ),
        ).pipe(
          Effect.map((tabs) =>
            tabs
              .filter((tab): tab is TabInfo => tab !== undefined)
              .map((tab) => ({ ...tab, current: session.current === tab.id })),
          ),
        )

      const watchTab = (session: SessionState, tab: TabState) => {
        const drop = () => dropTab(session, tab.id)
        tab.page.on?.("close", drop)
        tab.page.on?.("crash", drop)
      }

      return Service.of({
        open: Effect.fn("BrowserRuntime.open")(function* (input: OpenInput) {
          return yield* InstanceState.useEffect(state, (current) =>
            Effect.gen(function* () {
              touchIdleTimer(current)
              const resolved = yield* getSession(current, input.sessionID, input.launch)
              const page = yield* attempt("open browser tab", () => resolved.session.context.newPage())
              if (input.url)
                yield* attempt("navigate browser tab", () =>
                  page.goto(input.url!, {
                    timeout: input.launch?.timeout ?? DEFAULT_TIMEOUT,
                    waitUntil: "domcontentloaded",
                  }),
                ).pipe(
                  Effect.tapError(() => attempt("close failed browser tab", () => page.close()).pipe(Effect.ignore)),
                )
              const tab = { id: ulid(), page, generation: 0, refs: new Map<string, BrowserSnapshot.Target>() }
              resolved.session.tabs.set(tab.id, tab)
              resolved.session.current = tab.id
              watchTab(resolved.session, tab)
              const opened = yield* info(input.sessionID, resolved.session, tab).pipe(
                // Roll the half-open tab back out of the map so a failed probe
                // cannot leave an entry that poisons later enumeration.
                Effect.tapError(() => Effect.sync(() => dropTab(resolved.session, tab.id))),
              )
              touchIdleTimer(current)
              return resolved.relaunched ? { ...opened, relaunched: true } : opened
            }),
          )
        }),
        tabs: Effect.fn("BrowserRuntime.tabs")(function* (sessionID: string) {
          return yield* InstanceState.useEffect(state, (current) => {
            touchIdleTimer(current)
            const session = current.sessions.get(sessionID)
            if (!session) return Effect.succeed([])
            return collectTabs(sessionID, session)
          })
        }),
        select: Effect.fn("BrowserRuntime.select")(function* (sessionID: string, tabID: string) {
          return yield* InstanceState.useEffect(state, (current) =>
            Effect.gen(function* () {
              touchIdleTimer(current)
              const resolved = yield* getTab(current, { sessionID, tabID })
              resolved.session.current = resolved.tab.id
            }),
          )
        }),
        snapshot: Effect.fn("BrowserRuntime.snapshot")(function* (
          input: TabInput & { readonly options?: BrowserSnapshot.Options },
        ) {
          return yield* InstanceState.useEffect(state, (current) =>
            Effect.gen(function* () {
              touchIdleTimer(current)
              const resolved = yield* getTab(current, input)
              const roots = yield* attempt("collect browser snapshot", () =>
                resolved.tab.page.evaluate<readonly BrowserSnapshot.Node[]>(COLLECTOR_SCRIPT),
              )
              resolved.tab.generation += 1
              const rendered = scopeRefs(
                BrowserSnapshot.render({ url: resolved.tab.page.url(), roots }, input.options),
                resolved.tab.generation,
              )
              resolved.tab.refs = new Map(rendered.refs)
              touchIdleTimer(current)
              return {
                ...rendered,
                tabID: resolved.tab.id,
                generation: resolved.tab.generation,
                title: yield* attempt("read browser title", () => resolved.tab.page.title()),
              }
            }),
          )
        }),
        evaluate: Effect.fn("BrowserRuntime.evaluate")(function* (input: TabInput & { readonly script: string }) {
          return yield* InstanceState.useEffect(state, (current) =>
            Effect.gen(function* () {
              touchIdleTimer(current)
              const resolved = yield* getTab(current, input)
              const value = yield* attempt("evaluate browser script", () =>
                resolved.tab.page.evaluate<unknown>(input.script),
              ).pipe(Effect.ensuring(Effect.sync(() => invalidate(resolved.tab))))
              touchIdleTimer(current)
              return {
                tabID: resolved.tab.id,
                value,
                url: resolved.tab.page.url(),
                title: yield* attempt("read browser title", () => resolved.tab.page.title()),
                generation: resolved.tab.generation,
              }
            }),
          )
        }),
        click: Effect.fn("BrowserRuntime.click")(function* (input: RefInput) {
          return yield* InstanceState.useEffect(state, (current) =>
            Effect.gen(function* () {
              touchIdleTimer(current)
              const resolved = yield* getTab(current, input)
              const target = resolved.tab.refs.get(input.ref)
              if (!target)
                return yield* new RuntimeError({
                  operation: "click browser ref",
                  message: `Unknown or stale browser ref: ${input.ref}`,
                })
              yield* attempt("click browser ref", () =>
                resolved.tab.page.locator(target.id).click({ timeout: input.timeout ?? DEFAULT_TIMEOUT }),
              )
              invalidate(resolved.tab)
              touchIdleTimer(current)
            }),
          )
        }),
        type: Effect.fn("BrowserRuntime.type")(function* (input: RefInput & { readonly text: string }) {
          return yield* InstanceState.useEffect(state, (current) =>
            Effect.gen(function* () {
              touchIdleTimer(current)
              const resolved = yield* getTab(current, input)
              const target = resolved.tab.refs.get(input.ref)
              if (!target)
                return yield* new RuntimeError({
                  operation: "type into browser ref",
                  message: `Unknown or stale browser ref: ${input.ref}`,
                })
              yield* attempt("type into browser ref", () =>
                resolved.tab.page.locator(target.id).fill(input.text, { timeout: input.timeout ?? DEFAULT_TIMEOUT }),
              )
              invalidate(resolved.tab)
              touchIdleTimer(current)
            }),
          )
        }),
        screenshot: Effect.fn("BrowserRuntime.screenshot")(function* (
          input: TabInput & { readonly fullPage?: boolean; readonly name?: string },
        ) {
          return yield* InstanceState.useEffect(state, (current) =>
            Effect.gen(function* () {
              touchIdleTimer(current)
              const resolved = yield* getTab(current, input)
              const bytes = yield* attempt("capture browser screenshot", () =>
                resolved.tab.page.screenshot({ fullPage: input.fullPage ?? false, type: "png" }),
              )
              const artifact = yield* artifacts
                .write({
                  sessionID: input.sessionID,
                  kind: "screenshot",
                  name: input.name,
                  extension: "png",
                  mime: "image/png",
                  data: bytes,
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new RuntimeError({ operation: "write browser screenshot", message: errorMessage(cause) }),
                  ),
                )
              const attachment = yield* artifacts
                .attachment(artifact)
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new RuntimeError({ operation: "attach browser screenshot", message: errorMessage(cause) }),
                  ),
                )
              const url = yield* artifacts
                .urlPath({ sessionID: input.sessionID, filename: artifact.filename })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new RuntimeError({ operation: "resolve browser artifact url", message: errorMessage(cause) }),
                  ),
                )
              touchIdleTimer(current)
              return { artifact, attachment, url }
            }),
          )
        }),
        closeTab: Effect.fn("BrowserRuntime.closeTab")(function* (input: TabInput) {
          return yield* InstanceState.useEffect(state, (current) =>
            Effect.gen(function* () {
              touchIdleTimer(current)
              const resolved = yield* getTab(current, input)
              yield* attempt("close browser tab", () => resolved.tab.page.close())
              resolved.session.tabs.delete(resolved.tab.id)
              if (resolved.session.current === resolved.tab.id)
                resolved.session.current = resolved.session.tabs.keys().next().value
              if (resolved.session.tabs.size) return
              yield* attempt("close browser context", () => resolved.session.context.close())
              current.sessions.delete(input.sessionID)
              touchIdleTimer(current)
            }),
          )
        }),
        closeSession: Effect.fn("BrowserRuntime.closeSession")(function* (sessionID: string) {
          return yield* InstanceState.useEffect(state, (current) =>
            Effect.gen(function* () {
              touchIdleTimer(current)
              const session = current.sessions.get(sessionID)
              if (!session) return
              yield* cleanupSession(session)
              current.sessions.delete(sessionID)
              touchIdleTimer(current)
            }),
          )
        }),
      })
    }),
  )

export const layer = layerWith(PLAYWRIGHT_DRIVER)

export const defaultLayer = layer.pipe(
  Layer.provide(BrowserArtifact.defaultLayer),
  Layer.provide(NodeFileSystem.layer),
  Layer.provide(Config.defaultLayer),
)

const registerBrowserProcess = (projectRoot: string, sessionID: string, pid: number) =>
  Effect.promise(() =>
    ProcessRegistry.register({ projectRoot, sessionID, pid, pgid: null, command: BROWSER_PROCESS_COMMAND }),
  ).pipe(Effect.catch(() => Effect.succeed(undefined)))

function scopeRefs(result: BrowserSnapshot.Result, generation: number): BrowserSnapshot.Result {
  const prefix = `g${generation}`
  const refs = new Map(Array.from(result.refs, ([ref, target]) => [`${prefix}${ref}`, target] as const))
  return {
    ...result,
    text: result.text.replace(/\[ref=(e\d+)\]/g, (_match: string, ref: string) => `[ref=${prefix}${ref}]`),
    refs,
  }
}

function errorMessage(cause: unknown) {
  return cause instanceof globalThis.Error ? cause.message : String(cause)
}

const COLLECTOR_SCRIPT = `(() => {
  const interactiveRoles = new Set([
    "button", "checkbox", "combobox", "link", "listbox", "menuitem", "option", "radio", "searchbox",
    "slider", "spinbutton", "switch", "tab", "textbox", "treeitem"
  ])
  const roleFor = (element) => {
    const explicit = element.getAttribute("role")
    if (explicit) return explicit.split(/\\s+/)[0].toLowerCase()
    const tag = element.tagName.toLowerCase()
    if (tag === "button") return "button"
    if (tag === "a" && element.hasAttribute("href")) return "link"
    if (tag === "textarea") return "textbox"
    if (tag === "select") return element.multiple ? "listbox" : "combobox"
    if (tag === "img") return "img"
    if (/^h[1-6]$/.test(tag)) return "heading"
    if (tag === "nav") return "navigation"
    if (tag === "main") return "main"
    if (tag === "form") return "form"
    if (tag === "ul" || tag === "ol") return "list"
    if (tag === "li") return "listitem"
    if (tag === "table") return "table"
    if (tag === "tr") return "row"
    if (tag === "td") return "cell"
    if (tag === "th") return "columnheader"
    if (tag === "dialog") return "dialog"
    if (tag !== "input") return "generic"
    const type = (element.getAttribute("type") || "text").toLowerCase()
    if (type === "button" || type === "submit" || type === "reset") return "button"
    if (type === "checkbox") return "checkbox"
    if (type === "radio") return "radio"
    if (type === "range") return "slider"
    if (type === "number") return "spinbutton"
    if (type === "search") return "searchbox"
    return "textbox"
  }
  const text = (value) => (value || "").replace(/\\s+/g, " ").trim().slice(0, 500)
  const labelled = (element, includeDescendants) => {
    const aria = text(element.getAttribute("aria-label"))
    if (aria) return aria
    const ids = text(element.getAttribute("aria-labelledby"))
    if (ids) {
      const value = text(ids.split(/\\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" "))
      if (value) return value
    }
    if (element.labels?.length) {
      const value = text(Array.from(element.labels).map((label) => label.textContent || "").join(" "))
      if (value) return value
    }
    const alt = text(element.getAttribute("alt"))
    if (alt) return alt
    const placeholder = text(element.getAttribute("placeholder"))
    if (placeholder) return placeholder
    const own = text(Array.from(element.childNodes).filter((node) => node.nodeType === 3).map((node) => node.textContent || "").join(" "))
    if (own) return own
    if (includeDescendants) {
      const descendants = text("innerText" in element ? element.innerText : element.textContent)
      if (descendants) return descendants
    }
    return ""
  }
  const escape = (value) => globalThis.CSS?.escape ? globalThis.CSS.escape(value) : value.replace(/[^a-zA-Z0-9_-]/g, "\\$&")
  const selector = (element) => {
    if (element.id) return "#" + escape(element.id)
    const parts = []
    let current = element
    while (current && current !== document.documentElement) {
      const tag = current.tagName.toLowerCase()
      let index = 1
      let sibling = current.previousElementSibling
      while (sibling) {
        if (sibling.tagName.toLowerCase() === tag) index += 1
        sibling = sibling.previousElementSibling
      }
      parts.unshift(tag + ":nth-of-type(" + index + ")")
      current = current.parentElement
    }
    return "html > " + parts.join(" > ")
  }
  const visit = (element) => {
    if (!(element instanceof Element)) return null
    if (element.getAttribute("aria-hidden") === "true" || element.hasAttribute("hidden")) return null
    const style = getComputedStyle(element)
    if (style.display === "none" || style.visibility === "hidden") return null
    const role = roleFor(element)
    const tag = element.tagName.toLowerCase()
    const interactive = interactiveRoles.has(role) || ["button", "input", "select", "textarea", "summary"].includes(tag) ||
      (tag === "a" && element.hasAttribute("href")) || element.isContentEditable || element.tabIndex >= 0
    const inputType = tag === "input" ? (element.getAttribute("type") || "text").toLowerCase() : ""
    const autocomplete = (element.getAttribute("autocomplete") || "").toLowerCase()
    const sensitive = inputType === "password" || autocomplete === "current-password" || autocomplete === "new-password"
    const name = labelled(element, interactive)
    const description = text(element.getAttribute("aria-description") || element.getAttribute("title"))
    const value = !sensitive && "value" in element ? text(String(element.value || "")) : ""
    const bool = (name) => element.hasAttribute(name) ? element.getAttribute(name) !== "false" : undefined
    const mixed = (name) => element.getAttribute(name) === "mixed" ? "mixed" : bool(name)
    const children = Array.from(element.children).map(visit).filter(Boolean)
    return {
      id: selector(element),
      role,
      ...(name ? { name } : {}),
      ...(value ? { value } : {}),
      ...(description ? { description } : {}),
      interactive,
      ...(sensitive ? { sensitive: true } : {}),
      ...(("disabled" in element || element.hasAttribute("aria-disabled")) ? { disabled: Boolean(element.disabled) || bool("aria-disabled") === true } : {}),
      ...(("checked" in element || element.hasAttribute("aria-checked")) ? { checked: element.getAttribute("aria-checked") === "mixed" ? "mixed" : Boolean(element.checked) || bool("aria-checked") === true } : {}),
      ...(element.hasAttribute("aria-expanded") ? { expanded: bool("aria-expanded") } : {}),
      ...(("selected" in element || element.hasAttribute("aria-selected")) ? { selected: Boolean(element.selected) || bool("aria-selected") === true } : {}),
      ...(element.hasAttribute("aria-pressed") ? { pressed: mixed("aria-pressed") } : {}),
      children
    }
  }
  const root = document.body || document.documentElement
  return Array.from(root.children).map(visit).filter(Boolean)
})()`
