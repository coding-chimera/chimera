import { Context, Effect, Layer } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { FetchHttpClient, HttpEffect, HttpMiddleware, HttpRouter, HttpServer } from "effect/unstable/http"
import * as Socket from "effect/unstable/socket/Socket"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Account } from "@/account/account"
import { Agent } from "@/agent/agent"
import { BackgroundJob } from "@/agent/background-job"
import { Auth } from "@/auth"
import { Bus } from "@/bus"
import { Config } from "@/config/config"
import { Command } from "@/command"
import * as Observability from "@opencode-ai/core/effect/observability"
import { File } from "@/file"
import { FileWatcher } from "@/file/watcher"
import { Ripgrep } from "@/file/ripgrep"
import { Format } from "@/format"
import { LSP } from "@/lsp/lsp"
import { MCP } from "@/mcp"
import { MemoryManagement } from "@/memory/management"
import { Permission } from "@/permission"
import { Installation } from "@/installation"
import { InstanceLayer } from "@/project/instance-layer"
import { Plugin } from "@/plugin"
import { Project } from "@/project/project"
import { ProviderAuth } from "@/provider/auth"
import { ProviderBalance } from "@/provider/balance"
import { ModelsDev } from "@/provider/models"
import { Provider } from "@/provider/provider"
import { Pty } from "@/pty"
import { PtyTicket } from "@/pty/ticket"
import { Question } from "@/question"
import { Session } from "@/session/session"
import { SessionCompaction } from "@/session/compaction"
import { RemoteCompaction } from "@/session/remote-compaction"
import { SessionPrompt } from "@/session/prompt"
import { SessionRevert } from "@/session/revert"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import { SessionSummary } from "@/session/summary"
import { Todo } from "@/session/todo"
import { WorkBrief } from "@/session/work-brief"
import { Goal } from "@/session/goal"
import { SessionShare } from "@/share/session"
import { ShareNext } from "@/share/share-next"
import { Skill } from "@/skill"
import { Snapshot } from "@/snapshot"
import { SyncEvent } from "@/sync"
import { ToolRegistry } from "@/tool/registry"
import { lazy } from "@/util/lazy"
import { Vcs } from "@/project/vcs"
import { Worktree } from "@/worktree"
import { Workspace } from "@/control-plane/workspace"
import { CorsConfig, isAllowedCorsOrigin, type CorsOptions } from "@/server/cors"
import { serveUIEffect } from "@/server/shared/ui"
import { serveNewWebUIEffect } from "@/server/shared/newweb-ui"
import { ServerAuth } from "@/server/auth"
import { WebUIPreferences } from "@/server/webui-preferences"
import { V2Integration } from "@/server/v2-integration"
import { InstanceHttpApi, RootHttpApi } from "./api"
import { authorizationRouterMiddleware } from "./middleware/authorization"
import { EventApi, eventHandlers } from "./event"
import { configHandlers } from "./handlers/config"
import { controlHandlers } from "./handlers/control"
import { experimentalHandlers } from "./handlers/experimental"
import { fileHandlers } from "./handlers/file"
import { globalHandlers } from "./handlers/global"
import { graphHandlers } from "./handlers/graph"
import { instanceHandlers } from "./handlers/instance"
import { mcpHandlers } from "./handlers/mcp"
import { memoryHandlers } from "./handlers/memory"
import { permissionHandlers } from "./handlers/permission"
import { projectHandlers } from "./handlers/project"
import { providerHandlers } from "./handlers/provider"
import { ptyConnectRoute, ptyHandlers } from "./handlers/pty"
import { processHandlers } from "./handlers/process"
import { questionHandlers } from "./handlers/question"
import { sessionHandlers } from "./handlers/session"
import { syncHandlers } from "./handlers/sync"
import { tuiHandlers } from "./handlers/tui"
import { v2Handlers } from "./handlers/v2"
import { workspaceHandlers } from "./handlers/workspace"
import { instanceContextLayer, instanceRouterMiddleware } from "./middleware/instance-context"
import { workspaceRouterMiddleware, workspaceRoutingLayer } from "./middleware/workspace-routing"
import { disposeMiddleware } from "./lifecycle"
import { memoMap } from "@opencode-ai/core/effect/memo-map"
import * as ServerBackend from "@/server/backend"
import { compressionLayer } from "./middleware/compression"
import { errorLayer } from "./middleware/error"

export const context = Context.makeUnsafe<unknown>(new Map())

const runtime = HttpRouter.middleware()(
  Effect.succeed((effect) =>
    Effect.gen(function* () {
      const selected = ServerBackend.select()
      yield* Effect.annotateCurrentSpan(ServerBackend.attributes(ServerBackend.force(selected, "effect-httpapi")))
      return yield* effect
    }),
  ),
).layer

const cors = (corsOptions?: CorsOptions) =>
  HttpRouter.middleware(
    HttpMiddleware.cors({
      allowedOrigins: (origin) => isAllowedCorsOrigin(origin, corsOptions),
      maxAge: 86_400,
    }),
    { global: true },
  )

