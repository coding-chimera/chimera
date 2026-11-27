import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { eq, sql } from "drizzle-orm"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Bus } from "@/bus"
import { Session } from "@/session/session"
import { SessionPrompt } from "@/session/prompt"
import { ModelID, ProviderID } from "@/provider/schema"
import { Database } from "@/storage/db"
import { SessionTable } from "@/storage/tables/session.sql"
import { makePromptHarness, testProviderConfig } from "../fixture/prompt-harness"
import { provideTmpdirServer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(makePromptHarness())

const providerID = ProviderID.make("test")
const modelA = { id: ModelID.make("model-a"), providerID }
const modelB = { providerID, modelID: ModelID.make("model-b") }

function rowModel(id: Session.Info["id"]) {
  return Database.use((db) =>
    db.select({ model: SessionTable.model }).from(SessionTable).where(eq(SessionTable.id, id)).get(),
  )?.model
}

// Counts UPDATE statements that name the `model` column (even when the value is
// unchanged), which is precisely "the session row was rewritten for its model".
// Independent of bus event timing, so the idempotence assertion cannot be masked
// by an unrelated `session.updated` publish.
function armModelWriteCounter() {
  Database.use((db) => {
    db.run(sql`CREATE TABLE IF NOT EXISTS test_model_write (n INTEGER)`)
    db.run(
      sql`CREATE TRIGGER IF NOT EXISTS test_model_write_trg AFTER UPDATE OF model ON session BEGIN INSERT INTO test_model_write (n) VALUES (1); END`,
    )
  })
  return () =>
    Database.use((db) => (db.get(sql`SELECT COUNT(*) AS n FROM test_model_write`) as { n: number } | undefined)?.n ?? 0)
}

describe("session.model persistence on the v1 path", () => {
  it.live("persists the resolved model with the experimental event system off and does not rewrite an identical model", () =>
    provideTmpdirServer(
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const prompt = yield* SessionPrompt.Service
          const chat = yield* sessions.create({ title: "Model persist", model: modelA })
          expect(rowModel(chat.id)).toEqual(modelA)

          const countModelWrites = armModelWriteCounter()
          const eventModels: string[] = []
          const unsub = Bus.subscribe(Session.Event.Updated, (event) => {
            if (event.properties.info.id === chat.id) eventModels.push(event.properties.info.model?.id ?? "")
          })
          const previous = Flag.OPENCODE_EXPERIMENTAL_EVENT_SYSTEM
          Flag.OPENCODE_EXPERIMENTAL_EVENT_SYSTEM = false
          try {
            yield* prompt.prompt({
              sessionID: chat.id,
              agent: "build",
              model: modelB,
              noReply: true,
              parts: [{ type: "text", text: "switch model" }],
            })
            yield* Effect.sleep("50 millis")

            expect(rowModel(chat.id)?.id).toBe(modelB.modelID)
            expect(rowModel(chat.id)?.providerID).toBe(providerID)
            expect(rowModel(chat.id)?.variant).toBeUndefined()
            expect(countModelWrites()).toBe(1)
            expect(eventModels).toContain(modelB.modelID)

            yield* prompt.prompt({
              sessionID: chat.id,
              agent: "build",
              model: modelB,
              noReply: true,
              parts: [{ type: "text", text: "same model again" }],
            })
            yield* Effect.sleep("50 millis")

            expect(rowModel(chat.id)?.id).toBe(modelB.modelID)
            expect(countModelWrites()).toBe(1)
          } finally {
            Flag.OPENCODE_EXPERIMENTAL_EVENT_SYSTEM = previous
            unsub()
          }
        }),
      { git: true, config: testProviderConfig },
    ),
  )
})