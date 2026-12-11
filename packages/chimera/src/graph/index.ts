/**
 * CodeGraph
 *
 * A local-first code intelligence system that builds a semantic
 * knowledge graph from any codebase.
 */

import * as path from 'path';
import * as fs from 'fs';
import * as crypto from 'crypto';
import './env';
import { WalCheckpointValve } from './db/wal-valve';
import type {
  Node,
  Edge,
  FileRecord,
  ExtractionResult,
  Subgraph,
  TraversalOptions,
  SearchOptions,
  SearchResult,
  Context,
  GraphStats,
  CodeGraphSnapshot,
  SourceRange,
  RangeQueryOptions,
  FrozenSemanticObject,
  NodeSemanticInfo,
  NodeSemanticDiff,
  NodeSemanticDiffField,
  NodeSemanticDiffKind,
  NodeSemanticDiffKey,
  LanguageAwareSignal,
  LanguageAwareSignalDiffInput,
  FileSemanticDiffInput,
  FileSemanticInfo,
  FileSemanticInputNode,
  FileSemanticSignal,
  FileSemanticSignalKind,
  FrozenRelation,
  FrozenCodePlanRelation,
  RelationEvidence,
  CodePlanRelationEvidence,
  RelationDeltaEvidence,
  CodePlanRelationDeltaEvidence,
  RelationKind,
  CodePlanRelationKind,
  CodePlanRelationGraphSide,
  RelationProjectionOptions,
  CodePlanRelationProjectionOptions,
  RelationQueryOptions,
  CodePlanRelationQueryOptions,
  TaskInput,
  TaskContext,
  BuildContextOptions,
  FindRelevantContextOptions,
} from './types';
import {
  DatabaseConnection,
  getDatabasePath,
  EXTRACTION_SEMANTICS_METADATA_KEY,
  encodeExtractionSemanticsStamp,
  type ExtractionSemanticsStatus,
} from './db';
import { QueryBuilder } from './db/queries';
import { createYielder } from './resolution/cooperative-yield';
import {
  isInitialized,
  createDirectory,
  removeDirectory,
  validateDirectory,
  getCodeGraphDir,
  startIndexJob,
  updateIndexJob,
  finishIndexJob,
} from './directory';
import {
  ExtractionOrchestrator,
  extractFromSource,
  initGrammars,
} from './extraction';
import type { IndexProgress, IndexResult, SyncResult } from './extraction';
import {
  ReferenceResolver,
  createResolver,
} from './resolution';
import type { ResolutionResult } from './resolution';
import { hasSynthesisPattern } from './resolution/callback-synthesizer';
import { GraphTraverser, GraphQueryManager } from './graph';
import { ContextBuilder, createContextBuilder } from './context';
import { Mutex, FileLock } from './utils';
import { FileWatcher, LockUnavailableError, type WatchOptions, type PendingFile, type WatchBatch } from './sync';
import { StoreBridge } from './store/bridge';
import { isCtxWireError, type CtxBridge } from './resolution/ctx-bridge';
import {
  diffNodeLanguageSignals as diffLanguageAwareSignals,
  projectLanguageAwareSignals,
} from './semantic/language-signals';
import {
  closeGraphWriter,
  drainGraphWriter,
  enqueueGraphWrite,
  ensureGraphWriterReady,
  type GraphWrite,
  type GraphWriteResult,
} from './worker';
import { beginInlineWrite, endInlineWrite } from './worker/inline-write-guard';

const WATCH_INCREMENTAL_SYNC_FILE_LIMIT = 200;

/**
 * Per-revision byte budget for retained source text in the audit projection
 * cache (`ProjectionRevisionCache.sources`). The cache keeps one revision's
 * file sources so a before/after audit does not re-read post-edit content for
 * the before projection; retention itself was unbounded, so a mutation touching
 * many large files could pin hundreds of MB across the four retained revisions.
 * Entries are retained while they fit the budget; a source that does not fit is
 * still returned for the CURRENT projection (results are unchanged) but is not
 * retained, so a later replay of that revision re-reads it. The default is sized
 * so a normal changed-file set stays retained. Override with
 * CODEGRAPH_PROJECTION_SOURCE_BYTES.
 */
const DEFAULT_PROJECTION_SOURCE_BYTES = 32 * 1024 * 1024;
function resolveProjectionSourceBudget(raw: string | undefined): number {
  const n = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n >= 1 ? n : DEFAULT_PROJECTION_SOURCE_BYTES;
}

const DEFAULT_PROJECTION_CACHE_REVISIONS = 2;
function resolveProjectionCacheRevisions(raw: string | undefined): number {
  const n = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n >= 1 ? n : DEFAULT_PROJECTION_CACHE_REVISIONS;
}

/**
 * Per-entry retention cap. A single file larger than this is never retained in
 * the projection cache (the read itself already caps at the extraction source
 * limit), keeping one pathological file from evicting a whole audit's working
 * set. Override with CODEGRAPH_PROJECTION_SOURCE_ENTRY_BYTES.
 */
const DEFAULT_PROJECTION_SOURCE_ENTRY_BYTES = 1024 * 1024;
function resolveProjectionSourceEntryBytes(raw: string | undefined): number {
  const n = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n >= 1 ? n : DEFAULT_PROJECTION_SOURCE_ENTRY_BYTES;
}

// Re-export types for consumers
export * from './types';
// Storage building blocks for embedded/SDK consumers that drive the graph
// directly (open a DB, run prepared queries) rather than through the CodeGraph
// facade. Exposed from the package entry so they no longer require deep imports
// into dist/ (issue #354).
export {
getDatabasePath,
DatabaseConnection,
type DatabaseOpenOptions,
type StorageExtension,
type StorageExtensionMigration,
  type StorageExtensionMigrationRecord,
  EXTRACTION_SEMANTICS_METADATA_KEY,
  EXTRACTION_SEMANTICS_VERSION,
  checkExtractionSemantics,
  encodeExtractionSemanticsStamp,
  type ExtractionSemanticsStamp,
  type ExtractionSemanticsStatus,
} from './db';
export { QueryBuilder } from './db/queries';
export {
  getCodeGraphDir,
  getCurrentCodeGraphDir,
  getLegacyCodeGraphDir,
  getGraphDataRootInfo,
  getIndexJobPath,
  readIndexJob,
  probeLegacyGraphDataRoot,
  migrateLegacyGraphData,
  isInitialized,
  findNearestCodeGraphRoot,
  CHIMERA_DIR,
  CODEGRAPH_DIR,
  LEGACY_CODEGRAPH_DIR,
  type GraphDataRootInfo,
  type GraphDataRootStatus,
  type GraphJobState,
  type LegacyGraphDataProbe,
  type LegacyGraphDataProbeStatus,
  type GraphDataMigrationMode,
  type GraphDataMigrationResult,
} from './directory';
export type { IndexProgress, IndexResult, SyncResult } from './extraction';
export { detectLanguage, isLanguageSupported, isGrammarLoaded, getSupportedLanguages, initGrammars, loadGrammarsForLanguages, loadAllGrammars } from './extraction';
export type { ResolutionResult } from './resolution';
export {
  CodeGraphError,
  FileError,
  ParseError,
  DatabaseError,
  GraphSchemaMigrationRequiredError,
  SearchError,
  VectorError,
  ConfigError,
  setLogger,
  getLogger,
  silentLogger,
  defaultLogger,
} from './errors';
export type { Logger } from './errors';
import { logDebug } from './errors';
export { Mutex, FileLock, processInBatches, debounce, throttle } from './utils';
export {
  FileWatcher,
  LockUnavailableError,
} from './sync';
export type {
  WatchOptions,
  WatchEventKind,
  WatchEventSource,
  WatchEvent,
  WatchBatch,
  WatchBatchApi,
  WatchSyncSummary,
  PendingFile,
} from './sync';
export { projectLanguageAwareSignals } from './semantic/language-signals';

function loadCodeGraphVersion(): string {
  try {
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'package.json'), 'utf-8')
    ) as { version?: unknown };
    if (typeof packageJson.version === 'string') return packageJson.version;
  } catch {
    // Source checkouts and bundled builds both normally have package.json at the
    // main package root. Fall back only for unusual embedding environments.
  }
  return '0.0.0-dev';
}

export const codegraphVersion = loadCodeGraphVersion();

type NormalizedRange = Required<SourceRange>;

function normalizeSourceRange(range: SourceRange): NormalizedRange {
  const startLine = Math.max(1, Math.floor(range.startLine));
  const endLine = Math.max(startLine, Math.floor(range.endLine ?? startLine));
  return {
    startLine,
    endLine,
    startColumn: Math.max(0, Math.floor(range.startColumn ?? 0)),
    endColumn: Math.max(0, Math.floor(range.endColumn ?? Number.MAX_SAFE_INTEGER)),
  };
}

function comparePosition(
  line: number,
  column: number,
  otherLine: number,
  otherColumn: number
): number {
  if (line !== otherLine) return line - otherLine;
  return column - otherColumn;
}

function nodeIntersectsRange(node: Node, range: NormalizedRange): boolean {
  return (
    comparePosition(node.startLine, node.startColumn, range.endLine, range.endColumn) <= 0 &&
    comparePosition(node.endLine, node.endColumn, range.startLine, range.startColumn) >= 0
  );
}

function nodeSpanSize(node: Node): number {
  return (node.endLine - node.startLine) * 1_000_000 + (node.endColumn - node.startColumn);
}

const CALLABLE_NODE_KINDS = new Set<Node['kind']>(['function', 'method', 'component']);
const CONTAINER_NODE_KINDS = new Set<Node['kind']>(['file', 'module']);
const SCHEMA_NODE_KINDS = new Set<Node['kind']>(['interface', 'type_alias', 'enum', 'field', 'class', 'struct', 'union', 'property']);
const BODY_NODE_KINDS = new Set<Node['kind']>(['statement']);
const SEMANTIC_DIFF_FIELDS: NodeSemanticDiffField[] = [
  'kind',
  'name',
  'qualifiedName',
  'filePath',
  'semantic.role',
  'semantic.changeSubject',
  'signature',
  'visibility',
  'isExported',
  'isAsync',
  'isStatic',
  'isAbstract',
  'decorators',
  'typeParameters',
];
const SIGNATURE_DIFF_FIELDS = new Set<NodeSemanticDiffField>([
  'signature',
  'name',
  'qualifiedName',
  'visibility',
  'isAsync',
  'isStatic',
  'isAbstract',
  'decorators',
  'typeParameters',
]);

function fileClassifierVersion(): FileSemanticInfo['classifierVersion'] {
  return 1;
}

function isDependencyManifestName(basename: string): boolean {
  return [
    'package.json',
    'package-lock.json',
    'npm-shrinkwrap.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'bun.lock',
    'bun.lockb',
    'cargo.toml',
    'cargo.lock',
    'go.mod',
    'go.sum',
    'requirements.txt',
    'pyproject.toml',
    'poetry.lock',
    'pipfile',
    'pipfile.lock',
    'gemfile',
    'gemfile.lock',
    'composer.json',
    'composer.lock',
    'pom.xml',
    'build.gradle',
    'build.gradle.kts',
    'gradle.lockfile',
  ].includes(basename);
}

function isDocExtension(extension: string): boolean {
  return ['.md', '.mdx', '.rst', '.adoc', '.txt'].includes(extension);
}

function isSourceExtension(extension: string): boolean {
  return ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.rs', '.go', '.py', '.java', '.kt', '.swift'].includes(extension);
}

function isConfigFileName(basename: string): boolean {
  return [
    'tsconfig.json',
    'jsconfig.json',
    'vite.config.ts',
    'vite.config.js',
    'drizzle.config.ts',
    'eslint.config.js',
    'eslint.config.mjs',
    'prettier.config.js',
    'tailwind.config.ts',
    'tailwind.config.js',
    'next.config.js',
    'next.config.mjs',
    'nuxt.config.ts',
    'svelte.config.js',
    'astro.config.mjs',
  ].includes(basename);
}

function normalizedFilePath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

function fileSemanticResult(input: Omit<FileSemanticInfo, 'schemaVersion' | 'classifierVersion'>): FileSemanticInfo {
  return {
    schemaVersion: 1,
    classifierVersion: fileClassifierVersion(),
    ...input,
  };
}

function fileHasRouteNode(filePath: string, nodes: readonly FileSemanticInputNode[]): boolean {
  const normalized = normalizedFilePath(filePath);
  return nodes.some((node) => normalizedFilePath(node.filePath) === normalized && node.kind === 'route');
}

function isGeneratedPath(lowerPath: string, basename: string): boolean {
  const segments = lowerPath.split('/');
  return segments.some((segment) => segment === 'generated' || segment === '__generated__' || segment === 'dist' || segment === 'build' || segment === 'out')
    || basename.includes('.generated.')
    || basename.includes('.gen.');
}

function isTestPath(lowerPath: string, basename: string): boolean {
  return lowerPath.includes('/test/')
    || lowerPath.includes('/tests/')
    || lowerPath.includes('/__tests__/')
    || /\.(test|spec)\.[cm]?[jt]sx?$/.test(basename);
}

function isDocsPath(lowerPath: string, extension: string): boolean {
  return isDocExtension(extension)
    || lowerPath.includes('/docs/')
    || lowerPath.includes('/specs/');
}

function isApiRoutePath(lowerPath: string): boolean {
  return lowerPath.includes('/route')
    || lowerPath.includes('/routes/')
    || lowerPath.includes('/api/')
    || lowerPath.includes('/httpapi/')
    || lowerPath.includes('/server/');
}

function isConfigPath(basename: string): boolean {
  return basename.startsWith('.')
    || basename.includes('config')
    || isConfigFileName(basename);
}

function fileSemanticRange(input: FileSemanticDiffInput): SourceRange | undefined {
  const first = input.hunks?.[0];
  if (!first) return undefined;
  return first.newRange ?? first.oldRange;
}

function sourceRangeIntersects(left: SourceRange | undefined, right: SourceRange | undefined): boolean {
  if (!left || !right) return false;
  const a = normalizeSourceRange(left);
  const b = normalizeSourceRange(right);
  return (
    comparePosition(a.startLine, a.startColumn, b.endLine, b.endColumn) <= 0 &&
    comparePosition(a.endLine, a.endColumn, b.startLine, b.startColumn) >= 0
  );
}

function fileSemanticNode(input: FileSemanticDiffInput, kind: FileSemanticSignalKind): FileSemanticInputNode | undefined {
  const range = fileSemanticRange(input);
  const paths = new Set([input.filePath, input.oldPath].filter((filePath): filePath is string => Boolean(filePath)).map(normalizedFilePath));
  const nodeKind = kind === 'import_statement' ? 'import' : 'export';
  return input.nodes?.find(
    (node) => node.kind === nodeKind && paths.has(normalizedFilePath(node.filePath)) && sourceRangeIntersects(node.range, range)
  );
}

function fileSemanticChangeKind(added: boolean, removed: boolean, projected: boolean): FileSemanticSignal['changeKind'] {
  if (added && removed) return 'modify';
  if (added) return 'add';
  if (removed) return 'delete';
  if (projected) return 'modify';
  return 'unknown';
}

function diffSignal(input: {
  kind: FileSemanticSignalKind;
  added: boolean;
  removed: boolean;
  projected?: boolean;
  range?: SourceRange;
}): FileSemanticSignal[] {
  if (!input.added && !input.removed && !input.projected) return [];
  const changeKind = fileSemanticChangeKind(input.added, input.removed, Boolean(input.projected));
  const source = input.projected ? 'codegraph:node_projection' : 'codegraph:diff_classifier';
  return [{
    schemaVersion: 1,
    kind: input.kind,
    changeKind,
    confidence: input.projected ? 0.85 : 0.8,
    source,
    range: input.range,
    reason: input.projected
      ? `CodeGraph node projection detected changed ${input.kind.replace('_', ' ')} ${changeKind}`
      : `CodeGraph diff classifier detected ${input.kind.replace('_', ' ')} ${changeKind}`,
    signals: [
      `codegraph_file_signal:${input.kind}`,
      `change_kind:${changeKind}`,
      `source:${source}`,
      `classifier_version:${fileClassifierVersion()}`,
      ...(input.projected ? ['node_projection'] : []),
    ],
  }];
}

