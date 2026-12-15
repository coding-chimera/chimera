import fs from "fs"
import path from "path"
import { createHash, randomUUID } from "crypto"
import { appendFile, mkdir, stat } from "fs/promises"
import { DatabaseConnection, FileLock, diffRelations, getDatabasePath, getGraphDataRootInfo, type FrozenRelation, type FrozenSemanticObject, type StorageExtension } from "@/graph"
import { isProcessAlive } from "@/util/process-alive"
import { createDatabase } from "@/graph/db/sqlite-adapter"
import type { ChangeFact } from "./change-classifier"
import type { ToolMutationRecord } from "./provenance"

export const AUDIT_DATABASE_FILENAME = "audit_1.db"
export const TERMINAL_COORDINATION_RETENTION_MS = 60 * 60 * 1000

type ChimeraDb = ReturnType<DatabaseConnection["getDb"]>

type PayloadRow = {
  payload_json: string
}

type AuditRunRow = {
  id: string
  source: string
  provenance_id: string | null
  changed_files_json: string
  snapshot_revision: string
  seed_nodes_json: string
  obligations_json: string
  payload_json: string
  created_at: string
}

const MAX_RECENT_JSONL_BYTES = 4 * 1024 * 1024

type ChangeFactRow = {
  id: string
  event_id: string
  file_path: string
  node_key: string | null
  change_kind: string
  subject_kind: string
  confidence: number
  evidence_json: string
  payload_json: string
  created_at: string
}

type CountRow = {
  count: number
}

type SemanticObjectKind = "file" | "node" | "relation" | "snippet" | "tombstone"
type SemanticSnapshotSide = "before" | "after"
type SemanticSnapshotRole = "touched" | "neighbor" | "impact_seed" | "deleted" | "created"

type SemanticObjectRecord = {
  hash: string
  kind: SemanticObjectKind
  codegraphID?: string
  filePath?: string
  payload: FrozenSemanticObject | FrozenRelation
}

type SemanticSnapshotRefRecord = {
  objectHash: string
  role: SemanticSnapshotRole
  rank?: number
}

type SemanticSnapshotSideRecord = {
  id?: string
  refs: Map<string, SemanticSnapshotRefRecord>
}

type SemanticObjectRow = {
  payload_json: string
}

type ObligationLike = {
  id: string
  fingerprint: string
  status: string
  target: string
  risk: string
  classification?: string
  reason: string
  evidence: string
  createdAt: string
  updatedAt: string
}

export type ObligationStoreLike<T extends ObligationLike> = {
  schemaVersion: 1
  obligations: T[]
}

export type AuditRunInput = {
  source: string
  provenanceID?: string
  changedFiles: string[]
  snapshotRevision: string
  seedNodes: unknown[]
  obligations: unknown[]
  payload: unknown
}

export type AuditRunRecord = AuditRunInput & {
  id: string
  createdAt: string
}

export type PredesignRunInput = {
  sessionID: string
  messageID: string
  callID?: string
  agent: string
  intent: string
  files: string[]
  seedNodes: unknown[]
  impactedNodes: unknown[]
  fileDependents: string[]
  evidence: unknown[]
  snapshotRevision: string
  payload: unknown
}

export type EditIntentClaimStatus = "active" | "released" | "expired"
/**
 * Release reasons for an edit-intent claim. `yielded` is the G1 wake-priority
 * handoff: a session whose earlier queued claim would outrank the first-woken
 * waiter's imminent registration releases that claim so the handoff cannot
 * invert into a mutual block; the yielding session re-registers after the
 * priority holder releases and its own wake fires.
 */
export type EditIntentClaimReleaseReason = "session_idle" | "session_removed" | "ttl" | "explicit" | "yielded"

export type EditIntentClaimInput = {
  /** Claim identity; the predesign run id that declared the intent. */
  id: string
  sessionID: string
  messageID?: string
  callID?: string
  agent: string
  /** Normalized project-relative paths (graphPath form). One claim row per file. */
  files: string[]
  intent: string
  snapshotRevision?: string
  /** Crash-fallback lifetime; claims are normally released by explicit signals. */
  ttlMs?: number
}

export type EditIntentClaimRecord = {
  schemaVersion: 1
  id: string
  sessionID: string
  messageID?: string
  callID?: string
  agent: string
  filePath: string
  intent: string
  snapshotRevision?: string
  status: EditIntentClaimStatus
  releaseReason?: EditIntentClaimReleaseReason
  createdAt: string
  releasedAt?: string
  expiresAt: string
}

export type EditIntentWaiterStatus = "waiting" | "woken" | "cancelled"

export type EditIntentWaiterRecord = {
  schemaVersion: 1
  sessionID: string
  filePath: string
  blockerSessionID: string
  status: EditIntentWaiterStatus
  reason?: string
  /** Host identity of the process whose session waits (v6+; absent on pre-v6 rows). */
  hostPID?: number
  hostBootID?: string
  /** When the row flipped to woken (v7+; absent on pre-v7 rows and on rows woken by old binaries). */
  wokenAt?: string
  createdAt: string
  updatedAt: string
}

/** G2 queue visibility: one file's still-waiting queue depth and the querying session's rank in wake order. */
export type EditIntentQueuePosition = {
  filePath: string
  /** Total still-waiting waiters on the file. */
  depth: number
  /** 1-based rank of the querying session in wake order; absent when it has no waiting row on the file. */
  position?: number
}

/** Matches PREDESIGN_FRESH_WINDOW_MS in provenance.ts: a claim never outlives the predesign evidence it came from. */
export const EDIT_INTENT_CLAIM_DEFAULT_TTL_MS = 2 * 60 * 60 * 1000

/**
 * Process-scoped host identity stamped onto waiter rows at registration time.
 * The blocked session registers inside its own process, so this is accurate by
 * construction. Format: boot_<process-start-ms>_<pid>. The cross-process
 * poll→inject bridge uses it to (a) scope take to waiters this process can
 * actually inject into, and (b) judge whether leftover waiters belong to a
 * dead process (lazy stale-boot cleanup). Caveat: pid liveness is judged in
 * the checking process's pid namespace, so processes in separate namespaces
 * sharing one project volume can misjudge each other's hosts.
 */
const HOST_BOOT_ID = `boot_${Date.now() - Math.floor(performance.now())}_${process.pid}`

export function currentHostBootID() {
  return HOST_BOOT_ID
}

export type PredesignRunRecord = PredesignRunInput & {
  schemaVersion: 1
  id: string
  createdAt: string
}

export type OracleStatus = "pass" | "fail" | "unknown"
export type OracleVerificationKind = "lsp" | "test" | "typecheck" | "lint" | "build" | "explicit" | "unclassified_shell" | "unknown"

export type OracleLinkedChange = {
  id: string
  toolID: string
  status: ToolMutationRecord["status"]
  finishedAt: string
  beforeRevision: string
  afterRevision: string
  files: string[]
  changeID?: string
}

export type OracleLinkWindow = {
  source: "same_session_preceding_mutations"
  sessionID: string
  projectRoot: string
  finishedBefore: string
  maxChanges: number
}

export type OracleRecordInput = {
  kind: "shell" | "lsp"
  status: OracleStatus
  tool: {
    id: string
    callID?: string
    messageID: string
    sessionID: string
    agent: string
  }
  project: {
    root: string
    worktree: string
    directory: string
  }
  startedAt?: string
  finishedAt: string
  linkWindow: OracleLinkWindow
  linkedChanges: OracleLinkedChange[]
  verificationKind?: OracleVerificationKind
  trusted?: boolean
  payload: unknown
}

export type OracleRecord = OracleRecordInput & {
  schemaVersion: 1
  id: string
  createdAt: string
}

export type CommitChangeSummary = {
  schemaVersion: 1
  id: string
  commit: string
  tree: string
  parents: string[]
  oracleIDs: string[]
  mutationIDs: string[]
  changeIDs: string[]
  files: string[]
  subjectCounts: Record<string, number>
  changeKindCounts: Record<string, number>
  riskLabels: string[]
  summary: string
  graphRevision?: string
  extractorVersion?: string
  compactedAt: string
}

export type CommittedEvidenceCompactionOptions = {
  activeSessionID?: string
  dryRun?: boolean
  vacuum?: boolean
  now?: string
  /** Only compact events finished at least this many days ago. Defaults to 30; <= 0 disables the age gate. */
  retentionDays?: number
}

export const DEFAULT_COMMITTED_EVIDENCE_RETENTION_DAYS = 30

export type CommittedEvidenceCompactionResult = {
  projectRoot: string
  dbPath: string
  dryRun: boolean
  vacuum: boolean
  commit?: string
  tree?: string
  candidateEvents: number
  compactedEvents: number
  deletedFacts: number
  deletedSemanticSnapshots: number
  deletedSemanticObjects: number
  rewrittenFactPayloads: number
  summariesWritten: number
  deletedEvents?: number
  deletedOracles?: number
  deletedAuditRuns?: number
  deletedPredesignRuns?: number
  droppedLegacyOverlayTables?: number
  dbBytesBefore?: number
  dbBytesAfter?: number
}

export const CHIMERA_STORAGE_EXTENSION: StorageExtension = {
  id: "chimera",
  namespace: "chimera_",
  migrations: [
    {
      version: 1,
      description: "Create Chimera audit overlay and semantic snapshot tables",
      sql: `
CREATE TABLE IF NOT EXISTS chimera_change_event (
  id TEXT PRIMARY KEY,
  origin TEXT NOT NULL,
  provenance_strength TEXT NOT NULL,
  tool_id TEXT NOT NULL,
  status TEXT NOT NULL,
  project_root TEXT NOT NULL,
  worktree TEXT NOT NULL,
  directory TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  before_revision TEXT NOT NULL,
  after_revision TEXT NOT NULL,
  actor_session_id TEXT,
  actor_message_id TEXT,
  actor_call_id TEXT,
  actor_agent TEXT,
  observer_id TEXT,
  observer_session_id TEXT,
  observer_agent TEXT,
  metadata_json TEXT,
  payload_json TEXT NOT NULL,
  migrated_from TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chimera_change_file (
  event_id TEXT NOT NULL,
  file_index INTEGER NOT NULL,
  absolute_path TEXT NOT NULL,
  graph_path TEXT,
  inside_graph INTEGER NOT NULL,
  status TEXT,
  PRIMARY KEY (event_id, file_index),
  FOREIGN KEY (event_id) REFERENCES chimera_change_event(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS chimera_change_event_finished_at_idx ON chimera_change_event(finished_at);
CREATE INDEX IF NOT EXISTS chimera_change_event_origin_idx ON chimera_change_event(origin, provenance_strength);
CREATE INDEX IF NOT EXISTS chimera_change_file_graph_path_idx ON chimera_change_file(graph_path);

CREATE TABLE IF NOT EXISTS chimera_change_fact (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  old_path TEXT,
  node_id TEXT,
  node_key TEXT,
  change_kind TEXT NOT NULL,
  subject_kind TEXT NOT NULL,
  confidence REAL NOT NULL,
  evidence_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (event_id) REFERENCES chimera_change_event(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS chimera_change_fact_event_id_idx ON chimera_change_fact(event_id);
CREATE INDEX IF NOT EXISTS chimera_change_fact_file_path_idx ON chimera_change_fact(file_path);
CREATE INDEX IF NOT EXISTS chimera_change_fact_subject_confidence_idx ON chimera_change_fact(subject_kind, confidence);

CREATE TABLE IF NOT EXISTS chimera_audit_run (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  provenance_id TEXT,
  changed_files_json TEXT NOT NULL,
  snapshot_revision TEXT NOT NULL,
  seed_nodes_json TEXT NOT NULL,
  obligations_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chimera_audit_obligation (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  fingerprint TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL,
  target TEXT NOT NULL,
  risk TEXT NOT NULL,
  classification TEXT,
  reason TEXT NOT NULL,
  evidence TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (run_id) REFERENCES chimera_audit_run(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS chimera_audit_obligation_status_idx ON chimera_audit_obligation(status);
CREATE INDEX IF NOT EXISTS chimera_audit_obligation_updated_at_idx ON chimera_audit_obligation(updated_at);

CREATE TABLE IF NOT EXISTS chimera_semantic_snapshot (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('before', 'after')),
  file_snapshot TEXT NOT NULL,
  graph_revision TEXT NOT NULL,
  root_hash TEXT NOT NULL,
  hash_version TEXT NOT NULL DEFAULT 'chimera-tree:v1',
  parent_snapshot_id TEXT,
  previous_snapshot_id TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (event_id) REFERENCES chimera_change_event(id) ON DELETE CASCADE,
  FOREIGN KEY (parent_snapshot_id) REFERENCES chimera_semantic_snapshot(id) ON DELETE SET NULL,
  FOREIGN KEY (previous_snapshot_id) REFERENCES chimera_semantic_snapshot(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS chimera_semantic_snapshot_event_side_idx ON chimera_semantic_snapshot(event_id, side);
CREATE INDEX IF NOT EXISTS chimera_semantic_snapshot_root_hash_idx ON chimera_semantic_snapshot(root_hash);
CREATE INDEX IF NOT EXISTS chimera_semantic_snapshot_graph_revision_idx ON chimera_semantic_snapshot(graph_revision);

CREATE TABLE IF NOT EXISTS chimera_semantic_object (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('file', 'node', 'relation', 'snippet', 'tombstone')),
  codegraph_id TEXT,
  file_path TEXT,
  payload_json TEXT NOT NULL,
  hash_version TEXT NOT NULL DEFAULT 'chimera-object:v1',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS chimera_semantic_object_kind_idx ON chimera_semantic_object(kind);
CREATE INDEX IF NOT EXISTS chimera_semantic_object_file_path_idx ON chimera_semantic_object(file_path);
CREATE INDEX IF NOT EXISTS chimera_semantic_object_codegraph_id_idx ON chimera_semantic_object(codegraph_id);

CREATE TABLE IF NOT EXISTS chimera_semantic_snapshot_ref (
  snapshot_id TEXT NOT NULL,
  object_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('touched', 'neighbor', 'impact_seed', 'deleted', 'created')),
  rank INTEGER,
  created_at TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, object_hash, role),
  FOREIGN KEY (snapshot_id) REFERENCES chimera_semantic_snapshot(id) ON DELETE CASCADE,
  FOREIGN KEY (object_hash) REFERENCES chimera_semantic_object(hash) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS chimera_semantic_snapshot_ref_object_hash_idx ON chimera_semantic_snapshot_ref(object_hash);
CREATE INDEX IF NOT EXISTS chimera_semantic_snapshot_ref_role_rank_idx ON chimera_semantic_snapshot_ref(role, rank);
`,
    },
    {
      version: 2,
      description: "Create Chimera predesign evidence table",
      sql: `
CREATE TABLE IF NOT EXISTS chimera_predesign_run (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  call_id TEXT,
  agent TEXT NOT NULL,
  intent TEXT NOT NULL,
  files_json TEXT NOT NULL,
  seed_nodes_json TEXT NOT NULL,
  impacted_nodes_json TEXT NOT NULL,
  file_dependents_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  snapshot_revision TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS chimera_predesign_run_session_created_idx ON chimera_predesign_run(session_id, created_at);
CREATE INDEX IF NOT EXISTS chimera_predesign_run_snapshot_idx ON chimera_predesign_run(snapshot_revision);
`,
    },
    {
      version: 3,
      description: "Create Chimera oracle result table",
      sql: `
CREATE TABLE IF NOT EXISTS chimera_oracle_result (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  tool_id TEXT NOT NULL,
  project_root TEXT NOT NULL,
  worktree TEXT NOT NULL,
  directory TEXT NOT NULL,
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  call_id TEXT,
  agent TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS chimera_oracle_result_session_finished_idx ON chimera_oracle_result(session_id, finished_at);
CREATE INDEX IF NOT EXISTS chimera_oracle_result_kind_status_idx ON chimera_oracle_result(kind, status);
CREATE INDEX IF NOT EXISTS chimera_oracle_result_tool_idx ON chimera_oracle_result(tool_id);
`,
    },
    {
      version: 4,
      description: "Add oracle verification metadata and commit-bound change summaries",
      sql: `
ALTER TABLE chimera_oracle_result ADD COLUMN verification_kind TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE chimera_oracle_result ADD COLUMN trusted INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS chimera_oracle_result_verification_idx ON chimera_oracle_result(status, trusted, verification_kind);

CREATE TABLE IF NOT EXISTS chimera_commit_change_summary (
  id TEXT PRIMARY KEY,
  commit_hash TEXT NOT NULL,
  tree_hash TEXT NOT NULL,
  parents_json TEXT NOT NULL,
  oracle_ids_json TEXT NOT NULL,
  mutation_ids_json TEXT NOT NULL,
  change_ids_json TEXT NOT NULL,
  files_json TEXT NOT NULL,
  subject_counts_json TEXT NOT NULL,
  change_kind_counts_json TEXT NOT NULL,
  risk_labels_json TEXT NOT NULL,
  summary TEXT NOT NULL,
  graph_revision TEXT,
  extractor_version TEXT,
  payload_json TEXT NOT NULL,
  compacted_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS chimera_commit_change_summary_commit_idx ON chimera_commit_change_summary(commit_hash);
CREATE INDEX IF NOT EXISTS chimera_commit_change_summary_compacted_idx ON chimera_commit_change_summary(compacted_at);
`,
    },
    {
      version: 5,
      description: "Create edit-intent claim and waiter tables for cross-session edit coordination",
      sql: `
CREATE TABLE IF NOT EXISTS chimera_edit_intent_claim (
  id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  message_id TEXT,
  call_id TEXT,
  agent TEXT NOT NULL,
  file_path TEXT NOT NULL,
  intent TEXT NOT NULL,
  snapshot_revision TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  release_reason TEXT,
  created_at TEXT NOT NULL,
  released_at TEXT,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (id, file_path)
);

CREATE INDEX IF NOT EXISTS chimera_edit_intent_claim_file_status_idx ON chimera_edit_intent_claim(file_path, status);
CREATE INDEX IF NOT EXISTS chimera_edit_intent_claim_session_status_idx ON chimera_edit_intent_claim(session_id, status);
CREATE INDEX IF NOT EXISTS chimera_edit_intent_claim_expires_idx ON chimera_edit_intent_claim(status, expires_at);

CREATE TABLE IF NOT EXISTS chimera_edit_intent_waiter (
  session_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  blocker_session_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting',
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, file_path)
);

CREATE INDEX IF NOT EXISTS chimera_edit_intent_waiter_file_status_idx ON chimera_edit_intent_waiter(file_path, status);
CREATE INDEX IF NOT EXISTS chimera_edit_intent_waiter_session_status_idx ON chimera_edit_intent_waiter(session_id, status);
`,
    },
    {
      version: 6,
      description: "Add host identity columns to edit-intent waiters for the cross-process poll-inject bridge",
      sql: `
ALTER TABLE chimera_edit_intent_waiter ADD COLUMN host_pid INTEGER;
ALTER TABLE chimera_edit_intent_waiter ADD COLUMN host_boot_id TEXT;
`,
    },
    {
      version: 7,
      description: "Add woken_at to edit-intent waiters for the bounded wake-priority handoff window",
      sql: `
ALTER TABLE chimera_edit_intent_waiter ADD COLUMN woken_at TEXT;
`,
    },
    {
      version: 8,
      description: "Create session process registry table for cross-session process ownership",
      sql: `
CREATE TABLE IF NOT EXISTS chimera_process_registry (
  id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  host_boot_id TEXT,
  pid INTEGER NOT NULL,
  pgid INTEGER,
  command TEXT NOT NULL,
  cwd TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  exit_code INTEGER,
  started_at TEXT NOT NULL,
  exited_at TEXT,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (id)
);

CREATE INDEX IF NOT EXISTS chimera_process_registry_session_status_idx ON chimera_process_registry(session_id, status);
CREATE INDEX IF NOT EXISTS chimera_process_registry_status_expires_idx ON chimera_process_registry(status, expires_at);
CREATE INDEX IF NOT EXISTS chimera_process_registry_pid_idx ON chimera_process_registry(pid);
`,
    },
  ],
}

