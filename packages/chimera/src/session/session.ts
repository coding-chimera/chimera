import { Slug } from "@opencode-ai/core/util/slug"
import path from "path"
import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { Decimal } from "decimal.js"
import { type ProviderMetadata, type LanguageModelUsage } from "ai"
import { Flag } from "@opencode-ai/core/flag/flag"
import { BackgroundJob } from "@/agent/background-job"
import { EditIntentClaims } from "@/chimera/edit-intent"
import { runSessionRemoveHooks } from "@/util/session-cleanup-hooks"
import { ProcessRegistry } from "@/chimera/process-registry"
import { ProcessWatch } from "@/chimera/process-watch"
import { InstallationVersion } from "@opencode-ai/core/installation/version"

import { Database } from "@/storage/db"
import { NotFoundError } from "@/storage/storage"
import { eq, sql } from "drizzle-orm"
import { and } from "drizzle-orm"
import { gte } from "drizzle-orm"
import { isNull } from "drizzle-orm"
import { isNotNull } from "drizzle-orm"
import { desc } from "drizzle-orm"
import { like } from "drizzle-orm"
import { inArray } from "drizzle-orm"
import { lt } from "drizzle-orm"
import { ne, or } from "drizzle-orm"
import { SyncEvent } from "../sync"
import type { SQL } from "drizzle-orm"
import { MessageTable, PartTable, SessionTable } from "@/storage/tables/session.sql"
import { ProjectTable } from "../project/project.sql"
import { Storage } from "@/storage/storage"
import * as Log from "@opencode-ai/core/util/log"
import { MessageV2 } from "./message-v2"
import { SessionErrorEvent } from "./error-event"
import type { InstanceContext } from "../project/instance"
import { InstanceState } from "@/effect/instance-state"
import { Snapshot } from "@/snapshot"
import { ProjectID } from "../project/schema"
import { WorkspaceID } from "../control-plane/schema"
import { SessionID, MessageID, PartID } from "@/contracts/session-ids"
import { ModelID, ProviderID } from "@/provider/schema"
import { Config } from "@/config/config"
import { ConfigPaths } from "@/config/paths"

import type { Provider } from "@/provider/provider"
import { Permission } from "@/permission"
import { Global } from "@opencode-ai/core/global"
import { copySessionState, deleteSessionMemory, ensureSessionState } from "@/memory/store"
import { copy as copyWorkBrief } from "./work-brief"
import { Effect, Layer, Option, Context, Schema, Semaphore, Types } from "effect"
import { SessionStatus } from "./status"
import { zod } from "@/util/effect-zod"
import { NonNegativeInt, optionalOmitUndefined, withStatics } from "@/util/schema"
import { SessionDataPlane } from "./data-plane"
import { EventID } from "@/sync/schema"
import { toPartialRow } from "./session-patch"
import { InstanceStore } from "@/project/instance-store"
import { registerDisposer } from "@/effect/instance-registry"
import { Heap } from "@/cli/heap"
import { ToolSpool } from "@/util/tool-spool"
import { LiveToolParts } from "./live-tool-parts"

const log = Log.create({ service: "session" })

const parentTitlePrefix = "New session - "
const childTitlePrefix = "Child session - "

function createDefaultTitle(isChild = false) {
  return (isChild ? childTitlePrefix : parentTitlePrefix) + new Date().toISOString()
}

export function isDefaultTitle(title: string) {
  return new RegExp(
    `^(${parentTitlePrefix}|${childTitlePrefix})\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$`,
  ).test(title)
}

type SessionRow = typeof SessionTable.$inferSelect

export function fromRow(row: SessionRow): Info {
  const summary =
    row.summary_additions !== null || row.summary_deletions !== null || row.summary_files !== null
      ? {
          additions: row.summary_additions ?? 0,
          deletions: row.summary_deletions ?? 0,
          files: row.summary_files ?? 0,
          diffs: row.summary_diffs ?? undefined,
        }
      : undefined
  const share = row.share_url ? { url: row.share_url } : undefined
  const revert = row.revert ?? undefined
  return {
    id: row.id,
    slug: row.slug,
    projectID: row.project_id,
    workspaceID: row.workspace_id ?? undefined,
    directory: row.directory,
    path: row.path ?? undefined,
    parentID: row.parent_id ?? undefined,
    kind: row.kind ?? undefined,
    title: row.title,
    agent: row.agent ?? undefined,
    client: row.client ?? undefined,
    model: row.model
      ? {
          id: ModelID.make(row.model.id),
          providerID: ProviderID.make(row.model.providerID),
          variant: row.model.variant,
        }
      : undefined,
    usage: row.usage ?? undefined,
    version: row.version,
    summary,
    share,
    revert,
    permission: row.permission ?? undefined,
    time: {
      created: row.time_created,
      updated: row.time_updated,
      compacting: row.time_compacting ?? undefined,
      archived: row.time_archived ?? undefined,
    },
  }
}

export function toRow(info: Info) {
  return {
    id: info.id,
    project_id: info.projectID,
    workspace_id: info.workspaceID,
    parent_id: info.parentID,
    kind: info.kind,
    slug: info.slug,
    directory: info.directory,
    path: info.path,
    title: info.title,
    agent: info.agent,
    client: info.client,
    model: info.model,
    usage: info.usage,
    version: info.version,
    share_url: info.share?.url,
    summary_additions: info.summary?.additions,
    summary_deletions: info.summary?.deletions,
    summary_files: info.summary?.files,
    summary_diffs: info.summary?.diffs,
    revert: info.revert ?? null,
    permission: info.permission,
    time_created: info.time.created,
    time_updated: info.time.updated,
    time_compacting: info.time.compacting,
    time_archived: info.time.archived,
  }
}

