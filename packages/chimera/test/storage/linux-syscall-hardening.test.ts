import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { sql } from "drizzle-orm"
import { drizzle as drizzleNode } from "drizzle-orm/node-sqlite"
import { classifyLinuxFsMagic, classifySqliteFilesystem, LINUX_FS_MAGICS } from "@/sqlite-engine/fs-policy"
import { bridgeClientNode, getBridgeModule, openBridgeHandle, sqliteBridgeEnabled } from "@/sqlite-engine/bridge"
import { DatabaseConnection } from "@/graph/db"
import { migrateLegacyGraphData } from "@/graph/directory"
import { FileWatcher } from "@/graph/sync/watcher"
import { isProcessAlive, parseLinuxProcStatState } from "@/util/process-alive"
import { HostFileWatch, linuxInotifyDiagnostic } from "@/util/host-file-watch"

describe("Linux syscall and database hardening", () => {
  test("Item 1: classifySqliteFilesystem disables mmap and WAL -shm on Linux network mounts and mmap on OverlayFS", () => {
    for (const magic of [
      LINUX_FS_MAGICS.NFS,
      LINUX_FS_MAGICS.CIFS,
      LINUX_FS_MAGICS.SMB2,
      LINUX_FS_MAGICS.FUSE,
      LINUX_FS_MAGICS.V9FS,
      LINUX_FS_MAGICS.CEPH,
      LINUX_FS_MAGICS.LUSTRE,
    ]) {
      const policy = classifyLinuxFsMagic(magic)
      expect(policy.kind).toBe("network")
      expect(policy.journalMode).toBe("TRUNCATE")
      expect(policy.allowMmap).toBe(false)

      const viaClassifier = classifySqliteFilesystem("/mnt/remote/chimera.db", {
        platform: "linux",
        statfs: () => ({ type: BigInt(magic) }),
        envPolicy: "",
      })
      expect(viaClassifier.journalMode).toBe("TRUNCATE")
      expect(viaClassifier.allowMmap).toBe(false)
    }

    const overlay = classifySqliteFilesystem("/var/lib/app/chimera.db", {
      platform: "linux",
      statfs: () => ({ type: LINUX_FS_MAGICS.OVERLAYFS }),
      envPolicy: "",
    })
    expect(overlay.kind).toBe("overlayfs")
    expect(overlay.journalMode).toBe("WAL")
    expect(overlay.allowMmap).toBe(false)

    const ext4 = classifySqliteFilesystem("/var/lib/chimera/chimera.db", {
      platform: "linux",
      statfs: () => ({ type: 0xef53 }),
      envPolicy: "",
    })
    expect(ext4.kind).toBe("local")
    expect(ext4.journalMode).toBe("WAL")
    expect(ext4.allowMmap).toBe(true)

    const mac = classifySqliteFilesystem("/Volumes/data/chimera.db", {
      platform: "darwin",
      statfs: () => ({ type: LINUX_FS_MAGICS.NFS }),
      envPolicy: "",
    })
    expect(mac.kind).toBe("local")
    expect(mac.allowMmap).toBe(true)
  })

  test("Item 2: migrateLegacyGraphData uses VACUUM INTO and skips -wal/-shm/lock sidecars", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "chimera-migrate-vacuum-"))
    try {
      const legacyDir = path.join(root, ".codegraph")
      const legacyDb = path.join(legacyDir, "codegraph.db")
      const conn = DatabaseConnection.initialize(legacyDb)
      const db = conn.getDb()
      // Defer auto-checkpoint and leave uncommitted-to-main WAL frames + dummy sidecars.
      db.pragma("wal_autocheckpoint = 0")
      db.prepare(
        "INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at, node_count) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run("src/wal-only.ts", "hash-1", "typescript", 12, 1000, 1000, 0)
      fs.writeFileSync(path.join(legacyDir, "writer.pid"), JSON.stringify({ pid: 999999 }))
      expect(fs.existsSync(path.join(legacyDir, "codegraph.db-wal"))).toBe(true)
      expect(fs.existsSync(path.join(legacyDir, "codegraph.db-shm"))).toBe(true)

      const result = migrateLegacyGraphData(root)
      conn.close()

      expect(result.success).toBe(true)
      expect(result.copiedFiles).not.toContain("codegraph.db-wal")
      expect(result.copiedFiles).not.toContain("codegraph.db-shm")
      expect(result.copiedFiles).not.toContain("writer.pid")

      const targetDir = path.join(root, ".chimera")
      expect(fs.existsSync(path.join(targetDir, "codegraph.db-wal"))).toBe(false)
      expect(fs.existsSync(path.join(targetDir, "codegraph.db-shm"))).toBe(false)
      expect(fs.existsSync(path.join(targetDir, "writer.pid"))).toBe(false)

      const migrated = DatabaseConnection.open(path.join(targetDir, "codegraph.db"), { readOnly: true })
      const row = migrated.getDb().prepare("SELECT path, content_hash FROM files WHERE path = ?").get("src/wal-only.ts") as
        | { path: string; content_hash: string }
        | undefined
      migrated.close()
      expect(row?.content_hash).toBe("hash-1")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test("Item 3: sqliteBridgeAcquireEpochLock creates engine-v2 lock and supports shared reentry", () => {
    if (!sqliteBridgeEnabled()) return
    const mod = getBridgeModule()
    expect(mod).not.toBeNull()
    expect(typeof mod!.sqliteBridgeAcquireEpochLock).toBe("function")

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chimera-epoch-lock-"))
    try {
      const dbPath = path.join(dir, "chimera.db")
      fs.writeFileSync(dbPath, "")
      mod!.sqliteBridgeAcquireEpochLock!(dbPath)
      mod!.sqliteBridgeAcquireEpochLock!(dbPath)
      expect(fs.existsSync(`${dbPath}.engine-v2.lock`)).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("Item 4: bridgeClientNode preserves root SQLite errors when ON CONFLICT ROLLBACK already auto-rolled back", () => {
    if (!sqliteBridgeEnabled()) return
    const mod = getBridgeModule()!
    const handle = openBridgeHandle(mod, ":memory:")
    const client = bridgeClientNode(mod, handle, ":memory:")
    try {
      client.exec("CREATE TABLE items (id INTEGER PRIMARY KEY ON CONFLICT ROLLBACK, label TEXT)")
      client.exec("INSERT INTO items (id, label) VALUES (1, 'first')")

      const db = drizzleNode({ client: client as never })
      let caught: unknown
      try {
        db.transaction((tx) => {
          tx.run(sql`INSERT INTO items (id, label) VALUES (1, 'duplicate')`)
        })
      } catch (err) {
        caught = err
      }
      const causeMsg = caught instanceof Error && caught.cause instanceof Error ? caught.cause.message : String(caught)
      const topMsg = caught instanceof Error ? caught.message : String(caught)
      expect(topMsg).toContain("INSERT INTO items")
      expect(causeMsg).toMatch(/UNIQUE constraint failed|SQLITE_CONSTRAINT/i)
      expect(`${topMsg} ${causeMsg}`).not.toContain("cannot rollback")
    } finally {
      client.close()
    }
  })

  test("Item 5: isProcessAlive rejects Linux Z/X zombie processes even when kill(pid, 0) succeeds", () => {
    expect(parseLinuxProcStatState("1234 (chimera (worker 2)) Z 1 1234 0")).toBe("Z")
    expect(parseLinuxProcStatState("1234 (bun runner) S 1 1234 0")).toBe("S")

    const aliveZombie = isProcessAlive(424242, {
      platform: "linux",
      killProbe: () => {},
      readProcStat: () => "424242 (worker (sub) helper) Z 1 424242 424242 0 -1",
    })
    expect(aliveZombie).toBe(false)

    const aliveDead = isProcessAlive(424243, {
      platform: "linux",
      killProbe: () => {},
      readProcStat: () => "424243 (worker) X 1 424243 424243 0 -1",
    })
    expect(aliveDead).toBe(false)

    const aliveRunning = isProcessAlive(424244, {
      platform: "linux",
      killProbe: () => {},
      readProcStat: () => "424244 (chimera (main)) S 1 424244 424244 0 -1",
    })
    expect(aliveRunning).toBe(true)
  })

  test("Item 8: FileWatcher attaches to HostFileWatch without opening a second chokidar inotify watcher", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chimera-host-watch-"))
    const file = path.join(dir, "mod.ts")
    fs.writeFileSync(file, "export const x = 1\n")

    const batches: string[][] = []
    const unregister = HostFileWatch.registerRoot(dir)
    const watcher = new FileWatcher(
      dir,
      async (batch) => {
        batches.push(batch.files)
        return { filesChanged: batch.files.length, durationMs: 1 }
      },
      {
        debounceMs: 25,
        externalFeed: (emit, onFeedClosed) =>
          HostFileWatch.subscribe(dir, (evt) => emit(evt.event, evt.file), { onRootClosed: onFeedClosed }),
      },
    )

    try {
      expect(watcher.start()).toBe(true)
      expect(watcher.isActive()).toBe(true)
      // Must NOT allocate an internal chokidar FSWatcher when the shared host feed is bound.
      expect((watcher as unknown as { watcher: unknown }).watcher).toBeNull()

      HostFileWatch.emit({ file, event: "change" })
      const deadline = Date.now() + 2000
      while (batches.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      expect(batches.some((files) => files.includes("mod.ts"))).toBe(true)

      const hint = linuxInotifyDiagnostic(Object.assign(new Error("watch ENOSPC"), { code: "ENOSPC" }), "linux")
      expect(hint).toContain("fs.inotify.max_user_instances")
      expect(hint).toContain("fs.inotify.max_user_watches")
    } finally {
      await watcher.stop()
      unregister()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
