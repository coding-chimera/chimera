import { describe, expect, test } from "bun:test"
import { createHash } from "crypto"
import { Effect } from "effect"
import type { ModelMessage } from "ai"
import type { Provider } from "../../src/provider/provider"
import { MessageV2 } from "../../src/session/message-v2"
import { resolveHistoryPrefix, type HistoryPrefixCache } from "../../src/session/prompt"
import { PromptStats } from "../../src/session/prompt-stats"

const sessionID = "ses_history_cache"
const model = { providerID: "test", id: "model-a" } as unknown as Provider.Model

function userMsg(id: string, text: string, created = 0): MessageV2.WithParts {
  return {
    info: {
      id,
      sessionID,
      role: "user",
      time: { created },
      agent: "user",
      model: { providerID: "test", modelID: "model-a" },
      tools: {},
    },
    parts: [{ id: `${id}_p1`, sessionID, messageID: id, type: "text", text }],
  } as unknown as MessageV2.WithParts
}

function assistantMsg(id: string, parentID: string, text: string, completed = 1): MessageV2.WithParts {
  return {
    info: {
      id,
      sessionID,
      role: "assistant",
      time: { created: 0, completed },
      parentID,
      modelID: "model-a",
      providerID: "test",
      mode: "",
      agent: "agent",
      path: { cwd: "/", root: "/" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [{ id: `${id}_p1`, sessionID, messageID: id, type: "text", text }],
  } as unknown as MessageV2.WithParts
}

// Resolve one step against a fake converter that counts how often the prefix is
// actually converted, so a cache hit is observable as "conversion did not run".
function step(input: {
  cache: HistoryPrefixCache | undefined
  prefix: MessageV2.WithParts[]
  index: number
  model?: Provider.Model
  remoteCompaction?: MessageV2.RemoteCompactionReplay
  fresh: ModelMessage[]
  count: () => void
}) {
  return Effect.runPromise(
    resolveHistoryPrefix({
      cache: input.cache,
      prefix: input.prefix,
      index: input.index,
      model: input.model ?? model,
      remoteCompaction: input.remoteCompaction ?? "text",
      convert: () =>
        Effect.sync(() => {
          input.count()
          return input.fresh
        }),
    }),
  )
}

describe("history prefix cache", () => {
  test("reuses cached history for an equal prefix without re-converting", async () => {
    const prefix = [userMsg("m1", "alpha"), userMsg("m2", "beta")]
    const fresh = [{ role: "user", content: "alpha" }] as ModelMessage[]
    let conversions = 0
    const count = () => conversions++

    const first = await step({ cache: undefined, prefix, index: 2, fresh, count })
    expect(first.hit).toBe(false)
    expect(conversions).toBe(1)

    const second = await step({ cache: first.cache, prefix, index: 2, fresh, count })
    expect(second.hit).toBe(true)
    expect(conversions).toBe(1)
    // Reused by reference, and structurally equal to a fresh conversion.
    expect(second.history).toBe(first.history)
    expect(second.history).toEqual([{ role: "user", content: "alpha" }])
    const serialized = JSON.stringify(second.history)
    expect(second.cache.chars).toBe(serialized.length)
    expect(second.cache.bytes).toBe(Buffer.byteLength(serialized))
  })

  test("invalidates when the compaction boundary moves", async () => {
    const prefix = [userMsg("m1", "alpha")]
    let conversions = 0
    const count = () => conversions++
    const first = await step({ cache: undefined, prefix, index: 1, fresh: [{ role: "user", content: "alpha" }], count })

    // Compaction replaces the boundary: index and/or prefix content changes.
    const longer = [userMsg("m1", "alpha"), userMsg("m2", "beta")]
    const next = await step({ cache: first.cache, prefix: longer, index: 2, fresh: [], count })
    expect(next.hit).toBe(false)
    expect(conversions).toBe(2)
  })

  test("invalidates when a history part's content changes", async () => {
    const prefix = [userMsg("m1", "alpha")]
    let conversions = 0
    const count = () => conversions++
    const first = await step({ cache: undefined, prefix, index: 1, fresh: [], count })

    // Same id, different text length (summary trim / edit).
    const trimmed = [userMsg("m1", "alph")]
    const next = await step({ cache: first.cache, prefix: trimmed, index: 1, fresh: [], count })
    expect(next.hit).toBe(false)
    expect(conversions).toBe(2)
  })

  test("invalidates when an assistant completion time changes", async () => {
    const prefix = [userMsg("m1", "alpha"), assistantMsg("m2", "m1", "done", 5)]
    let conversions = 0
    const count = () => conversions++
    const first = await step({ cache: undefined, prefix, index: 2, fresh: [], count })

    const revised = [userMsg("m1", "alpha"), assistantMsg("m2", "m1", "done", 6)]
    const next = await step({ cache: first.cache, prefix: revised, index: 2, fresh: [], count })
    expect(next.hit).toBe(false)
    expect(conversions).toBe(2)
  })

  test("invalidates on model change", async () => {
    const prefix = [userMsg("m1", "alpha")]
    let conversions = 0
    const count = () => conversions++
    const first = await step({ cache: undefined, prefix, index: 1, fresh: [], count })

    const other = { providerID: "test", id: "model-b" } as unknown as Provider.Model
    const next = await step({ cache: first.cache, prefix, index: 1, model: other, fresh: [], count })
    expect(next.hit).toBe(false)
    expect(conversions).toBe(2)
  })

  test("invalidates on remoteCompaction mode change", async () => {
    const prefix = [userMsg("m1", "alpha")]
    let conversions = 0
    const count = () => conversions++
    const first = await step({ cache: undefined, prefix, index: 1, fresh: [], count })

    const next = await step({ cache: first.cache, prefix, index: 1, remoteCompaction: "encoded", fresh: [], count })
    expect(next.hit).toBe(false)
    expect(conversions).toBe(2)
  })

  test("precomputed history text and hash match PromptStats' own serialization", async () => {
    const prefix = [userMsg("m1", "alpha"), assistantMsg("m2", "m1", "done")]
    const history = [{ role: "user", content: "alpha" }, { role: "assistant", content: "done" }] as ModelMessage[]
    let conversions = 0
    const first = await step({ cache: undefined, prefix, index: 2, fresh: history, count: () => conversions++ })

    const base = {
      sessionID: "ses_history_cache" as never,
      messageID: "msg_history_cache" as never,
      step: 2,
      agent: "build",
      providerID: "test",
      modelID: "model-a",
      system: ["sys"],
      history,
      runtime: [] as ModelMessage[],
      current: [{ role: "user", content: "next" }] as ModelMessage[],
      extra: [] as ModelMessage[],
      tools: {},
    }
    const cached = PromptStats.summarizePreparedRequest({
      ...base,
      precomputedHistory: { chars: first.cache.chars, bytes: first.cache.bytes, hash: first.cache.hash },
    })
    const selfComputed = PromptStats.summarizePreparedRequest(base)

    expect("text" in first.cache).toBe(false)
    expect(first.cache.chars).toBe(JSON.stringify(history).length)
    expect(first.cache.bytes).toBe(Buffer.byteLength(JSON.stringify(history)))
    expect(first.cache.hash).toBe(createHash("sha256").update(JSON.stringify(history)).digest("hex").slice(0, 16))
    expect(cached.fingerprints.history).toBe(selfComputed.fingerprints.history)
    expect(cached.fingerprints.request).toBe(selfComputed.fingerprints.request)
    expect(cached.totals).toEqual(selfComputed.totals)
  })

  test("undefined cache always re-converts (plugin-transform guard path)", async () => {
    const prefix = [userMsg("m1", "alpha")]
    let conversions = 0
    const count = () => conversions++
    const fresh = [{ role: "user", content: "alpha" }] as ModelMessage[]
    // prompt.ts passes cache:undefined whenever a message-transform plugin hook
    // is registered (history may be rewritten in place with the same id/length).
    // Every step must then re-convert even for an identical prefix — this is the
    // invariant the guard relies on to keep Lean KeySound.
    const first = await step({ cache: undefined, prefix, index: 1, fresh, count })
    expect(first.hit).toBe(false)
    const second = await step({ cache: undefined, prefix, index: 1, fresh, count })
    expect(second.hit).toBe(false)
    expect(conversions).toBe(2)
  })
})