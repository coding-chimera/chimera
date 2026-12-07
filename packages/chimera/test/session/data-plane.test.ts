import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import fs from "fs"
import os from "os"
import path from "path"
import { SessionDataPlane } from "@/session/data-plane"
import { resetSessionAddonForTests } from "@/storage/session-addon"
import { tmpdir } from "../fixture/fixture"

function driver(
  finish: SessionDataPlane.SpoolFinish,
  onAppend?: (chunk: Uint8Array) => void,
): SessionDataPlane.SpoolDriver {
  return {
    contractInfo: () => ({ abiMajor: 1, abiMinor: 0, capabilities: ["tool-output.spool.v1"] }),
    spoolStart: () => 7,
    spoolAppend: async (_id, chunk) => {
      onAppend?.(chunk)
    },
    spoolFinish: async () => finish,
    spoolAbort: () => {},
  }
}

const finish: SessionDataPlane.SpoolFinish = {
  content: "a\nb",
  truncated: false,
  removed: 0,
  unit: "lines",
  totalBytes: 3,
  totalLines: 2,
}

afterEach(() => {
  SessionDataPlane.setSpoolDriverForTests(undefined)
  SessionDataPlane.setHistoryDriverForTests(undefined)
  SessionDataPlane.setWriterDriverForTests(undefined)
  SessionDataPlane.setReaderDriverForTests(undefined)
  SessionDataPlane.resetNativeHistoriesForTests()
})

describe("SessionDataPlane", () => {
  test("spoolChunks forwards chunks and finishes the handle", async () => {
    const chunks: number[] = []
    const result = await SessionDataPlane.spoolChunks(
      driver(finish, (chunk) => chunks.push(chunk.length)),
      { filePath: "/tmp/unused", maxLines: 10, maxBytes: 100, direction: "head" },
      SessionDataPlane.stringChunks("a\nb", 1),
    )
    expect(result).toEqual(finish)
    expect(chunks).toEqual([1, 1, 1])
  })

  test("spoolChunks aborts the handle when append fails", async () => {
    let aborted = false
    const failing = driver(finish)
    failing.spoolAppend = async () => {
      throw new Error("append failed")
    }
    failing.spoolAbort = () => {
      aborted = true
    }
    await expect(
      SessionDataPlane.spoolChunks(
        failing,
        { filePath: "/tmp/unused", maxLines: 10, maxBytes: 100, direction: "head" },
        [new Uint8Array([1])],
      ),
    ).rejects.toThrow("append failed")
    expect(aborted).toBe(true)
  })

  test("spoolChunks also aborts when finish fails", async () => {
    let aborted = false
    const failing = driver(finish)
    failing.spoolFinish = async () => {
      throw new Error("finish failed")
    }
    failing.spoolAbort = () => {
      aborted = true
    }
    await expect(
      SessionDataPlane.spoolChunks(
        failing,
        { filePath: "/tmp/unused", maxLines: 10, maxBytes: 100, direction: "head" },
        [],
      ),
    ).rejects.toThrow("finish failed")
    expect(aborted).toBe(true)
  })

  test("an explicitly injected driver is returned without native loading", () => {
    const injected = driver(finish)
    SessionDataPlane.setSpoolDriverForTests(injected)
    expect(SessionDataPlane.getSpoolDriver()).toBe(injected)
  })

  test("an explicitly injected history driver is returned without native loading", () => {
    const injected: SessionDataPlane.HistoryDriver = {
      historyNew: () => 1,
      historyRebuild: async () => 1,
      historyUpsertMessage: () => false,
      historyUpsertPart: () => false,
      historyRemoveMessage: () => true,
      historyRemovePart: () => true,
      historyHash: () => "hh1:test",
      historyCounts: () => ({ messages: 0, parts: 0 }),
      historyView: () => ({ historyHash: "hh1:test", json: "[]" }),
      historyCompactionView: () => ({ historyHash: "hh1:test", json: "[]", hasRemoteCompaction: false }),
      historyDrop: () => true,
    }
    SessionDataPlane.setHistoryDriverForTests(injected)
    expect(SessionDataPlane.getHistoryDriver()).toBe(injected)
  })
})

// Native faces exist only in the boot-frozen native engine
// (session-addon.engineMode). Stage a bridge-capable build as the shared
// loader path so the real writer/reader suites below still execute; with no
// build they skip, exactly like db-bridge.test.ts's real-binary suites.
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..", "..")
const savedAddonPath = process.env.CHIMERA_SESSION_DATA_PLANE_PATH
const savedAddonPlane = process.env.CHIMERA_SESSION_DATA_PLANE
const savedAddonBridge = process.env.CHIMERA_SQLITE_BRIDGE
const stagedAddonDir = (() => {
  const library = process.platform === "darwin" ? "dylib" : process.platform === "win32" ? "dll" : "so"
  const candidates = ["release", "debug"].map((profile) =>
    path.join(repoRoot, "chimera-session-data", "target", profile, `libchimera_session_data.${library}`),
  )
  const built = candidates.find((candidate) => fs.existsSync(candidate))
  if (!built) return undefined
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chimera-data-plane-"))
  const staged = path.join(dir, "chimera-session-data.node")
  fs.copyFileSync(built, staged)
  process.env.CHIMERA_SESSION_DATA_PLANE_PATH = staged
  delete process.env.CHIMERA_SESSION_DATA_PLANE
  delete process.env.CHIMERA_SQLITE_BRIDGE
  resetSessionAddonForTests()
  return dir
})()

