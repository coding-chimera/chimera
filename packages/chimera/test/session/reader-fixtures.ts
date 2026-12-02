// Reader DB-oracle fixture corpus (W3 stage1).
//
// Pure data: this module only describes session/message/part row sets plus the
// reader queries to run against them. It is imported by the generator
// (reader-fixtures.gen.test.ts) and, in stage2, by the TS/Rust dual-arm parity
// harness. Do NOT import src/ here — the case definitions must stay data-only
// so both arms can consume them without side effects.
//
// Shape follows CONTRACT-reader.md §3.1/§3.3. Rows carry the minimal column set
// of `session.sql.ts:80-126` (`id, session_id/message_id, time_created,
// time_updated, data`); `data` excludes the ambient id/sessionID/messageID
// fields because the columns provide them.
//
// Content discipline (§7): neutral `ses_test_*` / `msg_test_*` / `prt_test_*`
// ids, `test-provider` / `test-model`, no internal identifiers, credentials, or
// host-specific paths.

export const FIXTURE_PROJECT_ID = "proj_readerfixture"
export const FIXTURE_WORKTREE = "/tmp/chimera-reader-fixture"
export const FIXTURE_DIRECTORY = "/tmp/chimera-reader-fixture"

/** Deterministic 1x1 transparent PNG, base64 payload only. */
export const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
export const TINY_PNG_URL = `data:image/png;base64,${TINY_PNG_BASE64}`

/** Deterministic ASCII payload builder; `bytes` is exact because the unit is 16 bytes. */
export function largeToolOutput(bytes: number) {
  const unit = "0123456789abcdef"
  const full = unit.repeat(Math.floor(bytes / unit.length))
  return full + unit.slice(0, bytes % unit.length)
}

export type FixtureProject = {
  id: string
  worktree: string
  sandboxes: string[]
  time_created: number
  time_updated: number
}

export type FixtureSession = {
  id: string
  project_id: string
  slug: string
  directory: string
  title: string
  version: string
  time_created: number
  time_updated: number
}

export type FixtureMessage = {
  id: string
  time_created: number
  time_updated: number
  data: Record<string, unknown>
}

export type FixturePart = {
  id: string
  message_id: string
  time_created: number
  time_updated: number
  data: Record<string, unknown>
}

export type FixtureSeed = {
  project: FixtureProject
  session: FixtureSession | null
  messages: FixtureMessage[]
  parts: FixturePart[]
}

export type PageQuery = {
  kind: "page"
  limit: number
  before?: { id: string; time: number }
  prune_compacted?: boolean
  media?: "full" | "omit"
  probe_session?: boolean
  hydrate_batch?: number
}

export type PartsQuery = { kind: "parts"; messageID: string; media?: "full" | "omit" }
export type PartsTailQuery = { kind: "partsTail"; messageID: string; limit: number; media?: "full" | "omit" }
export type RecentQuery = { kind: "recent"; limit: number }
export type StreamQuery = { kind: "stream" }
export type TailQuery = { kind: "tail"; stopMessageID: string; stopMode?: "id-lte" | "id-eq" }
export type CompactionQuery = { kind: "compaction"; remoteCompaction?: "encoded" | "text" }

export type FixtureQuery =
  | PageQuery
  | PartsQuery
  | PartsTailQuery
  | RecentQuery
  | StreamQuery
  | TailQuery
  | CompactionQuery

export type FixtureCase = {
  id: string
  description: string
  seed: FixtureSeed
  queries: FixtureQuery[]
  notes?: string[]
}

export type PerfCase = {
  id: string
  description: string
  bytes: number
  note: string
}

const PROJECT: FixtureProject = {
  id: FIXTURE_PROJECT_ID,
  worktree: FIXTURE_WORKTREE,
  sandboxes: [],
  time_created: 1,
  time_updated: 1,
}

function seed(input: { sessionID: string | null; messages: FixtureMessage[]; parts: FixturePart[] }): FixtureSeed {
  return {
    project: PROJECT,
    session: input.sessionID
      ? {
          id: input.sessionID,
          project_id: FIXTURE_PROJECT_ID,
          slug: "reader-fixture",
          directory: FIXTURE_DIRECTORY,
          title: "Reader Fixture",
          version: "test",
          time_created: 1,
          time_updated: 1,
        }
      : null,
    messages: input.messages,
    parts: input.parts,
  }
}

