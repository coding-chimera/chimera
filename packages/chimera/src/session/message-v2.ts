import { BusEvent } from "@/bus/bus-event"
import path from "path"
import { fileURLToPath } from "url"
import { SessionID, MessageID, PartID } from "@/contracts/session-ids"
import z from "zod"
import { NamedError } from "@opencode-ai/core/util/error"
import { APICallError, TypeValidationError, convertToModelMessages, LoadAPIKeyError, type ModelMessage, type UIMessage } from "ai"
import { LSP } from "@/lsp/lsp"
import { Snapshot } from "@/snapshot"
import { SyncEvent } from "../sync"
import { Database } from "@/storage/db"
import { NotFoundError } from "@/storage/storage"
import { and, desc, eq, inArray, lt, or, sql } from "drizzle-orm"
import { MessageTable, PartTable, SessionTable } from "@/storage/tables/session.sql"
import { SessionPartReconcile } from "./part-reconcile"
import { SessionDataPlane } from "./data-plane"
import { Flag } from "@opencode-ai/core/flag/flag"
import * as ProviderError from "@/provider/error"
import { iife } from "@/util/iife"
import { errorMessage } from "@/util/error"
import { isMedia } from "@/util/media"
import type { SystemError } from "bun"
import type { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "@/provider/schema"
import { Effect, Schema, Types } from "effect"
import { ToolSpool } from "@/util/tool-spool"
import { LiveToolParts } from "./live-tool-parts"
import { zod, ZodOverride } from "@/util/effect-zod"
import { NonNegativeInt, withStatics } from "@/util/schema"
import {
  AbortedError,
  APIError,
  AssistantErrorSchema,
  AuthError,
  ContextOverflowError,
  OutputLengthError,
  StructuredOutputError,
  type AssistantError,
} from "./error-event"
export { AbortedError, APIError, AuthError, ContextOverflowError, OutputLengthError, StructuredOutputError }
import * as EffectLogger from "@opencode-ai/core/effect/logger"
import { encodeRemoteCompactionInput } from "./remote-compaction-codec"

/** Error shape thrown by Bun's fetch() when gzip/br decompression fails mid-stream */
interface FetchDecompressionError extends Error {
  code: "ZlibError"
  errno: number
  path: string
}

export const SYNTHETIC_ATTACHMENT_PROMPT = "Attached image(s) from tool result:"
export { isMedia }


/** Legacy cap for stored message-level summary diffs; new writes store none. */
export const MAX_STORED_MESSAGE_SUMMARY_BYTES = 1024 * 1024
const MAX_LAZY_PDF_BYTES = 32 * 1024 * 1024

function hydrateAttachmentUrl(
  attachment: { mime: string; url: string; filename?: string },
  model: Provider.Model,
): Effect.Effect<{ kind: "file"; url: string } | { kind: "unavailable"; text: string }> {
  if (attachment.mime !== "application/pdf" || !attachment.url.startsWith("file://")) {
    return Effect.succeed({ kind: "file", url: attachment.url })
  }
  if (!model.capabilities.input.pdf) {
    return Effect.succeed({ kind: "file", url: attachment.url })
  }
  const fallbackName = attachment.filename
  return Effect.tryPromise(async () => {
    const filePath = fileURLToPath(attachment.url)
    const file = Bun.file(filePath)
    if (!(await file.exists())) {
      return {
        kind: "unavailable" as const,
        text: `[PDF attachment unavailable: ${fallbackName ?? path.basename(filePath)} could not be read from disk]`,
      }
    }
    if (file.size > MAX_LAZY_PDF_BYTES) {
      return {
        kind: "unavailable" as const,
        text: `[PDF attachment unavailable: ${fallbackName ?? path.basename(filePath)} exceeds ${MAX_LAZY_PDF_BYTES} bytes]`,
      }
    }
    const buf = await file.arrayBuffer()
    return {
      kind: "file" as const,
      url: `data:application/pdf;base64,${Buffer.from(buf).toString("base64")}`,
    }
  }).pipe(
    Effect.catch(() =>
      Effect.succeed({
        kind: "unavailable" as const,
        text: `[PDF attachment unavailable: ${fallbackName ?? attachment.url} could not be read from disk]`,
      }),
    ),
  )
}

/**
 * Retired repair hook. Legacy message rows may still carry an oversized
 * `summary.diffs` blob, but new writes no longer persist message-level diffs
 * (readers use the `session_diff` file), and the storage vacuum reclaims old
 * blobs. Keeping the call sites as a pure no-op documents that the read path
 * must never repair rows again; the `storage_maintenance` marker rows written
 * by the old repair remain valid and are left untouched.
 */
function ensureStoredSummariesTrimmed(_sessionID: SessionID) {}

export class OutputFormatText extends Schema.Class<OutputFormatText>("OutputFormatText")({
  type: Schema.Literal("text"),
}) {
  static get zod() { return zod(this) }
}

export class OutputFormatJsonSchema extends Schema.Class<OutputFormatJsonSchema>("OutputFormatJsonSchema")({
  type: Schema.Literal("json_schema"),
  schema: Schema.Record(Schema.String, Schema.Any).annotate({ identifier: "JSONSchema" }),
  retryCount: NonNegativeInt.pipe(Schema.optional, Schema.withDecodingDefault(Effect.succeed(2))),
}) {
  static get zod() { return zod(this) }
}

const _Format = Schema.Union([OutputFormatText, OutputFormatJsonSchema]).annotate({
  discriminator: "type",
  identifier: "OutputFormat",
})
export const Format = _Format.pipe(
  withStatics((s) => ({
    get zod() {
      return zod(s)
    },
  })),
)
export type OutputFormat = Schema.Schema.Type<typeof _Format>

const partBase = {
  id: PartID,
  sessionID: SessionID,
  messageID: MessageID,
}

export const SnapshotPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("snapshot"),
  snapshot: Schema.String,
})
  .annotate({ identifier: "SnapshotPart" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type SnapshotPart = Types.DeepMutable<Schema.Schema.Type<typeof SnapshotPart>>

export const PatchPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("patch"),
  hash: Schema.String,
  files: Schema.Array(Schema.String),
})
  .annotate({ identifier: "PatchPart" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type PatchPart = Types.DeepMutable<Schema.Schema.Type<typeof PatchPart>>

export const TextPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("text"),
  text: Schema.String,
  synthetic: Schema.optional(Schema.Boolean),
  ignored: Schema.optional(Schema.Boolean),
  time: Schema.optional(
    Schema.Struct({
      start: NonNegativeInt,
      end: Schema.optional(NonNegativeInt),
    }),
  ),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
})
  .annotate({ identifier: "TextPart" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type TextPart = Types.DeepMutable<Schema.Schema.Type<typeof TextPart>>

export const ReasoningPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("reasoning"),
  text: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
  time: Schema.Struct({
    start: NonNegativeInt,
    end: Schema.optional(NonNegativeInt),
  }),
})
  .annotate({ identifier: "ReasoningPart" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type ReasoningPart = Types.DeepMutable<Schema.Schema.Type<typeof ReasoningPart>>

const filePartSourceBase = {
  text: Schema.Struct({
    value: Schema.String,
    start: NonNegativeInt,
    end: NonNegativeInt,
  }).annotate({ identifier: "FilePartSourceText" }),
}

export const FileSource = Schema.Struct({
  ...filePartSourceBase,
  type: Schema.Literal("file"),
  path: Schema.String,
})
  .annotate({ identifier: "FileSource" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))

export const SymbolSource = Schema.Struct({
  ...filePartSourceBase,
  type: Schema.Literal("symbol"),
  path: Schema.String,
  range: LSP.Range,
  name: Schema.String,
  kind: NonNegativeInt,
})
  .annotate({ identifier: "SymbolSource" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))

export const ResourceSource = Schema.Struct({
  ...filePartSourceBase,
  type: Schema.Literal("resource"),
  clientName: Schema.String,
  uri: Schema.String,
})
  .annotate({ identifier: "ResourceSource" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))

const _FilePartSource = Schema.Union([FileSource, SymbolSource, ResourceSource]).annotate({
  discriminator: "type",
  identifier: "FilePartSource",
})
export const FilePartSource = _FilePartSource.pipe(
  withStatics((s) => ({
    get zod() {
      return zod(s)
    },
  })),
)

export const FilePart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("file"),
  mime: Schema.String,
  filename: Schema.optional(Schema.String),
  url: Schema.String,
  source: Schema.optional(_FilePartSource),
})
  .annotate({ identifier: "FilePart" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type FilePart = Types.DeepMutable<Schema.Schema.Type<typeof FilePart>>

export const AgentPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("agent"),
  name: Schema.String,
  source: Schema.optional(
    Schema.Struct({
      value: Schema.String,
      start: NonNegativeInt,
      end: NonNegativeInt,
    }),
  ),
})
  .annotate({ identifier: "AgentPart" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type AgentPart = Types.DeepMutable<Schema.Schema.Type<typeof AgentPart>>

const RemoteCompactionImplementation = Schema.Union([
  Schema.Literal("responses_compact"),
  Schema.Literal("responses_compaction_v2"),
])

const RemoteCompactionUsage = Schema.Record(Schema.String, NonNegativeInt)
const RemoteCompactionOutput = Schema.Array(
  Schema.Struct({
    type: Schema.Union([Schema.Literal("compaction"), Schema.Literal("compaction_summary")]),
    encrypted_content: Schema.String,
  }),
)
const OfficialRemoteCompaction = Schema.Struct({
  providerID: Schema.Literal("openai"),
  endpoint: Schema.Literal("codex"),
  implementation: RemoteCompactionImplementation,
  modelID: Schema.String,
  output: RemoteCompactionOutput,
  usage: Schema.optional(RemoteCompactionUsage),
})
const ProviderRemoteCompaction = Schema.Struct({
  providerID: Schema.String,
  endpoint: Schema.Literal("provider"),
  driver: Schema.Literal("codex-responses"),
  profile: Schema.Literal("codex-responses"),
  implementation: RemoteCompactionImplementation,
  modelID: Schema.String,
  wireModelID: Schema.String,
  replay: Schema.Struct({
    format: Schema.Literal("responses_compaction_v1"),
    wire_api: Schema.Literal("responses"),
    compatibility_key: Schema.String,
  }),
  output: RemoteCompactionOutput,
  usage: Schema.optional(RemoteCompactionUsage),
})
const OfficialRemoteCompactionError = Schema.Struct({
  providerID: Schema.Literal("openai"),
  endpoint: Schema.Literal("codex"),
  implementation: RemoteCompactionImplementation,
  modelID: Schema.String,
  message: Schema.String,
  status: Schema.optional(Schema.Number),
  retryable: Schema.optional(Schema.Boolean),
  attempts: Schema.optional(NonNegativeInt),
  time: NonNegativeInt,
})
const ProviderRemoteCompactionError = Schema.Struct({
  providerID: Schema.String,
  endpoint: Schema.Literal("provider"),
  implementation: RemoteCompactionImplementation,
  modelID: Schema.String,
  wireModelID: Schema.String,
  message: Schema.String,
  status: Schema.optional(Schema.Number),
  retryable: Schema.optional(Schema.Boolean),
  attempts: Schema.optional(NonNegativeInt),
  time: NonNegativeInt,
})

export const CompactionPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("compaction"),
  auto: Schema.Boolean,
  overflow: Schema.optional(Schema.Boolean),
  tail_start_id: Schema.optional(MessageID),
  remote: Schema.optional(Schema.Union([OfficialRemoteCompaction, ProviderRemoteCompaction])),
  remote_error: Schema.optional(Schema.Union([OfficialRemoteCompactionError, ProviderRemoteCompactionError])),
})
  .annotate({ identifier: "CompactionPart" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type CompactionPart = Types.DeepMutable<Schema.Schema.Type<typeof CompactionPart>>

export const SubtaskPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("subtask"),
  prompt: Schema.String,
  description: Schema.String,
  agent: Schema.String,
  model: Schema.optional(
    Schema.Struct({
      providerID: ProviderID,
      modelID: ModelID,
    }),
  ),
  command: Schema.optional(Schema.String),
})
  .annotate({ identifier: "SubtaskPart" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type SubtaskPart = Types.DeepMutable<Schema.Schema.Type<typeof SubtaskPart>>

export const RetryPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("retry"),
  attempt: NonNegativeInt,
  error: APIError.EffectSchema,
  time: Schema.Struct({
    created: NonNegativeInt,
  }),
})
  .annotate({ identifier: "RetryPart" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type RetryPart = Omit<Types.DeepMutable<Schema.Schema.Type<typeof RetryPart>>, "error"> & {
  error: APIError
}

export const StepStartPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("step-start"),
  snapshot: Schema.optional(Schema.String),
})
  .annotate({ identifier: "StepStartPart" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type StepStartPart = Types.DeepMutable<Schema.Schema.Type<typeof StepStartPart>>

export const TokenUsage = Schema.Struct({
  total: Schema.optional(NonNegativeInt),
  input: NonNegativeInt,
  output: NonNegativeInt,
  reasoning: NonNegativeInt,
  cache: Schema.Struct({
    read: NonNegativeInt,
    write: NonNegativeInt,
  }),
})
  .annotate({ identifier: "TokenUsage" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type TokenUsage = Types.DeepMutable<Schema.Schema.Type<typeof TokenUsage>>

export const StepFinishPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("step-finish"),
  reason: Schema.String,
  snapshot: Schema.optional(Schema.String),
  cost: Schema.Finite,
  tokens: TokenUsage,
})
  .annotate({ identifier: "StepFinishPart" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type StepFinishPart = Types.DeepMutable<Schema.Schema.Type<typeof StepFinishPart>>

export const ToolStatePending = Schema.Struct({
  status: Schema.Literal("pending"),
  input: Schema.Record(Schema.String, Schema.Any),
  raw: Schema.String,
})
  .annotate({ identifier: "ToolStatePending" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type ToolStatePending = Types.DeepMutable<Schema.Schema.Type<typeof ToolStatePending>>

export const ToolStateRunning = Schema.Struct({
  status: Schema.Literal("running"),
  input: Schema.Record(Schema.String, Schema.Any),
  title: Schema.optional(Schema.String),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
  time: Schema.Struct({
    start: NonNegativeInt,
  }),
})
  .annotate({ identifier: "ToolStateRunning" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type ToolStateRunning = Types.DeepMutable<Schema.Schema.Type<typeof ToolStateRunning>>

export const ToolStateCompleted = Schema.Struct({
  status: Schema.Literal("completed"),
  input: Schema.Record(Schema.String, Schema.Any),
  output: Schema.String,
  title: Schema.String,
  metadata: Schema.Record(Schema.String, Schema.Any),
  time: Schema.Struct({
    start: NonNegativeInt,
    end: NonNegativeInt,
    compacted: Schema.optional(NonNegativeInt),
  }),
  attachments: Schema.optional(Schema.Array(FilePart)),
})
  .annotate({ identifier: "ToolStateCompleted" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type ToolStateCompleted = Types.DeepMutable<Schema.Schema.Type<typeof ToolStateCompleted>>

export const CLEARED_TOOL_OUTPUT = "[Old tool result content cleared]"

function truncateToolOutput(text: string, maxChars?: number) {
  if (!maxChars || text.length <= maxChars) return text
  const omitted = text.length - maxChars
  return `${text.slice(0, maxChars)}\n[Tool output truncated for compaction: omitted ${omitted} chars]`
}

export const ToolStateError = Schema.Struct({
  status: Schema.Literal("error"),
  input: Schema.Record(Schema.String, Schema.Any),
  error: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
  time: Schema.Struct({
    start: NonNegativeInt,
    end: NonNegativeInt,
  }),
})
  .annotate({ identifier: "ToolStateError" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type ToolStateError = Types.DeepMutable<Schema.Schema.Type<typeof ToolStateError>>

const _ToolState = Schema.Union([ToolStatePending, ToolStateRunning, ToolStateCompleted, ToolStateError]).annotate({
  discriminator: "status",
  identifier: "ToolState",
})
// Cast the derived zod so downstream z.infer sees the same mutable shape that
// our exported TS types expose (the pre-migration Zod inferences were mutable).
export const ToolState = _ToolState.pipe(
  withStatics((s) => ({
    get zod() {
      return zod(s) as unknown as z.ZodType<
        ToolStatePending | ToolStateRunning | ToolStateCompleted | ToolStateError
      >
    },
  })),
)
export type ToolState = ToolStatePending | ToolStateRunning | ToolStateCompleted | ToolStateError

export const ToolPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("tool"),
  callID: Schema.String,
  tool: Schema.String,
  state: _ToolState,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
})
  .annotate({ identifier: "ToolPart" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type ToolPart = Omit<Types.DeepMutable<Schema.Schema.Type<typeof ToolPart>>, "state"> & {
  state: ToolState
}

const messageBase = {
  id: MessageID,
  sessionID: SessionID,
}

export const User = Schema.Struct({
  ...messageBase,
  role: Schema.Literal("user"),
  time: Schema.Struct({
    created: NonNegativeInt,
  }),
  format: Schema.optional(_Format),
  summary: Schema.optional(
    Schema.Struct({
      title: Schema.optional(Schema.String),
      body: Schema.optional(Schema.String),
      diffs: Schema.Array(Snapshot.FileDiff),
    }),
  ),
  agent: Schema.String,
  model: Schema.Struct({
    providerID: ProviderID,
    modelID: ModelID,
    variant: Schema.optional(Schema.String),
  }),
  system: Schema.optional(Schema.String),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
})
  .annotate({ identifier: "UserMessage" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type User = Types.DeepMutable<Schema.Schema.Type<typeof User>>

const _Part = Schema.Union([
  TextPart,
  SubtaskPart,
  ReasoningPart,
  FilePart,
  ToolPart,
  StepStartPart,
  StepFinishPart,
  SnapshotPart,
  PatchPart,
  AgentPart,
  RetryPart,
  CompactionPart,
]).annotate({ discriminator: "type", identifier: "Part" })
export const Part = _Part.pipe(
  withStatics((s) => ({
    get zod() {
      return zod(s) as unknown as z.ZodType<
        | TextPart
        | SubtaskPart
        | ReasoningPart
        | FilePart
        | ToolPart
        | StepStartPart
        | StepFinishPart
        | SnapshotPart
        | PatchPart
        | AgentPart
        | RetryPart
        | CompactionPart
      >
    },
  })),
)
export type Part =
  | TextPart
  | SubtaskPart
  | ReasoningPart
  | FilePart
  | ToolPart
  | StepStartPart
  | StepFinishPart
  | SnapshotPart
  | PatchPart
  | AgentPart
  | RetryPart
  | CompactionPart


// ── Prompt input schemas ─────────────────────────────────────────────────────
//
// Consumers of `SessionPrompt.PromptInput.parts` send part drafts without the
// ambient IDs (`messageID`, `sessionID`) that live on stored parts, and may
// omit `id` to let the server allocate one.  These Schema-Struct variants
// carry that shape, and `SessionPrompt.PromptInput` just references the
// derived `.zod` (no omit/partial gymnastics needed at the call site).

export const TextPartInput = Schema.Struct({
  id: Schema.optional(PartID),
  type: Schema.Literal("text"),
  text: Schema.String,
  synthetic: Schema.optional(Schema.Boolean),
  ignored: Schema.optional(Schema.Boolean),
  time: Schema.optional(
    Schema.Struct({
      start: NonNegativeInt,
      end: Schema.optional(NonNegativeInt),
    }),
  ),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
})
  .annotate({ identifier: "TextPartInput" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type TextPartInput = Types.DeepMutable<Schema.Schema.Type<typeof TextPartInput>>

export const FilePartInput = Schema.Struct({
  id: Schema.optional(PartID),
  type: Schema.Literal("file"),
  mime: Schema.String,
  filename: Schema.optional(Schema.String),
  url: Schema.String,
  source: Schema.optional(_FilePartSource),
})
  .annotate({ identifier: "FilePartInput" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type FilePartInput = Types.DeepMutable<Schema.Schema.Type<typeof FilePartInput>>

export const AgentPartInput = Schema.Struct({
  id: Schema.optional(PartID),
  type: Schema.Literal("agent"),
  name: Schema.String,
  source: Schema.optional(
    Schema.Struct({
      value: Schema.String,
      start: NonNegativeInt,
      end: NonNegativeInt,
    }),
  ),
})
  .annotate({ identifier: "AgentPartInput" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type AgentPartInput = Types.DeepMutable<Schema.Schema.Type<typeof AgentPartInput>>

export const SubtaskPartInput = Schema.Struct({
  id: Schema.optional(PartID),
  type: Schema.Literal("subtask"),
  prompt: Schema.String,
  description: Schema.String,
  agent: Schema.String,
  model: Schema.optional(
    Schema.Struct({
      providerID: ProviderID,
      modelID: ModelID,
    }),
  ),
  command: Schema.optional(Schema.String),
})
  .annotate({ identifier: "SubtaskPartInput" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type SubtaskPartInput = Types.DeepMutable<Schema.Schema.Type<typeof SubtaskPartInput>>

export const Assistant = Schema.Struct({
  ...messageBase,
  role: Schema.Literal("assistant"),
  time: Schema.Struct({
    created: NonNegativeInt,
    completed: Schema.optional(NonNegativeInt),
  }),
  error: Schema.optional(AssistantErrorSchema),
  parentID: MessageID,
  modelID: ModelID,
  providerID: ProviderID,
  /**
   * @deprecated
   */
  mode: Schema.String,
  agent: Schema.String,
  path: Schema.Struct({
    cwd: Schema.String,
    root: Schema.String,
  }),
  summary: Schema.optional(Schema.Boolean),
  cost: Schema.Finite,
  tokens: TokenUsage,
  structured: Schema.optional(Schema.Any),
  memory: Schema.optional(
    Schema.Struct({
      version: Schema.Literal(1),
      entries: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          lineStart: NonNegativeInt,
          lineEnd: NonNegativeInt,
          note: Schema.String,
        }),
      ),
      rolloutIDs: Schema.Array(Schema.String),
      sessionIDs: Schema.Array(Schema.String),
      noteIDs: Schema.Array(Schema.String),
    }),
  ),
  variant: Schema.optional(Schema.String),
  finish: Schema.optional(Schema.String),
})
  .annotate({ identifier: "AssistantMessage" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type Assistant = Omit<Types.DeepMutable<Schema.Schema.Type<typeof Assistant>>, "error"> & {
  error?: AssistantError
}

const _Info = Schema.Union([User, Assistant]).annotate({ discriminator: "role", identifier: "Message" })
export const Info = _Info.pipe(
  withStatics((s) => ({
    get zod() {
      return zod(s) as unknown as z.ZodType<User | Assistant>
    },
  })),
)
export type Info = User | Assistant

const UpdatedEventSchema = Schema.Struct({
  sessionID: SessionID,
  info: _Info,
})

const RemovedEventSchema = Schema.Struct({
  sessionID: SessionID,
  messageID: MessageID,
})

const PartUpdatedEventSchema = Schema.Struct({
  sessionID: SessionID,
  part: _Part,
  time: NonNegativeInt,
})

const PartRemovedEventSchema = Schema.Struct({
  sessionID: SessionID,
  messageID: MessageID,
  partID: PartID,
})

export const Event = {
  Updated: SyncEvent.define({
    type: "message.updated",
    version: 1,
    aggregate: "sessionID",
    schema: UpdatedEventSchema,
  }),
  Removed: SyncEvent.define({
    type: "message.removed",
    version: 1,
    aggregate: "sessionID",
    schema: RemovedEventSchema,
  }),
  PartUpdated: SyncEvent.define({
    type: "message.part.updated",
    version: 1,
    aggregate: "sessionID",
    schema: PartUpdatedEventSchema,
  }),
  PartDelta: BusEvent.define(
    "message.part.delta",
    Schema.Struct({
      sessionID: SessionID,
      messageID: MessageID,
      partID: PartID,
      field: Schema.String,
      delta: Schema.String,
    }),
  ),
  PartRemoved: SyncEvent.define({
    type: "message.part.removed",
    version: 1,
    aggregate: "sessionID",
    schema: PartRemovedEventSchema,
  }),
}

export const WithParts = Schema.Struct({
  info: _Info,
  parts: Schema.Array(_Part),
}).pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type WithParts = {
  info: Info
  parts: Part[]
}

const Cursor = Schema.Struct({
  id: MessageID,
  time: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
})
type Cursor = typeof Cursor.Type

const decodeCursor = Schema.decodeUnknownSync(Cursor)

export const cursor = {
  encode(input: Cursor) {
    return Buffer.from(JSON.stringify(input)).toString("base64url")
  },
  decode(input: string) {
    return decodeCursor(JSON.parse(Buffer.from(input, "base64url").toString("utf8")))
  },
}

const info = (row: typeof MessageTable.$inferSelect) =>
  ({
    ...row.data,
    id: row.id,
    sessionID: row.session_id,
  }) as Info

export function hydratePart<T extends Part>(rawPart: T, options?: { pruneCompacted?: boolean }): T {
  const overlaid = LiveToolParts.overlayPart(rawPart)
  if (overlaid.type !== "tool" || overlaid.state.status !== "completed") return overlaid
  if (overlaid.state.time.compacted) {
    if (!options?.pruneCompacted) return overlaid
    return {
      ...overlaid,
      state: {
        ...overlaid.state,
        output: CLEARED_TOOL_OUTPUT,
        attachments: undefined,
      },
    } as T
  }
  const rawOutput = overlaid.state.output
  const output = ToolSpool.hydrateOutput(overlaid.sessionID, overlaid.id, rawOutput)
  const rawAttachments = overlaid.state.attachments
  const attachments = rawAttachments
    ? rawAttachments
        .map((att, idx) => {
          const url = ToolSpool.hydrateAttachmentUrlFromSpool(overlaid.sessionID, overlaid.id, idx, att.url)
          return url === undefined ? undefined : url === att.url ? att : { ...att, url }
        })
        .filter((att): att is NonNullable<typeof att> => att !== undefined)
    : undefined
  const attachmentsChanged =
    rawAttachments !== undefined &&
    attachments !== undefined &&
    (attachments.length !== rawAttachments.length || attachments.some((att, idx) => att !== rawAttachments[idx]))
  const shouldRestoreBashMeta =
    overlaid.tool === "bash" &&
    ToolSpool.isPersistedOutput(rawOutput) &&
    overlaid.state.metadata !== undefined &&
    overlaid.state.metadata.output === undefined &&
    output !== rawOutput
  if (output === rawOutput && !attachmentsChanged && !shouldRestoreBashMeta) return overlaid
  return {
    ...overlaid,
    state: {
      ...overlaid.state,
      output,
      ...(shouldRestoreBashMeta
        ? {
            metadata: {
              ...overlaid.state.metadata,
              output: output.length <= 30_000 ? output : "...\n\n" + output.slice(-30_000),
            },
          }
        : {}),
      ...(rawAttachments !== undefined
        ? { attachments: attachments && attachments.length > 0 ? attachments : undefined }
        : {}),
    },
  } as T
}

export function hydrateItems(items: WithParts[], options?: { pruneCompacted?: boolean }): WithParts[] {
  return items.map((item) => ({
    ...item,
    parts: item.parts.map((entry) => hydratePart(entry, options)),
  }))
}

const part = (row: typeof PartTable.$inferSelect) =>
  hydratePart({
    ...row.data,
    id: row.id,
    sessionID: row.session_id,
    messageID: row.message_id,
  } as Part)

const older = (row: Cursor) =>
  or(lt(MessageTable.time_created, row.time), and(eq(MessageTable.time_created, row.time), lt(MessageTable.id, row.id)))

/**
 * Message-id batch size for part hydration (B4 bounded reads). One inArray
 * SELECT over a whole 50-message page materialized every part row of the page
 * — multi-MB tool outputs included — in a single row array before any consumer
 * saw a message. Batching caps the peak row set, and the lazy generators below
 * stop loading batches once their consumer stops pulling.
 */
const HYDRATE_BATCH = 20

function groupParts<K extends string>(rows: Iterable<{ message_id: K; part: Part }>, partByMessage: Map<string, Part[]>) {
  for (const row of rows) {
    const list = partByMessage.get(row.message_id)
    if (list) list.push(row.part)
    else partByMessage.set(row.message_id, [row.part])
  }
}

function hydrate(rows: (typeof MessageTable.$inferSelect)[]) {
  const ids = rows.map((row) => row.id)
  const partByMessage = new Map<string, Part[]>()
  for (let start = 0; start < ids.length; start += HYDRATE_BATCH) {
    const partRows = Database.use((db) =>
      db
        .select()
        .from(PartTable)
        .where(inArray(PartTable.message_id, ids.slice(start, start + HYDRATE_BATCH)))
        .orderBy(PartTable.message_id, PartTable.id)
        .all(),
    )
    groupParts(partRows.map((row) => ({ message_id: row.message_id, part: part(row) })), partByMessage)
  }

  return rows.map((row) => ({
    info: info(row),
    parts: partByMessage.get(row.id) ?? [],
  }))
}

function providerMeta(metadata: Record<string, any> | undefined) {
  if (!metadata) return undefined
  const { providerExecuted: _, ...rest } = metadata
  return Object.keys(rest).length > 0 ? rest : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/**
 * Historical `tool_search` parts written by the old gateway stored
 * `{ query, limit? }` as their input. Replaying them on the OpenAI Responses
 * transport makes @ai-sdk/openai emit a `tool_search_call` whose `arguments`
 * field is `undefined`, and the wire drops the key, so the API rejects every
 * subsequent request with 400 `Missing required parameter:
 * 'input[N].arguments'`. Native tool_search parts (client mode) store
 * `{ arguments, call_id }` and must keep their real name.
 *
 * Renaming only the replayed name keeps storage and `function_call_output`
 * pairing untouched: outputs are matched by `call_id`, not by tool name.
 */
function isLegacyToolSearch(part: ToolPart) {
  if (part.tool !== "tool_search") return false
  if (!isRecord(part.state.input)) return false
  return !Object.hasOwn(part.state.input, "arguments")
}

function usesOpenAIResponses(model: Provider.Model) {
  if (model.api.npm !== "@ai-sdk/openai") return false
  // `wire_api` is optional. Only an explicit "chat" selects the Chat
  // Completions transport: the built-in openai/xai loaders always build
  // `sdk.responses(...)`, and configured providers copy their wire_api onto
  // the model (provider.ts), so an absent value must be treated as Responses.
  return model.wire_api !== "chat"
}

function wireToolName(part: ToolPart, model: Provider.Model) {
  if (!isLegacyToolSearch(part)) return part.tool
  return usesOpenAIResponses(model) ? "tool_search_legacy" : part.tool
}

function jsonSafe(value: unknown) {
  const serialized = JSON.stringify(value)
  return serialized === undefined ? null : JSON.parse(serialized)
}

export type RemoteCompactionReplay = "encoded" | "text"

/**
 * An aborted assistant is still replayable when it carries real content: a cancel
 * can land after the model finished but before processor closeout stamped the
 * abort, leaving a complete turn with a spurious `MessageAbortedError`.
 */
function isReplayableAborted(error: Assistant["error"], parts: readonly Part[]) {
  return (
    error !== undefined &&
    AbortedError.isInstance(error) &&
    parts.some((part) => part.type !== "step-start" && part.type !== "reasoning")
  )
}

export const toModelMessagesEffect = Effect.fnUntraced(function* (
  input: WithParts[],
  model: Provider.Model,
  options?: { stripMedia?: boolean; toolOutputMaxChars?: number; remoteCompaction?: RemoteCompactionReplay },
) {
  const result: UIMessage[] = []
  const toolNames = new Set<string>()
  // Track media from tool results that need to be injected as user messages
  // for providers that don't support media in tool results.
  //
  // OpenAI-compatible APIs only support string content in tool results, so we need
  // to extract media and inject as user messages. Other SDKs (anthropic, google,
  // bedrock) handle type: "content" with media parts natively.
  //
  // Only apply this workaround if the model actually supports image input -
  // otherwise there's no point extracting images.
  const supportsMediaInToolResults = (() => {
    if (model.api.npm === "@ai-sdk/anthropic") return true
    if (model.api.npm === "@ai-sdk/openai") return true
    if (model.api.npm === "@ai-sdk/amazon-bedrock/mantle") return true
    if (model.api.npm === "@ai-sdk/amazon-bedrock") return true
    if (model.api.npm === "@ai-sdk/google-vertex/anthropic") return true
    if (model.api.npm === "@ai-sdk/google") {
      const id = model.api.id.toLowerCase()
      return id.includes("gemini-3") && !id.includes("gemini-2")
    }
    return false
  })()

  const toModelOutput = (options: { toolCallId: string; input: unknown; output: unknown }) => {
    const output = options.output
    if (typeof output === "string") {
      return { type: "text", value: output }
    }

    if (isRecord(output) && (typeof output.text === "string" || Array.isArray(output.attachments))) {
      const outputObject = output as { text?: string; attachments?: Array<{ mime: string; url: string }> }
      const attachments = (outputObject.attachments ?? []).filter((attachment) => {
        return attachment.url.startsWith("data:") && attachment.url.includes(",")
      })

      return {
        type: "content",
        value: [
          ...(outputObject.text ? [{ type: "text", text: outputObject.text }] : []),
          ...attachments.map((attachment) => ({
            type: "media",
            mediaType: attachment.mime,
            data: iife(() => {
              const commaIndex = attachment.url.indexOf(",")
              return commaIndex === -1 ? attachment.url : attachment.url.slice(commaIndex + 1)
            }),
          })),
        ],
      }
    }

    return { type: "json", value: jsonSafe(output) as never }
  }

  // Native OpenAI tool_search (client execution) results replay as
  // `tool_search_output`, which @ai-sdk/openai emits only for a json
  // tool-result carrying `{tools}` (@ai-sdk/openai dist/index.js). The gateway
  // stores its result as text, so re-parse it here; legacy gateway output and
  // truncated/compacted output fall back to the default text projection.
  function toNativeToolSearchModelOutput(options: { toolCallId: string; input: unknown; output: unknown }) {
    const output = options.output
    const parsed = typeof output === "string" ? parseJsonRecord(output) : output
    if (isRecord(parsed) && Array.isArray(parsed.tools)) return { type: "json" as const, value: parsed }
    return toModelOutput(options)
  }

  function parseJsonRecord(text: string): unknown {
    try {
      return JSON.parse(text)
    } catch {
      return undefined
    }
  }

  for (const msg of input) {
    if (msg.parts.length === 0) continue

    if (msg.info.role === "user") {
      const userMessage: UIMessage = {
        id: msg.info.id,
        role: "user",
        parts: [],
      }
      result.push(userMessage)
      for (const part of msg.parts) {
        if (part.type === "text" && !part.ignored)
          userMessage.parts.push({
            type: "text",
            text: part.text,
          })
        // text/plain and directory files are converted into text parts, ignore them
        if (part.type === "file" && part.mime !== "text/plain" && part.mime !== "application/x-directory") {
          if (options?.stripMedia && isMedia(part.mime)) {
            userMessage.parts.push({
              type: "text",
              text: `[Attached ${part.mime}: ${part.filename ?? "file"}]`,
            })
          } else {
            const hydrated = yield* hydrateAttachmentUrl(
              { mime: part.mime, url: part.url, filename: part.filename },
              model,
            )
            if (hydrated.kind === "unavailable") {
              userMessage.parts.push({
                type: "text",
                text: hydrated.text,
              })
            } else {
              userMessage.parts.push({
                type: "file",
                url: hydrated.url,
                mediaType: part.mime,
                filename: part.filename,
              })
            }
          }
        }

        if (part.type === "compaction" && !(options?.remoteCompaction === "text" && part.remote)) {
          userMessage.parts.push({
            type: "text",
            text: options?.remoteCompaction === "encoded" && part.remote ? encodeRemoteCompactionInput(part.remote) : "What did we do so far?",
          })
        }
        if (part.type === "subtask") {
          userMessage.parts.push({
            type: "text",
            text: "The following tool was executed by the user",
          })
        }
      }
    }

    if (msg.info.role === "assistant") {
      const differentModel = `${model.providerID}/${model.id}` !== `${msg.info.providerID}/${msg.info.modelID}`
      const media: Array<{ mime: string; url: string }> = []

      if (msg.info.error && !isReplayableAborted(msg.info.error, msg.parts)) continue
      const assistantMessage: UIMessage = {
        id: msg.info.id,
        role: "assistant",
        parts: [],
      }
      // Anthropic adaptive thinking can persist assistant turns like:
      // step-start, reasoning(signature), text(""), step-start,
      // reasoning(signature). The empty text part is a structural separator,
      // but it does not carry the signature metadata itself. Dropping it shifts
      // signed thinking positions after step-start splitting/provider regrouping;
      // keeping it as "" is filtered by the AI SDK and rejected by Anthropic.
      // It is unclear whether this shape originates in our stream processing,
      // a proxy, or a lower-level library, but preserving a non-empty separator
      // here is the only safe replay point we have.
      // Use a single space so the separator survives replay without changing
      // the neighboring signed reasoning blocks. Bedrock-hosted Claude stores
      // the same signature under the bedrock metadata namespace.
      const hasSignedReasoning = msg.parts.some((part) => {
        if (part.type !== "reasoning") return false
        return part.metadata?.anthropic?.signature != null || part.metadata?.bedrock?.signature != null
      })
      for (const part of msg.parts) {
        if (part.type === "text") {
          const text = part.text === "" && hasSignedReasoning ? " " : part.text
          assistantMessage.parts.push({
            type: "text",
            text,
            ...(differentModel ? {} : { providerMetadata: part.metadata }),
          })
        }
        if (part.type === "step-start")
          assistantMessage.parts.push({
            type: "step-start",
          })
        if (part.type === "tool") {
          const toolName = wireToolName(part, model)
          toolNames.add(toolName)
          if (part.state.status === "completed") {
            const outputText = part.state.time.compacted
              ? CLEARED_TOOL_OUTPUT
              : truncateToolOutput(part.state.output, options?.toolOutputMaxChars)
            const rawAttachments = part.state.time.compacted || options?.stripMedia ? [] : (part.state.attachments ?? [])
            const hydratedAttachments = yield* Effect.forEach(rawAttachments, (attachment) =>
              hydrateAttachmentUrl(attachment, model).pipe(
                Effect.map((hydrated) => ({ attachment, hydrated })),
              ),
            )
            const attachments = hydratedAttachments.flatMap((entry) =>
              entry.hydrated.kind === "file" ? [{ ...entry.attachment, url: entry.hydrated.url }] : [],
            )
            const unavailableTexts = hydratedAttachments.flatMap((entry) =>
              entry.hydrated.kind === "unavailable" ? [entry.hydrated.text] : [],
            )
            const effectiveOutputText =
              unavailableTexts.length === 0
                ? outputText
                : outputText
                  ? `${outputText}\n\n${unavailableTexts.join("\n")}`
                  : unavailableTexts.join("\n")

            // For providers that don't support media in tool results, extract media files
            // (images, PDFs) to be sent as a separate user message
            const mediaAttachments = attachments.filter((a) => isMedia(a.mime))
            const nonMediaAttachments = attachments.filter((a) => !isMedia(a.mime))
            if (!supportsMediaInToolResults && mediaAttachments.length > 0) {
              media.push(...mediaAttachments)
            }
            const finalAttachments = supportsMediaInToolResults ? attachments : nonMediaAttachments

            const providerOutput =
              part.metadata?.providerExecuted && part.state.metadata && "providerOutput" in part.state.metadata
                ? part.state.metadata.providerOutput
                : undefined
            const output =
              providerOutput !== undefined
                ? providerOutput
                : finalAttachments.length > 0
                ? {
                    text: effectiveOutputText,
                    attachments: finalAttachments,
                  }
                : effectiveOutputText

            assistantMessage.parts.push({
              type: ("tool-" + toolName) as `tool-${string}`,
              state: "output-available",
              toolCallId: part.callID,
              input: part.state.input,
              output,
              ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
              ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
            })
          }
          if (part.state.status === "error") {
            const output = part.state.metadata?.interrupted === true ? part.state.metadata.output : undefined
            if (typeof output === "string") {
              assistantMessage.parts.push({
                type: ("tool-" + toolName) as `tool-${string}`,
                state: "output-available",
                toolCallId: part.callID,
                input: part.state.input,
                output,
                ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
                ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
              })
            } else {
              assistantMessage.parts.push({
                type: ("tool-" + toolName) as `tool-${string}`,
                state: "output-error",
                toolCallId: part.callID,
                input: part.state.input,
                errorText: part.state.error,
                ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
                ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
              })
            }
          }
          // Handle pending/running tool calls to prevent dangling tool_use blocks
          // Anthropic/Claude APIs require every tool_use to have a corresponding tool_result
          if (part.state.status === "pending" || part.state.status === "running")
            assistantMessage.parts.push({
              type: ("tool-" + toolName) as `tool-${string}`,
              state: "output-error",
              toolCallId: part.callID,
              input: part.state.input,
              errorText: "[Tool execution was interrupted]",
              ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
              ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
            })
        }
        if (part.type === "reasoning") {
          if (differentModel) {
            if (part.text.trim().length > 0)
              assistantMessage.parts.push({
                type: "text",
                text: part.text,
              })
            continue
          }
          assistantMessage.parts.push({
            type: "reasoning",
            text: part.text,
            providerMetadata: part.metadata,
          })
        }
      }
      if (assistantMessage.parts.length > 0) {
        result.push(assistantMessage)
        // Inject pending media as a user message for providers that don't support
        // media (images, PDFs) in tool results
        if (media.length > 0) {
          result.push({
            id: MessageID.ascending(),
            role: "user",
            parts: [
              {
                type: "text" as const,
                text: SYNTHETIC_ATTACHMENT_PROMPT,
              },
              ...media.map((attachment) => ({
                type: "file" as const,
                url: attachment.url,
                mediaType: attachment.mime,
              })),
            ],
          })
        }
      }
    }
  }

  const tools = Object.fromEntries(
    Array.from(toolNames).map((toolName) => [
      toolName,
      { toModelOutput: toolName === "tool_search" ? toNativeToolSearchModelOutput : toModelOutput },
    ]),
  )

  return yield* Effect.promise(() =>
    convertToModelMessages(
      result.filter((msg) => msg.parts.some((part) => part.type !== "step-start")),
      {
        //@ts-expect-error (convertToModelMessages expects a ToolSet but only actually needs tools[name]?.toModelOutput)
        tools,
      },
    ),
  )
})

export function toModelMessages(
  input: WithParts[],
  model: Provider.Model,
  options?: { stripMedia?: boolean; toolOutputMaxChars?: number; remoteCompaction?: RemoteCompactionReplay },
): Promise<ModelMessage[]> {
  return Effect.runPromise(toModelMessagesEffect(input, model, options).pipe(Effect.provide(EffectLogger.layer)))
}

/**
 * Native reader gating (CONTRACT-reader.md §2.1/§2.6). The page/stream arms read
 * the native replica's key set, which is only kept in sync while the writer path
 * runs `recordNative*` for the session, so mirror those guards and never serve a
 * read from a replica that may be stale. Parts/partsTail read SQLite directly
 * over the replica's connection, so they only need the reader face and a real
 * on-disk database. Returns undefined when native must not be used.
 */
function nativeReaderDbPath(requireWriterSync: boolean): string | undefined {
  if (process.env.CHIMERA_SESSION_DATA_READER === "0") return
  if (Database.Path === ":memory:" && !SessionDataPlane.isWriterDriverTestDouble()) return
  if (!SessionDataPlane.getReaderDriver()) return
  if (requireWriterSync) {
    if (process.env.CHIMERA_SESSION_DATA_WRITER === "0") return
    if (Flag.OPENCODE_EXPERIMENTAL_EVENT_SYSTEM || Flag.OPENCODE_EXPERIMENTAL_WORKSPACES) return
    if (!SessionDataPlane.getWriterDriver()) return
  }
  return Database.Path
}

/** Reconcile crash orphans before a native read, dropping a stale replica when
 * a repair wrote rows (CONTRACT-reader.md §2.6). */
function reconcileBeforeRead(sessionID: SessionID) {
  if (SessionPartReconcile.ensureOrphansReconciledResult(sessionID))
    SessionDataPlane.invalidateNativeHistory(Database.Path, sessionID)
}

function nativePageResult(sessionID: SessionID, limit: number, before: Cursor | undefined) {
  const dbPath = nativeReaderDbPath(true)
  if (!dbPath) return
  const options = {
    limit,
    before: before ? { id: before.id, time: before.time } : undefined,
    pruneCompacted: false,
    media: "full" as const,
    probeSession: true,
  }
  // Prefer the additive raw-passthrough json face (CONTRACT-reader.md §2.7):
  // one JSON.parse instead of napi's per-value bridge. Falls back to the object
  // face, then pageTs when neither native face is available.
  const json = SessionDataPlane.readNativePageJson(dbPath, sessionID, options)
  if (json) {
    const items = JSON.parse(json.json) as WithParts[]
    if (items.length === 0 && json.sessionExists === false)
      throw new NotFoundError({ message: `Session not found: ${sessionID}` })
    return {
      items: hydrateItems(items),
      more: json.more,
      cursor:
        json.more && json.next
          ? cursor.encode({ id: json.next.id as MessageID, time: json.next.time })
          : undefined,
    }
  }
  const native = SessionDataPlane.readNativePage(dbPath, sessionID, options)
  if (!native) return
  if (native.items.length === 0 && native.sessionExists === false)
    throw new NotFoundError({ message: `Session not found: ${sessionID}` })
  return {
    items: hydrateItems(native.items as unknown as WithParts[]),
    more: native.more,
    cursor:
      native.more && native.next
        ? cursor.encode({ id: native.next.id as MessageID, time: native.next.time })
        : undefined,
  }
}

export function page(input: { sessionID: SessionID; limit: number; before?: string }) {
  ensureStoredSummariesTrimmed(input.sessionID)
  reconcileBeforeRead(input.sessionID)
  const before = input.before ? cursor.decode(input.before) : undefined
  return nativePageResult(input.sessionID, input.limit, before) ?? pageTs(input.sessionID, input.limit, before)
}

function pageTs(sessionID: SessionID, limit: number, before: Cursor | undefined) {
  const where = before ? and(eq(MessageTable.session_id, sessionID), older(before)) : eq(MessageTable.session_id, sessionID)
  const rows = Database.use((db) =>
    db
      .select()
      .from(MessageTable)
      .where(where)
      .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
      .limit(limit + 1)
      .all(),
  )
  if (rows.length === 0) {
    const row = Database.use((db) =>
      db.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.id, sessionID)).get(),
    )
    if (!row) throw new NotFoundError({ message: `Session not found: ${sessionID}` })
    return {
      items: [] as WithParts[],
      more: false,
    }
  }

  const more = rows.length > limit
  const slice = more ? rows.slice(0, limit) : rows
  const items = hydrate(slice)
  items.reverse()
  const tail = slice.at(-1)
  return {
    items,
    more,
    cursor: more && tail ? cursor.encode({ id: tail.id, time: tail.time_created }) : undefined,
  }
}

export function* stream(sessionID: SessionID) {
  const size = 50
  let before: string | undefined
  while (true) {
    const next = page({ sessionID, limit: size, before })
    if (next.items.length === 0) break
    for (let i = next.items.length - 1; i >= 0; i--) {
      yield next.items[i]
    }
    if (!next.more || !next.cursor) break
    before = next.cursor
  }
}

/**
 * (B4 bounded reads) Part rows for a message batch with compacted tool-part
 * payloads pruned at the SQL level. Compaction prune keeps the stored
 * `state.output` blob (it only stamps `state.time.compacted`), yet every
 * reader of a compacted part replaces the output anyway: toModelMessages
 * substitutes CLEARED_TOOL_OUTPUT and drops attachments, the TUI renders
 * nothing, and read-tool dedup skips them. Pruning with json_set/json_remove
 * (SQLite C speed) keeps multi-MB dead blobs out of JSON.parse and the JSC
 * heap on the filterCompactedEffect read chain. Only that chain reads through
 * this; page()/stream()/parts() keep full rows so HTTP/WebUI surfaces are
 * untouched.
 */
function prunedPartRows(ids: MessageID[]) {
  const partByMessage = new Map<string, Part[]>()
  if (ids.length === 0) return partByMessage
  const rows = Database.use((db) =>
    db
      .select({
        id: PartTable.id,
        message_id: PartTable.message_id,
        session_id: PartTable.session_id,
        data: sql<string>`
          case
            when json_extract(${PartTable.data}, '$.type') = 'tool'
              and json_extract(${PartTable.data}, '$.state.time.compacted') is not null
            then json_remove(
              json_set(${PartTable.data}, '$.state.output', json_quote(${CLEARED_TOOL_OUTPUT})),
              '$.state.attachments'
            )
            else ${PartTable.data}
          end`,
      })
      .from(PartTable)
      .where(inArray(PartTable.message_id, ids))
      .orderBy(PartTable.message_id, PartTable.id)
      .all(),
  )
  for (const row of rows) {
    const next = hydratePart(
      {
        ...JSON.parse(row.data),
        id: row.id,
        sessionID: row.session_id,
        messageID: row.message_id,
      } as Part,
      { pruneCompacted: true },
    )
    const list = partByMessage.get(row.message_id)
    if (list) list.push(next)
    else partByMessage.set(row.message_id, [next])
  }
  return partByMessage
}

/**
 * The same walk order as stream() (newest-first, 50-message pages, page()'s
 * not-found semantics), but parts hydrate in bounded batches interleaved with
 * consumption and compacted tool payloads stay out of the heap (see
 * prunedPartRows). filterCompacted's early break at the compaction boundary
 * therefore skips both later pages and later batches of the boundary page.
 * Field-consumption evidence for the prune lives on prunedPartRows; the
 * filter itself only reads info.role/id/summary/finish/error/parentID plus
 * compaction part type/tail_start_id/remote, none of which the projection
 * touches.
 */
function* streamCompactionPruned(sessionID: SessionID): Generator<WithParts> {
  ensureStoredSummariesTrimmed(sessionID)
  reconcileBeforeRead(sessionID)
  const dbPath = nativeReaderDbPath(true)
  if (dbPath) {
    // Native hydrates a whole page at once (no intra-page 20-batching), so the
    // page size is 20 to preserve the existing 20-message early-stop granularity.
    let before: Cursor | undefined
    let probed = false
    while (true) {
      const native = SessionDataPlane.readNativePage(dbPath, sessionID, {
        limit: HYDRATE_BATCH,
        before: before ? { id: before.id, time: before.time } : undefined,
        pruneCompacted: true,
        media: "full",
        probeSession: !probed,
      })
      if (!native) break
      if (native.items.length === 0) {
        if (!probed && native.sessionExists === false)
          throw new NotFoundError({ message: `Session not found: ${sessionID}` })
        return
      }
      probed = true
      const items = hydrateItems(native.items as unknown as WithParts[], { pruneCompacted: true })
      // Native returns ascending; the compaction walk consumes newest-first.
      for (let i = items.length - 1; i >= 0; i--) yield items[i]!
      if (!native.more || !native.next) return
      before = { id: native.next.id as MessageID, time: native.next.time }
    }
    // A native page failed mid-walk (fail-closed): continue with the TS arm from
    // the last cursor so already-yielded messages are not repeated.
    yield* streamCompactionPrunedTs(sessionID, before, probed)
    return
  }
  yield* streamCompactionPrunedTs(sessionID, undefined, false)
}

function* streamCompactionPrunedTs(
  sessionID: SessionID,
  startBefore: Cursor | undefined,
  startProbed: boolean,
): Generator<WithParts> {
  const size = 50
  let before = startBefore
  let probed = startProbed
  while (true) {
    const rows = Database.use((db) =>
      db
        .select()
        .from(MessageTable)
        .where(
          before
            ? and(eq(MessageTable.session_id, sessionID), older(before))
            : eq(MessageTable.session_id, sessionID),
        )
        .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
        .limit(size + 1)
        .all(),
    )
    if (rows.length === 0) {
      // Only a first empty page must distinguish "empty session" from "no
      // such session" exactly like page() does; later pages just end the walk.
      if (!probed) {
        const row = Database.use((db) =>
          db.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.id, sessionID)).get(),
        )
        if (!row) throw new NotFoundError({ message: `Session not found: ${sessionID}` })
      }
      return
    }
    probed = true
    const more = rows.length > size
    const slice = more ? rows.slice(0, size) : rows
    for (let start = 0; start < slice.length; start += HYDRATE_BATCH) {
      const batch = slice.slice(start, start + HYDRATE_BATCH)
      const partByMessage = prunedPartRows(batch.map((row) => row.id))
      for (const row of batch) {
        yield { info: info(row), parts: partByMessage.get(row.id) ?? [] }
      }
    }
    if (!more) return
    const tail = slice[slice.length - 1]!
    before = { id: tail.id, time: tail.time_created }
  }
}
/**
 * Bounded newest-first window: at most `limit` messages, returned oldest-first
 * (the same order `page().items` uses). Long-lived read paths that only need
 * recent context read through this instead of materializing the whole session.
 * It rides the same `page` primitive the HTTP route exposes, so no contract
 * changes; the caller decides the window size.
 */
export function recent(input: { sessionID: SessionID; limit: number }): WithParts[] {
  return page({ sessionID: input.sessionID, limit: input.limit }).items
}

/**
 * (W6) Bounded newest-first suffix read: hydrate pages from the newest message
 * backward until `stop` matches, then return that suffix oldest-first (the same
 * order `page().items` uses). Revert/cleanup only ever need the messages at or
 * after their revert point; a full `stream()` re-parsed every part of the whole
 * session (multi-MB tool outputs included) just to slice a short tail. The
 * returned array is exactly what was hydrated, so a caller that stops early
 * never pays for the history below it. When `stop` never matches (no boundary
 * message in the session) the whole session is returned, oldest-first.
 *
 * Ordering precondition: pages walk `(time_created, id)` descending order, while
 * callers express `stop` in id order (e.g. `msg.info.id <= messageID`). The suffix
 * boundary is exact only while id order agrees with `(time_created, id)` order —
 * ids are minted ascending with creation time. A clock step backwards or imported
 * rows carrying foreign `time_created` values can break that agreement, and the
 * `stop` match may then land on a different message than pure id order implies.
 */
export function tail(input: { sessionID: SessionID; stop: (msg: WithParts) => boolean }): WithParts[] {
  const collected: WithParts[] = []
  let before: string | undefined
  while (true) {
    const next = page({ sessionID: input.sessionID, limit: 50, before })
    if (next.items.length === 0) break
    for (let i = next.items.length - 1; i >= 0; i--) {
      const msg = next.items[i]!
      collected.push(msg)
      if (input.stop(msg)) return collected.reverse()
    }
    if (!next.more || !next.cursor) break
    before = next.cursor
  }
  return collected.reverse()
}

function sessionIDForMessage(message_id: MessageID): SessionID | undefined {
  return Database.use((db) =>
    db.select({ session_id: MessageTable.session_id }).from(MessageTable).where(eq(MessageTable.id, message_id)).get(),
  )?.session_id as SessionID | undefined
}

/**
 * Native parts read (CONTRACT-reader.md §2.5). reader_parts/parts_tail project
 * the message's sessionID from the replica handle, so resolve it from the message
 * row first; parts themselves are read from SQLite directly, so this arm has no
 * replica-staleness risk. Returns undefined to fall back to the TS arm.
 */
function nativeParts(message_id: MessageID, limit?: number): Part[] | undefined {
  const dbPath = nativeReaderDbPath(false)
  if (!dbPath) return
  const sessionID = sessionIDForMessage(message_id)
  if (!sessionID) return
  const result =
    limit === undefined
      ? SessionDataPlane.readNativeParts(dbPath, sessionID, message_id)
      : SessionDataPlane.readNativePartsTail(dbPath, sessionID, message_id, limit)
  if (!result) return
  return result.parts.map((entry) => hydratePart(entry as Part))
}

export function parts(message_id: MessageID) {
  return nativeParts(message_id) ?? partsTs(message_id)
}

function partsTs(message_id: MessageID) {
  const rows = Database.use((db) =>
    db.select().from(PartTable).where(eq(PartTable.message_id, message_id)).orderBy(PartTable.id).all(),
  )
  return rows.map((row) => part(row))
}

/**
 * (R1 hotspot-1) The last `limit` parts of a message, in the same ascending id
 * order `parts()` returns. The processor's doom-loop check used to call parts()
 * on every tool-call event and re-SELECT the message's entire history — O(N²)
 * over one assistant message during tool bursts (burst bench: glob p50 69ms →
 * 428ms @ n=50). part ids sort ascending by creation, so a descending
 * key-range scan plus reverse is the exact tail of parts().
 */
export function partsTail(message_id: MessageID, limit: number) {
  return nativeParts(message_id, limit) ?? partsTailTs(message_id, limit)
}

function partsTailTs(message_id: MessageID, limit: number) {
  const rows = Database.use((db) =>
    db
      .select()
      .from(PartTable)
      .where(eq(PartTable.message_id, message_id))
      .orderBy(desc(PartTable.id))
      .limit(limit)
      .all(),
  )
  return rows.map((row) => part(row)).reverse()
}

export function get(input: { sessionID: SessionID; messageID: MessageID }): WithParts {
  ensureStoredSummariesTrimmed(input.sessionID)
  SessionPartReconcile.ensureOrphansReconciled(input.sessionID)
  const row = Database.use((db) =>
    db
      .select()
      .from(MessageTable)
      .where(and(eq(MessageTable.id, input.messageID), eq(MessageTable.session_id, input.sessionID)))
      .get(),
  )
  if (!row) throw new NotFoundError({ message: `Message not found: ${input.messageID}` })
  return {
    info: info(row),
    parts: partsTs(input.messageID),
  }
}

/**
 * Cheap existence probe for read paths that must skip empty sessions without
 * hydrating any history (replaces `Session.messages(...).length === 0`).
 */
export function hasMessages(sessionID: SessionID): boolean {
  return (
    Database.use((db) =>
      db.select({ id: MessageTable.id }).from(MessageTable).where(eq(MessageTable.session_id, sessionID)).limit(1).get(),
    ) !== undefined
  )
}

/**
 * The session's snapshot range — the earliest `step-start` snapshot and the
 * latest `step-finish` snapshot — read with two indexed part queries instead of
 * hydrating the whole history. `SessionSummary.summarize` used to load every
 * message/part just to find these two values, so a long session
 * re-materialized its full history on every assistant message.
 *
 * Ordering matches `SessionSummary.computeDiff` over a full oldest-first load:
 * the first step-start and the last step-finish in message order. Empty-string
 * snapshots are ignored exactly like computeDiff's `if (part.snapshot)` guard.
 */
export function snapshotRange(sessionID: SessionID): { from?: string; to?: string } {
  const snapshotOf = (type: "step-start" | "step-finish", order: "asc" | "desc") =>
    Database.use((db) => {
      const query = db
        .select({ snapshot: sql<string | null>`json_extract(${PartTable.data}, '$.snapshot')` })
        .from(PartTable)
        .innerJoin(MessageTable, eq(PartTable.message_id, MessageTable.id))
        .where(
          and(
            eq(PartTable.session_id, sessionID),
            sql`json_extract(${PartTable.data}, '$.type') = ${type}`,
            sql`json_extract(${PartTable.data}, '$.snapshot') IS NOT NULL`,
            sql`json_extract(${PartTable.data}, '$.snapshot') != ''`,
          ),
        )
      return order === "asc"
        ? query.orderBy(MessageTable.time_created, MessageTable.id, PartTable.id).limit(1).get()
        : query.orderBy(desc(MessageTable.time_created), desc(MessageTable.id), desc(PartTable.id)).limit(1).get()
    })
  return {
    from: snapshotOf("step-start", "asc")?.snapshot ?? undefined,
    to: snapshotOf("step-finish", "desc")?.snapshot ?? undefined,
  }
}

/**
 * The target message plus its assistant children, hydrated with parts and
 * ordered oldest-first — the exact subset `SessionSummary` used to filter out
 * of a full-session load for its message-level diff. Bounded by the thread size
 * instead of the session history.
 */
export function messageThread(sessionID: SessionID, messageID: MessageID): WithParts[] {
  const rows = Database.use((db) =>
    db
      .select()
      .from(MessageTable)
      .where(
        and(
          eq(MessageTable.session_id, sessionID),
          or(
            eq(MessageTable.id, messageID),
            and(
              sql`json_extract(${MessageTable.data}, '$.role') = 'assistant'`,
              sql`json_extract(${MessageTable.data}, '$.parentID') = ${messageID}`,
            ),
          ),
        ),
      )
      .orderBy(MessageTable.time_created, MessageTable.id)
      .all(),
  )
  return hydrate(rows)
}

export type CompactedScan = {
  /** filterCompacted's chronological view. */
  messages: WithParts[]
  /**
   * The newest-first messages actually consumed from the source before the
   * boundary stop. Bounded by the compaction boundary; only an unbounded
   * session (no compaction) consumes everything, which is the normal case.
   *
   * This is only the bounded prefix consumed for THIS scan. Do not reuse it to
   * run a second `remoteCompaction: "text"` filter over the same array: that
   * view can need to keep reading past the remote pair, which this scan already
   * stopped short of. Re-scan the source for a different view.
   */
  raw: WithParts[]
  /** Whether a remote compaction part appeared inside `raw`. */
  hasRemoteCompaction: boolean
}

/**
 * The single boundary scan behind both compaction views. Consuming lazily is
 * the point: the loop stops pulling from the source at the first valid
 * compaction boundary, so `raw` (and the parts hydrated for it) stays bounded
 * instead of materializing the whole session per step. `filterCompacted` is
 * the view-only wrapper, so local and remote-text mode share one stop rule.
 */
export function scanCompacted(
  msgs: Iterable<WithParts>,
  options?: { remoteCompaction?: RemoteCompactionReplay },
): CompactedScan {
  const raw = [] as WithParts[]
  const result = [] as WithParts[]
  const completed = new Map<MessageID, MessageID>()
  const skipped = new Set<MessageID>()
  let hasRemoteCompaction = false
  let retain: MessageID | undefined
  for (const msg of msgs) {
    raw.push(msg)
    if (!hasRemoteCompaction && msg.parts.some((item) => item.type === "compaction" && item.remote !== undefined))
      hasRemoteCompaction = true
    result.push(msg)
    if (retain) {
      if (msg.info.id === retain) break
      continue
    }
    const completedSummary = completed.get(msg.info.id)
    if (msg.info.role === "user" && completedSummary) {
      const part = msg.parts.find((item): item is CompactionPart => item.type === "compaction")
      if (!part) continue
      if (options?.remoteCompaction === "text" && part.remote) {
        skipped.add(msg.info.id)
        skipped.add(completedSummary)
        continue
      }
      if (!part.tail_start_id) break
      retain = part.tail_start_id
      if (msg.info.id === retain) break
      continue
    }
    if (
      msg.info.role === "assistant" &&
      msg.info.summary &&
      msg.info.finish &&
      (!msg.info.error || isReplayableAborted(msg.info.error, msg.parts))
    ) {
      completed.set(msg.info.parentID, msg.info.id)
    }
  }
  result.reverse()
  const filtered = skipped.size ? result.filter((msg) => !skipped.has(msg.info.id)) : result
  const compactionIndex = filtered.findLastIndex(
    (msg) =>
      msg.info.role === "user" &&
      msg.parts.some((item): item is CompactionPart => item.type === "compaction" && item.tail_start_id !== undefined),
  )
  const compaction = filtered[compactionIndex]
  const part = compaction?.parts.find(
    (item): item is CompactionPart => item.type === "compaction" && item.tail_start_id !== undefined,
  )
  const summaryIndex = compaction
    ? filtered.findIndex(
        (msg, index) =>
          index > compactionIndex &&
          msg.info.role === "assistant" &&
          msg.info.summary &&
          msg.info.parentID === compaction.info.id,
      )
    : -1
  const tailIndex = part?.tail_start_id ? filtered.findIndex((msg) => msg.info.id === part.tail_start_id) : -1
  if (tailIndex >= 0 && tailIndex < compactionIndex && summaryIndex > compactionIndex) {
    return {
      messages: [
        ...filtered.slice(compactionIndex, summaryIndex + 1),
        ...filtered.slice(tailIndex, compactionIndex),
        ...filtered.slice(summaryIndex + 1),
      ],
      raw,
      hasRemoteCompaction,
    }
  }
  return { messages: filtered, raw, hasRemoteCompaction }
}

export function filterCompacted(msgs: Iterable<WithParts>, options?: { remoteCompaction?: RemoteCompactionReplay }) {
  return scanCompacted(msgs, options).messages
}

export const scanCompactedEffect = Effect.fnUntraced(function* (
  sessionID: SessionID,
  options?: { remoteCompaction?: RemoteCompactionReplay },
) {
  return scanCompacted(streamCompactionPruned(sessionID), options)
})

export const filterCompactedEffect = Effect.fnUntraced(function* (
  sessionID: SessionID,
  options?: { remoteCompaction?: RemoteCompactionReplay },
) {
  return (yield* scanCompactedEffect(sessionID, options)).messages
})

function codexResponsesMetadata(value: unknown) {
  if (!isRecord(value) || value.source !== "codex-responses") return undefined
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) =>
      typeof item === "string" || typeof item === "number" || typeof item === "boolean" ? [[key, String(item)]] : [],
    ),
  )
}

export function fromError(
  e: unknown,
  ctx: { providerID: ProviderID; aborted?: boolean },
): NonNullable<Assistant["error"]> {
  switch (true) {
    case ctx.aborted:
    case e instanceof DOMException && e.name === "AbortError":
    case e instanceof Error && e.name === "AbortError":
      return new AbortedError(
        { message: errorMessage(e) },
        {
          cause: e,
        },
      ).toObject()
    case OutputLengthError.isInstance(e):
      return e
    case LoadAPIKeyError.isInstance(e):
      return new AuthError(
        {
          providerID: ctx.providerID,
          message: e.message,
        },
        { cause: e },
      ).toObject()
    case (e as SystemError)?.code === "ECONNRESET":
      return new APIError(
        {
          message: "Connection reset by server",
          isRetryable: true,
          metadata: {
            code: (e as SystemError).code ?? "",
            syscall: (e as SystemError).syscall ?? "",
            message: (e as SystemError).message ?? "",
          },
        },
        { cause: e },
      ).toObject()
    case e instanceof Error && (e as FetchDecompressionError).code === "ZlibError":
      if (ctx.aborted) {
        return new AbortedError({ message: e.message }, { cause: e }).toObject()
      }
      return new APIError(
        {
          message: "Response decompression failed",
          isRetryable: true,
          metadata: {
            code: (e as FetchDecompressionError).code,
            message: e.message,
          },
        },
      ).toObject()
    case e instanceof ProviderError.HeaderTimeoutError:
      return new APIError(
        {
          message: e.message,
          isRetryable: true,
          metadata: {
            code: e.name,
            timeoutMs: String(e.ms),
          },
        },
        { cause: e },
      ).toObject()
    case APICallError.isInstance(e):
      const parsed = ProviderError.parseAPICallError({
        providerID: ctx.providerID,
        error: e,
      })
      if (parsed.type === "context_overflow") {
        return new ContextOverflowError(
          {
            message: parsed.message,
            responseBody: parsed.responseBody,
          },
          { cause: e },
        ).toObject()
      }
      const codexMetadata = codexResponsesMetadata(e.data)
      return new APIError(
        {
          message: parsed.message,
          statusCode: parsed.statusCode,
          isRetryable: codexMetadata ? e.isRetryable && codexMetadata.replaySafe !== "false" : parsed.isRetryable,
          responseHeaders: parsed.responseHeaders,
          responseBody: parsed.responseBody,
          metadata: codexMetadata ? { ...parsed.metadata, ...codexMetadata } : parsed.metadata,
        },
        { cause: e },
      ).toObject()
    case TypeValidationError.isInstance(e): {
      const validation = ProviderError.parseValidationError(e)
      if (!validation) return new NamedError.Unknown({ message: errorMessage(e) }, { cause: e }).toObject()
      return new APIError(
        {
          message: validation.message,
          isRetryable: validation.isRetryable,
          responseBody: validation.responseBody,
          metadata: validation.metadata,
        },
        { cause: e },
      ).toObject()
    }
    case e instanceof Error:
      return new NamedError.Unknown({ message: errorMessage(e) }, { cause: e }).toObject()
    default:
      try {
        const parsed = ProviderError.parseStreamError(e)
        if (parsed) {
          if (parsed.type === "context_overflow") {
            return new ContextOverflowError(
              {
                message: parsed.message,
                responseBody: parsed.responseBody,
              },
              { cause: e },
            ).toObject()
          }
          return new APIError(
            {
              message: parsed.message,
              isRetryable: parsed.isRetryable,
              responseBody: parsed.responseBody,
            },
            {
              cause: e,
            },
          ).toObject()
        }
      } catch {}
      return new NamedError.Unknown({ message: JSON.stringify(e) }, { cause: e }).toObject()
  }
}

export * as MessageV2 from "./message-v2"
