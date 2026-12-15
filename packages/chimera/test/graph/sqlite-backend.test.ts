/**
 * SQLite backend reporting.
 *
 * CodeGraph uses the host runtime's built-in SQLite backend. In the bundled
 * Node runtime this is node:sqlite; under Bun tests it is bun:sqlite. Pin that
 * DatabaseConnection / CodeGraph report the active backend and come up in WAL.
 */

import { describe, it, expect, beforeEach, afterEach } from './vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { DatabaseConnection } from '../../src/graph/db';
import { CodeGraph } from '../../src/graph';
import { resetSqliteEngineForTests, sqliteEngineMode } from '../../src/sqlite-engine/addon';

const runtimeTsBackend = typeof (process.versions as Record<string, string | undefined>).bun === 'string'
  ? 'bun-sqlite'
  : 'node-sqlite';
const expectedBackend = sqliteEngineMode() === 'native' ? 'rust-sqlite' : runtimeTsBackend;

describe('DatabaseConnection — backend reporting', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-backend-'));
  });

  afterEach(() => {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports the active SQLite backend in WAL for an initialized DB', () => {
    const conn = DatabaseConnection.initialize(path.join(dir, 'test.db'));
    expect(conn.getBackend()).toBe(expectedBackend);
    expect(conn.getJournalMode()).toBe('wal');
    conn.close();
  });

  it('CodeGraph.getBackend() delegates to the underlying DatabaseConnection', async () => {
    fs.writeFileSync(path.join(dir, 'x.ts'), `export function x(): void {}\n`);
    const cg = await CodeGraph.init(dir, { index: true });
    try {
      expect(cg.getBackend()).toBe(expectedBackend);
    } finally {
      cg.destroy();
    }
  });

  it('CHIMERA_SESSION_DATA_PLANE=0 falls back to the host runtime TS SQLite backend', () => {
    const previous = process.env.CHIMERA_SESSION_DATA_PLANE;
    process.env.CHIMERA_SESSION_DATA_PLANE = '0';
    resetSqliteEngineForTests();
    try {
      const conn = DatabaseConnection.initialize(path.join(dir, 'ts-fallback.db'));
      expect(conn.getBackend()).toBe(runtimeTsBackend);
      expect(conn.getJournalMode()).toBe('wal');
      conn.close();
    } finally {
      if (previous === undefined) delete process.env.CHIMERA_SESSION_DATA_PLANE;
      else process.env.CHIMERA_SESSION_DATA_PLANE = previous;
      resetSqliteEngineForTests();
    }
  });
});
