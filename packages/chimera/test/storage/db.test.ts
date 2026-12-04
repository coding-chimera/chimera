import { describe, expect, test } from "bun:test"
import path from "path"
import { Global } from "@opencode-ai/core/global"
import { InstallationChannel } from "@opencode-ai/core/installation/version"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Database } from "@/storage/db"
import { Schema } from "effect"
import { NamedError } from "@opencode-ai/core/util/error"
describe("Database.Path", () => {
  test("returns database path for the current channel", () => {
    const expected =
      ["latest", "beta", "prod"].includes(InstallationChannel) || Flag.OPENCODE_DISABLE_CHANNEL_DB
      ? path.join(Global.Path.data, "chimera.db")
      : path.join(Global.Path.data, `chimera-${InstallationChannel.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`)
    expect(Database.getChannelPath()).toBe(expected)
  })
})


describe("Database.NotFoundError schema", () => {
  test("keeps Effect, Zod, and NamedError serialization aligned", () => {
    const data = { message: "row not found" }
    expect(Schema.decodeUnknownSync(Database.NotFoundErrorPayloadSchema)(data)).toEqual(data)
    expect(Database.NotFoundErrorPayload.parse(data)).toEqual(data)

    const error = new Database.NotFoundError(data)
    expect(error).toBeInstanceOf(NamedError)
    expect(error.toObject()).toEqual({ name: "NotFoundError", data })

    expect(() => Schema.decodeUnknownSync(Database.NotFoundErrorPayloadSchema)({ message: 1 })).toThrow()
    expect(Database.NotFoundErrorPayload.safeParse({ message: 1 }).success).toBe(false)
  })
})

describe("Database migrations", () => {
  test("fresh database applies the full chain, including the share_url lineage repair", () => {
    const columns = Database.Client().$client.prepare("SELECT name FROM pragma_table_info('session')").all() as {
      name: string
    }[]
    expect(columns.some((column) => column.name === "share_url")).toBe(true)
  })

  test("fresh database has the frozen session client column", () => {
    const columns = Database.Client().$client.prepare("SELECT name FROM pragma_table_info('session')").all() as {
      name: string
    }[]
    expect(columns.some((column) => column.name === "client")).toBe(true)
  })
})

describe("Database WAL governance", () => {
  test("journal_size_limit is applied on the main connection", () => {
    const row = Database.Client().$client.prepare("PRAGMA journal_size_limit").get() as {
      journal_size_limit: number
    }
    expect(row.journal_size_limit).toBe(64 * 1024 * 1024)
  })

  test("periodic WAL checkpoint timer is armed with the client", () => {
    Database.Client()
    expect(Database.walCheckpointTimerRunning()).toBe(true)
  })
})

describe("Database busy retry", () => {
  describe("isTransientBusyError", () => {
    test("matches SQLITE_BUSY / SQLITE_BUSY_SNAPSHOT / SQLITE_LOCKED shapes", () => {
      expect(Database.isTransientBusyError({ code: "SQLITE_BUSY" })).toBe(true)
      expect(Database.isTransientBusyError({ code: "SQLITE_BUSY_SNAPSHOT" })).toBe(true)
      expect(Database.isTransientBusyError({ code: "SQLITE_LOCKED" })).toBe(true)
      expect(Database.isTransientBusyError({ errno: 517 })).toBe(true)
      expect(Database.isTransientBusyError({ errno: 5 })).toBe(true)
      expect(Database.isTransientBusyError({ errno: 6 })).toBe(true)
      expect(Database.isTransientBusyError(new Error("database is locked"))).toBe(true)
      expect(Database.isTransientBusyError(new Error("database table is locked"))).toBe(true)
    })

    test("does not match schema, constraint, or logic errors", () => {
      expect(Database.isTransientBusyError({ code: "SQLITE_CONSTRAINT" })).toBe(false)
      expect(Database.isTransientBusyError(new Error("no such table: session"))).toBe(false)
      expect(Database.isTransientBusyError({ errno: 1 })).toBe(false)
      expect(Database.isTransientBusyError(new Error("logic bug"))).toBe(false)
      expect(Database.isTransientBusyError(undefined)).toBe(false)
    })
  })

  describe("retryOnBusy", () => {
    test("retries transient failures then returns the successful result", () => {
      let calls = 0
      const result = Database.retryOnBusy(
        () => {
          calls++
          if (calls < 3) throw Object.assign(new Error("SQLITE_BUSY: database is locked"), { code: "SQLITE_BUSY" })
          return "ok"
        },
        { delays: [0, 0, 0] },
      )
      expect(result).toBe("ok")
      expect(calls).toBe(3)
    })

    test("rethrows a non-transient error immediately without retrying", () => {
      let calls = 0
      const error = new Error("no such table: session")
      expect(() =>
        Database.retryOnBusy(() => {
          calls++
          throw error
        }, { delays: [0, 0, 0] }),
      ).toThrow(error)
      expect(calls).toBe(1)
    })

    test("rethrows the last error after the retry budget is exhausted", () => {
      let calls = 0
      const error = Object.assign(new Error("SQLITE_BUSY: final"), { code: "SQLITE_BUSY" })
      expect(() =>
        Database.retryOnBusy(() => {
          calls++
          throw error
        }, { delays: [0, 0] }),
      ).toThrow(error)
      expect(calls).toBe(3)
    })
  })

  describe("transaction", () => {
    test("commits, returns the callback value, and runs effects exactly once", () => {
      Database.Client().$client.exec("CREATE TEMP TABLE IF NOT EXISTS busy_retry_probe (value TEXT)")
      Database.Client().$client.exec("DELETE FROM busy_retry_probe")
      let effectRuns = 0
      const value = Database.transaction((tx) => {
        tx.run(Database.sql`INSERT INTO busy_retry_probe (value) VALUES (${ "committed" })`)
        Database.effect(() => {
          effectRuns++
        })
        return "done"
      })
      expect(value).toBe("done")
      expect(effectRuns).toBe(1)
      const row = Database.Client().$client.prepare("SELECT value FROM busy_retry_probe").get() as { value: string }
      expect(row.value).toBe("committed")
    })

    test("retries a top-level transaction and does not replay a failed attempt's effects", () => {
      const originalDelays = process.env.CHIMERA_SQLITE_BUSY_RETRY_DELAYS
      process.env.CHIMERA_SQLITE_BUSY_RETRY_DELAYS = "0,0,0"
      try {
        let attempts = 0
        let effectRuns = 0
        const value = Database.transaction(() => {
          attempts++
          Database.effect(() => {
            effectRuns++
          })
          if (attempts === 1) throw Object.assign(new Error("SQLITE_BUSY: database is locked"), { code: "SQLITE_BUSY" })
          return "committed"
        })
        expect(value).toBe("committed")
        expect(attempts).toBe(2)
        expect(effectRuns).toBe(1)
      } finally {
        if (originalDelays === undefined) delete process.env.CHIMERA_SQLITE_BUSY_RETRY_DELAYS
        else process.env.CHIMERA_SQLITE_BUSY_RETRY_DELAYS = originalDelays
      }
    })

    test("nested transaction reuses the active tx (savepoint) without retrying", () => {
      let innerValue: string | undefined
      const value = Database.transaction((outer) => {
        innerValue = Database.transaction((inner) => {
          expect(inner).toBe(outer)
          return "inner"
        })
        return "outer"
      })
      expect(value).toBe("outer")
      expect(innerValue).toBe("inner")
    })
  })
})