afterAll(() => {
  if (savedAddonPath === undefined) delete process.env.CHIMERA_SESSION_DATA_PLANE_PATH
  else process.env.CHIMERA_SESSION_DATA_PLANE_PATH = savedAddonPath
  if (savedAddonPlane === undefined) delete process.env.CHIMERA_SESSION_DATA_PLANE
  else process.env.CHIMERA_SESSION_DATA_PLANE = savedAddonPlane
  if (savedAddonBridge === undefined) delete process.env.CHIMERA_SQLITE_BRIDGE
  else process.env.CHIMERA_SQLITE_BRIDGE = savedAddonBridge
  resetSessionAddonForTests()
  if (stagedAddonDir) fs.rmSync(stagedAddonDir, { recursive: true, force: true })
})

const native = SessionDataPlane.getWriterDriver()
const nativeTest = native ? test : test.skip

function requireNative() {
  if (!native) throw new Error("native session data addon unavailable")
  return native
}

function nativeDatabase(filePath: string) {
  const db = new Database(filePath)
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE session (id TEXT PRIMARY KEY);
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE event_sequence (aggregate_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, owner_id TEXT);
    CREATE TABLE event (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, aggregate_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL);
  `)
  return db
}

describe("SessionDataPlane native writer", () => {
  nativeTest("commits rows idempotently and rebuilds the same history hash", async () => {
    await using tmp = await tmpdir()
    const dbPath = path.join(tmp.path, "writer.db")
    const db = nativeDatabase(dbPath)
    db.run("INSERT INTO session (id) VALUES ('ses_native')")
    const driver = requireNative()
    const options = { dbPath, sessionId: "ses_native", eventV2: false, workspaces: false }
    const handle = driver.writerNew(options)
    try {
      expect(() => driver.writerNew(options)).toThrow("writer already active")
      const message: SessionDataPlane.HistoryMessageInput = {
        id: "msg_a",
        timeCreated: 11,
        timeUpdated: 12,
        data: JSON.stringify({ role: "user" }),
      }
      expect((await driver.writerUpsertMessage(handle, message)).status).toBe("committed")
      expect((await driver.writerUpsertMessage(handle, message)).status).toBe("already_committed")
      await driver.writerUpsertMessage(handle, {
        ...message,
        timeCreated: 99,
        timeUpdated: 13,
        data: JSON.stringify({ role: "assistant" }),
      })
      const part: SessionDataPlane.HistoryPartInput = {
        id: "prt_a",
        messageId: "msg_a",
        timeCreated: 14,
        timeUpdated: 15,
        data: JSON.stringify({ type: "text", text: "hello" }),
      }
      await driver.writerUpsertPart(handle, part)
      await driver.writerUpsertPart(handle, { ...part, timeCreated: 100, timeUpdated: 16 })
      const messageRow = db.query("SELECT time_created, time_updated, data FROM message WHERE id = 'msg_a'").get() as {
        time_created: number
        time_updated: number
        data: string
      }
      expect(messageRow.time_created).toBe(11)
      expect(messageRow.time_updated).toBe(13)
      expect(JSON.parse(messageRow.data)).toEqual({ role: "assistant" })
      const partRow = db.query("SELECT message_id, time_created, time_updated FROM part WHERE id = 'prt_a'").get() as {
        message_id: string
        time_created: number
        time_updated: number
      }
      expect(partRow).toEqual({ message_id: "msg_a", time_created: 14, time_updated: 16 })
      const hash = await driver.writerHistoryHash(handle)
      const history = driver as SessionDataPlane.WriterDriver & SessionDataPlane.HistoryDriver
      const replica = await history.historyRebuild("ses_native", dbPath)
      expect(history.historyHash(replica)).toBe(hash)
      expect(history.historyCounts(replica)).toEqual({ messages: 1, parts: 1 })
      expect(history.historyDrop(replica)).toBe(true)
      await driver.writerRemovePart(handle, {
        partId: "prt_a",
        messageId: "msg_a",
        timeUpdated: 17,
      })
      await driver.writerRemoveMessage(handle, { messageId: "msg_a", timeUpdated: 18 })
      expect(db.query("SELECT count(*) AS count FROM message").get()).toEqual({ count: 0 })
      expect(db.query("SELECT count(*) AS count FROM part").get()).toEqual({ count: 0 })
      expect((await driver.writerRemoveMessage(handle, { messageId: "msg_a", timeUpdated: 19 })).status).toBe(
        "already_committed",
      )
    } finally {
      driver.writerDrop(handle)
      db.close()
    }
  })

  nativeTest("appends workspace events in order without persisting deltas", async () => {
    await using tmp = await tmpdir()
    const dbPath = path.join(tmp.path, "events.db")
    const db = nativeDatabase(dbPath)
    db.run("INSERT INTO session (id) VALUES ('ses_events')")
    const driver = requireNative()
    const handle = driver.writerNew({ dbPath, sessionId: "ses_events", eventV2: false, workspaces: true })
    try {
      const message: SessionDataPlane.HistoryMessageInput = {
        id: "msg_a",
        timeCreated: 1,
        timeUpdated: 2,
        data: JSON.stringify({ role: "user" }),
        eventId: "evt_message",
        eventData: JSON.stringify({ sessionID: "ses_events", info: { id: "msg_a" } }),
      }
      expect((await driver.writerUpsertMessage(handle, message)).aggregateSeq).toBe(0)
      expect((await driver.writerUpsertMessage(handle, message)).status).toBe("already_committed")
      const part: SessionDataPlane.HistoryPartInput = {
        id: "prt_a",
        messageId: "msg_a",
        timeCreated: 3,
        timeUpdated: 4,
        data: JSON.stringify({ type: "text", text: "hello" }),
        eventId: "evt_part",
        eventData: JSON.stringify({ sessionID: "ses_events", part: { id: "prt_a" }, time: 3 }),
      }
      expect((await driver.writerUpsertPart(handle, part)).aggregateSeq).toBe(1)
      expect(
        (
          await driver.writerRemovePart(handle, {
            partId: "prt_a",
            messageId: "msg_a",
            timeUpdated: 5,
            eventId: "evt_part_removed",
            eventData: JSON.stringify({ sessionID: "ses_events", messageID: "msg_a", partID: "prt_a" }),
          })
        ).aggregateSeq,
      ).toBe(2)
      expect(
        (
          await driver.writerRemoveMessage(handle, {
            messageId: "msg_a",
            timeUpdated: 6,
            eventId: "evt_message_removed",
            eventData: JSON.stringify({ sessionID: "ses_events", messageID: "msg_a" }),
          })
        ).aggregateSeq,
      ).toBe(3)
      const events = db.query("SELECT id, seq, type FROM event ORDER BY seq").all() as Array<{
        id: string
        seq: number
        type: string
      }>
      expect(events).toEqual([
        { id: "evt_message", seq: 0, type: "message.updated.1" },
        { id: "evt_part", seq: 1, type: "message.part.updated.1" },
        { id: "evt_part_removed", seq: 2, type: "message.part.removed.1" },
        { id: "evt_message_removed", seq: 3, type: "message.removed.1" },
      ])
      expect(events.some((event) => event.type.includes("delta"))).toBe(false)
      expect(db.query("SELECT seq FROM event_sequence WHERE aggregate_id = 'ses_events'").get()).toEqual({ seq: 3 })
    } finally {
      driver.writerDrop(handle)
      db.close()
    }
  })

  nativeTest("arbitrates a real post-commit failure through the read-only probe", async () => {
    await using tmp = await tmpdir()
    const dbPath = path.join(tmp.path, "fault.db")
    const db = nativeDatabase(dbPath)
    db.run("INSERT INTO session (id) VALUES ('ses_fault')")
    const driver = requireNative()
    const handle = driver.writerNew({
      dbPath,
      sessionId: "ses_fault",
      eventV2: false,
      workspaces: false,
      failAfterCommit: true,
    })
    const input: SessionDataPlane.HistoryMessageInput = {
      id: "msg_fault",
      timeCreated: 10,
      timeUpdated: 11,
      data: JSON.stringify({ role: "user" }),
    }
    try {
      await expect(driver.writerUpsertMessage(handle, input)).rejects.toThrow("injected post-commit failure")
      expect((await driver.writerProbeMessage(handle, input)).status).toBe("already_committed")
      expect(db.query("SELECT time_updated FROM message WHERE id = 'msg_fault'").get()).toEqual({ time_updated: 11 })
    } finally {
      driver.writerDrop(handle)
      db.close()
    }
  })
})

describe("SessionDataPlane native compaction view", () => {
  nativeTest("matches the bounded boundary and incrementally fences new writes", async () => {
    await using tmp = await tmpdir()
    const dbPath = path.join(tmp.path, "compaction.db")
    const db = nativeDatabase(dbPath)
    const sessionID = "ses_compact"
    db.run("INSERT INTO session (id) VALUES (?)", [sessionID])
    const message = (id: string, created: number, data: Record<string, unknown>) => {
      db.query("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)").run(
        id,
        sessionID,
        created,
        created,
        JSON.stringify(data),
      )
    }
    const part = (id: string, messageID: string, created: number, data: Record<string, unknown>) => {
      db.query(
        "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(id, messageID, sessionID, created, created, JSON.stringify(data))
    }
    const user = (id: string, created: number) => message(id, created, { role: "user", time: { created } })
    user("msg_u1", 1)
    message("msg_a1", 2, { role: "assistant", parentID: "msg_u1", time: { created: 2 } })
    user("msg_ut", 3)
    message("msg_at", 4, { role: "assistant", parentID: "msg_ut", time: { created: 4 } })
    user("msg_uc", 5)
    message("msg_summary", 6, {
      role: "assistant",
      parentID: "msg_uc",
      summary: true,
      finish: "stop",
      time: { created: 6 },
    })
    part("prt_compaction", "msg_uc", 5, { type: "compaction", auto: true, tail_start_id: "msg_ut" })
    part("prt_tool", "msg_at", 4, {
      type: "tool",
      state: {
        status: "completed",
        output: "SECRET",
        time: { compacted: 1 },
        attachments: [{ type: "file", url: "data:image/png;base64,AA==" }],
      },
    })

    try {
      const first = await SessionDataPlane.readNativeCompaction(dbPath, sessionID, "local")
      if (!first) throw new Error("compaction view unavailable")
      const messages = JSON.parse(first.json) as Array<{
        info: { id: string }
        parts: Array<{ state?: { output?: string; attachments?: unknown[] } }>
      }>
      expect(messages.map((item) => item.info.id)).toEqual(["msg_uc", "msg_summary", "msg_ut", "msg_at"])
      expect(first.hasRemoteCompaction).toBe(false)
      expect(messages[3]?.parts[0]?.state?.output).toBe("[Old tool result content cleared]")
      expect(messages[3]?.parts[0]?.state?.attachments).toBeUndefined()

      const created = 7
      message("msg_new", created, { role: "user", time: { created } })
      expect(
        await SessionDataPlane.recordNativeMessage(dbPath, sessionID, {
          id: "msg_new",
          timeCreated: created,
          timeUpdated: created,
          data: JSON.stringify({ role: "user", time: { created } }),
        }),
      ).toBe(true)
      const second = await SessionDataPlane.readNativeCompaction(dbPath, sessionID, "local")
      if (!second) throw new Error("incremental compaction view unavailable")
      expect(second.historyHash).not.toBe(first.historyHash)
      expect((JSON.parse(second.json) as Array<{ info: { id: string } }>).map((item) => item.info.id)).toEqual([
        "msg_uc",
        "msg_summary",
        "msg_ut",
        "msg_at",
        "msg_new",
      ])
      expect(await SessionDataPlane.readNativeCompaction(dbPath, sessionID, "local", first.historyHash)).toBeUndefined()
      const rebuilt = await SessionDataPlane.readNativeCompaction(dbPath, sessionID, "local")
      expect(rebuilt?.historyHash).toBe(second.historyHash)
    } finally {
      SessionDataPlane.resetNativeHistoriesForTests()
      db.close()
    }
  })

  nativeTest("accepts an aborted summary with content at the boundary", async () => {
    await using tmp = await tmpdir()
    const dbPath = path.join(tmp.path, "compaction-aborted.db")
    const db = nativeDatabase(dbPath)
    const sessionID = "ses_compact_aborted"
    db.run("INSERT INTO session (id) VALUES (?)", [sessionID])
    const message = (id: string, created: number, data: Record<string, unknown>) => {
      db.query("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)").run(
        id,
        sessionID,
        created,
        created,
        JSON.stringify(data),
      )
    }
    const part = (id: string, messageID: string, created: number, data: Record<string, unknown>) => {
      db.query(
        "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(id, messageID, sessionID, created, created, JSON.stringify(data))
    }
    message("msg_u1", 1, { role: "user", time: { created: 1 } })
    message("msg_a1", 2, { role: "assistant", parentID: "msg_u1", time: { created: 2 } })
    message("msg_ut", 3, { role: "user", time: { created: 3 } })
    message("msg_at", 4, { role: "assistant", parentID: "msg_ut", time: { created: 4 } })
    message("msg_uc", 5, { role: "user", time: { created: 5 } })
    message("msg_summary", 6, {
      role: "assistant",
      parentID: "msg_uc",
      summary: true,
      finish: "stop",
      error: { name: "MessageAbortedError", data: { message: "Aborted" } },
      time: { created: 6 },
    })
    part("prt_compaction", "msg_uc", 5, { type: "compaction", auto: true, tail_start_id: "msg_ut" })
    part("prt_summary", "msg_summary", 6, { type: "text", text: "summary" })

    try {
      const view = await SessionDataPlane.readNativeCompaction(dbPath, sessionID, "local")
      if (!view) throw new Error("compaction view unavailable")
      expect((JSON.parse(view.json) as Array<{ info: { id: string } }>).map((item) => item.info.id)).toEqual([
        "msg_uc",
        "msg_summary",
        "msg_ut",
        "msg_at",
      ])
    } finally {
      SessionDataPlane.resetNativeHistoriesForTests()
      db.close()
    }
  })
})

describe("SessionDataPlane history lifecycle", () => {
  test("drops a native handle whose rebuild was invalidated before completion", async () => {
    let complete!: (handle: number) => void
    const rebuilding = new Promise<number>((resolve) => {
      complete = resolve
    })
    const dropped: number[] = []
    const driver: SessionDataPlane.HistoryDriver = {
      historyNew: () => 1,
      historyRebuild: () => rebuilding,
      historyUpsertMessage: () => true,
      historyUpsertPart: () => true,
      historyRemoveMessage: () => true,
      historyRemovePart: () => true,
      historyHash: () => "hh1:test",
      historyCounts: () => ({ messages: 0, parts: 0 }),
      historyView: () => ({ historyHash: "hh1:test", json: "[]" }),
      historyCompactionView: () => ({ historyHash: "hh1:test", json: "[]", hasRemoteCompaction: false }),
      historyDrop: (id) => {
        dropped.push(id)
        return true
      },
    }
    SessionDataPlane.setHistoryDriverForTests(driver)
    const pending = SessionDataPlane.readNativeCompaction("/tmp/rebuild-race.db", "ses_race", "local")
    await Promise.resolve()
    SessionDataPlane.resetNativeHistoriesForTests()
    complete(11)
    expect(await pending).toBeUndefined()
    expect(dropped).toEqual([11])
  })

  test("defers dropping a handle that an in-flight native call still holds", async () => {
    const dropped: number[] = []
    let droppedDuringCall = -1
    const driver: SessionDataPlane.HistoryDriver = {
      historyNew: () => 1,
      historyRebuild: async () => 7,
      historyUpsertMessage: () => true,
      historyUpsertPart: () => true,
      historyRemoveMessage: () => true,
      historyRemovePart: () => true,
      historyHash: () => "hh1:test",
      historyCounts: () => ({ messages: 0, parts: 0 }),
      historyView: () => {
        // Simulate an invalidation racing the native call that owns the handle.
        SessionDataPlane.invalidateNativeHistory("/tmp/inflight.db", "ses_inflight")
        droppedDuringCall = dropped.length
        return { historyHash: "hh1:test", json: "[]" }
      },
      historyCompactionView: () => ({ historyHash: "hh1:test", json: "[]", hasRemoteCompaction: false }),
      historyDrop: (id) => {
        dropped.push(id)
        return true
      },
    }
    SessionDataPlane.setHistoryDriverForTests(driver)
    await SessionDataPlane.warmNativeHistory("/tmp/inflight.db", "ses_inflight")
    const view = await SessionDataPlane.readNativeHistory("/tmp/inflight.db", "ses_inflight")
    expect(view).toEqual({ historyHash: "hh1:test", json: "[]" })
    // The handle must survive the native call and only drop after it returns.
    expect(droppedDuringCall).toBe(0)
    expect(dropped).toEqual([7])
  })
})

describe("SessionDataPlane native session metadata", () => {
  nativeTest("creates, patches and deletes metadata with post-commit arbitration", async () => {
    await using tmp = await tmpdir()
    const dbPath = path.join(tmp.path, "metadata.db")
    const db = nativeDatabase(dbPath)
    db.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TABLE session;
      CREATE TABLE project (id TEXT PRIMARY KEY);
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project(id),
        workspace_id TEXT,
        parent_id TEXT,
        slug TEXT NOT NULL,
        directory TEXT NOT NULL,
        path TEXT,
        title TEXT NOT NULL,
        version TEXT NOT NULL,
        share_url TEXT,
        summary_additions INTEGER,
        summary_deletions INTEGER,
        summary_files INTEGER,
        summary_diffs TEXT,
        revert TEXT,
        permission TEXT,
        agent TEXT,
        client TEXT,
        model TEXT,
        usage TEXT,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        time_compacting INTEGER,
        time_archived INTEGER
      );
      PRAGMA foreign_keys = ON;
      INSERT INTO project (id) VALUES ('prj_meta');
    `)
    const driver = requireNative()
    const sessionID = "ses_meta"
    const handle = driver.writerNew({
      dbPath,
      sessionId: sessionID,
      eventV2: false,
      workspaces: false,
      failAfterCommit: true,
    })
    const row = {
      id: sessionID,
      project_id: "prj_meta",
      workspace_id: null,
      parent_id: null,
      slug: "meta",
      directory: "/tmp",
      path: null,
      title: "before",
      version: "test",
      share_url: null,
      summary_additions: null,
      summary_deletions: null,
      summary_files: null,
      summary_diffs: null,
      revert: null,
      permission: [{ permission: "bash", pattern: "*", action: "allow" }],
      agent: null,
      client: "webui",
      model: { id: "model", providerID: "provider" },
      usage: null,
      time_created: 1,
      time_updated: 1,
      time_compacting: null,
      time_archived: null,
    }
    const create: SessionDataPlane.SessionMetadataInput = { data: JSON.stringify(row), timeUpdated: 1 }
    try {
      await expect(driver.writerCreateSession(handle, create)).rejects.toThrow("injected post-commit failure")
      expect((await driver.writerProbeCreateSession(handle, create)).status).toBe("already_committed")
      expect((await driver.writerCreateSession(handle, create)).status).toBe("already_committed")

      await driver.writerPatchSession(handle, {
        data: JSON.stringify({ title: "after", client: "tui" }),
        timeUpdated: 9,
      })
      const patched = db
        .query("SELECT title, client, time_updated, model FROM session WHERE id = 'ses_meta'")
        .get() as {
        title: string
        client: string
        time_updated: number
        model: string
      }
      expect(patched.title).toBe("after")
      expect(patched.client).toBe("tui")
      expect(patched.time_updated).toBe(9)
      expect(JSON.parse(patched.model)).toEqual({ id: "model", providerID: "provider" })

      await driver.writerPatchSession(handle, {
        data: JSON.stringify({ title: "frozen", time_updated: 1 }),
        timeUpdated: 10,
      })
      expect(db.query("SELECT title, time_updated FROM session WHERE id = 'ses_meta'").get()).toEqual({
        title: "frozen",
        time_updated: 1,
      })
      await expect(
        driver.writerPatchSession(handle, { data: JSON.stringify({ unknown_column: true }), timeUpdated: 11 }),
      ).rejects.toThrow("unknown session column")
      expect(
        (
          await driver.writerProbePatchSession(handle, {
            data: JSON.stringify({ title: "frozen", time_updated: 1 }),
            timeUpdated: 10,
          })
        ).status,
      ).toBe("already_committed")
      expect(db.query("SELECT count(*) AS count FROM event").get()).toEqual({ count: 0 })

      const deletion: SessionDataPlane.SessionMetadataInput = { data: "{}", timeUpdated: 12 }
      expect((await driver.writerDeleteSession(handle, deletion)).status).toBe("committed")
      expect((await driver.writerProbeDeleteSession(handle, deletion)).status).toBe("already_committed")
      expect((await driver.writerDeleteSession(handle, deletion)).status).toBe("already_committed")
      expect(db.query("SELECT count(*) AS count FROM session").get()).toEqual({ count: 0 })
    } finally {
      driver.writerDrop(handle)
      db.close()
    }
  })
})