function nodeSemanticInfo(node: Node): NodeSemanticInfo {
  const isCallable = CALLABLE_NODE_KINDS.has(node.kind);
  const isContainer = CONTAINER_NODE_KINDS.has(node.kind);
  const isSchema = SCHEMA_NODE_KINDS.has(node.kind);
  const role = node.kind === 'import'
    ? 'import'
    : node.kind === 'export'
      ? 'export'
      : node.kind === 'route'
        ? 'route'
        : isCallable
          ? 'callable'
          : isSchema
            ? 'schema'
            : isContainer
              ? 'container'
              : 'unknown';
  const changeSubject = node.kind === 'import'
    ? 'import'
    : node.kind === 'export'
      ? 'export'
      : node.kind === 'route'
        ? 'route'
        : node.isExported
          ? 'export'
          : BODY_NODE_KINDS.has(node.kind)
            ? 'body'
            : isSchema
              ? 'schema'
              : isCallable
                ? 'signature'
                : 'unknown';

  return {
    role,
    changeSubject,
    attributes: {
      isCallable,
      isContainer,
      isSchema,
      isBoundary: role === 'import' || role === 'export' || role === 'route',
    },
    confidence: 'exact',
  };
}

export function getFileSemanticInfo(filePath: string, nodes: readonly FileSemanticInputNode[] = []): FileSemanticInfo {
  const normalized = normalizedFilePath(filePath);
  const lower = normalized.toLowerCase();
  const basename = path.posix.basename(lower);
  const extension = path.posix.extname(basename);

  if (fileHasRouteNode(normalized, nodes)) {
    return fileSemanticResult({
      role: 'api_route',
      confidence: 'exact',
      source: 'codegraph:framework_resolver',
      reason: 'file contains a CodeGraph route node',
      signals: ['route_node'],
    });
  }

  if (isDependencyManifestName(basename)) {
    return fileSemanticResult({
      role: 'dependency_manifest',
      confidence: 'exact',
      source: 'codegraph:file_classifier',
      reason: 'dependency manifest or lockfile boundary',
      signals: ['dependency_manifest'],
    });
  }

  if (isGeneratedPath(lower, basename)) {
    return fileSemanticResult({
      role: 'generated',
      confidence: 'heuristic',
      source: 'codegraph:file_classifier',
      reason: 'generated output path or filename marker',
      signals: ['generated_path'],
    });
  }

  if (isTestPath(lower, basename)) {
    return fileSemanticResult({
      role: 'test',
      confidence: 'heuristic',
      source: 'codegraph:file_classifier',
      reason: 'test or spec file boundary',
      signals: ['test_path'],
    });
  }

  if (isDocsPath(lower, extension)) {
    return fileSemanticResult({
      role: 'docs',
      confidence: 'heuristic',
      source: 'codegraph:file_classifier',
      reason: 'documentation or specification boundary',
      signals: ['doc_path'],
    });
  }

  if (isApiRoutePath(lower)) {
    return fileSemanticResult({
      role: 'api_route',
      confidence: 'heuristic',
      source: 'codegraph:file_classifier',
      reason: 'route/server/API path boundary',
      signals: ['route_path'],
    });
  }

  if (isConfigPath(basename)) {
    return fileSemanticResult({
      role: 'config',
      confidence: 'heuristic',
      source: 'codegraph:file_classifier',
      reason: 'configuration boundary',
      signals: ['config_path'],
    });
  }

  if (isSourceExtension(extension)) {
    return fileSemanticResult({
      role: 'source',
      confidence: 'exact',
      source: 'codegraph:file_classifier',
      reason: 'source implementation file',
      signals: ['source_path'],
    });
  }

  return fileSemanticResult({
    role: 'unknown',
    confidence: 'unknown',
    source: 'codegraph:fallback',
    reason: 'unclassified file boundary',
    signals: ['unknown_path'],
  });
}

