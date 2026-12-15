#!/usr/bin/env node
/**
 * Chimera CLI
 *
 * Command-line interface for Chimera semantic code intelligence.
 *
 * Usage:
 *   chimera                    Run interactive installer (when no args)
 *   chimera install            Run interactive installer
 *   chimera uninstall          Remove Chimera from your agents
 *   chimera graph init [path]   Initialize Chimera graph data in a project
 *   chimera graph uninit [path] Remove Chimera graph data from a project
 *   chimera graph index [path]  Index all files in the project
 *   chimera graph sync [path]   Sync changes since last index
 *   chimera graph migrate-data [path]  Migrate legacy .codegraph data to .chimera
 *   chimera status [path]      Show index status
 *   chimera query <search>     Search for symbols
 *   chimera files [options]    Show project file structure
 *   chimera context <task>     Build context for a task
 *   chimera callers <symbol>   Find what calls a function/method
 *   chimera callees <symbol>   Find what a function/method calls
 *   chimera impact <symbol>    Analyze what code is affected by changing a symbol
 *   chimera affected [files]   Find test files affected by changes
 *   chimera compact-evidence   Compact verified committed Chimera evidence
 */

import { Command } from 'commander';
import * as path from 'path';
import * as fs from 'fs';
import { execFileSync } from 'child_process';
import '../env';
import { getCodeGraphDir, getGraphDataRootInfo, isInitialized, hasSchemalessDb, hasForeignDbFile, migrateLegacyGraphData, readIndexJob, unsafeIndexRootReason, CHIMERA_DIR, WSL_CHIMERA_DIR } from '../directory';
import { detectWorktreeIndexMismatch, worktreeMismatchWarning } from '../sync/worktree';
import { createShimmerProgress } from '../ui/shimmer-progress';
import { getGlyphs } from '../ui/glyphs';

import { buildNode25BlockBanner, buildNodeTooOldBanner, MIN_NODE_MAJOR } from './node-version-check';
import { relaunchWithWasmRuntimeFlagsIfNeeded } from '../extraction/wasm-runtime-flags';
import { isBunRuntime } from '../runtime';

// Lazy-load heavy modules (graph runtime, runInstaller) to keep CLI startup fast.
async function loadCodeGraph(): Promise<typeof import('../index')> {
  try {
    return await import('../index');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`\x1b[31m${getGlyphs().err}\x1b[0m Failed to load Chimera modules.`);
    console.error(`\n  Node: ${process.version}  Platform: ${process.platform} ${process.arch}`);
    console.error(`\n  Error: ${msg}`);
    console.error('\n  Try reinstalling with: npm install -g @coding-chimera/chimera\n');
    process.exit(1);
  }
}

// Dynamic import helper — tsc compiles import() to require() in CJS mode,
// which fails for ESM-only packages. This bypasses the transformation.
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const importESM = new Function('specifier', 'return import(specifier)') as
  (specifier: string) => Promise<typeof import('@clack/prompts')>;

declare const CHIMERA_BUNDLED_RUNTIME: boolean | undefined;

async function loadClackPrompts(): Promise<typeof import('@clack/prompts')> {
  if (typeof CHIMERA_BUNDLED_RUNTIME !== 'undefined' && CHIMERA_BUNDLED_RUNTIME) {
    return import('@clack/prompts');
  }

  return importESM('@clack/prompts');
}

// Block Chimera on Node.js 25.x — V8's turboshaft WASM JIT has a Zone
// allocator bug that reliably crashes when compiling tree-sitter
// grammars (see #54, #81, #140). The previous behaviour was a soft
// console.warn that scrolls off-screen before the OOM crash 30 seconds
// later, leading to a steady stream of "what is this OOM" reports.
// Hard-exit before any WASM work; allow override via env var for users
// who patched V8 themselves or want to test a future fix.
// Read-only/recovery commands that never compile grammars bypass the hard
// exit with a short warning instead (see isGuardExemptSubcommand below).
let prepared = false;

function unsafeNodeOverrideEnabled(): boolean {
  return process.env.CHIMERA_ALLOW_UNSAFE_NODE === '1' || process.env.CODEGRAPH_ALLOW_UNSAFE_NODE === '1';
}

// Commands the Node version guard never needs to block: they don't load
// tree-sitter grammars (only the WASM runtime bootstrap, after the relaunch
// below applies --liftoff-only) or any graph runtime at all.
const GUARD_EXEMPT_COMMANDS = new Set<string>(['unlock', 'status', 'help', 'version']);
const GUARD_EXEMPT_OPTIONS = new Set<string>(['--help', '-h', '--version', '-V']);

/**
 * Parse the Node major from a `process.versions.node` string like "26.3.0".
 */
export function parseNodeMajor(nodeVersion: string): number {
  return parseInt(nodeVersion.split('.')[0] ?? '0', 10);
}

export type NodeGuardLevel = 'ok' | 'unsupported-major' | 'too-old';

/**
 * Classify a Node version against the hard-block boundary (25+; see the
 * banner comment above) and the supported floor ({@link MIN_NODE_MAJOR}).
 */
export function classifyNodeGuardLevel(nodeVersion: string, minNodeMajor: number = MIN_NODE_MAJOR): NodeGuardLevel {
  const nodeMajor = parseNodeMajor(nodeVersion);
  if (nodeMajor >= 25) return 'unsupported-major';
  if (nodeMajor < minNodeMajor) return 'too-old';
  return 'ok';
}

/**
 * True when argv's first token is a guard-exempt command. Exempt set:
 * `unlock` (pure filesystem: isInitialized + lockfile removal), `status`
 * (read-only status readout), and plain help/version output - none of these
 * compile tree-sitter grammars.
 */
export function isGuardExemptSubcommand(argv: readonly string[]): boolean {
  const first = argv[0];
  if (first === undefined) return false;
  if (first.startsWith('-')) return GUARD_EXEMPT_OPTIONS.has(first);
  return GUARD_EXEMPT_COMMANDS.has(first);
}

/**
 * One-line warning shown instead of the hard block for exempt commands.
 * Keeps the CHIMERA_ALLOW_UNSAFE_NODE=1 escape hatch visible so users know
 * how to force-enable the remaining commands.
 */
export function buildGuardExemptWarning(nodeVersion: string, nodeMajor: number, command: string): string {
  const problem = nodeMajor >= 25
    ? `Unsupported Node.js version ${nodeVersion} (25+; tree-sitter WASM compile can crash)`
    : `Node.js ${nodeMajor} is below the supported floor (${MIN_NODE_MAJOR}+)`;
  return `[Chimera] ${problem} - "${command}" is read-only/recovery and does not compile tree-sitter grammars, so it is allowed. Other commands require CHIMERA_ALLOW_UNSAFE_NODE=1 to force-enable on this Node.`;
}

function prepareRuntime(argv: readonly string[]): void {
  if (prepared) return;
  prepared = true;

  // Bun publishes its Node-API compatibility target in `process.versions.node`
  // (e.g. "26.3.0" on Bun 1.4) while embedding its own V8 build, so the version
  // strings below describe a runtime we are not running on: the guard blocks a
  // Node 25.x V8 turboshaft Zone crash that Bun does not share, and would
  // hard-block every Bun `chimera graph` command. Skip the classification, and
  // the exempt-command warning with it, under Bun. The Node path is unchanged.
  if (!isBunRuntime()) {
    const nodeVersion = process.versions.node;
    const nodeMajor = parseNodeMajor(nodeVersion);
    const guardLevel = classifyNodeGuardLevel(nodeVersion);

    if (guardLevel !== 'ok') {
      if (isGuardExemptSubcommand(argv)) {
        process.stderr.write(buildGuardExemptWarning(nodeVersion, nodeMajor, argv[0] ?? '') + '\n');
      } else {
        const banner = guardLevel === 'too-old'
          ? buildNodeTooOldBanner(nodeVersion)
          : buildNode25BlockBanner(nodeVersion);
        process.stderr.write(banner + '\n');
        if (!unsafeNodeOverrideEnabled()) {
          process.exit(1);
        }
        // Override active - banner shown for visibility, continuing.
      }
    }
  }

  // Re-exec with V8's `--liftoff-only` if it isn't already set, so tree-sitter's
  // large WASM grammars never hit the turboshaft Zone OOM (`Fatal process out of
  // memory: Zone`) on Node >= 22. No-op under the bundled launcher, which already
  // passes the flag. Must run before any grammar (in the parse worker, which
  // inherits this process's flags) is compiled. See ../extraction/wasm-runtime-flags.
  // Kept for exempt commands too: `status` reaches TreeSitter.Parser.init() via
  // CodeGraph.open() and needs the flag as well.
  // No-ops under Bun, which neither needs the flag nor accepts this argv delivery
  // (see ../runtime.ts and ../extraction/wasm-runtime-flags).
  relaunchWithWasmRuntimeFlagsIfNeeded(import.meta.filename);

  process.on('uncaughtException', (error) => {
    console.error('[Chimera] Uncaught exception:', error);
  });

  process.on('unhandledRejection', (reason) => {
    console.error('[Chimera] Unhandled rejection:', reason);
  });
}