describe("SessionDataPlane history LRU", () => {
  function historyDriver() {
    let next = 0
    const dropped: number[] = []
    const rebuilt: string[] = []
    const driver: SessionDataPlane.HistoryDriver = {
      historyNew: () => ++next,
      historyRebuild: async (sessionID) => {
        rebuilt.push(sessionID)
        return ++next
      },
      historyUpsertMessage: () => true,
      historyUpsertPart: () => true,
      historyRemoveMessage: () => true,
      historyRemovePart: () => true,
      historyHash: () => "hh1:test",
      historyCounts: () => ({ messages: 0, parts: 0 }),
      historyView: () => ({ historyHash: "hh1:test", json: "[]" }),
      historyCompactionView: () => ({ historyHash: "hh1:test", json: "[]", hasRemoteCompaction: false }),
      historyDrop: (id) => {
        dropped.push(id)
        return true
      },
    }
    return { driver, dropped, rebuilt }
  }

  function setCap(cap: number | undefined) {
    const previous = process.env.CHIMERA_SESSION_HISTORY_CAP
    if (cap === undefined) delete process.env.CHIMERA_SESSION_HISTORY_CAP
    else process.env.CHIMERA_SESSION_HISTORY_CAP = String(cap)
    return () => {
      if (previous === undefined) delete process.env.CHIMERA_SESSION_HISTORY_CAP
      else process.env.CHIMERA_SESSION_HISTORY_CAP = previous
    }
  }

  test("evicts the least recently used replica beyond the cap", async () => {
    const restoreCap = setCap(2)
    const fixture = historyDriver()
    SessionDataPlane.setHistoryDriverForTests(fixture.driver)
    try {
      await SessionDataPlane.readNativeHistory("/tmp/history-cap.db", "ses_1")
      await SessionDataPlane.readNativeHistory("/tmp/history-cap.db", "ses_2")
      await SessionDataPlane.readNativeHistory("/tmp/history-cap.db", "ses_3")
      expect(fixture.dropped).toEqual([1])
      // ses_1 was evicted; reading it rebuilds a fresh handle.
      await SessionDataPlane.readNativeHistory("/tmp/history-cap.db", "ses_1")
      expect(fixture.rebuilt).toEqual(["ses_1", "ses_2", "ses_3", "ses_1"])
      expect(fixture.dropped).toEqual([1, 2])
    } finally {
      restoreCap()
    }
  })

  test("never evicts a replica whose rebuild is still in flight", async () => {
    const restoreCap = setCap(2)
    let release!: (handle: number) => void
    const pending = new Promise<number>((resolve) => {
      release = resolve
    })
    const fixture = historyDriver()
    const rebuild = fixture.driver.historyRebuild
    fixture.driver.historyRebuild = (sessionID, dbPath) =>
      sessionID === "ses_pending" ? pending : rebuild(sessionID, dbPath)
    SessionDataPlane.setHistoryDriverForTests(fixture.driver)
    try {
      const pendingRead = SessionDataPlane.readNativeHistory("/tmp/history-pending.db", "ses_pending")
      await SessionDataPlane.readNativeHistory("/tmp/history-pending.db", "ses_a")
      await SessionDataPlane.readNativeHistory("/tmp/history-pending.db", "ses_b")
      // The in-flight replica is skipped; the older settled one is evicted.
      expect(fixture.dropped).toEqual([1])
      release(100)
      await pendingRead
      expect(fixture.dropped).toEqual([1])
      // Once settled, the replica is a normal LRU candidate.
      await SessionDataPlane.readNativeHistory("/tmp/history-pending.db", "ses_c")
      expect(fixture.dropped).toEqual([1, 100])
    } finally {
      restoreCap()
    }
  })
})