function userData(created: number) {
  return {
    role: "user",
    time: { created },
    agent: "test-agent",
    model: { providerID: "test-provider", modelID: "test-model" },
    tools: {},
  }
}

function assistantData(
  created: number,
  parentID: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    role: "assistant",
    time: { created, completed: created + 1 },
    parentID,
    modelID: "test-model",
    providerID: "test-provider",
    mode: "",
    agent: "test-agent",
    path: { cwd: "/test/project", root: "/test/project" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...extra,
  }
}

function userMessage(id: string, created: number): FixtureMessage {
  return { id, time_created: created, time_updated: created, data: userData(created) }
}

function assistantMessage(
  id: string,
  created: number,
  parentID: string,
  extra: Record<string, unknown> = {},
): FixtureMessage {
  return { id, time_created: created, time_updated: created, data: assistantData(created, parentID, extra) }
}

function textPart(id: string, messageID: string, created: number, text: string): FixturePart {
  return {
    id,
    message_id: messageID,
    time_created: created,
    time_updated: created,
    data: { type: "text", text },
  }
}

function filePart(
  id: string,
  messageID: string,
  sessionID: string,
  created: number,
  url: string,
): FixturePart {
  return {
    id,
    message_id: messageID,
    time_created: created,
    time_updated: created,
    data: { type: "file", mime: "image/png", filename: "pixel.png", url },
  }
}

function toolPart(input: {
  id: string
  messageID: string
  created: number
  callID: string
  tool: string
  output: string
  compacted?: number
  attachments?: { id: string; sessionID: string; messageID: string; url: string }[]
}): FixturePart {
  return {
    id: input.id,
    message_id: input.messageID,
    time_created: input.created,
    time_updated: input.created,
    data: {
      type: "tool",
      callID: input.callID,
      tool: input.tool,
      state: {
        status: "completed",
        input: { command: "test-command" },
        output: input.output,
        title: "test tool",
        metadata: {},
        time: { start: input.created, end: input.created + 1, ...(input.compacted ? { compacted: input.compacted } : {}) },
        ...(input.attachments
          ? {
              attachments: input.attachments.map((item) => ({
                id: item.id,
                sessionID: item.sessionID,
                messageID: item.messageID,
                type: "file",
                mime: "image/png",
                filename: "attachment.png",
                url: item.url,
              })),
            }
          : {}),
      },
    },
  }
}

function compactionPart(
  id: string,
  messageID: string,
  created: number,
  input: { tailStartID?: string; remote?: "openai" | "provider" } = {},
): FixturePart {
  const remote =
    input.remote === "provider"
      ? {
          providerID: "test-provider",
          endpoint: "provider",
          driver: "codex-responses",
          profile: "codex-responses",
          implementation: "responses_compaction_v2",
          modelID: "test-model",
          wireModelID: "test-wire-model",
          replay: {
            format: "responses_compaction_v1",
            wire_api: "responses",
            compatibility_key: "test-binding",
          },
          output: [{ type: "compaction", encrypted_content: "encrypted-test" }],
        }
      : input.remote === "openai"
        ? {
            providerID: "openai",
            endpoint: "codex",
            implementation: "responses_compaction_v2",
            modelID: "test-model",
            output: [{ type: "compaction", encrypted_content: "encrypted-test" }],
          }
        : undefined
  return {
    id,
    message_id: messageID,
    time_created: created,
    time_updated: created,
    data: {
      type: "compaction",
      auto: true,
      ...(input.tailStartID ? { tail_start_id: input.tailStartID } : {}),
      ...(remote ? { remote } : {}),
    },
  }
}

function id(n: number, width = 4) {
  return String(n).padStart(width, "0")
}

// ---------------------------------------------------------------------------
// page-boundary-120: every pagination boundary plus an exact cross-page chain.
// ---------------------------------------------------------------------------
const pageBoundary = (() => {
  const messages: FixtureMessage[] = []
  const parts: FixturePart[] = []
  for (let i = 1; i <= 120; i++) {
    const messageID = `msg_test_${id(i)}`
    messages.push(userMessage(messageID, 1000 + i))
    parts.push(textPart(`prt_test_${id(i)}_a`, messageID, 1000 + i, `message ${id(i)}`))
  }
  return { messages, parts }
})()

