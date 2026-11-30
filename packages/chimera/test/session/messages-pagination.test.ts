import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import path from "path"
import { Instance } from "../../src/project/instance"
import { WithInstance } from "../../src/project/with-instance"
import { Session as SessionNs } from "@/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, type SessionID } from "../../src/contracts/session-ids"
import { ModelID, ProviderID } from "../../src/provider/schema"
import * as Log from "@opencode-ai/core/util/log"
import { and, eq, sql } from "drizzle-orm"
import { Database } from "../../src/storage/db"
import { MessageTable } from "../../src/storage/tables/session.sql"

const root = path.join(__dirname, "../..")
void Log.init({ print: false })

function run<A, E>(fx: Effect.Effect<A, E, SessionNs.Service>) {
  return Effect.runPromise(fx.pipe(Effect.provide(SessionNs.defaultLayer)))
}

const svc = {
  ...SessionNs,
  create(input?: SessionNs.CreateInput) {
    return run(SessionNs.Service.use((svc) => svc.create(input)))
  },
  remove(id: SessionID) {
    return run(SessionNs.Service.use((svc) => svc.remove(id)))
  },
  updateMessage<T extends MessageV2.Info>(msg: T) {
    return run(SessionNs.Service.use((svc) => svc.updateMessage(msg)))
  },
  updatePart<T extends MessageV2.Part>(part: T) {
    return run(SessionNs.Service.use((svc) => svc.updatePart(part)))
  },
  fork(input: { sessionID: SessionID; messageID?: MessageID }) {
    return run(SessionNs.Service.use((svc) => svc.fork(input)))
  },
  remoteCompactionLock(sessionID: SessionID) {
    return run(SessionNs.Service.use((svc) => svc.remoteCompactionLock(sessionID)))
  },
}

async function fill(sessionID: SessionID, count: number, time = (i: number) => Date.now() + i) {
  const ids = [] as MessageID[]
  for (let i = 0; i < count; i++) {
    const id = MessageID.ascending()
    ids.push(id)
    await svc.updateMessage({
      id,
      sessionID,
      role: "user",
      time: { created: time(i) },
      agent: "test",
      model: { providerID: "test", modelID: "test" },
      tools: {},
      mode: "",
    } as unknown as MessageV2.Info)
    await svc.updatePart({
      id: PartID.ascending(),
      sessionID,
      messageID: id,
      type: "text",
      text: `m${i}`,
    })
  }
  return ids
}

async function addUser(sessionID: SessionID, text?: string) {
  const id = MessageID.ascending()
  await svc.updateMessage({
    id,
    sessionID,
    role: "user",
    time: { created: Date.now() },
    agent: "test",
    model: { providerID: "test", modelID: "test" },
    tools: {},
    mode: "",
  } as unknown as MessageV2.Info)
  if (text) {
    await svc.updatePart({
      id: PartID.ascending(),
      sessionID,
      messageID: id,
      type: "text",
      text,
    })
  }
  return id
}