export function auditDatabasePath(projectRoot: string) {
  return path.join(getGraphDataRootInfo(projectRoot).dataRoot, AUDIT_DATABASE_FILENAME)
}

function legacyGraphDatabasePath(projectRoot: string) {
  return getDatabasePath(projectRoot)
}

const legacyOverlayProbeCache = new Map<string, { sig: string; hasLegacy: boolean }>()

function hasLegacyOverlayTables(dbPath: string): boolean {
  if (!fs.existsSync(dbPath)) {
    legacyOverlayProbeCache.delete(dbPath)
    return false
  }
  const stat = fs.statSync(dbPath)
  const sig = `${stat.mtimeMs}:${stat.size}`
  const cached = legacyOverlayProbeCache.get(dbPath)
  if (cached && cached.sig === sig) return cached.hasLegacy
  try {
    const { db } = createDatabase(dbPath, { readOnly: true })
    try {
      const hasLegacy = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name LIKE 'chimera_%' LIMIT 1").get())
      if (legacyOverlayProbeCache.size >= 64) {
        const oldest = legacyOverlayProbeCache.keys().next()
        if (!oldest.done) legacyOverlayProbeCache.delete(oldest.value)
      }
      legacyOverlayProbeCache.set(dbPath, { sig, hasLegacy })
      return hasLegacy
    } finally {
      try {
        db.close()
      } catch {
        // ignore close errors on probe
      }
    }
  } catch {
    return false
  }
}

export function databaseStorePath(projectRoot: string) {
  const auditPath = auditDatabasePath(projectRoot)
  if (fs.existsSync(auditPath)) return auditPath
  const legacyPath = legacyGraphDatabasePath(projectRoot)
  if (fs.existsSync(legacyPath) && hasLegacyOverlayTables(legacyPath)) return legacyPath
  return auditPath
}

function safeJson(input: unknown) {
  try {
    return JSON.stringify(input)
  } catch {
    return JSON.stringify({ unserializable: true })
  }
}

function stableJson(input: unknown): string {
  if (input === undefined) return "null"
  if (input === null || typeof input !== "object") return JSON.stringify(input)
  if (Array.isArray(input)) return `[${input.map((item) => stableJson(item)).join(",")}]`
  return `{${Object.keys(input)
    .sort()
    .flatMap((key) => {
      const value = (input as Record<string, unknown>)[key]
      return value === undefined ? [] : [`${JSON.stringify(key)}:${stableJson(value)}`]
    })
    .join(",")}}`
}

function hashBytes(prefix: string, payload: string) {
  return createHash("sha256")
    .update(`${prefix} ${new TextEncoder().encode(payload).length}\0${payload}`)
    .digest("hex")
}

function semanticObjectKind(input: FrozenSemanticObject | FrozenRelation): SemanticObjectKind {
  if (input.objectType === "relation") return "relation"
  return input.payload.kind === "file" ? "file" : "node"
}

function semanticObjectCodegraphID(input: FrozenSemanticObject | FrozenRelation) {
  if (input.objectType === "relation") return undefined
  return input.source.codegraphId
}

function semanticObjectFilePath(input: FrozenSemanticObject | FrozenRelation) {
  if (input.objectType === "relation") return input.payload.focalNode.filePath
  return input.payload.filePath
}

// Content addressing must key on logical content only. A node/relation is
// re-extracted with a fresh `graphRevision` on every sync (FrozenSemanticObject
// source plus every FrozenRelationNode), so hashing the raw object made each
// revision a distinct row and killed cross-revision reuse. Project out the
// volatile revision stamps for hashing; the stored payload keeps them verbatim
// for provenance readers (commit summaries read source.codegraphVersion, and
// diffRelations stamps its source from the relation payload).
function semanticObjectHashInput(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(semanticObjectHashInput)
  if (input === null || typeof input !== "object") return input
  return Object.fromEntries(
    Object.entries(input as Record<string, unknown>)
      .filter(([key]) => key !== "graphRevision")
      .map(([key, value]) => [key, semanticObjectHashInput(value)]),
  )
}

function semanticObject(input: FrozenSemanticObject | FrozenRelation): SemanticObjectRecord {
  const kind = semanticObjectKind(input)
  return {
    hash: hashBytes(`chimera-object:v1 ${kind}`, stableJson(semanticObjectHashInput(input))),
    kind,
    codegraphID: semanticObjectCodegraphID(input),
    filePath: semanticObjectFilePath(input),
    payload: input,
  }
}

function semanticSnapshotRootHash(refs: SemanticSnapshotRefRecord[]) {
  return hashBytes("chimera-tree:v1", stableJson(refs
    .map((ref) => ({ role: ref.role, objectHash: ref.objectHash, rank: ref.rank }))
    .sort((a, b) => a.role.localeCompare(b.role) || (a.rank ?? Number.MAX_SAFE_INTEGER) - (b.rank ?? Number.MAX_SAFE_INTEGER) || a.objectHash.localeCompare(b.objectHash))))
}

function semanticSnapshotID(eventID: string, side: SemanticSnapshotSide, rootHash: string) {
  return `snapshot_${hashBytes("chimera-snapshot:v1", stableJson({ eventID, side, rootHash })).slice(0, 16)}`
}

function parseJson<T>(input: string) {
  try {
    return [JSON.parse(input) as T]
  } catch {
    return []
  }
}

function auditRunRecord(row: AuditRunRow): AuditRunRecord {
  return {
    id: row.id,
    source: row.source,
    provenanceID: row.provenance_id ?? undefined,
    changedFiles: parseJson<string[]>(row.changed_files_json)[0] ?? [],
    snapshotRevision: row.snapshot_revision,
    seedNodes: parseJson<unknown[]>(row.seed_nodes_json)[0] ?? [],
    obligations: parseJson<unknown[]>(row.obligations_json)[0] ?? [],
    payload: parseJson<unknown>(row.payload_json)[0],
    createdAt: row.created_at,
  }
}

function objectRecord(input: unknown) {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : undefined
}

function payloadShellCommand(payload: unknown) {
  const shell = objectRecord(payload)?.shell
  const command = objectRecord(shell)?.command
  return typeof command === "string" ? command : undefined
}

function shellVerificationKind(command: string | undefined): OracleVerificationKind {
  if (!command) return "unclassified_shell"
  const value = command.toLowerCase()
  if (/\b(typecheck|type-check|tsc|tsgo|mypy|pyright|flow|vue-tsc)\b/.test(value)) return "typecheck"
  if (/\b(lint|eslint|biome\s+lint|ruff|clippy|staticcheck|ktlint|swiftlint)\b/.test(value)) return "lint"
  if (/\b(build|compile|xcodebuild|gradle\s+assemble|mvn\s+package|cargo\s+build|go\s+build|swift\s+build)\b/.test(value)) return "build"
  if (/\b(test|pytest|vitest|jest|mocha|cargo\s+test|go\s+test|swift\s+test|xcodebuild\b[\s\S]*\btest\b|gradle\b[\s\S]*\btest\b|mvn\s+test|bun\s+test|pnpm\s+test|npm\s+test|yarn\s+test|just\s+test)\b/.test(value)) return "test"
  return "unclassified_shell"
}

function oracleVerification(input: Pick<OracleRecordInput, "kind" | "payload" | "verificationKind" | "trusted">) {
  const verificationKind =
    input.verificationKind ??
    (input.kind === "lsp" ? "lsp" : shellVerificationKind(payloadShellCommand(input.payload)))
  return {
    verificationKind,
    trusted: input.trusted ?? ["lsp", "test", "typecheck", "lint", "build", "explicit"].includes(verificationKind),
  }
}

function normalizeOracleRecord(record: OracleRecord): OracleRecord {
  const verification = oracleVerification(record)
  return {
    ...record,
    verificationKind: record.verificationKind ?? verification.verificationKind,
    trusted: record.trusted ?? verification.trusted,
  }
}

function compactEvidenceForPayload(evidence: ChangeFact["evidence"]): ChangeFact["evidence"] {
  return {
    version: evidence.version,
    source: evidence.source,
    rule: evidence.rule,
    confidenceReason: evidence.confidenceReason,
    graph: evidence.graph,
    file: evidence.file,
    hunk: evidence.hunk,
    languageSignals: evidence.languageSignals,
    fileSemantic: evidence.fileSemantic,
    semanticSnapshots: evidence.semanticSnapshots,
    replayLifecycle: evidence.replayLifecycle,
    signals: unique([...evidence.signals, "raw_evidence_stored_separately"]),
  }
}

// (field-level slimming) evidence_json keeps only fields that cannot be rebuilt
// from the semantic snapshot refs. relationDelta, beforeNode and afterNode are
// re-derived by hydrateFactFromSemanticSnapshots from chimera_semantic_object;
// semanticDiff has no reader after a storage round-trip. The legacy fallback
// for rows without semanticSnapshots is preserved, so old embedded evidence
// still replays.
function compactEvidenceForStorage(evidence: ChangeFact["evidence"]): ChangeFact["evidence"] {
  return {
    version: evidence.version,
    source: evidence.source,
    rule: evidence.rule,
    confidenceReason: evidence.confidenceReason,
    graph: evidence.graph,
    file: evidence.file,
    hunk: evidence.hunk,
    languageSignals: evidence.languageSignals,
    statementEffect: evidence.statementEffect,
    fileSemantic: evidence.fileSemantic,
    semanticSnapshots: evidence.semanticSnapshots,
    replayLifecycle: evidence.replayLifecycle,
    signals: evidence.signals,
  }
}

function compactFactPayload(fact: ChangeFact): ChangeFact {
  return {
    ...fact,
    evidence: compactEvidenceForPayload(fact.evidence),
  }
}

function factFromStorageRow(db: ChimeraDb, row: Pick<ChangeFactRow, "payload_json" | "evidence_json">) {
  const payload = parseJson<ChangeFact>(row.payload_json)[0]
  if (!payload) return undefined
  const evidence = parseJson<ChangeFact["evidence"]>(row.evidence_json)[0]
  return hydrateFactFromSemanticSnapshots(db, evidence ? { ...payload, evidence } : payload)
}

// (T0-2) Bounded pooled connections for the chimera store surface. Every
// withDb/withReadOnlyDb call used to open and close a fresh
// DatabaseConnection (29 call sites — one per audit record, oracle result,
// edit-intent poll, ...): each open re-runs pragma setup, the extension
// migration check, and the oversized-WAL heal stat; each close churns an
// fd. The pool keys by mode+dbPath — dbPath derives from the project root,
// so distinct project roots get distinct entries and readOnly
// cross-project reads never share an entry with a writable one. Entries
// are reused while open and LRU-evicted past the cap: same shape as the
// graph-state LRU in provenance.ts (R1 A4), but eviction happens on
// insert only — no idle timer, no unbounded timers. fn callbacks are
// synchronous (bun:sqlite), so a single connection per key can never be
// interleaved by concurrent callers.
const STORE_CONNECTION_POOL_MAX = 16
export const STORE_CONNECTION_IDLE_TTL_MS = 10 * 60 * 1000
type StoreConnectionEntry = {
  connection: DatabaseConnection
  lastUsed: number
  dbPath: string
}
const storeConnections = new Map<string, StoreConnectionEntry>()

function storeConnectionKey(dbPath: string, readOnly: boolean) {
  return `${readOnly ? "ro" : "rw"}\u0000${dbPath}`
}

function acquireStoreConnection(dbPath: string, readOnly: boolean, options: { skipExtensions?: boolean } = {}) {
  const now = Date.now()
  const key = storeConnectionKey(dbPath, readOnly)
  const existing = storeConnections.get(key)
  if (existing) {
    if (existing.connection.isOpen()) {
      // Re-insert to refresh LRU position (Map iterates in insertion order).
      existing.lastUsed = now
      storeConnections.delete(key)
      storeConnections.set(key, existing)
      return existing.connection
    }
    storeConnections.delete(key)
  }
  const connection = DatabaseConnection.open(dbPath, {
    readOnly,
    ...(readOnly ? { cacheSizeMB: 4 } : {}),
    storageExtensions: options.skipExtensions ? [] : [CHIMERA_STORAGE_EXTENSION],
  })
  while (storeConnections.size >= STORE_CONNECTION_POOL_MAX) {
    const oldest = storeConnections.keys().next()
    if (oldest.done) break
    const evicted = storeConnections.get(oldest.value)
    storeConnections.delete(oldest.value)
    try {
      evicted?.connection.close()
    } catch {
      // already gone — dropping the map entry is what matters
    }
  }
  storeConnections.set(key, { connection, lastUsed: now, dbPath })
  return connection
}

function releaseStoreConnection(dbPath: string, readOnly: boolean) {
  const key = storeConnectionKey(dbPath, readOnly)
  const entry = storeConnections.get(key)
  if (!entry) return
  storeConnections.delete(key)
  try {
    entry.connection.close()
  } catch {
    // already gone — dropping the map entry is what matters
  }
}

/** Test seam (T0-2): live pooled store connection count. */
export function storeConnectionCount() {
  return storeConnections.size
}

/** Reap idle or closed pooled store connections past the idle TTL. */
export function reapIdleStoreConnections(now = Date.now(), idleTtlMs = STORE_CONNECTION_IDLE_TTL_MS) {
  let closed = 0
  for (const [key, entry] of [...storeConnections.entries()]) {
    if (entry.connection.isOpen() && now - entry.lastUsed < idleTtlMs) continue
    storeConnections.delete(key)
    try {
      entry.connection.close()
      closed++
    } catch {
      // already gone — dropping the map entry is what matters
    }
  }
  return closed
}

/** Close pooled store connections whose database belongs to the given project root. */
export function closeStoreConnectionsForRoot(projectRoot: string) {
  const resolvedRoot = path.resolve(projectRoot)
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`
  const auditDb = path.resolve(auditDatabasePath(projectRoot))
  const legacyDb = path.resolve(legacyGraphDatabasePath(projectRoot))
  let closed = 0
  for (const [key, entry] of [...storeConnections.entries()]) {
    const resolvedDb = path.resolve(entry.dbPath)
    if (resolvedDb !== auditDb && resolvedDb !== legacyDb && !resolvedDb.startsWith(rootPrefix)) continue
    storeConnections.delete(key)
    try {
      entry.connection.close()
      closed++
    } catch {
      // already gone — dropping the map entry is what matters
    }
  }
  return closed
}

/** Close every pooled store connection (test cleanup / host teardown). */
export function closeStoreConnections() {
  const entries = [...storeConnections.values()]
  storeConnections.clear()
  for (const entry of entries) {
    try {
      entry.connection.close()
    } catch {
      // already gone — the pool is cleared regardless
    }
  }
}

function tableColumnsForCopy(db: ChimeraDb, schema: "main" | "legacy_cg", table: string) {
  return (db.prepare(`PRAGMA ${schema}.table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name)
}