const pageBoundaryCase: FixtureCase = {
  id: "page-boundary-120",
  description: "120-message session: limit boundaries 1/2/19/20/21/50/51 and an exact three-page cursor chain",
  seed: seed({ sessionID: "ses_test_page_boundary", ...pageBoundary }),
  queries: [
    ...[1, 2, 19, 20, 21, 50, 51].map((limit) => ({ kind: "page" as const, limit })),
    { kind: "page", limit: 50 },
    { kind: "page", limit: 50, before: { id: "msg_test_0071", time: 1071 } },
    { kind: "page", limit: 50, before: { id: "msg_test_0021", time: 1021 } },
  ],
  notes: [
    "Newest 50 messages are msg_test_0071..msg_test_0120; the cursor tail is msg_test_0071.",
    "Second page continues at msg_test_0070..msg_test_0021; third page msg_test_0020..msg_test_0001 with more=false.",
  ],
}

// ---------------------------------------------------------------------------
// sort-tie: equal time_created, ordering must fall back to id ascending.
// ---------------------------------------------------------------------------
const sortTieCase: FixtureCase = {
  id: "sort-tie",
  description: "six messages sharing time_created=2000; (time_created,id) ordering is id-ascending",
  seed: seed({
    sessionID: "ses_test_sort_tie",
    messages: Array.from({ length: 6 }, (_, i) => userMessage(`msg_test_${id(i + 1)}`, 2000)),
    parts: Array.from({ length: 6 }, (_, i) =>
      textPart(`prt_test_${id(i + 1)}_a`, `msg_test_${id(i + 1)}`, 2000, `tie ${id(i + 1)}`),
    ),
  }),
  queries: [
    { kind: "page", limit: 2 },
    { kind: "page", limit: 2, before: { id: "msg_test_0005", time: 2000 } },
    { kind: "page", limit: 2, before: { id: "msg_test_0003", time: 2000 } },
  ],
}

// ---------------------------------------------------------------------------
// unicode: CJK/emoji text and part ids; part order is UTF-8 byte order.
// ---------------------------------------------------------------------------
const unicodeCase: FixtureCase = {
  id: "unicode",
  description: "CJK/emoji text and part ids; part order follows UTF-8 byte order",
  seed: seed({
    sessionID: "ses_test_unicode",
    messages: [
      userMessage("msg_test_0001", 7001),
      userMessage("msg_test_0002", 7002),
    ],
    parts: [
      // Inserted out of order on purpose.
      textPart("prt_test_0001_中文", "msg_test_0001", 7001, "中文测试 😀 café"),
      textPart("prt_test_0001_😀", "msg_test_0001", 7001, "emoji 😀😀"),
      textPart("prt_test_0001_ascii", "msg_test_0001", 7001, "plain"),
      textPart("prt_test_0002_中文", "msg_test_0002", 7002, "第二段"),
    ],
  }),
  queries: [
    { kind: "page", limit: 10 },
    { kind: "parts", messageID: "msg_test_0001" },
    { kind: "partsTail", messageID: "msg_test_0001", limit: 2 },
  ],
  notes: ["Expected part order for msg_test_0001: ascii, 中文, 😀 (ASCII < U+4E2D < U+1F600 in UTF-8 bytes)."],
}

// ---------------------------------------------------------------------------
// large-tool-64k: 64KB deterministic tool output must round-trip through golden.
// ---------------------------------------------------------------------------
const largeTool64kCase: FixtureCase = {
  id: "large-tool-64k",
  description: "assistant tool part with a deterministic 64KB output carried into the transcript golden",
  seed: seed({
    sessionID: "ses_test_large_tool",
    messages: [
      userMessage("msg_test_0001", 9001),
      assistantMessage("msg_test_0002", 9002, "msg_test_0001"),
    ],
    parts: [
      textPart("prt_test_0001_a", "msg_test_0001", 9001, "run the large tool"),
      toolPart({
        id: "prt_test_0002_tool",
        messageID: "msg_test_0002",
        created: 9002,
        callID: "call-large",
        tool: "bash",
        output: largeToolOutput(64 * 1024),
      }),
    ],
  }),
  queries: [
    { kind: "page", limit: 10 },
    { kind: "parts", messageID: "msg_test_0002" },
  ],
  notes: ["64KB per CONTRACT-reader.md §6 decision 7; the 2MB variant is a perf-only fixture."],
}

