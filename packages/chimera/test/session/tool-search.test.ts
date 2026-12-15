import { beforeEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { eq } from "drizzle-orm"
import { tool, jsonSchema, type Tool as AITool } from "ai"
import { applyNativeToolSearch } from "@/session/llm"
import { Database } from "@/storage/db"
import { CodexResponses, type CodexResponsesInput } from "@/session/codex-responses"
import { MessageV2 } from "@/session/message-v2"
import { SessionPrompt } from "@/session/prompt"
import { Session } from "@/session/session"
import { MessageID, SessionID } from "@/contracts/session-ids"
import { ModelID, ProviderID } from "@/provider/schema"
import type { Permission } from "@/permission"
import { ToolRevealTable } from "@/storage/tables/session.sql"
import { ToolSearch } from "@/session/tool-search"
import { makePromptHarness, testProviderConfig } from "../fixture/prompt-harness"
import type { Config as ConfigInfo } from "@/config/config"
import { provideTmpdirServer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(ToolSearch.defaultLayer)
const loopIt = testEffect(makePromptHarness())

const candidates = ToolSearch.DEFERRED_TOOLS.map((entry) => ({ id: entry.id, description: entry.summary }))

// tool_reveal rows FK-reference session rows (which FK-reference project
// rows); seed the parent chain for the synthetic unit sessions, mirroring
// test/session/goal.test.ts. The module-level reveal cache is also reset so
// every test reloads from the database deterministically.
beforeEach(() => {
  ToolSearch.resetRevealCache()
  Database.Client().$client.exec(`
    DELETE FROM tool_reveal;
    DELETE FROM session WHERE id LIKE 'ses_tool_search_unit%';
    DELETE FROM project WHERE id = 'prj_tool_search_test';
    INSERT INTO project (id, worktree, sandboxes, time_created, time_updated)
    VALUES ('prj_tool_search_test', '/tmp/tool-search-test', '[]', 0, 0);
    INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated)
    VALUES ('ses_tool_search_unit_a', 'prj_tool_search_test', 'tool-search-a', '/tmp/tool-search-test', 'Tool Search A', 'test', 0, 0),
           ('ses_tool_search_unit_b', 'prj_tool_search_test', 'tool-search-b', '/tmp/tool-search-test', 'Tool Search B', 'test', 0, 0);
  `)
})

// The chat-completions wire serializes the tool record as [{type:"function",
// function:{name,...}}]; extract the ordered names from a captured request body.
const wireToolNames = (body: Record<string, unknown>) =>
  ((body.tools ?? []) as Array<{ function?: { name?: string } }>).map((entry) => entry.function?.name ?? "")

// Requests captured by the test LLM server that actually carried a non-empty
// tool array (title/summary small calls do not; they would otherwise shift a
// naive index).
const wireLists = (inputs: Record<string, unknown>[]) =>
  inputs
    .filter((body) => Array.isArray(body.tools) && (body.tools as unknown[]).length > 0)
    .map((body) => wireToolNames(body))

const runtimeContextTexts = (messages: MessageV2.WithParts[]) =>
  messages
    .flatMap((message) => message.parts)
    .filter((part): part is MessageV2.TextPart => part.type === "text" && Boolean(part.metadata?.runtimeContext))
    .map((part) => part.text)

const toolPart = (messages: MessageV2.WithParts[], name: string) =>
  messages.flatMap((message) => message.parts).find((part) => part.type === "tool" && part.tool === name)

describe("session.tool-search", () => {
  it.live("search scores and ranks matches; browser_* top for 'browser'", () =>
    Effect.gen(function* () {
      const toolSearch = yield* ToolSearch.Service
      const matches = toolSearch.search({ query: "browser", limit: 11, candidates })
      expect(matches.length).toBe(7)
      expect(matches.map((match) => match.id).toSorted()).toEqual([
        "browser_click",
        "browser_close",
        "browser_evaluate",
        "browser_open",
        "browser_screenshot",
        "browser_snapshot",
        "browser_type",
      ])
      // id hit (3) + description hit (1) + id-prefix bonus (1) for every browser_* tool
      expect(matches.every((match) => match.score === 5)).toBe(true)
    }),
  )

  it.live("search ranks subagent_model_routes top for 'route'", () =>
    Effect.gen(function* () {
      const toolSearch = yield* ToolSearch.Service
      const matches = toolSearch.search({ query: "route", limit: 11, candidates })
      expect(matches[0]?.id).toBe("subagent_model_routes")
      expect(matches.map((match) => match.id)).not.toContain("browser_open")
    }),
  )

  it.live("phase-2 catalog: obligation/oracle recall tools match their keywords", () =>
    Effect.gen(function* () {
      const toolSearch = yield* ToolSearch.Service
      expect(toolSearch.search({ query: "obligation", limit: 8, candidates }).map((match) => match.id)).toContain(
        "chimera_obligations_sync",
      )
      // equal scores tie-break on id ascending
      expect(toolSearch.search({ query: "oracle", limit: 8, candidates }).map((match) => match.id)).toEqual([
        "chimera_oracle_get",
        "chimera_oracle_recent",
      ])
    }),
  )

  it.live("search caps results at limit and the hard reveal cap", () =>
    Effect.gen(function* () {
      const toolSearch = yield* ToolSearch.Service
      expect(toolSearch.search({ query: "browser", limit: 2, candidates }).length).toBe(2)
      const many = Array.from({ length: 30 }, (_, index) => ({
        id: `fake_tool_${index}`,
        description: "shared keyword",
      }))
      expect(toolSearch.search({ query: "keyword", limit: 100, candidates: many }).length).toBe(
        ToolSearch.MAX_REVEAL_LIMIT,
      )
    }),
  )

  it.live("search drops non-matching queries and empty term queries", () =>
    Effect.gen(function* () {
      const toolSearch = yield* ToolSearch.Service
      expect(toolSearch.search({ query: "zzz-not-a-tool", limit: 8, candidates })).toEqual([])
      expect(toolSearch.search({ query: "   ", limit: 8, candidates })).toEqual([])
    }),
  )

  it.live("isDeferred only admits the static catalog", () =>
    Effect.gen(function* () {
      const toolSearch = yield* ToolSearch.Service
      expect(toolSearch.isDeferred("lsp")).toBe(true)
      expect(toolSearch.isDeferred("browser_open")).toBe(true)
      expect(toolSearch.isDeferred("chimera_oracle_get")).toBe(true)
      expect(toolSearch.isDeferred("chimera_obligation_claim")).toBe(true)
      expect(toolSearch.isDeferred("read")).toBe(false)
      expect(toolSearch.isDeferred("tool_search")).toBe(false)
      // flow-entry tools stay always-exposed (85-call entry, closeout evidence)
      expect(toolSearch.isDeferred("chimera_obligations_list")).toBe(false)
      expect(toolSearch.isDeferred("chimera_audit_recent")).toBe(false)
      expect(ToolSearch.DEFERRED_TOOL_IDS.size).toBe(18)
    }),
  )

  it.live("reveal is idempotent, ignores unknown ids, and records per session", () =>
    Effect.gen(function* () {
      const toolSearch = yield* ToolSearch.Service
      const sessionID = SessionID.make("ses_tool_search_unit_a")
      const other = SessionID.make("ses_tool_search_unit_b")
      expect((yield* toolSearch.revealed(sessionID)).size).toBe(0)
      yield* toolSearch.reveal(sessionID, ["lsp", "lsp", "read", "bogus"])
      expect(new Set(yield* toolSearch.revealed(sessionID))).toEqual(new Set(["lsp"]))
      yield* toolSearch.reveal(sessionID, ["lsp", "browser_open"])
      expect(new Set(yield* toolSearch.revealed(sessionID))).toEqual(new Set(["lsp", "browser_open"]))
      expect((yield* toolSearch.revealed(other)).size).toBe(0)
    }),
  )

  it.live("reveal records per-tool timestamps in the payload; reload keeps them", () =>
    Effect.gen(function* () {
      const toolSearch = yield* ToolSearch.Service
      const sessionID = SessionID.make("ses_tool_search_unit_a")
      const before = Date.now()
      yield* toolSearch.reveal(sessionID, ["lsp", "browser_click"])
      const times = yield* toolSearch.revealTimes(sessionID)
      expect(typeof times.get("lsp")).toBe("number")
      expect((times.get("lsp") ?? 0) >= before).toBe(true)
      ToolSearch.resetRevealCache()
      const reloaded = yield* toolSearch.revealTimes(sessionID)
      expect(reloaded.get("lsp")).toBe(times.get("lsp"))
      expect(reloaded.get("browser_click")).toBe(times.get("browser_click"))
      const row = yield* Effect.sync(() =>
        Database.use((db) =>
          db.select().from(ToolRevealTable).where(eq(ToolRevealTable.session_id, sessionID)).limit(1).get(),
        ),
      )
      expect(Object.keys(row?.data.revealedAt ?? {}).toSorted()).toEqual(["browser_click", "lsp"])
    }),
  )

  it.live("legacy rows without timestamps fall back to the row's upper-bound time", () =>
    Effect.gen(function* () {
      const sessionID = SessionID.make("ses_tool_search_unit_a")
      yield* Effect.sync(() =>
        Database.Client().$client.exec(`
          INSERT INTO tool_reveal (session_id, data, time_created, time_updated)
          VALUES ('${sessionID}', '{"revealed":["lsp"]}', 1000, 2000);
        `),
      )
      ToolSearch.resetRevealCache()
      const toolSearch = yield* ToolSearch.Service
      const times = yield* toolSearch.revealTimes(sessionID)
      // time_updated (2000) is an upper bound on the true reveal time: the
      // promotion check `time <= compactionTime` can therefore never fire early.
      expect(times.get("lsp")).toBe(2000)
    }),
  )

  it.live("reveals reload from the database after the in-memory cache resets", () =>
    Effect.gen(function* () {
      const toolSearch = yield* ToolSearch.Service
      const sessionID = SessionID.make("ses_tool_search_unit_a")
      yield* toolSearch.reveal(sessionID, ["lsp", "browser_click"])
      ToolSearch.resetRevealCache()
      expect(new Set(yield* toolSearch.revealed(sessionID))).toEqual(new Set(["lsp", "browser_click"]))
      const row = yield* Effect.sync(() =>
        Database.use((db) =>
          db.select().from(ToolRevealTable).where(eq(ToolRevealTable.session_id, sessionID)).limit(1).get(),
        ),
      )
      expect(new Set(row?.data.revealed)).toEqual(new Set(["lsp", "browser_click"]))
    }),
  )

  it.live("stale ids from older catalog versions are dropped on load", () =>
    Effect.gen(function* () {
      const toolSearch = yield* ToolSearch.Service
      const sessionID = SessionID.make("ses_tool_search_unit_a")
      yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .insert(ToolRevealTable)
            .values({ session_id: sessionID, data: { revealed: ["lsp", "retired_tool"] } })
            .run(),
        ),
      )
      ToolSearch.resetRevealCache()
      expect(new Set(yield* toolSearch.revealed(sessionID))).toEqual(new Set(["lsp"]))
    }),
  )

  it.live("reveal cache is LRU-bounded and refreshes recently used sessions", () =>
    Effect.gen(function* () {
      const toolSearch = yield* ToolSearch.Service
      const max = ToolSearch.REVEAL_CACHE_MAX
      const id = (index: number) => `ses_tool_search_lru_${index}`
      for (let index = 0; index < max + 25; index++) {
        yield* toolSearch.revealed(SessionID.make(id(index)))
      }
      // the cap bounds the module-level cache no matter how many sessions stream
      expect(ToolSearch.revealCacheHas(id(max + 24))).toBe(true)
      expect(ToolSearch.revealCacheHas(id(0))).toBe(false)
      // touching the oldest cached entry refreshes its LRU position, so it survives the next insert
      yield* toolSearch.revealed(SessionID.make(id(25)))
      yield* toolSearch.revealed(SessionID.make(id(max + 25)))
      expect(ToolSearch.revealCacheHas(id(25))).toBe(true)
      expect(ToolSearch.revealCacheHas(id(26))).toBe(false)
    }),
  )

  test("compactSignature renders a compact formal-parameter list", () => {
    expect(
      ToolSearch.compactSignature({
        type: "object",
        properties: { url: { type: "string" }, timeout: { type: "number" } },
        required: ["url"],
      }),
    ).toBe("(url: string, timeout?: number)")
    expect(ToolSearch.compactSignature({ type: "object", properties: {} })).toBe("")
    expect(ToolSearch.compactSignature(undefined)).toBe("")
    // anyOf folds to the first non-null branch; enums collapse to "enum"
    expect(
      ToolSearch.compactSignature({
        type: "object",
        properties: { a: { anyOf: [{ type: "null" }, { type: "integer" }] }, b: { enum: ["x", "y"] } },
        required: ["a", "b"],
      }),
    ).toBe("(a: integer, b: enum)")
  })
})

