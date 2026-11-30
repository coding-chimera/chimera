import { describe, expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { Session as SessionNs } from "@/session/session"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID, type SessionID } from "@/contracts/session-ids"
import { ModelID, ProviderID } from "@/provider/schema"
import { AppRuntime } from "../../src/composition/app-runtime"
import { WithInstance } from "../../src/project/with-instance"
import { Database } from "../../src/storage/db"
import { SessionTable, WorkBriefTable } from "../../src/storage/tables/session.sql"
import { tmpdir } from "../fixture/fixture"

function create(input?: SessionNs.CreateInput) {
  return AppRuntime.runPromise(SessionNs.Service.use((svc) => svc.create(input)))
}

function fork(input: SessionNs.ForkInput) {
  return AppRuntime.runPromise(SessionNs.Service.use((svc) => svc.fork(input)))
}

function get(id: SessionID) {
  return AppRuntime.runPromise(SessionNs.Service.use((svc) => svc.get(id)))
}

function children(parentID: SessionID) {
  return AppRuntime.runPromise(SessionNs.Service.use((svc) => svc.children(parentID)))
}

function list(input?: SessionNs.ListInput) {
  return AppRuntime.runPromise(SessionNs.Service.use((svc) => svc.list(input)))
}

function messages(sessionID: SessionID) {
  return AppRuntime.runPromise(SessionNs.Service.use((svc) => svc.messages({ sessionID })))
}

function remove(sessionID: SessionID) {
  return AppRuntime.runPromise(SessionNs.Service.use((svc) => svc.remove(sessionID)))
}

async function seedMessages(sessionID: SessionID, count: number) {
  const ids: MessageID[] = []
  for (let i = 0; i < count; i++) {
    const id = MessageID.ascending()
    ids.push(id)
    await AppRuntime.runPromise(
      SessionNs.Service.use((svc) =>
        svc.updateMessage({
          id,
          sessionID,
          role: "user",
          time: { created: Date.now() + i },
          agent: "test",
          model: { providerID: "test", modelID: "test" },
          tools: {},
          mode: "",
        } as unknown as MessageV2.Info),
      ),
    )
    await AppRuntime.runPromise(
      SessionNs.Service.use((svc) =>
        svc.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: id,
          type: "text",
          text: `m${i}`,
        }),
      ),
    )
  }
  return ids
}

function rowKind(id: SessionID) {
  return Database.use((db) => db.select().from(SessionTable).where(eq(SessionTable.id, id)).get())?.kind
}

function workBriefRow(id: SessionID) {
  return Database.use((db) => db.select().from(WorkBriefTable).where(eq(WorkBriefTable.session_id, id)).get())
}

