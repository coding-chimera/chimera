import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"

// HarnessMM ledger. Every table is append-only except `harnessmm_node`, whose
// state/call_id/receipt_hash columns are the current projection of an
// append-only state history; `updated_at` records the last transition.
// `plan_json` on harnessmm_bank is the compiled immutable graph content; node
// rows carry only the mutable dispatch state.

export const CallbackTable = sqliteTable(
  "harnessmm_callback",
  {
    id: text().primaryKey(),
    session_id: text().notNull(),
    turn_key: text().notNull(),
    route_hash: text().notNull(),
    epoch: text().notNull(),
    tool: text().notNull(),
    args_hash: text().notNull(),
    created_at: integer().notNull(),
  },
  (table) => [index("harnessmm_callback_session_idx").on(table.session_id, table.created_at)],
)

export const RequestTable = sqliteTable(
  "harnessmm_request",
  {
    id: text().primaryKey(),
    session_id: text().notNull(),
    message_id: text().notNull(),
    call_id: text(),
    category: text().notNull(),
    provider_id: text().notNull(),
    model_id: text().notNull(),
    kind: text().notNull(),
    started_at: integer().notNull(),
    finished_at: integer(),
    status: text().notNull(),
    created_at: integer().notNull(),
  },
  (table) => [
    index("harnessmm_request_session_idx").on(table.session_id, table.started_at),
    index("harnessmm_request_call_idx").on(table.call_id),
  ],
)

export const UsageTable = sqliteTable(
  "harnessmm_usage",
  {
    id: text().primaryKey(),
    request_id: text().notNull(),
    session_id: text().notNull(),
    message_id: text().notNull(),
    input_tokens: integer().notNull(),
    cache_read: integer().notNull(),
    cache_write: integer().notNull(),
    output_tokens: integer().notNull(),
    reasoning_tokens: integer().notNull(),
    created_at: integer().notNull(),
  },
  (table) => [index("harnessmm_usage_session_idx").on(table.session_id, table.created_at)],
)

export const CertificateTable = sqliteTable(
  "harnessmm_certificate",
  {
    id: text().primaryKey(),
    graph_hash: text().notNull(),
    decision_id: text().notNull(),
    predecessor_receipt: text().notNull(),
    exact_args_json: text().notNull(),
    tool_receipt_hash: text().notNull(),
    bypassed_callback_id: text().notNull(),
    guard_json: text().notNull(),
    slow_calls_before: integer().notNull(),
    slow_calls_after: integer().notNull(),
    verified_absent: integer({ mode: "boolean" }).notNull(),
    epoch: text().notNull(),
    created_at: integer().notNull(),
  },
  (table) => [
    index("harnessmm_certificate_graph_idx").on(table.graph_hash, table.created_at),
    index("harnessmm_certificate_callback_idx").on(table.bypassed_callback_id),
  ],
)

export const BankTable = sqliteTable(
  "harnessmm_bank",
  {
    graph_hash: text().primaryKey(),
    session_id: text().notNull(),
    turn_key: text().notNull(),
    route_hash: text().notNull(),
    epoch: text().notNull(),
    anchor_hash: text().notNull(),
    plan_json: text().notNull(),
    created_at: integer().notNull(),
  },
  (table) => [index("harnessmm_bank_key_idx").on(table.session_id, table.turn_key, table.route_hash, table.epoch)],
)

export const NodeTable = sqliteTable(
  "harnessmm_node",
  {
    graph_hash: text().notNull(),
    node_id: text().notNull(),
    state: text().notNull(),
    call_id: text(),
    receipt_hash: text(),
    created_at: integer().notNull(),
    updated_at: integer().notNull(),
  },
  (table) => [primaryKey({ columns: [table.graph_hash, table.node_id] })],
)

export const PrefixTable = sqliteTable(
  "harnessmm_prefix",
  {
    id: text().primaryKey(),
    session_id: text().notNull(),
    message_id: text().notNull(),
    segment_key: text().notNull(),
    segment_hash: text().notNull(),
    prefix_hash: text().notNull(),
    created_at: integer().notNull(),
  },
  (table) => [index("harnessmm_prefix_session_idx").on(table.session_id, table.created_at)],
)

export const BriefEvidenceTable = sqliteTable(
  "harnessmm_brief_evidence",
  {
    id: text().primaryKey(),
    session_id: text().notNull(),
    graph_hash: text().notNull(),
    certificate_id: text().notNull(),
    commitment_index: integer(),
    commitment_hash: text(),
    tool: text().notNull(),
    exit_code: integer(),
    created_at: integer().notNull(),
  },
  (table) => [index("harnessmm_brief_evidence_graph_idx").on(table.graph_hash, table.created_at)],
)