function seedAuditStoreFromLegacyDb(db: ChimeraDb, legacyPath: string) {
  db.prepare("ATTACH DATABASE ? AS legacy_cg").run(legacyPath)
  try {
    const legacyTables = new Set(
      (db.prepare("SELECT name FROM legacy_cg.sqlite_master WHERE type = 'table' AND name LIKE 'chimera_%'").all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    )
    const cutoffIso = new Date(Date.now() - DEFAULT_COMMITTED_EVIDENCE_RETENTION_DAYS * 86_400_000).toISOString()
    const activeObligationTextValue = legacyTables.has("chimera_audit_obligation")
      ? (
          db
            .prepare("SELECT evidence, payload_json FROM legacy_cg.chimera_audit_obligation WHERE status NOT IN ('resolved', 'ignored')")
            .all() as Array<{ evidence: string; payload_json: string }>
        )
          .map((row) => `${row.evidence}\n${row.payload_json}`)
          .join("\n")
      : ""

    const commonColumns = (table: string) => {
      if (!legacyTables.has(table)) return []
      const legacyCols = new Set(tableColumnsForCopy(db, "legacy_cg", table))
      return tableColumnsForCopy(db, "main", table).filter((col) => legacyCols.has(col))
    }

    const copyTable = (table: string, whereSql = "", params: unknown[] = []) => {
      const cols = commonColumns(table)
      if (cols.length === 0) return
      const colList = cols.join(", ")
      db.prepare(`INSERT OR IGNORE INTO main.${table} (${colList}) SELECT ${colList} FROM legacy_cg.${table}${whereSql ? ` WHERE ${whereSql}` : ""}`).run(
        ...params,
      )
    }

    db.transaction(() => {
      db.exec("PRAGMA defer_foreign_keys = ON")
      copyTable("chimera_commit_change_summary")

      if (legacyTables.has("chimera_audit_run")) {
        copyTable(
          "chimera_audit_run",
          legacyTables.has("chimera_audit_obligation")
            ? "created_at >= ? OR id IN (SELECT run_id FROM legacy_cg.chimera_audit_obligation WHERE run_id IS NOT NULL)"
            : "created_at >= ?",
          [cutoffIso],
        )
        if (activeObligationTextValue) {
          const oldAuditIDs = (
            db.prepare("SELECT id FROM legacy_cg.chimera_audit_run WHERE created_at < ?").all(cutoffIso) as Array<{ id: string }>
          )
            .map((row) => row.id)
            .filter((id) => activeObligationTextValue.includes(id))
          if (oldAuditIDs.length > 0) {
            copyTable("chimera_audit_run", `id IN (${oldAuditIDs.map(() => "?").join(", ")})`, oldAuditIDs)
          }
        }
      }

      if (legacyTables.has("chimera_audit_obligation")) {
        const cols = commonColumns("chimera_audit_obligation")
        if (cols.length > 0) {
          const colList = cols.join(", ")
          const selectCols = cols
            .map((col) => (col === "run_id" ? "CASE WHEN run_id IN (SELECT id FROM main.chimera_audit_run) THEN run_id ELSE NULL END AS run_id" : col))
            .join(", ")
          db.prepare(`INSERT OR IGNORE INTO main.chimera_audit_obligation (${colList}) SELECT ${selectCols} FROM legacy_cg.chimera_audit_obligation`).run()
        }
      }

      if (legacyTables.has("chimera_change_event")) {
        copyTable("chimera_change_event", "finished_at >= ?", [cutoffIso])
        if (activeObligationTextValue) {
          const oldEventIDs = new Set(
            (db.prepare("SELECT id FROM legacy_cg.chimera_change_event WHERE finished_at < ?").all(cutoffIso) as Array<{ id: string }>)
              .map((row) => row.id)
              .filter((id) => activeObligationTextValue.includes(id)),
          )
          if (legacyTables.has("chimera_change_fact")) {
            const orphanFactRows = db
              .prepare("SELECT id, event_id FROM legacy_cg.chimera_change_fact WHERE event_id NOT IN (SELECT id FROM main.chimera_change_event)")
              .all() as Array<{ id: string; event_id: string }>
            for (const row of orphanFactRows) {
              if (activeObligationTextValue.includes(row.id) || activeObligationTextValue.includes(row.event_id)) {
                oldEventIDs.add(row.event_id)
              }
            }
          }
          const protectedOldEventIDs = [...oldEventIDs]
          for (let i = 0; i < protectedOldEventIDs.length; i += 200) {
            const batch = protectedOldEventIDs.slice(i, i + 200)
            copyTable("chimera_change_event", `id IN (${batch.map(() => "?").join(", ")})`, batch)
          }
        }
      }

      copyTable("chimera_change_file", "event_id IN (SELECT id FROM main.chimera_change_event)")
      copyTable("chimera_change_fact", "event_id IN (SELECT id FROM main.chimera_change_event)")
      copyTable("chimera_semantic_snapshot", "event_id IN (SELECT id FROM main.chimera_change_event)")
      if (legacyTables.has("chimera_semantic_object") && legacyTables.has("chimera_semantic_snapshot_ref")) {
        copyTable(
          "chimera_semantic_object",
          "hash IN (SELECT object_hash FROM legacy_cg.chimera_semantic_snapshot_ref WHERE snapshot_id IN (SELECT id FROM main.chimera_semantic_snapshot))",
        )
        copyTable(
          "chimera_semantic_snapshot_ref",
          "snapshot_id IN (SELECT id FROM main.chimera_semantic_snapshot) AND object_hash IN (SELECT hash FROM main.chimera_semantic_object)",
        )
      }

      if (legacyTables.has("chimera_predesign_run")) {
        copyTable("chimera_predesign_run", "created_at >= ?", [cutoffIso])
        if (activeObligationTextValue) {
          const oldIDs = (
            db.prepare("SELECT id FROM legacy_cg.chimera_predesign_run WHERE created_at < ?").all(cutoffIso) as Array<{ id: string }>
          )
            .map((row) => row.id)
            .filter((id) => activeObligationTextValue.includes(id))
          if (oldIDs.length > 0) {
            copyTable("chimera_predesign_run", `id IN (${oldIDs.map(() => "?").join(", ")})`, oldIDs)
          }
        }
      }

      if (legacyTables.has("chimera_oracle_result")) {
        copyTable("chimera_oracle_result", "finished_at >= ?", [cutoffIso])
        if (activeObligationTextValue) {
          const oldIDs = (
            db.prepare("SELECT id FROM legacy_cg.chimera_oracle_result WHERE finished_at < ?").all(cutoffIso) as Array<{ id: string }>
          )
            .map((row) => row.id)
            .filter((id) => activeObligationTextValue.includes(id))
          if (oldIDs.length > 0) {
            copyTable("chimera_oracle_result", `id IN (${oldIDs.map(() => "?").join(", ")})`, oldIDs)
          }
        }
      }

      copyTable("chimera_edit_intent_claim", "status = 'active'")
      copyTable("chimera_edit_intent_waiter", "status IN ('waiting', 'woken')")
      copyTable("chimera_process_registry", "status = 'running'")
    })()
  } finally {
    try {
      db.exec("DETACH DATABASE legacy_cg")
    } catch {
      // ignore detach errors
    }
  }
}

/**
 * Lazily create `.chimera/audit_1.db` (separate from `.chimera/codegraph.db`)
 * with `PRAGMA auto_vacuum = INCREMENTAL` and Copy-Live seeding from any legacy
 * combined `codegraph.db`. Read paths never call this; uninitialized projects
 * without `ensureStore` create zero files.
 */
async function resolveWritableAuditStorePath(
  projectRoot: string,
  options: { ensureStore?: boolean } = {},
): Promise<string | undefined> {
  const auditPath = auditDatabasePath(projectRoot)
  if (await Bun.file(auditPath).exists()) return auditPath
  const legacyPath = legacyGraphDatabasePath(projectRoot)
  const hasLegacyGraphDb = await Bun.file(legacyPath).exists()
  if (!hasLegacyGraphDb && !options.ensureStore) return undefined

  const tmpPath = `${auditPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  let conn: DatabaseConnection | undefined
  try {
    fs.mkdirSync(path.dirname(auditPath), { recursive: true })
    conn = DatabaseConnection.initializeStoreOnly(tmpPath, { storageExtensions: [CHIMERA_STORAGE_EXTENSION] })
    const db = conn.getDb()
    db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE; PRAGMA auto_vacuum = INCREMENTAL; VACUUM;")
    if (hasLegacyGraphDb && hasLegacyOverlayTables(legacyPath)) {
      seedAuditStoreFromLegacyDb(db, legacyPath)
    }
    conn.close()
    conn = undefined
    if (fs.existsSync(auditPath)) {
      fs.rmSync(tmpPath, { force: true })
    } else {
      fs.renameSync(tmpPath, auditPath)
    }
    releaseStoreConnection(legacyPath, true)
    return auditPath
  } catch {
    try {
      conn?.close()
    } catch {
      // ignore close errors during cleanup
    }
    fs.rmSync(tmpPath, { force: true })
    fs.rmSync(`${tmpPath}-wal`, { force: true })
    fs.rmSync(`${tmpPath}-shm`, { force: true })
    return (await Bun.file(auditPath).exists()) ? auditPath : undefined
  }
}

async function withDb<T>(projectRoot: string, fn: (db: ChimeraDb, dbPath: string) => T, options: { ensureStore?: boolean } = {}) {
  const dbPath = await resolveWritableAuditStorePath(projectRoot, options)
  if (!dbPath) return undefined
  try {
    const connection = acquireStoreConnection(dbPath, false)
    return fn(connection.getDb(), dbPath)
  } catch {
    // Evict on any error so a poisoned connection (corrupt image, external
    // close, broken file handle) never sticks and silently degrades every
    // later call to undefined; the next call reopens fresh. fn-level
    // business errors land here too — rare on this surface, and one reopen
    // is cheaper than a stuck entry.
    releaseStoreConnection(dbPath, false)
    return undefined
  }
}

// (F2) Bounded retry for transient write-lock contention. Every store write
// runs inside ONE transaction (withWriteDb), so a SQLITE_BUSY/SQLITE_LOCKED
// failure rolls the whole unit back before the helper retries: replaying the
// callback can never double-apply a partially committed write. The connection
// already sets `busy_timeout = 5000` (graph/db configureConnection), so this
// budget only covers a writer that outlasts that window: at most 3 retries
// with 50/150/400ms backoff (~600ms of sleep). Anything that is not BUSY/LOCKED
// keeps the previous behavior exactly — evict the connection and let the
// caller's JSONL fallback take over.
const STORE_BUSY_RETRY_DELAYS_MS = [50, 150, 400] as const

function isStoreBusyError(error: unknown) {
  const record = error && typeof error === "object" ? (error as { code?: unknown; errno?: unknown; message?: unknown }) : undefined
  if (typeof record?.code === "string" && /SQLITE_(BUSY|LOCKED)/.test(record.code)) return true
  // SQLITE_BUSY = 5, SQLITE_LOCKED = 6; extended codes share the low byte.
  if (typeof record?.errno === "number" && [5, 6].includes(record.errno & 0xff)) return true
  const message = error instanceof Error ? error.message : typeof record?.message === "string" ? record.message : ""
  return /SQLITE_(BUSY|LOCKED)|database (table )?is locked/i.test(message)
}

function sleepMacrotask(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

/**
 * Transactional write helper for the store surface. `fn` is executed inside one
 * adapter transaction per attempt; the adapter rolls back on any throw, so a
 * retried attempt starts from a clean, uncommitted state. Only BUSY/LOCKED is
 * retried (bounded); every other error keeps the historical `withDb` fallback
 * of evicting the pooled connection and returning undefined.
 */
async function withWriteDb<T>(
  projectRoot: string,
  fn: (db: ChimeraDb, dbPath: string) => T,
  options: { ensureStore?: boolean } = {},
) {
  const dbPath = await resolveWritableAuditStorePath(projectRoot, options)
  if (!dbPath) return undefined
  for (let attempt = 0; ; attempt++) {
    let db: ChimeraDb
    try {
      db = acquireStoreConnection(dbPath, false).getDb()
    } catch {
      releaseStoreConnection(dbPath, false)
      return undefined
    }
    try {
      return db.transaction(() => fn(db, dbPath))()
    } catch (error) {
      const delay = STORE_BUSY_RETRY_DELAYS_MS[attempt]
      if (delay !== undefined && isStoreBusyError(error)) {
        await sleepMacrotask(delay)
        continue
      }
      releaseStoreConnection(dbPath, false)
      return undefined
    }
  }
}

async function withReadOnlyDb<T>(projectRoot: string, fn: (db: ChimeraDb, dbPath: string) => T) {
  const auditPath = auditDatabasePath(projectRoot)
  if (await Bun.file(auditPath).exists()) {
    try {
      const connection = acquireStoreConnection(auditPath, true)
      return fn(connection.getDb(), auditPath)
    } catch {
      releaseStoreConnection(auditPath, true)
      return undefined
    }
  }
  const legacyPath = legacyGraphDatabasePath(projectRoot)
  if ((await Bun.file(legacyPath).exists()) && hasLegacyOverlayTables(legacyPath)) {
    try {
      const connection = acquireStoreConnection(legacyPath, true, { skipExtensions: true })
      return fn(connection.getDb(), legacyPath)
    } catch {
      releaseStoreConnection(legacyPath, true)
      return undefined
    }
  }
  return undefined
}

async function readJsonl<T>(file: string) {
  if (!(await Bun.file(file).exists())) return [] as T[]
  const text = await Bun.file(file).text()
  if (!text.trim()) return [] as T[]
  return text
    .trim()
    .split("\n")
    .flatMap((line) => parseJson<T>(line))
}


async function readRecentJsonl<T>(file: string, limit: number) {
  if (!(await Bun.file(file).exists())) return [] as T[]
  const size = (await stat(file)).size
  if (size === 0) return [] as T[]
  const start = Math.max(0, size - MAX_RECENT_JSONL_BYTES)
  const text = await Bun.file(file).slice(start, size).text()
  const lines = text.trim().split("\n").filter(Boolean)
  return (start === 0 ? lines : lines.slice(1)).slice(-limit).flatMap((line) => parseJson<T>(line))
}

async function readJson<T>(file: string, fallback: T) {
  if (!(await Bun.file(file).exists())) return fallback
  try {
    return (await Bun.file(file).json()) as T
  } catch {
    return fallback
  }
}

async function appendJsonl<T>(file: string, record: T) {
  await mkdir(path.dirname(file), { recursive: true })
  await appendFile(file, `${safeJson(record)}\n`, "utf8")
}

function emptySnapshotSide(): SemanticSnapshotSideRecord {
  return { refs: new Map() }
}

function semanticEventSnapshots() {
  return { before: emptySnapshotSide(), after: emptySnapshotSide() }
}

function appendSemanticRef(side: SemanticSnapshotSideRecord, object: SemanticObjectRecord, role: SemanticSnapshotRole) {
  const key = `${object.hash}:${role}`
  if (side.refs.has(key)) return
  side.refs.set(key, { objectHash: object.hash, role, rank: side.refs.size })
}

function unique(items: string[]) {
  return [...new Set(items)]
}

// (T0-2) Per-connection prepared-statement cache for the semantic-snapshot
// write loops, which used to prepare the same INSERT once per object/per
// ref row. Keys are code-literal SQL (a bounded set), never user data, so
// the cache cannot grow unboundedly; the WeakMap ties cache lifetime to
// the connection object, and pooled connections reuse their statements
// across calls.
const preparedStatements = new WeakMap<ChimeraDb, Map<string, ReturnType<typeof prepareOn>>>()

function prepareOn(db: ChimeraDb, sql: string) {
  return db.prepare(sql)
}

function cachedPrepare(db: ChimeraDb, sql: string) {
  const cache = preparedStatements.get(db) ?? new Map<string, ReturnType<typeof prepareOn>>()
  preparedStatements.set(db, cache)
  const statement = cache.get(sql) ?? prepareOn(db, sql)
  cache.set(sql, statement)
  return statement
}

function writeSemanticObject(db: ChimeraDb, object: SemanticObjectRecord, createdAt: string) {
  cachedPrepare(db, `
    INSERT OR IGNORE INTO chimera_semantic_object (
      hash,
      kind,
      codegraph_id,
      file_path,
      payload_json,
      hash_version,
      created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    object.hash,
    object.kind,
    object.codegraphID ?? null,
    object.filePath ?? null,
    stableJson(object.payload),
    "chimera-object:v1",
    createdAt,
  )
}

function writeSemanticSnapshot(input: {
  db: ChimeraDb
  eventID: string
  side: SemanticSnapshotSide
  graphRevision?: string
  snapshot: SemanticSnapshotSideRecord
  createdAt: string
}) {
  const refs = [...input.snapshot.refs.values()]
  if (refs.length === 0) return undefined
  const rootHash = semanticSnapshotRootHash(refs)
  const id = semanticSnapshotID(input.eventID, input.side, rootHash)
  cachedPrepare(input.db, `
    INSERT OR REPLACE INTO chimera_semantic_snapshot (
      id,
      event_id,
      side,
      file_snapshot,
      graph_revision,
      root_hash,
      hash_version,
      parent_snapshot_id,
      previous_snapshot_id,
      created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.eventID,
    input.side,
    `codegraph:${input.graphRevision ?? "unknown"}`,
    input.graphRevision ?? "unknown",
    rootHash,
    "chimera-tree:v1",
    null,
    null,
    input.createdAt,
  )
  cachedPrepare(input.db, "DELETE FROM chimera_semantic_snapshot_ref WHERE snapshot_id = ?").run(id)
  for (const ref of refs) {
    cachedPrepare(input.db, `
      INSERT INTO chimera_semantic_snapshot_ref (
        snapshot_id,
        object_hash,
        role,
        rank,
        created_at
      ) VALUES (?, ?, ?, ?, ?)
    `).run(id, ref.objectHash, ref.role, ref.rank ?? null, input.createdAt)
  }
  input.snapshot.id = id
  return id
}

function enrichFactsWithSemanticSnapshots(db: ChimeraDb, facts: ChangeFact[]) {
  if (facts.length === 0) return facts
  const objects = new Map<string, SemanticObjectRecord>()
  const events = new Map<string, ReturnType<typeof semanticEventSnapshots>>()
  const refsByFact = new Map<string, {
    beforeObjectHashes: string[]
    afterObjectHashes: string[]
    beforeRelationHashes: string[]
    afterRelationHashes: string[]
  }>()

  const eventFor = (eventID: string) => {
    const existing = events.get(eventID)
    if (existing) return existing
    const next = semanticEventSnapshots()
    events.set(eventID, next)
    return next
  }
  const addObject = (input: FrozenSemanticObject | FrozenRelation, side: SemanticSnapshotSideRecord, role: SemanticSnapshotRole) => {
    const object = semanticObject(input)
    objects.set(object.hash, object)
    appendSemanticRef(side, object, role)
    return object.hash
  }

  for (const fact of facts) {
    const event = eventFor(fact.eventID)
    const beforeObjectHashes: string[] = []
    const afterObjectHashes: string[] = []
    const beforeRelationHashes: string[] = []
    const afterRelationHashes: string[] = []
    const removedRelationHashes = new Set((fact.evidence.relationDelta?.removedRelations ?? []).map((relation) => semanticObject(relation).hash))
    const addedRelationHashes = new Set((fact.evidence.relationDelta?.addedRelations ?? []).map((relation) => semanticObject(relation).hash))

    if (fact.evidence.beforeNode) beforeObjectHashes.push(addObject(fact.evidence.beforeNode, event.before, "touched"))
    if (fact.evidence.afterNode) afterObjectHashes.push(addObject(fact.evidence.afterNode, event.after, "touched"))
    for (const relation of fact.evidence.relationDelta?.beforeRelations ?? []) {
      const hash = addObject(relation, event.before, removedRelationHashes.has(semanticObject(relation).hash) ? "deleted" : "neighbor")
      beforeObjectHashes.push(hash)
      beforeRelationHashes.push(hash)
    }
    for (const relation of fact.evidence.relationDelta?.afterRelations ?? []) {
      const hash = addObject(relation, event.after, addedRelationHashes.has(semanticObject(relation).hash) ? "created" : "neighbor")
      afterObjectHashes.push(hash)
      afterRelationHashes.push(hash)
    }
    refsByFact.set(fact.id, {
      beforeObjectHashes: unique(beforeObjectHashes),
      afterObjectHashes: unique(afterObjectHashes),
      beforeRelationHashes: unique(beforeRelationHashes),
      afterRelationHashes: unique(afterRelationHashes),
    })
  }

  const createdAt = facts[0]?.createdAt ?? new Date().toISOString()
  for (const object of objects.values()) writeSemanticObject(db, object, createdAt)
  for (const [eventID, snapshots] of events) {
    const fact = facts.find((item) => item.eventID === eventID)
    writeSemanticSnapshot({ db, eventID, side: "before", graphRevision: fact?.evidence.graph.beforeRevision, snapshot: snapshots.before, createdAt })
    writeSemanticSnapshot({ db, eventID, side: "after", graphRevision: fact?.evidence.graph.afterRevision, snapshot: snapshots.after, createdAt })
  }

  return facts.map((fact) => {
    const snapshots = events.get(fact.eventID)
    const refs = refsByFact.get(fact.id)
    if (!snapshots || !refs) return fact
    return {
      ...fact,
      evidence: {
        ...fact.evidence,
        semanticSnapshots: {
          version: 1 as const,
          source: "chimera_semantic_snapshot" as const,
          beforeSnapshotID: snapshots.before.id,
          afterSnapshotID: snapshots.after.id,
          beforeObjectHashes: refs.beforeObjectHashes,
          afterObjectHashes: refs.afterObjectHashes,
          beforeRelationHashes: refs.beforeRelationHashes,
          afterRelationHashes: refs.afterRelationHashes,
        },
        signals: unique([...fact.evidence.signals, "semantic_snapshot_refs"]),
      },
    }
  })
}

function readSemanticRelations(db: ChimeraDb, hashes: string[] | undefined) {
  return unique(hashes ?? []).flatMap((hash) => {
    const row = cachedPrepare(db, "SELECT payload_json FROM chimera_semantic_object WHERE hash = ? AND kind = 'relation'").get(hash) as SemanticObjectRow | undefined
    return row ? parseJson<FrozenRelation>(row.payload_json) : []
  })
}

// beforeObjectHashes/afterObjectHashes list the touched node first, then every
// relation of that side. Relations are stored with kind 'relation', so the
// only node/file object in the list is the touched before/after node.
function readSemanticNode(db: ChimeraDb, hashes: string[] | undefined) {
  return unique(hashes ?? []).flatMap((hash) => {
    const row = cachedPrepare(db, "SELECT payload_json FROM chimera_semantic_object WHERE hash = ? AND kind IN ('node', 'file')").get(hash) as SemanticObjectRow | undefined
    return row ? parseJson<FrozenSemanticObject>(row.payload_json) : []
  })[0]
}

function withReplayLifecycle(fact: ChangeFact, input: NonNullable<ChangeFact["evidence"]["replayLifecycle"]>): ChangeFact {
  return {
    ...fact,
    evidence: {
      ...fact.evidence,
      replayLifecycle: input,
      signals: unique([...fact.evidence.signals, `replay_lifecycle:${input.status}`]),
    },
  }
}

function hydrateFactFromSemanticSnapshots(db: ChimeraDb, fact: ChangeFact): ChangeFact {
  const refs = fact.evidence.semanticSnapshots
  if (!refs) {
    if (!fact.evidence.relationDelta) return fact
    return withReplayLifecycle(fact, {
      version: 1,
      status: "replayable",
      reason: "legacy embedded relation evidence remains replayable without semantic snapshot refs",
      sourceRevision: fact.evidence.graph.beforeRevision ?? fact.evidence.graph.afterRevision,
    })
  }
  const beforeNode = readSemanticNode(db, refs.beforeObjectHashes)
  const afterNode = readSemanticNode(db, refs.afterObjectHashes)
  const hydratedNodes = beforeNode || afterNode
    ? {
        ...fact,
        evidence: {
          ...fact.evidence,
          beforeNode: beforeNode ?? fact.evidence.beforeNode,
          afterNode: afterNode ?? fact.evidence.afterNode,
        },
      }
    : fact
  const expectedRelations = (refs.beforeRelationHashes?.length ?? 0) + (refs.afterRelationHashes?.length ?? 0)
  if (expectedRelations === 0) return hydratedNodes
  const beforeRelations = readSemanticRelations(db, refs.beforeRelationHashes)
  const afterRelations = readSemanticRelations(db, refs.afterRelationHashes)
  const foundRelations = beforeRelations.length + afterRelations.length
  if (foundRelations !== expectedRelations) {
    return withReplayLifecycle(hydratedNodes, {
      version: 1,
      status: "missing_snapshot_refs",
      reason: "semantic snapshot relation refs could not all be resolved from chimera_semantic_object",
      sourceRevision: hydratedNodes.evidence.graph.beforeRevision ?? hydratedNodes.evidence.graph.afterRevision,
      expectedRefs: expectedRelations,
      foundRefs: foundRelations,
    })
  }
  return {
    ...hydratedNodes,
    evidence: {
      ...hydratedNodes.evidence,
      relationDelta: diffRelations(beforeRelations, afterRelations),
      replayLifecycle: {
        version: 1 as const,
        status: "replayable" as const,
        reason: "relation delta hydrated from semantic snapshot refs",
        sourceRevision: hydratedNodes.evidence.graph.beforeRevision ?? hydratedNodes.evidence.graph.afterRevision,
        expectedRefs: expectedRelations,
        foundRefs: foundRelations,
      },
      signals: unique(["semantic_snapshot_refs", "semantic_snapshot_refs_hydrated", "replay_lifecycle:replayable", ...hydratedNodes.evidence.signals]),
    },
  }
}

export async function readLegacyProvenanceRecords(file: string) {
  return readJsonl<ToolMutationRecord>(file)
}

function normalizeProvenanceRecord(record: ToolMutationRecord): ToolMutationRecord {
  const origin = record.origin ?? "tool"
  const provenanceStrength = record.provenanceStrength ?? (origin === "tool" ? "strong" : "weak")
  const actor = record.actor ?? (origin === "tool" ? {
    sessionID: record.tool.sessionID,
    messageID: record.tool.messageID,
    callID: record.tool.callID,
    agent: record.tool.agent,
  } : undefined)
  const observer = record.observer ?? (origin === "tool" ? undefined : {
    id: "codegraph.watch",
    agent: record.tool.agent,
  })
  return {
    ...record,
    origin,
    provenanceStrength,
    ...(actor ? { actor } : {}),
    ...(observer ? { observer } : {}),
  }
}

function changedStatus(record: ToolMutationRecord, graphPath: string | undefined) {
  if (!graphPath) return undefined
  return record.graph.sync.changedFiles?.find((file) => file.path === graphPath)?.status
}

function writeProvenanceRecordToDb(db: ChimeraDb, input: ToolMutationRecord, migratedFrom?: string) {
  const record = normalizeProvenanceRecord(input)
  db.transaction(() => {
    cachedPrepare(db, `
      INSERT OR REPLACE INTO chimera_change_event (
        id,
        origin,
        provenance_strength,
        tool_id,
        status,
        project_root,
        worktree,
        directory,
        started_at,
        finished_at,
        before_revision,
        after_revision,
        actor_session_id,
        actor_message_id,
        actor_call_id,
        actor_agent,
        observer_id,
        observer_session_id,
        observer_agent,
        metadata_json,
        payload_json,
        migrated_from,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id,
      record.origin ?? "tool",
      record.provenanceStrength ?? "strong",
      record.tool.id,
      record.status,
      record.project.root,
      record.project.worktree,
      record.project.directory,
      record.startedAt,
      record.finishedAt,
      record.graph.before.revision,
      record.graph.after.revision,
      record.actor?.sessionID ?? null,
      record.actor?.messageID ?? null,
      record.actor?.callID ?? null,
      record.actor?.agent ?? null,
      record.observer?.id ?? null,
      record.observer?.sessionID ?? null,
      record.observer?.agent ?? null,
      record.metadata ? safeJson(record.metadata) : null,
      safeJson(record),
      migratedFrom ?? null,
      Date.now(),
    )
    cachedPrepare(db, "DELETE FROM chimera_change_file WHERE event_id = ?").run(record.id)
    record.files.forEach((file, index) => {
      cachedPrepare(db, `
        INSERT INTO chimera_change_file (
          event_id,
          file_index,
          absolute_path,
          graph_path,
          inside_graph,
          status
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        record.id,
        index,
        file.absolutePath,
        file.graphPath ?? null,
        file.insideGraph ? 1 : 0,
        changedStatus(record, file.graphPath) ?? null,
      )
    })
  })()
}

export async function appendProvenanceRecord(projectRoot: string, artifact: string, record: ToolMutationRecord) {
  const wrote = await withWriteDb(projectRoot, (db) => {
    writeProvenanceRecordToDb(db, record)
    return true
  })
  if (wrote) return
  await appendJsonl(artifact, normalizeProvenanceRecord(record))
}

// Read paths are pure: legacy JSONL records are no longer backfilled into the
// store on read (that INSERT made every prompt-context render a write). The
// JSONL artifact remains the fallback when the store is unavailable;
// DB-backed rows are authoritative once the store exists.
export async function readProvenanceRecords(projectRoot: string, artifact: string): Promise<ToolMutationRecord[]> {
  const records = await withDb(projectRoot, (db) =>
    (db.prepare("SELECT payload_json FROM chimera_change_event ORDER BY finished_at ASC, id ASC").all() as PayloadRow[])
      .flatMap((row) => parseJson<ToolMutationRecord>(row.payload_json))
      .map(normalizeProvenanceRecord),
  )
  if (records) return records
  return (await readLegacyProvenanceRecords(artifact)).map(normalizeProvenanceRecord)
}

export async function readRecentProvenanceRecords(
  projectRoot: string,
  artifact: string,
  options: { sessionID?: string; finishedBefore?: string; limit?: number } = {},
): Promise<ToolMutationRecord[]> {
  const limit = Math.max(1, Math.min(1000, Math.floor(options.limit ?? 20)))
  const records = await withDb(projectRoot, (db) => {
    const clauses: string[] = []
    const params: unknown[] = []
    if (options.sessionID) {
      clauses.push("(actor_session_id = ? OR json_extract(payload_json, '$.tool.sessionID') = ?)")
      params.push(options.sessionID, options.sessionID)
    }
    if (options.finishedBefore) {
      clauses.push("finished_at <= ?")
      params.push(options.finishedBefore)
    }
    const rows = db.prepare(`
      SELECT payload_json
      FROM chimera_change_event
      ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY finished_at DESC, id DESC
      LIMIT ?
    `).all(...params, limit) as PayloadRow[]
    return rows.toReversed().flatMap((row) => parseJson<ToolMutationRecord>(row.payload_json)).map(normalizeProvenanceRecord)
  })
  if (records) return records
  return (await readRecentJsonl<ToolMutationRecord>(artifact, limit))
    .map(normalizeProvenanceRecord)
    .filter((record) => !options.sessionID || (record.actor?.sessionID ?? record.tool.sessionID) === options.sessionID)
    .filter((record) => !options.finishedBefore || record.finishedAt <= options.finishedBefore)
    .slice(-limit)
}

export async function provenanceRecordCount(projectRoot: string, artifact: string) {
  const legacy = (await readLegacyProvenanceRecords(artifact)).map(normalizeProvenanceRecord)
  const count = await withWriteDb(projectRoot, (db) => {
    for (const record of legacy) writeProvenanceRecordToDb(db, record, artifact)
    const row = db.prepare("SELECT COUNT(*) AS count FROM chimera_change_event").get() as CountRow | undefined
    return row?.count ?? 0
  })
  return count ?? legacy.length
}

/**
 * Read-only variant of provenanceRecordCount for cross-project queries: never
 * opens the store read-write and never backfills legacy records into the db.
 * Falls back to the legacy record count when the db is unavailable.
 */
export async function provenanceRecordCountReadOnly(projectRoot: string, artifact: string) {
  const legacy = (await readLegacyProvenanceRecords(artifact)).map(normalizeProvenanceRecord)
  const count = await withReadOnlyDb(projectRoot, (db) => {
    const row = db.prepare("SELECT COUNT(*) AS count FROM chimera_change_event").get() as CountRow | undefined
    return row?.count ?? 0
  })
  return count ?? legacy.length
}

export async function writeChangeFacts(projectRoot: string, facts: ChangeFact[]) {
  if (facts.length === 0) return
  await withWriteDb(projectRoot, (db) => {
    const eventIDs = [...new Set(facts.map((fact) => fact.eventID))]
    db.transaction(() => {
      for (const eventID of eventIDs) db.prepare("DELETE FROM chimera_change_fact WHERE event_id = ?").run(eventID)
      const enrichedFacts = enrichFactsWithSemanticSnapshots(db, facts)
      for (const fact of enrichedFacts) {
        db.prepare(`
          INSERT OR REPLACE INTO chimera_change_fact (
            id,
            event_id,
            file_path,
            old_path,
            node_id,
            node_key,
            change_kind,
            subject_kind,
            confidence,
            evidence_json,
            payload_json,
            created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          fact.id,
          fact.eventID,
          fact.filePath,
          fact.oldPath ?? null,
          fact.nodeID ?? null,
          fact.nodeKey ?? null,
          fact.changeKind,
          fact.subjectKind,
          fact.confidence,
          safeJson(compactEvidenceForStorage(fact.evidence)),
          safeJson(compactFactPayload(fact)),
          fact.createdAt,
        )
      }
    })()
    return true
  })
}