export type CompactEvidenceOptions = {
  dryRun?: boolean;
  vacuum?: boolean;
  activeSessionID?: string;
  retentionDays?: number;
};

export type CompactEvidenceResult = {
  projectRoot: string;
  dbPath: string;
  commit?: string;
  tree?: string;
  dryRun: boolean;
  vacuum: boolean;
  candidateEvents: number;
  compactedEvents: number;
  deletedFacts: number;
  deletedSemanticSnapshots: number;
  deletedSemanticObjects: number;
  rewrittenFactPayloads: number;
  summariesWritten: number;
  dbBytesBefore?: number;
  dbBytesAfter?: number;
};

// Composition-root injection: the `chimera graph` CLI is a leaf and must not import
// the chimera store (module-SCC cut). The `chimera` entrypoint supplies this handler.
export type CompactEvidence = (
  projectPath: string,
  options?: CompactEvidenceOptions,
) => Promise<CompactEvidenceResult>;

export type RunChimeraCliOptions = {
  defaultToInstaller?: boolean;
  programName?: string;
  compactEvidence?: CompactEvidence;
};

export async function runChimeraCli(argv = process.argv.slice(2), options: RunChimeraCliOptions = {}): Promise<void> {
  prepareRuntime(argv);

  if (argv.length === 0 && options.defaultToInstaller) {
    try {
      const { runInstaller } = await import('../installer');
      await runInstaller();
      return;
    } catch (err) {
      console.error('Installation failed:', err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  }

  await main(argv.length === 0 ? ['--help'] : argv, options.programName ?? 'chimera', options.compactEvidence);
}

async function main(argv = process.argv.slice(2), programName = 'chimera', compactEvidence?: CompactEvidence) {

const program = new Command();

// Version from package.json (executable-relative first, then the relocatable
// module path for source checkouts and unusual embedding environments).
const packageJsonPath = [
  path.join(path.dirname(process.execPath), '..', 'package.json'),
  path.join(import.meta.dirname, '..', '..', '..', 'package.json'),
].find((candidate) => fs.existsSync(candidate));
const packageJson = packageJsonPath
  ? JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'))
  : { version: '0.0.0' };

// =============================================================================
// ANSI Color Helpers (avoid chalk ESM issues)
// =============================================================================

const colors = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  gray: '\x1b[90m',
};

const chalk = {
  bold: (s: string) => `${colors.bold}${s}${colors.reset}`,
  dim: (s: string) => `${colors.dim}${s}${colors.reset}`,
  red: (s: string) => `${colors.red}${s}${colors.reset}`,
  green: (s: string) => `${colors.green}${s}${colors.reset}`,
  yellow: (s: string) => `${colors.yellow}${s}${colors.reset}`,
  blue: (s: string) => `${colors.blue}${s}${colors.reset}`,
  cyan: (s: string) => `${colors.cyan}${s}${colors.reset}`,
  white: (s: string) => `${colors.white}${s}${colors.reset}`,
  gray: (s: string) => `${colors.gray}${s}${colors.reset}`,
};

program
  .name(programName)
  .description('Semantic code intelligence and knowledge graph for any codebase')
  .version(packageJson.version);

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Resolve project path from argument or current directory
 * Walks up parent directories to find the nearest initialized Chimera graph project.
 */
function resolveProjectPath(pathArg?: string): string {
  const absolutePath = path.resolve(pathArg || process.cwd());

  // If exact path is initialized (has codegraph.db), use it
  if (isInitialized(absolutePath)) {
    return absolutePath;
  }

  // Walk up to find nearest initialized parent.
  let current = absolutePath;
  const root = path.parse(current).root;

  while (current !== root) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;

    if (isInitialized(current)) {
      return current;
    }
  }

  // Not found - return original path (will fail later with helpful error)
  return absolutePath;
}

/**
 * Parse a compact duration (30d, 12h, 2w, 90m) into days for evidence
 * retention. A bare number is interpreted as days.
 */
function parseOlderThan(value: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*([dhwm]?)$/i.exec(value.trim());
  if (!match) throw new Error(`Invalid --older-than duration: ${value} (use e.g. 30d, 12h, 2w)`);
  const amount = Number(match[1]);
  const unit = (match[2] || 'd').toLowerCase();
  if (unit === 'h') return amount / 24;
  if (unit === 'w') return amount * 7;
  if (unit === 'm') return amount / 1440;
  return amount;
}

/**
 * Format a number with commas
 */
function formatNumber(n: number): string {
  return n.toLocaleString();
}

/**
 * Format duration in milliseconds to human readable
 */
function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${ms}ms`;
  }
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(1)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}m ${remainingSeconds.toFixed(0)}s`;
}

// Shimmer progress renderer (runs in a worker thread for smooth animation)
// Imported at top of file from '../ui/shimmer-progress'

/**
 * Create a plain-text progress callback for --verbose mode.
 * No animations, no ANSI tricks — just timestamped lines to stdout.
 */
function createVerboseProgress(): (progress: { phase: string; current: number; total: number; currentFile?: string }) => void {
  let lastPhase = '';
  let lastPct = -1;
  const startTime = Date.now();

  return (progress) => {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

    if (progress.phase !== lastPhase) {
      lastPhase = progress.phase;
      lastPct = -1;
      console.log(`[${elapsed}s] Phase: ${progress.phase}`);
    }

    if (progress.total > 0) {
      const pct = Math.floor((progress.current / progress.total) * 100);
      // Log every 5% to keep output manageable
      if (pct >= lastPct + 5 || progress.current === progress.total) {
        lastPct = pct;
        console.log(`[${elapsed}s]   ${progress.current}/${progress.total} (${pct}%)${progress.currentFile ? ` ${getGlyphs().dash} ${progress.currentFile}` : ''}`);
      }
    } else if (progress.current > 0) {
      // Scanning phase (no total yet) — log periodically
      if (progress.current % 1000 === 0 || progress.current === 1) {
        console.log(`[${elapsed}s]   ${formatNumber(progress.current)} files found`);
      }
    }
  };
}

/**
 * Print success message
 */
function success(message: string): void {
  console.log(chalk.green(getGlyphs().ok) + ' ' + message);
}

/**
 * Print error message
 */
function error(message: string): void {
  console.error(chalk.red(getGlyphs().err) + ' ' + message);
}

/**
 * Print info message
 */
function info(message: string): void {
  console.log(chalk.blue(getGlyphs().info) + ' ' + message);
}

/**
 * Print warning message
 */
function warn(message: string): void {
  console.log(chalk.yellow(getGlyphs().warn) + ' ' + message);
}

type IndexResult = {
  success: boolean;
  filesIndexed: number;
  filesSkipped: number;
  filesErrored: number;
  nodesCreated: number;
  edgesCreated: number;
  errors: Array<{ message: string; filePath?: string; severity: string; code?: string }>;
  durationMs: number;
};

/**
 * Print indexing results using clack log methods
 */
function printIndexResult(clack: typeof import('@clack/prompts'), result: IndexResult, projectPath?: string): void {
  const hasErrors = result.filesErrored > 0;

  // Surface non-file-level failures (e.g. lock-acquisition failure
  // when another indexer is running) before the file-count branches.
  // Without this the CLI falls through to "No files found to index",
  // which is actively misleading — the index DID run, it just couldn't
  // get the lock.
  //
  // If success is false but no severity:'error' entry exists in
  // `result.errors` (degenerate case — shouldn't happen in practice
  // but worth guarding because the result shape is plumbed through
  // multiple call sites), fall back to a generic message rather than
  // continuing to the misleading "No files found" branch or throwing.
  if (!result.success && !hasErrors && result.filesIndexed === 0) {
    const generic = result.errors.find((e) => e.severity === 'error');
    clack.log.error(generic?.message ?? `Indexing failed ${getGlyphs().dash} no further details available`);
    return;
  }

  if (result.filesIndexed > 0) {
    if (hasErrors) {
      clack.log.success(`Indexed ${formatNumber(result.filesIndexed)} files (${formatNumber(result.filesErrored)} could not be parsed)`);
    } else {
      clack.log.success(`Indexed ${formatNumber(result.filesIndexed)} files`);
    }
    clack.log.info(`${formatNumber(result.nodesCreated)} nodes, ${formatNumber(result.edgesCreated)} edges in ${formatDuration(result.durationMs)}`);
  } else if (hasErrors) {
    clack.log.error(`Indexing failed ${getGlyphs().dash} all ${formatNumber(result.filesErrored)} files had errors`);
  } else {
    clack.log.warn('No files found to index');
  }

  if (hasErrors) {
    const errorsByCode = new Map<string, number>();
    for (const err of result.errors) {
      if (err.severity === 'error') {
        const code = err.code || 'unknown';
        errorsByCode.set(code, (errorsByCode.get(code) || 0) + 1);
      }
    }

    const codeLabels: Record<string, string> = {
      parse_error: 'files failed to parse',
      read_error: 'files could not be read',
      size_exceeded: 'files exceeded size limit',
      path_traversal: 'blocked paths',
      unsupported_language: 'unsupported language',
      parser_error: 'parser initialization failures',
    };

    const breakdown = Array.from(errorsByCode)
      .map(([code, count]) => `${formatNumber(count)} ${codeLabels[code] || code}`)
      .join('\n');
    clack.note(breakdown, 'Error breakdown');

    if (projectPath) {
      writeErrorLog(projectPath, result.errors);
      clack.log.info(`See ${path.relative(projectPath, path.join(getCodeGraphDir(projectPath), 'errors.log'))} for details`);
    }

    if (result.filesIndexed > 0) {
      clack.log.info(`The index is fully usable ${getGlyphs().dash} only the failed files are missing.`);
    }
  } else if (projectPath) {
    const logPath = path.join(getCodeGraphDir(projectPath), 'errors.log');
    if (fs.existsSync(logPath)) {
      fs.unlinkSync(logPath);
    }
  }
}

