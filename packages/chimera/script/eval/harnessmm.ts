#!/usr/bin/env bun

// HarnessMM evaluation driver (P0-6).
//
// Runs a frozen task dataset through `chimera run --format json` for one
// ablation group, then reports per-task success, full-factor token accounting,
// real USD cost, prefix-hash stability, and receipt coverage. The driver never
// guesses success from stdout text: a task is successful only when its verify
// command exits 0, or, without a verify command, when the CLI exits 0 and the
// stream carries no error event.
//
// Groups (mapped to config.experimental.harnessmm):
//   A0  kernel disabled (baseline)
//   A1  plans admitted, bypass disabled
//   A2  bypass enabled, at most one bypass per graph
//   A3  full kernel
//   A4  full kernel + abstain while the Work Brief has open questions
//
// Artifacts are written under .artifacts/harnessmm-eval/<stamp>/ (gitignored).

import { createHash } from "crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs"
import path from "path"
import { spawn } from "bun"

type Split = "TRAIN" | "VAL" | "TEST"
type Group = "A0" | "A1" | "A2" | "A3" | "A4"

type Task = {
  id: string
  split: Split
  prompt: string
  verify?: string
  cwd?: string
}

type Dataset = {
  version: 1
  name?: string
  tasks: Task[]
}

type Options = {
  group: Group
  runs: number
  dataset: string
  out?: string
  command: string
  model?: string
  agent?: string
  cwd: string
  timeoutMs: number
  budgetUSD?: number
  only?: string[]
  keepRaw: boolean
  strict: boolean
  dryRun: boolean
}

const GROUPS: Record<Group, Record<string, unknown>> = {
  A0: { enabled: false },
  // A1–A3 pin the abstain policy off so the production default (on) does not
  // silently collapse them into A4.
  A1: { enabled: true, bypass: false, abstainOnOpenQuestions: false },
  A2: { enabled: true, oncePerGraph: true, abstainOnOpenQuestions: false },
  A3: { enabled: true, abstainOnOpenQuestions: false },
  A4: { enabled: true, abstainOnOpenQuestions: true },
}

const SPLITS: readonly Split[] = ["TRAIN", "VAL", "TEST"]
const PACKAGE_DIR = path.resolve(import.meta.dir, "..", "..")
const DEFAULT_OUT_ROOT = path.join(PACKAGE_DIR, ".artifacts", "harnessmm-eval")

const USAGE = `Usage: bun script/eval/harnessmm.ts [options]

  --group <A0|A1|A2|A3|A4>   ablation group (default A0)
  --runs <n>                 repetitions per task (default 3)
  --dataset <path>           frozen dataset JSON (default script/eval/harnessmm-dataset.example.json)
  --out <dir>                artifact directory (default .artifacts/harnessmm-eval/<stamp>)
  --command <cmd>            CLI invocation (default "bun src/index.ts")
  --model <provider/model>   model passed to run (optional)
  --agent <name>             agent passed to run (optional)
  --cwd <dir>                working directory for tasks without their own
  --timeout <ms>             per-run timeout (default 600000)
  --budget-usd <n>           stop before exceeding cumulative reported cost
  --tasks <id,id>            only these task ids
  --no-raw                   do not keep raw JSON event streams
  --strict                   exit 1 when a task fails, a receipt is missing, or a verify check fails
  --dry-run                  validate the dataset and print the plan only
  --help                     show this message`

function fail(message: string): never {
  console.error(`error: ${message}`)
  process.exit(2)
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    group: "A0",
    runs: 3,
    dataset: path.join(import.meta.dir, "harnessmm-dataset.example.json"),
    command: "bun src/index.ts",
    cwd: process.cwd(),
    timeoutMs: 600_000,
    keepRaw: true,
    strict: false,
    dryRun: false,
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    const value = () => {
      const next = argv[++index]
      if (next === undefined) fail(`${arg} requires a value`)
      return next
    }
    switch (arg) {
      case "--group": {
        const group = value()
        if (!(group in GROUPS)) fail(`unknown group ${group}`)
        opts.group = group as Group
        break
      }
      case "--runs":
        opts.runs = Number(value())
        if (!Number.isInteger(opts.runs) || opts.runs < 1) fail("--runs must be a positive integer")
        break
      case "--dataset":
        opts.dataset = path.resolve(value())
        break
      case "--out":
        opts.out = path.resolve(value())
        break
      case "--command":
        opts.command = value()
        break
      case "--model":
        opts.model = value()
        break
      case "--agent":
        opts.agent = value()
        break
      case "--cwd":
        opts.cwd = path.resolve(value())
        break
      case "--timeout":
        opts.timeoutMs = Number(value())
        if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) fail("--timeout must be positive milliseconds")
        break
      case "--budget-usd":
        opts.budgetUSD = Number(value())
        if (!Number.isFinite(opts.budgetUSD) || opts.budgetUSD <= 0) fail("--budget-usd must be a positive number")
        break
      case "--tasks":
        opts.only = value()
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
        break
      case "--no-raw":
        opts.keepRaw = false
        break
      case "--strict":
        opts.strict = true
        break
      case "--dry-run":
        opts.dryRun = true
        break
      case "--help":
      case "-h":
        console.log(USAGE)
        process.exit(0)
      default:
        fail(`unknown argument ${arg}\n\n${USAGE}`)
    }
  }
  return opts
}