describe("SessionDataPlane reader face", () => {
  const historyStub = (dropped: number[]): SessionDataPlane.HistoryDriver => ({
    historyNew: () => 1,
    historyRebuild: async () => 7,
    historyUpsertMessage: () => true,
    historyUpsertPart: () => true,
    historyRemoveMessage: () => true,
    historyRemovePart: () => true,
    historyHash: () => "hh1:test",
    historyCounts: () => ({ messages: 0, parts: 0 }),
    historyView: () => ({ historyHash: "hh1:test", json: "[]" }),
    historyCompactionView: () => ({ historyHash: "hh1:test", json: "[]", hasRemoteCompaction: false }),
    historyDrop: (id) => {
      dropped.push(id)
      return true
    },
  })

  const page = (ids: string[]): SessionDataPlane.ReaderPage => ({
    items: ids.map((id) => ({ info: { id, role: "user" }, parts: [] })),
    more: false,
    media: [],
  })

  test("an explicitly injected reader driver is returned", () => {
    const injected: SessionDataPlane.ReaderDriver = {
      readerPage: () => page([]),
      readerParts: () => ({ parts: [], media: [] }),
      readerPartsTail: () => ({ parts: [], media: [] }),
      readerMediaBlob: () => ({ url: "", mime: "", bytes: 0 }),
    }
    SessionDataPlane.setReaderDriverForTests(injected)
    expect(SessionDataPlane.getReaderDriver()).toBe(injected)
    expect(SessionDataPlane.isReaderDriverTestDouble()).toBe(true)
  })

  test("CHIMERA_SESSION_DATA_READER=0 short-circuits to the TS arm", async () => {
    const dropped: number[] = []
    let called = false
    SessionDataPlane.setHistoryDriverForTests(historyStub(dropped))
    SessionDataPlane.setReaderDriverForTests({
      readerPage: () => {
        called = true
        return page(["msg_a"])
      },
      readerParts: () => ({ parts: [], media: [] }),
      readerPartsTail: () => ({ parts: [], media: [] }),
      readerMediaBlob: () => ({ url: "", mime: "", bytes: 0 }),
    })
    await SessionDataPlane.warmNativeHistory("/tmp/reader.db", "ses_x")
    const previous = process.env.CHIMERA_SESSION_DATA_READER
    process.env.CHIMERA_SESSION_DATA_READER = "0"
    try {
      expect(SessionDataPlane.readNativePage("/tmp/reader.db", "ses_x", readerOptions())).toBeUndefined()
      expect(called).toBe(false)
      expect(dropped).toEqual([])
    } finally {
      if (previous === undefined) delete process.env.CHIMERA_SESSION_DATA_READER
      else process.env.CHIMERA_SESSION_DATA_READER = previous
    }
  })

  test("a non-conforming native page drops the handle and returns undefined", async () => {
    const dropped: number[] = []
    SessionDataPlane.setHistoryDriverForTests(historyStub(dropped))
    SessionDataPlane.setReaderDriverForTests({
      readerPage: () => ({ items: "not-an-array" }) as unknown as SessionDataPlane.ReaderPage,
      readerParts: () => ({ parts: [], media: [] }),
      readerPartsTail: () => ({ parts: [], media: [] }),
      readerMediaBlob: () => ({ url: "", mime: "", bytes: 0 }),
    })
    await SessionDataPlane.warmNativeHistory("/tmp/reader.db", "ses_x")
    expect(SessionDataPlane.readNativePage("/tmp/reader.db", "ses_x", readerOptions())).toBeUndefined()
    expect(dropped).toEqual([7])
  })

  test("a native throw drops the handle and returns undefined", async () => {
    const dropped: number[] = []
    SessionDataPlane.setHistoryDriverForTests(historyStub(dropped))
    SessionDataPlane.setReaderDriverForTests({
      readerPage: () => {
        throw new Error("boom")
      },
      readerParts: () => ({ parts: [], media: [] }),
      readerPartsTail: () => ({ parts: [], media: [] }),
      readerMediaBlob: () => ({ url: "", mime: "", bytes: 0 }),
    })
    await SessionDataPlane.warmNativeHistory("/tmp/reader.db", "ses_x")
    expect(SessionDataPlane.readNativePage("/tmp/reader.db", "ses_x", readerOptions())).toBeUndefined()
    expect(dropped).toEqual([7])
  })

  test("a conforming native page is returned as-is", async () => {
    const dropped: number[] = []
    SessionDataPlane.setHistoryDriverForTests(historyStub(dropped))
    const result = page(["msg_a", "msg_b"])
    SessionDataPlane.setReaderDriverForTests({
      readerPage: () => result,
      readerParts: () => ({ parts: [], media: [] }),
      readerPartsTail: () => ({ parts: [], media: [] }),
      readerMediaBlob: () => ({ url: "", mime: "", bytes: 0 }),
    })
    await SessionDataPlane.warmNativeHistory("/tmp/reader.db", "ses_x")
    expect(SessionDataPlane.readNativePage("/tmp/reader.db", "ses_x", readerOptions())).toEqual(result)
    expect(dropped).toEqual([])
  })
})

