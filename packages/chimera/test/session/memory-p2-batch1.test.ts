import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "fs/promises"
import os from "os"
import path from "path"
import { Schema } from "effect"
import { ModelsDev } from "@/provider/models"
import { parseSnapshot } from "../../src/provider/models-snapshot.js"
import { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "@/provider/schema"
import { optionalOmitUndefined, withStatics } from "@/util/schema"
import { zod } from "@/util/effect-zod"
import {
  extractCommandToken,
  type LazyCommandDescriptor,
  resolveLazyCommandNames,
  stubCommand,
} from "@/cli/lazy-command"

describe("Phase 2 Batch 1 memory optimizations", () => {
  test("parseSnapshot returns fresh unshared catalog objects", () => {
    const first = parseSnapshot() as Record<string, ModelsDev.Provider>
    const second = parseSnapshot() as Record<string, ModelsDev.Provider>
    expect(first).not.toBe(second)
    expect(Object.keys(first).length).toBeGreaterThan(20)
    expect(first.openai?.models?.["gpt-5.4"]).toBeDefined()
  })

  test("findKnownModelMetadataInCatalog matches priority, overrides, experimental modes, and kimi-for-coding", () => {
    const raw = parseSnapshot() as Record<string, ModelsDev.Provider>
    const catalog = ModelsDev.normalizeCatalog({
      ...(raw.openai ? { openai: raw.openai } : {}),
      ...(raw.openrouter ? { openrouter: raw.openrouter } : {}),
      ...(raw["kimi-for-coding"] ? { "kimi-for-coding": raw["kimi-for-coding"] } : {}),
    })
    const fullDb = Object.fromEntries(
      Object.entries(catalog).map(([id, provider]) => [id, Provider.fromModelsDevProvider(provider)]),
    )

    // 1. Exact priority lookup matches baseline findKnownModelMetadata
    expect(Provider.findKnownModelMetadataInCatalog(catalog, {}, "gpt-5.4")?.api.id).toBe(
      Provider.findKnownModelMetadata(fullDb, "gpt-5.4")?.api.id,
    )

    // 2. Experimental mode key (-fast) resolves identically
    const fastFull = Provider.findKnownModelMetadata(fullDb, "gpt-5.4-fast")
    const fastIndexed = Provider.findKnownModelMetadataInCatalog(catalog, {}, "gpt-5.4-fast")
    expect(fastIndexed?.id).toBe(fastFull?.id)
    expect(fastIndexed?.cost).toEqual(fastFull?.cost)

    // 3. kimi-for-coding synthetic normalized entry resolves identically
    if (catalog["kimi-for-coding"]) {
      const kimiFull = Provider.findKnownModelMetadata(fullDb, "kimi-for-coding")
      const kimiIndexed = Provider.findKnownModelMetadataInCatalog(catalog, {}, "kimi-for-coding")
      expect(kimiIndexed?.id).toBe(kimiFull?.id)
      expect(kimiIndexed?.api.id).toBe(kimiFull?.api.id)
    }

    // 4. Materialized overrides take precedence over unmaterialized catalog entries
    const openaiInfo = Provider.fromModelsDevProvider(catalog.openai!)
    const overriddenModel: Provider.Model = {
      ...openaiInfo.models["gpt-5.4"],
      name: "Overridden GPT-5.4",
    }
    const materialized: Record<string, Provider.Info> = {
      openai: {
        ...openaiInfo,
        models: {
          ...openaiInfo.models,
          "gpt-5.4": overriddenModel,
        },
      },
    }
    const mergedDb = { ...fullDb, ...materialized }
    expect(Provider.findKnownModelMetadataInCatalog(catalog, materialized, "gpt-5.4")?.name).toBe("Overridden GPT-5.4")
    expect(Provider.findKnownModelMetadataInCatalog(catalog, materialized, "gpt-5.4")?.name).toBe(
      Provider.findKnownModelMetadata(mergedDb, "gpt-5.4")?.name,
    )
  })

  test("listCatalogResult caches by catalog, connected ref, and filter config", () => {
    const catalog = ModelsDev.normalizeCatalog({
      acme: {
        id: "acme",
        name: "Acme",
        env: [],
        models: {
          "acme-1": {
            id: "acme-1",
            name: "Acme One",
            release_date: "2026-01-01",
            attachment: false,
            reasoning: false,
            temperature: true,
            tool_call: true,
            limit: { context: 64000, output: 4096 },
          },
        },
      },
      beta: {
        id: "beta",
        name: "Beta",
        env: [],
        models: {
          "beta-1": {
            id: "beta-1",
            name: "Beta One",
            release_date: "2026-01-01",
            attachment: false,
            reasoning: false,
            temperature: true,
            tool_call: true,
            limit: { context: 64000, output: 4096 },
          },
        },
      },
    })
    const connectedA: Record<string, Provider.Info> = {}
    const r1 = Provider.listCatalogResult({ catalog, connected: connectedA })
    const r2 = Provider.listCatalogResult({ catalog, connected: connectedA })
    expect(r1).toBe(r2)

    const rDisabled = Provider.listCatalogResult({
      catalog,
      connected: connectedA,
      disabledProviders: ["beta"],
    })
    expect(rDisabled).not.toBe(r1)
    expect(rDisabled.all.map((p) => p.id)).toEqual([ProviderID.make("acme")])

    const connectedB: Record<string, Provider.Info> = {
      acme: {
        ...Provider.fromModelsDevProvider(catalog.acme),
        source: "api",
      },
    }
    const rConnected = Provider.listCatalogResult({ catalog, connected: connectedB })
    expect(rConnected).not.toBe(r1)
    expect(rConnected.connected).toEqual(["acme"])

    const clonedCatalog = { ...catalog }
    const rNewCatalog = Provider.listCatalogResult({ catalog: clonedCatalog, connected: connectedA })
    expect(rNewCatalog).not.toBe(r1)
    expect(rNewCatalog.default).toEqual(r1.default)
  })

  test("withStatics and optionalOmitUndefined evaluate .zod lazily and memoize", () => {
    let calls = 0
    const Tagged = Schema.Struct({
      id: ModelID,
      note: optionalOmitUndefined(Schema.String),
    }).pipe(
      withStatics((s) => ({
        get zod() {
          calls += 1
          return zod(s)
        },
      })),
    )

    expect(calls).toBe(0)
    const first = Tagged.zod
    expect(calls).toBe(1)
    const second = Tagged.zod
    expect(second).toBe(first)
    expect(first.parse({ id: ModelID.make("m1"), note: undefined })).toEqual({ id: ModelID.make("m1") })
  })

  test("resolveLazyCommandNames picks only the invoked subcommand", () => {
    const descriptors: LazyCommandDescriptor[] = [
      { command: "$0 [project]", describe: "start chimera tui", load: async () => ({ command: "$0 [project]", handler() {} }) },
      { command: "serve", describe: "starts a headless chimera server", load: async () => ({ command: "serve", handler() {} }) },
      { command: "web", describe: "start chimera server and open web interface", load: async () => ({ command: "web", handler() {} }) },
      { command: "providers", aliases: ["auth"], describe: "manage providers", load: async () => ({ command: "providers", handler() {} }) },
      { command: "plugin <module>", aliases: ["plug"], describe: "install plugin", load: async () => ({ command: "plugin <module>", handler() {} }) },
    ]

    expect(resolveLazyCommandNames(["--version"], descriptors)).toEqual({ mode: "version", loadKeys: new Set() })
    expect(resolveLazyCommandNames(["-v"], descriptors)).toEqual({ mode: "version", loadKeys: new Set() })
    expect(resolveLazyCommandNames(["serve", "--port", "4096"], descriptors).loadKeys).toEqual(new Set(["serve"]))
    expect(
      resolveLazyCommandNames(["--print-logs", "--log-level", "DEBUG", "web"], descriptors).loadKeys,
    ).toEqual(new Set(["web"]))
    expect(resolveLazyCommandNames(["auth", "login"], descriptors).loadKeys).toEqual(new Set(["providers"]))
    expect(resolveLazyCommandNames(["plug", "pkg"], descriptors).loadKeys).toEqual(new Set(["plugin <module>"]))
    expect(resolveLazyCommandNames(["./repo"], descriptors).loadKeys).toEqual(new Set(["$0 [project]"]))
    expect(resolveLazyCommandNames(["--help"], descriptors).loadKeys).toEqual(new Set(["$0 [project]"]))
    expect(extractCommandToken(["--", "serve"])).toBeUndefined()
    expect(stubCommand(descriptors[1])).toMatchObject({ command: "serve", describe: "starts a headless chimera server" })
  })

  test("CLI smoke: --version and graph --help exit 0 cleanly", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "chimera-p2-cli-"))
    try {
      const pkgDir = path.resolve(import.meta.dirname, "../..")
      const env = {
        ...process.env,
        XDG_DATA_HOME: path.join(tmpRoot, "data"),
        XDG_CACHE_HOME: path.join(tmpRoot, "cache"),
        XDG_CONFIG_HOME: path.join(tmpRoot, "config"),
        XDG_STATE_HOME: path.join(tmpRoot, "state"),
        OPENCODE_DISABLE_MODELS_FETCH: "true",
      }
      const ver = Bun.spawnSync(["bun", "run", "src/index.ts", "--version"], { cwd: pkgDir, env })
      expect(ver.exitCode).toBe(0)
      expect(ver.stdout.toString().trim().length).toBeGreaterThan(0)

      const graphHelp = Bun.spawnSync(["bun", "run", "src/index.ts", "graph", "--help"], { cwd: pkgDir, env })
      expect(graphHelp.exitCode).toBe(0)
      expect(graphHelp.stdout.toString() + graphHelp.stderr.toString()).toContain("chimera graph")
    } finally {
      await rm(tmpRoot, { recursive: true, force: true })
    }
  })
})
