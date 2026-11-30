import { afterEach, describe, expect, test } from "bun:test"
import { SessionDataPlane } from "@/session/data-plane"

// Regression coverage for the rebuild-failure identity guard in historyHandle:
// a stale awaiter of a failed rebuild must only drop the entry when it still
// carries that failed promise, so a newer rebuild is never cascaded away.
// Lives in its own file because data-plane.test.ts was claim-held by another
// session when the fix landed; the harness mirrors that file's test-double
// HistoryDriver pattern (no native addon, no real database IO).

afterEach(() => {
  SessionDataPlane.setHistoryDriverForTests(undefined)
  SessionDataPlane.resetNativeHistoriesForTests()
})

function historyDriver(overrides: Partial<SessionDataPlane.HistoryDriver>): SessionDataPlane.HistoryDriver {
  return {
    historyNew: () => 1,
    historyRebuild: async () => 1,
    historyUpsertMessage: () => true,
    historyUpsertPart: () => true,
    historyRemoveMessage: () => true,
    historyRemovePart: () => true,
    historyHash: () => "hh1:test",
    historyCounts: () => ({ messages: 0, parts: 0 }),
    historyView: () => ({ historyHash: "hh1:test", json: "[]" }),
    historyCompactionView: () => ({ historyHash: "hh1:test", json: "[]", hasRemoteCompaction: false }),
    historyDrop: () => true,
    ...overrides,
  }
}

describe("SessionDataPlane history rebuild failure", () => {
  test("a stale rebuild failure does not cascade into a newer rebuild", async () => {
    let rejectFirst!: (error: Error) => void
    let resolveSecond!: (handle: number) => void
    const first = new Promise<number>((_, reject) => {
      rejectFirst = reject
    })
    const second = new Promise<number>((resolve) => {
      resolveSecond = resolve
    })
    let calls = 0
    const dropped: number[] = []
    SessionDataPlane.setHistoryDriverForTests(
      historyDriver({
        historyRebuild: () => (++calls === 1 ? first : second),
        historyDrop: (id) => {
          dropped.push(id)
          return true
        },
      }),
    )
    const stale = SessionDataPlane.readNativeHistory("/tmp/rebuild-cascade.db", "ses_cascade")
    // Attach after the stale reader registered its rebuild reaction: promise
    // reactions run in attachment order, so this handler lands exactly in the
    // window between the failed rebuild's rejection and the stale awaiter's
    // catch — deterministic without relying on await microtask counts.
    let newer!: Promise<SessionDataPlane.HistoryView | undefined>
    let started!: () => void
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve
    })
    first.then(undefined, () => {
      newer = SessionDataPlane.readNativeHistory("/tmp/rebuild-cascade.db", "ses_cascade")
      started()
    })
    rejectFirst(new Error("rebuild failed"))
    await startedPromise
    // The newer reader must share the failed rebuild, not start a second one
    // on the same entry (which the stale catch would then cascade away).
    expect(calls).toBe(1)
    resolveSecond(42)
    expect(await stale).toBeUndefined()
    expect(await newer).toBeUndefined()
    // The stale failure must not drop any healthy native handle.
    expect(dropped).toEqual([])
    // After the failure settles, the next read rebuilds fresh and succeeds.
    const fresh = SessionDataPlane.readNativeHistory("/tmp/rebuild-cascade.db", "ses_cascade")
    expect(calls).toBe(2)
    resolveSecond(42)
    expect(await fresh).toEqual({ historyHash: "hh1:test", json: "[]" })
    expect(dropped).toEqual([])
  })

  test("the next read after a failed rebuild rebuilds fresh and succeeds", async () => {
    let calls = 0
    const dropped: number[] = []
    SessionDataPlane.setHistoryDriverForTests(
      historyDriver({
        historyRebuild: async () => {
          calls += 1
          if (calls === 1) throw new Error("rebuild failed")
          return 42
        },
        historyDrop: (id) => {
          dropped.push(id)
          return true
        },
      }),
    )
    expect(await SessionDataPlane.readNativeHistory("/tmp/rebuild-retry.db", "ses_retry")).toBeUndefined()
    expect(calls).toBe(1)
    expect(await SessionDataPlane.readNativeHistory("/tmp/rebuild-retry.db", "ses_retry")).toEqual({
      historyHash: "hh1:test",
      json: "[]",
    })
    expect(calls).toBe(2)
    expect(dropped).toEqual([])
  })
})