// ---------------------------------------------------------------------------
// media-image: data: URLs on a FilePart and on a completed tool attachment.
// ---------------------------------------------------------------------------
const mediaImageCase: FixtureCase = {
  id: "media-image",
  description: "deterministic data:image/png URLs on FilePart.url and ToolStateCompleted.attachments; full and omit modes",
  seed: seed({
    sessionID: "ses_test_media",
    messages: [
      userMessage("msg_test_0001", 8001),
      assistantMessage("msg_test_0002", 8002, "msg_test_0001"),
    ],
    parts: [
      filePart("prt_test_0001_file", "msg_test_0001", "ses_test_media", 8001, TINY_PNG_URL),
      toolPart({
        id: "prt_test_0002_tool",
        messageID: "msg_test_0002",
        created: 8002,
        callID: "call-media",
        tool: "read",
        output: "attachment captured",
        attachments: [
          { id: "prt_test_0002_att0", sessionID: "ses_test_media", messageID: "msg_test_0002", url: TINY_PNG_URL },
        ],
      }),
    ],
  }),
  queries: [
    { kind: "page", limit: 10, media: "full" },
    { kind: "parts", messageID: "msg_test_0002", media: "full" },
    { kind: "page", limit: 10, media: "omit" },
    { kind: "parts", messageID: "msg_test_0002", media: "omit" },
  ],
  notes: [
    "omit queries are deferred to stage2 dual-arm comparison: the live TS reader has no media option yet.",
    "Expected omit placeholders (CONTRACT §2.4): FilePart -> chimera-media://omitted/prt_test_0001_file/self; attachment -> chimera-media://omitted/prt_test_0002_tool/0.",
    "Sidecar MediaOmission.bytes counts UTF-8 bytes of the original data URL.",
  ],
}

// ---------------------------------------------------------------------------
// compaction-local: tail_start_id boundary reorder + compacted tool prune.
// ---------------------------------------------------------------------------
const compactionLocalCase: FixtureCase = {
  id: "compaction-local",
  description: "local compaction with tail_start_id; compacted tool output is cleared and attachments dropped on the pruned read chain",
  seed: seed({
    sessionID: "ses_test_compaction_local",
    messages: [
      userMessage("msg_test_0001", 1),
      assistantMessage("msg_test_0002", 2, "msg_test_0001"),
      userMessage("msg_test_0003", 3),
      assistantMessage("msg_test_0004", 4, "msg_test_0003"),
      userMessage("msg_test_0005", 5),
      assistantMessage("msg_test_0006", 6, "msg_test_0005", { summary: true, finish: "stop" }),
    ],
    parts: [
      textPart("prt_test_0001_a", "msg_test_0001", 1, "pre-tail history"),
      textPart("prt_test_0002_a", "msg_test_0002", 2, "pre-tail answer"),
      textPart("prt_test_0003_a", "msg_test_0003", 3, "retained tail question"),
      textPart("prt_test_0004_a", "msg_test_0004", 4, "retained tail answer"),
      toolPart({
        id: "prt_test_0004_fresh",
        messageID: "msg_test_0004",
        created: 4,
        callID: "call-fresh",
        tool: "bash",
        output: "fresh tool output that must survive the projection",
      }),
      toolPart({
        id: "prt_test_0004_compacted",
        messageID: "msg_test_0004",
        created: 4,
        callID: "call-compacted",
        tool: "read",
        output: largeToolOutput(64 * 1024),
        compacted: 10,
        attachments: [
          {
            id: "prt_test_0004_att0",
            sessionID: "ses_test_compaction_local",
            messageID: "msg_test_0004",
            url: TINY_PNG_URL,
          },
        ],
      }),
      compactionPart("prt_test_0005_compaction", "msg_test_0005", 5, { tailStartID: "msg_test_0003" }),
      textPart("prt_test_0006_summary", "msg_test_0006", 6, "summary of the retained tail"),
    ],
  }),
  queries: [
    { kind: "stream" },
    { kind: "compaction" },
    { kind: "page", limit: 10, prune_compacted: true },
    { kind: "parts", messageID: "msg_test_0004" },
    { kind: "partsTail", messageID: "msg_test_0004", limit: 2 },
  ],
  notes: [
    "compaction golden expects [msg_test_0005, msg_test_0006, msg_test_0003, msg_test_0004] with the compacted tool output replaced by CLEARED_TOOL_OUTPUT and attachments removed.",
    "page prune_compacted=true is deferred to stage2; the live TS page() does not prune.",
    "parts/partsTail are the unpruned row projection and must keep the original 64KB output.",
  ],
}