function readDataset(file: string): { dataset: Dataset; hash: string; bytes: number } {
  if (!existsSync(file)) fail(`dataset not found: ${file}`)
  const raw = readFileSync(file)
  const hash = createHash("sha256").update(raw).digest("hex")
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString("utf8"))
  } catch (error) {
    fail(`dataset is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.tasks))
    fail("dataset must be { version: 1, tasks: [...] }")
  const tasks = parsed.tasks.map((item, index) => validateTask(item, index))
  const seen = new Set<string>()
  for (const task of tasks) {
    if (seen.has(task.id)) fail(`duplicate task id ${task.id}`)
    seen.add(task.id)
  }
  return { dataset: { version: 1, name: typeof parsed.name === "string" ? parsed.name : undefined, tasks }, hash, bytes: raw.length }
}

function validateTask(value: unknown, index: number): Task {
  if (!isRecord(value)) fail(`task #${index} is not an object`)
  const { id, split, prompt, verify, cwd } = value
  if (typeof id !== "string" || id.length === 0) fail(`task #${index} needs a non-empty id`)
  if (typeof split !== "string" || !SPLITS.includes(split as Split))
    fail(`task ${id} split must be one of ${SPLITS.join(", ")}`)
  if (typeof prompt !== "string" || prompt.length === 0) fail(`task ${id} needs a prompt`)
  if (verify !== undefined && typeof verify !== "string") fail(`task ${id} verify must be a string`)
  if (cwd !== undefined && typeof cwd !== "string") fail(`task ${id} cwd must be a string`)
  return { id, split: split as Split, prompt, verify, cwd }
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function splitCommand(input: string): string[] {
  const out: string[] = []
  let current = ""
  let quote: '"' | "'" | undefined
  let started = false
  for (const char of input) {
    if (quote) {
      if (char === quote) quote = undefined
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (/\s/.test(char)) {
      if (started || current.length > 0) {
        out.push(current)
        current = ""
        started = false
      }
      continue
    }
    current += char
  }
  if (quote) fail(`unterminated quote in --command: ${input}`)
  if (started || current.length > 0) out.push(current)
  return out
}

function configContent(group: Group): string {
  const base = process.env.OPENCODE_CONFIG_CONTENT
  let parsed: Record<string, any> = {}
  if (base) {
    try {
      const decoded = JSON.parse(base)
      if (isRecord(decoded)) parsed = decoded
    } catch {
      fail("OPENCODE_CONFIG_CONTENT is not valid JSON; refusing to overwrite it")
    }
  }
  const experimental = isRecord(parsed.experimental) ? parsed.experimental : {}
  return JSON.stringify({ ...parsed, experimental: { ...experimental, harnessmm: GROUPS[group] } })
}

type SpawnResult = {
  exitCode: number
  stdout: string
  stderr: string
  durationMs: number
  timedOut: boolean
}

async function runProcess(input: {
  cmd: string[]
  cwd: string
  env: Record<string, string | undefined>
  timeoutMs: number
}): Promise<SpawnResult> {
  const started = Date.now()
  const proc = spawn({
    cmd: input.cmd,
    cwd: input.cwd,
    env: input.env,
    stdout: "pipe",
    stderr: "pipe",
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    proc.kill()
  }, input.timeoutMs)
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(timer)
  return { exitCode, stdout, stderr, durationMs: Date.now() - started, timedOut }
}

function shellCommand(command: string): string[] {
  return process.platform === "win32"
    ? ["powershell", "-NoProfile", "-NonInteractive", "-Command", command]
    : ["bash", "-lc", command]
}

type EventRecord = {
  type: string
  [key: string]: any
}

type ParsedRun = {
  sessionID?: string
  prefixHashes: string[]
  tokens: { input: number; cacheRead: number; cacheWrite: number; output: number; reasoning: number; total: number }
  usd: number
  steps: number
  finishReasons: string[]
  toolCalls: number
  toolCallsByTool: Record<string, number>
  shellCalls: number
  shellMissingExit: number
  shellNonZero: number
  errors: string[]
  retries: number
  text: string
  events: number
  malformedLines: number
}

function parseEvents(stdout: string, run: ParsedRun): void {
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("{")) continue
    let event: EventRecord
    try {
      const decoded = JSON.parse(trimmed)
      if (!isRecord(decoded) || typeof decoded.type !== "string") {
        run.malformedLines++
        continue
      }
      event = decoded as EventRecord
    } catch {
      run.malformedLines++
      continue
    }
    run.events++
    if (typeof event.sessionID === "string") run.sessionID ??= event.sessionID
    switch (event.type) {
      case "prompt_stats": {
        const fingerprints = event.stats?.fingerprints
        // Prefix stability is a property of the system bytes and the wire tool
        // array only; the chained `request` id also folds history, runtime and
        // the current message, which change every step by design.
        if (typeof fingerprints?.system === "string" && typeof fingerprints?.tools === "string")
          run.prefixHashes.push(`${fingerprints.system}:${fingerprints.tools}`)
        break
      }
      case "step_finish": {
        const part = event.part
        run.steps++
        if (typeof part?.reason === "string") run.finishReasons.push(part.reason)
        if (typeof part?.cost === "number" && Number.isFinite(part.cost)) run.usd += part.cost
        const tokens = part?.tokens
        if (isRecord(tokens)) {
          const add = (key: keyof ParsedRun["tokens"], value: unknown) => {
            if (typeof value === "number" && Number.isFinite(value)) run.tokens[key] += value
          }
          add("input", tokens.input)
          add("cacheRead", tokens.cache?.read)
          add("cacheWrite", tokens.cache?.write)
          add("output", tokens.output)
          add("reasoning", tokens.reasoning)
          add("total", tokens.total)
        }
        break
      }
      case "tool_use": {
        const part = event.part
        run.toolCalls++
        if (typeof part?.tool === "string") {
          run.toolCallsByTool[part.tool] = (run.toolCallsByTool[part.tool] ?? 0) + 1
          if (part.tool === "bash") {
            run.shellCalls++
            const receipt = part.state?.metadata?.harnessmm
            const exitCode = receipt?.exitCode
            if (typeof exitCode === "number") {
              if (exitCode !== 0) run.shellNonZero++
            } else if (receipt?.outcome !== "interrupted" && receipt?.outcome !== "timeout") {
              run.shellMissingExit++
            }
          }
        }
        break
      }
      case "text": {
        if (typeof event.part?.text === "string") run.text += event.part.text
        break
      }
      case "error": {
        const message = event.error?.message ?? event.message ?? "unknown error"
        run.errors.push(String(message))
        break
      }
      case "retry": {
        run.retries++
        break
      }
    }
  }
}

function emptyRun(): ParsedRun {
  return {
    prefixHashes: [],
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0 },
    usd: 0,
    steps: 0,
    finishReasons: [],
    toolCalls: 0,
    toolCallsByTool: {},
    shellCalls: 0,
    shellMissingExit: 0,
    shellNonZero: 0,
    errors: [],
    retries: 0,
    text: "",
    events: 0,
    malformedLines: 0,
  }
}