test("the deferred catalog ids map to real tool implementations and txt descriptions", () => {
  for (const entry of ToolSearch.DEFERRED_TOOLS) {
    expect(existsSync(path.join(import.meta.dir, "../../src/tool", `${entry.id}.txt`))).toBe(true)
    // the chimera_* follow-up/recall tools share the chimera.ts implementation module
    const module = entry.id.startsWith("chimera_") ? "chimera" : entry.id
    expect(existsSync(path.join(import.meta.dir, "../../src/tool", `${module}.ts`))).toBe(true)
  }
})

test("the unknown-tool hint mentions tool_search", () => {
  expect(ToolSearch.DEFERRED_TOOL_HINT).toContain("tool_search")
  expect(ToolSearch.DEFERRED_TOOL_HINT).toContain("call it directly by name")
  expect(ToolSearch.DEFERRED_TOOL_HINT.startsWith(" ")).toBe(true)
  // the hint must distinguish revealed from unrevealed without session state
  expect(ToolSearch.DEFERRED_TOOL_HINT).toContain("Revealed Deferred Tools")
  expect(ToolSearch.DEFERRED_TOOL_HINT).toContain("do NOT call `tool_search` again")
})

test("tool_search is never deferred and its call aliases are recognized", () => {
  expect(ToolSearch.DEFERRED_TOOL_IDS.has(ToolSearch.TOOL_SEARCH_ID)).toBe(false)
  expect(ToolSearch.isDeferredTool(ToolSearch.TOOL_SEARCH_ID)).toBe(false)
  expect(ToolSearch.isToolSearchAlias("tool_search")).toBe(true)
  expect(ToolSearch.isToolSearchAlias("tool-search")).toBe(true)
  expect(ToolSearch.isToolSearchAlias("Tool_Search")).toBe(true)
  expect(ToolSearch.isToolSearchAlias("tool search")).toBe(true)
  expect(ToolSearch.isToolSearchAlias("lsp")).toBe(false)
  expect(ToolSearch.isToolSearchAlias("tool_searcher")).toBe(false)
})