export function diffFileSemantics(input: FileSemanticDiffInput): FileSemanticSignal[] {
  const patch = input.patch;
  const importAdded = /^\+\s*(?:import(?:\s|["'{*])|from\s+.+\s+import\s)/m.test(patch);
  const importRemoved = /^-\s*(?:import(?:\s|["'{*])|from\s+.+\s+import\s)/m.test(patch);
  const exportAdded = /^\+\s*export(?:\s|\{|\*)/m.test(patch);
  const exportRemoved = /^-\s*export(?:\s|\{|\*)/m.test(patch);
  const range = fileSemanticRange(input);
  const importProjected = Boolean(fileSemanticNode(input, 'import_statement'));
  const exportProjected = Boolean(fileSemanticNode(input, 'export_boundary'));

  return [
    ...diffSignal({ kind: 'import_statement', added: importAdded, removed: importRemoved, projected: importProjected, range }),
    ...diffSignal({ kind: 'export_boundary', added: exportAdded, removed: exportRemoved, projected: exportProjected, range }),
  ];
}

function relationForEdge(edgeKind: Edge['kind'], direction: 'incoming' | 'outgoing'): RelationKind {
  if (edgeKind === 'calls') return direction === 'incoming' ? 'CalledBy' : 'Calls';
  if (edgeKind === 'imports') return direction === 'incoming' ? 'ImportedBy' : 'Imports';
  if (edgeKind === 'references' || edgeKind === 'type_of' || edgeKind === 'returns') return direction === 'incoming' ? 'UsedBy' : 'Uses';
  if (edgeKind === 'instantiates') return direction === 'incoming' ? 'InstantiatedBy' : 'Instantiates';
  if (edgeKind === 'extends' || edgeKind === 'implements') return direction === 'incoming' ? 'BaseClassOf' : 'DerivedClassOf';
  if (edgeKind === 'overrides') return direction === 'incoming' ? 'OverriddenBy' : 'Overrides';
  if (edgeKind === 'decorates') return direction === 'incoming' ? 'DecoratedBy' : 'Decorates';
  return direction === 'incoming' ? 'ContainedBy' : 'Contains';
}

// Union parity with struct per the CodePlan equal-weight ruling (5b0c4b8/#1515
// line of upstream): a C++/Rust union can own constructors the same way.
const CODEPLAN_CONSTRUCTABLE_NODE_KINDS = new Set<Node['kind']>(['class', 'struct', 'union']);
const CODEPLAN_FIELD_NODE_KINDS = new Set<Node['kind']>(['field', 'property']);

function isCodePlanConstructorNode(node: Node) {
  return node.kind === 'method' && node.name === 'constructor';
}

export function codePlanRelationForEdge(edgeKind: Edge['kind'], direction: 'incoming' | 'outgoing', sourceNode: Node, targetNode: Node): CodePlanRelationKind | undefined {
  if (edgeKind === 'contains') {
    if (CODEPLAN_CONSTRUCTABLE_NODE_KINDS.has(sourceNode.kind) && isCodePlanConstructorNode(targetNode)) {
      return direction === 'incoming' ? 'Construct' : 'ConstructedBy';
    }
    return direction === 'incoming' ? 'ChildOf' : 'ParentOf';
  }
  if (edgeKind === 'calls') return direction === 'incoming' ? 'CalledBy' : 'Calls';
  if (edgeKind === 'imports') return direction === 'incoming' ? 'ImportedBy' : 'Imports';
  if (edgeKind === 'references' && CODEPLAN_FIELD_NODE_KINDS.has(targetNode.kind)) return direction === 'incoming' ? 'UsedBy' : 'Uses';
  if (edgeKind === 'instantiates') return direction === 'incoming' ? 'InstantiatedBy' : 'Instantiates';
  if (edgeKind === 'extends' || edgeKind === 'implements') return direction === 'incoming' ? 'BaseClassOf' : 'DerivedClassOf';
  if (edgeKind === 'overrides') return direction === 'incoming' ? 'OverriddenBy' : 'Overrides';
  return undefined;
}

function relationQuality(edge: Edge): RelationEvidence['quality'] {
  if (edge.provenance === 'heuristic') return 'heuristic';
  return 'exact';
}

function relationNodeKey(node: Node, snapshot: CodeGraphSnapshot) {
  return {
    codegraphId: node.id,
    graphRevision: snapshot.revision,
    nodeKey: `${node.filePath}:${node.kind}:${node.qualifiedName || node.name}`,
    filePath: node.filePath,
    kind: node.kind,
    name: node.name,
    qualifiedName: node.qualifiedName,
    range: {
      startLine: node.startLine,
      endLine: node.endLine,
      startColumn: node.startColumn,
      endColumn: node.endColumn,
    },
  };
}

function freezeRelationEvidence(relation: RelationEvidence, focal: Node, snapshot: CodeGraphSnapshot): FrozenRelation {
  return {
    schemaVersion: 1,
    objectType: 'relation',
    source: {
      system: 'codegraph',
      codegraphVersion: snapshot.codegraphVersion,
      graphRevision: snapshot.revision,
      schemaVersion: snapshot.schemaVersion,
    },
    payload: {
      relation: relation.relation,
      direction: relation.direction,
      edgeKind: relation.edgeKind,
      focalNode: relationNodeKey(focal, snapshot),
      otherNode: relationNodeKey(relation.otherNode, snapshot),
      sourceNode: relationNodeKey(relation.sourceNode, snapshot),
      targetNode: relationNodeKey(relation.targetNode, snapshot),
      provenance: relation.provenance,
      quality: relation.quality,
      edgeLocation: relation.edge.line || relation.edge.column ? { line: relation.edge.line, column: relation.edge.column } : undefined,
      metadata: relation.edge.metadata,
    },
  };
}

function codePlanGraphLabel(graphSide: CodePlanRelationGraphSide) {
  return graphSide === 'before' ? 'D' : "D'";
}

function freezeCodePlanRelationEvidence(
  relation: CodePlanRelationEvidence,
  focal: Node,
  snapshot: CodeGraphSnapshot,
  graphSide: CodePlanRelationGraphSide
): FrozenCodePlanRelation {
  const focalNode = relationNodeKey(focal, snapshot);
  const otherNode = relationNodeKey(relation.otherNode, snapshot);
  const sourceNode = relationNodeKey(relation.sourceNode, snapshot);
  const targetNode = relationNodeKey(relation.targetNode, snapshot);
  const graphLabel = codePlanGraphLabel(graphSide);

  return {
    schemaVersion: 1,
    objectType: 'codeplan_relation',
    source: {
      system: 'codegraph',
      codegraphVersion: snapshot.codegraphVersion,
      graphRevision: snapshot.revision,
      schemaVersion: snapshot.schemaVersion,
    },
    payload: {
      relation: relation.relation,
      direction: relation.direction,
      edgeKind: relation.edgeKind,
      focalNode,
      otherNode,
      sourceNode,
      targetNode,
      provenance: relation.provenance,
      quality: relation.quality,
      edgeLocation: relation.edge.line || relation.edge.column ? { line: relation.edge.line, column: relation.edge.column } : undefined,
      metadata: relation.edge.metadata,
      graphSide,
      graphLabel,
      clause: {
        graph: graphLabel,
        blockNode: focalNode,
        dependencyNode: otherNode,
        relation: relation.relation,
        expression: `Rel(${graphLabel}, ${focalNode.nodeKey}, ${relation.relation})`,
      },
    },
  };
}

function relationDeltaKey(relation: FrozenRelation) {
  return [
    relation.payload.direction,
    relation.payload.relation,
    relation.payload.edgeKind,
    relation.payload.focalNode.nodeKey,
    relation.payload.otherNode.nodeKey,
    relation.payload.sourceNode.nodeKey,
    relation.payload.targetNode.nodeKey,
    relation.payload.provenance ?? '',
  ].join('\0');
}

function firstRelation(relation: FrozenRelation | undefined) {
  return relation?.source;
}

export function diffRelations(
  beforeRelations: readonly FrozenRelation[] = [],
  afterRelations: readonly FrozenRelation[] = []
): RelationDeltaEvidence {
  const beforeByKey = new Map(beforeRelations.map((relation) => [relationDeltaKey(relation), relation]));
  const afterByKey = new Map(afterRelations.map((relation) => [relationDeltaKey(relation), relation]));
  const beforeSource = firstRelation(beforeRelations[0]);
  const afterSource = firstRelation(afterRelations[0]);

  return {
    schemaVersion: 1,
    source: {
      system: 'codegraph',
      beforeRevision: beforeSource?.graphRevision,
      afterRevision: afterSource?.graphRevision,
      beforeCodeGraphVersion: beforeSource?.codegraphVersion,
      afterCodeGraphVersion: afterSource?.codegraphVersion,
    },
    beforeRelations: [...beforeRelations],
    afterRelations: [...afterRelations],
    addedRelations: [...afterByKey].flatMap(([key, relation]) => beforeByKey.has(key) ? [] : [relation]),
    removedRelations: [...beforeByKey].flatMap(([key, relation]) => afterByKey.has(key) ? [] : [relation]),
  };
}

function codePlanRelationDeltaKey(relation: FrozenCodePlanRelation) {
  return [
    relation.payload.direction,
    relation.payload.relation,
    relation.payload.edgeKind,
    relation.payload.focalNode.nodeKey,
    relation.payload.otherNode.nodeKey,
    relation.payload.sourceNode.nodeKey,
    relation.payload.targetNode.nodeKey,
    relation.payload.provenance ?? '',
  ].join('\0');
}

function firstCodePlanRelation(relation: FrozenCodePlanRelation | undefined) {
  return relation?.source;
}

export function diffCodePlanRelations(
  beforeRelations: readonly FrozenCodePlanRelation[] = [],
  afterRelations: readonly FrozenCodePlanRelation[] = []
): CodePlanRelationDeltaEvidence {
  const beforeByKey = new Map(beforeRelations.map((relation) => [codePlanRelationDeltaKey(relation), relation]));
  const afterByKey = new Map(afterRelations.map((relation) => [codePlanRelationDeltaKey(relation), relation]));
  const beforeSource = firstCodePlanRelation(beforeRelations[0]);
  const afterSource = firstCodePlanRelation(afterRelations[0]);

  return {
    schemaVersion: 1,
    source: {
      system: 'codegraph',
      beforeRevision: beforeSource?.graphRevision,
      afterRevision: afterSource?.graphRevision,
      beforeCodeGraphVersion: beforeSource?.codegraphVersion,
      afterCodeGraphVersion: afterSource?.codegraphVersion,
    },
    beforeRelations: [...beforeRelations],
    afterRelations: [...afterRelations],
    addedRelations: [...afterByKey].flatMap(([key, relation]) => beforeByKey.has(key) ? [] : [relation]),
    removedRelations: [...beforeByKey].flatMap(([key, relation]) => afterByKey.has(key) ? [] : [relation]),
  };
}

function semanticObjectKey(node: FrozenSemanticObject): NodeSemanticDiffKey {
  return {
    nodeKey: `${node.payload.filePath}:${node.payload.kind}:${node.payload.qualifiedName || node.payload.name}`,
    codegraphId: node.source.codegraphId,
    revision: node.source.graphRevision,
    filePath: node.payload.filePath,
    kind: node.payload.kind,
    name: node.payload.name,
    qualifiedName: node.payload.qualifiedName,
    range: node.payload.range,
  };
}

function semanticFieldValue(node: FrozenSemanticObject, field: NodeSemanticDiffField): unknown {
  if (field === 'semantic.role') return node.payload.semantic?.role;
  if (field === 'semantic.changeSubject') return node.payload.semantic?.changeSubject;
  return node.payload[field];
}

function semanticFieldEqual(before: unknown, after: unknown): boolean {
  if (Array.isArray(before) || Array.isArray(after)) {
    if (!Array.isArray(before) || !Array.isArray(after)) return false;
    return before.length === after.length && before.every((item, index) => item === after[index]);
  }
  return before === after;
}

function semanticDiffKind(fields: NodeSemanticDiffField[], before?: FrozenSemanticObject | null, after?: FrozenSemanticObject | null): NodeSemanticDiffKind {
  if (!before && after) return 'add';
  if (before && !after) return 'delete';
  if (fields.length === 0) return 'unchanged';
  if (fields.includes('filePath')) return 'move';
  if (fields.includes('name') || fields.includes('qualifiedName')) return 'rename';
  return 'modify';
}

function semanticDiffSubject(fields: NodeSemanticDiffField[], before?: FrozenSemanticObject | null, after?: FrozenSemanticObject | null): NodeSemanticDiff['changeSubject'] {
  const node = after ?? before;
  if (!node) return 'unknown';
  const fallbackSubject = node.payload.semantic?.changeSubject ?? 'unknown';
  if (fields.length === 0 && before && after) return 'unknown';
  if (fields.includes('isExported') && fields.every((field) => field === 'isExported')) return 'export';
  if ((node.payload.semantic?.attributes.isCallable ?? CALLABLE_NODE_KINDS.has(node.payload.kind)) && fields.some((field) => SIGNATURE_DIFF_FIELDS.has(field))) {
    return 'signature';
  }
  if (fields.includes('isExported')) return 'export';
  return fallbackSubject;
}

function semanticDiffConfidence(fields: NodeSemanticDiffField[], before?: FrozenSemanticObject | null, after?: FrozenSemanticObject | null): number {
  if (fields.length === 0 && before && after) return 1;
  if (!before || !after) return 0.9;
  if (before.payload.semantic?.confidence === 'heuristic' || after.payload.semantic?.confidence === 'heuristic') return 0.75;
  return 0.95;
}

function semanticDiffConfidenceReason(diffKind: NodeSemanticDiffKind, fields: NodeSemanticDiffField[]): string {
  if (diffKind === 'add') return 'after CodeGraph projection exists without a before projection';
  if (diffKind === 'delete') return 'before CodeGraph projection exists without an after projection';
  if (diffKind === 'unchanged') return 'CodeGraph semantic projection fields are stable';
  return `CodeGraph semantic projection changed ${fields.join(', ')}`;
}

export function diffNodeSemantics(before?: FrozenSemanticObject | null, after?: FrozenSemanticObject | null): NodeSemanticDiff {
  const fieldChanges = before && after
    ? SEMANTIC_DIFF_FIELDS.flatMap((field) => {
        const beforeValue = semanticFieldValue(before, field);
        const afterValue = semanticFieldValue(after, field);
        if (semanticFieldEqual(beforeValue, afterValue)) return [];
        return [{ field, before: beforeValue, after: afterValue }];
      })
    : [];
  const changedFields = fieldChanges.map((change) => change.field);
  const changeKind = semanticDiffKind(changedFields, before, after);

  return {
    schemaVersion: 1,
    source: {
      system: 'codegraph',
      beforeRevision: before?.source.graphRevision,
      afterRevision: after?.source.graphRevision,
      beforeCodeGraphVersion: before?.source.codegraphVersion,
      afterCodeGraphVersion: after?.source.codegraphVersion,
    },
    changeKind,
    changeSubject: semanticDiffSubject(changedFields, before, after),
    confidence: semanticDiffConfidence(changedFields, before, after),
    confidenceReason: semanticDiffConfidenceReason(changeKind, changedFields),
    changedFields,
    fieldChanges,
    beforeKey: before ? semanticObjectKey(before) : undefined,
    afterKey: after ? semanticObjectKey(after) : undefined,
  };
}

export function diffNodeLanguageSignals(input: LanguageAwareSignalDiffInput): LanguageAwareSignal[] {
  return diffLanguageAwareSignals(input);
}

/**
 * Options for initializing a new CodeGraph project
 */
export interface InitOptions {
  /** Whether to run initial indexing after init */
  index?: boolean;

  /** Progress callback for indexing */
  onProgress?: (progress: IndexProgress) => void;
}

/**
 * Options for opening an existing CodeGraph project
 */
export interface OpenOptions {
  /** Whether to run sync if files have changed */
  sync?: boolean;

  /** Whether to run in read-only mode */
  readOnly?: boolean;

  /** Per-connection SQLite page-cache override in MB (see DatabaseOpenOptions). */
  cacheSizeMB?: number;

  /**
   * Route every write (sync/syncFiles/indexAll/indexFiles) through the
   * per-root graph writer worker instead of this handle. The main thread
   * then never enters the local FileLock, SQLite write pipeline, or
   * Atomics.wait; reads still run on this handle. Defaults to false, so
   * CLI, MCP, and ordinary opens keep the inline write path byte-for-byte.
   * Provenance enables it for the current-project writer open; cross-project
   * opens stay readOnly with offload false.
   */
  offload?: boolean;
}

/**
 * An offloaded main handle is a reader: writes run on the writer worker's
 * own read-write handle. Accepting `offload` on a writable main open would
 * silently put writes back on the main thread's FileLock/SQLite pipeline.
 */
function assertOffloadReadOnly(options: { offload?: boolean; readOnly?: boolean }): void {
  if (options.offload === true && options.readOnly !== true) {
    throw new Error(
      'offload:true requires readOnly:true: the main offload handle only reads; writes run on the graph writer worker handle'
    );
  }
}

/**
 * Options for indexing
 */
export interface IndexOptions {
  /** Progress callback */
  onProgress?: (progress: IndexProgress) => void;

  /** Abort signal for cancellation */
  signal?: AbortSignal;

  /** Enable verbose logging (worker lifecycle, memory, timeouts) */
  verbose?: boolean;
}

/**
 * (R3a-3) Open the native store bridge for a freshly constructed
 * QueryBuilder, or null when the write path must stay on the TS arm.
 *
 * Read-only opens NEVER attach: store_open opens the SQLite file READ-WRITE
 * (rusqlite default), a capability escalation on a connection the caller
 * opened readOnly — and cross-project graph states are read-only by contract
 * (provenance.ts:1070 folds crossProject into readOnly). For read-write roots
 * the bridge is the production DEFAULT write arm (same posture as the
 * extraction kernel: default-on, kill-switchable); StoreBridge.open itself
 * returns null on kill switch (CODEGRAPH_STORE=0), missing binary, contract
 * mismatch, or an uninitialized schema, so a missing/stale kernel silently
 * keeps the TS QueryBuilder — indexing never fails because of the bridge.
 *
 * Handle lifecycle is paired with the connection: CodeGraph.close() →
 * QueryBuilder.dispose() → StoreBridge.close() (deterministic release, R1).
 */
function openStoreBridge(dbPath: string, readOnly: boolean | undefined): StoreBridge | null {
  if (readOnly) return null;
  return StoreBridge.open(dbPath);
}

/**
 * Revision-scoped per-file projection inputs. The mutation audit projects
 * every hunk node in a changed file around a sync; caching the file row,
 * semantic role, source text, and the file's override set per revision
 * keeps that at one read per file instead of one per node. The revision key
 * also keeps a before-phase projection from reading post-sync state. There is
 * no per-file COUNT cap (a mutation can touch more files than any fixed
 * limit), but source retention is bounded by the per-revision byte budget and
 * per-entry cap described on DEFAULT_PROJECTION_SOURCE_BYTES — an entry over
 * either is still used for the current projection, just not retained.
 */
type ProjectionRevisionCache = {
  revision: string;
  files: Map<string, FileRecord | null>;
  semantics: Map<string, FileSemanticInfo>;
  sources: Map<string, string | undefined>;
  overrides: Map<string, ReadonlySet<string>>;
  /** Retained characters in `sources` (see DEFAULT_PROJECTION_SOURCE_BYTES). */
  sourceBytes: number;
};

/**
 * Main CodeGraph class
 *
 * Provides the primary interface for interacting with the code knowledge graph.
 */
export class CodeGraph {
  private db: DatabaseConnection;
  private queries: QueryBuilder;
  private projectRoot: string;
  // Assigned via wireLayers() from the constructor (and again on a
  // replaced-database reopen, upstream #1902/#1917), hence the definite
  // assignment assertions.
  private orchestrator!: ExtractionOrchestrator;
  private resolver!: ReferenceResolver;
  private graphManager!: GraphQueryManager;
  private traverser!: GraphTraverser;
  private contextBuilder!: ContextBuilder;

  // Mutex for preventing concurrent indexing operations (in-process)
  private indexMutex = new Mutex();

  // File lock for preventing concurrent writes across processes (CLI, MCP, git hooks)
  private fileLock: FileLock;

  /**
   * Opt-in worker offload: writes route through the per-root graph writer
   * worker, so this handle never takes the local write lock or SQLite write
   * pipeline. Reads stay local. Default false keeps the inline path.
   */
  private readonly offload: boolean;

  // File watcher for auto-sync on file changes
  private watcher: FileWatcher | null = null;

  private constructor(
    db: DatabaseConnection,
    queries: QueryBuilder,
    projectRoot: string,
    offload = false
  ) {
    this.db = db;
    this.queries = queries;
    this.projectRoot = projectRoot;
    this.offload = offload;
    this.fileLock = new FileLock(
      path.join(getCodeGraphDir(projectRoot), 'codegraph.lock')
    );
    this.wireLayers();
    this.dbIdentity = this.statDbIdentity();
  }

  /**
   * (Re)build the layers derived from the current db/queries pair. Extracted
   * from the constructor so {@link reopenReplacedDatabase} can rewire in
   * place after swapping the database handle (upstream #1902/#1917).
   */
  private wireLayers(): void {
    this.orchestrator = new ExtractionOrchestrator(this.projectRoot, this.queries);
    this.resolver = createResolver(this.projectRoot, this.queries);
    this.graphManager = new GraphQueryManager(this.queries);
    this.traverser = new GraphTraverser(this.queries);
    this.contextBuilder = createContextBuilder(
      this.projectRoot,
      this.queries,
      this.traverser
    );
  }

  /**
   * Set when this instance followed a database replaced on disk (upstream
   * #1902/#1917): the next sync that can run reconciles the whole tree,
   * because whatever the old handle absorbed since the rebuild never reached
   * the new file.
   */
  private pendingFullReconcile = false;

  /** dev/ino of the database file when the current handle was opened (POSIX only). */
  private dbIdentity: { dev: number; ino: number } | null = null;

  /** Revision -> per-file projection inputs (see ProjectionRevisionCache). */
  private projectionCaches = new Map<string, ProjectionRevisionCache>();
  private readonly projectionSourceBudget = resolveProjectionSourceBudget(
    process.env.CODEGRAPH_PROJECTION_SOURCE_BYTES
  );
  private readonly projectionSourceEntryBytes = resolveProjectionSourceEntryBytes(
    process.env.CODEGRAPH_PROJECTION_SOURCE_ENTRY_BYTES
  );
  /**
   * Revision -> file paths whose projection source MUST be retained even when
   * the byte budget/per-entry cap would reject it. A mutation audit warms the
   * before revision, rewrites source on disk, and only then projects the full
   * before selection; without a pin a budget-rejected file would be re-read
   * post-edit and silently corrupt the before evidence. Pins are transient:
   * the audit unpins at the end of its before phase, and revision eviction
   * (LRU or close/reopen) drops any leftover pins so they cannot accumulate.
   */
  private projectionSourcePins = new Map<string, Set<string>>();

  /** How long a recreated, not-yet-indexed database is treated as a rebuild in progress. */
  private static readonly RECREATE_GRACE_MS = 120_000;

  private statDbIdentity(): { dev: number; ino: number } | null {
    // POSIX-only in practice: st_ino is unreliable on Windows, and an open
    // file can't be unlinked there anyway (upstream #925/#1902 note).
    if (process.platform === 'win32') return null;
    try {
      const st = fs.statSync(this.db.getPath());
      return { dev: st.dev, ino: st.ino };
    } catch {
      return null;
    }
  }

  /** Whether the database at the open path is a different file than this handle's. */
  private isDatabaseReplacedOnDisk(): boolean {
    if (!this.dbIdentity) return false;
    try {
      const st = fs.statSync(this.db.getPath());
      return st.dev !== this.dbIdentity.dev || st.ino !== this.dbIdentity.ino;
    } catch {
      // The file is gone — a rebuild is mid-unlink. Treat as replaced so the
      // sync path surfaces lock contention and retries.
      return true;
    }
  }

  /** The database file at the path was written within the recreate grace window. */
  private isFreshlyRecreated(): boolean {
    try {
      return Date.now() - fs.statSync(this.db.getPath()).mtimeMs < CodeGraph.RECREATE_GRACE_MS;
    } catch {
      return false;
    }
  }

  /**
   * Heal a stale database handle in place. A full rebuild in another process
   * (a removed-and-recreated data root, a git worktree recreated at the same
   * path) unlinks the database file and creates a new one at the same path;
   * a long-lived instance (the MCP daemon's watcher) would otherwise keep
   * writing into the dead inode (upstream #925/#1902).
   *
   * Opens the live file FIRST — if that throws (e.g. mid-recreate), the old
   * handle stays untouched and the caller retries. A read-only handle
   * reopens read-only (no repair/migration) and never sets
   * {@link pendingFullReconcile}; a writable reopen does, so the next sync
   * reconciles the whole tree.
   */
  private reopenReplacedDatabase(): boolean {
    if (!this.isDatabaseReplacedOnDisk()) return false;
    const dbPath = this.db.getPath();
    const readOnly = this.db.isReadOnly();
    let fresh: DatabaseConnection;
    if (readOnly) {
      // A read-only handle must follow an externally replaced database so
      // reads (and offloaded-write read-your-writes) keep serving the live
      // file; a mid-rebuild open is a transient miss, not an error.
      try {
        fresh = DatabaseConnection.open(dbPath, { readOnly: true });
      } catch {
        return false;
      }
    } else {
      fresh = DatabaseConnection.open(dbPath);
    }
    const staleDb = this.db;
    const staleQueries = this.queries;
    const staleResolver = this.resolver;
    this.db = fresh;
    this.queries = new QueryBuilder(fresh.getDb(), openStoreBridge(dbPath, readOnly));
    this.wireLayers();
    this.projectionCaches.clear();
    this.projectionSourcePins.clear();
    this.dbIdentity = this.statDbIdentity();
    if (!readOnly) this.pendingFullReconcile = true;
    // Releasing the dead handle also frees the leaked db/-wal/-shm fds that
    // were pinning the unlinked inode (#925). Reverse construction order:
    // resolver native context → store bridge/statements → connection (R1).
    try { staleResolver.dispose(); } catch { /* the old inode is gone */ }
    try { staleQueries.dispose(); } catch { /* best-effort */ }
    try { staleDb.close(); } catch { /* best-effort */ }
    return true;
  }

  /**
   * Tool-call self-heal entry point (upstream #1902/#1917). Refuses (returns
   * false) while an index/sync holds the index mutex: closing the handle that
   * run is writing through would break it mid-flight. {@link sync} performs
   * the same check itself once it holds the mutex, so the replaced file is
   * still picked up — by that sync, or by the caller's retry.
   */
  reopenIfReplaced(): boolean {
    if (this.indexMutex.isLocked()) return false;
    return this.reopenReplacedDatabase();
  }

  // ===========================================================================
  // Lifecycle Methods
  // ===========================================================================

  /**
   * Initialize a new CodeGraph project
   *
   * Creates the .CodeGraph directory, database, and configuration.
   *
   * @param projectRoot - Path to the project root directory
   * @param options - Initialization options
   * @returns A new CodeGraph instance
   */
  static async init(projectRoot: string, options: InitOptions = {}): Promise<CodeGraph> {
    await initGrammars();
    const resolvedRoot = path.resolve(projectRoot);
    const dataRoot = getCodeGraphDir(resolvedRoot);
    fs.mkdirSync(path.dirname(dataRoot), { recursive: true });
    const bootstrapLock = new FileLock(`${dataRoot}.bootstrap.lock`);
    let instance: CodeGraph;
    let initializedDb: DatabaseConnection | undefined;

    bootstrapLock.acquire();
    try {
      // Check if already initialized
      if (isInitialized(resolvedRoot)) {
        throw new Error(`CodeGraph already initialized in ${resolvedRoot}`);
      }

      const job = startIndexJob(resolvedRoot, 'init', 'initializing Chimera graph data root');

      try {
        createDirectory(resolvedRoot);
        const dbPath = getDatabasePath(resolvedRoot);
        initializedDb = DatabaseConnection.initialize(dbPath);
        const queries = new QueryBuilder(initializedDb.getDb(), openStoreBridge(dbPath, false));
        instance = new CodeGraph(initializedDb, queries, resolvedRoot);
        finishIndexJob(resolvedRoot, job, 'succeeded', { phase: 'bootstrap', message: 'Chimera graph data root initialized' });
        initializedDb = undefined;
      } catch (error) {
        try { initializedDb?.close(); } catch { }
        initializedDb = undefined;
        try {
          finishIndexJob(resolvedRoot, job, 'failed', { phase: 'bootstrap', error: error instanceof Error ? error.message : String(error) });
        } catch {
        }
        throw error;
      }
    } finally {
      bootstrapLock.release();
    }

    if (options.index) {
      try {
        await instance.indexAll({ onProgress: options.onProgress });
      } catch (error) {
        try { await instance.close(); } catch { }
        throw error;
      }
    }

    return instance;
  }

  /**
   * Initialize synchronously (without indexing)
   */
  static initSync(projectRoot: string): CodeGraph {
    const resolvedRoot = path.resolve(projectRoot);
    const dataRoot = getCodeGraphDir(resolvedRoot);
    fs.mkdirSync(path.dirname(dataRoot), { recursive: true });
    const bootstrapLock = new FileLock(`${dataRoot}.bootstrap.lock`);
    let initializedDb: DatabaseConnection | undefined;

    bootstrapLock.acquire();
    try {
      // Check if already initialized
      if (isInitialized(resolvedRoot)) {
        throw new Error(`CodeGraph already initialized in ${resolvedRoot}`);
      }

      const job = startIndexJob(resolvedRoot, 'init', 'initializing Chimera graph data root');

      try {
        createDirectory(resolvedRoot);
        const dbPath = getDatabasePath(resolvedRoot);
        initializedDb = DatabaseConnection.initialize(dbPath);
        const queries = new QueryBuilder(initializedDb.getDb(), openStoreBridge(dbPath, false));
        const instance = new CodeGraph(initializedDb, queries, resolvedRoot);
        finishIndexJob(resolvedRoot, job, 'succeeded', { phase: 'bootstrap', message: 'Chimera graph data root initialized' });
        initializedDb = undefined;
        return instance;
      } catch (error) {
        try { initializedDb?.close(); } catch { }
        initializedDb = undefined;
        try {
          finishIndexJob(resolvedRoot, job, 'failed', { phase: 'bootstrap', error: error instanceof Error ? error.message : String(error) });
        } catch {
        }
        throw error;
      }
    } finally {
      bootstrapLock.release();
    }
  }

  /**
   * Open an existing CodeGraph project
   *
   * @param projectRoot - Path to the project root directory
   * @param options - Open options
   * @returns A CodeGraph instance
   */
  static async open(projectRoot: string, options: OpenOptions = {}): Promise<CodeGraph> {
    assertOffloadReadOnly(options);
    await initGrammars();
    const resolvedRoot = path.resolve(projectRoot);

    // Check if initialized
    if (!isInitialized(resolvedRoot)) {
      throw new Error(`Chimera not initialized in ${resolvedRoot}. Run init() first.`);
    }

    // Validate directory structure
    const validation = validateDirectory(resolvedRoot, { repair: !options.readOnly });
    if (!validation.valid) {
      throw new Error(`Invalid Chimera graph data directory: ${validation.errors.join(', ')}`);
    }

    const dbPath = getDatabasePath(resolvedRoot);
    const db = DatabaseConnection.open(dbPath, { readOnly: options.readOnly, cacheSizeMB: options.cacheSizeMB });
    const queries = new QueryBuilder(db.getDb(), openStoreBridge(dbPath, options.readOnly));

    const instance = new CodeGraph(db, queries, resolvedRoot, options.offload === true);

    // Sync if requested
    if (options.sync && !options.readOnly) {
      try {
        await instance.sync();
      } catch (err) {
        // A sync that rejects (e.g. lock contention, upstream #1361/#2014)
        // must not leak the opened instance.
        try { await instance.close(); } catch { /* best-effort */ }
        throw err;
      }
    }

    return instance;
  }

  /**
   * Open synchronously (without sync)
   */
  static openSync(projectRoot: string, options: Pick<OpenOptions, 'readOnly' | 'cacheSizeMB' | 'offload'> = {}): CodeGraph {
    assertOffloadReadOnly(options);
    const resolvedRoot = path.resolve(projectRoot);

    // Check if initialized
    if (!isInitialized(resolvedRoot)) {
      throw new Error(`Chimera not initialized in ${resolvedRoot}. Run init() first.`);
    }

    // Validate directory structure. A read-only open must not repair
    // anything (upstream #1963/#2042).
    const validation = validateDirectory(resolvedRoot, { repair: !options.readOnly });
    if (!validation.valid) {
      throw new Error(`Invalid Chimera graph data directory: ${validation.errors.join(', ')}`);
    }

    const dbPath = getDatabasePath(resolvedRoot);
    const db = DatabaseConnection.open(dbPath, { readOnly: options.readOnly, cacheSizeMB: options.cacheSizeMB });
    const queries = new QueryBuilder(db.getDb(), openStoreBridge(dbPath, options.readOnly));

    return new CodeGraph(db, queries, resolvedRoot, options.offload === true);
  }

  /**
   * Check if a directory has been initialized as a CodeGraph project
   */
  static isInitialized(projectRoot: string): boolean {
    return isInitialized(path.resolve(projectRoot));
  }

  /**
   * Diff two frozen node semantic projections without opening a graph.
   */
  static diffNodeSemantics(before?: FrozenSemanticObject | null, after?: FrozenSemanticObject | null): NodeSemanticDiff {
    return diffNodeSemantics(before, after);
  }

  /**
   * Diff language-aware node signals without opening a graph.
   */
  static diffNodeLanguageSignals(input: LanguageAwareSignalDiffInput): LanguageAwareSignal[] {
    return diffNodeLanguageSignals(input);
  }

  /**
   * Classify stable file-level semantics without requiring persisted metadata.
   */
  static getFileSemanticInfo(filePath: string, nodes: readonly FileSemanticInputNode[] = []): FileSemanticInfo {
    return getFileSemanticInfo(filePath, nodes);
  }

  /**
   * Diff file-level semantic signals such as import/export statement changes.
   */
  static diffFileSemantics(input: FileSemanticDiffInput): FileSemanticSignal[] {
    return diffFileSemantics(input);
  }

  /**
   * Diff two frozen relation snapshots without opening a graph.
   */
  static diffRelations(
    beforeRelations: readonly FrozenRelation[] = [],
    afterRelations: readonly FrozenRelation[] = []
  ): RelationDeltaEvidence {
    return diffRelations(beforeRelations, afterRelations);
  }


  static diffCodePlanRelations(
    beforeRelations: readonly FrozenCodePlanRelation[] = [],
    afterRelations: readonly FrozenCodePlanRelation[] = []
  ): CodePlanRelationDeltaEvidence {
    return diffCodePlanRelations(beforeRelations, afterRelations);
  }


  private readSourceFile(filePath: string): string | undefined {
    try {
      return fs.readFileSync(path.join(this.projectRoot, filePath), 'utf-8');
    } catch {
      return undefined;
    }
  }

  private toGraphPath(filePath: string): string {
    const fullPath = path.isAbsolute(filePath) ? filePath : path.join(this.projectRoot, filePath);
    const relative = path.relative(this.projectRoot, fullPath).replace(/\\/g, '/');
    return relative && !relative.startsWith('..') && !path.isAbsolute(relative)
      ? relative
      : normalizedFilePath(filePath);
  }

  private fileSemanticInputNodes(filePath: string): FileSemanticInputNode[] {
    return this.fileSemanticInputNodesFrom(this.queries.getNodesByFile(filePath));
  }

  private fileSemanticInputNodesFrom(nodes: readonly Node[]): FileSemanticInputNode[] {
    return nodes.map((node) => ({
      kind: node.kind,
      filePath: node.filePath,
      range: {
        startLine: node.startLine,
        endLine: node.endLine,
        startColumn: node.startColumn,
        endColumn: node.endColumn,
      },
    }));
  }

  private computeFileSemanticInfo(filePath: string): FileSemanticInfo {
    return getFileSemanticInfo(filePath, this.fileSemanticInputNodes(filePath));
  }

  private refreshFileSemanticInfo(filePath: string): FileSemanticInfo | null {
    const graphPath = this.toGraphPath(filePath);
    const file = this.queries.getFileByPath(graphPath);
    if (!file) return null;
    const semantic = this.computeFileSemanticInfo(graphPath);
    if (!this.db.isReadOnly()) {
      this.queries.upsertFileSemantic({
        path: file.path,
        contentHash: file.contentHash,
        semantic,
        updatedAt: Date.now(),
      });
    }
    return semantic;
  }

  private refreshFileSemantics(filePaths: readonly string[]): void {
    const records = [...new Set(filePaths)].flatMap((filePath) => {
      const graphPath = this.toGraphPath(filePath);
      const file = this.queries.getFileByPath(graphPath);
      if (!file) return [];
      return [{
        path: file.path,
        contentHash: file.contentHash,
        semantic: this.computeFileSemanticInfo(graphPath),
        updatedAt: Date.now(),
      }];
    });
    if (!this.db.isReadOnly()) this.queries.upsertFileSemantics(records);
  }

  /**
   * Close the CodeGraph instance and release resources.
   *
   * An offload handle first drains and closes its writer worker: the worker
   * may still be writing through the database this handle reads, so the main
   * handle must not be closed mid-flight.
   */
  async close(): Promise<void> {
    if (this.offload) {
      // Wait for any offloaded write still in its ensure/enqueue phase (it
      // holds the index mutex), then drain and close the worker before the
      // read handle goes away.
      await this.indexMutex.withLock(async () => {
        await drainGraphWriter(this.projectRoot);
        await closeGraphWriter(this.projectRoot);
      });
    }
    try {
      await this.unwatch();
    } finally {
      // Release file lock if held
      this.fileLock.release();
      // (R3b) Release the resolver's native read-context handle BEFORE the
      // store handle it borrows the commit-generation counter from (R1
      // pairing: ctx → store → connection, reverse of construction).
      this.projectionCaches.clear();
      this.projectionSourcePins.clear();
      this.resolver.dispose();
      // (R1 A10) Finalize prepared statements deterministically before the
      // connection close instead of relying on db-close/GC cleanup.
      this.queries.dispose();
      this.db.close();
    }
  }

  /**
   * Release SQLite memory caches and the JS node cache without closing the
   * database: PRAGMA shrink_memory + QueryBuilder cache clear. Useful after a
   * tool call to free accumulated query cache while keeping the connection
   * open for fast reuse by the next call.
   */
  shrink(): void {
    this.db.shrinkMemory();
    this.queries.clearCache();
    this.resolver.clearCaches();
    for (const revision of [...this.projectionCaches.keys()]) {
      if (!this.projectionSourcePins.has(revision)) this.projectionCaches.delete(revision);
    }
  }

  /**
   * Whether close() has run (the underlying connection is no longer open).
   * The read-only pool's checkout validation uses this to drop entries that
   * were closed underneath it.
   */
  isClosed(): boolean {
    return !this.db.isOpen();
  }

  /**
   * Get the project root directory
   */
  getProjectRoot(): string {
    return this.projectRoot;
  }

  // ===========================================================================
  // Indexing
  // ===========================================================================

  /**
   * Run one write on the root's graph writer worker instead of this handle.
   *
   * Called under {@link indexMutex}, so `isIndexing()` keeps its inline
   * meaning for the whole RPC lifetime. The worker owns the only read-write
   * handle, so this thread never acquires the file lock, enters the SQLite
   * write pipeline, or waits on Atomics. A result that followed a database
   * replaced on disk reopens this (possibly read-only) handle so reads see
   * the new file; `LockUnavailableError` is rehydrated so callers that match
   * the typed contention error keep working across the port.
   */
  private async offloadedWrite<T extends GraphWriteResult>(
    kind: GraphWrite['kind'],
    options: IndexOptions,
    files?: string[]
  ): Promise<T> {
    try {
      await ensureGraphWriterReady(this.projectRoot);
      const write: GraphWrite = {
        kind,
        signal: options.signal,
        onProgress: options.onProgress,
        ...(files ? { files } : {}),
      } as GraphWrite;
      const outcome = await enqueueGraphWrite(this.projectRoot, write);
      if (outcome.databaseReplaced) {
        try { this.reopenReplacedDatabase(); } catch { /* next refresh retries */ }
      }
      return outcome.result as T;
    } catch (error) {
      if (error instanceof Error && error.name === 'LockUnavailableError') {
        throw new LockUnavailableError(error.message);
      }
      throw error;
    }
  }

  /**
   * Index all files in the project
   *
   * Uses a mutex to prevent concurrent indexing operations.
   */
  async indexAll(options: IndexOptions = {}): Promise<IndexResult> {
    if (this.offload) {
      return this.indexMutex.withLock(() => this.offloadedWrite<IndexResult>('indexAll', options));
    }
    return this.indexMutex.withLock(async () => {
      try {
        this.fileLock.acquire();
        beginInlineWrite(this.projectRoot);
      } catch {
        return { success: false, filesIndexed: 0, filesSkipped: 0, filesErrored: 0, nodesCreated: 0, edgesCreated: 0, errors: [{ message: 'Could not acquire file lock - another process may be indexing', severity: 'error' as const }], durationMs: 0 };
      }

      let job: ReturnType<typeof startIndexJob>;
      try {
        job = startIndexJob(this.projectRoot, 'index', 'indexing project files');
      } catch (error) {
        this.fileLock.release();
        endInlineWrite(this.projectRoot);
        throw error;
      }
      const onProgress = (progress: IndexProgress) => {
        job = updateIndexJob(this.projectRoot, job, {
          phase: progress.phase,
          current: progress.current,
          total: progress.total,
          currentFile: progress.currentFile,
        });
        options.onProgress?.(progress);
      };

      const deferWal = process.env.CODEGRAPH_NO_WAL_DEFER !== '1';
      let walValve: WalCheckpointValve | null = null;
      let walAutocheckpoint: number | undefined;
      let walFinalized = false;
      try {
        // WAL deferral: disable auto-checkpoints during the bulk write so the
        // store degrades to sequential WAL appends (upstream #1231), then fold
        // at phase boundaries and restore the default afterwards.
        walValve = deferWal ? new WalCheckpointValve(this.db) : null;
        if (walValve) {
          walAutocheckpoint = this.db.getWalAutocheckpoint();
          this.db.setWalAutocheckpoint(0);
          // Mirror the deferral onto the native store connection (R3a-3):
          // wal_autocheckpoint is per-connection, so the Rust handle would
          // otherwise keep folding the WAL underneath the valve. Best-effort.
          this.queries.getStoreBridge()?.setWalAutocheckpoint(0);
          walValve.start();
        }
        const before = this.queries.getNodeAndEdgeCount();
        const result = await this.orchestrator.indexAll(onProgress, options.signal, options.verbose, walValve ? () => walValve!.backpressure() : undefined);

        // Fold extraction writes before post-extract begins reading them.
        if (walValve) await walValve.foldNow();

        if (result.success && result.filesIndexed > 0) {
          this.resolver.initialize();
          this.resolver.runPostExtract();
        }

        // Post-extract can write synthesized edges, so fold again before
        // resolution begins reading the completed extraction graph.
        if (walValve) await walValve.foldNow();

        if (result.success && result.filesIndexed > 0) {
          const unresolvedCount = this.queries.getUnresolvedReferencesCount();
          onProgress({
            phase: 'resolving',
            current: 0,
            total: unresolvedCount,
          });

          await this.resolveReferencesBatched((current, total) => {
            onProgress({
              phase: 'resolving',
              current,
              total,
            });
          }, walValve ? () => walValve!.backpressure() : undefined);
        }

        if (result.success && result.filesIndexed > 0) {
          // Stop the valve before runMaintenance so the two never race the
          // checkpointer (upstream #1231: the loser silently no-ops and leaves
          // the WAL unfolded).
          if (walValve) {
            walValve.stop();
            await walValve.drain();
          }
          this.refreshFileSemantics(this.queries.getAllFilePaths());
          this.db.runMaintenance();
          // PASSIVE folds frames but never reclaims the WAL file's high-water
          // size; TRUNCATE on a quiescent DB releases the disk space.
          walFinalized = (await this.db.checkpointWalTruncate())?.busy === 0;
        }

        if (result.success && result.filesIndexed > 0) {
          const after = this.queries.getNodeAndEdgeCount();
          result.nodesCreated = after.nodes - before.nodes;
          result.edgesCreated = after.edges - before.edges;
        }

        if (result.success) {
          // Segment-vocabulary orphan cleanup. The fork's full index skips
          // REWRITING unchanged files (storeExtractionResultTxn's contentHash
          // guard), so upstream's clear-at-start + write-path-repopulate would
          // starve the vocab on a re-index; the write path filled in the
          // (re-)extracted files above, and this drops rows whose definitions
          // are gone (deleted files, renames).
          try { this.queries.pruneNameSegmentVocabOrphans(); } catch { /* vocab is advisory — never fail an index over it */ }
          // Stamp the extraction semantics this database now holds: a full
          // indexAll has just re-extracted every indexable file with the
          // current extractor. An incremental sync into an existing database
          // must not stamp (it re-extracts only a content-changed subset);
          // an empty-database sync stamps in CodeGraph.sync. See
          // db/extraction-version.ts for the bump discipline.
          this.queries.setMetadata(
            EXTRACTION_SEMANTICS_METADATA_KEY,
            encodeExtractionSemanticsStamp(codegraphVersion),
          );
        }

        finishIndexJob(this.projectRoot, job, result.success ? 'succeeded' : 'failed', {
          phase: 'complete',
          current: result.filesIndexed,
          total: result.filesIndexed + result.filesSkipped + result.filesErrored,
          message: `indexed ${result.filesIndexed} files`,
          error: result.success ? undefined : result.errors.find((item) => item.severity === 'error')?.message,
        });
        return result;
      } catch (error) {
        try {
          finishIndexJob(this.projectRoot, job, 'failed', { error: error instanceof Error ? error.message : String(error) });
        } catch {
        }
        throw error;
      } finally {
        if (walValve) {
          try { walValve.stop(); } catch { }
          try { await walValve.drain(); } catch { }
        }
        if (walAutocheckpoint !== undefined) {
          if (!walFinalized) {
            try { await this.db.checkpointWalTruncate(); } catch { }
          }
          try { this.db.setWalAutocheckpoint(walAutocheckpoint); } catch { }
          this.queries.getStoreBridge()?.setWalAutocheckpoint(walAutocheckpoint);
        }
        this.fileLock.release();
        endInlineWrite(this.projectRoot);
      }
    });
  }

  /**
   * Index specific files
   *
   * Uses a mutex to prevent concurrent indexing operations.
   */
  async indexFiles(filePaths: string[]): Promise<IndexResult> {
    if (this.offload) {
      return this.indexMutex.withLock(() => this.offloadedWrite<IndexResult>('indexFiles', {}, filePaths));
    }
    return this.indexMutex.withLock(async () => {
      try {
        this.fileLock.acquire();
        beginInlineWrite(this.projectRoot);
      } catch {
        return { success: false, filesIndexed: 0, filesSkipped: 0, filesErrored: 0, nodesCreated: 0, edgesCreated: 0, errors: [{ message: 'Could not acquire file lock - another process may be indexing', severity: 'error' as const }], durationMs: 0 };
      }

      let job: ReturnType<typeof startIndexJob>;
      try {
        job = startIndexJob(this.projectRoot, 'index', 'indexing selected files');
      } catch (error) {
        this.fileLock.release();
        endInlineWrite(this.projectRoot);
        throw error;
      }
      try {
        const result = await this.orchestrator.indexFiles(filePaths);
        if (result.success && result.filesIndexed > 0) this.refreshFileSemantics(filePaths);
        finishIndexJob(this.projectRoot, job, result.success ? 'succeeded' : 'failed', {
          phase: 'complete',
          current: result.filesIndexed,
          total: result.filesIndexed + result.filesSkipped + result.filesErrored,
          message: `indexed ${result.filesIndexed} files`,
          error: result.success ? undefined : result.errors.find((item) => item.severity === 'error')?.message,
        });
        return result;
      } catch (error) {
        try {
          finishIndexJob(this.projectRoot, job, 'failed', { error: error instanceof Error ? error.message : String(error) });
        } catch {
        }
        throw error;
      } finally {
        this.fileLock.release();
        endInlineWrite(this.projectRoot);
      }
    });
  }

  /**
   * Sync with current file state (incremental update)
   *
   * Uses a mutex to prevent concurrent indexing operations.
   */
  async sync(options: IndexOptions = {}): Promise<SyncResult> {
    if (this.offload) {
      return this.indexMutex.withLock(() => this.offloadedWrite<SyncResult>('sync', options));
    }
    return this.indexMutex.withLock(() => this.syncLocked(options));
  }

  /**
   * The body of {@link sync}, serialized by callers on {@link indexMutex}.
   * {@link syncFiles} delegates here to widen a scoped sync to a full
   * reconcile after following a replaced database (upstream #1902).
   */
  private async syncLocked(options: IndexOptions = {}): Promise<SyncResult> {
      try {
        this.fileLock.acquire();
        beginInlineWrite(this.projectRoot);
      } catch (err) {
        // Lock contention is reported, not swallowed as a clean no-op sync
        // (upstream #1361/#2014): the all-zero shape was indistinguishable
        // from success, so callers (CLI, watcher, hosts) could not tell a
        // contended sync from an up-to-date index.
        throw new LockUnavailableError(
          `Sync could not acquire the file lock; retry when the index is available. ${err instanceof Error ? err.message : String(err)}`
        );
      }

      // A full rebuild in another process unlinks the database and creates a
      // new file at the same path. Follow the path before writing (one stat);
      // if the reopen fails (the rebuild is mid-way), report lock contention
      // so the watcher keeps its pending files and retries (upstream #1902).
      try {
        this.reopenReplacedDatabase();
      } catch (err) {
        this.fileLock.release();
        endInlineWrite(this.projectRoot);
        throw new LockUnavailableError(
          `Sync could not open the rebuilt index yet; retry when the rebuild finishes. ${err instanceof Error ? err.message : String(err)}`
        );
      }
      if (this.pendingFullReconcile && this.queries.getFileCount() === 0 && this.isFreshlyRecreated()) {
        // `index` recreates the file, THEN takes the write lock. A sync
        // landing in that gap would run a full reconcile of the empty file
        // and hold the lock the rebuild is about to ask for. Step aside
        // (lock contention — the watcher retries); bounded by the grace
        // window so a rebuild that died before indexing never parks the
        // watcher forever.
        this.fileLock.release();
        endInlineWrite(this.projectRoot);
        throw new LockUnavailableError('A rebuild of this index is in progress; retry when it finishes.');
      }

      let job: ReturnType<typeof startIndexJob>;
      try {
        job = startIndexJob(this.projectRoot, 'sync', 'syncing changed files');
      } catch (error) {
        this.fileLock.release();
        endInlineWrite(this.projectRoot);
        throw error;
      }
      const onProgress = (progress: IndexProgress) => {
        job = updateIndexJob(this.projectRoot, job, {
          phase: progress.phase,
          current: progress.current,
          total: progress.total,
          currentFile: progress.currentFile,
        });
        options.onProgress?.(progress);
      };
      // A sync into a still-empty database re-extracts every indexable file
      // with the current extractor (identical guarantee to indexAll), so it
      // earns the extraction-semantics stamp; a sync over existing content
      // must never stamp.
      const freshDatabase = this.queries.getFileCount() === 0;
      // Vocab heal trigger (upstream v1.6.1 parity): an index built before
      // name_segment_vocab existed (or before its populate flow landed in
      // this fork) has an empty table; incremental writes below only cover
      // changed files, so capture emptiness BEFORE the sync starts.
      const vocabWasEmpty = (() => {
        try { return this.queries.isNameSegmentVocabEmpty(); } catch { return false; }
      })();
      // Synthesis-refresh trigger (upstream #2033, fork landing). An
      // interrupted index may have absorbed its changed files before
      // resolution/synthesis ran; the pending marker (set by migration v13,
      // re-armed by every failed refresh) plus the orphan ref count catch
      // that state BEFORE this sync adds refs of its own.
      let refreshSynthesis = this.queries.getMetadata('synthesis_pending') === '1' ||
        this.queries.getUnresolvedReferencesCount() > 0;
      if (!refreshSynthesis) {
        // A full reconcile learns WHICH files change only inside the
        // orchestrator's scan, and the staleness predicates (synthesized
        // edges touching a file, recorded synthesis inputs) must be read
        // BEFORE re-extraction cascades the endpoint edges and the
        // synthesis_inputs rows away. Replicate the orchestrator's cheap
        // (size, mtime) pre-filter over the tracked set — the same candidate
        // superset its own change detection uses — and check those.
        for (const tracked of this.queries.getAllFiles()) {
          let stat: fs.Stats | null = null;
          try {
            stat = fs.statSync(path.join(this.projectRoot, tracked.path));
          } catch {
            // Missing on disk — a removal candidate; check it pre-cascade.
          }
          if (stat && stat.size === tracked.size && Math.floor(stat.mtimeMs) === Math.floor(tracked.modifiedAt)) continue;
          if (this.synthesisRefreshNeeded([tracked.path])) {
            refreshSynthesis = true;
            break;
          }
        }
      }
      if (refreshSynthesis) this.queries.setMetadata('synthesis_pending', '1');
      try {
        const result = await this.orchestrator.sync(onProgress);

        // Added/modified files survive the sync on disk, so their NEW content
        // can be pattern-gated after the fact: a wiring file that gained a
        // registration needs a refresh even though no owned edge touched it
        // before (upstream's onFileChange(filePath, content) case).
        if (!refreshSynthesis && result.changedFilePaths &&
          this.synthesisPatternInChanged(result.changedFilePaths)) {
          refreshSynthesis = true;
          this.queries.setMetadata('synthesis_pending', '1');
        }

        if (result.filesAdded > 0 || result.filesModified > 0) {
          this.resolver.runPostExtract();
        } else if (result.filesRemoved > 0) {
          // A pure-removal sync still resolves refs below — the deletion path
          // resurrects the removed file's incoming edges as pending refs
          // (#1240 removal case) and the orphan sweep consumes them. In a
          // long-lived process the resolver's name caches were warmed
          // against the pre-removal graph; drop them so resolution sees the
          // post-removal state (runPostExtract clears caches itself, so the
          // changed-files branch is already covered).
          this.resolver.clearCaches();
        }

        if (result.filesAdded > 0 || result.filesModified > 0) {
          if (result.changedFilePaths) {
            const unresolvedRefs = this.queries.getUnresolvedReferencesByFiles(result.changedFilePaths);
            onProgress({
              phase: 'resolving',
              current: 0,
              total: unresolvedRefs.length,
            });

            // Add/remove batches force the whole-project import sweep: an
            // unchanged importer's file-level edge can only resolve against
            // the new file set (pure content edits stay scoped).
            this.resolver.resolveAndPersist(unresolvedRefs, (current, total) => {
              onProgress({
                phase: 'resolving',
                current,
                total,
              });
            }, !refreshSynthesis, result.changedFilePaths, result.filesAdded > 0 || result.filesRemoved > 0);

            // Retry previously-failed refs the changed files may now satisfy
            // (#1240). Scoped resolution above only re-resolves refs FROM the
            // changed files — but when a changed file gains a symbol, refs in
            // UNCHANGED files that failed against the old graph can now
            // resolve. Parked as status='failed' by earlier passes, they are
            // looked up by the symbol names the changed files now carry. On a
            // sync with no matches this is one indexed lookup.
            const retryable = this.queries.getRetryableFailedReferences(
              this.queries.getNodeNamesByFiles(result.changedFilePaths)
            );
            if (retryable.length > 0) {
              onProgress({ phase: 'resolving', current: 0, total: retryable.length });
              await this.resolver.resolveAndPersistListYielding(retryable);
              onProgress({ phase: 'resolving', current: retryable.length, total: retryable.length });
            }
          } else {
            const unresolvedCount = this.queries.getUnresolvedReferencesCount();
            onProgress({
              phase: 'resolving',
              current: 0,
              total: unresolvedCount,
            });

            await this.resolveReferencesBatched((current, total) => {
              onProgress({
                phase: 'resolving',
                current,
                total,
              });
            }, undefined, !refreshSynthesis);
          }
        }

        // Re-open resolution edges this sync may have invalidated ELSEWHERE
        // in the repo (CG-33). Everything above re-resolves references in the
        // changed files; this covers the opposite direction — references in
        // files the sync never touched whose answer depended on a definition
        // that just appeared or disappeared. Without it a synced index never
        // converges to a full rebuild: measured upstream at 4.3% of distinct
        // edges wrong on codegraph's own long-lived index, in both directions,
        // mostly `calls`. The resurrected refs are pending rows, so the orphan
        // sweep immediately below is what resolves them — exactly as a full
        // index resolves.
        //
        // `definitionDelta` is empty for a body-only edit, so the overwhelmingly
        // common sync pays one branch. CODEGRAPH_NO_REBIND=1 disables it.
        if (result.definitionDelta && process.env.CODEGRAPH_NO_REBIND !== '1') {
          this.orchestrator.resurrectStaleResolutionEdges(
            result.definitionDelta,
            result.changedFilePaths ?? []
          );
        }
        // Orphan sweep (#1187). A resolution pass that dies mid-run leaves
        // the refs it never reached in unresolved_refs, and the scoped path
        // above never revisits them (it reads only the changed files' rows).
        // A completed pass takes every row it processed out of the pending
        // set (resolved rows deleted, unresolvable parked failed — #1240), so
        // any pending row now is such an orphan. Grind them down with the
        // batched resolver; this also makes a bare `sync` the recovery
        // command for a wedged index. On a healthy index this is one COUNT
        // query.
        // Carry the sweep's outcome into SyncResult so the CLI can report a
        // recovery even when no file changed (upstream #1360/#2024).
        result.pendingRefsProcessed = 0;
        result.pendingRefsResolved = 0;
        result.pendingRefsUnresolved = 0;
        const orphanCount = this.queries.getUnresolvedReferencesCount();
        if (orphanCount > 0) {
          onProgress({ phase: 'resolving', current: 0, total: orphanCount });
          const recovery = await this.resolveReferencesBatched((current, total) => {
            onProgress({ phase: 'resolving', current, total });
          }, undefined, !refreshSynthesis);
          result.pendingRefsProcessed = recovery.stats.total;
          result.pendingRefsResolved = recovery.stats.resolved;
          result.pendingRefsUnresolved = recovery.stats.unresolved;
        }

        // Replace the whole synthesis-owned edge set only after every base
        // resolution pass above has finished (upstream #2033): the staged
        // refresh reads the completed ordinary graph. A failure propagates
        // with `synthesis_pending` still armed, so the next sync retries.
        if (refreshSynthesis) {
          this.resolver.refreshSynthesis(this.db.getPath());
          this.queries.setMetadata('synthesis_pending', '0');
        }

        if (result.filesAdded > 0 || result.filesModified > 0 || result.filesRemoved > 0 || refreshSynthesis) {
          this.refreshFileSemantics(result.changedFilePaths ?? []);
          this.db.runMaintenance();
        } else if (orphanCount > 0) {
          this.db.runMaintenance();
        }

        // Heal the segment vocabulary on indexes built before the populate
        // flow existed (upgrade path): backfill every segmentable name
        // (INSERT OR IGNORE, so the rows this sync just wrote are fine).
        // Batched + yielding — sync can run on the daemon's liveness-watchdog
        // thread (upstream #850/#1091).
        try {
          if (vocabWasEmpty && this.queries.getNodeAndEdgeCount().nodes > 0) {
            await this.rebuildNameSegmentVocab();
          }
        } catch { /* vocab is advisory — never fail a sync over it */ }

        if (freshDatabase) {
          this.queries.setMetadata(
            EXTRACTION_SEMANTICS_METADATA_KEY,
            encodeExtractionSemanticsStamp(codegraphVersion),
          );
        }

        finishIndexJob(this.projectRoot, job, 'succeeded', {
          phase: 'complete',
          current: result.filesAdded + result.filesModified + result.filesRemoved,
          total: result.filesChecked,
          message: `synced ${result.filesAdded + result.filesModified + result.filesRemoved} changed files`,
        });
        // Cleared only once a full sync completes: a sync that threw must
        // leave the catch-up owed for the next one (upstream #1902/#1919).
        if (result.filesChecked > 0) this.pendingFullReconcile = false;
        return result;
      } catch (error) {
        try {
          finishIndexJob(this.projectRoot, job, 'failed', { error: error instanceof Error ? error.message : String(error) });
        } catch {
        }
        throw error;
      } finally {
        this.fileLock.release();
        endInlineWrite(this.projectRoot);
      }
  }

  /**
   * Rebuild the segment vocabulary from the current graph, batched and
   * yielding — the upgrade-heal path for indexes built before the vocab
   * populate flow existed. Runs inside the index mutex and file lock
   * (syncLocked holds both).
   */
  private async rebuildNameSegmentVocab(): Promise<void> {
    const maybeYield = createYielder();
    const BATCH = 2000;
    for (let offset = 0; ; offset += BATCH) {
      const names = this.queries.getDistinctNodeNames(BATCH, offset);
      if (names.length === 0) break;
      this.queries.insertNameSegmentsBatch(names);
      await maybeYield();
    }
  }

  /**
   * Pre-cascade synthesis trigger checks (upstream #2033's onFileChange
   * predicate, fork landing in the sync driver): does any candidate file own
   * a synthesized edge endpoint, host a recorded registration site, or hold
   * a recorded synthesis source gate? Must run BEFORE a sync replaces or
   * deletes the files — the deletion cascade takes the edges and the
   * synthesis_inputs rows with it.
   */
  private synthesisRefreshNeeded(filePaths: string[]): boolean {
    return filePaths.some((filePath) =>
      this.queries.hasSynthesizedEdgesTouchingFile(filePath) ||
      this.queries.wasSynthesisInput(filePath));
  }

  /**
   * Content-pattern half of the trigger for files that survived the sync
   * (added/modified): their NEW content can open a synthesis channel that
   * no owned edge or input row announced. Conservative over-approximation —
   * a false positive costs one extra whole-graph refresh.
   */
  private synthesisPatternInChanged(changedFilePaths: string[]): boolean {
    for (const filePath of changedFilePaths) {
      let content: string | null = null;
      try {
        content = fs.readFileSync(path.join(this.projectRoot, filePath), 'utf-8');
      } catch {
        // Not readable post-sync (raced removal) — the pre-cascade checks
        // already had their turn on this path.
      }
      if (content !== null && hasSynthesisPattern(filePath, content)) return true;
    }
    return false;
  }

  /**
   * Sync a bounded set of files with current file state.
   *
   * Unlike indexFiles(), this handles deletes and hash-based no-ops. Host
   * runtimes with precise file-change events should use this instead of forcing
   * a full repository sync after every edit.
   */
  async syncFiles(filePaths: string[], options: IndexOptions = {}): Promise<SyncResult> {
    if (this.offload) {
      return this.indexMutex.withLock(() => this.offloadedWrite<SyncResult>('syncFiles', options, filePaths));
    }
    // Opt-in phase timing (CODEGRAPH_DEBUG): exactly one line per syncFiles
    // exit, so a slow scoped sync can be attributed to a stage without
    // per-stage log spam. Fixed key set keeps the default-off cost negligible.
    const startedAt = Date.now();
    const phases = {
      lock: 0,
      reopen: 0,
      dependents: 0,
      synthesisCheck: 0,
      extract: 0,
      dependentsIndex: 0,
      postExtract: 0,
      resolve: 0,
      failedRefRetry: 0,
      rebind: 0,
      synthesisRefresh: 0,
      maintenance: 0,
    };
    let activePhase: keyof typeof phases = 'lock';
    let activePhaseStartedAt = startedAt;
    let dependents = 0;
    let widened = false;
    let widenStartedAt = 0;
    const enter = (phase: keyof typeof phases) => {
      const now = Date.now();
      phases[activePhase] += now - activePhaseStartedAt;
      activePhase = phase;
      activePhaseStartedAt = now;
    };
    const emit = (context: Record<string, unknown>) => {
      try {
        logDebug('syncFiles timing', context);
      } catch {
        // Observation only: a throwing logger must never change sync semantics.
      }
    };
    const report = (ok: boolean) => {
      const now = Date.now();
      const activePhaseMs = now - activePhaseStartedAt;
      if (widened) {
        emit({
          files: filePaths.length,
          dependents,
          ok,
          totalMs: now - startedAt,
          phases,
          widened: true,
          widenMs: now - widenStartedAt,
          ...(ok ? {} : { failedPhase: 'widen', failedPhaseMs: now - widenStartedAt }),
        });
        return;
      }
      phases[activePhase] += activePhaseMs;
      emit({
        files: filePaths.length,
        dependents,
        ok,
        totalMs: now - startedAt,
        phases,
        ...(ok ? {} : { failedPhase: activePhase, failedPhaseMs: activePhaseMs }),
      });
    };

    const run = async (): Promise<SyncResult> => {
      try {
        this.fileLock.acquire();
        beginInlineWrite(this.projectRoot);
      } catch (err) {
        // Reported, not swallowed (upstream #1361/#2014) — see sync().
        throw new LockUnavailableError(
          `Sync could not acquire the file lock; retry when the index is available. ${err instanceof Error ? err.message : String(err)}`
        );
      }

      // Follow a database replaced on disk before writing (upstream #1902).
      // A failed reopen (rebuild mid-way) reports lock contention so the
      // watcher keeps its pending files and retries.
      enter('reopen');
      try {
        this.reopenReplacedDatabase();
      } catch (err) {
        this.fileLock.release();
        endInlineWrite(this.projectRoot);
        throw new LockUnavailableError(
          `Sync could not open the rebuilt index yet; retry when the rebuild finishes. ${err instanceof Error ? err.message : String(err)}`
        );
      }
      if (this.pendingFullReconcile) {
        // Widen the scoped sync to a full reconcile: whatever the old handle
        // absorbed since the rebuild never reached the new file. syncLocked
        // re-acquires the file lock itself (we are inside the index mutex).
        this.fileLock.release();
        endInlineWrite(this.projectRoot);
        widened = true;
        widenStartedAt = Date.now();
        phases[activePhase] += widenStartedAt - activePhaseStartedAt;
        return this.syncLocked(options);
      }
      enter('dependents');

      let job: ReturnType<typeof startIndexJob>;
      try {
        job = startIndexJob(this.projectRoot, 'sync', 'syncing selected files');
      } catch (error) {
        this.fileLock.release();
        endInlineWrite(this.projectRoot);
        throw error;
      }
      const onProgress = (progress: IndexProgress) => {
        job = updateIndexJob(this.projectRoot, job, {
          phase: progress.phase,
          current: progress.current,
          total: progress.total,
          currentFile: progress.currentFile,
        });
        options.onProgress?.(progress);
      };
      try {
        const normalizedFilePaths = [...new Set(filePaths.flatMap((filePath) => {
          const fullPath = path.isAbsolute(filePath) ? filePath : path.join(this.projectRoot, filePath);
          const relative = path.relative(this.projectRoot, fullPath).replace(/\\/g, '/');
          return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? [relative] : [];
        }))];
        const changedSet = new Set(normalizedFilePaths);
        const dependentEdgeKinds: Edge['kind'][] = ['calls', 'references', 'imports', 'type_of', 'returns', 'instantiates', 'extends', 'implements', 'overrides'];
        const dependentFilePaths = [...new Set([
          ...normalizedFilePaths.flatMap((filePath) => this.graphManager.getFileDependents(filePath)),
          ...normalizedFilePaths.flatMap((filePath) =>
            this.queries.getNodesByFile(filePath).flatMap((node) =>
              this.queries.getIncomingEdges(node.id, dependentEdgeKinds).flatMap((edge) => {
                const source = this.queries.getNodeById(edge.source);
                return source && source.filePath !== filePath ? [source.filePath] : [];
              })
            )
          ),
        ])]
          .filter((filePath) => !changedSet.has(filePath));
        dependents = dependentFilePaths.length;
        enter('synthesisCheck');
        // Synthesis-refresh trigger (upstream #2033, fork landing). The
        // scoped candidate set is known up front, so run the staleness
        // predicates BEFORE the orchestrator replaces/deletes these files
        // and cascades their endpoint edges and synthesis_inputs rows; the
        // new content of an added/modified file is already on disk, so the
        // pattern gate sees exactly what upstream's onFileChange callback
        // saw. A deletion has no content arm — its edges/inputs verdicts are
        // the pre-cascade reads.
        let refreshSynthesis = this.queries.getMetadata('synthesis_pending') === '1' ||
          this.queries.getUnresolvedReferencesCount() > 0;
        if (!refreshSynthesis) {
          for (const filePath of normalizedFilePaths) {
            let content: string | undefined;
            try {
              content = fs.readFileSync(path.join(this.projectRoot, filePath), 'utf-8');
            } catch {
              // Removed — the pre-cascade edge/input checks below still see
              // the rows the pending deletion cascade is about to take.
            }
            if (this.synthesisRefreshNeeded([filePath]) ||
              (content !== undefined && hasSynthesisPattern(filePath, content))) {
              refreshSynthesis = true;
              break;
            }
          }
        }
        if (refreshSynthesis) this.queries.setMetadata('synthesis_pending', '1');
        enter('extract');
        const result = await this.orchestrator.syncFiles(filePaths, onProgress);
        const changed = result.filesAdded > 0 || result.filesModified > 0 || result.filesRemoved > 0;

        enter('dependentsIndex');
        if (changed && dependentFilePaths.length > 0) {
          const dependentResult = await this.orchestrator.indexFiles(dependentFilePaths);
          result.nodesUpdated += dependentResult.nodesCreated;
        }

        enter('postExtract');
        if (result.filesAdded > 0 || result.filesModified > 0) {
          this.resolver.runPostExtract();
        }

        enter('resolve');
        const resolutionFilePaths = [...new Set([...(result.changedFilePaths ?? []), ...(changed ? dependentFilePaths : [])])];
        if (changed && resolutionFilePaths.length > 0) {
          const unresolvedRefs = this.queries.getUnresolvedReferencesByFiles(resolutionFilePaths);
          onProgress({
            phase: 'resolving',
            current: 0,
            total: unresolvedRefs.length,
          });

          // Add/remove batches force the whole-project import sweep (same
          // rationale as the full-sync path above).
          this.resolver.resolveAndPersist(unresolvedRefs, (current, total) => {
            onProgress({
              phase: 'resolving',
              current,
              total,
            });
          }, !refreshSynthesis, resolutionFilePaths, result.filesAdded > 0 || result.filesRemoved > 0);

          // Retry previously-failed refs the changed files may now satisfy
          // (#1240) — same rationale as the full-sync path.
          enter('failedRefRetry');
          const retryable = this.queries.getRetryableFailedReferences(
            this.queries.getNodeNamesByFiles(resolutionFilePaths)
          );
          if (retryable.length > 0) {
            onProgress({ phase: 'resolving', current: 0, total: retryable.length });
            await this.resolver.resolveAndPersistListYielding(retryable);
            onProgress({ phase: 'resolving', current: retryable.length, total: retryable.length });
          }
        }


        // Stale-resolution-edge rebind (CG-33) — same fix as the full-sync
        // path, adapted: syncFiles has no orphan sweep of its own, so the
        // resurrected pending refs (which live in files OUTSIDE this sync's
        // resolution scope) are consumed right here.
        enter('rebind');
        if (result.definitionDelta && process.env.CODEGRAPH_NO_REBIND !== '1') {
          const rebound = this.orchestrator.resurrectStaleResolutionEdges(
            result.definitionDelta,
            result.changedFilePaths ?? []
          );
          if (rebound > 0) {
            if (result.filesAdded === 0 && result.filesModified === 0) {
              // runPostExtract (which clears the resolver's name caches)
              // didn't run for a removal-only sync; the rebind's refs must
              // resolve against the post-removal graph, not a stale cache.
              this.resolver.clearCaches();
            }
            const rebindPending = this.queries.getUnresolvedReferencesCount();
            if (rebindPending > 0) {
              onProgress({ phase: 'resolving', current: 0, total: rebindPending });
              await this.resolveReferencesBatched((current, total) => {
                onProgress({ phase: 'resolving', current, total });
              }, undefined, !refreshSynthesis);
            }
          }
        }
        // Replace the whole synthesis-owned edge set only after every base
        // resolution pass above has finished (upstream #2033).
        enter('synthesisRefresh');
        if (refreshSynthesis) {
          this.resolver.refreshSynthesis(this.db.getPath());
          this.queries.setMetadata('synthesis_pending', '0');
        }
        enter('maintenance');
        if (result.filesAdded > 0 || result.filesModified > 0 || result.filesRemoved > 0 || refreshSynthesis) {
          this.refreshFileSemantics([...(result.changedFilePaths ?? []), ...(changed ? dependentFilePaths : [])]);
          this.db.runMaintenance();
        }

        finishIndexJob(this.projectRoot, job, 'succeeded', {
          phase: 'complete',
          current: result.filesAdded + result.filesModified + result.filesRemoved,
          total: result.filesChecked,
          message: `synced ${result.filesAdded + result.filesModified + result.filesRemoved} changed files`,
        });
        return result;
      } catch (error) {
        try {
          finishIndexJob(this.projectRoot, job, 'failed', { error: error instanceof Error ? error.message : String(error) });
        } catch {
        }
        throw error;
      } finally {
        this.fileLock.release();
        endInlineWrite(this.projectRoot);
      }
    };

    // `run` stays the mutex-serialized critical section: totalMs includes any
    // wait for the index mutex, and the report fires exactly once on its exit.
    return this.indexMutex.withLock(() => run()).then(
      (result) => {
        report(true);
        return result;
      },
      (error) => {
        report(false);
        throw error;
      },
    );
  }

  /**
   * Check if an indexing operation is currently in progress
   */
  isIndexing(): boolean {
    return this.indexMutex.isLocked();
  }

  /**
   * Whether an OS watcher event points at a file whose index metadata is
   * still current. Used on Windows to discard NTFS last-access notifications,
   * which libuv reports through the watcher as ordinary change events
   * (#1451, upstream #2050).
   */
  private isIndexedFileStateCurrent(filePath: string): boolean {
    const tracked = this.queries.getFileByPath(this.toGraphPath(filePath));
    if (!tracked) return false;

    try {
      const stat = fs.statSync(path.join(this.projectRoot, filePath));
      return (
        stat.isFile() &&
        Number.isFinite(stat.mtimeMs) &&
        Number.isFinite(tracked.modifiedAt) &&
        stat.size === tracked.size &&
        Math.floor(stat.mtimeMs) === Math.floor(tracked.modifiedAt)
      );
    } catch {
      // Missing/inaccessible files must still reach sync so removals and
      // transient filesystem failures are reconciled rather than hidden.
      return false;
    }
  }

  // ===========================================================================
  // File Watching
  // ===========================================================================

  /**
   * Start watching for file changes and auto-syncing.
   *
   * Uses native OS file events (FSEvents on macOS, inotify on Linux 19+,
   * ReadDirectoryChangesW on Windows) with debouncing to avoid thrashing.
   *
   * @param options - Watch options (debounce delay, callbacks)
   * @returns true if watching started successfully
   */
  watch(options: WatchOptions = {}): boolean {
    if (this.watcher?.isActive()) return true;

    this.watcher = new FileWatcher(
      this.projectRoot,
      async (batch: WatchBatch) => {
        const result = !batch.needsFullScan && batch.source === 'filesystem' && batch.files.length > 0 && batch.files.length <= WATCH_INCREMENTAL_SYNC_FILE_LIMIT
          ? await this.syncFiles(batch.files)
          : await this.sync();
        // sync()/syncFiles() throw LockUnavailableError on contention since
        // the #2014 port — the watcher recognizes the typed error directly,
        // so no all-zero result inspection is needed here anymore.
        const filesChanged = result.filesAdded + result.filesModified + result.filesRemoved;
        return { filesChanged, durationMs: result.durationMs };
      },
      // Windows' ReadDirectoryChangesW stream includes last-access updates,
      // so a read can otherwise look exactly like an edit (#1451, upstream
      // #2050). Guard with indexed size/mtime; no-op on other platforms.
      process.platform === 'win32'
        ? { ...options, isFileStateCurrent: (filePath) => this.isIndexedFileStateCurrent(filePath) }
        : options,
      {
        snapshot: () => this.getSnapshot(),
        sync: () => this.sync(),
        syncFiles: (files) => this.syncFiles(files),
        getPendingFiles: () => this.getPendingFiles(),
      }
    );

    return this.watcher.start();
  }

  /**
   * Stop watching for file changes.
   */
  async unwatch(): Promise<void> {
    const watcher = this.watcher;
    this.watcher = null;
    if (watcher) await watcher.stop();
  }

  /**
   * Check if the file watcher is active.
   */
  isWatching(): boolean {
    return this.watcher?.isActive() ?? false;
  }

  /**
   * True once the file watcher has permanently disabled auto-sync after
   * repeated failures or resource exhaustion (upstream #876/#1127).
   */
  isWatcherDegraded(): boolean {
    return this.watcher?.isDegraded() ?? false;
  }

  /**
   * Why auto-sync is disabled, or null when the watcher is healthy/inactive.
   */
  getWatcherDegradedReason(): string | null {
    return this.watcher?.getDegradedReason() ?? null;
  }

  /**
   * Files seen by the file watcher since the last successful sync —
   * the per-file "stale" signal MCP tools attach to responses so an agent
   * can fall back to {@link Read} for just the affected file without
   * waiting for a debounced sync to complete (issue #403).
   *
   * Returns an empty list when the watcher isn't active, or no events have
   * arrived. Each entry includes `firstSeenMs` and `lastSeenMs` (wall-clock
   * `Date.now()` values) so callers can render "edited Nms ago", plus an
   * `indexing` flag indicating whether the in-flight sync (if any) will
   * absorb that file.
   */
  getPendingFiles(): PendingFile[] {
    return this.watcher?.getPendingFiles() ?? [];
  }

  /**
   * Resolves once the file watcher has finished its initial chokidar scan.
   * Useful for tests that need a deterministic boundary before asserting on
   * `getPendingFiles()`. Resolves immediately when no watcher is active.
   */
  waitUntilWatcherReady(timeoutMs?: number): Promise<void> {
    return this.watcher ? this.watcher.waitUntilReady(timeoutMs) : Promise.resolve();
  }

  /**
   * Get files that have changed since last index
   */
  getChangedFiles(): { added: string[]; modified: string[]; removed: string[] } {
    return this.orchestrator.getChangedFiles();
  }

  /**
   * List git-visible source files that are not present in the index.
   *
   * Catches committed files a refresh's git-status fast path cannot see:
   * working tree is clean, so `git status` reports nothing while the file is
   * also absent from the files table. See listMissingTrackedFiles().
   */
  getMissingTrackedFiles(): string[] {
    return this.orchestrator.listMissingTrackedFiles();
  }

  /**
   * Extract nodes and edges from source code (without storing)
   */
  extractFromSource(filePath: string, source: string): ExtractionResult {
    return extractFromSource(filePath, source);
  }

  // ===========================================================================
  // Reference Resolution
  // ===========================================================================

  /**
   * Resolve unresolved references and create edges
   *
   * This method takes unresolved references from extraction and attempts
   * to resolve them using multiple strategies:
   * - Framework-specific patterns (React, Express, Laravel)
   * - Import-based resolution
   * - Name-based symbol matching
   */
  resolveReferences(onProgress?: (current: number, total: number) => void): ResolutionResult {
    // Get all unresolved references from the database
    const unresolvedRefs = this.queries.getUnresolvedReferences();
    return this.resolver.resolveAndPersist(unresolvedRefs, onProgress);
  }

  /**
   * Resolve references in batches to keep memory bounded on large codebases.
   * Processes chunks of unresolved refs, persisting results after each batch.
   */
  async resolveReferencesBatched(
    onProgress?: (current: number, total: number) => void,
    walBackpressure?: () => Promise<void> | null,
    synthesize: boolean = true
  ): Promise<ResolutionResult> {
    return this.resolver.resolveAndPersistBatched(onProgress, 5000, walBackpressure, 1000, synthesize);
  }

  /**
   * Get detected frameworks in the project
   */
  getDetectedFrameworks(): string[] {
    return this.resolver.getDetectedFrameworks();
  }

  /**
   * Re-initialize the resolver (useful after adding new files)
   */
  reinitializeResolver(): void {
    this.resolver.initialize();
  }

  // ===========================================================================
  // Graph Statistics
  // ===========================================================================

  /**
   * Get statistics about the knowledge graph
   */
  getStats(): GraphStats {
    const stats = this.queries.getStats();
    stats.dbSizeBytes = this.db.getSize();
    return stats;
  }

  /**
   * Get a stable snapshot descriptor for the currently indexed graph.
   *
   * The revision is intentionally derived from durable indexed content rather
   * than Date.now()-style statistics so consumers can pair before/after semantic
   * projections around an edit.
   */
  getSnapshot(): CodeGraphSnapshot {
    const stats = this.getStats();
    const schemaVersion = this.db.getSchemaVersion()?.version ?? 0;
    const files = this.queries.getAllFiles();
    const revisionHash = crypto.createHash('sha256');

    revisionHash.update(`codegraph:${codegraphVersion}\0schema:${schemaVersion}\0`);
    revisionHash.update(`nodes:${stats.nodeCount}\0edges:${stats.edgeCount}\0files:${stats.fileCount}\0`);
    for (const file of files) {
      revisionHash.update(`${file.path}\0${file.contentHash}\0${file.language}\0${file.nodeCount}\0`);
    }

    return {
      codegraphVersion,
      schemaVersion,
      revision: revisionHash.digest('hex'),
      indexedAt: files.reduce((max, file) => Math.max(max, file.indexedAt), 0),
      fileCount: stats.fileCount,
      nodeCount: stats.nodeCount,
      edgeCount: stats.edgeCount,
      dbSizeBytes: stats.dbSizeBytes,
    };
  }

  /**
   * Compare the database's extraction-semantics stamp against the current
   * extractor. Pure read: reports needsReindex on read-only surfaces without
   * ever writing the stamp or migrating anything; an unstamped (legacy)
   * database is treated leniently and reports no signal.
   */
  getExtractionSemanticsStatus(): ExtractionSemanticsStatus {
    return this.db.extractionSemanticsStatus();
  }

  /**
   * Project a graph node into the stable shape Chimera persists in its run
   * overlay. Returns null when an id is supplied but no matching node exists.
   */
  projectNode(
    nodeOrId: Node | string,
    snapshot: CodeGraphSnapshot = this.getSnapshot()
  ): FrozenSemanticObject | null {
    const node = typeof nodeOrId === 'string' ? this.getNode(nodeOrId) : nodeOrId;
    if (!node) return null;
    const cache = this.projectionCache(snapshot.revision);
    return this.projectNodePayload(node, snapshot, {
      file: this.projectionFile(node.filePath, cache),
      fileSemantic: this.projectionFileSemanticInfo(node.filePath, cache),
      source: this.projectionSource(node.filePath, cache),
      hasOverrideRelation: this.projectionOverrideIds(node.filePath, cache).has(node.id),
    });
  }

  /**
   * Force-retain projection source text for `filePaths` (graph paths) on
   * `revision`, bypassing the byte budget and per-entry cap until unpinned.
   * Mutation audits pin their changed files before warming the before
   * revision so the before projection cannot re-read post-edit source.
   * Callers must unpin when the phase ends; revision eviction also drops pins.
   */
  pinProjectionSources(revision: string, filePaths: readonly string[]): void {
    if (filePaths.length === 0) return;
    const pinned = this.projectionSourcePins.get(revision) ?? new Set<string>();
    for (const filePath of filePaths) pinned.add(filePath);
    this.projectionSourcePins.set(revision, pinned);
  }

  /** Release a {@link pinProjectionSources} pin set for this revision. */
  unpinProjectionSources(revision: string, filePaths: readonly string[]): void {
    const pinned = this.projectionSourcePins.get(revision);
    if (!pinned) return;
    for (const filePath of filePaths) pinned.delete(filePath);
    if (pinned.size === 0) this.projectionSourcePins.delete(revision);
  }

  private projectionCache(revision: string): ProjectionRevisionCache {
    const cached = this.projectionCaches.get(revision);
    if (cached) {
      this.projectionCaches.delete(revision);
      this.projectionCaches.set(revision, cached);
      return cached;
    }
    const created: ProjectionRevisionCache = {
      revision,
      files: new Map(),
      semantics: new Map(),
      sources: new Map(),
      overrides: new Map(),
      sourceBytes: 0,
    };
    this.projectionCaches.set(revision, created);
    // Before/after audit phases span two revisions; capping at two by default
    // bounds retained source text while still keeping active before/after warm.
    const maxRevisions = resolveProjectionCacheRevisions(process.env.CODEGRAPH_PROJECTION_CACHE_REVISIONS);
    while (this.projectionCaches.size > maxRevisions) {
      const oldest = this.projectionCaches.keys().next().value;
      if (oldest === undefined) break;
      this.projectionCaches.delete(oldest);
      // Bounded pin lifecycle: a revision leaving the cache drops its pins.
      this.projectionSourcePins.delete(oldest);
    }
    return created;
  }

  private projectionFile(filePath: string, cache: ProjectionRevisionCache): FileRecord | null {
    const cached = cache.files.get(filePath);
    if (cached !== undefined) return cached;
    const file = this.getFile(filePath);
    cache.files.set(filePath, file);
    return file;
  }

  private projectionFileSemanticInfo(filePath: string, cache: ProjectionRevisionCache): FileSemanticInfo {
    const cached = cache.semantics.get(filePath);
    if (cached) return cached;
    const semantic = this.getFileSemanticInfo(filePath);
    cache.semantics.set(filePath, semantic);
    return semantic;
  }

  private projectionSource(filePath: string, cache: ProjectionRevisionCache): string | undefined {
    if (cache.sources.has(filePath)) return cache.sources.get(filePath);
    const source = this.batchReadSources([filePath]).get(filePath);
    // An unreadable source is free to retain and caches like a read miss, so a
    // repeated projection does not re-read it.
    if (source === undefined) {
      cache.sources.set(filePath, undefined);
      return undefined;
    }
    // Retention is budgeted; the CURRENT projection always sees the live
    // source. An entry over the per-file cap or over the remaining budget is
    // returned without being retained (no result change, bounded memory).
    // Pinned files (mutation-audit warm set) bypass both caps: their before
    // projection runs after the edit rewrote source on disk, so dropping the
    // retained pre-edit text would silently read post-edit content.
    const bytes = source.length;
    const pinned = this.projectionSourcePins.get(cache.revision)?.has(filePath) === true;
    if (
      pinned ||
      (bytes <= this.projectionSourceEntryBytes &&
        cache.sourceBytes + bytes <= this.projectionSourceBudget)
    ) {
      cache.sources.set(filePath, source);
      cache.sourceBytes += bytes;
    }
    return source;
  }

  /** One override-edge read for the whole file instead of one per node. */
  private projectionOverrideIds(filePath: string, cache: ProjectionRevisionCache): ReadonlySet<string> {
    const cached = cache.overrides.get(filePath);
    if (cached) return cached;
    const graphPath = this.toGraphPath(filePath);
    const nodes = this.batchNodesInFiles([graphPath]).get(graphPath) ?? [];
    const overrides = this.overrideSourceIds(nodes.map((node) => node.id));
    cache.overrides.set(filePath, overrides);
    return overrides;
  }


  private projectNodePayload(
    node: Node,
    snapshot: CodeGraphSnapshot,
    input: {
      file: FileRecord | null;
      fileSemantic: FileSemanticInfo;
      source: string | undefined;
      hasOverrideRelation: boolean;
    },
  ): FrozenSemanticObject {
    const languageSignals = projectLanguageAwareSignals(node, input.source, {
      hasOverrideRelation: input.hasOverrideRelation,
    });
    return {
      schemaVersion: 1,
      objectType: 'node',
      source: {
        system: 'codegraph',
        codegraphVersion: snapshot.codegraphVersion,
        graphRevision: snapshot.revision,
        schemaVersion: snapshot.schemaVersion,
        codegraphId: node.id,
      },
      payload: {
        kind: node.kind,
        name: node.name,
        qualifiedName: node.qualifiedName,
        filePath: node.filePath,
        language: node.language,
        range: {
          startLine: node.startLine,
          endLine: node.endLine,
          startColumn: node.startColumn,
          endColumn: node.endColumn,
        },
        semantic: nodeSemanticInfo(node),
        languageSignals,
        fileSemantic: input.fileSemantic,
        fileRole: input.fileSemantic.role,
        signature: node.signature,
        visibility: node.visibility,
        isExported: node.isExported,
        isAsync: node.isAsync,
        isStatic: node.isStatic,
        isAbstract: node.isAbstract,
        decorators: node.decorators,
        typeParameters: node.typeParameters,
        fileContentHash: input.file?.contentHash,
      },
    };
  }

  private batchNodesInFiles(filePaths: readonly string[]): Map<string, Node[]> {
    const nodesByFile = new Map<string, Node[]>();
    if (filePaths.length === 0) return nodesByFile;
    const native = this.ctxBatch((ctx) => ctx.getNodesInFiles([...filePaths]));
    if (native) {
      filePaths.forEach((filePath, index) => nodesByFile.set(filePath, native[index] ?? []));
      return nodesByFile;
    }
    for (const filePath of filePaths) nodesByFile.set(filePath, this.queries.getNodesByFile(filePath));
    return nodesByFile;
  }

  private batchReadSources(filePaths: readonly string[]): Map<string, string | undefined> {
    const sources = new Map<string, string | undefined>();
    if (filePaths.length === 0) return sources;
    const native = this.ctxBatch((ctx) => ctx.readFiles([...filePaths]));
    if (native) {
      filePaths.forEach((filePath, index) => sources.set(filePath, native[index] ?? undefined));
      return sources;
    }
    for (const filePath of filePaths) sources.set(filePath, this.readSourceFile(filePath));
    return sources;
  }

  /** Native ctx batch read; wire/handle faults disable the bridge like the resolver. */
  private ctxBatch<T>(fn: (ctx: CtxBridge) => T): T | null {
    const ctx = this.resolver.getCtxBridge();
    if (!ctx?.live()) return null;
    try {
      return fn(ctx);
    } catch (error) {
      if (isCtxWireError(error)) ctx.disable(error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  /** One edge read for every projected node instead of one per node. */
  private overrideSourceIds(nodeIds: readonly string[]): Set<string> {
    if (nodeIds.length === 0) return new Set();
    const rows = this.db.getDb()
      .prepare("SELECT DISTINCT source FROM edges WHERE kind = 'overrides' AND source IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(nodeIds)) as Array<{ source: string }>;
    return new Set(rows.map((row) => row.source));
  }

  /**
   * Return CodeGraph-owned semantic role information for a node.
   */
  getNodeSemanticInfo(nodeOrId: Node | string): NodeSemanticInfo | null {
    const node = typeof nodeOrId === 'string' ? this.getNode(nodeOrId) : nodeOrId;
    return node ? nodeSemanticInfo(node) : null;
  }

  /**
   * Return CodeGraph-owned file role information for a file.
   */
  getFileSemanticInfo(filePath: string): FileSemanticInfo {
    const graphPath = this.toGraphPath(filePath);
    const file = this.queries.getFileByPath(graphPath);
    const stored = this.queries.getFileSemanticByPath(graphPath);
    if (file && stored && stored.contentHash === file.contentHash && stored.semantic.classifierVersion === fileClassifierVersion()) {
      return stored.semantic;
    }
    return this.refreshFileSemanticInfo(graphPath) ?? this.computeFileSemanticInfo(graphPath);
  }

  /**
   * Diff two frozen node semantic projections.
   */
  diffNodeSemantics(before?: FrozenSemanticObject | null, after?: FrozenSemanticObject | null): NodeSemanticDiff {
    return diffNodeSemantics(before, after);
  }

  /**
   * Diff language-aware node signals using frozen projections and optional hunk ranges.
   */
  diffNodeLanguageSignals(input: LanguageAwareSignalDiffInput): LanguageAwareSignal[] {
    return diffNodeLanguageSignals(input);
  }

  /**
   * Diff file-level semantic signals such as import/export statement changes.
   */
  diffFileSemantics(input: FileSemanticDiffInput): FileSemanticSignal[] {
    return diffFileSemantics(input);
  }

  /**
   * Diff two frozen relation snapshots.
   */
  diffRelations(
    beforeRelations: readonly FrozenRelation[] = [],
    afterRelations: readonly FrozenRelation[] = []
  ): RelationDeltaEvidence {
    return diffRelations(beforeRelations, afterRelations);
  }


  diffCodePlanRelations(
    beforeRelations: readonly FrozenCodePlanRelation[] = [],
    afterRelations: readonly FrozenCodePlanRelation[] = []
  ): CodePlanRelationDeltaEvidence {
    return diffCodePlanRelations(beforeRelations, afterRelations);
  }

  /**
   * Active SQLite backend for this project's connection (`node-sqlite` or
   * `bun-sqlite`). Surfaced via `chimera status` and the `codegraph_status`
   * MCP tool alongside the effective journal mode.
   */
  getBackend(): import('./db').SqliteBackend {
    return this.db.getBackend();
  }

  /**
   * (R3a-3) The native store bridge attached to this instance's QueryBuilder,
   * or null when the write path is the TS arm (readOnly/crossProject open,
   * CODEGRAPH_STORE=0 kill switch, missing/unverified module). Introspection
   * for wiring tests and status surfaces.
   */
  getStoreBridge(): StoreBridge | null {
    return this.queries.getStoreBridge();
  }

  /**
   * The journal mode actually in effect ('wal', 'delete', …). 'wal' means
   * readers never block on a concurrent writer; anything else means they can,
   * which is the precondition for the "database is locked" failures in issue
   * #238. Surfaced via `chimera status` and the `codegraph_status` MCP tool.
   */
  getJournalMode(): string {
    return this.db.getJournalMode();
  }

  // ===========================================================================
  // Node Operations
  // ===========================================================================

  /**
   * Get a node by ID
   */
  getNode(id: string): Node | null {
    return this.queries.getNodeById(id);
  }

  /**
   * Get all nodes in a file
   */
  getNodesInFile(filePath: string): Node[] {
    return this.queries.getNodesByFile(filePath);
  }

  /**
   * Get nodes whose source span intersects the supplied file range.
   *
   * This is the public range-to-symbol ABI used by embedding runtimes to map
   * diffs, diagnostics, and editor selections onto semantic objects.
   */
  getNodesIntersectingRange(
    filePath: string,
    range: SourceRange,
    options: RangeQueryOptions = {}
  ): Node[] {
    const normalized = normalizeSourceRange(range);
    const kinds = options.kinds ? new Set(options.kinds) : null;
    let nodes = this.queries.getNodesByFile(filePath)
      .filter((node) => (!kinds || kinds.has(node.kind)) && nodeIntersectsRange(node, normalized))
      .sort((a, b) => {
        const byStart = comparePosition(a.startLine, a.startColumn, b.startLine, b.startColumn);
        if (byStart !== 0) return byStart;
        return nodeSpanSize(a) - nodeSpanSize(b);
      });

    if (options.smallestOnly && nodes.length > 0) {
      const smallest = Math.min(...nodes.map(nodeSpanSize));
      nodes = nodes.filter((node) => nodeSpanSize(node) === smallest);
    }

    return nodes;
  }

  /**
   * Get all nodes of a specific kind
   */
  getNodesByKind(kind: Node['kind']): Node[] {
    return this.queries.getNodesByKind(kind);
  }

  /**
   * Get ALL nodes with an exact name (direct index lookup, not FTS-ranked/capped).
   * Used to enumerate every overload of a heavily-overloaded name so the specific
   * definition the caller wants is never dropped below a search cut.
   */
  getNodesByName(name: string): Node[] {
    return this.queries.getNodesByName(name);
  }

  /**
   * Search nodes by text
   */
  searchNodes(query: string, options?: SearchOptions): SearchResult[] {
    return this.queries.searchNodes(query, options);
  }

  /** Lexical evidence for an empty explore result; does not alter retrieval. */
  getExploreMissDiagnostics(query: string) {
    return this.queries.getExploreMissDiagnostics(query);
  }

  /**
   * Search nodes by text, additionally returning per-term FTS hit counts
   * and the candidate-pool size before the final limit slice.
   */
  searchNodesDetailed(query: string, options?: SearchOptions) {
    return this.queries.searchNodesDetailed(query, options);
  }

  /**
   * Find the project's "primary route file" — the file with the densest
   * concentration of framework-emitted `route` nodes (≥3 routes, ≥30%
   * of all non-test routes). Used to inline the routing config in
   * `codegraph_explore` responses on small realworld template repos
   * (rails-realworld, laravel-realworld, drupal-admintoolbar, …) where
   * Glob+Read of `routes.rb`/`urls.py`/etc. otherwise beats codegraph.
   */
  getTopRouteFile(): { filePath: string; routeCount: number; totalRoutes: number } | null {
    return this.queries.getTopRouteFile();
  }

  /**
   * Build a URL → handler routing manifest from the index. Each entry
   * pairs a route node (URL + method) with its handler function/method
   * via the `references` edge that framework resolvers emit. Returns
   * null when fewer than 3 valid (non-test) routes exist.
   */
  getRoutingManifest(limit?: number): {
    entries: Array<{ url: string; handler: string; handlerFile: string; handlerLine: number; handlerKind: string }>;
    topHandlerFile: string | null;
    topHandlerFileCount: number;
    totalRoutes: number;
  } | null {
    return this.queries.getRoutingManifest(limit);
  }

  // ===========================================================================
  // Edge Operations
  // ===========================================================================

  /**
   * Get outgoing edges from a node.
   *
   * `kinds` and `provenance` let embedded consumers ask for the precise
   * relation evidence they need instead of post-filtering broad graph output.
   */
  getOutgoingEdges(nodeId: string, kinds?: Edge['kind'][], provenance?: Edge['provenance']): Edge[] {
    return this.queries.getOutgoingEdges(nodeId, kinds, provenance);
  }

  /**
   * Get incoming edges to a node.
   */
  getIncomingEdges(nodeId: string, kinds?: Edge['kind'][], provenance?: Edge['provenance']): Edge[] {
    return this.queries.getIncomingEdges(nodeId, kinds, provenance);
  }

  /**
   * Get canonical outgoing relation evidence from a node.
   */
  getOutgoingRelations(nodeId: string, options: RelationQueryOptions = {}): RelationEvidence[] {
    const focal = this.getNode(nodeId);
    if (!focal) return [];
    return this.projectRelations(focal, 'outgoing', this.queries.getOutgoingEdges(nodeId, options.edgeKinds, options.provenance), options.relations);
  }

  /**
   * Get canonical incoming relation evidence to a node.
   */
  getIncomingRelations(nodeId: string, options: RelationQueryOptions = {}): RelationEvidence[] {
    const focal = this.getNode(nodeId);
    if (!focal) return [];
    return this.projectRelations(focal, 'incoming', this.queries.getIncomingEdges(nodeId, options.edgeKinds, options.provenance), options.relations);
  }

  getOutgoingCodePlanRelations(nodeId: string, options: CodePlanRelationQueryOptions = {}): CodePlanRelationEvidence[] {
    const focal = this.getNode(nodeId);
    if (!focal) return [];
    return this.projectCodePlanRelations(focal, 'outgoing', this.queries.getOutgoingEdges(nodeId, options.edgeKinds, options.provenance), options.relations);
  }

  getIncomingCodePlanRelations(nodeId: string, options: CodePlanRelationQueryOptions = {}): CodePlanRelationEvidence[] {
    const focal = this.getNode(nodeId);
    if (!focal) return [];
    return this.projectCodePlanRelations(focal, 'incoming', this.queries.getIncomingEdges(nodeId, options.edgeKinds, options.provenance), options.relations);
  }

  /**
   * Freeze incoming/outgoing relation evidence for a node at a graph snapshot.
   * This gives consumers D/D' relation evidence without copying relation
   * taxonomy or edge-quality semantics outside CodeGraph.
   */
  projectIncidentRelations(
    nodeOrId: Node | FrozenSemanticObject | string,
    snapshot: CodeGraphSnapshot = this.getSnapshot(),
    options: RelationProjectionOptions = {}
  ): FrozenRelation[] {
    const node = typeof nodeOrId === 'string'
      ? this.getNode(nodeOrId)
      : 'objectType' in nodeOrId
        ? this.getNode(nodeOrId.source.codegraphId)
        : nodeOrId;
    if (!node) return [];

    const directions = new Set(options.directions ?? ['incoming', 'outgoing']);
    const relationOptions: RelationQueryOptions = {
      relations: options.relations,
      edgeKinds: options.edgeKinds,
      provenance: options.provenance,
    };

    return [
      ...(directions.has('incoming') ? this.getIncomingRelations(node.id, relationOptions) : []),
      ...(directions.has('outgoing') ? this.getOutgoingRelations(node.id, relationOptions) : []),
    ].map((relation) => freezeRelationEvidence(relation, node, snapshot));
  }


  projectIncidentCodePlanRelations(
    nodeOrId: Node | FrozenSemanticObject | string,
    snapshot: CodeGraphSnapshot = this.getSnapshot(),
    options: CodePlanRelationProjectionOptions = {}
  ): FrozenCodePlanRelation[] {
    const node = typeof nodeOrId === 'string'
      ? this.getNode(nodeOrId)
      : 'objectType' in nodeOrId
        ? this.getNode(nodeOrId.source.codegraphId)
        : nodeOrId;
    if (!node) return [];

    const directions = new Set(options.directions ?? ['incoming', 'outgoing']);
    const relationOptions: CodePlanRelationQueryOptions = {
      relations: options.relations,
      edgeKinds: options.edgeKinds,
      provenance: options.provenance,
    };

    return [
      ...(directions.has('incoming') ? this.getIncomingCodePlanRelations(node.id, relationOptions) : []),
      ...(directions.has('outgoing') ? this.getOutgoingCodePlanRelations(node.id, relationOptions) : []),
    ].map((relation) => freezeCodePlanRelationEvidence(relation, node, snapshot, options.graphSide ?? 'after'));
  }

  private projectRelations(
    focal: Node,
    direction: 'incoming' | 'outgoing',
    edges: Edge[],
    relations?: RelationKind[]
  ): RelationEvidence[] {
    const relationFilter = relations ? new Set(relations) : null;
    const otherNodes = this.queries.getNodesByIds(edges.map((edge) => direction === 'incoming' ? edge.source : edge.target));

    return edges.flatMap((edge) => {
      const relation = relationForEdge(edge.kind, direction);
      if (relationFilter && !relationFilter.has(relation)) return [];
      const otherNode = otherNodes.get(direction === 'incoming' ? edge.source : edge.target);
      if (!otherNode) return [];
      return [{
        relation,
        direction,
        edgeKind: edge.kind,
        edge,
        otherNode,
        sourceNode: direction === 'incoming' ? otherNode : focal,
        targetNode: direction === 'incoming' ? focal : otherNode,
        provenance: edge.provenance,
        quality: relationQuality(edge),
      }];
    });
  }

  private projectCodePlanRelations(
    focal: Node,
    direction: 'incoming' | 'outgoing',
    edges: Edge[],
    relations?: CodePlanRelationKind[]
  ): CodePlanRelationEvidence[] {
    const relationFilter = relations ? new Set(relations) : null;
    const otherNodes = this.queries.getNodesByIds(edges.map((edge) => direction === 'incoming' ? edge.source : edge.target));

    return edges.flatMap((edge) => {
      const otherNode = otherNodes.get(direction === 'incoming' ? edge.source : edge.target);
      if (!otherNode) return [];
      const sourceNode = direction === 'incoming' ? otherNode : focal;
      const targetNode = direction === 'incoming' ? focal : otherNode;
      const relation = codePlanRelationForEdge(edge.kind, direction, sourceNode, targetNode);
      if (!relation || (relationFilter && !relationFilter.has(relation))) return [];
      return [{
        relation,
        direction,
        edgeKind: edge.kind,
        edge,
        otherNode,
        sourceNode,
        targetNode,
        provenance: edge.provenance,
        quality: relationQuality(edge),
      }];
    });
  }

  // ===========================================================================
  // File Operations
  // ===========================================================================

  /**
   * Get a file record by path
   */
  getFile(filePath: string): FileRecord | null {
    return this.queries.getFileByPath(filePath);
  }

  /**
   * Get all tracked files
   */
  getFiles(): FileRecord[] {
    return this.queries.getAllFiles();
  }

  // ===========================================================================
  // Graph Query Methods
  // ===========================================================================

  /**
   * Get the context for a node (ancestors, children, references)
   *
   * Returns comprehensive context about a node including its containment
   * hierarchy, children, incoming/outgoing references, type information,
   * and relevant imports.
   *
   * @param nodeId - ID of the focal node
   * @returns Context object with all related information
   */
  getContext(nodeId: string): Context {
    return this.graphManager.getContext(nodeId);
  }

  /**
   * Traverse the graph from a starting node
   *
   * Uses breadth-first search by default. Supports filtering by edge types,
   * node types, and traversal direction.
   *
   * @param startId - Starting node ID
   * @param options - Traversal options
   * @returns Subgraph containing traversed nodes and edges
   */
  traverse(startId: string, options?: TraversalOptions): Subgraph {
    return this.traverser.traverseBFS(startId, options);
  }

  /**
   * Get the call graph for a function
   *
   * Returns both callers (functions that call this function) and
   * callees (functions called by this function) up to the specified depth.
   *
   * @param nodeId - ID of the function/method node
   * @param depth - Maximum depth in each direction (default: 2)
   * @returns Subgraph containing the call graph
   */
  getCallGraph(nodeId: string, depth: number = 2): Subgraph {
    return this.traverser.getCallGraph(nodeId, depth);
  }

  /**
   * Get the type hierarchy for a class/interface
   *
   * Returns both ancestors (types this extends/implements) and
   * descendants (types that extend/implement this).
   *
   * @param nodeId - ID of the class/interface node
   * @returns Subgraph containing the type hierarchy
   */
  getTypeHierarchy(nodeId: string): Subgraph {
    return this.traverser.getTypeHierarchy(nodeId);
  }

  /**
   * Find all usages of a symbol
   *
   * Returns all nodes that reference the specified symbol through
   * any edge type (calls, references, type_of, etc.).
   *
   * @param nodeId - ID of the symbol node
   * @returns Array of nodes and edges that reference this symbol
   */
  findUsages(nodeId: string): Array<{ node: Node; edge: Edge }> {
    return this.traverser.findUsages(nodeId);
  }

  /**
   * Get callers of a function/method
   *
   * @param nodeId - ID of the function/method node
   * @param maxDepth - Maximum depth to traverse (default: 1)
   * @returns Array of nodes that call this function
   */
  getCallers(nodeId: string, maxDepth: number = 1): Array<{ node: Node; edge: Edge }> {
    return this.traverser.getCallers(nodeId, maxDepth);
  }

  /**
   * Get callees of a function/method
   *
   * @param nodeId - ID of the function/method node
   * @param maxDepth - Maximum depth to traverse (default: 1)
   * @returns Array of nodes called by this function
   */
  getCallees(nodeId: string, maxDepth: number = 1): Array<{ node: Node; edge: Edge }> {
    return this.traverser.getCallees(nodeId, maxDepth);
  }

  /**
   * Calculate the impact radius of a node
   *
   * Returns all nodes that could be affected by changes to this node.
   *
   * @param nodeId - ID of the node
   * @param maxDepth - Maximum depth to traverse (default: 3)
   * @returns Subgraph containing potentially impacted nodes
   */
  getImpactRadius(nodeId: string, maxDepth: number = 3): Subgraph {
    return this.traverser.getImpactRadius(nodeId, maxDepth);
  }

  /**
   * Find the shortest path between two nodes
   *
   * @param fromId - Starting node ID
   * @param toId - Target node ID
   * @param edgeKinds - Edge types to consider (all if empty)
   * @returns Array of nodes and edges forming the path, or null if no path exists
   */
  findPath(
    fromId: string,
    toId: string,
    edgeKinds?: Edge['kind'][]
  ): Array<{ node: Node; edge: Edge | null }> | null {
    return this.traverser.findPath(fromId, toId, edgeKinds);
  }

  /**
   * Get ancestors of a node in the containment hierarchy
   *
   * @param nodeId - ID of the node
   * @returns Array of ancestor nodes from immediate parent to root
   */
  getAncestors(nodeId: string): Node[] {
    return this.traverser.getAncestors(nodeId);
  }

  /**
   * Get immediate children of a node
   *
   * @param nodeId - ID of the node
   * @returns Array of child nodes
   */
  getChildren(nodeId: string): Node[] {
    return this.traverser.getChildren(nodeId);
  }

  getDependencyFilePaths(filePath: string): string[] {
    return this.graphManager.getDependencyFilePaths(filePath);
  }

  /**
   * Get dependencies of a file
   *
   * @param filePath - Path to the file
   * @returns Array of file paths this file depends on
   */
  getFileDependencies(filePath: string): string[] {
    return this.getDependencyFilePaths(filePath);
  }

  getDependentFilePaths(filePath: string): string[] {
    return this.graphManager.getDependentFilePaths(filePath);
  }

  /**
   * Get dependents of a file
   *
   * @param filePath - Path to the file
   * @returns Array of file paths that depend on this file
   */
  getFileDependents(filePath: string): string[] {
    return this.getDependentFilePaths(filePath);
  }

  /**
   * Find circular dependencies in the codebase
   *
   * @returns Array of cycles, each cycle is an array of file paths
   */
  findCircularDependencies(): string[][] {
    return this.graphManager.findCircularDependencies();
  }

  /**
   * Find dead code (unreferenced symbols)
   *
   * @param kinds - Node kinds to check (default: functions, methods, classes)
   * @returns Array of unreferenced nodes
   */
  findDeadCode(kinds?: Node['kind'][]): Node[] {
    return this.graphManager.findDeadCode(kinds);
  }

  /**
   * Get complexity metrics for a node
   *
   * @param nodeId - ID of the node
   * @returns Object containing various complexity metrics
   */
  getNodeMetrics(nodeId: string): {
    incomingEdgeCount: number;
    outgoingEdgeCount: number;
    callCount: number;
    callerCount: number;
    childCount: number;
    depth: number;
  } {
    return this.graphManager.getNodeMetrics(nodeId);
  }

  // ===========================================================================
  // Context Building
  // ===========================================================================

  /**
   * Get the source code for a node
   *
   * Reads the file and extracts the code between startLine and endLine.
   *
   * @param nodeId - ID of the node
   * @returns Code string or null if not found
   */
  async getCode(nodeId: string): Promise<string | null> {
    return this.contextBuilder.getCode(nodeId);
  }

  /**
   * Find relevant subgraph for a query
   *
   * Combines semantic search with graph traversal to find the most
   * relevant nodes and their relationships for a given query.
   *
   * @param query - Natural language query describing the task
   * @param options - Search and traversal options
   * @returns Subgraph of relevant nodes and edges
   */
  async findRelevantContext(
    query: string,
    options?: FindRelevantContextOptions
  ): Promise<Subgraph> {
    return this.contextBuilder.findRelevantContext(query, options);
  }

  /**
   * Build context for a task
   *
   * Creates comprehensive context by:
   * 1. Running FTS search to find entry points
   * 2. Expanding the graph around entry points
   * 3. Extracting code blocks for key nodes
   * 4. Formatting output for Claude
   *
   * @param input - Task description (string or {title, description})
   * @param options - Build options (maxNodes, includeCode, format, etc.)
   * @returns TaskContext object or formatted string (markdown/JSON)
   */
  async buildContext(
    input: TaskInput,
    options?: BuildContextOptions
  ): Promise<TaskContext | string> {
    return this.contextBuilder.buildContext(input, options);
  }

  // ===========================================================================
  // Database Management
  // ===========================================================================

  /**
   * Optimize the database (vacuum and analyze)
   */
  optimize(): void {
    this.db.optimize();
  }

  /**
   * Clear all data from the graph
   */
  clear(): void {
    this.queries.clear();
  }

  /**
   * Alias for close() for backwards compatibility.
   * @deprecated Use close() instead
   */
  destroy(): Promise<void> {
    return this.close();
  }

  /**
   * Completely remove CodeGraph from the project.
   * This closes the database and deletes the .CodeGraph directory.
   *
   * WARNING: This permanently deletes all CodeGraph data for the project.
   */
  async uninitialize(): Promise<void> {
    await this.close();
    removeDirectory(this.projectRoot);
  }
}

export { CodeGraph as ChimeraGraph };
export const chimeraVersion = codegraphVersion;

// Default export preserves the existing CodeGraph public API during the
// repository/package migration. New code can import ChimeraGraph.
export default CodeGraph;