// ---------------------------------------------------------------------------
// compaction-remote: remote compaction part; remoteCompaction=text drops the pair.
// ---------------------------------------------------------------------------
const compactionRemoteCase: FixtureCase = {
  id: "compaction-remote",
  description: "remote compaction part; remoteCompaction=text removes the remote pair from the view",
  seed: seed({
    sessionID: "ses_test_compaction_remote",
    messages: [
      userMessage("msg_test_0001", 1),
      assistantMessage("msg_test_0002", 2, "msg_test_0001"),
      userMessage("msg_test_0003", 3),
      assistantMessage("msg_test_0004", 4, "msg_test_0003"),
      userMessage("msg_test_0005", 5),
      assistantMessage("msg_test_0006", 6, "msg_test_0005", { summary: true, finish: "stop" }),
    ],
    parts: [
      textPart("prt_test_0001_a", "msg_test_0001", 1, "history one"),
      textPart("prt_test_0002_a", "msg_test_0002", 2, "answer one"),
      textPart("prt_test_0003_a", "msg_test_0003", 3, "history two"),
      textPart("prt_test_0004_a", "msg_test_0004", 4, "answer two"),
      compactionPart("prt_test_0005_compaction", "msg_test_0005", 5, { remote: "openai" }),
      textPart("prt_test_0006_summary", "msg_test_0006", 6, "remote summary"),
    ],
  }),
  queries: [
    { kind: "stream" },
    { kind: "compaction" },
    { kind: "compaction", remoteCompaction: "text" },
  ],
  notes: ["remoteCompaction=text skips the remote compaction user message and its summary."],
}

// ---------------------------------------------------------------------------
// compaction-tail-start: tail_start_id reorder without any compacted tool part.
// ---------------------------------------------------------------------------
const compactionTailStartCase: FixtureCase = {
  id: "compaction-tail-start",
  description: "tail_start_id moves the retained tail ahead of the compaction boundary in the chronological view",
  seed: seed({
    sessionID: "ses_test_compaction_tail",
    messages: [
      userMessage("msg_test_0001", 1),
      assistantMessage("msg_test_0002", 2, "msg_test_0001"),
      userMessage("msg_test_0003", 3),
      assistantMessage("msg_test_0004", 4, "msg_test_0003"),
      userMessage("msg_test_0005", 5),
      assistantMessage("msg_test_0006", 6, "msg_test_0005", { summary: true, finish: "stop" }),
    ],
    parts: [
      textPart("prt_test_0001_a", "msg_test_0001", 1, "dropped history"),
      textPart("prt_test_0002_a", "msg_test_0002", 2, "dropped answer"),
      textPart("prt_test_0003_a", "msg_test_0003", 3, "retained question"),
      textPart("prt_test_0004_a", "msg_test_0004", 4, "retained answer"),
      compactionPart("prt_test_0005_compaction", "msg_test_0005", 5, { tailStartID: "msg_test_0003" }),
      textPart("prt_test_0006_summary", "msg_test_0006", 6, "tail summary"),
    ],
  }),
  queries: [{ kind: "stream" }, { kind: "compaction" }],
}