test("unknown-tool guidance for a tool_search miss is not self-referential", () => {
  const guidance = ToolSearch.unknownToolGuidance("tool-search")
  // the alias intercept must not tell the model to reveal/via tool_search —
  // that guidance is what dead-locked the misnamed call
  expect(guidance).not.toContain("reveal it with")
  expect(guidance).toContain("named exactly `tool_search`")
  expect(guidance).toContain('"query"')
  // deferred ids keep the reveal guidance, unknown ids get a plain message
  expect(ToolSearch.unknownToolGuidance("lsp")).toBe(
    "Unknown tool: lsp It is registered but deferred. If it appears under `Revealed Deferred Tools`, call it directly by its exact id and do NOT call `tool_search` again for it; otherwise reveal it with `tool_search` once, then call it directly by name.",
  )
  expect(ToolSearch.unknownToolGuidance("bashh")).toBe("Unknown tool: bashh")
})

describe("session.tool-search prompt loop (phase 2)", () => {
  // qwen4-max sees browser_* in the wire array from turn 1; the deferred
  // catalog must not advertise them for that route.
  const qwenConfig = (url: string): Partial<ConfigInfo.Info> => {
    const base = testProviderConfig(url)
    const test = base.provider!.test!
    return {
      ...base,
      provider: {
        ...base.provider,
        test: {
          ...test,
          models: {
            ...test.models,
            "qwen4-max": { ...test.models!["test-model"]!, id: "qwen4-max", name: "Qwen4 Max" },
          },
        },
      },
    }
  }

  const startSession = Effect.fnUntraced(function* (title: string, permission?: Permission.Ruleset) {
    const sessions = yield* Session.Service
    return yield* sessions.create({
      title,
      permission: permission ?? [{ permission: "*", pattern: "*", action: "allow" }],
    })
  })

  const promptStart = Effect.fnUntraced(function* (
    sessionID: SessionID,
    text: string,
    model?: { providerID: ProviderID; modelID: ModelID },
  ) {
    const prompt = yield* SessionPrompt.Service
    yield* prompt.prompt({
      sessionID,
      agent: "build",
      ...(model ? { model } : {}),
      noReply: true,
      parts: [{ type: "text", text }],
    })
  })

  loopIt.live("default request omits the deferred ids but includes tool_search", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const session = yield* startSession("Defer default")
        yield* promptStart(session.id, "start")
        yield* llm.text("one")
        yield* prompt.loop({ sessionID: session.id })

        const lists = wireLists(yield* llm.inputs)
        for (const names of lists) for (const id of ToolSearch.DEFERRED_TOOL_IDS) expect(names).not.toContain(id)
        const names = lists[0]
        expect(names).toContain("tool_search")
        // the always-visible core tools keep their presence
        expect(names).toContain("read")
        expect(names).toContain("edit")
        expect(names).toContain("bash")
        // phase 2 keeps the flow-entry and closeout tools always exposed
        expect(names).toContain("chimera_obligations_list")
        expect(names).toContain("chimera_audit_recent")
      }),
      { git: true, config: testProviderConfig },
    ),
  )

  loopIt.live("qwen4-max (disclosure off by default) exposes every deferred id and advertises nothing to reveal", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* startSession("Qwen visible tools")
        yield* promptStart(session.id, "start", {
          providerID: ProviderID.make("test"),
          modelID: ModelID.make("qwen4-max"),
        })
        yield* llm.tool("tool_search", { query: "browser" })
        yield* llm.text("no reveal needed")
        yield* prompt.loop({ sessionID: session.id })

        const inputs = yield* llm.inputs
        const names = wireLists(inputs)[0]
        // Disclosure is off for qwen4-max by default, so every deferred id is
        // in the wire array from the first request.
        for (const id of ToolSearch.DEFERRED_TOOL_IDS) expect(names).toContain(id)
        expect(names).toContain("tool_search")

        // the registry description view says nothing is deferred
        const body = inputs.find((entry) => Array.isArray(entry.tools) && (entry.tools as unknown[]).length > 0)!
        const searchTool = ((body.tools ?? []) as Array<{ function?: { name?: string; description?: string } }>).find(
          (entry) => entry.function?.name === "tool_search",
        )
        expect(searchTool?.function?.description).toContain("Progressive tool disclosure is disabled")
        expect(searchTool?.function?.description).not.toContain("browser automation")

        // tool_search has nothing to reveal on this route
        const outputs = (yield* sessions.messages({ sessionID: session.id })).flatMap((m) => m.parts)
        const search = outputs.find((part) => part.type === "tool" && part.tool === "tool_search")
        if (search?.type !== "tool" || search.state.status !== "completed") throw new Error("missing tool_search part")
        expect(search.state.output).toContain("progressive tool disclosure is disabled")
        expect(search.state.output).not.toContain("browser_open")

        const toolSearch = yield* ToolSearch.Service
        const revealed = yield* toolSearch.revealed(session.id)
        expect(revealed.size).toBe(0)
      }),
      { git: true, config: qwenConfig },
    ),
  )

  loopIt.live("tool_search config re-enables disclosure on qwen4-max and can disable it elsewhere", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service

        // qwen4-max + models override: disclosure back on -> deferred ids hidden.
        const sessions = yield* Session.Service

        // qwen4-max + models override: disclosure back on -> deferred ids hidden.
        const qwen = yield* startSession("Qwen disclosure re-enabled")
        yield* promptStart(qwen.id, "start", {
          providerID: ProviderID.make("test"),
          modelID: ModelID.make("qwen4-max"),
        })
        yield* llm.text("one")
        yield* prompt.loop({ sessionID: qwen.id })
        const qwenNames = wireLists(yield* llm.inputs)[0]
        for (const id of ToolSearch.DEFERRED_TOOL_IDS) expect(qwenNames).not.toContain(id)
        expect(qwenNames).toContain("tool_search")

        // default test-model + enabled:false -> every deferred id visible.
        const plain = yield* startSession("Default model disclosure off")
        yield* promptStart(plain.id, "start")
        yield* llm.text("two")
        yield* prompt.loop({ sessionID: plain.id })
        const plainNames = wireLists(yield* llm.inputs).at(-1)!
        for (const id of ToolSearch.DEFERRED_TOOL_IDS) expect(plainNames).toContain(id)

        const toolSearch = yield* ToolSearch.Service
        expect((yield* toolSearch.revealed(plain.id)).size).toBe(0)
        expect(sessions).toBeDefined()
      }),
      {
        git: true,
        config: (url) => ({
          ...qwenConfig(url),
          tool_search: { enabled: false, models: { "qwen4-max": true } },
        }),
      },
    ),
  )

  loopIt.live("revealing never touches the tools array; the tail section carries id + signature + summary", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* startSession("Reveal lsp tail")
        yield* promptStart(session.id, "start")
        yield* llm.tool("tool_search", { query: "language server" })
        yield* llm.text("revealed")
        yield* prompt.loop({ sessionID: session.id })

        // the revealed tool never appears in any captured request's tool array
        for (const names of wireLists(yield* llm.inputs)) expect(names).not.toContain("lsp")

        const outputs = (yield* sessions.messages({ sessionID: session.id })).flatMap((m) => m.parts)
        const search = outputs.find((part) => part.type === "tool" && part.tool === "tool_search")
        if (search?.type !== "tool" || search.state.status !== "completed") throw new Error("missing tool_search part")
        expect(search.state.output).toContain("callable by name immediately")
        expect(search.state.output).toContain("NOT call `tool_search` again for these tools")
        // the full .txt description ships inside the tool_search result
        expect(search.state.output).toContain("Interact with Language Server Protocol")

        const contexts = runtimeContextTexts(yield* sessions.messages({ sessionID: session.id }))
        const section = contexts.find((text) => text.includes("## Revealed Deferred Tools"))
        expect(section).toBeDefined()
        // the section leads with direct callability and forbids re-searching
        expect(section).toContain("directly callable now")
        expect(section).toContain("Do NOT call `tool_search` again")
        expect(section).not.toContain("NOT in your tool list")
        // compact signature is present: lsp requires operation, filePath, line, character
        expect(section).toContain("- `lsp(operation: string, filePath: string, line: integer, character: integer")
        expect(section).toContain("Language-server code intelligence")
      }),
      { git: true, config: testProviderConfig },
    ),
  )

  loopIt.live("repair path executes a revealed tool called by name through the normal path", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* startSession("Repair execute")
        yield* promptStart(session.id, "start")
        yield* llm.tool("tool_search", { query: "model schedule" })
        yield* llm.text("revealed")
        yield* prompt.loop({ sessionID: session.id })

        yield* promptStart(session.id, "now call the revealed scheduler tool")
        yield* llm.tool("subagent_model_schedule", { limit: 3 })
        yield* llm.text("done")
        yield* prompt.loop({ sessionID: session.id })

        const messages = yield* sessions.messages({ sessionID: session.id })
        const part = toolPart(messages, "subagent_model_schedule")
        if (part?.type !== "tool") throw new Error("revealed tool part was never executed")
        if (part.state.status !== "completed") throw new Error(`revealed tool errored: ${JSON.stringify(part.state)}`)
        expect(part.state.output).toContain("scout")
        // and it still never entered the tool array
        for (const names of wireLists(yield* llm.inputs)) expect(names).not.toContain("subagent_model_schedule")
      }),
      { git: true, config: testProviderConfig },
    ),
  )

  loopIt.live("repair refuses a revealed-but-permission-denied tool with guidance, not execution", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const toolSearch = yield* ToolSearch.Service
        const session = yield* startSession("Revealed denied", [
          { permission: "*", pattern: "*", action: "allow" },
          { permission: "subagent_model_routes", pattern: "*", action: "deny" },
        ])
        // service-level reveal bypasses the tool_search permission filter — the
        // state a resumed older session can carry; the llm gate must still deny.
        yield* toolSearch.reveal(session.id, ["subagent_model_routes"])

        yield* promptStart(session.id, "start")
        yield* llm.tool("subagent_model_routes", { model_identity: "deepseek-v4.1-flash" })
        yield* llm.text("done")
        yield* prompt.loop({ sessionID: session.id })

        const messages = yield* sessions.messages({ sessionID: session.id })
        const invalid = toolPart(messages, "invalid")
        if (invalid?.type !== "tool" || invalid.state.status !== "completed")
          throw new Error("invalid tool part missing")
        expect(invalid.state.output).toContain("not permitted")
        expect(toolPart(messages, "subagent_model_routes")).toBeUndefined()
      }),
      { git: true, config: testProviderConfig },
    ),
  )

  loopIt.live("calling a deferred tool without reveal lands on invalid with the tool_search guidance", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* startSession("Unrevealed deferred")
        yield* promptStart(session.id, "start")
        yield* llm.tool("chimera_oracle_get", { ref: "oracle:zz" })
        yield* llm.text("done")
        yield* prompt.loop({ sessionID: session.id })

        const messages = yield* sessions.messages({ sessionID: session.id })
        const invalid = toolPart(messages, "invalid")
        if (invalid?.type !== "tool" || invalid.state.status !== "completed")
          throw new Error("invalid tool part missing")
        expect(invalid.state.output).toContain("reveal it with `tool_search`")
        expect(toolPart(messages, "chimera_oracle_get")).toBeUndefined()
      }),
      { git: true, config: testProviderConfig },
    ),
  )

  loopIt.live("tool_search stays visible and callable after every deferred tool is revealed", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const toolSearch = yield* ToolSearch.Service
        const session = yield* startSession("Full reveal")
        // reveal the whole deferred catalog up front (service-level, bypasses
        // the tool_search permission filter): the gateway must not be a
        // one-shot tool that leaves the visible set once the catalog is empty
        yield* toolSearch.reveal(session.id, [...ToolSearch.DEFERRED_TOOL_IDS])

        yield* promptStart(session.id, "start")
        yield* llm.tool("tool_search", { query: "browser" })
        yield* llm.text("done")
        yield* prompt.loop({ sessionID: session.id })

        // tool_search rode every wire request and executed (all matches were
        // already revealed)
        for (const names of wireLists(yield* llm.inputs)) expect(names).toContain("tool_search")
        const messages = yield* sessions.messages({ sessionID: session.id })
        const search = toolPart(messages, "tool_search")
        if (search?.type !== "tool" || search.state.status !== "completed")
          throw new Error("tool_search did not execute after full reveal")
        expect(search.state.output).toContain("Already revealed in this session")
      }),
      { git: true, config: testProviderConfig },
    ),
  )

  loopIt.live("a ruleset denying tool_search cannot remove it from the model-visible set", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* startSession("Denied gateway", [
          { permission: "*", pattern: "*", action: "allow" },
          { permission: "tool_search", pattern: "*", action: "deny" },
        ])
        yield* promptStart(session.id, "start")
        yield* llm.tool("tool_search", { query: "browser" })
        yield* llm.text("done")
        yield* prompt.loop({ sessionID: session.id })

        // the visibility invariant wins over the deny rule: the gateway stays
        // on the wire and the call routes into the real tool (reaching its
        // permission gate, which refuses it) instead of being intercepted as
        // an unknown tool with self-referential reveal guidance
        for (const names of wireLists(yield* llm.inputs)) expect(names).toContain("tool_search")
        const messages = yield* sessions.messages({ sessionID: session.id })
        expect(toolPart(messages, "invalid")).toBeUndefined()
        const search = toolPart(messages, "tool_search")
        if (search?.type !== "tool") throw new Error("tool_search call never reached the tool")
        // the permission system stays the call-time kill switch
        expect(search.state.status).toBe("error")
      }),
      { git: true, config: testProviderConfig },
    ),
  )

  loopIt.live("a misnamed tool-search alias call is repaired into a real tool_search execution", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* startSession("Alias repair")
        yield* promptStart(session.id, "start")
        // the self-lock trigger: the model renames the gateway; the repair
        // path canonicalizes the alias instead of intercepting it as unknown
        yield* llm.tool("tool-search", { query: "language server" })
        yield* llm.text("done")
        yield* prompt.loop({ sessionID: session.id })

        const messages = yield* sessions.messages({ sessionID: session.id })
        expect(toolPart(messages, "invalid")).toBeUndefined()
        const search = toolPart(messages, "tool_search")
        if (search?.type !== "tool" || search.state.status !== "completed")
          throw new Error("alias call was not repaired into tool_search")
        expect(search.state.output).toContain("lsp")
      }),
      { git: true, config: testProviderConfig },
    ),
  )

  loopIt.live("a compaction summary promotes earlier reveals into the array and drops the tail section", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* startSession("Promote on compaction")
        yield* promptStart(session.id, "start")
        yield* llm.tool("tool_search", { query: "language server" })
        yield* llm.text("revealed")
        yield* prompt.loop({ sessionID: session.id })

        // Seed a completed compaction-summary assistant message: exactly the
        // fact resolveTools/runtime-context derive the promotion boundary from.
        const firstUser = (yield* sessions.messages({ sessionID: session.id })).find((m) => m.info.role === "user")!
        yield* sessions.updateMessage({
          id: MessageID.ascending(),
          role: "assistant",
          parentID: firstUser.info.id,
          sessionID: session.id,
          mode: "compaction",
          agent: "compaction",
          summary: true,
          finish: "stop",
          cost: 0,
          path: { cwd: "/tmp", root: "/tmp" },
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          modelID: ModelID.make("test-model"),
          providerID: ProviderID.make("test"),
          time: { created: Date.now(), completed: Date.now() },
        })

        yield* promptStart(session.id, "after compaction")
        yield* llm.text("ok")
        yield* prompt.loop({ sessionID: session.id })

        // promoted: lsp now rides the request tool array
        const lists = wireLists(yield* llm.inputs)
        expect(lists[lists.length - 1]).toContain("lsp")
        // and the tail section is gone: the compaction boundary resets the
        // runtime-context snapshot, and the fresh snapshot omits the section
        // because every reveal was promoted.
        const messages = yield* sessions.messages({ sessionID: session.id })
        const contexts = runtimeContextTexts(messages)
        expect(contexts.some((text) => text.includes("## Revealed Deferred Tools"))).toBe(true)
        expect(contexts[contexts.length - 1]).not.toContain("## Revealed Deferred Tools")
      }),
      { git: true, config: testProviderConfig },
    ),
  )

  loopIt.live("already-revealed matches are noted, no-match lists the new categories", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* startSession("Reveal twice")
        yield* promptStart(session.id, "start")
        yield* llm.tool("tool_search", { query: "browser" })
        yield* llm.tool("tool_search", { query: "browser" })
        yield* llm.tool("tool_search", { query: "zzz-not-a-tool" })
        yield* llm.text("done")
        yield* prompt.loop({ sessionID: session.id })

        const outputs = (yield* sessions.messages({ sessionID: session.id }))
          .flatMap((message) => message.parts)
          .filter((part) => part.type === "tool" && part.tool === "tool_search")
          .map((part) => (part.type === "tool" && part.state.status === "completed" ? part.state.output : ""))
        expect(outputs.length).toBe(3)
        expect(outputs[0]).toContain("callable by name immediately")
        expect(outputs[0]).toContain("browser_open")
        expect(outputs[0]).toContain("NOT call `tool_search` again for these tools")
        expect(outputs[1]).toContain("Already revealed in this session (still callable by name)")
        expect(outputs[1]).toContain("NOT call `tool_search` again for these tools")
        expect(outputs[1]).not.toContain("Revealed tools (")
        expect(outputs[2]).toContain('No deferred tools matched "zzz-not-a-tool"')
        expect(outputs[2]).toContain("Deferred categories: browser_*")
        expect(outputs[2]).toContain("chimera_oracle_*")
      }),
      { git: true, config: testProviderConfig },
    ),
  )

  loopIt.live("permission-denied deferred tools are never revealed and stay off the tail section", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* startSession("Deny browser", [
          { permission: "*", pattern: "*", action: "allow" },
          { permission: "browser_open", pattern: "*", action: "deny" },
        ])
        yield* promptStart(session.id, "start")
        yield* llm.tool("tool_search", { query: "browser" })
        yield* llm.text("done")
        yield* prompt.loop({ sessionID: session.id })

        // nothing browser-related enters the wire array anymore (phase 2)
        for (const names of wireLists(yield* llm.inputs)) expect(names).not.toContain("browser_snapshot")
        const contexts = runtimeContextTexts(yield* sessions.messages({ sessionID: session.id }))
        const section = contexts.find((text) => text.includes("## Revealed Deferred Tools"))
        expect(section).toBeDefined()
        expect(section).toContain("browser_snapshot")
        expect(section).not.toContain("browser_open")
      }),
      { git: true, config: testProviderConfig },
    ),
  )
})