async function addAssistant(
  sessionID: SessionID,
  parentID: MessageID,
  opts?: { summary?: boolean; finish?: string; error?: MessageV2.Assistant["error"] },
) {
  const id = MessageID.ascending()
  await svc.updateMessage({
    id,
    sessionID,
    role: "assistant",
    time: { created: Date.now() },
    parentID,
    modelID: ModelID.make("test"),
    providerID: ProviderID.make("test"),
    mode: "",
    agent: "default",
    path: { cwd: "/", root: "/" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    summary: opts?.summary,
    finish: opts?.finish,
    error: opts?.error,
  } as unknown as MessageV2.Info)
  return id
}

async function addCompactionPart(
  sessionID: SessionID,
  messageID: MessageID,
  tailStartID?: MessageID,
  remote: false | true | "provider" = false,
) {
  const id = PartID.ascending()
  await svc.updatePart({
    id,
    sessionID,
    messageID,
    type: "compaction",
    auto: true,
    tail_start_id: tailStartID,
    ...(remote
      ? {
          remote:
            remote === "provider"
              ? {
                  providerID: "third-party",
                  endpoint: "provider",
                  driver: "codex-responses",
                  profile: "codex-responses",
                  implementation: "responses_compaction_v2",
                  modelID: "logical-model",
                  wireModelID: "wire-model",
                  replay: {
                    format: "responses_compaction_v1",
                    wire_api: "responses",
                    compatibility_key: "safe-binding",
                  },
                  output: [{ type: "compaction", encrypted_content: "encrypted" }],
                }
              : {
                  providerID: "openai",
                  endpoint: "codex",
                  implementation: "responses_compaction_v2",
                  modelID: "gpt-5.2",
                  output: [{ type: "compaction", encrypted_content: "encrypted" }],
                },
        }
      : {}),
  } as MessageV2.CompactionPart)
  return id
}

describe("MessageV2.page", () => {
  test("returns sync result", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        await fill(session.id, 2)

        const result = MessageV2.page({ sessionID: session.id, limit: 10 })
        expect(result).toBeDefined()
        expect(result.items).toBeArray()

        await svc.remove(session.id)
      },
    })
  })

  test("pages backward with opaque cursors", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const ids = await fill(session.id, 6)

        const a = MessageV2.page({ sessionID: session.id, limit: 2 })
        expect(a.items.map((item) => item.info.id)).toEqual(ids.slice(-2))
        expect(a.items.every((item) => item.parts.length === 1)).toBe(true)
        expect(a.more).toBe(true)
        expect(a.cursor).toBeTruthy()

        const b = MessageV2.page({ sessionID: session.id, limit: 2, before: a.cursor! })
        expect(b.items.map((item) => item.info.id)).toEqual(ids.slice(-4, -2))
        expect(b.more).toBe(true)
        expect(b.cursor).toBeTruthy()

        const c = MessageV2.page({ sessionID: session.id, limit: 2, before: b.cursor! })
        expect(c.items.map((item) => item.info.id)).toEqual(ids.slice(0, 2))
        expect(c.more).toBe(false)
        expect(c.cursor).toBeUndefined()

        await svc.remove(session.id)
      },
    })
  })

  test("returns items in chronological order within a page", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const ids = await fill(session.id, 4)

        const result = MessageV2.page({ sessionID: session.id, limit: 4 })
        expect(result.items.map((item) => item.info.id)).toEqual(ids)

        await svc.remove(session.id)
      },
    })
  })

  test("returns empty items for session with no messages", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})

        const result = MessageV2.page({ sessionID: session.id, limit: 10 })
        expect(result.items).toEqual([])
        expect(result.more).toBe(false)
        expect(result.cursor).toBeUndefined()

        await svc.remove(session.id)
      },
    })
  })

  test("throws NotFoundError for non-existent session", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const fake = "non-existent-session" as SessionID
        expect(() => MessageV2.page({ sessionID: fake, limit: 10 })).toThrow("NotFoundError")
      },
    })
  })

  test("handles exact limit boundary", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const ids = await fill(session.id, 3)

        const result = MessageV2.page({ sessionID: session.id, limit: 3 })
        expect(result.items.map((item) => item.info.id)).toEqual(ids)
        expect(result.more).toBe(false)
        expect(result.cursor).toBeUndefined()

        await svc.remove(session.id)
      },
    })
  })

  test("limit of 1 returns single newest message", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const ids = await fill(session.id, 5)

        const result = MessageV2.page({ sessionID: session.id, limit: 1 })
        expect(result.items).toHaveLength(1)
        expect(result.items[0].info.id).toBe(ids[ids.length - 1])
        expect(result.more).toBe(true)

        await svc.remove(session.id)
      },
    })
  })

  test("hydrates multiple parts per message", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const [id] = await fill(session.id, 1)

        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: id,
          type: "text",
          text: "extra",
        })

        const result = MessageV2.page({ sessionID: session.id, limit: 10 })
        expect(result.items).toHaveLength(1)
        expect(result.items[0].parts).toHaveLength(2)

        await svc.remove(session.id)
      },
    })
  })

  test("accepts cursors from fractional timestamps", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const ids = await fill(session.id, 4, (i) => 1000.5 + i)

        const a = MessageV2.page({ sessionID: session.id, limit: 2 })
        const b = MessageV2.page({ sessionID: session.id, limit: 2, before: a.cursor! })

        expect(a.items.map((item) => item.info.id)).toEqual(ids.slice(-2))
        expect(b.items.map((item) => item.info.id)).toEqual(ids.slice(0, 2))

        await svc.remove(session.id)
      },
    })
  })

  test("messages with same timestamp are ordered by id", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const ids = await fill(session.id, 4, () => 1000)

        const a = MessageV2.page({ sessionID: session.id, limit: 2 })
        expect(a.items.map((item) => item.info.id)).toEqual(ids.slice(-2))
        expect(a.more).toBe(true)

        const b = MessageV2.page({ sessionID: session.id, limit: 2, before: a.cursor! })
        expect(b.items.map((item) => item.info.id)).toEqual(ids.slice(0, 2))
        expect(b.more).toBe(false)

        await svc.remove(session.id)
      },
    })
  })

  test("does not return messages from other sessions", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const a = await svc.create({})
        const b = await svc.create({})
        await fill(a.id, 3)
        await fill(b.id, 2)

        const resultA = MessageV2.page({ sessionID: a.id, limit: 10 })
        const resultB = MessageV2.page({ sessionID: b.id, limit: 10 })
        expect(resultA.items).toHaveLength(3)
        expect(resultB.items).toHaveLength(2)
        expect(resultA.items.every((item) => item.info.sessionID === a.id)).toBe(true)
        expect(resultB.items.every((item) => item.info.sessionID === b.id)).toBe(true)

        await svc.remove(a.id)
        await svc.remove(b.id)
      },
    })
  })

  test("large limit returns all messages without cursor", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const ids = await fill(session.id, 10)

        const result = MessageV2.page({ sessionID: session.id, limit: 100 })
        expect(result.items).toHaveLength(10)
        expect(result.items.map((item) => item.info.id)).toEqual(ids)
        expect(result.more).toBe(false)
        expect(result.cursor).toBeUndefined()

        await svc.remove(session.id)
      },
    })
  })
})

describe("MessageV2.stream", () => {
  test("yields items newest first", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const ids = await fill(session.id, 5)

        const items = Array.from(MessageV2.stream(session.id))
        expect(items.map((item) => item.info.id)).toEqual(ids.slice().reverse())

        await svc.remove(session.id)
      },
    })
  })

  test("yields nothing for empty session", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})

        const items = Array.from(MessageV2.stream(session.id))
        expect(items).toHaveLength(0)

        await svc.remove(session.id)
      },
    })
  })

  test("yields single message", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const ids = await fill(session.id, 1)

        const items = Array.from(MessageV2.stream(session.id))
        expect(items).toHaveLength(1)
        expect(items[0].info.id).toBe(ids[0])

        await svc.remove(session.id)
      },
    })
  })

  test("hydrates parts for each yielded message", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        await fill(session.id, 3)

        const items = Array.from(MessageV2.stream(session.id))
        for (const item of items) {
          expect(item.parts).toHaveLength(1)
          expect(item.parts[0].type).toBe("text")
        }

        await svc.remove(session.id)
      },
    })
  })

  test("handles sets exceeding internal page size", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const ids = await fill(session.id, 60)

        const items = Array.from(MessageV2.stream(session.id))
        expect(items).toHaveLength(60)
        expect(items[0].info.id).toBe(ids[ids.length - 1])
        expect(items[59].info.id).toBe(ids[0])

        await svc.remove(session.id)
      },
    })
  })

  test("is a sync generator", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        await fill(session.id, 1)

        const gen = MessageV2.stream(session.id)
        const first = gen.next()
        // sync generator returns { value, done } directly, not a Promise
        expect(first).toHaveProperty("value")
        expect(first).toHaveProperty("done")
        expect(first.done).toBe(false)

        await svc.remove(session.id)
      },
    })
  })
})