// ---------------------------------------------------------------------------
// compaction-aborted: aborted summary with real content is replayable.
// ---------------------------------------------------------------------------
const compactionAbortedCase: FixtureCase = {
  id: "compaction-aborted",
  description: "aborted summary carrying real content stays at the compaction boundary",
  seed: seed({
    sessionID: "ses_test_compaction_aborted",
    messages: [
      userMessage("msg_test_0001", 1),
      assistantMessage("msg_test_0002", 2, "msg_test_0001"),
      userMessage("msg_test_0003", 3),
      assistantMessage("msg_test_0004", 4, "msg_test_0003"),
      userMessage("msg_test_0005", 5),
      assistantMessage("msg_test_0006", 6, "msg_test_0005", {
        summary: true,
        finish: "stop",
        error: { name: "MessageAbortedError", data: { message: "Aborted" } },
      }),
    ],
    parts: [
      textPart("prt_test_0001_a", "msg_test_0001", 1, "pre-tail history"),
      textPart("prt_test_0002_a", "msg_test_0002", 2, "pre-tail answer"),
      textPart("prt_test_0003_a", "msg_test_0003", 3, "retained tail question"),
      textPart("prt_test_0004_a", "msg_test_0004", 4, "retained tail answer"),
      compactionPart("prt_test_0005_compaction", "msg_test_0005", 5, { tailStartID: "msg_test_0003" }),
      textPart("prt_test_0006_summary", "msg_test_0006", 6, "aborted summary content"),
    ],
  }),
  queries: [{ kind: "stream" }, { kind: "compaction" }],
}

// ---------------------------------------------------------------------------
// empty-session: session exists but has zero messages.
// ---------------------------------------------------------------------------
const emptySessionCase: FixtureCase = {
  id: "empty-session",
  description: "session row exists with zero messages: page returns an empty page, not NotFound",
  seed: seed({ sessionID: "ses_test_empty", messages: [], parts: [] }),
  queries: [
    { kind: "page", limit: 10, probe_session: true },
    { kind: "stream" },
    { kind: "recent", limit: 5 },
  ],
  notes: ["Native reader must report session_exists=true for the probe page."],
}

// ---------------------------------------------------------------------------
// missing-session: no session row at all -> NotFound.
// ---------------------------------------------------------------------------
const missingSessionCase: FixtureCase = {
  id: "missing-session",
  description: "no session row: page/stream must throw NotFoundError (probe_session distinguishes it from empty)",
  seed: seed({ sessionID: null, messages: [], parts: [] }),
  queries: [
    { kind: "page", limit: 10, probe_session: true },
    { kind: "stream" },
    { kind: "compaction" },
  ],
  notes: ["Native reader must report session_exists=false for the probe page; TS maps it to NotFoundError."],
}

// ---------------------------------------------------------------------------
// no-parts-message: a message row without any part rows.
// ---------------------------------------------------------------------------
const noPartsMessageCase: FixtureCase = {
  id: "no-parts-message",
  description: "message with no part rows hydrates as parts=[]",
  seed: seed({
    sessionID: "ses_test_no_parts",
    messages: [userMessage("msg_test_0001", 11001), userMessage("msg_test_0002", 11002)],
    parts: [textPart("prt_test_0002_a", "msg_test_0002", 11002, "only the second message has parts")],
  }),
  queries: [
    { kind: "page", limit: 10 },
    { kind: "parts", messageID: "msg_test_0001" },
    { kind: "partsTail", messageID: "msg_test_0001", limit: 5 },
  ],
}

// ---------------------------------------------------------------------------
// parts-tail-over: partsTail limit greater than the actual part count.
// ---------------------------------------------------------------------------
const partsTailOverCase: FixtureCase = {
  id: "parts-tail-over",
  description: "partsTail limit larger than the part count returns every part in ascending order",
  seed: seed({
    sessionID: "ses_test_parts_tail",
    messages: [userMessage("msg_test_0001", 12001)],
    parts: [
      textPart("prt_test_0001_a", "msg_test_0001", 12001, "a"),
      textPart("prt_test_0001_b", "msg_test_0001", 12001, "b"),
      textPart("prt_test_0001_c", "msg_test_0001", 12001, "c"),
    ],
  }),
  queries: [
    { kind: "partsTail", messageID: "msg_test_0001", limit: 10 },
    { kind: "partsTail", messageID: "msg_test_0001", limit: 2 },
    { kind: "parts", messageID: "msg_test_0001" },
  ],
}