describe("Session.fork extensions", () => {
  test("default fork keeps excluding the anchor message", async () => {
    await using tmp = await tmpdir({ git: true })
    await WithInstance.provide({
      directory: tmp.path,
      fn: async () => {
        const original = await create({})
        const ids = await seedMessages(original.id, 3)

        const forked = await fork({ sessionID: original.id, messageID: ids[1] })
        const copied = await messages(forked.id)

        expect(copied).toHaveLength(1)
        expect((copied[0].parts[0] as MessageV2.TextPart).text).toBe("m0")
        expect(forked.kind).toBeUndefined()

        await remove(original.id)
      },
    })
  })

  test("inclusive fork copies the anchor message itself", async () => {
    await using tmp = await tmpdir({ git: true })
    await WithInstance.provide({
      directory: tmp.path,
      fn: async () => {
        const original = await create({})
        const ids = await seedMessages(original.id, 3)

        const forked = await fork({ sessionID: original.id, messageID: ids[1], inclusive: true })
        const copied = await messages(forked.id)

        expect(copied).toHaveLength(2)
        expect(copied.map((msg) => (msg.parts[0] as MessageV2.TextPart).text)).toEqual(["m0", "m1"])

        await remove(original.id)
      },
    })
  })

  test("question fork carries parentID, kind, agent, model, title and denies delegation", async () => {
    await using tmp = await tmpdir({ git: true })
    await WithInstance.provide({
      directory: tmp.path,
      fn: async () => {
        const original = await create({})

        const forked = await fork({
          sessionID: original.id,
          parentID: original.id,
          kind: "question",
          agent: "general",
          model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
          title: "Why does this work?",
        })

        expect(forked.parentID).toBe(original.id)
        expect(forked.kind).toBe("question")
        expect(rowKind(forked.id)).toBe("question")
        expect(forked.agent).toBe("general")
        expect(forked.model?.providerID).toBe(ProviderID.make("test"))
        expect(forked.model?.id).toBe(ModelID.make("test"))
        expect(forked.title).toBe("Why does this work?")
        expect(forked.permission).toContainEqual({ permission: "task", pattern: "*", action: "deny" })
        expect(forked.permission).toContainEqual({ permission: "chimera_swarm", pattern: "*", action: "deny" })
        expect(forked.permission).toContainEqual({ permission: "orchestrate", pattern: "*", action: "deny" })

        expect((await get(forked.id)).kind).toBe("question")

        await remove(original.id)
      },
    })
  })

  test("question fork strips ultra variant while non-question fork keeps it", async () => {
    await using tmp = await tmpdir({ git: true })
    await WithInstance.provide({
      directory: tmp.path,
      fn: async () => {
        const original = await create({})

        const question = await fork({
          sessionID: original.id,
          parentID: original.id,
          kind: "question",
          model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test"), variant: "ultra" },
        })
        const regular = await fork({
          sessionID: original.id,
          model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test"), variant: "high" },
        })

        expect(question.model?.variant).toBeUndefined()
        expect(regular.model?.variant).toBe("high")

        await remove(original.id)
      },
    })
  })

  test("workbrief copies the source snapshot and stays empty otherwise", async () => {
    await using tmp = await tmpdir({ git: true })
    await WithInstance.provide({
      directory: tmp.path,
      fn: async () => {
        const original = await create({})
        const data = {
          intent: "answer the question",
          confirmedDecisions: ["keep it read-only"],
          constraints: [],
          acceptanceCriteria: [],
          openQuestions: [],
          relevantEvidence: [],
          closeout: [],
        }
        Database.use((db) => db.insert(WorkBriefTable).values([{ session_id: original.id, data }]).run())

        const withBrief = await fork({ sessionID: original.id, workbrief: true })
        expect(workBriefRow(withBrief.id)?.data).toEqual(data)

        const withoutBrief = await fork({ sessionID: original.id })
        expect(workBriefRow(withoutBrief.id)).toBeUndefined()

        await remove(original.id)
      },
    })
  })

  test("children excludes question sessions by default", async () => {
    await using tmp = await tmpdir({ git: true })
    await WithInstance.provide({
      directory: tmp.path,
      fn: async () => {
        const parent = await create({})
        const child = await create({ parentID: parent.id })
        const question = await fork({ sessionID: parent.id, parentID: parent.id, kind: "question" })

        const kids = await children(parent.id)

        expect(kids.map((kid) => kid.id)).toEqual([child.id])
        expect(kids.some((kid) => kid.id === question.id)).toBe(false)

        await remove(parent.id)
      },
    })
  })

  test("list filters by kind while the default list keeps every session", async () => {
    await using tmp = await tmpdir({ git: true })
    await WithInstance.provide({
      directory: tmp.path,
      fn: async () => {
        const parent = await create({})
        const question = await fork({ sessionID: parent.id, parentID: parent.id, kind: "question" })

        const questions = await list({ kind: "question" })
        expect(questions.map((session) => session.id)).toContain(question.id)
        expect(questions.every((session) => session.kind === "question")).toBe(true)

        const all = await list()
        expect(all.map((session) => session.id)).toContain(question.id)
        expect(all.map((session) => session.id)).toContain(parent.id)

        await remove(parent.id)
      },
    })
  })

  test("list combines kind and parentID filters", async () => {
    await using tmp = await tmpdir({ git: true })
    await WithInstance.provide({
      directory: tmp.path,
      fn: async () => {
        const parent = await create({})
        const other = await create({})
        const ownQuestion = await fork({ sessionID: parent.id, parentID: parent.id, kind: "question" })
        const otherQuestion = await fork({ sessionID: other.id, parentID: other.id, kind: "question" })

        const questions = await list({ kind: "question", parentID: parent.id })

        expect(questions.map((session) => session.id)).toEqual([ownQuestion.id])
        expect(questions.some((session) => session.id === otherQuestion.id)).toBe(false)

        await remove(parent.id)
        await remove(other.id)
      },
    })
  })
})