describe("MessageV2.parts", () => {
  test("returns parts for a message", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const [id] = await fill(session.id, 1)

        const result = MessageV2.parts(id)
        expect(result).toHaveLength(1)
        expect(result[0].type).toBe("text")
        expect((result[0] as MessageV2.TextPart).text).toBe("m0")

        await svc.remove(session.id)
      },
    })
  })

  test("returns empty array for message with no parts", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const id = await addUser(session.id)

        const result = MessageV2.parts(id)
        expect(result).toEqual([])

        await svc.remove(session.id)
      },
    })
  })

  test("returns multiple parts in order", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const [id] = await fill(session.id, 1)

        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: id,
          type: "text",
          text: "second",
        })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: id,
          type: "text",
          text: "third",
        })

        const result = MessageV2.parts(id)
        expect(result).toHaveLength(3)
        expect((result[0] as MessageV2.TextPart).text).toBe("m0")
        expect((result[1] as MessageV2.TextPart).text).toBe("second")
        expect((result[2] as MessageV2.TextPart).text).toBe("third")

        await svc.remove(session.id)
      },
    })
  })

  test("returns empty for non-existent message id", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        await svc.create({})
        const result = MessageV2.parts(MessageID.ascending())
        expect(result).toEqual([])
      },
    })
  })

  test("parts contain sessionID and messageID", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const [id] = await fill(session.id, 1)

        const result = MessageV2.parts(id)
        expect(result[0].sessionID).toBe(session.id)
        expect(result[0].messageID).toBe(id)

        await svc.remove(session.id)
      },
    })
  })
})

describe("MessageV2.get", () => {
  test("returns message with hydrated parts", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const [id] = await fill(session.id, 1)

        const result = MessageV2.get({ sessionID: session.id, messageID: id })
        expect(result.info.id).toBe(id)
        expect(result.info.sessionID).toBe(session.id)
        expect(result.info.role).toBe("user")
        expect(result.parts).toHaveLength(1)
        expect((result.parts[0] as MessageV2.TextPart).text).toBe("m0")

        await svc.remove(session.id)
      },
    })
  })

  test("throws NotFoundError for non-existent message", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})

        expect(() => MessageV2.get({ sessionID: session.id, messageID: MessageID.ascending() })).toThrow(
          "NotFoundError",
        )

        await svc.remove(session.id)
      },
    })
  })

  test("scopes by session id", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const a = await svc.create({})
        const b = await svc.create({})
        const [id] = await fill(a.id, 1)

        expect(() => MessageV2.get({ sessionID: b.id, messageID: id })).toThrow("NotFoundError")
        const result = MessageV2.get({ sessionID: a.id, messageID: id })
        expect(result.info.id).toBe(id)

        await svc.remove(a.id)
        await svc.remove(b.id)
      },
    })
  })

  test("returns message with multiple parts", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const [id] = await fill(session.id, 1)

        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: id,
          type: "text",
          text: "extra",
        })

        const result = MessageV2.get({ sessionID: session.id, messageID: id })
        expect(result.parts).toHaveLength(2)

        await svc.remove(session.id)
      },
    })
  })

  test("returns assistant message with correct role", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const uid = await addUser(session.id, "hello")
        const aid = await addAssistant(session.id, uid)

        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: aid,
          type: "text",
          text: "response",
        })

        const result = MessageV2.get({ sessionID: session.id, messageID: aid })
        expect(result.info.role).toBe("assistant")
        expect(result.parts).toHaveLength(1)
        expect((result.parts[0] as MessageV2.TextPart).text).toBe("response")

        await svc.remove(session.id)
      },
    })
  })

  test("returns message with zero parts", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const id = await addUser(session.id)

        const result = MessageV2.get({ sessionID: session.id, messageID: id })
        expect(result.info.id).toBe(id)
        expect(result.parts).toEqual([])

        await svc.remove(session.id)
      },
    })
  })
})