function readChangeFactsFromDb(db: ChimeraDb, eventIDs?: string[]) {
  const ids = eventIDs ? unique(eventIDs).filter(Boolean) : undefined
  if (ids && ids.length === 0) return [] as ChangeFact[]
  const rows = (ids
    ? db.prepare(`
        SELECT evidence_json, payload_json
        FROM chimera_change_fact
        WHERE event_id IN (${ids.map(() => "?").join(", ")})
        ORDER BY created_at ASC, id ASC
      `).all(...ids)
    : db.prepare(`
        SELECT evidence_json, payload_json
        FROM chimera_change_fact
        ORDER BY created_at ASC, id ASC
      `).all()) as Array<Pick<ChangeFactRow, "evidence_json" | "payload_json">>
  return rows.flatMap((row) => {
    const fact = factFromStorageRow(db, row)
    return fact ? [fact] : []
  })
}

export async function readChangeFacts(projectRoot: string, eventIDs?: string[]) {
  const facts = await withDb(projectRoot, (db) => readChangeFactsFromDb(db, eventIDs))
  return facts ?? []
}

const MAX_AUDIT_DIFF_BYTES = 64 * 1024
const AUDIT_DIFF_KEYS = new Set(["git_diff", "gitDiff", "diff"])

function diffStat(patch: string) {
  const lines = patch.split("\n")
  return {
    files: Math.max(1, lines.filter((line) => line.startsWith("diff --git ")).length),
    insertions: lines.filter((line) => line.startsWith("+") && !line.startsWith("+++")).length,
    deletions: lines.filter((line) => line.startsWith("-") && !line.startsWith("---")).length,
  }
}