/**
 * Write detailed error log to .codegraph/errors.log
 */
function writeErrorLog(projectPath: string, errors: Array<{ message: string; filePath?: string; severity: string; code?: string }>): void {
  const cgDir = getCodeGraphDir(projectPath);
  if (!fs.existsSync(cgDir)) return;

  const logPath = path.join(cgDir, 'errors.log');

  // Group errors by file path
  const errorsByFile = new Map<string, Array<{ message: string; code?: string }>>();
  const noFileErrors: Array<{ message: string; code?: string }> = [];

  for (const err of errors) {
    if (err.severity !== 'error') continue;
    if (err.filePath) {
      let list = errorsByFile.get(err.filePath);
      if (!list) {
        list = [];
        errorsByFile.set(err.filePath, list);
      }
      list.push({ message: err.message, code: err.code });
    } else {
      noFileErrors.push({ message: err.message, code: err.code });
    }
  }

  const lines: string[] = [
    `CodeGraph Error Log - ${new Date().toISOString()}`,
    `${errorsByFile.size} files with errors`,
    '',
  ];

  for (const [filePath, fileErrors] of errorsByFile) {
    for (const err of fileErrors) {
      lines.push(`${filePath}: ${err.message}`);
    }
  }

  for (const err of noFileErrors) {
    lines.push(err.message);
  }

  fs.writeFileSync(logPath, lines.join('\n') + '\n');
}

// =============================================================================
// Commands
// =============================================================================

/**
 * chimera graph init [path]
 */