describe("MessageV2.filterCompacted", () => {
  test("returns all messages when no compaction", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const ids = await fill(session.id, 5)

        const result = MessageV2.filterCompacted(MessageV2.stream(session.id))
        expect(result).toHaveLength(5)
        // reversed from newest-first to chronological
        expect(result.map((item) => item.info.id)).toEqual(ids)

        await svc.remove(session.id)
      },
    })
  })

  test("stops at compaction boundary and returns chronological order", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})

        // Chronological: u1(+compaction part), a1(summary, parentID=u1), u2, a2
        // Stream (newest first): a2, u2, a1(adds u1 to completed), u1(in completed + compaction) -> break
        const u1 = await addUser(session.id, "first question")
        const a1 = await addAssistant(session.id, u1, { summary: true, finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a1,
          type: "text",
          text: "summary",
        })
        await addCompactionPart(session.id, u1)

        const u2 = await addUser(session.id, "new question")
        const a2 = await addAssistant(session.id, u2)
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a2,
          type: "text",
          text: "new response",
        })

        const result = MessageV2.filterCompacted(MessageV2.stream(session.id))
        // Includes compaction boundary: u1, a1, u2, a2
        expect(result[0].info.id).toBe(u1)
        expect(result.length).toBe(4)

        await svc.remove(session.id)
      },
    })
  })

  test("handles empty iterable", () => {
    const result = MessageV2.filterCompacted([])
    expect(result).toEqual([])
  })

  test("does not break on compaction part without matching summary", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})

        const u1 = await addUser(session.id, "hello")
        await addCompactionPart(session.id, u1)
        await addUser(session.id, "world")

        const result = MessageV2.filterCompacted(MessageV2.stream(session.id))
        expect(result).toHaveLength(2)

        await svc.remove(session.id)
      },
    })
  })

  test("skips assistant with error even if marked as summary", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})

        const u1 = await addUser(session.id, "hello")
        await addCompactionPart(session.id, u1)

        const error = new MessageV2.APIError({
          message: "boom",
          isRetryable: true,
        }).toObject() as MessageV2.Assistant["error"]
        await addAssistant(session.id, u1, { summary: true, finish: "end_turn", error })
        await addUser(session.id, "retry")

        const result = MessageV2.filterCompacted(MessageV2.stream(session.id))
        // Error assistant doesn't add to completed, so compaction boundary never triggers
        expect(result).toHaveLength(3)

        await svc.remove(session.id)
      },
    })
  })

  test("skips assistant without finish even if marked as summary", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})

        const u1 = await addUser(session.id, "hello")
        await addCompactionPart(session.id, u1)

        // summary=true but no finish
        await addAssistant(session.id, u1, { summary: true })
        await addUser(session.id, "next")

        const result = MessageV2.filterCompacted(MessageV2.stream(session.id))
        expect(result).toHaveLength(3)

        await svc.remove(session.id)
      },
    })
  })

  test("accepts aborted summary with content at the compaction boundary", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})

        const u0 = await addUser(session.id, "older question")
        const a0 = await addAssistant(session.id, u0, { finish: "end_turn" })
        const u1 = await addUser(session.id, "first question")
        const error = new MessageV2.AbortedError({ message: "Aborted" }).toObject() as MessageV2.Assistant["error"]
        const a1 = await addAssistant(session.id, u1, { summary: true, finish: "end_turn", error })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a1,
          type: "text",
          text: "summary",
        })
        await addCompactionPart(session.id, u1)

        const u2 = await addUser(session.id, "new question")
        const a2 = await addAssistant(session.id, u2)

        const result = MessageV2.filterCompacted(MessageV2.stream(session.id))
        // The abort landed after the summary finished; its text content still completes the boundary.
        expect(result.map((item) => item.info.id)).toEqual([u1, a1, u2, a2])
        expect(result.map((item) => item.info.id)).not.toContain(a0)

        await svc.remove(session.id)
      },
    })
  })

  test("accepts aborted summary with content at the active compaction tail", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})

        const u1 = await addUser(session.id, "first")
        const a1 = await addAssistant(session.id, u1, { finish: "end_turn" })
        const u2 = await addUser(session.id, "second")
        const a2 = await addAssistant(session.id, u2, { finish: "end_turn" })

        const c1 = await addUser(session.id)
        await addCompactionPart(session.id, c1, u2)
        const error = new MessageV2.AbortedError({ message: "Aborted" }).toObject() as MessageV2.Assistant["error"]
        const s1 = await addAssistant(session.id, c1, { summary: true, finish: "end_turn", error })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: s1,
          type: "text",
          text: "summary",
        })

        const u3 = await addUser(session.id, "third")
        const a3 = await addAssistant(session.id, u3, { finish: "end_turn" })

        const scan = MessageV2.scanCompacted(MessageV2.stream(session.id))
        expect(scan.messages.map((item) => item.info.id)).toEqual([c1, s1, u2, a2, u3, a3])
        // Bounded consumption stops at the retained tail instead of reading pre-compaction history.
        expect(scan.raw.map((item) => item.info.id)).toEqual([a3, u3, s1, c1, a2, u2])
        expect(scan.messages.map((item) => item.info.id)).not.toContain(a1)

        await svc.remove(session.id)
      },
    })
  })

  test("rejects aborted summary without replayable content", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})

        const u1 = await addUser(session.id, "hello")
        await addCompactionPart(session.id, u1)

        const error = new MessageV2.AbortedError({ message: "Aborted" }).toObject() as MessageV2.Assistant["error"]
        const a1 = await addAssistant(session.id, u1, { summary: true, finish: "end_turn", error })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a1,
          type: "step-start",
        })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a1,
          type: "reasoning",
          text: "thinking",
          time: { start: 0 },
        })
        await addUser(session.id, "retry")

        const result = MessageV2.filterCompacted(MessageV2.stream(session.id))
        // Only structural parts, so the boundary is not completed and full history stays.
        expect(result).toHaveLength(3)

        await svc.remove(session.id)
      },
    })
  })

  test("rejects aborted summary without finish", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})

        const u1 = await addUser(session.id, "hello")
        await addCompactionPart(session.id, u1)

        const error = new MessageV2.AbortedError({ message: "Aborted" }).toObject() as MessageV2.Assistant["error"]
        const a1 = await addAssistant(session.id, u1, { summary: true, error })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a1,
          type: "text",
          text: "summary",
        })
        await addUser(session.id, "next")

        const result = MessageV2.filterCompacted(MessageV2.stream(session.id))
        expect(result).toHaveLength(3)

        await svc.remove(session.id)
      },
    })
  })

  test("stops consuming newest-first history at the active compaction tail and preserves chronological order", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})

        const u1 = await addUser(session.id, "first")
        const a1 = await addAssistant(session.id, u1, { finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a1,
          type: "text",
          text: "first reply",
        })

        const u2 = await addUser(session.id, "second")
        const a2 = await addAssistant(session.id, u2, { finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a2,
          type: "text",
          text: "second reply",
        })

        const c1 = await addUser(session.id)
        await addCompactionPart(session.id, c1, u2)
        const s1 = await addAssistant(session.id, c1, { summary: true, finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: s1,
          type: "text",
          text: "summary",
        })

        const u3 = await addUser(session.id, "third")
        const a3 = await addAssistant(session.id, u3, { finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a3,
          type: "text",
          text: "third reply",
        })

        const consumed: MessageID[] = []
        const history: Iterable<MessageV2.WithParts> = {
          *[Symbol.iterator]() {
            for (const message of MessageV2.stream(session.id)) {
              if (message.info.id === a1 || message.info.id === u1) throw new Error("consumed history before active tail")
              consumed.push(message.info.id)
              yield message
            }
          },
        }
        const result = MessageV2.filterCompacted(history)

        expect(consumed).toEqual([a3, u3, s1, c1, a2, u2])
        expect(result.map((item) => item.info.id)).toEqual([c1, s1, u2, a2, u3, a3])

        await svc.remove(session.id)
      },
    })
  })

  test("preserves full provider history when replaying remote compaction as text", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})

        const u1 = await addUser(session.id, "first")
        const a1 = await addAssistant(session.id, u1, { finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a1,
          type: "text",
          text: "first reply",
        })

        const u2 = await addUser(session.id, "second")
        const a2 = await addAssistant(session.id, u2, { finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a2,
          type: "text",
          text: "second reply",
        })

        const c1 = await addUser(session.id)
        await addCompactionPart(session.id, c1, u2, true)
        const s1 = await addAssistant(session.id, c1, { summary: true, finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: s1,
          type: "text",
          text: "Remote Codex compaction installed.",
        })

        const u3 = await addUser(session.id, "third")

        const encoded = MessageV2.filterCompacted(MessageV2.stream(session.id))
        const text = MessageV2.filterCompacted(MessageV2.stream(session.id), { remoteCompaction: "text" })

        expect(encoded.map((item) => item.info.id)).toEqual([c1, s1, u2, a2, u3])
        expect(text.map((item) => item.info.id)).toEqual([u1, a1, u2, a2, u3])

        await svc.remove(session.id)
      },
    })
  })

  test("extracts generic provider remote lock across internal pagination", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const messageID = await addUser(session.id)
        const partID = await addCompactionPart(session.id, messageID, undefined, "provider")
        await fill(session.id, 60)

        expect(await svc.remoteCompactionLock(session.id)).toEqual({
          providerID: ProviderID.make("third-party"),
          modelID: ModelID.make("logical-model"),
          endpoint: "provider",
          wireModelID: "wire-model",
          driver: "codex-responses",
          format: "responses_compaction_v1",
          wireAPI: "responses",
          compatibilityKey: "safe-binding",
          messageID,
          partID,
        })

        await svc.remove(session.id)
      },
    })
  })

  test("applies generic provider tail disposition and preserves full history as text", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const u1 = await addUser(session.id, "first")
        const a1 = await addAssistant(session.id, u1, { finish: "end_turn" })
        const u2 = await addUser(session.id, "second")
        const a2 = await addAssistant(session.id, u2, { finish: "end_turn" })
        const c1 = await addUser(session.id)
        await addCompactionPart(session.id, c1, u2, "provider")
        const s1 = await addAssistant(session.id, c1, { summary: true, finish: "end_turn" })
        const u3 = await addUser(session.id, "third")

        const encoded = MessageV2.filterCompacted(MessageV2.stream(session.id))
        const text = MessageV2.filterCompacted(MessageV2.stream(session.id), { remoteCompaction: "text" })

        expect(encoded.map((item) => item.info.id)).toEqual([c1, s1, u2, a2, u3])
        expect(text.map((item) => item.info.id)).toEqual([u1, a1, u2, a2, u3])

        await svc.remove(session.id)
      },
    })
  })

  test("fork inherits generic provider lock and remaps its tail boundary", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const u1 = await addUser(session.id, "first")
        await addAssistant(session.id, u1, { finish: "end_turn" })
        const u2 = await addUser(session.id, "second")
        await addAssistant(session.id, u2, { finish: "end_turn" })
        const c1 = await addUser(session.id)
        await addCompactionPart(session.id, c1, u2, "provider")
        await addAssistant(session.id, c1, { summary: true, finish: "end_turn" })
        await addUser(session.id, "third")

        const parentLock = await svc.remoteCompactionLock(session.id)
        const forked = await svc.fork({ sessionID: session.id })
        const childLock = await svc.remoteCompactionLock(forked.id)

        expect(childLock).toMatchObject({
          providerID: "third-party",
          modelID: "logical-model",
          endpoint: "provider",
          wireModelID: "wire-model",
          driver: "codex-responses",
          format: "responses_compaction_v1",
          wireAPI: "responses",
          compatibilityKey: "safe-binding",
        })
        expect(childLock?.messageID).not.toBe(parentLock?.messageID)
        expect(childLock?.partID).not.toBe(parentLock?.partID)
        if (!childLock) throw new Error("Expected forked generic remote compaction lock")

        const lockMessage = MessageV2.get({ sessionID: forked.id, messageID: childLock.messageID })
        const part = lockMessage.parts.find((item) => item.id === childLock.partID)
        expect(part?.type).toBe("compaction")
        if (!part || part.type !== "compaction") throw new Error("Expected forked generic compaction part")
        expect(part.remote?.endpoint).toBe("provider")
        const tailStartID = part.tail_start_id
        expect(tailStartID).toBeDefined()
        if (!tailStartID) throw new Error("Expected forked compaction tail boundary")
        expect(MessageV2.get({ sessionID: forked.id, messageID: tailStartID }).info.id).toBe(tailStartID)

        await svc.remove(forked.id)
        await svc.remove(session.id)
      },
    })
  })

  test("fork remaps compaction tail_start_id for filterCompacted", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})

        const u1 = await addUser(session.id, "first")
        const a1 = await addAssistant(session.id, u1, { finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a1,
          type: "text",
          text: "first reply",
        })

        const u2 = await addUser(session.id, "second")
        const a2 = await addAssistant(session.id, u2, { finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a2,
          type: "text",
          text: "second reply",
        })

        const c1 = await addUser(session.id)
        await addCompactionPart(session.id, c1, u2)
        const s1 = await addAssistant(session.id, c1, { summary: true, finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: s1,
          type: "text",
          text: "summary",
        })

        const u3 = await addUser(session.id, "third")
        const a3 = await addAssistant(session.id, u3, { finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a3,
          type: "text",
          text: "third reply",
        })

        const parentFiltered = MessageV2.filterCompacted(MessageV2.stream(session.id))
        expect(parentFiltered.map((item) => item.info.id)).toEqual([c1, s1, u2, a2, u3, a3])

        const forked = await svc.fork({ sessionID: session.id })
        const childFiltered = MessageV2.filterCompacted(MessageV2.stream(forked.id))
        expect(childFiltered).toHaveLength(parentFiltered.length)

        const tailPart = childFiltered.flatMap((m) => m.parts).find((p) => p.type === "compaction")
        expect(tailPart?.type).toBe("compaction")
        if (!tailPart || tailPart.type !== "compaction") throw new Error("Expected forked compaction part")
        expect(tailPart.tail_start_id).toBeDefined()
        expect(childFiltered.some((m) => m.info.id === tailPart.tail_start_id)).toBe(true)

        await svc.remove(forked.id)
        await svc.remove(session.id)
      },
    })
  })

  test("retains an assistant tail when compaction starts inside a turn", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})

        const u1 = await addUser(session.id, "first")
        const a1 = await addAssistant(session.id, u1, { finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a1,
          type: "text",
          text: "first reply",
        })

        const u2 = await addUser(session.id, "second")
        const a2 = await addAssistant(session.id, u2, { finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a2,
          type: "text",
          text: "second reply",
        })
        const a3 = await addAssistant(session.id, u2, { finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a3,
          type: "text",
          text: "tail reply",
        })

        const c1 = await addUser(session.id)
        await addCompactionPart(session.id, c1, a3)
        const s1 = await addAssistant(session.id, c1, { summary: true, finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: s1,
          type: "text",
          text: "summary",
        })

        const u3 = await addUser(session.id, "third")
        const a4 = await addAssistant(session.id, u3, { finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a4,
          type: "text",
          text: "third reply",
        })

        const result = MessageV2.filterCompacted(MessageV2.stream(session.id))

        expect(result.map((item) => item.info.id)).toEqual([c1, s1, a3, u3, a4])

        await svc.remove(session.id)
      },
    })
  })

  test("prefers latest compaction boundary when repeated compactions exist", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})

        const u1 = await addUser(session.id, "first")
        const a1 = await addAssistant(session.id, u1, { finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a1,
          type: "text",
          text: "first reply",
        })

        const u2 = await addUser(session.id, "second")
        const a2 = await addAssistant(session.id, u2, { finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a2,
          type: "text",
          text: "second reply",
        })

        const c1 = await addUser(session.id)
        await addCompactionPart(session.id, c1, u2)
        const s1 = await addAssistant(session.id, c1, { summary: true, finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: s1,
          type: "text",
          text: "summary one",
        })

        const u3 = await addUser(session.id, "third")
        const a3 = await addAssistant(session.id, u3, { finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a3,
          type: "text",
          text: "third reply",
        })

        const c2 = await addUser(session.id)
        await addCompactionPart(session.id, c2, u3)
        const s2 = await addAssistant(session.id, c2, { summary: true, finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: s2,
          type: "text",
          text: "summary two",
        })

        const u4 = await addUser(session.id, "fourth")
        const a4 = await addAssistant(session.id, u4, { finish: "end_turn" })
        await svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: a4,
          type: "text",
          text: "fourth reply",
        })

        const result = MessageV2.filterCompacted(MessageV2.stream(session.id))

        expect(result.map((item) => item.info.id)).toEqual([c2, s2, u3, a3, u4, a4])

        await svc.remove(session.id)
      },
    })
  })

  test("works with array input", () => {
    // filterCompacted accepts any Iterable, not just generators
    const id = MessageID.ascending()
    const items: MessageV2.WithParts[] = [
      {
        info: {
          id,
          sessionID: "s1",
          role: "user",
          time: { created: 1 },
          agent: "test",
          model: { providerID: "test", modelID: "test" },
        } as unknown as MessageV2.Info,
        parts: [{ type: "text", text: "hello" }] as unknown as MessageV2.Part[],
      },
    ]
    const result = MessageV2.filterCompacted(items)
    expect(result).toHaveLength(1)
    expect(result[0].info.id).toBe(id)
  })
})