/**
 * Audit rows are replay evidence, not a diff archive: an oversized diff is
 * replaced with its stat so one huge patch cannot dominate payload_json.
 */
function compactAuditPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactAuditPayload)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => {
    if (AUDIT_DIFF_KEYS.has(key) && typeof item === "string" && item.length > MAX_AUDIT_DIFF_BYTES)
      return [key, { omitted: true, bytes: item.length, ...diffStat(item) }]
    return [key, compactAuditPayload(item)]
  }))
}

export async function recordAuditRun(projectRoot: string, input: AuditRunInput) {
  const createdAt = new Date().toISOString()
  const payload = safeJson(compactAuditPayload(input.payload))
  // Identity fields are part of the hash input: same-millisecond records with a
  // colliding id would silently REPLACE each other (audit rows lost under
  // concurrent multi-session waves).
  const id = `audit_${createHash("sha256").update(`${createdAt}:${input.source}:${input.provenanceID ?? ""}:${payload}`).digest("hex").slice(0, 16)}`
  await withWriteDb(projectRoot, (db) => {
    db.prepare(`
      INSERT OR REPLACE INTO chimera_audit_run (
        id,
        source,
        provenance_id,
        changed_files_json,
        snapshot_revision,
        seed_nodes_json,
        obligations_json,
        payload_json,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.source,
      input.provenanceID ?? null,
      safeJson(input.changedFiles),
      input.snapshotRevision,
      safeJson(input.seedNodes),
      safeJson(input.obligations),
      payload,
      createdAt,
    )
    return true
  })
  return id
}

export async function readAuditRuns(projectRoot: string, options: { provenanceID?: string; limit?: number } = {}) {
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)))
  const records = await withDb(projectRoot, (db) => {
    const rows = options.provenanceID
      ? db.prepare(`
          SELECT id, source, provenance_id, changed_files_json, snapshot_revision, seed_nodes_json, obligations_json, payload_json, created_at
          FROM chimera_audit_run
          WHERE provenance_id = ?
          ORDER BY created_at DESC, id DESC
          LIMIT ?
        `).all(options.provenanceID, limit)
      : db.prepare(`
          SELECT id, source, provenance_id, changed_files_json, snapshot_revision, seed_nodes_json, obligations_json, payload_json, created_at
          FROM chimera_audit_run
          ORDER BY created_at DESC, id DESC
          LIMIT ?
        `).all(limit)
    return (rows as AuditRunRow[]).map(auditRunRecord)
  })
  return records ?? []
}

export async function readAuditRunReadonly(projectRoot: string, auditID: string) {
  return withReadOnlyDb(projectRoot, (db) => {
    const row = db.prepare(`
      SELECT id, source, provenance_id, changed_files_json, snapshot_revision, seed_nodes_json, obligations_json, payload_json, created_at
      FROM chimera_audit_run
      WHERE id = ?
    `).get(auditID) as AuditRunRow | undefined
    return row ? auditRunRecord(row) : undefined
  })
}

export async function recordPredesignRun(projectRoot: string, artifact: string, input: PredesignRunInput) {
  const createdAt = new Date().toISOString()
  const inputPayload = safeJson(input.payload)
  const record: PredesignRunRecord = {
    schemaVersion: 1,
    // sessionID is part of the hash input: two sessions recording in the same
    // millisecond with equal payloads must not collide into one id, or INSERT OR
    // REPLACE silently drops the earlier session's predesign evidence.
    id: `predesign_${createHash("sha256").update(`${createdAt}:${input.sessionID}:${inputPayload}`).digest("hex").slice(0, 16)}`,
    ...input,
    createdAt,
  }
  const payload = safeJson(record)
  const wrote = await withWriteDb(projectRoot, (db) => {
    db.prepare(`
      INSERT OR REPLACE INTO chimera_predesign_run (
        id,
        session_id,
        message_id,
        call_id,
        agent,
        intent,
        files_json,
        seed_nodes_json,
        impacted_nodes_json,
        file_dependents_json,
        evidence_json,
        snapshot_revision,
        payload_json,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id,
      record.sessionID,
      record.messageID,
      record.callID ?? null,
      record.agent,
      record.intent,
      safeJson(record.files),
      safeJson(record.seedNodes),
      safeJson(record.impactedNodes),
      safeJson(record.fileDependents),
      safeJson(record.evidence),
      record.snapshotRevision,
      payload,
      record.createdAt,
    )
    return true
  }, { ensureStore: true })
  if (!wrote) await appendJsonl(artifact, record)
  return record
}

export async function readPredesignRuns(projectRoot: string, artifact: string, options: { sessionID?: string; limit?: number } = {}) {
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)))
  // Pure read: legacy JSONL rows are no longer INSERTed here (backfill made
  // every propagation-probe/prompt read a write). DB rows win; JSONL is only
  // the fallback when the store is unavailable.
  const records = await withDb(projectRoot, (db) => {
    const rows = options.sessionID
      ? db.prepare("SELECT payload_json FROM chimera_predesign_run WHERE session_id = ? ORDER BY created_at DESC, id DESC LIMIT ?").all(options.sessionID, limit)
      : db.prepare("SELECT payload_json FROM chimera_predesign_run ORDER BY created_at DESC, id DESC LIMIT ?").all(limit)
    return (rows as PayloadRow[]).flatMap((row) => parseJson<PredesignRunRecord>(row.payload_json))
  })
  if (records) return records
  return (await readJsonl<PredesignRunRecord>(artifact))
    .filter((record) => !options.sessionID || record.sessionID === options.sessionID)
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
    .slice(0, limit)
}

export async function readPredesignRunReadonly(projectRoot: string, artifact: string, predesignID: string) {
  const record = await withReadOnlyDb(projectRoot, (db) => {
    const row = db.prepare("SELECT payload_json FROM chimera_predesign_run WHERE id = ?").get(predesignID) as PayloadRow | undefined
    return row ? parseJson<PredesignRunRecord>(row.payload_json)[0] : undefined
  })
  if (record) return record
  return (await readJsonl<PredesignRunRecord>(artifact)).find((item) => item.id === predesignID)
}

type EditIntentClaimRow = {
  id: string
  session_id: string
  message_id: string | null
  call_id: string | null
  agent: string
  file_path: string
  intent: string
  snapshot_revision: string | null
  status: string
  release_reason: string | null
  created_at: string
  released_at: string | null
  expires_at: string
}

type EditIntentWaiterRow = {
  session_id: string
  file_path: string
  blocker_session_id: string
  status: string
  reason: string | null
  host_pid: number | null
  host_boot_id: string | null
  woken_at: string | null
  created_at: string
  updated_at: string
}

function claimFilePath(file: string) {
  return file.replaceAll("\\", "/")
}

function editIntentClaimStatus(status: string): EditIntentClaimStatus {
  if (status === "released" || status === "expired") return status
  return "active"
}

function editIntentWaiterStatus(status: string): EditIntentWaiterStatus {
  if (status === "woken" || status === "cancelled") return status
  return "waiting"
}

function editIntentClaimRecord(row: EditIntentClaimRow): EditIntentClaimRecord {
  return {
    schemaVersion: 1,
    id: row.id,
    sessionID: row.session_id,
    ...(row.message_id ? { messageID: row.message_id } : {}),
    ...(row.call_id ? { callID: row.call_id } : {}),
    agent: row.agent,
    filePath: row.file_path,
    intent: row.intent,
    ...(row.snapshot_revision ? { snapshotRevision: row.snapshot_revision } : {}),
    status: editIntentClaimStatus(row.status),
    ...(row.release_reason ? { releaseReason: row.release_reason as EditIntentClaimReleaseReason } : {}),
    createdAt: row.created_at,
    ...(row.released_at ? { releasedAt: row.released_at } : {}),
    expiresAt: row.expires_at,
  }
}

function editIntentWaiterRecord(row: EditIntentWaiterRow): EditIntentWaiterRecord {
  return {
    schemaVersion: 1,
    sessionID: row.session_id,
    filePath: row.file_path,
    blockerSessionID: row.blocker_session_id,
    status: editIntentWaiterStatus(row.status),
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.host_pid ? { hostPID: row.host_pid } : {}),
    ...(row.host_boot_id ? { hostBootID: row.host_boot_id } : {}),
    ...(row.woken_at ? { wokenAt: row.woken_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

// Lazy TTL enforcement: claims past their crash-fallback lifetime flip to
// expired on any writable read so stale holders (crashed sessions/processes)
// stop blocking edits without a background sweeper.
function expireStaleEditIntentClaims(db: ChimeraDb, now: string) {
  db.prepare("UPDATE chimera_edit_intent_claim SET status = 'expired', release_reason = 'ttl', released_at = ? WHERE status = 'active' AND expires_at <= ?").run(now, now)
}

export async function registerEditIntentClaims(projectRoot: string, input: EditIntentClaimInput): Promise<EditIntentClaimRecord[]> {
  const files = unique(input.files.map(claimFilePath).filter(Boolean))
  if (files.length === 0) return []
  const createdAt = new Date().toISOString()
  const ttlMs = Math.max(60_000, Math.floor(input.ttlMs ?? EDIT_INTENT_CLAIM_DEFAULT_TTL_MS))
  const expiresAt = new Date(Date.now() + ttlMs).toISOString()
  const records = await withWriteDb(projectRoot, (db) => {
    expireStaleEditIntentClaims(db, createdAt)
    const insert = db.prepare(`
      INSERT OR REPLACE INTO chimera_edit_intent_claim (
        id, session_id, message_id, call_id, agent, file_path, intent, snapshot_revision,
        status, release_reason, created_at, released_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, NULL, ?)
    `)
    const registered = files.map((filePath) => {
      insert.run(
        input.id,
        input.sessionID,
        input.messageID ?? null,
        input.callID ?? null,
        input.agent,
        filePath,
        input.intent,
        input.snapshotRevision ?? null,
        createdAt,
        expiresAt,
      )
      return {
        schemaVersion: 1 as const,
        id: input.id,
        sessionID: input.sessionID,
        ...(input.messageID ? { messageID: input.messageID } : {}),
        ...(input.callID ? { callID: input.callID } : {}),
        agent: input.agent,
        filePath,
        intent: input.intent,
        ...(input.snapshotRevision ? { snapshotRevision: input.snapshotRevision } : {}),
        status: "active" as const,
        createdAt,
        expiresAt,
      }
    })
    // G1: a successful real claim registration ends this session's own
    // wake-priority hold on the registered files — the woken rows must not
    // keep soft-blocking other sessions once the real claim is the blocker.
    db.prepare(`UPDATE chimera_edit_intent_waiter SET status = 'cancelled', updated_at = ? WHERE session_id = ? AND status = 'woken' AND file_path IN (${files.map(() => "?").join(", ")})`).run(
      createdAt,
      input.sessionID,
      ...files,
    )
    return registered
  }, { ensureStore: true })
  return records ?? []
}

export async function readActiveEditIntentClaims(
  projectRoot: string,
  options: { files?: string[]; sessionID?: string; excludeSessionID?: string; now?: string; limit?: number } = {},
): Promise<EditIntentClaimRecord[]> {
  const now = options.now ?? new Date().toISOString()
  const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 200)))
  const files = options.files ? unique(options.files.map(claimFilePath).filter(Boolean)) : undefined
  // Pure read: stale claims are filtered by expires_at but no longer flipped
  // here. The 5-minute sweep (sweepExpiredStoreRows) persists the expiry.
  const records = await withDb(projectRoot, (db) => {
    const where = ["status = 'active'", "expires_at > ?"]
    const params: unknown[] = [now]
    if (files && files.length > 0) {
      where.push(`file_path IN (${files.map(() => "?").join(", ")})`)
      params.push(...files)
    }
    if (options.sessionID) {
      where.push("session_id = ?")
      params.push(options.sessionID)
    }
    if (options.excludeSessionID) {
      where.push("session_id != ?")
      params.push(options.excludeSessionID)
    }
    params.push(limit)
    const rows = db
      .prepare(`SELECT * FROM chimera_edit_intent_claim WHERE ${where.join(" AND ")} ORDER BY created_at ASC, rowid ASC LIMIT ?`)
      .all(...params) as EditIntentClaimRow[]
    return rows.map(editIntentClaimRecord)
  })
  return records ?? []
}

export async function releaseEditIntentClaims(
  projectRoot: string,
  sessionID: string,
  reason: EditIntentClaimReleaseReason,
  options: { now?: string } = {},
): Promise<EditIntentClaimRecord[]> {
  const now = options.now ?? new Date().toISOString()
  const released = await withWriteDb(projectRoot, (db) => {
    expireStaleEditIntentClaims(db, now)
    const rows = db.prepare("SELECT * FROM chimera_edit_intent_claim WHERE session_id = ? AND status = 'active'").all(sessionID) as EditIntentClaimRow[]
    if (rows.length === 0) return []
    db.prepare("UPDATE chimera_edit_intent_claim SET status = 'released', release_reason = ?, released_at = ? WHERE session_id = ? AND status = 'active'").run(reason, now, sessionID)
    return rows.map((row) => ({
      ...editIntentClaimRecord(row),
      status: "released" as const,
      releaseReason: reason,
      releasedAt: now,
    }))
  })
  return released ?? []
}

/**
 * Per-file variant of releaseEditIntentClaims for the G1 wake-priority yield:
 * releases only the given files' active claims so a session's earlier queued
 * claim does not outrank the first-woken waiter's imminent registration.
 * Wakes are NOT taken here — the caller pairs the yield with waiter
 * registration, and the priority holder's own release re-wokes the yielder.
 */
export async function releaseEditIntentClaimsForFiles(
  projectRoot: string,
  sessionID: string,
  files: string[],
  reason: EditIntentClaimReleaseReason,
  options: { now?: string } = {},
): Promise<EditIntentClaimRecord[]> {
  const now = options.now ?? new Date().toISOString()
  const targets = unique(files.map(claimFilePath).filter(Boolean))
  if (targets.length === 0) return []
  const released = await withWriteDb(projectRoot, (db) => {
    expireStaleEditIntentClaims(db, now)
    const inFiles = `file_path IN (${targets.map(() => "?").join(", ")})`
    const rows = db
      .prepare(`SELECT * FROM chimera_edit_intent_claim WHERE session_id = ? AND status = 'active' AND ${inFiles}`)
      .all(sessionID, ...targets) as EditIntentClaimRow[]
    if (rows.length === 0) return []
    db.prepare(`UPDATE chimera_edit_intent_claim SET status = 'released', release_reason = ?, released_at = ? WHERE session_id = ? AND status = 'active' AND ${inFiles}`).run(reason, now, sessionID, ...targets)
    return rows.map((row) => ({
      ...editIntentClaimRecord(row),
      status: "released" as const,
      releaseReason: reason,
      releasedAt: now,
    }))
  })
  return released ?? []
}

export async function registerEditIntentWaiter(
  projectRoot: string,
  input: {
    sessionID: string
    filePath: string
    blockerSessionID: string
    reason?: string
    now?: string
    /** Defaults to the current process identity; null stamps no host (pre-v6 shape). */
    host?: { pid: number; bootID: string } | null
  },
): Promise<boolean> {
  const filePath = claimFilePath(input.filePath)
  if (!filePath) return false
  const now = input.now ?? new Date().toISOString()
  const host = input.host === undefined ? { pid: process.pid, bootID: HOST_BOOT_ID } : input.host
  const wrote = await withWriteDb(projectRoot, (db) => {
    db.prepare(`
      INSERT INTO chimera_edit_intent_waiter (session_id, file_path, blocker_session_id, status, reason, host_pid, host_boot_id, created_at, updated_at)
      VALUES (?, ?, ?, 'waiting', ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, file_path) DO UPDATE SET
        blocker_session_id = excluded.blocker_session_id,
        status = 'waiting',
        reason = excluded.reason,
        host_pid = excluded.host_pid,
        host_boot_id = excluded.host_boot_id,
        woken_at = NULL,
        updated_at = excluded.updated_at
    `).run(input.sessionID, filePath, input.blockerSessionID, input.reason ?? null, host?.pid ?? null, host?.bootID ?? null, now, now)
    return true
  }, { ensureStore: true })
  return wrote ?? false
}

/**
 * Atomically flip waiting waiters on the given files to woken and return them.
 * A waiter is only woken when no other session still holds an active,
 * unexpired claim on its file, so a release cascade with multiple holders
 * wakes the waiter exactly once, after the last holder lets go.
 *
 * With `hostBootID` set, only waiters registered by that host process are
 * eligible. The waker can inject only into sessions living in its own
 * process, and flipping a foreign-hosted waiter here would strand its wake
 * forever (the owner's poll never sees a row that is no longer waiting) —
 * foreign waiters stay waiting so their own host's poll takes them. The
 * conditional UPDATE changes-guard below keeps exactly-once semantics for
 * same-host takers racing on one row.
 */
