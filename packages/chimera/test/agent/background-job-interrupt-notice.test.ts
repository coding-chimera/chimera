// (S1/C1/T4) Interrupted-job owner notification: when a running background job
// is terminated by instance dispose (registry finalizer or an interrupt-only
// settle) or by open-time boot reconciliation after a crash, the owner session
// must durably learn about the interruption — a synthetic user message in its
// history, consumed by the owner's next real turn. No prompt/loop runs during
// dispose/boot. Idempotent per (job id, generation); ownerless jobs and removed
// owner sessions are skipped; explicit cancel() never notifies.
import { afterEach, describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { BackgroundJob } from "../../src/agent/background-job"
import { Config } from "../../src/config/config"
import { SessionID } from "../../src/contracts/session-ids"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { MessageV2 } from "../../src/session/message-v2"
import { Session } from "../../src/session/session"
import { disposeAllInstances, provideInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(Session.defaultLayer, BackgroundJob.defaultLayer, Config.defaultLayer, CrossSpawnSpawner.defaultLayer),
)

const noticeModel = { id: ModelID.make("notice-model"), providerID: ProviderID.make("notice-provider") }

afterEach(async () => {
  await disposeAllInstances()
})

/** Synthetic interrupt notices persisted into the owner's message history. */
const notices = (sessionID: SessionID) =>
  Effect.sync(() =>
    MessageV2.page({ sessionID, limit: 50 }).items.filter(
      (msg) =>
        msg.info.role === "user" &&
        msg.parts.some((part) => part.type === "text" && part.synthetic === true && part.text.includes("was interrupted by")),
    ),
  )

const noticeText = (msg: MessageV2.WithParts) =>
  msg.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")

describe("agent.background-job interrupt notice (T4)", () => {
  it.live("dispose finalizer persists a synthetic interrupt notice into the owner history", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const jobs = yield* BackgroundJob.Service
      const sessions = yield* Session.Service
      const owner = yield* sessions
        .create({ title: "Notice owner", agent: "build", model: noticeModel })
        .pipe(provideInstance(dir))
      yield* jobs
        .start({ id: "ses_notice_dispose", title: "notice probe", ownerSessionId: owner.id, run: Effect.never })
        .pipe(provideInstance(dir))

      yield* Effect.promise(() => disposeAllInstances())

      // The notice is durable history, readable without any instance context.
      const found = yield* notices(owner.id)
      expect(found).toHaveLength(1)
      expect(noticeText(found[0])).toContain("ses_notice_dispose")
      expect(noticeText(found[0])).toContain("notice probe")
      expect(noticeText(found[0])).toContain("instance dispose")
      // The notice carries the session's pinned model, so it never shadows the
      // model the owner's next turn would resolve (SessionPrompt.lastModel).
      expect(found[0].info.role === "user" && found[0].info.model.modelID).toBe(noticeModel.id)

      // Reopening the instance runs boot reconciliation over the durable row,
      // which is already terminal: no second notice for the same generation.
      yield* provideInstance(dir)(
        Effect.gen(function* () {
          const reopened = yield* BackgroundJob.Service
          const recovered = yield* reopened.get("ses_notice_dispose")
          expect(recovered?.status).toBe("cancelled")
          expect(recovered?.delivery).toBe("delivered")
        }),
      )
      expect(yield* notices(owner.id)).toHaveLength(1)
    }),
  )

  it.live("boot reconciliation notifies for a phantom running row, idempotent with the later finalizer", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const config = yield* Config.Service
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const owner = yield* sessions.create({ title: "Crash owner" }).pipe(provideInstance(dir))
      yield* jobs
        .start({ id: "ses_notice_crash", title: "crash probe", ownerSessionId: owner.id, run: Effect.never })
        .pipe(provideInstance(dir))

      // "Crash": a second registry opens on the same directory while the first
      // still believes the job is running; the durable row says running.
      const second = yield* BackgroundJob.make(config, dir).pipe(provideInstance(dir))
      const recovered = yield* second.get("ses_notice_crash")
      expect(recovered?.status).toBe("error")
      expect(recovered?.delivery).toBe("delivered")
      const found = yield* notices(owner.id)
      expect(found).toHaveLength(1)
      expect(noticeText(found[0])).toContain("ses_notice_crash")
      expect(noticeText(found[0])).toContain("process restart")

      // The abandoned first registry's finalizer later fires for the same run:
      // deterministic message/part ids keep the notice single.
      yield* Effect.promise(() => disposeAllInstances())
      expect(yield* notices(owner.id)).toHaveLength(1)
    }),
  )

  it.live("explicit cancel does not persist an interrupt notice", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const owner = yield* sessions.create({ title: "Cancel owner" }).pipe(provideInstance(dir))
      yield* jobs
        .start({ id: "ses_notice_cancel", ownerSessionId: owner.id, run: Effect.never })
        .pipe(provideInstance(dir))
      yield* jobs.cancel("ses_notice_cancel").pipe(provideInstance(dir))
      // cancel() closes the job scope; the interrupted fiber's settle is a
      // no-op on the already-terminal entry and must not notify.
      yield* Effect.promise(() => disposeAllInstances())
      expect(yield* notices(owner.id)).toHaveLength(0)
    }),
  )

  it.live("engine-level jobs without an owner session produce no notice", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const bystander = yield* sessions.create({ title: "Bystander" }).pipe(provideInstance(dir))
      yield* jobs.start({ id: "ses_notice_ownerless", run: Effect.never }).pipe(provideInstance(dir))
      yield* Effect.promise(() => disposeAllInstances())
      expect(yield* notices(bystander.id)).toHaveLength(0)
    }),
  )

  it.live("dispose finalizer marks settled delivery-pending jobs delivered and notifies owner when result was undelivered (BUG-6b)", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const jobs = yield* BackgroundJob.Service
      const sessions = yield* Session.Service
      const owner = yield* sessions
        .create({ title: "Pending dispose owner", agent: "build", model: noticeModel })
        .pipe(provideInstance(dir))

      yield* jobs
        .start({
          id: "ses_pending_dispose",
          title: "settled pending probe",
          ownerSessionId: owner.id,
          metadata: { background: true },
          run: Effect.succeed("settled-payload"),
        })
        .pipe(provideInstance(dir))
      yield* jobs.wait({ id: "ses_pending_dispose" }).pipe(provideInstance(dir))
      expect((yield* jobs.get("ses_pending_dispose").pipe(provideInstance(dir)))?.delivery).toBe("pending")

      yield* Effect.promise(() => disposeAllInstances())

      const found = yield* notices(owner.id)
      expect(found).toHaveLength(1)
      expect(noticeText(found[0])).toContain("ses_pending_dispose")
      expect(noticeText(found[0])).toContain("settled-payload")

      yield* provideInstance(dir)(
        Effect.gen(function* () {
          const reopened = yield* BackgroundJob.Service
          const recovered = yield* reopened.get("ses_pending_dispose")
          expect(recovered?.status).toBe("completed")
          expect(recovered?.delivery).toBe("delivered")
        }),
      )
      expect(yield* notices(owner.id)).toHaveLength(1)
    }),
  )

  it.live("boot reconciliation seals settled delivery-pending rows and notifies owner if result was never injected (BUG-6b)", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const config = yield* Config.Service
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const owner = yield* sessions.create({ title: "Crash pending owner" }).pipe(provideInstance(dir))

      yield* jobs
        .start({
          id: "ses_pending_crash",
          title: "crash pending probe",
          ownerSessionId: owner.id,
          metadata: { background: true },
          run: Effect.succeed("crash-settled-payload"),
        })
        .pipe(provideInstance(dir))
      yield* jobs.wait({ id: "ses_pending_crash" }).pipe(provideInstance(dir))

      const second = yield* BackgroundJob.make(config, dir).pipe(provideInstance(dir))
      const recovered = yield* second.get("ses_pending_crash")
      expect(recovered?.status).toBe("completed")
      expect(recovered?.delivery).toBe("delivered")

      const found = yield* notices(owner.id)
      expect(found).toHaveLength(1)
      expect(noticeText(found[0])).toContain("ses_pending_crash")
      expect(noticeText(found[0])).toContain("crash-settled-payload")
    }),
  )
})