describe("MessageV2.cursor", () => {
  test("encode/decode roundtrip", () => {
    const input = { id: MessageID.ascending(), time: 1234567890 }
    const encoded = MessageV2.cursor.encode(input)
    const decoded = MessageV2.cursor.decode(encoded)
    expect(decoded.id).toBe(input.id)
    expect(decoded.time).toBe(input.time)
  })

  test("encode/decode with fractional time", () => {
    const input = { id: MessageID.ascending(), time: 1234567890.5 }
    const encoded = MessageV2.cursor.encode(input)
    const decoded = MessageV2.cursor.decode(encoded)
    expect(decoded.time).toBe(1234567890.5)
  })

  test("encoded cursor is base64url", () => {
    const encoded = MessageV2.cursor.encode({ id: MessageID.ascending(), time: 0 })
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/)
  })
})

describe("MessageV2 consistency", () => {
  test("page hydration matches get for each message", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        await fill(session.id, 3)

        const paged = MessageV2.page({ sessionID: session.id, limit: 10 })
        for (const item of paged.items) {
          const got = MessageV2.get({ sessionID: session.id, messageID: item.info.id as MessageID })
          expect(got.info).toEqual(item.info)
          expect(got.parts).toEqual(item.parts)
        }

        await svc.remove(session.id)
      },
    })
  })

  test("parts from get match standalone parts call", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const [id] = await fill(session.id, 1)

        const got = MessageV2.get({ sessionID: session.id, messageID: id })
        const standalone = MessageV2.parts(id)
        expect(got.parts).toEqual(standalone)

        await svc.remove(session.id)
      },
    })
  })

  test("stream collects same messages as exhaustive page iteration", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        await fill(session.id, 7)

        const streamed = Array.from(MessageV2.stream(session.id))

        const paged = [] as MessageV2.WithParts[]
        let cursor: string | undefined
        while (true) {
          const result = MessageV2.page({ sessionID: session.id, limit: 3, before: cursor })
          for (let i = result.items.length - 1; i >= 0; i--) {
            paged.push(result.items[i])
          }
          if (!result.more || !result.cursor) break
          cursor = result.cursor
        }

        expect(streamed.map((m) => m.info.id)).toEqual(paged.map((m) => m.info.id))

        await svc.remove(session.id)
      },
    })
  })

  test("filterCompacted of full stream returns same as Array.from when no compaction", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        await fill(session.id, 4)

        const filtered = MessageV2.filterCompacted(MessageV2.stream(session.id))
        const all = Array.from(MessageV2.stream(session.id)).reverse()

        expect(filtered.map((m) => m.info.id)).toEqual(all.map((m) => m.info.id))

        await svc.remove(session.id)
      },
    })
  })
})