function readerOptions(): SessionDataPlane.ReaderPageOptions {
  return { limit: 2, pruneCompacted: false, probeSession: true, media: "full" }
}

describe("SessionDataPlane native reader parity", () => {
  nativeTest("reads the same ascending page, cursor and parts as the SQL arm", async () => {
    await using tmp = await tmpdir()
    const dbPath = path.join(tmp.path, "reader.db")
    const db = nativeDatabase(dbPath)
    const sessionID = "ses_reader"
    db.run("INSERT INTO session (id) VALUES (?)", [sessionID])
    const message = (id: string, created: number, data: Record<string, unknown>) =>
      db
        .query("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)")
        .run(id, sessionID, created, created, JSON.stringify(data))
    const part = (id: string, messageID: string, created: number, data: Record<string, unknown>) =>
      db
        .query(
          "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(id, messageID, sessionID, created, created, JSON.stringify(data))
    message("msg_a", 1, { role: "user", time: { created: 1 } })
    message("msg_b", 2, { role: "assistant", time: { created: 2 } })
    message("msg_c", 3, { role: "user", time: { created: 3 } })
    part("prt_a2", "msg_b", 2, { type: "text", text: "2" })
    part("prt_a1", "msg_b", 2, { type: "text", text: "1" })
    part("prt_file", "msg_a", 1, {
      type: "file",
      mime: "image/png",
      filename: "a.png",
      url: "data:image/png;base64,AAAA",
    })
    try {
      await SessionDataPlane.warmNativeHistory(dbPath, sessionID)
      await SessionDataPlane.warmNativeHistory(dbPath, "ses_missing")
      const page = await SessionDataPlane.readNativePage(dbPath, sessionID, {
        limit: 2,
        pruneCompacted: false,
        probeSession: true,
        media: "full",
      })
      expect(page).toBeDefined()
      expect(page!.items.map((item) => (item.info as { id: string }).id)).toEqual(["msg_b", "msg_c"])
      expect(page!.more).toBe(true)
      expect(page!.next).toEqual({ id: "msg_b", time: 2 })
      const parts = await SessionDataPlane.readNativeParts(dbPath, sessionID, "msg_b")
      expect(parts!.parts.map((item) => (item as { id: string }).id)).toEqual(["prt_a1", "prt_a2"])
      const tail = await SessionDataPlane.readNativePartsTail(dbPath, sessionID, "msg_b", 1)
      expect(tail!.parts.map((item) => (item as { id: string }).id)).toEqual(["prt_a2"])
      const blob = await SessionDataPlane.readNativeMediaBlob(dbPath, sessionID, "prt_file")
      expect(blob).toEqual({ url: "data:image/png;base64,AAAA", mime: "image/png", bytes: 26 })
      const missing = await SessionDataPlane.readNativePage(dbPath, "ses_missing", {
        limit: 2,
        pruneCompacted: false,
        probeSession: true,
        media: "full",
      })
      expect(missing!.items).toEqual([])
      expect(missing!.sessionExists).toBe(false)
    } finally {
      SessionDataPlane.resetNativeHistoriesForTests()
      db.close()
    }
  })
})