function stddev(values: number[]): number {
  if (values.length < 2) return 0
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length
  return Math.sqrt(variance)
}

function cv(values: number[]): number | null {
  if (values.length < 2) return null
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  return mean === 0 ? null : stddev(values) / mean
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-")
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const { dataset, hash, bytes } = readDataset(opts.dataset)
  const selected = opts.only
    ? dataset.tasks.filter((task) => opts.only!.some((id) => task.id === id))
    : dataset.tasks
  if (selected.length === 0) fail("no tasks selected")
  if (opts.only) {
    const unknown = opts.only.filter((id) => !dataset.tasks.some((task) => task.id === id))
    if (unknown.length > 0) fail(`unknown task ids: ${unknown.join(", ")}`)
  }

  const splitCounts = SPLITS.map((split) => `${split}=${selected.filter((task) => task.split === split).length}`).join(" ")
  console.log(`dataset ${dataset.name ?? path.basename(opts.dataset)} sha256=${hash}`)
  console.log(`tasks=${selected.length} (${splitCounts}) runs=${opts.runs} group=${opts.group}`)
  console.log(`config experimental.harnessmm = ${JSON.stringify(GROUPS[opts.group])}`)
  if (opts.dryRun) {
    for (const task of selected) console.log(`- ${task.id} [${task.split}]${task.verify ? " verify" : ""}`)
    return
  }

  const outDir = opts.out ?? path.join(DEFAULT_OUT_ROOT, stamp())
  mkdirSync(outDir, { recursive: true })
  const rawDir = path.join(outDir, "raw")
  if (opts.keepRaw) mkdirSync(rawDir, { recursive: true })

  const baseCmd = splitCommand(opts.command)
  const env = { ...process.env, OPENCODE_CONFIG_CONTENT: configContent(opts.group) }

  const records: Array<Record<string, unknown>> = []
  const startedAt = new Date().toISOString()
  let spent = 0
  let stopped: "budget" | undefined

  outer: for (let run = 1; run <= opts.runs; run++) {
    for (const task of selected) {
      if (opts.budgetUSD !== undefined && spent >= opts.budgetUSD) {
        stopped = "budget"
        break outer
      }
      const cwd = task.cwd ? path.resolve(path.dirname(opts.dataset), task.cwd) : opts.cwd
      const cmd = [...baseCmd, "run", "--format", "json"]
      if (opts.model) cmd.push("--model", opts.model)
      if (opts.agent) cmd.push("--agent", opts.agent)
      cmd.push(task.prompt)
      const parsed = emptyRun()
      const result = await runProcess({ cmd, cwd, env, timeoutMs: opts.timeoutMs })
      parseEvents(result.stdout, parsed)
      spent += parsed.usd

      let verifyExitCode: number | null = null
      if (task.verify) {
        const verify = await runProcess({
          cmd: shellCommand(task.verify),
          cwd,
          env: process.env,
          timeoutMs: Math.min(opts.timeoutMs, 120_000),
        })
        verifyExitCode = verify.exitCode
      }
      const success =
        !result.timedOut &&
        parsed.errors.length === 0 &&
        (verifyExitCode !== null ? verifyExitCode === 0 : result.exitCode === 0)

      const prefixStable = parsed.prefixHashes.length > 0 && new Set(parsed.prefixHashes).size === 1
      const record = {
        taskID: task.id,
        split: task.split,
        run,
        cwd,
        sessionID: parsed.sessionID,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        verifyExitCode,
        success,
        durationMs: result.durationMs,
        tokens: parsed.tokens,
        usd: parsed.usd,
        steps: parsed.steps,
        finishReasons: parsed.finishReasons,
        prefixHashes: parsed.prefixHashes,
        prefixRecorded: parsed.prefixHashes.length > 0,
        prefixStable,
        toolCalls: parsed.toolCalls,
        toolCallsByTool: parsed.toolCallsByTool,
        shell: {
          calls: parsed.shellCalls,
          missingExit: parsed.shellMissingExit,
          nonZero: parsed.shellNonZero,
        },
        retries: parsed.retries,
        errors: parsed.errors,
        events: parsed.events,
        malformedLines: parsed.malformedLines,
        text: parsed.text.slice(0, 4_000),
        stderr: result.stderr.slice(-4_000),
      }
      records.push(record)
      writeFileSync(path.join(outDir, "records.jsonl"), JSON.stringify(record) + "\n", { flag: "a" })
      if (opts.keepRaw) {
        const name = `${task.id.replace(/[^a-zA-Z0-9._-]/g, "_")}-run${run}.jsonl`
        writeFileSync(path.join(rawDir, name), result.stdout)
      }
      console.log(
        `run ${run}/${opts.runs} ${task.id}: ${success ? "ok" : "FAIL"} ` +
          `tokens=${parsed.tokens.input}+${parsed.tokens.cacheRead}/${parsed.tokens.cacheWrite}/${parsed.tokens.output} ` +
          `usd=${parsed.usd.toFixed(6)} prefix=${prefixStable ? "stable" : parsed.prefixHashes.length ? "drift" : "missing"} ` +
          `shell=${parsed.shellCalls}` +
          (parsed.shellMissingExit ? ` missing-exit=${parsed.shellMissingExit}` : "") +
          ` (${result.durationMs}ms)`,
      )
    }
  }

  const perTask = selected.map((task) => {
    const rows = records.filter((record) => record.taskID === task.id)
    const costs = rows.map((row) => Number((row as any).usd))
    return {
      taskID: task.id,
      split: task.split,
      runs: rows.length,
      successRate: rows.length === 0 ? 0 : rows.filter((row) => row.success === true).length / rows.length,
      meanUSD: mean(costs),
      cvUSD: cv(costs),
      meanInput: mean(rows.map((row) => Number((row as any).tokens.input))),
      meanCacheRead: mean(rows.map((row) => Number((row as any).tokens.cacheRead))),
      meanCacheWrite: mean(rows.map((row) => Number((row as any).tokens.cacheWrite))),
      meanOutput: mean(rows.map((row) => Number((row as any).tokens.output))),
      prefixStableAll: rows.length > 0 && rows.every((row) => row.prefixStable === true),
    }
  })

  const runTotals = Array.from({ length: opts.runs }, (_, index) => {
    const rows = records.filter((record) => record.run === index + 1)
    return {
      run: index + 1,
      tasks: rows.length,
      successes: rows.filter((row) => row.success === true).length,
      usd: rows.reduce((sum, row) => sum + Number((row as any).usd), 0),
      input: rows.reduce((sum, row) => sum + Number((row as any).tokens.input), 0),
      cacheRead: rows.reduce((sum, row) => sum + Number((row as any).tokens.cacheRead), 0),
      cacheWrite: rows.reduce((sum, row) => sum + Number((row as any).tokens.cacheWrite), 0),
      output: rows.reduce((sum, row) => sum + Number((row as any).tokens.output), 0),
    }
  }).filter((row) => row.tasks > 0)

  const summary = {
    version: 1,
    group: opts.group,
    config: GROUPS[opts.group],
    dataset: {
      path: path.basename(opts.dataset),
      sha256: hash,
      bytes,
      tasks: selected.length,
      splits: Object.fromEntries(SPLITS.map((split) => [split, selected.filter((task) => task.split === split).length])),
    },
    command: opts.command,
    model: opts.model ?? null,
    agent: opts.agent ?? null,
    runs: opts.runs,
    startedAt,
    finishedAt: new Date().toISOString(),
    stopped: stopped ?? null,
    records: records.length,
    successRate: records.length === 0 ? 0 : records.filter((record) => record.success === true).length / records.length,
    usd: records.reduce((sum, record) => sum + Number((record as any).usd), 0),
    tokens: {
      input: records.reduce((sum, record) => sum + Number((record as any).tokens.input), 0),
      cacheRead: records.reduce((sum, record) => sum + Number((record as any).tokens.cacheRead), 0),
      cacheWrite: records.reduce((sum, record) => sum + Number((record as any).tokens.cacheWrite), 0),
      output: records.reduce((sum, record) => sum + Number((record as any).tokens.output), 0),
    },
    costCV: cv(runTotals.map((row) => row.usd)),
    runTotals,
    perTask,
    receipts: {
      shellCalls: records.reduce((sum, record) => sum + Number((record as any).shell.calls), 0),
      shellMissingExit: records.reduce((sum, record) => sum + Number((record as any).shell.missingExit), 0),
      prefixRecorded: records.length === 0 ? 0 : records.filter((record) => record.prefixRecorded === true).length,
      prefixStable: records.length === 0 ? 0 : records.filter((record) => record.prefixStable === true).length,
    },
    malformedLines: records.reduce((sum, record) => sum + Number((record as any).malformedLines), 0),
  }
  writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(summary, null, 2))
  writeFileSync(
    path.join(outDir, "manifest.json"),
    JSON.stringify(
      {
        argv: process.argv.slice(2),
        platform: process.platform,
        node: process.version,
        bun: process.versions.bun,
        cwd: process.cwd(),
        out: outDir,
      },
      null,
      2,
    ),
  )

  console.log("")
  console.log(`success ${(summary.successRate * 100).toFixed(1)}% over ${records.length} runs`)
  console.log(`usd ${summary.usd.toFixed(6)} costCV=${summary.costCV === null ? "n/a" : (summary.costCV * 100).toFixed(1) + "%"}`)
  console.log(
    `receipts shell=${summary.receipts.shellCalls} missing-exit=${summary.receipts.shellMissingExit} ` +
      `prefix=${summary.receipts.prefixRecorded}/${records.length} stable=${summary.receipts.prefixStable}/${records.length}`,
  )
  if (stopped) console.log("stopped: budget exhausted")
  console.log(`artifacts ${outDir}`)

  if (opts.strict) {
    const failed = records.filter((record) => record.success !== true)
    if (failed.length > 0) {
      console.error(`strict: ${failed.length} run(s) failed`)
      process.exit(1)
    }
    if (summary.receipts.shellMissingExit > 0 || summary.receipts.prefixRecorded !== records.length) {
      console.error("strict: receipt coverage incomplete")
      process.exit(1)
    }
  }
}

await main()