// The pre-reveal "Unknown tool" degradation on the non-AI-SDK executors: the
// GitLab-workflow executor and the Codex Responses executor emit the enriched
// "Unknown tool ... deferred" message, while a revealed tool called by name
// executes through the revealedCallable view. The harness cannot force the
// workflow-model branch, so the Codex Responses path is driven directly here
// (same pattern as test/session/codex-responses.test.ts).
describe("session.tool-search unknown tool", () => {
  function codexModel() {
    return {
      id: "gpt-5.5",
      name: "GPT 5.5",
      providerID: "openai",
      api: { id: "gpt-5.5", npm: "@ai-sdk/openai", url: "" },
      status: "active",
      capabilities: {
        temperature: true,
        reasoning: true,
        attachment: false,
        toolcall: true,
        input: { text: true, audio: false, image: false, video: false, pdf: false },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context: 400_000, input: 272_000, output: 128_000 },
      options: {},
      headers: {},
      family: "gpt-5",
      release_date: "2026-01-01",
      variants: {},
    } as unknown as CodexResponsesInput["model"]
  }

  function responseStream(chunks: unknown[]) {
    const encoder = new TextEncoder()
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}`).join("\n\n") + "\n\ndata: [DONE]\n\n"),
        )
        controller.close()
      },
    })
  }

  function toolCallChunks(name: string) {
    return [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: `fc-${name}`, type: "function_call", call_id: `call-${name}`, name },
      },
      { type: "response.function_call_arguments.delta", output_index: 0, delta: "{}" },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { id: `fc-${name}`, type: "function_call", call_id: `call-${name}`, name, arguments: "{}" },
      },
      { type: "response.completed", response: { id: `resp-${name}`, usage: { input_tokens: 1, output_tokens: 1 } } },
    ]
  }

  async function drive(input: Partial<CodexResponsesInput>, name = "lsp") {
    using server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(responseStream(toolCallChunks(name)), {
          headers: { "Content-Type": "text/event-stream" },
        })
      },
    })
    const events: any[] = []
    for await (const event of CodexResponses.stream({
      sessionID: "session-tool-search-defer",
      model: codexModel(),
      system: ["You are concise."],
      messages: [{ role: "user", content: "Hello" }],
      tools: {},
      params: {
        temperature: 0.2,
        topP: 0.8,
        topK: undefined,
        maxOutputTokens: undefined,
        options: { reasoningEffort: "high", reasoningSummary: "auto" },
      },
      headers: {},
      auth: { type: "oauth", refresh: "refresh", access: "access", expires: Date.now() + 60_000, accountId: "acc-123" },
      abort: new AbortController().signal,
      endpoint: `${server.url.origin}/backend-api/codex/responses`,
      ...input,
    } as CodexResponsesInput))
      events.push(event)
    return events
  }

  test("calling a deferred tool before reveal yields the enriched tool_search error", async () => {
    const events = await drive({})
    const failure = events.find((event) => event.type === "tool-error")
    expect(failure?.error.message).toBe(
      "Unknown tool: lsp It is registered but deferred. If it appears under `Revealed Deferred Tools`, call it directly by its exact id and do NOT call `tool_search` again for it; otherwise reveal it with `tool_search` once, then call it directly by name.",
    )
  })

  test("a revealed tool called by name executes through the revealedCallable view", async () => {
    const events = await drive({
      revealedCallable: {
        lsp: tool({
          inputSchema: jsonSchema<{ operation?: string }>({
            type: "object",
            properties: { operation: { type: "string" } },
          }),
          execute: async () => ({ output: "revealed-ok", title: "lsp", metadata: {} }),
        }),
      },
    })
    const result = events.find((event) => event.type === "tool-result")
    expect(result?.output).toEqual({ output: "revealed-ok", title: "lsp", metadata: {} })
    expect(events.find((event) => event.type === "tool-error")).toBeUndefined()
  })

  test("a misnamed tool-search alias executes the registered gateway on the codex wire", async () => {
    const events = await drive(
      {
        tools: {
          tool_search: tool({
            inputSchema: jsonSchema<{ query?: string }>({
              type: "object",
              properties: { query: { type: "string" } },
            }),
            execute: async () => ({ output: "gateway-ok", title: "tool_search", metadata: {} }),
          }),
        },
      },
      "tool-search",
    )
    const result = events.find((event) => event.type === "tool-result")
    expect(result?.output).toEqual({ output: "gateway-ok", title: "tool_search", metadata: {} })
    expect(events.find((event) => event.type === "tool-error")).toBeUndefined()
  })

  test("an unresolvable tool_search alias gets gateway guidance, not a self-referential reveal hint", async () => {
    const events = await drive({}, "tool-search")
    const failure = events.find((event) => event.type === "tool-error")
    expect(failure?.error.message).toContain("named exactly `tool_search`")
    expect(failure?.error.message).not.toContain("reveal it with")
  })
})

// OpenAI-native tool_search (client execution). The provider tool is built by
// SessionPrompt.resolveTools and only reaches the wire through
// applyNativeToolSearch (llm.ts), so both halves are covered here.
describe("session.tool-search native gateway (openai.tool_search)", () => {
  const parameters = {
    type: "object",
    properties: { query: { type: "string" }, limit: { type: "integer" } },
    required: ["query"],
  }
  // Every deferred id gets a schema so a query can project any match.
  const schemas = Object.fromEntries(
    ToolSearch.DEFERRED_TOOLS.map((tool) => [tool.id, { type: "object", properties: {} }]),
  ) as ToolSearch.NativeToolSearchInput["schemas"]
  schemas.browser_open = { type: "object", properties: { url: { type: "string" } }, required: ["url"] }
  const options = { toolCallId: "call_native", messages: [], abortSignal: new AbortController().signal }
  const run = async (input: ToolSearch.NativeToolSearchInput, args: unknown) => {
    const native = ToolSearch.nativeToolSearch(input)
    const execute = native.execute as unknown as (
      request: unknown,
      options: unknown,
    ) => PromiseLike<{ tools: Array<Record<string, unknown>> }>
    return execute({ arguments: args, call_id: "call_native" }, options)
  }
  const gateway = (overrides: Partial<ToolSearch.NativeToolSearchInput> = {}): ToolSearch.NativeToolSearchInput => ({
    agentMode: "primary",
    permission: [],
    parameters,
    schemas,
    reveal: async () => {},
    ...overrides,
  })

  test("builds a provider-defined client-execution tool_search", () => {
    const native = ToolSearch.nativeToolSearch(gateway()) as unknown as {
      type: string
      id: string
      args: Record<string, unknown>
    }
    expect(native.type).toBe("provider")
    expect(native.id).toBe("openai.tool_search")
    expect(native.args).toEqual({ execution: "client", description: expect.stringContaining("deferred tools"), parameters })
  })

  test("projects matched tools with their full description, schema, and defer_loading", async () => {
    const revealed: string[][] = []
    const output = await run(
      gateway({ reveal: async (ids) => void revealed.push([...ids]) }),
      { query: "browser_open", limit: 1 },
    )
    expect(output.tools).toEqual([
      {
        type: "function",
        name: "browser_open",
        description: ToolSearch.DEFERRED_DESCRIPTIONS.browser_open,
        parameters: schemas.browser_open,
        defer_loading: true,
      },
    ])
    expect(revealed).toEqual([["browser_open"]])
  })

  test("returns no tools for a miss and reveals nothing", async () => {
    const revealed: string[][] = []
    const output = await run(
      gateway({ reveal: async (ids) => void revealed.push([...ids]) }),
      { query: "zzz-not-a-tool" },
    )
    expect(output.tools).toEqual([])
    expect(revealed).toEqual([])
  })

  test("drops permission-denied deferred tools from the native catalog", async () => {
    const output = await run(
      gateway({ permission: [{ permission: "browser_open", pattern: "*", action: "deny" }] }),
      { query: "browser", limit: 10 },
    )
    const names = output.tools.map((tool) => tool.name)
    expect(names).not.toContain("browser_open")
    expect(names).toContain("browser_snapshot")
  })

  test("hides subagent-hidden preference tools for subagent agents", async () => {
    const primary = await run(gateway(), { query: "subagent_model_prefer" })
    expect(primary.tools.map((tool) => tool.name)).toEqual(["subagent_model_prefer"])
    const subagent = await run(gateway({ agentMode: "subagent" }), { query: "subagent_model_prefer" })
    expect(subagent.tools).toEqual([])
  })
})

describe("session.tool-search native wire gate", () => {
  const native = ToolSearch.nativeToolSearch({
    agentMode: "primary",
    permission: [],
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    schemas: {},
    reveal: async () => {},
  }) as unknown as AITool
  const functionTool = tool({
    description: "gateway",
    inputSchema: jsonSchema({ type: "object", properties: { query: { type: "string" } } }),
    execute: async () => "ok",
  })
  const model = (overrides: Record<string, unknown> = {}) => ({
    api: { npm: "@ai-sdk/openai" },
    wire_api: "responses",
    backend_semantics: "codex",
    ...overrides,
  })
const gate = (
tools: Record<string, AITool>,
overrides: Record<string, unknown> = {},
providerWireAPI?: "chat" | "responses",
    nativeToolSearch: AITool | null = native,
    providerID?: string,
) => {
applyNativeToolSearch(
tools,
// @ts-expect-error structural model stub for the pure gate
{ model: model(overrides), nativeToolSearch: nativeToolSearch ?? undefined },
      providerWireAPI,
      providerID,
)
return tools
}
  test("replaces the function gateway on the openai responses wire", () => {
    const tools = gate({ tool_search: functionTool })
    expect(tools.tool_search).toBe(native)
  })

  test("accepts the provider-level responses wire when the model omits wire_api", () => {
    const tools = gate({ tool_search: functionTool }, { wire_api: undefined }, "responses")
    expect(tools.tool_search).toBe(native)
  })

  test("keeps the function gateway for every non-native transport", () => {
    expect(gate({ tool_search: functionTool }, { wire_api: "chat" }).tool_search).toBe(functionTool)
    expect(gate({ tool_search: functionTool }, { wire_api: undefined }, "chat").tool_search).toBe(functionTool)
    expect(gate({ tool_search: functionTool }, { backend_semantics: undefined }).tool_search).toBe(functionTool)
    expect(gate({ tool_search: functionTool }, { backend_semantics: "alibailian" }).tool_search).toBe(functionTool)
    expect(gate({ tool_search: functionTool }, { api: { npm: "@ai-sdk/openai-compatible" } }).tool_search).toBe(
      functionTool,
    )
  })

test("does nothing when no native tool was built or the record has no gateway", () => {
expect(gate({ tool_search: functionTool }, {}, undefined, null).tool_search).toBe(functionTool)
const withoutGateway = gate({ read: functionTool })
expect(Object.keys(withoutGateway)).toEqual(["read"])
  })

  test("treats the official OpenAI provider as OAI-native without explicit wire/semantics config", () => {
    // The built-in openai loader always uses the Responses transport, so an
    // absent wire_api and backend_semantics must not keep the function tool.
    const tools = gate(
      { tool_search: functionTool },
      { wire_api: undefined, backend_semantics: undefined },
      undefined,
      native,
      "openai",
    )
    expect(tools.tool_search).toBe(native)
  })

  test("keeps the function gateway on the official provider's explicit chat wire", () => {
    expect(
      gate(
        { tool_search: functionTool },
        { wire_api: "chat", backend_semantics: undefined },
        undefined,
        native,
        "openai",
      ).tool_search,
    ).toBe(functionTool)
  })
})