describe("MessageV2 stored summary repair (retired)", () => {
  const storedSummaryDiffs = (sessionID: SessionID, messageID: MessageID) => {
    const row = Database.use((db) =>
      db
        .select({ data: MessageTable.data })
        .from(MessageTable)
        .where(and(eq(MessageTable.id, messageID), eq(MessageTable.session_id, sessionID)))
        .get(),
    )
    return (row?.data as { summary?: { diffs?: unknown } } | undefined)?.summary?.diffs
  }

  const totalChanges = () => Database.use((db) => db.get(sql`select total_changes() as n`)) as { n: number }

  // A diff blob whose serialized JSON is larger than the retired write budget.
  // New writes never store message diffs, so these rows model legacy data only.
  const oversizedDiffs = () => [
    {
      file: "big.txt",
      patch: "x".repeat(MessageV2.MAX_STORED_MESSAGE_SUMMARY_BYTES + 64),
      additions: 1,
      deletions: 0,
    },
  ]

  async function addWithSummary(sessionID: SessionID, diffs: unknown) {
    const id = MessageID.ascending()
    await svc.updateMessage({
      id,
      sessionID,
      role: "user",
      time: { created: Date.now() },
      agent: "test",
      model: { providerID: "test", modelID: "test" },
      tools: {},
      mode: "",
      summary: { diffs },
    } as unknown as MessageV2.Info)
    return id
  }

  test("paging leaves a legacy oversized summary untouched", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const legacy = await addWithSummary(session.id, oversizedDiffs())
        expect(storedSummaryDiffs(session.id, legacy)).not.toEqual([])

        MessageV2.page({ sessionID: session.id, limit: 10 })

        expect(storedSummaryDiffs(session.id, legacy)).not.toEqual([])

        await svc.remove(session.id)
      },
    })
  })

  test("paging a long session with legacy blobs performs no writes", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        // 120 messages => MessageV2.stream pages 50 at a time, so this is the
        // long-session paging pattern that used to re-run the UPDATE per page.
        await fill(session.id, 120)
        const late = await addWithSummary(session.id, oversizedDiffs())

        // Prime the per-boot part-reconcile marker; only the retired summary
        // repair is under test here, and it must stay off the read path.
        MessageV2.page({ sessionID: session.id, limit: 50 })

        const before = totalChanges().n
        for (let i = 0; i < 3; i++) MessageV2.page({ sessionID: session.id, limit: 50 })
        const paged = MessageV2.page({ sessionID: session.id, limit: 50 })
        MessageV2.page({ sessionID: session.id, limit: 50, before: paged.cursor! })
        MessageV2.get({ sessionID: session.id, messageID: late })
        expect(Array.from(MessageV2.stream(session.id)).length).toBe(121)
        expect(totalChanges().n - before).toBe(0)

        // The retired repair never rewrites legacy rows, on read or later.
        expect(storedSummaryDiffs(session.id, late)).not.toEqual([])

        await svc.remove(session.id)
      },
    })
  })
})