export function createRoutes(corsOptions?: CorsOptions, options?: { freshAuth?: boolean }) {
  const maybeFresh = <A, E, R>(l: Layer.Layer<A, E, R>) => (options?.freshAuth ? Layer.fresh(l) : l)
  const authConfig = maybeFresh(ServerAuth.Config.defaultLayer)
  const authMiddleware = maybeFresh(authorizationRouterMiddleware.layer.pipe(Layer.provide(authConfig)))
  const rootRoutes = maybeFresh(
    HttpApiBuilder.layer(RootHttpApi).pipe(
      Layer.provide([maybeFresh(controlHandlers), maybeFresh(globalHandlers)]),
      Layer.provide(authMiddleware),
    ),
  )
  const instRouterLayer = maybeFresh(
    authorizationRouterMiddleware
      .combine(instanceRouterMiddleware)
      .combine(workspaceRouterMiddleware)
      .layer.pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal), Layer.provide(authConfig)),
  )
  const evtRoutes = maybeFresh(
    HttpApiBuilder.layer(EventApi).pipe(Layer.provide(maybeFresh(eventHandlers)), Layer.provide(instRouterLayer)),
  )
  const instApiRoutes = maybeFresh(
    HttpApiBuilder.layer(InstanceHttpApi).pipe(
      Layer.provide([
        maybeFresh(configHandlers),
        maybeFresh(experimentalHandlers),
        maybeFresh(fileHandlers),
        maybeFresh(graphHandlers),
        maybeFresh(instanceHandlers),
        maybeFresh(mcpHandlers),
        maybeFresh(memoryHandlers),
        maybeFresh(projectHandlers),
        maybeFresh(ptyHandlers),
        maybeFresh(processHandlers),
        maybeFresh(questionHandlers),
        maybeFresh(permissionHandlers),
        maybeFresh(providerHandlers),
        maybeFresh(sessionHandlers),
        maybeFresh(syncHandlers),
        maybeFresh(v2Handlers),
        maybeFresh(tuiHandlers),
        maybeFresh(workspaceHandlers),
      ]),
      Layer.provide(instRouterLayer),
    ),
  )
  const rawInstRoutes = maybeFresh(Layer.mergeAll(ptyConnectRoute).pipe(Layer.provide(instRouterLayer)))
  const instRoutes = maybeFresh(
    Layer.mergeAll(rawInstRoutes, instApiRoutes).pipe(
      Layer.provide([
        maybeFresh(workspaceRoutingLayer.pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))),
        maybeFresh(instanceContextLayer),
      ]),
    ),
  )
  const newwebRoute = maybeFresh(
    HttpRouter.use((router) =>
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        yield* router.add("*", "/*", (request) => serveNewWebUIEffect(request, { fs }))
      }),
    ).pipe(Layer.provide(authMiddleware)),
  )
  const legacyUiRoute = maybeFresh(
    HttpRouter.use((router) => router.add("*", "/legacy/*", serveUIEffect)).pipe(Layer.provide(authMiddleware)),
  )

  return Layer.mergeAll(rootRoutes, evtRoutes, instRoutes, newwebRoute, legacyUiRoute).pipe(
    Layer.provide([
      errorLayer,
      compressionLayer,
      cors(corsOptions),
      runtime,
      Account.defaultLayer,
      Agent.defaultLayer,
      Auth.defaultLayer,
      Command.defaultLayer,
      Config.defaultLayer,
      File.defaultLayer,
      FileWatcher.defaultLayer,
      Format.defaultLayer,
      LSP.defaultLayer,
      Installation.defaultLayer,
      MCP.defaultLayer,
      ModelsDev.defaultLayer,
      MemoryManagement.defaultLayer,
      Permission.defaultLayer,
      Plugin.defaultLayer,
      Project.defaultLayer,
      ProviderAuth.defaultLayer,
      ProviderBalance.defaultLayer,
      Provider.defaultLayer,
      Pty.defaultLayer,
      PtyTicket.defaultLayer,
      Question.defaultLayer,
      Ripgrep.defaultLayer,
      Session.defaultLayer,
      BackgroundJob.defaultLayer,
      SessionCompaction.defaultLayer,
      RemoteCompaction.defaultLayer,
      SessionPrompt.defaultLayer,
      SessionRevert.defaultLayer,
      SessionShare.defaultLayer,
      SessionRunState.defaultLayer,
      SessionStatus.defaultLayer,
      SessionSummary.defaultLayer,
      ShareNext.defaultLayer,
      Snapshot.defaultLayer,
      SyncEvent.defaultLayer,
      WebUIPreferences.defaultLayer,
      Skill.defaultLayer,
      Todo.defaultLayer,
      WorkBrief.defaultLayer,
      Goal.defaultLayer,
      ToolRegistry.defaultLayer,
      Vcs.defaultLayer,
      V2Integration.defaultLayer,
      Workspace.defaultLayer,
      Worktree.appLayer,
      Bus.defaultLayer,
      AppFileSystem.defaultLayer,
      FetchHttpClient.layer,
      HttpServer.layerServices,
    ]),
    Layer.provideMerge(Layer.succeed(CorsConfig)(corsOptions)),
    Layer.provideMerge(InstanceLayer.layer),
    Layer.provideMerge(Observability.layer),
  )
}

const defaultRoutes = lazy(() => createRoutes())

export const routes = Layer.suspend(() => defaultRoutes())

const defaultWebHandler = lazy(() =>
  HttpRouter.toWebHandler(defaultRoutes(), {
    memoMap,
    middleware: disposeMiddleware,
  }),
)

export function webHandler(corsOptions?: CorsOptions) {
  if (!corsOptions?.cors?.length) return defaultWebHandler()
  return HttpEffect.toWebHandlerLayerWith(
    Layer.provideMerge(createRoutes(corsOptions, { freshAuth: true }), Layer.fresh(HttpRouter.layer)) as Layer.Layer<
      HttpRouter.HttpRouter,
      unknown
    >,
    {
      toHandler: (s) => Effect.succeed(Context.get(s, HttpRouter.HttpRouter).asHttpEffect()),
      // Server-level CORS options are dynamic; reuse the shared service memoMap
      // while giving this handler a fresh HttpRouter, auth, and CORS stack.
      memoMap,
      middleware: disposeMiddleware,
    },
  )
}

export * as ExperimentalHttpApiServer from "./server"