// ---------------------------------------------------------------------------
// part-id-lexical: parts inserted out of id order, read back in id order.
// ---------------------------------------------------------------------------
const partIdLexicalCase: FixtureCase = {
  id: "part-id-lexical",
  description: "part rows inserted out of order are returned by ascending id (SQLite BINARY/UTF-8 byte order)",
  seed: seed({
    sessionID: "ses_test_part_lexical",
    messages: [userMessage("msg_test_0001", 13001)],
    parts: [
      textPart("prt_test_0001_c", "msg_test_0001", 13001, "c"),
      textPart("prt_test_0001_a", "msg_test_0001", 13001, "a"),
      textPart("prt_test_0001_d", "msg_test_0001", 13001, "d"),
      textPart("prt_test_0001_b", "msg_test_0001", 13001, "b"),
    ],
  }),
  queries: [
    { kind: "parts", messageID: "msg_test_0001" },
    { kind: "partsTail", messageID: "msg_test_0001", limit: 2 },
  ],
}

// ---------------------------------------------------------------------------
// cross-page: explicit first-page more=true / second-page cursor handoff.
// ---------------------------------------------------------------------------
const crossPageCase: FixtureCase = {
  id: "cross-page",
  description: "five messages read as a three-page cursor chain; first page more=true and next is exact",
  seed: seed({
    sessionID: "ses_test_cross_page",
    messages: Array.from({ length: 5 }, (_, i) => userMessage(`msg_test_${id(i + 1)}`, 3000 + i + 1)),
    parts: Array.from({ length: 5 }, (_, i) =>
      textPart(`prt_test_${id(i + 1)}_a`, `msg_test_${id(i + 1)}`, 3000 + i + 1, `page ${id(i + 1)}`),
    ),
  }),
  queries: [
    { kind: "page", limit: 2 },
    { kind: "page", limit: 2, before: { id: "msg_test_0004", time: 3004 } },
    { kind: "page", limit: 2, before: { id: "msg_test_0002", time: 3002 } },
  ],
  notes: ["Page 1 = [0004,0005], page 2 = [0002,0003], page 3 = [0001] with more=false."],
}

// ---------------------------------------------------------------------------
// recent-tail: bounded newest window and a stop-predicate suffix read.
// ---------------------------------------------------------------------------
const recentTailCase: FixtureCase = {
  id: "recent-tail",
  description: "recent(limit) returns the newest window oldest-first; tail stops at the id boundary",
  seed: seed({
    sessionID: "ses_test_recent_tail",
    messages: Array.from({ length: 10 }, (_, i) => userMessage(`msg_test_${id(i + 1)}`, 4000 + i + 1)),
    parts: Array.from({ length: 10 }, (_, i) =>
      textPart(`prt_test_${id(i + 1)}_a`, `msg_test_${id(i + 1)}`, 4000 + i + 1, `msg ${id(i + 1)}`),
    ),
  }),
  queries: [
    { kind: "recent", limit: 3 },
    { kind: "tail", stopMessageID: "msg_test_0005", stopMode: "id-lte" },
    { kind: "tail", stopMessageID: "msg_test_0001", stopMode: "id-lte" },
  ],
}

export const cases: FixtureCase[] = [
  pageBoundaryCase,
  sortTieCase,
  unicodeCase,
  largeTool64kCase,
  mediaImageCase,
  compactionLocalCase,
  compactionRemoteCase,
  compactionTailStartCase,
  compactionAbortedCase,
  emptySessionCase,
  missingSessionCase,
  noPartsMessageCase,
  partsTailOverCase,
  partIdLexicalCase,
  crossPageCase,
  recentTailCase,
]

/**
 * Perf-only fixtures (CONTRACT §6 decision 7): the 2MB payload must never enter
 * a golden or a committed case seed. The generator records only its exact byte
 * length and SHA-256; consumers rebuild the text from `largeToolOutput(bytes)`.
 */
export const perfCases: PerfCase[] = [
  {
    id: "perf-large-tool-2mb",
    description: "2MB deterministic tool output for the object-vs-JSON.parse performance gate",
    bytes: 2 * 1024 * 1024,
    note: "Perf only: no golden and no committed seed. Rebuild with largeToolOutput(bytes) from reader-fixtures.ts.",
  },
]