describe("MessageV2.partsTail (R1 hotspot-1)", () => {
  test("returns the exact tail of parts() in the same order", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const parent = await addUser(session.id, "go")
        const messageID = await addAssistant(session.id, parent)
        for (let i = 0; i < 10; i++) {
          await svc.updatePart({
            id: PartID.ascending(),
            sessionID: session.id,
            messageID,
            type: "text",
            text: `p${i}`,
          })
        }

        const all = MessageV2.parts(messageID)
        expect(all.length).toBe(10)
        expect(MessageV2.partsTail(messageID, 3)).toEqual(all.slice(-3))
        expect(MessageV2.partsTail(messageID, 1)).toEqual(all.slice(-1))
        // limit >= total returns everything, still in ascending id order
        expect(MessageV2.partsTail(messageID, 50)).toEqual(all)
        expect(MessageV2.partsTail(messageID, 0)).toEqual([])

        await svc.remove(session.id)
      },
    })
  })
})

describe("MessageV2.recent / hasMessages (B3 windowed reads)", () => {
  test("recent returns at most limit, oldest-first, matching page().items", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        await fill(session.id, 5)

        expect(MessageV2.recent({ sessionID: session.id, limit: 3 })).toEqual(
          MessageV2.page({ sessionID: session.id, limit: 3 }).items,
        )
        expect(MessageV2.recent({ sessionID: session.id, limit: 3 }).length).toBe(3)
        const all = MessageV2.recent({ sessionID: session.id, limit: 50 })
        expect(all.length).toBe(5)
        expect(all.map((m) => m.info.id)).toEqual(
          Array.from(MessageV2.stream(session.id))
            .reverse()
            .map((m) => m.info.id),
        )
        expect(MessageV2.recent({ sessionID: session.id, limit: 0 })).toEqual([])

        await svc.remove(session.id)
      },
    })
  })

  test("hasMessages probes existence without loading history", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        expect(MessageV2.hasMessages(session.id)).toBe(false)
        await addUser(session.id, "hi")
        expect(MessageV2.hasMessages(session.id)).toBe(true)
        await svc.remove(session.id)
      },
    })
  })
})

