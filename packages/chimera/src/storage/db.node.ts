import { DatabaseSync } from "node:sqlite"
import { drizzle } from "drizzle-orm/node-sqlite"
import { createBridgeClientNode } from "./db-bridge"
import { SessionAddon } from "./session-addon"

export function init(path: string) {
  // Boot-frozen engine arbitration (session-addon.engineMode), same posture as
  // db.bun.ts: native means the main connection MUST be the shared addon's
  // bridge; ts means node:sqlite and no native face. There is deliberately no
  // runtime fallback between them — createBridgeClientNode() ?? new
  // DatabaseSync() is exactly the dual-engine entry point (two bundled SQLite
  // libraries over one WAL file) that DESIGN §1.3 removes.
  const sqlite =
    SessionAddon.engineMode() === "native" ? createBridgeClientNode(path) : new DatabaseSync(path)
  if (!sqlite) {
    // Fail closed: never substitute node:sqlite for a selected native engine.
    throw new Error("native engine selected but SQLite bridge failed to open — refusing dual-engine fallback")
  }
  const db = drizzle({ client: sqlite as unknown as DatabaseSync })
  return db
}