program
  .command('init [path]')
  .description('Initialize Chimera graph data in a project directory')
  .option('-i, --index', 'Deprecated: initialization no longer runs a blocking index; run "chimera graph index" explicitly')
  .option('-f, --force', 'Initialize even if the path looks like your home directory or a filesystem root')
  .option('-v, --verbose', 'Accepted for backward compatibility')
  .action(async (pathArg: string | undefined, _options: { force?: boolean; index?: boolean; verbose?: boolean }) => {
    const projectPath = path.resolve(pathArg || process.cwd());
    const clack = await loadClackPrompts();

    clack.intro('Initializing Chimera graph data');

    try {
      // Refuse to index your home directory / a filesystem root - it drags in caches,
      // other projects, and the whole tree (upstream #845). --force overrides.
      const unsafe = unsafeIndexRootReason(projectPath);
      if (unsafe && !_options.force) {
        clack.log.error(`Refusing to initialize in ${projectPath} - it looks like ${unsafe}.`);
        clack.log.info('Run inside a specific project directory, or pass --force if you really mean to index everything under it.');
        clack.outro('');
        process.exit(1);
      }
      if (isInitialized(projectPath)) {
        clack.log.warn(`Already initialized in ${projectPath}`);
        clack.log.info('Use "chimera graph index" to index or "chimera graph sync" to update');
        try {
          const { offerWatchFallback } = await import('../installer');
          await offerWatchFallback(clack, projectPath);
        } catch { /* non-fatal */ }
        clack.outro('');
        return;
      }

      // A codegraph.db that is not SQLite cannot be rebuilt in place —
      // refuse it by name instead of failing mid-init (upstream #1895/#2083).
      if (hasForeignDbFile(projectPath)) {
        const dbFile = getGraphDataRootInfo(projectPath).databasePath;
        clack.log.error(`${dbFile} is not a SQLite database, so it cannot be rebuilt in place.`);
        clack.log.info('Move or delete that file, then run "chimera graph init" again.');
        clack.outro('');
        process.exit(1);
      }
      if (hasSchemalessDb(projectPath)) {
        clack.log.warn(`Found a graph database without the Chimera schema in ${getGraphDataRootInfo(projectPath).dataRoot} (left by an interrupted init?) — rebuilding it.`);
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = await CodeGraph.init(projectPath, { index: false });
      const dataRoot = getGraphDataRootInfo(projectPath);
      clack.log.success(`Initialized graph data in ${dataRoot.dataRoot}`);
      // A fresh index on a Windows drive under WSL gets its own directory
      // (upstream #995). It isn't the documented name, so say where it went and why.
      if (dataRoot.wslIsolated) {
        clack.log.info(
          `The index is in ${WSL_CHIMERA_DIR}/: this project is on a Windows drive, so WSL keeps its own index ` +
          `rather than share ${CHIMERA_DIR}/ with Chimera on Windows. Set CHIMERA_DATA_DIR to choose the location yourself.`
        );
      }
      clack.log.info('Run "chimera graph index" to build the first index');

      try {
        const { offerWatchFallback } = await import('../installer');
        await offerWatchFallback(clack, projectPath);
      } catch { /* non-fatal */ }

      clack.outro('Done');
      cg.destroy();
    } catch (err) {
      clack.log.error(`Failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * chimera graph migrate-data [path]
 */
program
  .command('migrate-data [path]')
  .description('Migrate compatible legacy .codegraph data to .chimera')
  .option('--dry-run', 'Inspect migration compatibility without copying data')
  .option('--copy', 'Copy compatible legacy data to .chimera and keep .codegraph')
  .option('--move', 'Copy compatible legacy data to .chimera and rename .codegraph aside')
  .option('-f, --force', 'Replace an existing non-empty .chimera data root')
  .action(async (pathArg: string | undefined, options: { dryRun?: boolean; copy?: boolean; move?: boolean; force?: boolean }) => {
    const projectPath = path.resolve(pathArg || process.cwd());
    const clack = await loadClackPrompts();
    clack.intro('Migrating Chimera graph data');

    try {
      if (options.copy && options.move) {
        clack.log.error('Choose only one migration mode: --copy or --move');
        process.exit(1);
      }
      const dryRun = options.dryRun || (!options.copy && !options.move);
      const mode = options.move ? 'move' as const : 'copy' as const;
      const result = migrateLegacyGraphData(projectPath, { dryRun, mode, force: options.force });
      clack.log.info(`Source: ${result.sourceRoot}`);
      clack.log.info(`Target: ${result.targetRoot}`);
      clack.log.info(`Probe: ${result.probe.status}${result.probe.schemaVersion ? ` (schema ${result.probe.schemaVersion})` : ''}`);

      if (!result.success) {
        clack.log.error(result.reason ?? result.probe.reason);
        clack.outro('Migration not performed');
        process.exit(1);
      }

      if (result.dryRun) {
        clack.log.success('Dry-run passed: legacy data is compatible Chimera graph data');
        clack.log.info('Re-run with --copy to migrate while keeping .codegraph, or --move to rename .codegraph aside after copy.');
        clack.outro('Done');
        return;
      }

      clack.log.success(`Migrated ${result.copiedFiles.length} file${result.copiedFiles.length === 1 ? '' : 's'} to .chimera`);
      if (result.migrationPath) clack.log.info(`Wrote ${path.relative(projectPath, result.migrationPath)}`);
      if (result.movedLegacyTo) clack.log.info(`Renamed legacy root to ${result.movedLegacyTo}`);
      clack.outro('Done');
    } catch (err) {
      clack.log.error(`Failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * chimera graph uninit [path]
 */
program
  .command('uninit [path]')
  .description('Remove Chimera graph data from a project (deletes the active data root)')
  .option('-f, --force', 'Skip confirmation prompt')
  .action(async (pathArg: string | undefined, options: { force?: boolean }) => {
    const projectPath = resolveProjectPath(pathArg);

    try {
      if (!isInitialized(projectPath)) {
        warn(`CodeGraph is not initialized in ${projectPath}`);
        return;
      }

      if (!options.force) {
        // Confirm with user
        const readline = await import('readline');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const answer = await new Promise<string>((resolve) => {
          rl.question(
            chalk.yellow(`${getGlyphs().warn} This will permanently delete all CodeGraph data. Continue? (y/N) `),
            resolve
          );
        });
        rl.close();

        if (answer.toLowerCase() !== 'y') {
          info('Cancelled');
          return;
        }
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = CodeGraph.openSync(projectPath);
      await cg.uninitialize();

      // Clean up any git sync hooks we installed (no-op if none / not a repo).
      try {
        const { removeGitSyncHook } = await import('../sync/git-hooks');
        const removed = removeGitSyncHook(projectPath);
        if (removed.installed.length > 0) {
          info(`Removed git ${removed.installed.join(', ')} sync hook${removed.installed.length > 1 ? 's' : ''}`);
        }
      } catch { /* non-fatal */ }

      success(`Removed Chimera from ${projectPath}`);
    } catch (err) {
      error(`Failed to uninitialize: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * chimera graph index [path]
 */
/**
 * Best-effort detection of gitignored embedded git repos (for the
 * includeIgnored opt-in hint). Returns [] when git is unavailable or the
 * project isn't a repo — never throws.
 */
 function findGitignoredEmbeddedRepos(projectPath: string): string[] {
  try {
    const output = execFileSync(
      'git', ['ls-files', '-z', '-o', '-i', '--exclude-standard'],
      { cwd: projectPath, encoding: 'utf-8', timeout: 10000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    const repos: string[] = [];
    for (const rel of output.split('\0')) {
      if (!rel || !rel.endsWith('/')) continue;
      try {
        if (fs.statSync(path.join(projectPath, rel, '.git')).isDirectory()) repos.push(rel.replace(/\/$/, ''));
      } catch { /* not a repo */ }
    }
    return repos;
  } catch {
    return [];
  }
}

program
  .command('index [path]')
  .description('Index all files in the project')
  .option('-f, --force', 'Force full re-index even if already indexed; also overrides home/root directory refusal')
  .option('-q, --quiet', 'Suppress progress output')
  .option('-v, --verbose', 'Show detailed worker lifecycle and memory info')
  .action(async (pathArg: string | undefined, options: { force?: boolean; quiet?: boolean; verbose?: boolean }) => {
    const projectPath = resolveProjectPath(pathArg);

    try {
      // Don't (re)index your home directory / a filesystem root (upstream #845).
      // --force doubles as the override.
      const unsafe = unsafeIndexRootReason(projectPath);
      if (unsafe && !options.force) {
        error(`Refusing to index ${projectPath} - it looks like ${unsafe}. Pass --force to override.`);
        process.exit(1);
      }
      const { default: CodeGraph } = await loadCodeGraph();
      if (!isInitialized(projectPath)) {
        throw new Error(`Chimera graph is not initialized in ${projectPath}; run "chimera graph init" first`);
      }
      const cg = await CodeGraph.open(projectPath);

      if (options.quiet) {
        // Quiet mode: no UI, just run
        if (options.force) cg.clear();
        const result = await cg.indexAll();
        if (!result.success) process.exit(1);
        cg.destroy();
        return;
      }

      const clack = await loadClackPrompts();
      clack.intro('Indexing project');

      if (options.force) {
        cg.clear();
        clack.log.info('Cleared existing index');
      }

      let result: IndexResult;

      if (options.verbose) {
        result = await cg.indexAll({
          onProgress: createVerboseProgress(),
          verbose: true,
        });
      } else {
        process.stdout.write(`${colors.dim}${getGlyphs().rail}${colors.reset}\n`);
        const progress = createShimmerProgress();
        result = await cg.indexAll({
          onProgress: progress.onProgress,
        });
        await progress.stop();
      }

      printIndexResult(clack, result, projectPath);

      // Empty result with gitignored embedded repos: offer the codegraph.json
      // includeIgnored opt-in so a "super-repo of gitignored child repos"
      // layout (#1156) can be indexed on the user's say-so.
      if (result.nodesCreated === 0) {
        const repos = findGitignoredEmbeddedRepos(projectPath);
        if (repos.length > 0) {
          const snippet = `{ \"includeIgnored\": [${repos.map((p) => JSON.stringify(p)).join(', ')}] }`;
          clack.log.warn(
            `Your .gitignore excludes ${repos.length === 1 ? 'a nested git repository' : `${repos.length} nested git repositories`} here, ` +
            `so ${repos.length === 1 ? 'it was' : 'they were'} not indexed: ${repos.join(', ')}. ` +
            `To opt in, create codegraph.json with: ${snippet}`
          );
        }
      }

      if (!result.success) {
        process.exit(1);
      }

      clack.outro('Done');
      cg.destroy();
    } catch (err) {
      error(`Failed to index: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * chimera graph sync [path]
 */
program
  .command('sync [path]')
  .description('Sync changes since last index')
  .option('-q, --quiet', 'Suppress output (for git hooks)')
  .action(async (pathArg: string | undefined, options: { quiet?: boolean }) => {
    const projectPath = resolveProjectPath(pathArg);

    try {
      const { default: CodeGraph } = await loadCodeGraph();
      if (!isInitialized(projectPath)) {
        throw new Error(`Chimera graph is not initialized in ${projectPath}; run "chimera graph init" first`);
      }
      const cg = await CodeGraph.open(projectPath);

      try {
        if (options.quiet) {
          await cg.sync();
          return;
        }

        const clack = await importESM('@clack/prompts');
        clack.intro('Syncing Chimera');

        process.stdout.write(`${colors.dim}${getGlyphs().rail}${colors.reset}\n`);
        const progress = createShimmerProgress();

        const result = await cg.sync({
          onProgress: progress.onProgress,
        }).finally(() => progress.stop());

        const totalChanges = result.filesAdded + result.filesModified + result.filesRemoved;

        // A pending-reference recovery with no file changes is still work
        // worth reporting (upstream #1360/#2024) — don't call it a no-op.
        if (totalChanges === 0 && !result.pendingRefsProcessed) {
          clack.log.info('Already up to date');
        } else if (totalChanges > 0) {
          clack.log.success(`Synced ${formatNumber(totalChanges)} changed files`);
          const details: string[] = [];
          if (result.filesAdded > 0) details.push(`Added: ${result.filesAdded}`);
          if (result.filesModified > 0) details.push(`Modified: ${result.filesModified}`);
          if (result.filesRemoved > 0) details.push(`Removed: ${result.filesRemoved}`);
          clack.log.info(`${details.join(', ')} ${getGlyphs().dash} ${formatNumber(result.nodesUpdated)} nodes in ${formatDuration(result.durationMs)}`);
        }

        if (result.pendingRefsProcessed) {
          const unresolved = result.pendingRefsUnresolved
            ? ` (${formatNumber(result.pendingRefsUnresolved)} unresolved)` : '';
          clack.log.info(`Resolved ${formatNumber(result.pendingRefsResolved ?? 0)} pending references${unresolved}`);
        }

        clack.outro('Done');
      } finally {
        // A sync that rejects (lock contention, upstream #1361/#2014) must
        // still release the instance.
        cg.destroy();
      }
    } catch (err) {
      if (!options.quiet) {
        error(`Failed to sync: ${err instanceof Error ? err.message : String(err)}`);
      }
      process.exit(1);
    }
  });

/**
 * chimera status [path]
 */
program
  .command('status [path]')
  .description('Show index status and statistics')
  .option('-j, --json', 'Output as JSON')
  .action(async (pathArg: string | undefined, options: { json?: boolean }) => {
    const projectPath = resolveProjectPath(pathArg);
    // The directory the user actually ran from, before walking up to the index
    // root. Used to detect when the resolved index lives in a different git
    // working tree (e.g. a nested worktree borrowing the main checkout's index).
    const startPath = path.resolve(pathArg || process.cwd());
    const worktreeMismatch = detectWorktreeIndexMismatch(startPath, projectPath);

    try {
      if (!isInitialized(projectPath)) {
        const dataRoot = getGraphDataRootInfo(projectPath);
        const job = readIndexJob(projectPath);
        if (options.json) {
          console.log(JSON.stringify({
            initialized: false,
            projectPath,
            dataRoot: dataRoot.dataRoot,
            dataRootStatus: dataRoot.dataRootStatus,
            jobStatus: job ?? null,
          }));
          return;
        }
        console.log(chalk.bold('\nChimera Status\n'));
        info(`Project: ${projectPath}`);
        info(`Data root: ${dataRoot.dataRoot} (${dataRoot.dataRootStatus})`);
        if (job) info(`Graph job: ${job.kind} ${job.status}${job.phase ? ` ${getGlyphs().dash} ${job.phase}` : ''}`);
        warn('Not initialized');
        info('Run "chimera graph init" to initialize graph data');
        return;
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = await CodeGraph.open(projectPath, { readOnly: true });
      const stats = cg.getStats();
      const changes = cg.getChangedFiles();
      const backend = cg.getBackend();
      const journalMode = cg.getJournalMode();
      const semantics = cg.getExtractionSemanticsStatus();
      const dataRoot = getGraphDataRootInfo(projectPath);
      const job = readIndexJob(projectPath);
      // JSON output mode
      if (options.json) {
        console.log(JSON.stringify({
          initialized: true,
          projectPath,
          dataRoot: dataRoot.dataRoot,
          dataRootStatus: dataRoot.dataRootStatus,
          jobStatus: job ?? null,
          fileCount: stats.fileCount,
          nodeCount: stats.nodeCount,
          edgeCount: stats.edgeCount,
          dbSizeBytes: stats.dbSizeBytes,
          backend,
          journalMode,
          needsReindex: semantics.needsReindex,
          extractionSemanticsVersion: semantics.storedVersion,
          requiredExtractionSemanticsVersion: semantics.currentVersion,
          nodesByKind: stats.nodesByKind,
          languages: Object.entries(stats.filesByLanguage).filter(([, count]) => count > 0).map(([lang]) => lang),
          pendingChanges: {
            added: changes.added.length,
            modified: changes.modified.length,
            removed: changes.removed.length,
          },
          worktreeMismatch: worktreeMismatch
            ? { worktreeRoot: worktreeMismatch.worktreeRoot, indexRoot: worktreeMismatch.indexRoot }
            : null,
        }));
        cg.destroy();
        return;
      }

      console.log(chalk.bold('\nChimera Status\n'));

      // Project info
      console.log(chalk.cyan('Project:'), projectPath);
      console.log(chalk.cyan('Data root:'), `${dataRoot.dataRoot} ${chalk.dim(`(${dataRoot.dataRootStatus})`)}`);
      if (job) console.log(chalk.cyan('Graph job:'), `${job.kind} ${job.status}${job.phase ? ` ${getGlyphs().dash} ${job.phase}` : ''}`);
      if (worktreeMismatch) {
        warn(worktreeMismatchWarning(worktreeMismatch));
      }
      console.log();

      // Index stats
      console.log(chalk.bold('Index Statistics:'));
      console.log(`  Files:     ${formatNumber(stats.fileCount)}`);
      console.log(`  Nodes:     ${formatNumber(stats.nodeCount)}`);
      console.log(`  Edges:     ${formatNumber(stats.edgeCount)}`);
      console.log(`  DB Size:   ${(stats.dbSizeBytes / 1024 / 1024).toFixed(2)} MB`);
      // Surface the active SQLite backend (runtime built-in real SQLite, full
      // WAL + FTS5, no native build).
      const backendLabel = backend === 'rust-sqlite'
        ? chalk.green(`rust:sqlite ${getGlyphs().dash} chimera-session-data bundled (full WAL)`)
        : backend === 'bun-sqlite'
          ? chalk.green(`bun:sqlite ${getGlyphs().dash} Bun built-in (full WAL)`)
          : chalk.green(`node:sqlite ${getGlyphs().dash} Node built-in (full WAL)`);
      console.log(`  Backend:   ${backendLabel}`);
      // Effective journal mode: 'wal' means concurrent reads never block on a
      // writer; anything else means they can ("database is locked"). The active
      // backend supports WAL, so a non-wal mode means the filesystem can't
      // (network mounts, WSL2 /mnt). See issue #238.
      const journalLabel = journalMode === 'wal'
        ? chalk.green('wal')
        : chalk.yellow(`${journalMode || 'unknown'} ${getGlyphs().dash} WAL inactive; reads can block on writes`);
      console.log(`  Journal:   ${journalLabel}`);
      // Extraction-semantics stamp: 'unknown (unstamped)' is the lenient
      // legacy state (no warning); a mismatched stamp gets the yellow flag
      // plus the recovery line below, mirroring the needsMigration posture.
      const semanticsLabel = semantics.storedVersion === null
        ? chalk.dim('unknown (unstamped; stamped by the next full index)')
        : semantics.needsReindex
          ? chalk.yellow(`v${semantics.storedVersion} ${getGlyphs().dash} does not match v${semantics.currentVersion}`)
          : chalk.green(`v${semantics.storedVersion}`);
      console.log(`  Semantics: ${semanticsLabel}`);
      console.log();

      // Node breakdown
      console.log(chalk.bold('Nodes by Kind:'));
      const nodesByKind = Object.entries(stats.nodesByKind)
        .filter(([, count]) => count > 0)
        .sort((a, b) => b[1] - a[1]);
      for (const [kind, count] of nodesByKind) {
        console.log(`  ${kind.padEnd(15)} ${formatNumber(count)}`);
      }
      console.log();

      // Language breakdown
      console.log(chalk.bold('Files by Language:'));
      const filesByLang = Object.entries(stats.filesByLanguage)
        .filter(([, count]) => count > 0)
        .sort((a, b) => b[1] - a[1]);
      for (const [lang, count] of filesByLang) {
        console.log(`  ${lang.padEnd(15)} ${formatNumber(count)}`);
      }
      console.log();

      // Pending changes
      const totalChanges = changes.added.length + changes.modified.length + changes.removed.length;
      if (totalChanges > 0) {
        console.log(chalk.bold('Pending Changes:'));
        if (changes.added.length > 0) {
          console.log(`  Added:     ${changes.added.length} files`);
        }
        if (changes.modified.length > 0) {
          console.log(`  Modified:  ${changes.modified.length} files`);
        }
        if (changes.removed.length > 0) {
          console.log(`  Removed:   ${changes.removed.length} files`);
        }
        info('Run "chimera graph sync" to update the index');
      } else {
        success('Index is up to date');
      }
      console.log();
      if (semantics.needsReindex) {
        warn(`Extraction semantics version v${semantics.storedVersion} does not match this binary's extractor (v${semantics.currentVersion})`)
        info('Run "chimera graph index" to re-extract the graph')
        info('The daemon also rebuilds automatically on its next start; indexing manually is just the faster path')
        console.log();
      }

      cg.destroy();
    } catch (err) {
      error(`Failed to get status: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * chimera compact-evidence [path]
 */
program
  .command('compact-evidence [path]')
  .description('Compact verified committed Chimera evidence into commit-bound summaries')
  .option('--dry-run', 'Explicit dry run (the default; no rows are deleted)')
  .option('--yes', 'Apply compaction; without this flag the command is a dry run')
  .option('--vacuum', 'Run SQLite VACUUM after compaction to physically shrink the database')
  .option('--active-session <id>', 'Protect a currently active Chimera session from compaction')
  .option('--older-than <duration>', 'Only compact evidence older than this duration (default: 30d)', '30d')
  .option('-j, --json', 'Output as JSON')
  .action(async (pathArg: string | undefined, options: { dryRun?: boolean; yes?: boolean; vacuum?: boolean; activeSession?: string; olderThan: string; json?: boolean }) => {
    const projectPath = resolveProjectPath(pathArg);

    try {
      if (!isInitialized(projectPath)) {
        error(`Chimera not initialized in ${projectPath}`);
        process.exit(1);
      }

      if (!compactEvidence) {
        error('compact-evidence is unavailable in this entrypoint');
        process.exit(1);
      }
      const result = await compactEvidence(projectPath, {
        dryRun: Boolean(options.dryRun) || !options.yes,
        vacuum: options.vacuum,
        activeSessionID: options.activeSession,
        retentionDays: parseOlderThan(options.olderThan),
      });

      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }

      console.log(chalk.bold('\nChimera Evidence Compaction\n'));
      console.log(chalk.cyan('Project:'), result.projectRoot);
      console.log(chalk.cyan('Database:'), result.dbPath);
      if (result.commit) console.log(chalk.cyan('Commit:'), result.commit);
      if (result.dryRun) warn('Dry run only; no rows were deleted.');
      console.log();
      console.log(`  Candidate events:       ${formatNumber(result.candidateEvents)}`);
      console.log(`  Compacted events:       ${formatNumber(result.compactedEvents)}`);
      console.log(`  Deleted change facts:   ${formatNumber(result.deletedFacts)}`);
      console.log(`  Deleted snapshots:      ${formatNumber(result.deletedSemanticSnapshots)}`);
      console.log(`  Deleted semantic objs:  ${formatNumber(result.deletedSemanticObjects)}`);
      console.log(`  Rewritten fact payloads:${formatNumber(result.rewrittenFactPayloads).padStart(7)}`);
      console.log(`  Summaries written:      ${formatNumber(result.summariesWritten)}`);
      if (result.dbBytesBefore !== undefined && result.dbBytesAfter !== undefined) {
        console.log(`  DB bytes:               ${formatNumber(result.dbBytesBefore)} -> ${formatNumber(result.dbBytesAfter)}`);
      }
      if (result.vacuum) info('VACUUM completed.');
    } catch (err) {
      error(`Failed to compact evidence: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * chimera query <search>
 */
program
  .command('query <search>')
  .description('Search for symbols in the codebase')
  .option('-p, --path <path>', 'Project path')
  .option('-l, --limit <number>', 'Maximum results', '10')
  .option('-k, --kind <kind>', 'Filter by node kind (function, class, etc.)')
  .option('-j, --json', 'Output as JSON')
  .action(async (search: string, options: { path?: string; limit?: string; kind?: string; json?: boolean }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isInitialized(projectPath)) {
        const dataRoot = getGraphDataRootInfo(projectPath);
        const job = readIndexJob(projectPath);
        if (options.json) {
          console.log(JSON.stringify({ initialized: false, projectPath, dataRoot: dataRoot.dataRoot, dataRootStatus: dataRoot.dataRootStatus, jobStatus: job ?? null, results: [] }, null, 2));
          return;
        }
        warn(`Chimera graph is not initialized in ${projectPath}`);
        info(`Data root: ${dataRoot.dataRoot} (${dataRoot.dataRootStatus})`);
        if (job) info(`Graph job: ${job.kind} ${job.status}${job.phase ? ` ${getGlyphs().dash} ${job.phase}` : ''}`);
        info('Run "chimera graph init" then "chimera graph index" to build the graph.');
        return;
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = await CodeGraph.open(projectPath, { readOnly: true });

      const limit = parseInt(options.limit || '10', 10);
      const rawResults = cg.searchNodes(search, {
        limit,
        kinds: options.kind ? [options.kind as any] : undefined,
      });

      // Mirror the MCP search down-rank so the CLI also surfaces the
      // hand-written implementation before protobuf/gRPC scaffolding
      // when both share a name. See extraction/generated-detection.ts.
      const { isGeneratedFile } = await import('../extraction/generated-detection');
      const results = [...rawResults].sort((a, b) => {
        const aGen = isGeneratedFile(a.node.filePath) ? 1 : 0;
        const bGen = isGeneratedFile(b.node.filePath) ? 1 : 0;
        return aGen - bGen;
      });

      if (options.json) {
        console.log(JSON.stringify(results, null, 2));
      } else {
        if (results.length === 0) {
          info(`No results found for "${search}"`);
        } else {
          console.log(chalk.bold(`\nSearch Results for "${search}":\n`));

          for (const result of results) {
            const node = result.node;
            const location = `${node.filePath}:${node.startLine}`;
            const score = chalk.dim(`(${(result.score * 100).toFixed(0)}%)`);

            console.log(
              chalk.cyan(node.kind.padEnd(12)) +
              chalk.white(node.name) +
              ' ' + score
            );
            console.log(chalk.dim(`  ${location}`));
            if (node.signature) {
              console.log(chalk.dim(`  ${node.signature}`));
            }
            console.log();
          }
        }
      }

      cg.destroy();
    } catch (err) {
      error(`Search failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * chimera files [path]
 */
program
  .command('files')
  .description('Show project file structure from the index')
  .option('-p, --path <path>', 'Project path')
  .option('--filter <dir>', 'Filter to files under this directory')
  .option('--pattern <glob>', 'Filter files matching this glob pattern')
  .option('--format <format>', 'Output format (tree, flat, grouped)', 'tree')
  .option('--max-depth <number>', 'Maximum directory depth for tree format')
  .option('--no-metadata', 'Hide file metadata (language, symbol count)')
  .option('-j, --json', 'Output as JSON')
  .action(async (options: {
    path?: string;
    filter?: string;
    pattern?: string;
    format?: string;
    maxDepth?: string;
    metadata?: boolean;
    json?: boolean;
  }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isInitialized(projectPath)) {
        const dataRoot = getGraphDataRootInfo(projectPath);
        const job = readIndexJob(projectPath);
        if (options.json) {
          console.log(JSON.stringify({ initialized: false, projectPath, dataRoot: dataRoot.dataRoot, dataRootStatus: dataRoot.dataRootStatus, jobStatus: job ?? null, files: [] }, null, 2));
          return;
        }
        warn(`Chimera graph is not initialized in ${projectPath}`);
        info(`Data root: ${dataRoot.dataRoot} (${dataRoot.dataRootStatus})`);
        if (job) info(`Graph job: ${job.kind} ${job.status}${job.phase ? ` ${getGlyphs().dash} ${job.phase}` : ''}`);
        info('Run "chimera graph init" then "chimera graph index" to build the graph.');
        return;
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = await CodeGraph.open(projectPath, { readOnly: true });
      let files = cg.getFiles();

      if (files.length === 0) {
        info('No files indexed. Run "chimera graph index" first.');
        cg.destroy();
        return;
      }

      // Filter by path prefix
      if (options.filter) {
        const filter = options.filter;
        files = files.filter(f => f.path.startsWith(filter) || f.path.startsWith('./' + filter));
      }

      // Filter by glob pattern
      if (options.pattern) {
        const regex = globToRegex(options.pattern);
        files = files.filter(f => regex.test(f.path));
      }

      if (files.length === 0) {
        info('No files found matching the criteria.');
        cg.destroy();
        return;
      }

      // JSON output
      if (options.json) {
        const output = files.map(f => ({
          path: f.path,
          language: f.language,
          nodeCount: f.nodeCount,
          size: f.size,
        }));
        console.log(JSON.stringify(output, null, 2));
        cg.destroy();
        return;
      }

      const includeMetadata = options.metadata !== false;
      const format = options.format || 'tree';
      const maxDepth = options.maxDepth ? parseInt(options.maxDepth, 10) : undefined;

      // Format output
      switch (format) {
        case 'flat':
          console.log(chalk.bold(`\nFiles (${files.length}):\n`));
          for (const file of files.sort((a, b) => a.path.localeCompare(b.path))) {
            if (includeMetadata) {
              console.log(`  ${file.path} ${chalk.dim(`(${file.language}, ${file.nodeCount} symbols)`)}`);
            } else {
              console.log(`  ${file.path}`);
            }
          }
          break;

        case 'grouped':
          console.log(chalk.bold(`\nFiles by Language (${files.length} total):\n`));
          const byLang = new Map<string, typeof files>();
          for (const file of files) {
            const existing = byLang.get(file.language) || [];
            existing.push(file);
            byLang.set(file.language, existing);
          }
          const sortedLangs = [...byLang.entries()].sort((a, b) => b[1].length - a[1].length);
          for (const [lang, langFiles] of sortedLangs) {
            console.log(chalk.cyan(`${lang} (${langFiles.length}):`));
            for (const file of langFiles.sort((a, b) => a.path.localeCompare(b.path))) {
              if (includeMetadata) {
                console.log(`  ${file.path} ${chalk.dim(`(${file.nodeCount} symbols)`)}`);
              } else {
                console.log(`  ${file.path}`);
              }
            }
            console.log();
          }
          break;

        case 'tree':
        default:
          console.log(chalk.bold(`\nProject Structure (${files.length} files):\n`));
          printFileTree(files, includeMetadata, maxDepth, chalk);
          break;
      }

      console.log();
      cg.destroy();
    } catch (err) {
      error(`Failed to list files: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * Convert glob pattern to regex
 */
function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '{{GLOBSTAR}}')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\{\{GLOBSTAR\}\}/g, '.*');
  return new RegExp(escaped);
}

/**
 * Print files as a tree
 */
function printFileTree(
  files: { path: string; language: string; nodeCount: number }[],
  includeMetadata: boolean,
  maxDepth: number | undefined,
  chalk: { dim: (s: string) => string; cyan: (s: string) => string }
): void {
  interface TreeNode {
    name: string;
    children: Map<string, TreeNode>;
    file?: { language: string; nodeCount: number };
  }

  const root: TreeNode = { name: '', children: new Map() };

  for (const file of files) {
    const parts = file.path.split('/');
    let current = root;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;

      if (!current.children.has(part)) {
        current.children.set(part, { name: part, children: new Map() });
      }
      current = current.children.get(part)!;

      if (i === parts.length - 1) {
        current.file = { language: file.language, nodeCount: file.nodeCount };
      }
    }
  }

  const renderNode = (node: TreeNode, prefix: string, isLast: boolean, depth: number): void => {
    if (maxDepth !== undefined && depth > maxDepth) return;

    const glyphs = getGlyphs();
    const connector = isLast ? glyphs.treeLast : glyphs.treeBranch;
    const childPrefix = isLast ? '    ' : glyphs.treePipe;

    if (node.name) {
      let line = prefix + connector + node.name;
      if (node.file && includeMetadata) {
        line += chalk.dim(` (${node.file.language}, ${node.file.nodeCount} symbols)`);
      }
      console.log(line);
    }

    const children = [...node.children.values()];
    children.sort((a, b) => {
      const aIsDir = a.children.size > 0 && !a.file;
      const bIsDir = b.children.size > 0 && !b.file;
      if (aIsDir !== bIsDir) return aIsDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (let i = 0; i < children.length; i++) {
      const child = children[i]!;
      const nextPrefix = node.name ? prefix + childPrefix : prefix;
      renderNode(child, nextPrefix, i === children.length - 1, depth + 1);
    }
  };

  renderNode(root, '', true, 0);
}

/**
 * chimera graph serve
 */
program
  .command('serve')
  .description('Start CodeGraph as an MCP server for AI assistants')
  .option('-p, --path <path>', 'Project path (optional for MCP mode, uses rootUri from client)')
  .option('--mcp', 'Run as MCP server (stdio transport)')
  .option('--no-watch', 'Disable the file watcher (no auto-sync; useful on slow filesystems like WSL2 /mnt drives)')
  .action(async (options: { path?: string; mcp?: boolean; watch?: boolean }) => {
    const projectPath = options.path ? resolveProjectPath(options.path) : undefined;

    // Commander sets watch=false when --no-watch is passed. Route it through
    // the same env-var chokepoint the watcher and MCP server already honor.
    if (options.watch === false) {
      process.env.CODEGRAPH_NO_WATCH = '1';
    }

    try {
      if (options.mcp) {
        // Start MCP server - it handles initialization lazily based on rootUri from client
        const { MCPServer } = await import('../mcp/index');
        const server = new MCPServer(projectPath);
        await server.start();
        // Server will run until terminated
      } else {
        // Default: show info about MCP mode.
        // Use stderr so stdout stays clean for any piped/stdio usage.
        console.error(chalk.bold('\nChimera MCP Server\n'));
        console.error(chalk.blue(getGlyphs().info) + ' Use --mcp flag to start the MCP server');
        console.error('\nTo use with Claude Code, add to your MCP configuration:');
        console.error(chalk.dim(`
{
  "mcpServers": {
    "chimera": {
      "command": "chimera",
      "args": ["graph", "serve", "--mcp"]
    }
  }
}
`));
        console.error('Available tools:');
        console.error(chalk.cyan('  codegraph_explore') + '   - Primary: source of the relevant symbols for any question');
        console.error(chalk.cyan('  codegraph_search') + '    - Search for code symbols');
        console.error(chalk.cyan('  codegraph_callers') + '   - Find callers of a symbol');
        console.error(chalk.cyan('  codegraph_callees') + '   - Find what a symbol calls');
        console.error(chalk.cyan('  codegraph_impact') + '    - Analyze impact of changes');
        console.error(chalk.cyan('  codegraph_node') + '      - Get symbol details');
        console.error(chalk.cyan('  codegraph_files') + '     - Get project file structure');
        console.error(chalk.cyan('  codegraph_status') + '    - Get index status');
      }
    } catch (err) {
      error(`Failed to start server: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * chimera unlock [path]
 */
program
  .command('unlock [path]')
  .description('Remove a stale lock file that is blocking indexing')
  .action(async (pathArg: string | undefined) => {
    const projectPath = resolveProjectPath(pathArg);

    try {
      if (!isInitialized(projectPath)) {
        error(`Chimera not initialized in ${projectPath}`);
        return;
      }

      const lockPath = path.join(getCodeGraphDir(projectPath), 'codegraph.lock');

      if (!fs.existsSync(lockPath)) {
        info(`No lock file found ${getGlyphs().dash} nothing to do`);
        return;
      }

      fs.unlinkSync(lockPath);
      success('Removed lock file. You can now run indexing again.');
    } catch (err) {
      error(`Failed to remove lock: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * chimera callers <symbol>
 *
 * CLI parity with the MCP graph tools (codegraph_callers/callees/impact) so the
 * traversal queries work in scripts, CI, and git hooks without a running MCP
 * server.
 */
program
  .command('callers <symbol>')
  .description('Find all functions/methods that call a specific symbol')
  .option('-p, --path <path>', 'Project path')
  .option('-l, --limit <number>', 'Maximum results', '20')
  .option('-j, --json', 'Output as JSON')
  .action(async (symbol: string, options: { path?: string; limit?: string; json?: boolean }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isInitialized(projectPath)) {
        error(`Chimera not initialized in ${projectPath}`);
        process.exit(1);
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = await CodeGraph.open(projectPath);
      const limit = parseInt(options.limit || '20', 10);

      const matches = cg.searchNodes(symbol, { limit: 50 });
      if (matches.length === 0) {
        info(`Symbol "${symbol}" not found`);
        cg.destroy();
        return;
      }

      const seen = new Set<string>();
      const allCallers: Array<{ name: string; kind: string; filePath: string; startLine?: number }> = [];

      for (const match of matches) {
        const exactMatch = match.node.name === symbol || match.node.name.endsWith(`.${symbol}`) || match.node.name.endsWith(`::${symbol}`);
        if (!exactMatch && matches.length > 1) continue;
        for (const c of cg.getCallers(match.node.id)) {
          if (!seen.has(c.node.id)) {
            seen.add(c.node.id);
            allCallers.push({ name: c.node.name, kind: c.node.kind, filePath: c.node.filePath, startLine: c.node.startLine });
          }
        }
      }

      // Fallback: if exact filter removed everything, use the top match
      if (allCallers.length === 0 && matches[0]) {
        for (const c of cg.getCallers(matches[0].node.id)) {
          if (!seen.has(c.node.id)) {
            seen.add(c.node.id);
            allCallers.push({ name: c.node.name, kind: c.node.kind, filePath: c.node.filePath, startLine: c.node.startLine });
          }
        }
      }

      const limited = allCallers.slice(0, limit);

      if (options.json) {
        console.log(JSON.stringify({ symbol, callers: limited }, null, 2));
      } else if (limited.length === 0) {
        info(`No callers found for "${symbol}"`);
      } else {
        console.log(chalk.bold(`\nCallers of "${symbol}" (${limited.length}):\n`));
        for (const node of limited) {
          const loc = node.startLine ? `:${node.startLine}` : '';
          console.log(
            chalk.cyan(node.kind.padEnd(12)) +
            chalk.white(node.name)
          );
          console.log(chalk.dim(`  ${node.filePath}${loc}`));
          console.log();
        }
      }

      cg.destroy();
    } catch (err) {
      error(`callers failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * chimera callees <symbol>
 */
program
  .command('callees <symbol>')
  .description('Find all functions/methods that a specific symbol calls')
  .option('-p, --path <path>', 'Project path')
  .option('-l, --limit <number>', 'Maximum results', '20')
  .option('-j, --json', 'Output as JSON')
  .action(async (symbol: string, options: { path?: string; limit?: string; json?: boolean }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isInitialized(projectPath)) {
        error(`Chimera not initialized in ${projectPath}`);
        process.exit(1);
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = await CodeGraph.open(projectPath);
      const limit = parseInt(options.limit || '20', 10);

      const matches = cg.searchNodes(symbol, { limit: 50 });
      if (matches.length === 0) {
        info(`Symbol "${symbol}" not found`);
        cg.destroy();
        return;
      }

      const seen = new Set<string>();
      const allCallees: Array<{ name: string; kind: string; filePath: string; startLine?: number }> = [];

      for (const match of matches) {
        const exactMatch = match.node.name === symbol || match.node.name.endsWith(`.${symbol}`) || match.node.name.endsWith(`::${symbol}`);
        if (!exactMatch && matches.length > 1) continue;
        for (const c of cg.getCallees(match.node.id)) {
          if (!seen.has(c.node.id)) {
            seen.add(c.node.id);
            allCallees.push({ name: c.node.name, kind: c.node.kind, filePath: c.node.filePath, startLine: c.node.startLine });
          }
        }
      }

      if (allCallees.length === 0 && matches[0]) {
        for (const c of cg.getCallees(matches[0].node.id)) {
          if (!seen.has(c.node.id)) {
            seen.add(c.node.id);
            allCallees.push({ name: c.node.name, kind: c.node.kind, filePath: c.node.filePath, startLine: c.node.startLine });
          }
        }
      }

      const limited = allCallees.slice(0, limit);

      if (options.json) {
        console.log(JSON.stringify({ symbol, callees: limited }, null, 2));
      } else if (limited.length === 0) {
        info(`No callees found for "${symbol}"`);
      } else {
        console.log(chalk.bold(`\nCallees of "${symbol}" (${limited.length}):\n`));
        for (const node of limited) {
          const loc = node.startLine ? `:${node.startLine}` : '';
          console.log(
            chalk.cyan(node.kind.padEnd(12)) +
            chalk.white(node.name)
          );
          console.log(chalk.dim(`  ${node.filePath}${loc}`));
          console.log();
        }
      }

      cg.destroy();
    } catch (err) {
      error(`callees failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * chimera impact <symbol>
 */
program
  .command('impact <symbol>')
  .description('Analyze what code is affected by changing a symbol')
  .option('-p, --path <path>', 'Project path')
  .option('-d, --depth <number>', 'Traversal depth', '2')
  .option('-j, --json', 'Output as JSON')
  .action(async (symbol: string, options: { path?: string; depth?: string; json?: boolean }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isInitialized(projectPath)) {
        error(`Chimera not initialized in ${projectPath}`);
        process.exit(1);
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = await CodeGraph.open(projectPath);
      const depth = Math.min(Math.max(parseInt(options.depth || '2', 10), 1), 10);

      const matches = cg.searchNodes(symbol, { limit: 50 });
      if (matches.length === 0) {
        info(`Symbol "${symbol}" not found`);
        cg.destroy();
        return;
      }

      // Merge impact subgraphs across all exact-matching symbols
      const mergedNodes = new Map<string, { name: string; kind: string; filePath: string; startLine?: number }>();
      const seenEdges = new Set<string>();
      let edgeCount = 0;

      for (const match of matches) {
        const exactMatch = match.node.name === symbol || match.node.name.endsWith(`.${symbol}`) || match.node.name.endsWith(`::${symbol}`);
        if (!exactMatch && matches.length > 1) continue;
        const impact = cg.getImpactRadius(match.node.id, depth);
        for (const [id, n] of impact.nodes) {
          mergedNodes.set(id, { name: n.name, kind: n.kind, filePath: n.filePath, startLine: n.startLine });
        }
        for (const e of impact.edges) {
          const key = `${e.source}->${e.target}:${e.kind}`;
          if (!seenEdges.has(key)) {
            seenEdges.add(key);
            edgeCount++;
          }
        }
      }

      // Fallback to top match if exact filter removed everything
      if (mergedNodes.size === 0 && matches[0]) {
        const impact = cg.getImpactRadius(matches[0].node.id, depth);
        for (const [id, n] of impact.nodes) {
          mergedNodes.set(id, { name: n.name, kind: n.kind, filePath: n.filePath, startLine: n.startLine });
        }
        edgeCount = impact.edges.length;
      }

      if (options.json) {
        console.log(JSON.stringify({
          symbol,
          depth,
          nodeCount: mergedNodes.size,
          edgeCount,
          affected: Array.from(mergedNodes.values()),
        }, null, 2));
      } else if (mergedNodes.size === 0) {
        info(`No affected symbols found for "${symbol}"`);
      } else {
        console.log(chalk.bold(`\nImpact of changing "${symbol}" — ${mergedNodes.size} affected symbols:\n`));

        // Group by file
        const byFile = new Map<string, Array<{ name: string; kind: string; startLine?: number }>>();
        for (const node of mergedNodes.values()) {
          const list = byFile.get(node.filePath) || [];
          list.push({ name: node.name, kind: node.kind, startLine: node.startLine });
          byFile.set(node.filePath, list);
        }

        for (const [file, nodes] of byFile) {
          console.log(chalk.cyan(file));
          for (const node of nodes) {
            const loc = node.startLine ? `:${node.startLine}` : '';
            console.log(`  ${chalk.dim(node.kind.padEnd(12))}${node.name}${chalk.dim(loc)}`);
          }
          console.log();
        }
      }

      cg.destroy();
    } catch (err) {
      error(`impact failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * chimera affected [files...]
 *
 * Find test files affected by the given source files.
 * Traces dependency edges transitively to find test files that depend on changed code.
 *
 * Usage:
 *   git diff --name-only | chimera affected --stdin
 *   chimera affected src/lib/components/Editor.svelte src/routes/+page.svelte
 */
program
  .command('affected [files...]')
  .description('Find test files affected by changed source files')
  .option('-p, --path <path>', 'Project path')
  .option('--stdin', 'Read file list from stdin (one per line)')
  .option('-d, --depth <number>', 'Max dependency traversal depth', '5')
  .option('-f, --filter <glob>', 'Custom glob filter for test files (e.g. "e2e/*.spec.ts")')
  .option('-j, --json', 'Output as JSON')
  .option('-q, --quiet', 'Only output file paths, no decoration')
  .action(async (fileArgs: string[], options: { path?: string; stdin?: boolean; depth?: string; filter?: string; json?: boolean; quiet?: boolean }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isInitialized(projectPath)) {
        error(`Chimera not initialized in ${projectPath}`);
        process.exit(1);
      }

      // Collect changed files from args or stdin
      let changedFiles: string[] = [...(fileArgs || [])];

      if (options.stdin) {
        const stdinData = fs.readFileSync(0, 'utf-8');
        const stdinFiles = stdinData.split('\n').map(f => f.trim()).filter(Boolean);
        changedFiles.push(...stdinFiles);
      }

      if (changedFiles.length === 0) {
        if (!options.quiet) info('No files provided. Use file arguments or --stdin.');
        process.exit(0);
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = await CodeGraph.open(projectPath);
      const maxDepth = parseInt(options.depth || '5', 10);

      // Common test file patterns
      const defaultTestPatterns = [
        /\.spec\./,
        /\.test\./,
        /\/__tests__\//,
        /\/tests?\//,
        /\/e2e\//,
        /\/spec\//,
      ];

      // Custom filter pattern
      let customFilter: RegExp | null = null;
      if (options.filter) {
        // Convert glob to regex: ** → .+, * → [^/]*, . → \.
        const regex = options.filter
          .replace(/[+[\]{}()^$|\\]/g, '\\$&')
          .replace(/\./g, '\\.')
          .replace(/\*\*/g, '.+')
          .replace(/\*/g, '[^/]*');
        customFilter = new RegExp(regex);
      }

      function isTestFile(filePath: string): boolean {
        if (customFilter) return customFilter.test(filePath);
        return defaultTestPatterns.some(p => p.test(filePath));
      }

      // BFS to find all transitive dependents of changed files, filtered to test files
      const affectedTests = new Set<string>();
      const allDependents = new Set<string>();

      for (const file of changedFiles) {
        // If the changed file is itself a test file, include it
        if (isTestFile(file)) {
          affectedTests.add(file);
          continue;
        }

        // BFS through dependents
        const queue: Array<{ file: string; depth: number }> = [{ file, depth: 0 }];
        const visited = new Set<string>();
        visited.add(file);

        while (queue.length > 0) {
          const current = queue.shift()!;
          if (current.depth >= maxDepth) continue;

          const dependents = cg.getFileDependents(current.file);
          for (const dep of dependents) {
            if (visited.has(dep)) continue;
            visited.add(dep);
            allDependents.add(dep);

            if (isTestFile(dep)) {
              affectedTests.add(dep);
            } else {
              queue.push({ file: dep, depth: current.depth + 1 });
            }
          }
        }
      }

      const sortedTests = Array.from(affectedTests).sort();

      // Output
      if (options.json) {
        console.log(JSON.stringify({
          changedFiles,
          affectedTests: sortedTests,
          totalDependentsTraversed: allDependents.size,
        }, null, 2));
      } else if (options.quiet) {
        for (const t of sortedTests) console.log(t);
      } else {
        if (sortedTests.length === 0) {
          info('No test files affected by the changed files.');
        } else {
          console.log(chalk.bold(`\nAffected test files (${sortedTests.length}):\n`));
          for (const t of sortedTests) {
            console.log('  ' + chalk.cyan(t));
          }
          console.log();
        }
      }

      cg.destroy();
    } catch (err) {
      error(`Affected analysis failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * chimera install
 */
program
  .command('install')
  .description('Install codegraph MCP server into one or more agents (Claude Code, Cursor, Codex CLI, opencode, Hermes Agent)')
  .option('-t, --target <ids>', 'Target agent(s): comma-separated ids, or "auto"|"all"|"none". Default: prompt')
  .option('-l, --location <where>', 'Install location: "global" or "local". Default: prompt')
  .option('-y, --yes', 'Non-interactive: defaults to --location=global --target=auto, auto-allow on')
  .option('--no-permissions', 'Skip writing the auto-allow permissions list (Claude Code only)')
  .option('--print-config <id>', 'Print MCP config snippet for the named agent and exit (no file writes)')
  .action(async (opts: {
    target?: string;
    location?: string;
    yes?: boolean;
    permissions?: boolean;
    printConfig?: string;
  }) => {
    if (opts.printConfig) {
      const { getTarget, listTargetIds } = await import('../installer/targets/registry');
      const target = getTarget(opts.printConfig);
      if (!target) {
        const known = listTargetIds().join(', ');
        error(`Unknown target "${opts.printConfig}". Known: ${known}.`);
        process.exit(1);
      }
      const loc = (opts.location === 'local' ? 'local' : 'global') as 'global' | 'local';
      process.stdout.write(target.printConfig(loc));
      return;
    }

    const { runInstallerWithOptions } = await import('../installer');
    if (opts.location && opts.location !== 'global' && opts.location !== 'local') {
      error(`--location must be "global" or "local" (got "${opts.location}").`);
      process.exit(1);
    }
    try {
      // Commander's `--no-permissions` makes `opts.permissions === false`;
      // omitting the flag leaves it `true` (the positive-form default).
      // We MUST treat the default-true as "user did not override — let
      // the orchestrator prompt" and only forward an explicit `false`
      // (or `true` when --yes implies it). Otherwise the auto-allow
      // prompt is silently skipped on every interactive run.
      const explicitNoPermissions = opts.permissions === false;
      const autoAllow: boolean | undefined = explicitNoPermissions
        ? false
        : opts.yes
          ? true
          : undefined;

      await runInstallerWithOptions({
        target: opts.target,
        location: opts.location as 'global' | 'local' | undefined,
        autoAllow,
        yes: opts.yes,
      });
    } catch (err) {
      error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

/**
 * chimera uninstall
 *
 * Inverse of `install`. Removes the Chimera MCP server entry,
 * instructions block, and permissions from every agent (or a
 * `--target` subset). Prompts global-vs-local when not given. Does NOT
 * delete project graph data — that's `chimera graph uninit`.
 */
program
  .command('uninstall')
  .description('Remove codegraph from your agents (Claude Code, Cursor, Codex CLI, opencode, Hermes Agent)')
  .option('-t, --target <ids>', 'Target agent(s): comma-separated ids, or "all". Default: all')
  .option('-l, --location <where>', 'Uninstall location: "global" or "local". Default: prompt')
  .option('-y, --yes', 'Non-interactive: defaults to --location=global --target=all')
  .action(async (opts: {
    target?: string;
    location?: string;
    yes?: boolean;
  }) => {
    const { runUninstaller } = await import('../installer');
    if (opts.location && opts.location !== 'global' && opts.location !== 'local') {
      error(`--location must be "global" or "local" (got "${opts.location}").`);
      process.exit(1);
    }
    try {
      await runUninstaller({
        target: opts.target,
        location: opts.location as 'global' | 'local' | undefined,
        yes: opts.yes,
      });
    } catch (err) {
      error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

// Parse and run
await program.parseAsync(argv, { from: 'user' });

} // end main()

function isCliEntrypoint(): boolean {
  try {
    return !!process.argv[1] && fs.realpathSync(process.argv[1]) === import.meta.filename;
  } catch {
    return false;
  }
}

if (isCliEntrypoint()) {
  void runChimeraCli(process.argv.slice(2), { defaultToInstaller: true });
}