describe("MessageV2.snapshotRange / messageThread (B3 targeted summarize reads)", () => {
  async function addSnapshotParts(sessionID: SessionID, messageID: MessageID, start?: string, finish?: string) {
    if (start !== undefined) {
      await svc.updatePart({
        id: PartID.ascending(),
        sessionID,
        messageID,
        type: "step-start",
        snapshot: start,
      } as MessageV2.StepStartPart)
    }
    if (finish !== undefined) {
      await svc.updatePart({
        id: PartID.ascending(),
        sessionID,
        messageID,
        type: "step-finish",
        reason: "stop",
        snapshot: finish,
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      } as MessageV2.StepFinishPart)
    }
  }

  test("snapshotRange returns the earliest step-start and latest step-finish", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const u1 = await addUser(session.id, "one")
        const a1 = await addAssistant(session.id, u1)
        await addSnapshotParts(session.id, a1, "start-1", "finish-1")
        const u2 = await addUser(session.id, "two")
        const a2 = await addAssistant(session.id, u2)
        await addSnapshotParts(session.id, a2, "start-2", "finish-2")

        expect(MessageV2.snapshotRange(session.id)).toEqual({ from: "start-1", to: "finish-2" })
        await svc.remove(session.id)
      },
    })
  })

  test("snapshotRange ignores empty snapshots and empty sessions", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        expect(MessageV2.snapshotRange(session.id)).toEqual({})
        const u = await addUser(session.id, "x")
        const a = await addAssistant(session.id, u)
        // empty string is treated as absent, matching computeDiff's truthiness guard
        await addSnapshotParts(session.id, a, "", "")
        expect(MessageV2.snapshotRange(session.id)).toEqual({})
        await addSnapshotParts(session.id, a, "start", "finish")
        expect(MessageV2.snapshotRange(session.id)).toEqual({ from: "start", to: "finish" })
        await svc.remove(session.id)
      },
    })
  })

  test("messageThread returns the target plus its assistant children only", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        const target = await addUser(session.id, "target")
        const child = await addAssistant(session.id, target)
        const otherUser = await addUser(session.id, "other")
        await addAssistant(session.id, otherUser)

        const thread = MessageV2.messageThread(session.id, target)
        expect(thread.map((m) => m.info.id)).toEqual([target, child])
        expect(thread.every((m) => Array.isArray(m.parts))).toBe(true)
        await svc.remove(session.id)
      },
    })
  })
})

describe("B3 targeted reads match the full-history scan", () => {
  test("snapshotRange / messageThread equal the old full-history computation", async () => {
    await WithInstance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        for (let i = 0; i < 3; i++) {
          const u = await addUser(session.id, "u" + i)
          const a = await addAssistant(session.id, u)
          await svc.updatePart({
            id: PartID.ascending(),
            sessionID: session.id,
            messageID: a,
            type: "step-start",
            snapshot: "s" + i,
          } as MessageV2.StepStartPart)
          await svc.updatePart({
            id: PartID.ascending(),
            sessionID: session.id,
            messageID: a,
            type: "step-finish",
            reason: "stop",
            snapshot: "f" + i,
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          } as MessageV2.StepFinishPart)
        }

        // Old computation: scan the full oldest-first history exactly as
        // SessionSummary.computeDiff did before the targeted reads landed.
        const all = Array.from(MessageV2.stream(session.id)).reverse()
        let from: string | undefined
        let to: string | undefined
        for (const m of all) {
          if (!from) {
            for (const p of m.parts) {
              if (p.type === "step-start" && p.snapshot) {
                from = p.snapshot
                break
              }
            }
          }
          for (const p of m.parts) {
            if (p.type === "step-finish" && p.snapshot) to = p.snapshot
          }
        }
        expect(MessageV2.snapshotRange(session.id)).toEqual({ from, to })

        const target = all[0]!.info.id
        const oldThread = all.filter(
          (m) => m.info.id === target || (m.info.role === "assistant" && m.info.parentID === target),
        )
        expect(MessageV2.messageThread(session.id, target).map((m) => m.info.id)).toEqual(
          oldThread.map((m) => m.info.id),
        )

        await svc.remove(session.id)
      },
    })
  })
})