export async function takeWokenEditIntentWaiters(
  projectRoot: string,
  files: string[],
  options: { now?: string; hostBootID?: string } = {},
): Promise<EditIntentWaiterRecord[]> {
  const now = options.now ?? new Date().toISOString()
  const targets = unique(files.map(claimFilePath).filter(Boolean))
  if (targets.length === 0) return []
  const woken = await withWriteDb(projectRoot, (db) => {
    expireStaleEditIntentClaims(db, now)
    const result: EditIntentWaiterRecord[] = []
    db.transaction(() => {
      const remaining = db.prepare("SELECT COUNT(*) as count FROM chimera_edit_intent_claim WHERE file_path = ? AND status = 'active' AND expires_at > ? AND session_id != ?")
      const wake = db.prepare("UPDATE chimera_edit_intent_waiter SET status = 'woken', woken_at = ?, updated_at = ? WHERE session_id = ? AND file_path = ? AND status = 'waiting'")
      const select = db.prepare(`SELECT * FROM chimera_edit_intent_waiter WHERE file_path = ? AND status = 'waiting'${options.hostBootID ? " AND host_boot_id = ?" : ""} ORDER BY created_at ASC, session_id ASC`)
      for (const filePath of targets) {
        const waiters = (options.hostBootID ? select.all(filePath, options.hostBootID) : select.all(filePath)) as EditIntentWaiterRow[]
        for (const waiter of waiters) {
          const held = remaining.get(filePath, now, waiter.session_id) as CountRow | undefined
          if ((held?.count ?? 0) > 0) continue
          // The conditional UPDATE is the atomicity point: concurrent takers
          // serialize on the SQLite write lock and only the first sees
          // changes > 0, so a waiter is woken exactly once. woken_at stamps
          // the G1 wake-priority window start for this row.
          const woke = wake.run(now, now, waiter.session_id, waiter.file_path)
          if (Number(woke.changes ?? 0) === 0) continue
          result.push({ ...editIntentWaiterRecord(waiter), status: "woken", wokenAt: now, updatedAt: now })
        }
      }
    })()
    return result
  })
  return woken ?? []
}

export async function readEditIntentWaiters(
  projectRoot: string,
  options: { sessionID?: string; status?: EditIntentWaiterStatus; hostBootID?: string; limit?: number } = {},
): Promise<EditIntentWaiterRecord[]> {
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)))
  const where: string[] = []
  const params: unknown[] = []
  if (options.sessionID) {
    where.push("session_id = ?")
    params.push(options.sessionID)
  }
  if (options.status) {
    where.push("status = ?")
    params.push(options.status)
  }
  if (options.hostBootID) {
    where.push("host_boot_id = ?")
    params.push(options.hostBootID)
  }
  params.push(limit)
  const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""
  const rows = await withReadOnlyDb(projectRoot, (db) =>
    db.prepare(`SELECT * FROM chimera_edit_intent_waiter ${clause} ORDER BY created_at ASC, session_id ASC, file_path ASC LIMIT ?`).all(...params) as EditIntentWaiterRow[],
  )
  return (rows ?? []).map(editIntentWaiterRecord)
}

/**
 * G1 wake-priority read: woken waiter rows still inside the bounded priority
 * window (`woken_at > wokenSince`), earliest wake first. Pre-v7 rows and rows
 * woken by old binaries carry woken_at NULL and never match, so the window
 * degrades to the pre-G1 free race instead of mis-blocking.
 */
export async function readWokenEditIntentWaiters(
  projectRoot: string,
  options: { files: string[]; wokenSince: string; excludeSessionID?: string; limit?: number },
): Promise<EditIntentWaiterRecord[]> {
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)))
  const files = unique(options.files.map(claimFilePath).filter(Boolean))
  if (files.length === 0) return []
  const where = ["status = 'woken'", "woken_at IS NOT NULL", "woken_at > ?", `file_path IN (${files.map(() => "?").join(", ")})`]
  const params: unknown[] = [options.wokenSince, ...files]
  if (options.excludeSessionID) {
    where.push("session_id != ?")
    params.push(options.excludeSessionID)
  }
  params.push(limit)
  const rows = await withReadOnlyDb(projectRoot, (db) =>
    db.prepare(`SELECT * FROM chimera_edit_intent_waiter WHERE ${where.join(" AND ")} ORDER BY woken_at ASC, created_at ASC, session_id ASC LIMIT ?`).all(...params) as EditIntentWaiterRow[],
  )
  return (rows ?? []).map(editIntentWaiterRecord)
}

/**
 * G2 queue visibility: per-file still-waiting queue depth plus the querying
 * session's 1-based position, counted in wake order (created_at ASC,
 * session_id ASC — the same order the release take selects, so #1 is woken
 * first). Files without waiting rows are omitted. Degrades open: storage
 * trouble yields an empty list and callers render no positions.
 */
export async function readEditIntentQueuePositions(
  projectRoot: string,
  options: { files: string[]; sessionID: string; limit?: number },
): Promise<EditIntentQueuePosition[]> {
  const files = unique(options.files.map(claimFilePath).filter(Boolean))
  if (files.length === 0) return []
  const limit = Math.max(1, Math.min(1000, Math.floor(options.limit ?? 500)))
  const rows = await withReadOnlyDb(projectRoot, (db) =>
    db
      .prepare(
        `SELECT file_path, session_id FROM chimera_edit_intent_waiter WHERE status = 'waiting' AND file_path IN (${files.map(() => "?").join(", ")}) ORDER BY file_path ASC, created_at ASC, session_id ASC LIMIT ?`,
      )
      .all(...files, limit) as Array<{ file_path: string; session_id: string }>,
  )
  const positions = new Map<string, EditIntentQueuePosition>()
  for (const row of rows ?? []) {
    const entry = positions.get(row.file_path) ?? { filePath: row.file_path, depth: 0 }
    entry.depth += 1
    if (row.session_id === options.sessionID && entry.position === undefined) entry.position = entry.depth
    positions.set(row.file_path, entry)
  }
  return files.flatMap((file) => {
    const entry = positions.get(file)
    return entry ? [entry] : []
  })
}

export async function cancelEditIntentWaiters(projectRoot: string, sessionID: string, options: { now?: string } = {}): Promise<number> {
  const now = options.now ?? new Date().toISOString()
  const cancelled = await withWriteDb(projectRoot, (db) => {
    // Woken rows are cancelled too: a removed session can never act on its
    // wake, so leaving the row would keep its G1 wake-priority hold blocking
    // other sessions until the window expired on its own.
    const result = db.prepare("UPDATE chimera_edit_intent_waiter SET status = 'cancelled', updated_at = ? WHERE session_id = ? AND status IN ('waiting', 'woken')").run(now, sessionID)
    return Number(result.changes ?? 0)
  })
  return cancelled ?? 0
}

/** Distinct host identities behind currently-waiting or woken waiters (null boot id = pre-v6 row without a host stamp). */
export async function listEditIntentWaiterHosts(projectRoot: string): Promise<Array<{ hostPID: number | null; hostBootID: string | null }>> {
  const rows = await withReadOnlyDb(projectRoot, (db) =>
    db.prepare("SELECT DISTINCT host_pid, host_boot_id FROM chimera_edit_intent_waiter WHERE status IN ('waiting', 'woken')").all() as Array<{
      host_pid: number | null
      host_boot_id: string | null
    }>,
  )
  return (rows ?? []).map((row) => ({ hostPID: row.host_pid, hostBootID: row.host_boot_id }))
}

/**
 * Cancel every still-waiting or woken waiter registered by one host process
 * (lazy stale-boot cleanup). Woken rows are included: a dead host can never
 * deliver the wake, so its G1 priority holds are inert garbage that would
 * otherwise soft-block live sessions until window expiry.
 */
export async function cancelEditIntentWaitersByHostBootID(projectRoot: string, hostBootID: string, options: { now?: string } = {}): Promise<number> {
  const now = options.now ?? new Date().toISOString()
  const cancelled = await withWriteDb(projectRoot, (db) => {
    const result = db.prepare("UPDATE chimera_edit_intent_waiter SET status = 'cancelled', updated_at = ? WHERE status IN ('waiting', 'woken') AND host_boot_id = ?").run(now, hostBootID)
    return Number(result.changes ?? 0)
  })
  return cancelled ?? 0
}

export type ProcessRegistryStatus = "running" | "exited" | "killed" | "expired" | "released"

/** Crash-fallback lifetime of a registered child process: normal deregistration is exit-driven. */
export const PROCESS_REGISTRY_TTL_MS = 24 * 60 * 60 * 1000

export type ProcessRegistryInput = {
  sessionID: string
  /** Defaults to the current process host identity; null stamps no host. */
  hostBootID?: string | null
  pid: number
  pgid?: number | null
  command: string
  cwd?: string | null
  ttlMs?: number
}

export type ProcessRegistryRecord = {
  id: string
  sessionID: string
  hostBootID: string | null
  pid: number
  pgid: number | null
  command: string
  cwd: string | null
  status: ProcessRegistryStatus
  exitCode: number | null
  startedAt: string
  exitedAt: string | null
}

type ProcessRegistryRow = {
  id: string
  session_id: string
  host_boot_id: string | null
  pid: number
  pgid: number | null
  command: string
  cwd: string | null
  status: string
  exit_code: number | null
  started_at: string
  exited_at: string | null
  expires_at: string
}

function processRegistryStatus(status: string): ProcessRegistryStatus {
  if (status === "exited" || status === "killed" || status === "expired" || status === "released") return status
  return "running"
}

function processRegistryRecord(row: ProcessRegistryRow): ProcessRegistryRecord {
  return {
    id: row.id,
    sessionID: row.session_id,
    hostBootID: row.host_boot_id,
    pid: row.pid,
    pgid: row.pgid,
    command: row.command,
    cwd: row.cwd,
    status: processRegistryStatus(row.status),
    exitCode: row.exit_code,
    startedAt: row.started_at,
    exitedAt: row.exited_at,
  }
}

/**
 * Signal-0 liveness probe: answers "dead" only when the pid is provably gone
 * (ESRCH or an impossible pid); EPERM means the process exists under another
 * user — alive. Same convention as the edit-intent host probe, and the same
 * pid-namespace caveat: processes in separate namespaces sharing one project
 * volume can misjudge each other's pids.
 */
function isPIDAlive(pid: number) {
  return isProcessAlive(pid)
}

// TTL enforcement for the process registry. It used to run inside the active
// read path; reads are pure now, so expiry is persisted by the 5-minute
// background sweep (sweepExpiredStoreRows) and opportunistically on writes.
function expireStaleProcesses(db: ChimeraDb, now: string) {
  db.prepare("UPDATE chimera_process_registry SET status = 'expired', exited_at = ? WHERE status = 'running' AND expires_at <= ?").run(now, now)
}

/**
 * Low-frequency maintenance for row state that read paths used to mutate:
 * claim TTL expiry, process TTL expiry, and dead-pid process flips. The
 * edit-intent poll calls this every 5 minutes; read surfaces stay write-free.
 */
export async function sweepExpiredStoreRows(
  projectRoot: string,
  options: { now?: string; terminalRetentionMs?: number } = {},
) {
  const now = options.now ?? new Date().toISOString()
  const retentionMs = Math.max(0, Math.floor(options.terminalRetentionMs ?? TERMINAL_COORDINATION_RETENTION_MS))
  const cutoffIso = new Date(Date.parse(now) - retentionMs).toISOString()
  return withWriteDb(projectRoot, (db) => {
    expireStaleEditIntentClaims(db, now)
    expireStaleProcesses(db, now)
    const running = db.prepare("SELECT id, pid FROM chimera_process_registry WHERE status = 'running'").all() as Array<{ id: string; pid: number }>
    const dead = running.filter((item) => !isPIDAlive(item.pid)).map((item) => item.id)
    if (dead.length > 0) {
      db.prepare(`UPDATE chimera_process_registry SET status = 'expired', exited_at = ? WHERE status = 'running' AND id IN (${dead.map(() => "?").join(", ")})`).run(now, ...dead)
    }
    db.prepare(`
      DELETE FROM chimera_process_registry
      WHERE rowid IN (
        SELECT rowid FROM chimera_process_registry
        WHERE status IN ('exited', 'killed', 'expired', 'released')
          AND COALESCE(exited_at, expires_at) <= ?
        LIMIT 1000
      )
    `).run(cutoffIso)
    db.prepare(`
      DELETE FROM chimera_edit_intent_claim
      WHERE rowid IN (
        SELECT rowid FROM chimera_edit_intent_claim
        WHERE status IN ('released', 'expired')
          AND COALESCE(released_at, expires_at) <= ?
        LIMIT 1000
      )
    `).run(cutoffIso)
    db.prepare(`
      DELETE FROM chimera_edit_intent_waiter
      WHERE rowid IN (
        SELECT rowid FROM chimera_edit_intent_waiter
        WHERE status = 'cancelled'
          AND updated_at <= ?
        LIMIT 1000
      )
    `).run(cutoffIso)
    return true
  })
}

export async function registerProcess(projectRoot: string, input: ProcessRegistryInput): Promise<ProcessRegistryRecord | undefined> {
  if (!Number.isInteger(input.pid) || input.pid <= 0) return undefined
  const hostBootID = input.hostBootID === undefined ? currentHostBootID() : input.hostBootID
  const startedAt = new Date().toISOString()
  const ttlMs = Math.max(60_000, Math.floor(input.ttlMs ?? PROCESS_REGISTRY_TTL_MS))
  const expiresAt = new Date(Date.parse(startedAt) + ttlMs).toISOString()
  const id = `proc_${randomUUID()}`
  return withWriteDb(projectRoot, (db) => {
    expireStaleProcesses(db, startedAt)
    db.prepare(
      `
      INSERT INTO chimera_process_registry (
        id, session_id, host_boot_id, pid, pgid, command, cwd, status, exit_code, started_at, exited_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', NULL, ?, NULL, ?)
    `,
    ).run(id, input.sessionID, hostBootID, input.pid, input.pgid ?? null, input.command, input.cwd ?? null, startedAt, expiresAt)
    return {
      id,
      sessionID: input.sessionID,
      hostBootID,
      pid: input.pid,
      pgid: input.pgid ?? null,
      command: input.command,
      cwd: input.cwd ?? null,
      status: "running" as const,
      exitCode: null,
      startedAt,
      exitedAt: null,
    } satisfies ProcessRegistryRecord
  })
}

/** Idempotent transition: the guarded UPDATE flips a running row exactly once, so a later mark on the same id returns undefined. */
export async function markProcessExited(
  projectRoot: string,
  id: string,
  exitCode: number | null,
  options: { now?: string } = {},
): Promise<ProcessRegistryRecord | undefined> {
  const now = options.now ?? new Date().toISOString()
  return withWriteDb(projectRoot, (db) => {
    const flipped = db
      .prepare("UPDATE chimera_process_registry SET status = 'exited', exit_code = ?, exited_at = ? WHERE id = ? AND status = 'running'")
      .run(exitCode, now, id)
    if (Number(flipped.changes ?? 0) === 0) return undefined
    const row = db.prepare("SELECT * FROM chimera_process_registry WHERE id = ?").get(id) as ProcessRegistryRow | undefined
    return row ? processRegistryRecord(row) : undefined
  })
}

/** Same exactly-once guard as markProcessExited; the row records an external signal kill, not a clean exit. */
export async function markProcessKilled(
  projectRoot: string,
  id: string,
  options: { now?: string } = {},
): Promise<ProcessRegistryRecord | undefined> {
  const now = options.now ?? new Date().toISOString()
  return withWriteDb(projectRoot, (db) => {
    const flipped = db
      .prepare("UPDATE chimera_process_registry SET status = 'killed', exited_at = ? WHERE id = ? AND status = 'running'")
      .run(now, id)
    if (Number(flipped.changes ?? 0) === 0) return undefined
    const row = db.prepare("SELECT * FROM chimera_process_registry WHERE id = ?").get(id) as ProcessRegistryRow | undefined
    return row ? processRegistryRecord(row) : undefined
  })
}

/**
 * Active rows. Pure read: TTL-expired rows are filtered out and dead pids are
 * filtered in memory, but nothing is flipped here. sweepExpiredStoreRows
 * persists both verdicts on its 5-minute cadence. Degrade-open to an empty
 * list when the store is unavailable.
 */
export async function readActiveProcesses(
  projectRoot: string,
  options: { sessionID?: string; excludeSessionID?: string; now?: string; limit?: number } = {},
): Promise<ProcessRegistryRecord[]> {
  const now = options.now ?? new Date().toISOString()
  const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 200)))
  const rows = await withDb(projectRoot, (db) => {
    const where = ["status = 'running'", "expires_at > ?"]
    const params: unknown[] = [now]
    if (options.sessionID) {
      where.push("session_id = ?")
      params.push(options.sessionID)
    }
    if (options.excludeSessionID) {
      where.push("session_id != ?")
      params.push(options.excludeSessionID)
    }
    params.push(limit)
    return db
      .prepare(`SELECT * FROM chimera_process_registry WHERE ${where.join(" AND ")} ORDER BY started_at ASC, rowid ASC LIMIT ?`)
      .all(...params) as ProcessRegistryRow[]
  })
  return (rows ?? []).filter((row) => isPIDAlive(row.pid)).map(processRegistryRecord)
}

/** Flip every running row of one session to released; returns the flipped records. */
export async function releaseProcessesForSession(
  projectRoot: string,
  sessionID: string,
  options: { now?: string } = {},
): Promise<ProcessRegistryRecord[]> {
  const now = options.now ?? new Date().toISOString()
  const released = await withWriteDb(projectRoot, (db) => {
    const rows = db
      .prepare("SELECT * FROM chimera_process_registry WHERE session_id = ? AND status = 'running'")
      .all(sessionID) as ProcessRegistryRow[]
    if (rows.length === 0) return []
    db.prepare("UPDATE chimera_process_registry SET status = 'released', exited_at = ? WHERE session_id = ? AND status = 'running'").run(now, sessionID)
    return rows.map((row) => ({ ...processRegistryRecord(row), status: "released" as const, exitedAt: now }))
  })
  return released ?? []
}