function getForkedTitle(title: string): string {
  const match = title.match(/^(.+) \(fork #(\d+)\)$/)
  if (match) {
    const base = match[1]
    const num = parseInt(match[2], 10)
    return `${base} (fork #${num + 1})`
  }
  return `${title} (fork #1)`
}

// Question side-channel sessions explain selected content and must never take
// over the parent task. Denying the delegation tools removes them from the
// model's tool list (Permission.disabled), not merely blocks calls.
const QUESTION_PERMISSION: Permission.Ruleset = [
  { permission: "task", pattern: "*", action: "deny" },
  { permission: "chimera_swarm", pattern: "*", action: "deny" },
  { permission: "orchestrate", pattern: "*", action: "deny" },
]

function sessionPath(worktree: string, cwd: string) {
  return path.relative(path.resolve(worktree), cwd).replaceAll("\\", "/")
}

const Summary = Schema.Struct({
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
  files: NonNegativeInt,
  diffs: optionalOmitUndefined(Schema.Array(Snapshot.FileDiff)),
})

const Share = Schema.Struct({
  url: Schema.String,
})

// Legacy HTTP accepted negative values here. Keep archive timestamps permissive
// while excluding non-finite values that cannot round-trip through JSON.
export const ArchivedTimestamp = Schema.Finite

const Time = Schema.Struct({
  created: NonNegativeInt,
  updated: NonNegativeInt,
  compacting: optionalOmitUndefined(NonNegativeInt),
  archived: optionalOmitUndefined(ArchivedTimestamp),
})

const Revert = Schema.Struct({
  messageID: MessageID,
  partID: optionalOmitUndefined(PartID),
  snapshot: optionalOmitUndefined(Schema.String),
  diff: optionalOmitUndefined(Schema.String),
})

const Model = Schema.Struct({
  id: ModelID,
  providerID: ProviderID,
  variant: optionalOmitUndefined(Schema.String),
})

// Client environment that owns a session's conversation. Frozen at creation
// (`createNext`), inherited by child sessions and forks, and only resynced at a
// compaction boundary via `updateClient`. Unknown/legacy sessions have no value
// and keep the terminal wording.
export const Client = Schema.Literals(["webui", "tui", "cli", "acp", "desktop"])
export type Client = Types.DeepMutable<Schema.Schema.Type<typeof Client>>
export function isClient(value: string | undefined): value is Client {
  return value !== undefined && Schema.is(Client)(value)
}

// Optional session role. `"question"` marks a question side-channel fork of a
// parent session (see Session.fork); ordinary sessions have no kind.
export const SessionKind = Schema.Literals(["question"])
export type SessionKind = Types.DeepMutable<Schema.Schema.Type<typeof SessionKind>>

const UsageCost = Schema.Struct({
  total: Schema.Finite,
  last: Schema.Finite,
})

export const Usage = Schema.Struct({
  total: MessageV2.TokenUsage,
  last: MessageV2.TokenUsage,
  modelContextWindow: optionalOmitUndefined(NonNegativeInt),
  cost: UsageCost,
})
  .annotate({ identifier: "SessionUsage" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type Usage = Types.DeepMutable<Schema.Schema.Type<typeof Usage>>

export type RemoteCompactionLock =
  | {
      providerID: ProviderID
      modelID: ModelID
      endpoint: "codex"
      messageID: MessageID
      partID: PartID
    }
  | {
      providerID: ProviderID
      modelID: ModelID
      endpoint: "provider"
      wireModelID: string
      driver: "codex-responses"
      format: "responses_compaction_v1"
      wireAPI: "responses"
      compatibilityKey: string
      messageID: MessageID
      partID: PartID
    }

export const Info = Schema.Struct({
  id: SessionID,
  slug: Schema.String,
  projectID: ProjectID,
  workspaceID: optionalOmitUndefined(WorkspaceID),
  directory: Schema.String,
  path: optionalOmitUndefined(Schema.String),
  parentID: optionalOmitUndefined(SessionID),
  kind: optionalOmitUndefined(SessionKind),
  summary: optionalOmitUndefined(Summary),
  share: optionalOmitUndefined(Share),
  title: Schema.String,
  agent: optionalOmitUndefined(Schema.String),
  client: optionalOmitUndefined(Client),
  model: optionalOmitUndefined(Model),
  version: Schema.String,
  usage: optionalOmitUndefined(Usage),
  time: Time,
  permission: optionalOmitUndefined(Permission.Ruleset),
  revert: optionalOmitUndefined(Revert),
})
  .annotate({ identifier: "Session" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type Info = Types.DeepMutable<Schema.Schema.Type<typeof Info>>

export const ProjectInfo = Schema.Struct({
  id: ProjectID,
  name: optionalOmitUndefined(Schema.String),
  worktree: Schema.String,
})
  .annotate({ identifier: "ProjectSummary" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type ProjectInfo = Types.DeepMutable<Schema.Schema.Type<typeof ProjectInfo>>

export const GlobalInfo = Schema.Struct({
  ...Info.fields,
  project: Schema.NullOr(ProjectInfo),
})
  .annotate({ identifier: "GlobalSession" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type GlobalInfo = Types.DeepMutable<Schema.Schema.Type<typeof GlobalInfo>>

export const CreateInput = Schema.optional(
  Schema.Struct({
    parentID: Schema.optional(SessionID),
    title: Schema.optional(Schema.String),
    agent: Schema.optional(Schema.String),
    model: Schema.optional(Model),
    permission: Schema.optional(Permission.Ruleset),
    workspaceID: Schema.optional(WorkspaceID),
    client: Schema.optional(Client),
  }),
).pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type CreateInput = Types.DeepMutable<Schema.Schema.Type<typeof CreateInput>>

export const ForkInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  // Optional target parent. Question side-channel forks point at the main
  // session so they stay out of the subagent/children surface.
  parentID: Schema.optional(SessionID),
  // Copy the source session's work_brief row into the new session.
  workbrief: Schema.optional(Schema.Boolean),
  // Include the anchor message itself (default: messages strictly before it).
  inclusive: Schema.optional(Schema.Boolean),
  title: Schema.optional(Schema.String),
  agent: Schema.optional(Schema.String),
  model: Schema.optional(
    Schema.Struct({
      providerID: ProviderID,
      modelID: ModelID,
      variant: optionalOmitUndefined(Schema.String),
    }),
  ),
  kind: Schema.optional(SessionKind),
}).pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type ForkInput = Types.DeepMutable<Schema.Schema.Type<typeof ForkInput>>
export const GetInput = SessionID
export const ChildrenInput = SessionID
export const RemoveInput = SessionID
export const SetTitleInput = Schema.Struct({ sessionID: SessionID, title: Schema.String }).pipe(
  withStatics((s) => ({ get zod() { return zod(s) } })),
)
export const SetArchivedInput = Schema.Struct({
  sessionID: SessionID,
  time: Schema.optional(Schema.NullOr(ArchivedTimestamp)),
}).pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export const SetPermissionInput = Schema.Struct({
  sessionID: SessionID,
  permission: Permission.Ruleset,
}).pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export const SetRevertInput = Schema.Struct({
  sessionID: SessionID,
  revert: Schema.optional(Revert),
  summary: Schema.optional(Summary),
}).pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export const MessagesInput = Schema.Struct({
  sessionID: SessionID,
  limit: Schema.optional(NonNegativeInt),
}).pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export const ListCursor = Schema.Struct({
  id: SessionID,
  time: Schema.Finite,
})
export type ListCursor = typeof ListCursor.Type
const decodeListCursor = Schema.decodeUnknownSync(ListCursor)
export const listCursor = {
  encode(value: ListCursor) {
    return Buffer.from(JSON.stringify(value)).toString("base64url")
  },
  decode(value: string) {
    return decodeListCursor(JSON.parse(Buffer.from(value, "base64url").toString("utf8")))
  },
}

export type ListInput = {
  directory?: string
  scope?: "project"
  path?: string
  workspaceID?: WorkspaceID
  roots?: boolean
  start?: number
  cursor?: ListCursor
  search?: string
  limit?: number
  archived?: boolean
  kind?: SessionKind
  parentID?: SessionID
}

export interface PruneInput {
  /** Remove sessions whose `time.updated` is older than this epoch-ms cutoff. */
  cutoff: number
  /** Report what would be removed without deleting anything. Defaults to true. */
  dryRun?: boolean
}

export interface PruneSession {
  id: SessionID
  title: string
  timeUpdated: number
  messages: number
  parts: number
  bytes: number
}

export interface PruneResult {
  cutoff: number
  dryRun: boolean
  sessions: PruneSession[]
  totalMessages: number
  totalParts: number
  totalBytes: number
  /** Old sessions kept because they (or a descendant) are still active. */
  skippedActive: number
  /** Sessions actually removed; always 0 on a dry run. */
  removedSessions: number
  /** Orphan `session_diff` files removed by the GC pass; 0 on a dry run. */
  removedOrphanDiffs: number
}

const CreatedEventSchema = Schema.Struct({
  sessionID: SessionID,
  info: Info,
})

const UpdatedShare = Schema.Struct({
  url: Schema.optional(Schema.NullOr(Schema.String)),
})

const UpdatedTime = Schema.Struct({
  created: Schema.optional(Schema.NullOr(NonNegativeInt)),
  updated: Schema.optional(Schema.NullOr(NonNegativeInt)),
  compacting: Schema.optional(Schema.NullOr(NonNegativeInt)),
  archived: Schema.optional(Schema.NullOr(ArchivedTimestamp)),
})

const UpdatedInfo = Schema.Struct({
  id: Schema.optional(Schema.NullOr(SessionID)),
  slug: Schema.optional(Schema.NullOr(Schema.String)),
  projectID: Schema.optional(Schema.NullOr(ProjectID)),
  workspaceID: Schema.optional(Schema.NullOr(WorkspaceID)),
  directory: Schema.optional(Schema.NullOr(Schema.String)),
  path: Schema.optional(Schema.NullOr(Schema.String)),
  parentID: Schema.optional(Schema.NullOr(SessionID)),
  summary: Schema.optional(Schema.NullOr(Summary)),
  share: Schema.optional(UpdatedShare),
  title: Schema.optional(Schema.NullOr(Schema.String)),
  agent: Schema.optional(Schema.NullOr(Schema.String)),
  client: Schema.optional(Client),
  model: Schema.optional(Schema.NullOr(Model)),
  version: Schema.optional(Schema.NullOr(Schema.String)),
  usage: Schema.optional(Schema.NullOr(Usage)),
  time: Schema.optional(UpdatedTime),
  permission: Schema.optional(Schema.NullOr(Permission.Ruleset)),
  revert: Schema.optional(Schema.NullOr(Revert)),
})

const UpdatedEventSchema = Schema.Struct({
  sessionID: SessionID,
  info: UpdatedInfo,
})

export const Event = {
  Created: SyncEvent.define({
    type: "session.created",
    version: 1,
    aggregate: "sessionID",
    schema: CreatedEventSchema,
  }),
  Updated: SyncEvent.define({
    type: "session.updated",
    version: 1,
    aggregate: "sessionID",
    schema: UpdatedEventSchema,
    busSchema: CreatedEventSchema,
  }),
  Deleted: SyncEvent.define({
    type: "session.deleted",
    version: 1,
    aggregate: "sessionID",
    schema: CreatedEventSchema,
  }),
  PermissionSlot: SyncEvent.define({
    type: "session.permission.slot",
    version: 1,
    aggregate: "sessionID",
    schema: Schema.Struct({
      sessionID: SessionID,
      rules: Permission.Ruleset,
      timestamp: NonNegativeInt,
    }),
  }),
  Diff: BusEvent.define(
    "session.diff",
    Schema.Struct({
      sessionID: SessionID,
      diff: Schema.Array(Snapshot.FileDiff),
    }),
  ),
  Error: BusEvent.define("session.error", SessionErrorEvent.ErrorSchema),
}

export function plan(input: { slug: string; time: { created: number } }, instance: InstanceContext) {
  const base = instance.project.vcs
    ? path.join(instance.worktree, ConfigPaths.APP_CONFIG_DIR, "plans")
    : path.join(Global.Path.data, "plans")
  return path.join(base, [input.time.created, input.slug].join("-") + ".md")
}

export const getUsage = (input: {
  model: Provider.Model
  usage: LanguageModelUsage
  metadata?: ProviderMetadata
  estimatedInputTokens?: number
}) => {
  const safe = (value: number) => {
    if (!Number.isFinite(value)) return 0
    return value
  }
  const inputTokens = safe(input.usage.inputTokens ?? input.estimatedInputTokens ?? 0)
  const outputTokens = safe(input.usage.outputTokens ?? 0)
  const reasoningTokens = safe(input.usage.outputTokenDetails?.reasoningTokens ?? input.usage.reasoningTokens ?? 0)

  const cacheReadInputTokens = safe(
    input.usage.inputTokenDetails?.cacheReadTokens ?? input.usage.cachedInputTokens ?? 0,
  )
  const cacheWriteInputTokens = safe(
    Number(
      input.usage.inputTokenDetails?.cacheWriteTokens ??
        input.metadata?.["anthropic"]?.["cacheCreationInputTokens"] ??
        // google-vertex-anthropic returns metadata under "vertex" key
        // (AnthropicMessagesLanguageModel custom provider key from 'vertex.anthropic.messages')
        input.metadata?.["vertex"]?.["cacheCreationInputTokens"] ??
        // @ts-expect-error
        input.metadata?.["bedrock"]?.["usage"]?.["cacheWriteInputTokens"] ??
        // @ts-expect-error
        input.metadata?.["venice"]?.["usage"]?.["cacheCreationInputTokens"] ??
        0,
    ),
  )

  // AI SDK v6 normalized inputTokens to include cached tokens across all providers
  // (including Anthropic/Bedrock which previously excluded them). Always subtract cache
  // tokens to get the non-cached input count for separate cost calculation.
  const adjustedInputTokens = safe(inputTokens - cacheReadInputTokens - cacheWriteInputTokens)

  const total = input.usage.totalTokens

  const tokens = {
    total,
    input: adjustedInputTokens,
    output: safe(outputTokens - reasoningTokens),
    reasoning: reasoningTokens,
    cache: {
      write: cacheWriteInputTokens,
      read: cacheReadInputTokens,
    },
  }

  const contextTokens = inputTokens
  const costInfo =
    input.model.cost?.tiers
      ?.filter((item) => item.tier.type === "context" && contextTokens > item.tier.size)
      .sort((a, b) => b.tier.size - a.tier.size)[0] ??
    (input.model.cost?.experimentalOver200K && contextTokens > 200_000
      ? input.model.cost.experimentalOver200K
      : input.model.cost)
  const totalNanoAiu = input.metadata?.["copilot"]?.["totalNanoAiu"]
  return {
    cost:
      typeof totalNanoAiu === "number" && Number.isFinite(totalNanoAiu) && totalNanoAiu >= 0
        ? new Decimal(totalNanoAiu).div(100_000_000_000).toNumber()
        : safe(
            new Decimal(0)
              .add(new Decimal(tokens.input).mul(costInfo?.input ?? 0).div(1_000_000))
              .add(new Decimal(tokens.output).mul(costInfo?.output ?? 0).div(1_000_000))
              .add(new Decimal(tokens.cache.read).mul(costInfo?.cache?.read ?? 0).div(1_000_000))
              .add(new Decimal(tokens.cache.write).mul(costInfo?.cache?.write ?? 0).div(1_000_000))
              // TODO: update models.dev to have better pricing model, for now:
              // charge reasoning tokens at the same rate as output tokens
              .add(new Decimal(tokens.reasoning).mul(costInfo?.output ?? 0).div(1_000_000))
              .toNumber(),
          ),
    tokens,
  }
}

function usageTotal(tokens: MessageV2.TokenUsage) {
  return Math.max(
    tokens.total ?? 0,
    tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write,
  )
}

function normalizeUsageTokens(tokens: MessageV2.TokenUsage): MessageV2.TokenUsage {
  return {
    total: usageTotal(tokens),
    input: tokens.input,
    output: tokens.output,
    reasoning: tokens.reasoning,
    cache: {
      read: tokens.cache.read,
      write: tokens.cache.write,
    },
  }
}

function addUsageTokens(left: MessageV2.TokenUsage, right: MessageV2.TokenUsage): MessageV2.TokenUsage {
  return {
    total: usageTotal(left) + usageTotal(right),
    input: left.input + right.input,
    output: left.output + right.output,
    reasoning: left.reasoning + right.reasoning,
    cache: {
      read: left.cache.read + right.cache.read,
      write: left.cache.write + right.cache.write,
    },
  }
}

export function appendUsage(
  usage: Usage | undefined,
  input: { tokens: MessageV2.TokenUsage; cost: number; modelContextWindow?: number },
): Usage {
  return {
    total: addUsageTokens(
      usage?.total ?? { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      input.tokens,
    ),
    last: normalizeUsageTokens(input.tokens),
    modelContextWindow: input.modelContextWindow ?? usage?.modelContextWindow,
    cost: {
      total: new Decimal(usage?.cost.total ?? 0).add(input.cost).toNumber(),
      last: input.cost,
    },
  }
}

export class BusyError extends Error {
  constructor(public readonly sessionID: string) {
    super(`Session ${sessionID} is busy`)
  }
}

export type NotFound = InstanceType<typeof NotFoundError>

export interface Interface {
  readonly list: (input?: ListInput) => Effect.Effect<Info[]>
  readonly create: (input?: {
    parentID?: SessionID
    title?: string
    agent?: string
    model?: Schema.Schema.Type<typeof Model>
    permission?: Permission.Ruleset
    workspaceID?: WorkspaceID
    client?: Client
  }) => Effect.Effect<Info>
  readonly fork: (input: ForkInput) => Effect.Effect<Info, NotFound>
  readonly touch: (sessionID: SessionID) => Effect.Effect<void>
  readonly get: (id: SessionID) => Effect.Effect<Info, NotFound>
  readonly setTitle: (input: { sessionID: SessionID; title: string }) => Effect.Effect<void>
  /**
   * Persist the model the session's turns actually resolve to. Written on every
   * mismatch, independent of the experimental event system, so `session.model`
   * is not a creation-time snapshot on the default v1 path. Optional on the
   * interface only because partial Session.Service mocks exist outside this
   * module; the real layer always provides it.
   */
  readonly setModel?: (input: { sessionID: SessionID; model: Info["model"] }) => Effect.Effect<void>
  /**
   * Resync the frozen client environment at a compaction boundary: a session
   * created under one client and compacted from another adopts the driving
   * client. Writes only `client` (no `time.updated` bump); normal turns never
   * call this, so the creation-time freeze is otherwise unchanged. Optional on
   * the interface only because partial Session.Service mocks exist outside this
   * module; the real layer always provides it.
   */
  readonly updateClient?: (input: { sessionID: SessionID; client: Client }) => Effect.Effect<void>
  readonly setArchived: (input: { sessionID: SessionID; time?: number | null }) => Effect.Effect<void>
  /**
   * Marks or clears the compaction window (time_compacting). Optional on the
   * interface only because partial Session.Service mocks exist outside this
   * module; the real layer always provides it.
   */
  readonly setCompacting?: (input: { sessionID: SessionID; time?: number | null }) => Effect.Effect<void>
  readonly setPermission: (input: { sessionID: SessionID; permission: Permission.Ruleset }) => Effect.Effect<void>
  readonly updatePermissionSlots: (input: {
    sessionID: SessionID
    rules: Permission.Ruleset
  }) => Effect.Effect<void, NotFound>
  readonly setRevert: (input: {
    sessionID: SessionID
    revert: Info["revert"]
    summary: Info["summary"]
  }) => Effect.Effect<void>
  readonly clearRevert: (sessionID: SessionID) => Effect.Effect<void>
  readonly recordUsage: (input: {
    sessionID: SessionID
    tokens: MessageV2.TokenUsage
    cost: number
    modelContextWindow?: number
  }) => Effect.Effect<void, NotFound>
  readonly setSummary: (input: { sessionID: SessionID; summary: Info["summary"] }) => Effect.Effect<void>
  readonly diff: (sessionID: SessionID) => Effect.Effect<Snapshot.FileDiff[]>
  readonly messages: (input: { sessionID: SessionID; limit?: number }) => Effect.Effect<MessageV2.WithParts[]>
  readonly children: (parentID: SessionID) => Effect.Effect<Info[]>
  /**
   * Child session ids only. `children` parses every json column per row
   * (summary_diffs, revert, permission, usage, ...), which the 50ms
   * SessionActivity liveness poll and remove()'s cascade do not need — they
   * only read `.id`. Optional on the interface for the same reason as
   * setCompacting: partial Session.Service mocks exist outside this module;
   * the real layer always provides it.
   */
  readonly childrenIDs?: (parentID: SessionID) => Effect.Effect<string[]>
  readonly remove: (sessionID: SessionID) => Effect.Effect<void, NotFound>
  /**
   * Retention cleanup: remove every session in the current project whose
   * `time.updated` is older than `cutoff`, skipping sessions that are active
   * (SessionStatus) or own a running background job. Dry runs report counts
   * and bytes without mutating; real runs reuse `remove` so message/part and
   * `session_diff` cleanup stay in one place, then GC orphan diff files.
   * Optional on the interface for the same reason as `setCompacting`: partial
   * Session.Service mocks exist outside this module; the real layer always
   * provides it.
   */
  readonly prune?: (input: PruneInput) => Effect.Effect<PruneResult>
  readonly updateMessage: <T extends MessageV2.Info>(msg: T) => Effect.Effect<T>
  readonly removeMessage: (input: { sessionID: SessionID; messageID: MessageID }) => Effect.Effect<MessageID>
  readonly removePart: (input: { sessionID: SessionID; messageID: MessageID; partID: PartID }) => Effect.Effect<PartID>
  readonly getPart: (input: {
    sessionID: SessionID
    messageID: MessageID
    partID: PartID
  }) => Effect.Effect<MessageV2.Part | undefined>
  readonly updatePart: <T extends MessageV2.Part>(part: T) => Effect.Effect<T>
  readonly updatePartDelta: (input: {
    sessionID: SessionID
    messageID: MessageID
    partID: PartID
    field: string
    delta: string
  }) => Effect.Effect<void>
  /** Finds the first message matching the predicate, searching newest-first. */
  readonly findMessage: (
    sessionID: SessionID,
    predicate: (msg: MessageV2.WithParts) => boolean,
  ) => Effect.Effect<Option.Option<MessageV2.WithParts>>
  readonly remoteCompactionLock: (sessionID: SessionID) => Effect.Effect<RemoteCompactionLock | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Session") {}

export type Patch = Types.DeepMutable<SyncEvent.Event<typeof Event.Updated>["data"]["info"]>

const db = <T>(fn: (d: Parameters<typeof Database.use>[0] extends (trx: infer D) => any ? D : never) => T) =>
  Effect.sync(() => Database.use(fn))

function normalizePermissionSlots(rules: Permission.Ruleset): Permission.Ruleset {
  const slots = new Map<string, Permission.Rule>()
  for (const rule of rules) {
    // JSON tuple keeps the composite key unambiguous: a NUL inside either
    // field can no longer collide with a separator-joined pair.
    slots.set(JSON.stringify([rule.permission, rule.pattern]), rule)
  }
  return Array.from(slots.values())
}

export const layer: Layer.Layer<Service, never, Bus.Service | Storage.Service | SyncEvent.Service | Config.Service> =
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const storage = yield* Storage.Service
      const sync = yield* SyncEvent.Service
      const config = yield* Config.Service
      const background = Option.getOrUndefined(yield* Effect.serviceOption(BackgroundJob.Service))
      // Construction-time capture (the BackgroundJob pattern): a runtime
      // serviceOption read here would be None whenever Session methods run
      // through a runtime whose output lacks SessionStatus (e.g. the
      // compaction/summary/revert makeRuntime paths, which only provide
      // Session.defaultLayer into their own construction). defaultLayer
      // self-provides SessionStatus so production always captures Some.
      const status = Option.getOrUndefined(yield* Effect.serviceOption(SessionStatus.Service))

      const createNext = Effect.fn("Session.createNext")(function* (input: {
        id?: SessionID
        title?: string
        agent?: string
        model?: Schema.Schema.Type<typeof Model>
        parentID?: SessionID
        workspaceID?: WorkspaceID
        directory: string
        path?: string
        permission?: Permission.Ruleset
        client?: Client
        kind?: SessionKind
      }) {
        const ctx = yield* InstanceState.context
        // Freeze the owning client environment: an explicit value wins, a child
        // session inherits its parent's value, and an unknown/legacy session
        // stays undefined (terminal wording). Only a compaction boundary resyncs
        // it afterwards, via `updateClient`.
        const client =
          input.client ??
          (input.parentID
            ? ((yield* db((d) =>
                d
                  .select({ client: SessionTable.client })
                  .from(SessionTable)
                  .where(eq(SessionTable.id, input.parentID!))
                  .get(),
              ))?.client ?? undefined)
            : undefined)
        const result: Info = {
          id: SessionID.descending(input.id),
          slug: Slug.create(),
          version: InstallationVersion,
          projectID: ctx.project.id,
          directory: input.directory,
          path: input.path,
          workspaceID: input.workspaceID,
          parentID: input.parentID,
          kind: input.kind,
          title: input.title ?? createDefaultTitle(!!input.parentID),
          agent: input.agent,
          client,
          model: input.model,
          permission: input.permission,
          time: {
            created: Date.now(),
            updated: Date.now(),
          },
        }
        log.info("created", result)

        const state = yield* acquireWriter(result.id)
        const created = state
          ? yield* Effect.promise(() => {
              const info = { sessionID: result.id, info: result }
              const eventId = EventID.ascending()
              return writeNative(
                state,
                {
                  data: JSON.stringify(toRow(result)),
                  timeUpdated: result.time.updated,
                  eventId,
                  eventData: JSON.stringify(info),
                },
                state.driver.writerCreateSession.bind(state.driver),
                state.driver.writerProbeCreateSession.bind(state.driver),
              ).then((result) => ({ result, info, eventId }))
            })
          : undefined
        if (created?.result?.status === "committed") {
          void Bus.publish(Event.Created, created.info, { id: created.eventId })
          if (!Flag.OPENCODE_EXPERIMENTAL_WORKSPACES) yield* bus.publish(Event.Updated, created.info)
        } else if (created?.result?.status !== "already_committed") {
          yield* sync.run(Event.Created, { sessionID: result.id, info: result })
          if (!Flag.OPENCODE_EXPERIMENTAL_WORKSPACES) {
            // This only exist for backwards compatibility. We should not be
            // manually publishing this event; it is a sync event now
            yield* bus.publish(Event.Updated, {
              sessionID: result.id,
              info: result,
            })
          }
        }
        if ((yield* config.get()).memories?.enabled === true) {
          ensureSessionState({
            sessionID: result.id,
            watermark: result.time.updated,
            mode: input.parentID ? "disabled" : "enabled",
          })
        }

        return result
      })

      const get = Effect.fn("Session.get")(function* (id: SessionID) {
        const row = yield* db((d) => d.select().from(SessionTable).where(eq(SessionTable.id, id)).get())
        if (!row) return yield* Effect.fail(new NotFoundError({ message: `Session not found: ${id}` }))
        return fromRow(row)
      })

      const list = Effect.fn("Session.list")(function* (input?: ListInput) {
        const ctx = yield* InstanceState.context
        return Array.from(listByProject({ projectID: ctx.project.id, ...input }))
      })

      const children = Effect.fn("Session.children")(function* (parentID: SessionID) {
        const rows = yield* db((d) =>
          d
            .select()
            .from(SessionTable)
            .where(and(eq(SessionTable.parent_id, parentID), or(isNull(SessionTable.kind), ne(SessionTable.kind, "question"))))
            .all(),
        )
        return rows.map(fromRow)
      })

      const childrenIDs = Effect.fn("Session.childrenIDs")(function* (parentID: SessionID) {
        const rows = yield* db((d) =>
          d.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.parent_id, parentID)).all(),
        )
        return rows.map((row) => row.id)
      })

      const removeUnlocked: Interface["remove"] = Effect.fnUntraced(function* (sessionID: SessionID) {
        const session = yield* get(sessionID)
        try {
          // `remove` needs to work in all cases, such as broken sessions
          // that run cleanup. In certain cases these will run without any
          // instance state, so we need to turn off publishing of events and
          // background-job cancellation in that case.
          const hasInstance = yield* InstanceState.directory.pipe(
            Effect.as(true),
            Effect.catchCause(() => Effect.succeed(false)),
          )

          // Cancel background jobs owned or dispatched by this session BEFORE
          // querying childrenIDs: a running orchestrator or batched worker
          // spawner would otherwise keep creating child sessions racing the
          // child deletion below. Single-level here; each child's own
          // remove() cleans up any work it still owns.
          if (hasInstance) yield* cancelBackgroundJobs(background, sessionID)

          const kids = yield* childrenIDs(sessionID)
          for (const kid of kids) {
            yield* remove(kid)
          }

          // Release this session's advisory edit-intent claims and wake the
          // sessions queued behind them (the SessionPrompt watcher injects the
          // release notices). Isolated so claim trouble can never skip the
          // removal cleanup below; the claim TTL is the crash fallback.
          if (hasInstance) {
            yield* EditIntentClaims.publishRemovalRelease({ bus, sessionID }).pipe(Effect.ignoreCause({ log: true }))
            // Release this session's registered child processes from the process
            // registry so a removed session never keeps owning live rows; the
            // registry TTL is the crash fallback. Isolated like the claim release
            // above so registry trouble can never skip the removal cleanup below.
            const instance = yield* InstanceState.context
            yield* Effect.promise(() =>
              ProcessRegistry.releaseForSession(
                instance.worktree === "/" ? instance.directory : instance.worktree,
                sessionID,
              ),
            ).pipe(Effect.ignoreCause({ log: true }))
            // Drop this session's proc_notify exit subscriptions: they are
            // host-local and could only ever inject into this now-removed session.
            ProcessWatch.releaseForSession(
              instance.worktree === "/" ? instance.directory : instance.worktree,
              sessionID,
            )
            yield* Effect.promise(() => runSessionRemoveHooks(sessionID)).pipe(Effect.ignoreCause({ log: true }))
          }

          deleteSessionMemory({ sessionID })
          LiveToolParts.clearSession(sessionID)
          ToolSpool.removeSession(sessionID)
          const state = yield* acquireWriter(sessionID)
          if (state) {
            const data = { sessionID, info: session }
            const eventId = EventID.ascending()
            const result = yield* Effect.promise(() =>
              writeNative(
                state,
                { data: "{}", timeUpdated: Date.now(), eventId, eventData: JSON.stringify(data) },
                state.driver.writerDeleteSession.bind(state.driver),
                state.driver.writerProbeDeleteSession.bind(state.driver),
              ),
            )
            if (result?.status === "committed") {
              if (hasInstance) void Bus.publish(Event.Deleted, data, { id: eventId })
            } else if (result?.status !== "already_committed") {
              yield* sync.run(Event.Deleted, { sessionID, info: session }, { publish: hasInstance })
            }
          } else {
            yield* sync.run(Event.Deleted, { sessionID, info: session }, { publish: hasInstance })
          }
          yield* sync.remove(sessionID)
          // Best-effort: drop the session_diff file (written by summary/revert)
          // so removed sessions do not leave orphan JSON in storage forever.
          // Cleanup failure must never break removal.
          yield* storage.remove(["session_diff", sessionID]).pipe(Effect.ignoreCause({ log: true }))
        } catch (e) {
          log.error(e)
        }
      })

      const remove: Interface["remove"] = (sessionID) =>
        withWriterLock(sessionID, removeUnlocked(sessionID)).pipe(
          Effect.ensuring(Effect.sync(() => releaseWriter(sessionID))),
        )

      const prune: NonNullable<Interface["prune"]> = Effect.fn("Session.prune")(function* (input) {
        const ctx = yield* InstanceState.context
        const rows = yield* db((d) =>
          d
            .select({
              id: SessionTable.id,
              title: SessionTable.title,
              parentID: SessionTable.parent_id,
              timeUpdated: SessionTable.time_updated,
            })
            .from(SessionTable)
            .where(eq(SessionTable.project_id, ctx.project.id))
            .all(),
        )

        // Active = non-idle in this process, or owns a running background job.
        // Both are process-local: a session active in another process cannot be
        // observed here, so pruning keeps the same single-writer assumption as
        // the rest of the session store.
        const active = new Set<SessionID>()
        if (status) {
          for (const [id, info] of yield* status.list()) {
            if (info.type !== "idle") active.add(id)
          }
        }
        if (background) {
          for (const job of yield* background.listLive()) {
            if (job.status !== "running" && job.delivery !== "pending") continue
            active.add(SessionID.make(job.id))
            if (job.ownerSessionId) active.add(SessionID.make(job.ownerSessionId))
          }
        }

        const parentOf = new Map(rows.map((row) => [row.id, row.parentID]))
        const childrenOf = new Map<SessionID, SessionID[]>()
        for (const row of rows) {
          if (!row.parentID) continue
          const siblings = childrenOf.get(row.parentID)
          if (siblings) siblings.push(row.id)
          else childrenOf.set(row.parentID, [row.id])
        }

        // Never touch an active session, and never touch one of its ancestors:
        // remove() cascades downward, so deleting a parent would kill live work.
        const protectedIDs = new Set<SessionID>()
        for (const id of active) {
          for (let current: SessionID | null | undefined = id; current; current = parentOf.get(current)) {
            if (protectedIDs.has(current)) break
            protectedIDs.add(current)
          }
        }

        const old = rows.filter((row) => row.timeUpdated < input.cutoff)
        const selected = new Set(old.filter((row) => !protectedIDs.has(row.id)).map((row) => row.id))

        // An old root drags its (possibly newer) descendants into the same
        // removal, so dry-run totals match what remove() will actually cascade.
        const queue = [...selected]
        for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
          for (const child of childrenOf.get(id) ?? []) {
            if (protectedIDs.has(child) || selected.has(child)) continue
            selected.add(child)
            queue.push(child)
          }
        }

        const sessions =
          selected.size > 0
            ? yield* db((d) =>
                d
                  .select({
                    id: SessionTable.id,
                    title: SessionTable.title,
                    timeUpdated: SessionTable.time_updated,
                    // Correlated subqueries keep message/part counts independent
                    // (a plain join multiplies them). Columns are qualified by
                    // hand: inside a `sql` template drizzle emits bare column
                    // names, which would resolve to the subquery's own table.
                    messages: sql<number>`(select count(*) from ${MessageTable} where "message"."session_id" = "session"."id")`,
                    parts: sql<number>`(select count(*) from ${PartTable} where "part"."session_id" = "session"."id")`,
                    bytes: sql<number>`(select coalesce(sum(length("message"."data")), 0) from ${MessageTable} where "message"."session_id" = "session"."id") + (select coalesce(sum(length("part"."data")), 0) from ${PartTable} where "part"."session_id" = "session"."id")`,
                  })
                  .from(SessionTable)
                  .where(inArray(SessionTable.id, [...selected]))
                  .orderBy(desc(SessionTable.time_updated))
                  .all(),
              )
            : []

        const result: PruneResult = {
          cutoff: input.cutoff,
          dryRun: input.dryRun !== false,
          sessions,
          totalMessages: sessions.reduce((sum, session) => sum + session.messages, 0),
          totalParts: sessions.reduce((sum, session) => sum + session.parts, 0),
          totalBytes: sessions.reduce((sum, session) => sum + session.bytes, 0),
          skippedActive: old.filter((row) => protectedIDs.has(row.id)).length,
          removedSessions: 0,
          removedOrphanDiffs: 0,
        }
        if (result.dryRun) return result

        const candidateIDs = new Set(sessions.map((session) => session.id))
        const roots = sessions
          .map((session) => session.id)
          .filter((id) => {
            const parent = parentOf.get(id)
            return !parent || !candidateIDs.has(parent)
          })
        yield* Effect.forEach(
          roots,
          (id) => remove(id).pipe(Effect.catchIf(NotFoundError.isInstance, () => Effect.void)),
          { concurrency: 1, discard: true },
        )

        // Orphan diff GC: session rows are the source of truth, so a diff file
        // without a row was left behind by an interrupted removal.
        const existing = new Set(
          (yield* db((d) => d.select({ id: SessionTable.id }).from(SessionTable).all())).map((row) => row.id as string),
        )
        const orphanDiffs = (yield* storage.list(["session_diff"]).pipe(Effect.orDie)).filter(
          (key) => !existing.has(key[1]),
        )
        for (const key of orphanDiffs) {
          yield* storage.remove(key).pipe(Effect.ignoreCause({ log: true }))
        }

        return { ...result, removedSessions: sessions.length, removedOrphanDiffs: orphanDiffs.length }
      })

      type WriterState = {
        key: string
        dbPath: string
        sessionID: string
        driver: SessionDataPlane.WriterDriver
        handle: number
        lastUsed: number
      }

      const writers = new Map<string, WriterState | null>()
      const writerLocks = new Map<string, { lock: Semaphore.Semaphore; waiters: number }>()
      // Keys with a write currently executing under the writer lock. Eviction
      // never drops these even when the session reports idle: the native
      // handle is in use until the lock releases.
      const activeWriterKeys = new Set<string>()
      // Monotonic last-use stamp; a sequence avoids same-millisecond ties in
      // LRU ordering.
      let writerUseSeq = 0

      function withWriterLock<A, E, R>(sessionID: SessionID, effect: Effect.Effect<A, E, R>) {
        const key = `${Database.Path}\0${sessionID}`
        return Effect.acquireUseRelease(
          Effect.sync(() => {
            const existing = writerLocks.get(key)
            if (existing) {
              existing.waiters++
              return existing
            }
            const created = { lock: Semaphore.makeUnsafe(1), waiters: 1 }
            writerLocks.set(key, created)
            return created
          }),
          (entry) =>
            entry.lock.withPermits(1)(
              Effect.suspend(() => {
                activeWriterKeys.add(key)
                return effect
              }).pipe(Effect.ensuring(Effect.sync(() => activeWriterKeys.delete(key)))),
            ),
          (entry) =>
            Effect.sync(() => {
              entry.waiters--
              if (entry.waiters === 0 && writerLocks.get(key) === entry) {
                writerLocks.delete(key)
              }
            }),
        )
      }

      function dropWriter(state: WriterState) {
        // Stale-state guard: a late failure from an already evicted or replaced
        // writer must not poison the current entry with the null sentinel.
        if (writers.get(state.key) !== state) return
        writers.set(state.key, null)
        state.driver.writerDrop(state.handle)
        SessionDataPlane.disableNativeHistory(state.dbPath, state.sessionID)
      }

      // LRU eviction drops the native handle without poisoning the session:
      // the null sentinel dropWriter leaves behind would permanently disable
      // this session's native writer, so eviction removes the entry instead and
      // the next write rebuilds it through writerNew.
      function evictWriter(state: WriterState) {
        writers.delete(state.key)
        state.driver.writerDrop(state.handle)
      }

      function releaseWriter(sessionID: SessionID) {
        const key = `${Database.Path}\0${sessionID}`
        const state = writers.get(key)
        if (state) evictWriter(state)
        else writers.delete(key)
        SessionDataPlane.invalidateNativeHistory(Database.Path, sessionID)
      }

      function writerCap() {
        const parsed = Number.parseInt(process.env.CHIMERA_SESSION_WRITER_CAP ?? "", 10)
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 32
      }

      function liveWriters() {
        return [...writers.values()].filter((state): state is WriterState => state !== null)
      }

      // Idle-aware cap: only evicts writers whose session reports idle and
      // whose lock is free, oldest last-use first. A session mid-turn keeps its
      // writer even when the map is over cap; the next acquire retries. The
      // optional capOverride is the memory-pressure trim path (L2): a lower cap
      // reclaims idle writers without disposing instances. Returns the number of
      // writers evicted.
      const enforceWriterCap = Effect.fnUntraced(function* (currentKey: string, capOverride?: number) {
        const cap = capOverride ?? writerCap()
        const live = liveWriters()
        if (live.length <= cap) return 0
        const candidates = live
          .filter((state) => state.key !== currentKey && !activeWriterKeys.has(state.key))
          .sort((a, b) => a.lastUsed - b.lastUsed)
        let evicted = 0
        for (const state of candidates) {
          if (liveWriters().length <= cap) break
          if (status) {
            const busy = status.isBusyAnywhere
              ? yield* status.isBusyAnywhere(SessionID.make(state.sessionID))
              : (yield* status.get(SessionID.make(state.sessionID)).pipe(
                  Effect.catchCause(() => Effect.succeed({ type: "idle" as const })),
                )).type !== "idle"
            if (busy) continue
          }
          // Synchronous recheck after the status await: another fiber may have
          // started a write on this key, or dropped/rebuilt the writer, meanwhile.
          if (activeWriterKeys.has(state.key) || writers.get(state.key) !== state) continue
          evictWriter(state)
          evicted += 1
        }
        return evicted
      })

      function acquireWriter(sessionID: SessionID) {
        return Effect.gen(function* () {
          const key = `${Database.Path}\0${sessionID}`
          // The cap scan only fires when a writer is newly created; hitting an
          // existing writer must not evict other sessions' writers.
          const fresh = writers.get(key) === undefined
          const state = writer(sessionID)
          if (state && fresh) yield* enforceWriterCap(key)
          return state
        })
      }

      function writer(sessionID: SessionID) {
        if (process.env.CHIMERA_SESSION_DATA_WRITER === "0") return
        if (Database.Path === ":memory:" && !SessionDataPlane.isWriterDriverTestDouble()) return
        if (Flag.OPENCODE_EXPERIMENTAL_EVENT_SYSTEM || Flag.OPENCODE_EXPERIMENTAL_WORKSPACES) return
        const key = `${Database.Path}\0${sessionID}`
        const existing = writers.get(key)
        if (SessionDataPlane.isNativeWriterDisabled(Database.Path, sessionID)) {
          if (existing) dropWriter(existing)
          return
        }
        if (existing !== undefined) {
          if (existing) existing.lastUsed = ++writerUseSeq
          return existing ?? undefined
        }
        const driver = SessionDataPlane.getWriterDriver()
        if (!driver) {
          writers.set(key, null)
          return
        }
        try {
          const state = {
            key,
            dbPath: Database.Path,
            sessionID,
            driver,
            handle: driver.writerNew({
              dbPath: Database.Path,
              sessionId: sessionID,
              eventV2: false,
              workspaces: false,
            }),
            lastUsed: ++writerUseSeq,
          }
          writers.set(key, state)
          return state
        } catch {
          writers.set(key, null)
          return
        }
      }

      // ---- Memory-pressure reclaim (EvictionRedesign L1/L2) ----
      // The writers map and the data-plane replica map are process-wide (keyed by
      // dbPath+sessionID), so instance disposal alone never released them. Two
      // hooks fix that: a directory disposer reverse-looks-up the directory's
      // sessions and drops their handles (each native drop returns memory to the
      // OS via the existing release_unused_memory side effect), and the
      // InstanceStore pressure sweep runs a trim pass before any disposal.
      const pressureHistoryCap = () => {
        const parsed = Number.parseInt(process.env.CHIMERA_SESSION_HISTORY_PRESSURE_CAP ?? "", 10)
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 8
      }
      const pressureWriterCap = () => {
        const parsed = Number.parseInt(process.env.CHIMERA_SESSION_WRITER_PRESSURE_CAP ?? "", 10)
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 4
      }

      // Reclaimable-byte attribution proxy (L1): the same per-session
      // length(message.data)+length(part.data) sum Session.prune reports,
      // aggregated per directory. Cached with a TTL so pressure sweeps never run
      // the correlated subqueries per instance on every tick.
      const footprintCache = new Map<string, { bytes: number; at: number }>()
      const FOOTPRINT_TTL_MS = 30_000
      const footprintProbe = Effect.fnUntraced(function* (directories: readonly string[]) {
        const now = Date.now()
        const stale = directories.filter((directory) => now - (footprintCache.get(directory)?.at ?? 0) >= FOOTPRINT_TTL_MS)
        if (stale.length > 0) {
          const rows = yield* db((d) =>
            d
              .select({
                directory: SessionTable.directory,
                bytes: sql<number>`(select coalesce(sum(length("message"."data")), 0) from ${MessageTable} where "message"."session_id" = "session"."id") + (select coalesce(sum(length("part"."data")), 0) from ${PartTable} where "part"."session_id" = "session"."id")`,
              })
              .from(SessionTable)
              .where(inArray(SessionTable.directory, stale))
              .all(),
          )
          const sums = new Map<string, number>()
          for (const row of rows) sums.set(row.directory, (sums.get(row.directory) ?? 0) + row.bytes)
          for (const directory of stale) footprintCache.set(directory, { bytes: sums.get(directory) ?? 0, at: now })
        }
        return Object.fromEntries(directories.map((directory) => [directory, footprintCache.get(directory)?.bytes ?? 0]))
      })

      const offPlaneDisposer = registerDisposer(async (directory) => {
        footprintCache.delete(directory)
        const ids = Database.use((d) =>
          d.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.directory, directory)).all(),
        ).map((row) => row.id)
        if (ids.length === 0) return
        for (const id of ids) {
          const key = `${Database.Path}\0${id}`
          // An in-flight native write owns its handle until the writer lock releases.
          if (activeWriterKeys.has(key)) continue
          const state = writers.get(key)
          if (state) evictWriter(state)
          else if (state === null) writers.delete(key)
        }
        SessionDataPlane.dropHistoriesForSessions(Database.Path, ids)
      }, "session-data-plane")
      yield* Effect.addFinalizer(() => Effect.sync(offPlaneDisposer))

      // InstanceStore is intentionally not in this layer's own provide chain: it
      // reaches construction through the app compositions' root-level
      // provideMerge(InstanceLayer.layer) (the run-state.ts pattern); compositions
      // without it degrade by design to no trim pass / no footprint attribution.
      // Self-providing InstanceStore.defaultLayer would drag in the
      // InstanceBootstrap layer and cycle project bootstrap.
      // service-wiring: optional root provideMerge wiring + designed degradation (see above)
      const instanceStore = Option.getOrUndefined(yield* Effect.serviceOption(InstanceStore.Service))
      if (instanceStore) {
        yield* instanceStore.registerMemoryReclaimer(() =>
          Effect.gen(function* () {
            const droppedHistories = SessionDataPlane.reclaimColdHistories(pressureHistoryCap())
            const droppedWriters = yield* enforceWriterCap("", pressureWriterCap())
            Database.shrinkMemory()
            // Opt-in forced GC only (CHIMERA_HEAP_SOFT_CAP_MB), sharing the heap
            // collector's cooldown so trim passes never spam full-GC pauses.
            Heap.collectIfDue()
            return droppedHistories + droppedWriters
          }),
        )
        yield* instanceStore.registerFootprintProbe(footprintProbe)
      }

      async function writeNative<I>(
        state: WriterState,
        input: I,
        write: (id: number, input: I) => Promise<SessionDataPlane.WriterResult>,
        probe: (id: number, input: I) => Promise<SessionDataPlane.WriterResult>,
      ) {
        // Identity guard (T4 drop_safety): a state that was evicted or replaced
        // since it was acquired must never touch the (possibly dropped) native
        // handle. Fall back to the legacy path instead.
        if (writers.get(state.key) !== state) return undefined
        try {
          const result = await write(state.handle, input)
          if (result.status === "revision_conflict") dropWriter(state)
          return result
        } catch {
          // The write may have raced an eviction; re-check before the late probe
          // so a stale handle is never used after the await.
          if (writers.get(state.key) !== state) return undefined
          try {
            const probed = await probe(state.handle, input)
            if (probed.status === "already_committed" || probed.status === "committed") {
              // The response was lost after commit. Publishing is still required:
              // the database committed, while the legacy post-commit publication
              // could not have run in this invocation.
              return { ...probed, status: "committed" as const, changed: true }
            }
          } catch {
            // A mismatch proves the requested final state is not present. The
            // original error is handled by the same legacy operation below.
          }
          dropWriter(state)
          return
        }
      }

      async function recordHistory(
        state: WriterState,
        result: SessionDataPlane.WriterResult,
        write: () => Promise<boolean>,
      ) {
        if (process.env.CHIMERA_SESSION_DATA_READER === "0") return
        if (result.status === "committed" && !result.changed) return
        if (await write()) return
        SessionDataPlane.disableNativeHistory(state.dbPath, state.sessionID)
      }

      const updateMessage = <T extends MessageV2.Info>(msg: T): Effect.Effect<T> =>
        withWriterLock(
          msg.sessionID,
          Effect.gen(function* () {
            const state = yield* acquireWriter(msg.sessionID)
            if (state) {
              const { id, sessionID, ...rest } = msg
              const info = { sessionID, info: msg }
              const eventId = EventID.ascending()
              const input = {
                id,
                timeCreated: msg.time.created,
                timeUpdated: Date.now(),
                data: JSON.stringify(rest),
                eventId,
                eventData: JSON.stringify(info),
              }
              const result = yield* Effect.promise(() =>
                writeNative(
                  state,
                  input,
                  state.driver.writerUpsertMessage.bind(state.driver),
                  state.driver.writerProbeMessage.bind(state.driver),
                ),
              )
              if (result?.status === "committed" || result?.status === "already_committed") {
                yield* Effect.promise(() =>
                  recordHistory(state, result, () =>
                    SessionDataPlane.recordNativeMessage(state.dbPath, state.sessionID, input, result.historyHash),
                  ),
                )
                if (result.status === "committed") void Bus.publish(MessageV2.Event.Updated, info, { id: eventId })
                return msg
              }
            }
            yield* sync.run(MessageV2.Event.Updated, { sessionID: msg.sessionID, info: msg })
            return msg
          }),
        ).pipe(Effect.withSpan("Session.updateMessage"))

      function snapshotPart<T extends MessageV2.Part>(part: T): T {
  const cloned = { ...part } as Record<string, unknown>
  if ("time" in part && part.time && typeof part.time === "object") {
    cloned.time = { ...(part.time as Record<string, unknown>) }
  }
  if (part.type === "tool") {
    const state = { ...part.state } as Record<string, unknown>
    if ("time" in part.state && part.state.time && typeof part.state.time === "object") {
      state.time = { ...(part.state.time as Record<string, unknown>) }
    }
    cloned.state = state
  }
  return cloned as T
}

function preparePartForStorage<T extends MessageV2.Part>(cloned: T): T {
  if (cloned.type !== "tool" || cloned.state.status !== "completed") return cloned
  if (cloned.state.time.compacted) {
    ToolSpool.unlinkPart(cloned.sessionID, cloned.id)
    const { output: _droppedMetaOutput, ...restMeta } = cloned.state.metadata ?? {}
    return {
      ...cloned,
      state: {
        ...cloned.state,
        output: MessageV2.CLEARED_TOOL_OUTPUT,
        metadata: cloned.tool === "bash" ? restMeta : cloned.state.metadata,
        attachments: undefined,
      },
    } as T
  }
  const spooledOutput = ToolSpool.spoolOutput(cloned.sessionID, cloned.id, cloned.state.output)
  const rawAttachments = cloned.state.attachments
  const spooledAttachments = rawAttachments?.map((att, idx) => ({
    ...att,
    url: ToolSpool.spoolAttachmentUrl(cloned.sessionID, cloned.id, idx, att.url),
  }))
  const attachmentsChanged =
    spooledAttachments !== undefined &&
    rawAttachments !== undefined &&
    spooledAttachments.some((att, idx) => att.url !== rawAttachments[idx]!.url)
  const shouldStripBashMetaOutput =
    cloned.tool === "bash" &&
    spooledOutput !== cloned.state.output &&
    typeof cloned.state.metadata?.output === "string" &&
    cloned.state.metadata.output.length > 512
  if (spooledOutput === cloned.state.output && !attachmentsChanged && !shouldStripBashMetaOutput) {
    return cloned
  }
  let nextMeta = cloned.state.metadata
  if (shouldStripBashMetaOutput && nextMeta) {
    const { output: _dropped, ...restMeta } = nextMeta
    nextMeta = restMeta
  }
  return {
    ...cloned,
    state: {
      ...cloned.state,
      output: spooledOutput,
      metadata: nextMeta,
      ...(spooledAttachments ? { attachments: spooledAttachments } : {}),
    },
  } as T
}

const updatePart = <T extends MessageV2.Part>(part: T): Effect.Effect<T> =>
        withWriterLock(
          part.sessionID,
          Effect.gen(function* () {
            const state = yield* acquireWriter(part.sessionID)
            if (state) {
              const cloned = snapshotPart(part)
              const storagePart = preparePartForStorage(cloned)
              const { id, sessionID, messageID, ...rest } = storagePart
              const now = Date.now()
              const info = { sessionID, part: cloned, time: now }
              const dataJson = JSON.stringify(rest)
              const partPrefix = `{"id":${JSON.stringify(id)},"sessionID":${JSON.stringify(sessionID)},"messageID":${JSON.stringify(messageID)}`
              const partJson = dataJson.length > 2 ? `${partPrefix},${dataJson.slice(1)}` : `${partPrefix}}`
              const eventData = `{"sessionID":${JSON.stringify(sessionID)},"part":${partJson},"time":${now}}`
              const eventId = EventID.ascending()
              const input = {
                id,
                messageId: messageID,
                timeCreated: now,
                timeUpdated: now,
                data: dataJson,
                eventId,
                eventData,
              }
              const result = yield* Effect.promise(() =>
                writeNative(
                  state,
                  input,
                  state.driver.writerUpsertPart.bind(state.driver),
                  state.driver.writerProbePart.bind(state.driver),
                ),
              )
              if (result?.status === "committed" || result?.status === "already_committed") {
                yield* Effect.promise(() =>
                  recordHistory(state, result, () =>
                    SessionDataPlane.recordNativePart(state.dbPath, state.sessionID, input, result.historyHash),
                  ),
                )
                if (result.status === "committed") void Bus.publish(MessageV2.Event.PartUpdated, info, { id: eventId })
                return part
              }
            }
            const cloned = snapshotPart(part)
            const storagePart = preparePartForStorage(cloned)
            const now = Date.now()
            if (storagePart === cloned) {
              yield* sync.run(MessageV2.Event.PartUpdated, {
                sessionID: part.sessionID,
                part: storagePart,
                time: now,
              })
            } else {
              yield* sync.run(
                MessageV2.Event.PartUpdated,
                {
                  sessionID: part.sessionID,
                  part: storagePart,
                  time: now,
                },
                { publish: false },
              )
              yield* bus
                .publish(MessageV2.Event.PartUpdated, {
                  sessionID: part.sessionID,
                  part: cloned,
                  time: now,
                })
                .pipe(Effect.catchCause(() => Effect.void))
            }
            return part
          }),
        ).pipe(Effect.withSpan("Session.updatePart"))

      const getPart: Interface["getPart"] = Effect.fn("Session.getPart")(function* (input) {
        const live = LiveToolParts.get(input.sessionID, input.partID)
        if (live && live.messageID === input.messageID) return live
        const row = Database.use((db) =>
          db
            .select()
            .from(PartTable)
            .where(
              and(
                eq(PartTable.session_id, input.sessionID),
                eq(PartTable.message_id, input.messageID),
                eq(PartTable.id, input.partID),
              ),
            )
            .get(),
        )
        if (!row) return
        return MessageV2.hydratePart({
          ...row.data,
          id: row.id,
          sessionID: row.session_id,
          messageID: row.message_id,
        } as MessageV2.Part)
      })

      const create = Effect.fn("Session.create")(function* (input?: {
        parentID?: SessionID
        title?: string
        agent?: string
        model?: Schema.Schema.Type<typeof Model>
        permission?: Permission.Ruleset
        workspaceID?: WorkspaceID
        client?: Client
      }) {
        const ctx = yield* InstanceState.context
        const workspace = yield* InstanceState.workspaceID
        return yield* createNext({
          parentID: input?.parentID,
          directory: ctx.directory,
          path: sessionPath(ctx.worktree, ctx.directory),
          title: input?.title,
          agent: input?.agent,
          model: input?.model,
          permission: input?.permission,
          client: input?.client,
          workspaceID: input?.workspaceID ?? workspace,
        })
      })

      const fork = Effect.fn("Session.fork")(function* (input: ForkInput) {
        const ctx = yield* InstanceState.context
        const original = yield* get(input.sessionID)
        const session = yield* createNext({
          directory: ctx.directory,
          path: sessionPath(ctx.worktree, ctx.directory),
          workspaceID: original.workspaceID,
          parentID: input.parentID,
          kind: input.kind,
          title: input.title ?? getForkedTitle(original.title),
          agent: input.agent,
          model: input.model
            ? {
                id: input.model.modelID,
                providerID: input.model.providerID,
                // 疑问会话不得继承 ultra（编排档），与子代理继承规则一致
                variant:
                  input.kind === "question" && input.model.variant?.toLowerCase() === "ultra"
                    ? undefined
                    : input.model.variant,
              }
            : undefined,
          permission: input.kind === "question" ? QUESTION_PERMISSION : undefined,
          client: original.client,
        })
        const msgs = yield* messages({ sessionID: input.sessionID })
        const idMap = new Map<string, MessageID>()

        for (const msg of msgs) {
          if (input.messageID && (input.inclusive ? msg.info.id > input.messageID : msg.info.id >= input.messageID)) break
          const newID = MessageID.ascending()
          idMap.set(msg.info.id, newID)

          const parentID = msg.info.role === "assistant" && msg.info.parentID ? idMap.get(msg.info.parentID) : undefined
          const cloned = yield* updateMessage({
            ...msg.info,
            sessionID: session.id,
            id: newID,
            ...(parentID && { parentID }),
          })

          for (const part of msg.parts) {
            const p: MessageV2.Part = {
              ...part,
              id: PartID.ascending(),
              messageID: cloned.id,
              sessionID: session.id,
            }
            if (p.type === "compaction" && p.tail_start_id) {
              p.tail_start_id = idMap.get(p.tail_start_id)
            }
            yield* updatePart(p)
          }
        }
        copySessionState({ sourceSessionID: original.id, targetSessionID: session.id, watermark: session.time.updated })
        if (input.workbrief) copyWorkBrief({ from: original.id, to: session.id })
        return session
      })

      const patch = (sessionID: SessionID, info: Patch) =>
        withWriterLock(
          sessionID,
          Effect.gen(function* () {
            const state = yield* acquireWriter(sessionID)
            if (state) {
              const data = { sessionID, info }
              const eventId = EventID.ascending()
              const result = yield* Effect.promise(() =>
                writeNative(
                  state,
                  {
                    data: JSON.stringify(toPartialRow(info)),
                    timeUpdated: Date.now(),
                    eventId,
                    eventData: JSON.stringify(data),
                  },
                  state.driver.writerPatchSession.bind(state.driver),
                  state.driver.writerProbePatchSession.bind(state.driver),
                ),
              )
              if (result?.status === "committed") {
                const current = yield* get(sessionID).pipe(Effect.orDie)
                void Bus.publish(Event.Updated, { sessionID, info: current }, { id: eventId })
                return
              }
              if (result?.status === "already_committed") return
            }
            yield* sync.run(Event.Updated, { sessionID, info })
          }),
        )

      const recordUsage = Effect.fn("Session.recordUsage")(function* (input: {
        sessionID: SessionID
        tokens: MessageV2.TokenUsage
        cost: number
        modelContextWindow?: number
      }) {
        const session = yield* get(input.sessionID)
        yield* patch(input.sessionID, {
          usage: appendUsage(session.usage, input),
        })
      })

      const touch = Effect.fn("Session.touch")(function* (sessionID: SessionID) {
        yield* patch(sessionID, { time: { updated: Date.now() } })
      })

      const setTitle = Effect.fn("Session.setTitle")(function* (input: { sessionID: SessionID; title: string }) {
        yield* patch(input.sessionID, { title: input.title })
      })

      const setModel = Effect.fn("Session.setModel")(function* (input: {
        sessionID: SessionID
        model: Info["model"]
      }) {
        yield* patch(input.sessionID, { model: input.model })
      })

      const updateClient = Effect.fn("Session.updateClient")(function* (input: {
        sessionID: SessionID
        client: Client
      }) {
        // A client resync is metadata-only: carry the current timestamp through
        // explicitly so the `time_updated` $onUpdate default does not make the
        // resync look like activity in the session list.
        const session = yield* get(input.sessionID).pipe(Effect.orDie)
        yield* patch(input.sessionID, { client: input.client, time: { updated: session.time.updated } })
      })

      const setArchived = Effect.fn("Session.setArchived")(function* (input: {
        sessionID: SessionID
        time?: number | null
      }) {
        yield* patch(input.sessionID, { time: { archived: input.time ?? null } })
      })

      const setCompacting = Effect.fn("Session.setCompacting")(function* (input: {
        sessionID: SessionID
        time?: number | null
      }) {
        yield* patch(input.sessionID, { time: { compacting: input.time ?? null } })
      })

      const setPermission = Effect.fn("Session.setPermission")(function* (input: {
        sessionID: SessionID
        permission: Permission.Ruleset
      }) {
        yield* patch(input.sessionID, { permission: input.permission, time: { updated: Date.now() } })
      })

      const updatePermissionSlots = Effect.fn("Session.updatePermissionSlots")(function* (input: {
        sessionID: SessionID
        rules: Permission.Ruleset
      }) {
        yield* get(input.sessionID)
        const normalized = normalizePermissionSlots(input.rules)
        if (normalized.length === 0) return
        const timestamp = Date.now()
        yield* sync.run(Event.PermissionSlot, { sessionID: input.sessionID, rules: normalized, timestamp })
        // The complete session.updated is published once by the sync layer's
        // derived-event hook after the permission slot is projected.
      })

      const setRevert = Effect.fn("Session.setRevert")(function* (input: {
        sessionID: SessionID
        revert: Info["revert"]
        summary: Info["summary"]
      }) {
        yield* patch(input.sessionID, { summary: input.summary, time: { updated: Date.now() }, revert: input.revert })
      })

      const clearRevert = Effect.fn("Session.clearRevert")(function* (sessionID: SessionID) {
        yield* patch(sessionID, { time: { updated: Date.now() }, revert: null })
      })

      const setSummary = Effect.fn("Session.setSummary")(function* (input: {
        sessionID: SessionID
        summary: Info["summary"]
      }) {
        yield* patch(input.sessionID, { time: { updated: Date.now() }, summary: input.summary })
      })

      const diff = Effect.fn("Session.diff")(function* (sessionID: SessionID) {
        return yield* storage
          .read<Snapshot.FileDiff[]>(["session_diff", sessionID])
          .pipe(Effect.orElseSucceed((): Snapshot.FileDiff[] => []))
      })

      const messages = Effect.fn("Session.messages")(function* (input: { sessionID: SessionID; limit?: number }) {
        if (input.limit) {
          return MessageV2.page({ sessionID: input.sessionID, limit: input.limit }).items
        }
        return Array.from(MessageV2.stream(input.sessionID)).reverse()
      })

      const removeMessage: Interface["removeMessage"] = (input) =>
        withWriterLock(
          input.sessionID,
          Effect.gen(function* () {
            const state = yield* acquireWriter(input.sessionID)
            if (state) {
              const info = { sessionID: input.sessionID, messageID: input.messageID }
              const eventId = EventID.ascending()
              const nativeInput = {
                messageId: input.messageID,
                timeUpdated: Date.now(),
                eventId,
                eventData: JSON.stringify(info),
              }
              const result = yield* Effect.promise(() =>
                writeNative(
                  state,
                  nativeInput,
                  state.driver.writerRemoveMessage.bind(state.driver),
                  state.driver.writerProbeRemoveMessage.bind(state.driver),
                ),
              )
              if (result?.status === "committed" || result?.status === "already_committed") {
                yield* Effect.promise(() =>
                  recordHistory(state, result, () =>
                    SessionDataPlane.recordNativeRemoveMessage(
                      state.dbPath,
                      state.sessionID,
                      input.messageID,
                      result.historyHash,
                    ),
                  ),
                )
                if (result.status === "committed") void Bus.publish(MessageV2.Event.Removed, info, { id: eventId })
                return input.messageID
              }
            }
            yield* sync.run(MessageV2.Event.Removed, {
              sessionID: input.sessionID,
              messageID: input.messageID,
            })
            return input.messageID
          }),
        ).pipe(Effect.withSpan("Session.removeMessage"))

      const removePart: Interface["removePart"] = (input) =>
        withWriterLock(
          input.sessionID,
          Effect.gen(function* () {
            const state = yield* acquireWriter(input.sessionID)
            if (state) {
              const info = { sessionID: input.sessionID, messageID: input.messageID, partID: input.partID }
              const eventId = EventID.ascending()
              const nativeInput = {
                partId: input.partID,
                messageId: input.messageID,
                timeUpdated: Date.now(),
                eventId,
                eventData: JSON.stringify(info),
              }
              const result = yield* Effect.promise(() =>
                writeNative(
                  state,
                  nativeInput,
                  state.driver.writerRemovePart.bind(state.driver),
                  state.driver.writerProbeRemovePart.bind(state.driver),
                ),
              )
              if (result?.status === "committed" || result?.status === "already_committed") {
                yield* Effect.promise(() =>
                  recordHistory(state, result, () =>
                    SessionDataPlane.recordNativeRemovePart(
                      state.dbPath,
                      state.sessionID,
                      input.partID,
                      result.historyHash,
                    ),
                  ),
                )
                if (result.status === "committed") void Bus.publish(MessageV2.Event.PartRemoved, info, { id: eventId })
                return input.partID
              }
            }
            yield* sync.run(MessageV2.Event.PartRemoved, {
              sessionID: input.sessionID,
              messageID: input.messageID,
              partID: input.partID,
            })
            return input.partID
          }),
        ).pipe(Effect.withSpan("Session.removePart"))

      const updatePartDelta = Effect.fnUntraced(function* (input: {
        sessionID: SessionID
        messageID: MessageID
        partID: PartID
        field: string
        delta: string
      }) {
        yield* bus.publish(MessageV2.Event.PartDelta, input)
      })

      /** Finds the first message matching the predicate, searching newest-first. */
      const findMessage = Effect.fn("Session.findMessage")(function* (
        sessionID: SessionID,
        predicate: (msg: MessageV2.WithParts) => boolean,
      ) {
        for (const item of MessageV2.stream(sessionID)) {
          if (predicate(item)) return Option.some(item)
        }
        return Option.none<MessageV2.WithParts>()
      })

      const remoteCompactionLock = Effect.fn("Session.remoteCompactionLock")(function* (sessionID: SessionID) {
        const match = yield* findMessage(sessionID, (msg) =>
          msg.parts.some((part) => part.type === "compaction" && part.remote),
        )
        if (Option.isNone(match)) return undefined
        const part = match.value.parts.find((item) => item.type === "compaction" && item.remote)
        if (!part || part.type !== "compaction" || !part.remote) return undefined
        const source = { messageID: part.messageID, partID: part.id }
        if (part.remote.endpoint === "codex") {
          return {
            providerID: ProviderID.make(part.remote.providerID),
            modelID: ModelID.make(part.remote.modelID),
            endpoint: "codex" as const,
            ...source,
          }
        }
        return {
          providerID: ProviderID.make(part.remote.providerID),
          modelID: ModelID.make(part.remote.modelID),
          endpoint: "provider" as const,
          wireModelID: part.remote.wireModelID,
          driver: part.remote.driver,
          format: part.remote.replay.format,
          wireAPI: part.remote.replay.wire_api,
          compatibilityKey: part.remote.replay.compatibility_key,
          ...source,
        }
      })

      return Service.of({
        list,
        create,
        fork,
        touch,
        get,
        setTitle,
        setModel,
        updateClient,
        setArchived,
        setCompacting,
        setPermission,
        updatePermissionSlots,
        setRevert,
        clearRevert,
        recordUsage,
        setSummary,
        diff,
        messages,
        children,
        childrenIDs,
        remove,
        prune,
        updateMessage,
        removeMessage,
        removePart,
        updatePart,
        getPart,
        updatePartDelta,
        findMessage,
        remoteCompactionLock,
      })
    }),
  )

export const defaultLayer = layer.pipe(
  Layer.provide(BackgroundJob.defaultLayer),
  Layer.provide(Bus.layer),
  Layer.provide(Storage.defaultLayer),
  Layer.provide(SyncEvent.defaultLayer),
  Layer.provide(Config.defaultLayer),
  // provideMerge keeps SessionStatus in this layer's output so runtimes and
  // tests built from Session.defaultLayer alone reach the same memoized
  // instance the construction-time capture closes over. SessionStatus only
  // depends on Bus, so this provide cannot cycle.
  Layer.provideMerge(SessionStatus.defaultLayer),
)

// Single-level cleanup: cancel running background jobs directly associated
// with the removed session — the session itself as a job (job.id match) and
// jobs it dispatched (typed ownerSessionId match). Deleting nested sessions
// recurses through Session.remove, so each level cleans its own jobs; no
// transitive closure is needed here.
const cancelBackgroundJobs = Effect.fn("Session.cancelBackgroundJobs")(function* (
  background: BackgroundJob.Interface | undefined,
  sessionID: SessionID,
) {
  if (!background) return
  yield* Effect.forEach(
    (yield* background.listLive()).filter((job) => {
      if (job.status !== "running") return false
      if (job.id === sessionID) return true
      return job.ownerSessionId === sessionID
    }),
    (job) => background.cancel(job.id),
    { concurrency: "unbounded", discard: true },
  )
})

function* listByProject(
  input: ListInput & {
    projectID: ProjectID
  },
) {
  const conditions = [eq(SessionTable.project_id, input.projectID)]

  if (input.workspaceID) {
    conditions.push(eq(SessionTable.workspace_id, input.workspaceID))
  }
  if (input.path !== undefined) {
    if (input.path) {
      const conds = [eq(SessionTable.path, input.path), like(SessionTable.path, `${input.path}/%`)]

      conditions.push(
        input.directory
          ? or(...conds, and(isNull(SessionTable.path), eq(SessionTable.directory, input.directory))!)!
          : or(...conds)!,
      )
    }
  } else if (input.scope !== "project" && !Flag.OPENCODE_EXPERIMENTAL_WORKSPACES) {
    if (input.directory) {
      conditions.push(eq(SessionTable.directory, input.directory))
    }
  }
  if (input.roots) {
    conditions.push(isNull(SessionTable.parent_id))
  }
  if (input.kind) {
    conditions.push(eq(SessionTable.kind, input.kind))
  }
  if (input.parentID) {
    conditions.push(eq(SessionTable.parent_id, input.parentID))
  }
  if (input.start) {
    conditions.push(gte(SessionTable.time_updated, input.start))
  }
  if (input.cursor) {
    conditions.push(
      or(
        lt(SessionTable.time_updated, input.cursor.time),
        and(eq(SessionTable.time_updated, input.cursor.time), lt(SessionTable.id, input.cursor.id))!,
      )!,
    )
  }
  if (input.search) {
    conditions.push(like(SessionTable.title, `%${input.search}%`))
  }
  conditions.push(input.archived ? isNotNull(SessionTable.time_archived) : isNull(SessionTable.time_archived))

  const limit = input.limit ?? 100

  const rows = Database.use((db) =>
    db
      .select()
      .from(SessionTable)
      .where(and(...conditions))
      .orderBy(desc(SessionTable.time_updated), desc(SessionTable.id))
      .limit(limit)
      .all(),
  )
  for (const row of rows) {
    yield fromRow(row)
  }
}

export function* listGlobal(input?: {
  directory?: string
  roots?: boolean
  start?: number
  cursor?: number
  search?: string
  limit?: number
  archived?: boolean
}) {
  const conditions: SQL[] = []

  if (input?.directory) {
    conditions.push(eq(SessionTable.directory, input.directory))
  }
  if (input?.roots) {
    conditions.push(isNull(SessionTable.parent_id))
  }
  if (input?.start) {
    conditions.push(gte(SessionTable.time_updated, input.start))
  }
  if (input?.cursor) {
    conditions.push(lt(SessionTable.time_updated, input.cursor))
  }
  if (input?.search) {
    conditions.push(like(SessionTable.title, `%${input.search}%`))
  }
  conditions.push(input?.archived ? isNotNull(SessionTable.time_archived) : isNull(SessionTable.time_archived))

  const limit = input?.limit ?? 100

  const rows = Database.use((db) => {
    const query =
      conditions.length > 0
        ? db
            .select()
            .from(SessionTable)
            .where(and(...conditions))
        : db.select().from(SessionTable)
    return query.orderBy(desc(SessionTable.time_updated), desc(SessionTable.id)).limit(limit).all()
  })

  const ids = [...new Set(rows.map((row) => row.project_id))]
  const projects = new Map<string, ProjectInfo>()

  if (ids.length > 0) {
    const items = Database.use((db) =>
      db
        .select({ id: ProjectTable.id, name: ProjectTable.name, worktree: ProjectTable.worktree })
        .from(ProjectTable)
        .where(inArray(ProjectTable.id, ids))
        .all(),
    )
    for (const item of items) {
      projects.set(item.id, {
        id: item.id,
        name: item.name ?? undefined,
        worktree: item.worktree,
      })
    }
  }

  for (const row of rows) {
    const project = projects.get(row.project_id) ?? null
    yield { ...fromRow(row), project }
  }
}

export * as Session from "./session"