/**
 * Every row for the requested pids, any status, for the process-watch poll and
 * pid resolution. Lazy TTL expiry plus a signal-0 liveness sweep run first, so
 * a dead-but-running row comes back as 'expired' (persisted), mirroring
 * readActiveProcesses. Degrade-open: an unavailable store yields no rows.
 */
export async function readProcessesByPids(
  projectRoot: string,
  pids: number[],
  options: { now?: string } = {},
): Promise<ProcessRegistryRecord[]> {
  const wanted = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))]
  if (wanted.length === 0) return []
  const now = options.now ?? new Date().toISOString()
  const rows = await withWriteDb(projectRoot, (db) => {
    expireStaleProcesses(db, now)
    const placeholders = wanted.map(() => "?").join(", ")
    const running = db
      .prepare(`SELECT id, pid FROM chimera_process_registry WHERE status = 'running' AND pid IN (${placeholders})`)
      .all(...wanted) as Array<{ id: string; pid: number }>
    const dead = running.filter((item) => !isPIDAlive(item.pid)).map((item) => item.id)
    if (dead.length > 0) {
      db.prepare(
        `UPDATE chimera_process_registry SET status = 'expired', exited_at = ? WHERE status = 'running' AND id IN (${dead.map(() => "?").join(", ")})`,
      ).run(now, ...dead)
    }
    return db
      .prepare(`SELECT * FROM chimera_process_registry WHERE pid IN (${placeholders}) ORDER BY started_at ASC, rowid ASC`)
      .all(...wanted) as ProcessRegistryRow[]
  })
  return (rows ?? []).map(processRegistryRecord)
}

/**
 * Cancel pre-v6 waiters without a host stamp whose updated_at is older than
 * `orphanedBefore`. The grace window keeps mixed-version concurrency safe: a
 * still-live old-binary process can wake its own un-stamped waiters through
 * its unfiltered take until its claims hit the same TTL horizon.
 */
export async function cancelOrphanedEditIntentWaiters(projectRoot: string, options: { orphanedBefore: string; now?: string }): Promise<number> {
  const now = options.now ?? new Date().toISOString()
  const cancelled = await withWriteDb(projectRoot, (db) => {
    const result = db.prepare("UPDATE chimera_edit_intent_waiter SET status = 'cancelled', updated_at = ? WHERE status IN ('waiting', 'woken') AND host_boot_id IS NULL AND updated_at <= ?").run(now, options.orphanedBefore)
    return Number(result.changes ?? 0)
  })
  return cancelled ?? 0
}


function oracleID(createdAt: string, payload: string) {
  return `oracle_${createHash("sha256").update(`${createdAt}:${payload}`).digest("hex").slice(0, 16)}`
}

function writeOracleResultToDb(db: ChimeraDb, record: OracleRecord) {
  const normalized = normalizeOracleRecord(record)
  db.prepare(`
    INSERT OR REPLACE INTO chimera_oracle_result (
      id,
      kind,
      status,
      tool_id,
      project_root,
      worktree,
      directory,
      session_id,
      message_id,
      call_id,
      agent,
      started_at,
      finished_at,
      verification_kind,
      trusted,
      payload_json,
      created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    normalized.id,
    normalized.kind,
    normalized.status,
    normalized.tool.id,
    normalized.project.root,
    normalized.project.worktree,
    normalized.project.directory,
    normalized.tool.sessionID,
    normalized.tool.messageID,
    normalized.tool.callID ?? null,
    normalized.tool.agent,
    normalized.startedAt ?? null,
    normalized.finishedAt,
    normalized.verificationKind ?? "unknown",
    normalized.trusted ? 1 : 0,
    safeJson(normalized),
    normalized.createdAt,
  )
}

export async function recordOracleResult(projectRoot: string, artifact: string, input: OracleRecordInput) {
  const createdAt = new Date().toISOString()
  const payload = safeJson(input.payload)
  const record: OracleRecord = {
    schemaVersion: 1,
    id: oracleID(createdAt, payload),
    ...input,
    createdAt,
  }
  const normalized = normalizeOracleRecord(record)
  const wrote = await withWriteDb(projectRoot, (db) => {
    writeOracleResultToDb(db, normalized)
    return true
  })
  if (!wrote) await appendJsonl(artifact, normalized)
  return normalized
}

export async function readOracleResults(
  projectRoot: string,
  artifact: string,
  options: { sessionID?: string; limit?: number; includePassing?: boolean } = {},
) {
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)))
  const keep = (record: OracleRecord) =>
    (!options.sessionID || record.tool.sessionID === options.sessionID) &&
    (options.includePassing || record.status !== "pass")
  // Pure read: legacy JSONL oracle rows are no longer backfilled on read.
  const records = await withDb(projectRoot, (db) => {
    const where = [
      ...(options.sessionID ? ["session_id = ?"] : []),
      ...(!options.includePassing ? ["status != 'pass'"] : []),
    ]
    const params = [
      ...(options.sessionID ? [options.sessionID] : []),
      limit,
    ]
    return (db.prepare(`
      SELECT payload_json
      FROM chimera_oracle_result
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY finished_at DESC, id DESC
      LIMIT ?
    `).all(...params) as PayloadRow[])
      .flatMap((row) => parseJson<OracleRecord>(row.payload_json))
      .map(normalizeOracleRecord)
  })
  if (records) return records
  return (await readRecentJsonl<OracleRecord>(artifact, Math.max(limit * 5, 100)))
    .map(normalizeOracleRecord)
    .filter(keep)
    .toSorted((a, b) => b.finishedAt.localeCompare(a.finishedAt) || b.id.localeCompare(a.id))
    .slice(0, limit)
}

export async function readOracleResult(projectRoot: string, artifact: string, oracleID: string) {
  const record = await withDb(projectRoot, (db) => {
    const row = db.prepare("SELECT payload_json FROM chimera_oracle_result WHERE id = ?").get(oracleID) as PayloadRow | undefined
    return row ? parseJson<OracleRecord>(row.payload_json).map(normalizeOracleRecord)[0] : undefined
  })
  if (record) return record
  return (await readJsonl<OracleRecord>(artifact)).map(normalizeOracleRecord).find((item) => item.id === oracleID)
}

export async function readOracleResultReadonly(projectRoot: string, artifact: string, oracleID: string) {
  const record = await withReadOnlyDb(projectRoot, (db) => {
    const row = db.prepare("SELECT payload_json FROM chimera_oracle_result WHERE id = ?").get(oracleID) as PayloadRow | undefined
    return row ? parseJson<OracleRecord>(row.payload_json).map(normalizeOracleRecord)[0] : undefined
  })
  if (record) return record
  return (await readJsonl<OracleRecord>(artifact)).map(normalizeOracleRecord).find((item) => item.id === oracleID)
}

async function fileBytes(file: string) {
  try {
    return (await stat(file)).size
  } catch {
    return undefined
  }
}

async function gitText(projectRoot: string, args: string[]) {
  const process = Bun.spawn(["git", ...args], {
    cwd: projectRoot,
    stdout: "pipe",
    stderr: "ignore",
  })
  const [text, code] = await Promise.all([new Response(process.stdout).text(), process.exited])
  return code === 0 ? text.trim() : undefined
}

async function gitOk(projectRoot: string, args: string[]) {
  return (await Bun.spawn(["git", ...args], {
    cwd: projectRoot,
    stdout: "ignore",
    stderr: "ignore",
  }).exited) === 0
}

async function gitHead(projectRoot: string) {
  const commit = await gitText(projectRoot, ["rev-parse", "HEAD"])
  const tree = commit ? await gitText(projectRoot, ["rev-parse", "HEAD^{tree}"]) : undefined
  const parents = commit ? await gitText(projectRoot, ["show", "-s", "--format=%P", "HEAD"]) : undefined
  if (!commit || !tree || parents === undefined) return undefined
  return {
    commit,
    tree,
    parents: parents ? parents.split(/\s+/).filter(Boolean) : [],
  }
}

function gitRelativePath(projectRoot: string, file: string) {
  if (!path.isAbsolute(file)) return file
  return path.relative(projectRoot, file).replaceAll("\\", "/")
}

async function gitFilesCommitted(projectRoot: string, files: string[]) {
  const paths = unique(files.map((file) => gitRelativePath(projectRoot, file)).filter((file) => file && !file.startsWith("..") && !path.isAbsolute(file)))
  if (paths.length === 0) return false
  if (!(await gitOk(projectRoot, ["diff", "--quiet", "HEAD", "--", ...paths]))) return false
  return gitOk(projectRoot, ["ls-files", "--error-unmatch", "--", ...paths])
}

function countBy(items: string[]) {
  return items.reduce<Record<string, number>>((counts, item) => {
    counts[item] = (counts[item] ?? 0) + 1
    return counts
  }, {})
}

function firstDefined<T>(items: T[]) {
  return items.find((item) => item !== undefined && item !== null)
}

function compactSummaryID(summary: Omit<CommitChangeSummary, "schemaVersion" | "id">) {
  return `commit_summary_${hashBytes("chimera-commit-summary:v1", stableJson({
    commit: summary.commit,
    oracleIDs: summary.oracleIDs,
    mutationIDs: summary.mutationIDs,
  })).slice(0, 16)}`
}

function commitChangeSummary(input: {
  head: NonNullable<Awaited<ReturnType<typeof gitHead>>>
  oracleIDs: string[]
  mutationIDs: string[]
  changeIDs: string[]
  files: string[]
  facts: ChangeFact[]
  compactedAt: string
}): CommitChangeSummary {
  const graphRevision = firstDefined(input.facts.map((fact) => fact.evidence.graph.afterRevision))
  const extractorVersion = firstDefined(input.facts.flatMap((fact) => [
    fact.evidence.beforeNode?.source.codegraphVersion,
    fact.evidence.afterNode?.source.codegraphVersion,
  ]))
  const summary = {
    commit: input.head.commit,
    tree: input.head.tree,
    parents: input.head.parents,
    oracleIDs: unique(input.oracleIDs).sort(),
    mutationIDs: unique(input.mutationIDs).sort(),
    changeIDs: unique(input.changeIDs).sort(),
    files: unique(input.files).sort(),
    subjectCounts: countBy(input.facts.map((fact) => fact.subjectKind)),
    changeKindCounts: countBy(input.facts.map((fact) => fact.changeKind)),
    riskLabels: unique(input.facts.map((fact) => `${fact.subjectKind}:${fact.changeKind}`)).sort(),
    summary: `Verified committed Chimera changes for ${input.facts.length} fact(s), ${unique(input.files).length} file(s), ${unique(input.oracleIDs).length} oracle(s).`,
    graphRevision,
    extractorVersion,
    compactedAt: input.compactedAt,
  }
  return {
    schemaVersion: 1,
    id: compactSummaryID(summary),
    ...summary,
  }
}

function writeCommitChangeSummary(db: ChimeraDb, summary: CommitChangeSummary) {
  db.prepare(`
    INSERT OR REPLACE INTO chimera_commit_change_summary (
      id,
      commit_hash,
      tree_hash,
      parents_json,
      oracle_ids_json,
      mutation_ids_json,
      change_ids_json,
      files_json,
      subject_counts_json,
      change_kind_counts_json,
      risk_labels_json,
      summary,
      graph_revision,
      extractor_version,
      payload_json,
      compacted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    summary.id,
    summary.commit,
    summary.tree,
    safeJson(summary.parents),
    safeJson(summary.oracleIDs),
    safeJson(summary.mutationIDs),
    safeJson(summary.changeIDs),
    safeJson(summary.files),
    safeJson(summary.subjectCounts),
    safeJson(summary.changeKindCounts),
    safeJson(summary.riskLabels),
    summary.summary,
    summary.graphRevision ?? null,
    summary.extractorVersion ?? null,
    safeJson(summary),
    summary.compactedAt,
  )
}

function oracleRecordsFromDb(db: ChimeraDb) {
  return (db.prepare("SELECT payload_json FROM chimera_oracle_result ORDER BY finished_at ASC, id ASC").all() as PayloadRow[])
    .flatMap((row) => parseJson<OracleRecord>(row.payload_json))
    .map(normalizeOracleRecord)
}

function activeObligationText(db: ChimeraDb) {
  return (db.prepare(`
    SELECT evidence, payload_json
    FROM chimera_audit_obligation
    WHERE status NOT IN ('resolved', 'ignored')
  `).all() as Array<{ evidence: string; payload_json: string }>)
    .map((row) => `${row.evidence}\n${row.payload_json}`)
    .join("\n")
}

function compactionCandidates(db: ChimeraDb, options: CommittedEvidenceCompactionOptions) {
  const retentionDays = options.retentionDays ?? DEFAULT_COMMITTED_EVIDENCE_RETENTION_DAYS
  const cutoff = retentionDays > 0 ? Date.parse(options.now ?? new Date().toISOString()) - retentionDays * 86_400_000 : undefined
  const records = oracleRecordsFromDb(db)
  const protectedEvents = new Set<string>()
  const candidates = new Map<string, { eventID: string; oracleIDs: Set<string>; changeIDs: Set<string>; files: Set<string> }>()
  for (const record of records) {
    if (record.status !== "pass" || record.linkWindow.sessionID === options.activeSessionID) {
      for (const change of record.linkedChanges) protectedEvents.add(change.id)
      continue
    }
    if (!record.trusted) continue
    for (const change of record.linkedChanges.filter((item) => item.status === "success")) {
      const existing = candidates.get(change.id) ?? { eventID: change.id, oracleIDs: new Set<string>(), changeIDs: new Set<string>(), files: new Set<string>() }
      existing.oracleIDs.add(record.id)
      if (change.changeID) existing.changeIDs.add(change.changeID)
      for (const file of change.files) existing.files.add(file)
      candidates.set(change.id, existing)
    }
  }
  for (const id of protectedEvents) candidates.delete(id)

  const eventIDs = [...candidates.keys()]
  if (eventIDs.length === 0) return []
  const eventRows = (db.prepare(`
    SELECT id, actor_session_id, after_revision, finished_at
    FROM chimera_change_event
    WHERE id IN (${eventIDs.map(() => "?").join(", ")})
  `).all(...eventIDs) as Array<{ id: string; actor_session_id: string | null; after_revision: string; finished_at: string }>)
  const eventIDsInStore = new Set(eventRows
    .filter((row) => row.actor_session_id !== options.activeSessionID && (cutoff === undefined || Date.parse(row.finished_at) <= cutoff))
    .map((row) => row.id))
  const obligationText = activeObligationText(db)
  return eventIDs
    .filter((id) => eventIDsInStore.has(id))
    .map((id) => {
      const candidate = candidates.get(id)
      if (!candidate) return undefined
      const facts = readChangeFactsFromDb(db, [id])
      if (facts.length === 0) return undefined
      if (facts.some((fact) => obligationText.includes(fact.id) || obligationText.includes(fact.eventID))) return undefined
      for (const fact of facts) candidate.files.add(fact.filePath)
      return {
        ...candidate,
        oracleIDs: [...candidate.oracleIDs],
        changeIDs: [...candidate.changeIDs],
        files: [...candidate.files],
        facts,
      }
    })
    .filter((item): item is {
      eventID: string
      oracleIDs: string[]
      changeIDs: string[]
      files: string[]
      facts: ChangeFact[]
    } => Boolean(item))
}

function deleteEvents(db: ChimeraDb, eventIDs: string[]) {
  if (eventIDs.length === 0) return { facts: 0, snapshots: 0, semanticObjects: 0 }
  const placeholders = eventIDs.map(() => "?").join(", ")
  const snapshotRows = db.prepare(`SELECT id FROM chimera_semantic_snapshot WHERE event_id IN (${placeholders})`).all(...eventIDs) as Array<{ id: string }>
  const snapshotIDs = snapshotRows.map((row) => row.id)
  if (snapshotIDs.length > 0) {
    db.prepare(`DELETE FROM chimera_semantic_snapshot_ref WHERE snapshot_id IN (${snapshotIDs.map(() => "?").join(", ")})`).run(...snapshotIDs)
  }
  const snapshots = (db.prepare(`DELETE FROM chimera_semantic_snapshot WHERE event_id IN (${placeholders})`).run(...eventIDs) as { changes?: number }).changes ?? 0
  const facts = (db.prepare(`DELETE FROM chimera_change_fact WHERE event_id IN (${placeholders})`).run(...eventIDs) as { changes?: number }).changes ?? 0
  const semanticObjects = (db.prepare(`
    DELETE FROM chimera_semantic_object
    WHERE hash NOT IN (SELECT object_hash FROM chimera_semantic_snapshot_ref)
  `).run() as { changes?: number }).changes ?? 0
  return { facts, snapshots, semanticObjects }
}

function rewriteStoredFactPayloads(db: ChimeraDb) {
  const rows = db.prepare("SELECT id, evidence_json, payload_json FROM chimera_change_fact").all() as Array<Pick<ChangeFactRow, "id" | "evidence_json" | "payload_json">>
  return rows.reduce((count, row) => {
    const payload = parseJson<ChangeFact>(row.payload_json)[0]
    if (!payload) return count
    const evidence = parseJson<ChangeFact["evidence"]>(row.evidence_json)[0]
    const compact = safeJson(compactFactPayload(evidence ? { ...payload, evidence } : payload))
    if (compact === row.payload_json) return count
    db.prepare("UPDATE chimera_change_fact SET payload_json = ? WHERE id = ?").run(compact, row.id)
    return count + 1
  }, 0)
}

const PRUNE_BATCH_SIZE = 500

function prunePagedIds(input: {
  db: ChimeraDb
  selectSql: string
  params: unknown[]
  obligationText: string
  deleteBatch: (ids: string[]) => { deleted: number }
}) {
  let deleted = 0
  let offset = 0
  while (true) {
    const rows = input.db.prepare(`${input.selectSql} LIMIT ? OFFSET ?`).all(...input.params, PRUNE_BATCH_SIZE, offset) as Array<{ id: string }>
    if (rows.length === 0) break
    const protectedCount = rows.filter((row) => input.obligationText.includes(row.id)).length
    const removable = rows.map((row) => row.id).filter((id) => !input.obligationText.includes(id))
    if (removable.length > 0) {
      deleted += input.deleteBatch(removable).deleted
    }
    if (rows.length < PRUNE_BATCH_SIZE) break
    // Advance past rows intentionally kept because of active obligations.
    offset += protectedCount
  }
  return deleted
}

function pruneAgedAuditTables(db: ChimeraDb, options: CommittedEvidenceCompactionOptions) {
  const retentionDays = options.retentionDays ?? DEFAULT_COMMITTED_EVIDENCE_RETENTION_DAYS
  if (retentionDays <= 0) {
    return {
      deletedEvents: 0,
      deletedOracles: 0,
      deletedAuditRuns: 0,
      deletedPredesignRuns: 0,
      facts: 0,
      snapshots: 0,
      semanticObjects: 0,
    }
  }
  const cutoffIso = new Date(Date.parse(options.now ?? new Date().toISOString()) - retentionDays * 86_400_000).toISOString()
  const obligationText = activeObligationText(db)
  const sessionClauseOracle = options.activeSessionID ? " AND session_id != ?" : ""
  const sessionParams = options.activeSessionID ? [cutoffIso, options.activeSessionID] : [cutoffIso]

  const deletedOracles = prunePagedIds({
    db,
    selectSql: `SELECT id FROM chimera_oracle_result WHERE finished_at <= ?${sessionClauseOracle} ORDER BY finished_at ASC, id ASC`,
    params: sessionParams,
    obligationText,
    deleteBatch: (ids) => {
      const res = db.prepare(`DELETE FROM chimera_oracle_result WHERE id IN (${ids.map(() => "?").join(", ")})`).run(...ids) as { changes?: number }
      return { deleted: res.changes ?? 0 }
    },
  })

  const deletedPredesignRuns = prunePagedIds({
    db,
    selectSql: `SELECT id FROM chimera_predesign_run WHERE created_at <= ?${sessionClauseOracle} ORDER BY created_at ASC, id ASC`,
    params: sessionParams,
    obligationText,
    deleteBatch: (ids) => {
      const res = db.prepare(`DELETE FROM chimera_predesign_run WHERE id IN (${ids.map(() => "?").join(", ")})`).run(...ids) as { changes?: number }
      return { deleted: res.changes ?? 0 }
    },
  })

  const deletedAuditRuns = prunePagedIds({
    db,
    selectSql: `
      SELECT id FROM chimera_audit_run
      WHERE created_at <= ?
        AND id NOT IN (SELECT run_id FROM chimera_audit_obligation WHERE run_id IS NOT NULL)
      ORDER BY created_at ASC, id ASC
    `,
    params: [cutoffIso],
    obligationText,
    deleteBatch: (ids) => {
      const res = db.prepare(`DELETE FROM chimera_audit_run WHERE id IN (${ids.map(() => "?").join(", ")})`).run(...ids) as { changes?: number }
      return { deleted: res.changes ?? 0 }
    },
  })

  let facts = 0
  let snapshots = 0
  let semanticObjects = 0
  let deletedEvents = 0
  let eventOffset = 0
  const eventSessionClause = options.activeSessionID ? " AND (actor_session_id IS NULL OR actor_session_id != ?)" : ""
  while (true) {
    const rows = db
      .prepare(
        `SELECT id FROM chimera_change_event WHERE finished_at <= ?${eventSessionClause} ORDER BY finished_at ASC, id ASC LIMIT ? OFFSET ?`,
      )
      .all(...sessionParams, PRUNE_BATCH_SIZE, eventOffset) as Array<{ id: string }>
    if (rows.length === 0) break
    const batchIds = rows.map((row) => row.id)
    const protectedByFact = new Set<string>()
    if (obligationText) {
      const factRows = db
        .prepare(`SELECT id, event_id FROM chimera_change_fact WHERE event_id IN (${batchIds.map(() => "?").join(", ")})`)
        .all(...batchIds) as Array<{ id: string; event_id: string }>
      for (const factRow of factRows) {
        if (obligationText.includes(factRow.id)) protectedByFact.add(factRow.event_id)
      }
    }
    const removable = batchIds.filter((id) => !obligationText.includes(id) && !protectedByFact.has(id))
    const protectedCount = batchIds.length - removable.length
    if (removable.length > 0) {
      const cascaded = deleteEvents(db, removable)
      facts += cascaded.facts
      snapshots += cascaded.snapshots
      semanticObjects += cascaded.semanticObjects
      const ph = removable.map(() => "?").join(", ")
      db.prepare(`DELETE FROM chimera_change_file WHERE event_id IN (${ph})`).run(...removable)
      const res = db.prepare(`DELETE FROM chimera_change_event WHERE id IN (${ph})`).run(...removable) as { changes?: number }
      deletedEvents += res.changes ?? 0
    }
    if (rows.length < PRUNE_BATCH_SIZE) break
    eventOffset += protectedCount
  }

  return {
    deletedEvents,
    deletedOracles,
    deletedAuditRuns,
    deletedPredesignRuns,
    facts,
    snapshots,
    semanticObjects,
  }
}

function dropLegacyOverlayTablesFromGraphDb(projectRoot: string, vacuum: boolean): number {
  const auditPath = auditDatabasePath(projectRoot)
  const legacyPath = legacyGraphDatabasePath(projectRoot)
  if (!fs.existsSync(auditPath) || !fs.existsSync(legacyPath) || !hasLegacyOverlayTables(legacyPath)) return 0
  releaseStoreConnection(legacyPath, true)
  releaseStoreConnection(legacyPath, false)
  legacyOverlayProbeCache.delete(legacyPath)
  const lock = new FileLock(path.join(path.dirname(legacyPath), "codegraph.lock"))
  return lock.withLock(() => {
    try {
      const { db } = createDatabase(legacyPath)
      try {
        const tables = (
          db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'chimera_%'").all() as Array<{ name: string }>
        ).map((row) => row.name)
        if (tables.length === 0) return 0
        db.exec("PRAGMA foreign_keys = OFF")
        try {
          db.transaction(() => {
            for (const table of tables) {
              if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) continue
              db.exec(`DROP TABLE IF EXISTS "${table}"`)
            }
            const extTables = new Set(
              (
                db
                  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('codegraph_storage_extension', 'codegraph_storage_extension_migration')")
                  .all() as Array<{ name: string }>
              ).map((row) => row.name),
            )
            if (extTables.has("codegraph_storage_extension_migration")) {
              db.prepare("DELETE FROM codegraph_storage_extension_migration WHERE extension_id = 'chimera'").run()
            }
            if (extTables.has("codegraph_storage_extension")) {
              db.prepare("DELETE FROM codegraph_storage_extension WHERE id = 'chimera'").run()
            }
          })()
        } finally {
          db.exec("PRAGMA foreign_keys = ON")
        }
        if (vacuum) {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
          db.exec("VACUUM")
        }
        return tables.length
      } finally {
        try {
          db.close()
        } catch {
          // ignore close errors during legacy cleanup
        }
      }
    } catch {
      return 0
    } finally {
      legacyOverlayProbeCache.delete(legacyPath)
    }
  })
}

export async function compactCommittedChangeEvidence(projectRoot: string, options: CommittedEvidenceCompactionOptions = {}): Promise<CommittedEvidenceCompactionResult> {
  const initialDbPath = databaseStorePath(projectRoot)
  const dryRun = options.dryRun ?? true
  const vacuum = !dryRun && (options.vacuum ?? false)
  const dbBytesBefore = await fileBytes(initialDbPath)
  const head = await gitHead(projectRoot)
  if (!head) {
    return {
      projectRoot,
      dbPath: initialDbPath,
      dryRun,
      vacuum,
      candidateEvents: 0,
      compactedEvents: 0,
      deletedFacts: 0,
      deletedSemanticSnapshots: 0,
      deletedSemanticObjects: 0,
      rewrittenFactPayloads: 0,
      summariesWritten: 0,
      dbBytesBefore,
      dbBytesAfter: dbBytesBefore,
    }
  }

  const result = dryRun
    ? await withReadOnlyDb(projectRoot, (db) => ({ candidates: compactionCandidates(db, options) }))
    : await withDb(projectRoot, (db) => ({ candidates: compactionCandidates(db, options) }))
  const activeDbPath = databaseStorePath(projectRoot)
  const candidates = result?.candidates ?? []
  const committed = [] as typeof candidates
  for (const candidate of candidates) {
    if (await gitFilesCommitted(projectRoot, candidate.files)) committed.push(candidate)
  }

  if (dryRun) {
    return {
      projectRoot,
      dbPath: activeDbPath,
      dryRun,
      vacuum,
      commit: head.commit,
      tree: head.tree,
      candidateEvents: candidates.length,
      compactedEvents: committed.length,
      deletedFacts: 0,
      deletedSemanticSnapshots: 0,
      deletedSemanticObjects: 0,
      rewrittenFactPayloads: 0,
      summariesWritten: 0,
      dbBytesBefore,
      dbBytesAfter: dbBytesBefore,
    }
  }

  if (committed.length === 0) {
    const emptyCleanup = await withWriteDb(projectRoot, (db) => {
      const rewrittenFactPayloads = rewriteStoredFactPayloads(db)
      const pruned = pruneAgedAuditTables(db, options)
      return { rewrittenFactPayloads, pruned }
    })
    await withDb(projectRoot, (db) => {
      db.exec("PRAGMA incremental_vacuum(200)")
      if (vacuum) {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
        db.exec("VACUUM")
      }
      return true
    })
    const droppedLegacyOverlayTables = dropLegacyOverlayTablesFromGraphDb(projectRoot, vacuum)
    return {
      projectRoot,
      dbPath: activeDbPath,
      dryRun,
      vacuum,
      commit: head.commit,
      tree: head.tree,
      candidateEvents: candidates.length,
      compactedEvents: 0,
      deletedFacts: emptyCleanup?.pruned.facts ?? 0,
      deletedSemanticSnapshots: emptyCleanup?.pruned.snapshots ?? 0,
      deletedSemanticObjects: emptyCleanup?.pruned.semanticObjects ?? 0,
      rewrittenFactPayloads: emptyCleanup?.rewrittenFactPayloads ?? 0,
      summariesWritten: 0,
      deletedEvents: emptyCleanup?.pruned.deletedEvents ?? 0,
      deletedOracles: emptyCleanup?.pruned.deletedOracles ?? 0,
      deletedAuditRuns: emptyCleanup?.pruned.deletedAuditRuns ?? 0,
      deletedPredesignRuns: emptyCleanup?.pruned.deletedPredesignRuns ?? 0,
      droppedLegacyOverlayTables,
      dbBytesBefore,
      dbBytesAfter: await fileBytes(activeDbPath),
    }
  }

  const compactedAt = options.now ?? new Date().toISOString()
  const summary = commitChangeSummary({
    head,
    oracleIDs: committed.flatMap((candidate) => candidate.oracleIDs),
    mutationIDs: committed.map((candidate) => candidate.eventID),
    changeIDs: committed.flatMap((candidate) => candidate.changeIDs),
    files: committed.flatMap((candidate) => candidate.files),
    facts: committed.flatMap((candidate) => candidate.facts),
    compactedAt,
  })
  const cleanup = await withWriteDb(projectRoot, (db) => {
    const rewrittenFactPayloads = rewriteStoredFactPayloads(db)
    writeCommitChangeSummary(db, summary)
    const deleted = deleteEvents(db, committed.map((candidate) => candidate.eventID))
    const pruned = pruneAgedAuditTables(db, options)
    return {
      summariesWritten: 1,
      rewrittenFactPayloads,
      facts: deleted.facts + pruned.facts,
      snapshots: deleted.snapshots + pruned.snapshots,
      semanticObjects: deleted.semanticObjects + pruned.semanticObjects,
      deletedEvents: pruned.deletedEvents,
      deletedOracles: pruned.deletedOracles,
      deletedAuditRuns: pruned.deletedAuditRuns,
      deletedPredesignRuns: pruned.deletedPredesignRuns,
    }
  })

  await withDb(projectRoot, (db) => {
    db.exec("PRAGMA incremental_vacuum(200)")
    if (vacuum) {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
      db.exec("VACUUM")
    }
    return true
  })
  const droppedLegacyOverlayTables = dropLegacyOverlayTablesFromGraphDb(projectRoot, vacuum)

  return {
    projectRoot,
    dbPath: activeDbPath,
    dryRun,
    vacuum,
    commit: head.commit,
    tree: head.tree,
    candidateEvents: candidates.length,
    compactedEvents: committed.length,
    deletedFacts: cleanup?.facts ?? 0,
    deletedSemanticSnapshots: cleanup?.snapshots ?? 0,
    deletedSemanticObjects: cleanup?.semanticObjects ?? 0,
    rewrittenFactPayloads: cleanup?.rewrittenFactPayloads ?? 0,
    summariesWritten: cleanup?.summariesWritten ?? 0,
    deletedEvents: cleanup?.deletedEvents ?? 0,
    deletedOracles: cleanup?.deletedOracles ?? 0,
    deletedAuditRuns: cleanup?.deletedAuditRuns ?? 0,
    deletedPredesignRuns: cleanup?.deletedPredesignRuns ?? 0,
    droppedLegacyOverlayTables,
    dbBytesBefore,
    dbBytesAfter: await fileBytes(activeDbPath),
  }
}

export async function readCommitChangeSummaries(projectRoot: string, options: { limit?: number } = {}) {
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)))
  const records = await withDb(projectRoot, (db) =>
    (db.prepare(`
      SELECT payload_json
      FROM chimera_commit_change_summary
      ORDER BY compacted_at DESC, id DESC
      LIMIT ?
    `).all(limit) as PayloadRow[])
      .flatMap((row) => parseJson<CommitChangeSummary>(row.payload_json)),
  )
  return records ?? []
}

function writeObligationToDb<T extends ObligationLike>(db: ChimeraDb, item: T, runID?: string, mode: "ignore" | "replace" = "replace") {
  db.prepare(`
    INSERT OR ${mode === "ignore" ? "IGNORE" : "REPLACE"} INTO chimera_audit_obligation (
      id,
      run_id,
      fingerprint,
      status,
      target,
      risk,
      classification,
      reason,
      evidence,
      payload_json,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    item.id,
    runID ?? null,
    item.fingerprint,
    item.status,
    item.target,
    item.risk,
    item.classification ?? null,
    item.reason,
    item.evidence,
    safeJson(item),
    item.createdAt,
    item.updatedAt,
  )
}

export async function readPersistentObligationStore<T extends ObligationLike>(
  projectRoot: string,
  artifact: string,
  fallback: ObligationStoreLike<T>,
) {
  // Pure read: legacy obligations are no longer imported on read. The JSONL
  // artifact stays the fallback when the store is unavailable.
  const store = await withDb(projectRoot, (db) => ({
    schemaVersion: 1 as const,
    obligations: (db.prepare("SELECT payload_json FROM chimera_audit_obligation ORDER BY created_at ASC, id ASC").all() as PayloadRow[])
      .flatMap((row) => parseJson<T>(row.payload_json)),
  }))
  return store ?? (await readJson<ObligationStoreLike<T>>(artifact, fallback))
}

/**
 * Read-only variant of readPersistentObligationStore for cross-project queries:
 * never opens the store read-write and never backfills legacy obligations into
 * the target db. Falls back to the legacy artifact when the db is unavailable.
 */
export async function readPersistentObligationStoreReadOnly<T extends ObligationLike>(
  projectRoot: string,
  artifact: string,
  fallback: ObligationStoreLike<T>,
) {
  const store = await withReadOnlyDb(projectRoot, (db) => ({
    schemaVersion: 1 as const,
    obligations: (db.prepare("SELECT payload_json FROM chimera_audit_obligation ORDER BY created_at ASC, id ASC").all() as PayloadRow[])
      .flatMap((row) => parseJson<T>(row.payload_json)),
  }))
  return store ?? (await readJson<ObligationStoreLike<T>>(artifact, fallback))
}

export async function writePersistentObligationStore<T extends ObligationLike>(
  projectRoot: string,
  artifact: string,
  store: ObligationStoreLike<T>,
  runID?: string,
) {
  const wrote = await withWriteDb(projectRoot, (db) => {
    db.transaction(() => {
      db.prepare("DELETE FROM chimera_audit_obligation").run()
      for (const item of store.obligations) writeObligationToDb(db, item, runID)
    })()
    return true
  })
  if (wrote) return
  await mkdir(path.dirname(artifact), { recursive: true })
  await Bun.write(artifact, `${safeJson(store)}\n`)
}

export * as ChimeraStore from "./store"
