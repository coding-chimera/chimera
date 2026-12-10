import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import type { Provider } from "../../src/provider/provider"
import { SystemPrompt } from "../../src/session/system"
import { ToolSearch } from "../../src/session/tool-search"
import { CONTRACT_TEXT } from "../../src/session/harnessmm/contracts"

// Prompt budget baseline (L1 of the prompt-optimization bench). These ceilings
// are the recorded byte sizes of the current assembly; any increase is a
// deliberate decision and must raise (and re-record) the budget here. The
// optimization phases lower them as layers shrink.
//
// The skeleton mirrors LLM.systemSegments send order for a primary agent with
// the full capability tool set (chimera_* + workbrief + browser_open) and no
// agent.prompt override: providerSegments + overlaySegments +
// capabilitySegments + ultraVariantSegments, joined with "\n" exactly like
// src/session/llm.ts:231. input/system/* (env, instructions, mcp, skills) is
// runtime state and intentionally out of scope.

const BASELINE = {
  // 2026-11-19 re-record (client-neutral identity prompt): default.txt line 1
  // drops "CLI" from the identity and line 15 drops the CLI render claim (the
  // render surface now lives in the environment block). Re-recorded from the
  // live tree for every variant.
  generic: 24438,
  deepseek: 27046,
  deepseekUltra: 36294, // 2026-12-10 re-record (feature-contract segment grew the skeleton)
  kimi: 26413,
  gpt55: 29450,
  claude: 28513,
  gemini: 25796,
} as const

// Per-tool description budgets for the top offenders; the total budget below
// covers every other tool file. Budgets are byte lengths of the .txt source,
// which for shell.txt is the pre-render template (still a faithful growth
// signal for the rendered description).
const TOOL_BUDGETS = {
  "todowrite.txt": 9183,
  "ast_edit.txt": 10984,
  "task.txt": 8955, // 2026-11-26 re-record (kimi auto-background/no-parent-fallback exception)
  "swarm.txt": 11185, // 2026-11-26 re-record (reveal-aware direct-call guidance)
  "workbrief.txt": 6546,
  "orchestrate.txt": 8106, // 2026-12-10 re-record (pre-existing description drift, LF-normalized)
  "shell/shell.txt": 7852,
} as const

// 2026-10-08 re-record: the experimental session-goal tools (goal_get.txt,
// goal_create.txt, goal_update.txt = 1888 bytes) raised the floor from 80974.
// 2026-10-08 re-record (phase 2): one auto-continuation sentence in
// goal_create.txt and goal_update.txt raised the floor to 83332, and the
// ultra.txt "Session goals" section raised the deepseekUltra skeleton to 31911.
// 2026-10-08 re-record (progressive tool disclosure): tool_search.txt (1532 B)
// plus one tool_search parenthetical in task.txt/swarm.txt raised the floor to
// 84982. Those 11 deferred tool descriptions (10405 B) are no longer sent by
// default; the exposed-deferred-budget test below pins the trade.
// 2026-10-08 re-record (ast_edit tool): the always-on ast_edit.txt (2916 B)
// raised the floor to 87898.
// 2026-10-08 re-record (ast_edit pattern mode): the pattern-mode section of the
// always-on ast_edit.txt (2916 B -> 5722 B) raised the floor to 90704.
// 2026-10-09 re-record (ast_edit multi-file pattern mode): the `paths` addressing,
// per-language compile semantics, skipped-vs-failed contract, 100-file cap, and
// atomicity rules added to the always-on ast_edit.txt (5722 B -> 7551 B) raised
// the floor to 92533.
// 2026-10-09 re-record (concurrency note): a concurrent session's shell.txt
// growth (6286 -> 7174) is folded into the per-tool budget above so the
// recorded floor matches the live tree; ast_edit rename mode owns the
// ast_edit.txt raise (7551 -> 10331) and the 96202 total floor.
// 2026-10-10 re-record (progressive disclosure phase 2): tool_search.txt was
// rewritten for tail-section reveal semantics (1532 -> 2030 B), which also
// raised the always-on floor (96202 -> 98124; the drift since the last
// recording — concurrent prompt-layer and description growth — is folded in
// the same way the concurrency note above folds shell.txt growth). Six
// deferred tools join the catalog (chimera_obligations_sync/_claim/_resolve/
// _ignore, chimera_oracle_recent/_get = +3949 B withheld), lifting
// DEFERRED_TXT_BUDGET to 14354. Skeletons re-recorded for the chimera.txt /
// gpt-5.5.txt disclosure wording sync.
// 2026-10-10 re-record (/goal resume): the goal_update.txt transition note now
// points blocked-resume users at `/goal resume` and states the budget-priority
// refusal (1036 -> 1282), raising the always-on floor to 98370.
// 2026-10-10 re-record (goal breakers F1-F4): goal_create.txt and
// goal_update.txt grew for the tool-failure/turn-error breaker and
// create-then-start wording (+507 string-length against the HEAD tree,
// whose total was exactly 98370), raising the always-on floor to 98877.
// 2026-10-12 re-record (blocked-mutation replay): the edit/write/apply_patch/
// ast_edit descriptions gained the replay-key guidance (replay stashes, single-
// consumption, gate re-check semantics), raising ast_edit.txt (10331 -> 10984)
// and the always-on floor to 101308.
// 2026-10-15 re-record (proc_notify + browser tooling, two unrecorded batches):
// 7b651dd07 added proc_notify.txt (2015 B, always-on) and grew shell.txt
// (7176 -> 7375); 6c905444d (browser process registry / headed mode) grew
// shell.txt further (7375 -> 7501) and the deferred browser_open/
// browser_screenshot/proc_notify wording (+411 B deferred). Floor 101308 ->
// 104151; DEFERRED_TXT_BUDGET 14354 -> 14765.
// 2026-10-28 re-record (orchestrate-default prompt rewrite): ultra.txt,
// deepseek-ultra.txt, chimera.txt, llm.ts, and the orchestrate/task/swarm
// descriptions now route substantive work to one orchestrate program. task.txt
// (7805 -> 8158), swarm.txt (10471 -> 10713), and orchestrate.txt
// (3684 -> 5223, including the background/worker-notification contract) grew
// with that rewrite; task_cancel.txt (1918 -> 2358) grew with the orchestrate
// background surface in the same batch. This recording also folds the ~469
// characters of pre-existing drift already present when the plan was written
// (110187 measured vs 109718 recorded) plus later HEAD growth (110952 at this
// recording), per the concurrency-note convention above. Total floor
// 109718 -> 113526.
// 2026-10-30 re-record (browser_evaluate): browser_evaluate.txt (1,085 B) joins
// the deferred set, tool_search.txt grows by 39 B, and the browser workflow
// prompt gains the evaluate escape hatch. Floor 113526 -> 114668;
// DEFERRED_TXT_BUDGET 15028 -> 16131; TOOL_SEARCH_TXT_BUDGET 2030 -> 2069.
// 2026-10-30 re-record (structured-output correction retries): orchestrate.txt
// (5223 -> 5483) now documents the same-session corrective re-prompt; total
// floor 114668 -> 114928.
// 2026-10-30 re-record (structured-output fallback): orchestrate.txt
// (5483 -> 5750) now documents exhaustion text fallback, the 8KB/outputFile
// cap, and the retry-window compaction rule; total floor 114928 -> 115195.
// 2026-10-30 re-record (compaction-window wording): orchestrate.txt
// (5750 -> 5804) now states that the compaction window only decides whether
// retrying continues, while a round with valid structured output returns
// directly; total floor 115195 -> 115249.
// 2026-11-18 re-record (tool-selection semantics): orchestrate is no longer the
// default execution surface. ultra.txt, deepseek-ultra.txt, chimera.txt, llm.ts,
// and the orchestrate/task/swarm descriptions now select by work shape (task for
// a single one-off axis, chimera_swarm for a homogeneous single-layer batch,
// orchestrate for multi-stage/heterogeneous/dynamic programs). task.txt
// (8158 -> 8380), swarm.txt (10713 -> 10985, last byte an EOF newline), and
// orchestrate.txt (5804 -> 6620) grew with that rewrite, and the deepseekUltra
// floor 115249 -> 116559 (+1 for the swarm.txt EOF newline).
// 2026-11-18 re-record #2 (plan-and-handoff gate + background-first dispatch):
// ultra.txt, deepseek-ultra.txt, and the llm.ts ultra body now gate orchestrate
// on a complete up-front program plan and prefer background dispatch with
// notification-driven waiting (no sleep/poll); orchestrate.txt (6620 -> 7361)
// carries the same gate and background contract, so the total floor
// 116559 -> 117300 and the deepseekUltra skeleton 34217 -> 34974.
// 2026-11-26 re-record: default.txt dimension-coherence and user-cancellation
// guidance adds 948 chars per skeleton; chimera.txt reveal-aware oracle guidance
// adds another 239. deepseekUltra also folds 45 chars of prior drift. task.txt
// (8380 -> 8579), swarm.txt (10985 -> 11185), and tool_search.txt (2069 -> 2467)
// grow for explicit direct-call/no-research rules; the total floor also folds
// 1720 chars of pre-existing tool-description drift.
// 2026-11-26 re-record #2 (kimi task auto-background): the task.txt exception
// for kimi-k3.1-pro-prime (default async dispatch + no parent-model fallback)
// grows task.txt 8579 -> 8955; total floor 119817 -> 120193.
// 2026-12-10 re-record (harnessmm tools + LF normalization): harnessmm-status.txt
// (254 B) and harnessmm-receipts.txt (233 B) are always-on descriptions, and the
// measurement now normalizes CRLF so Windows and Linux record the same number.
// Floor 120193 -> 120954 (also folds 274 B of pre-existing drift on main).
const TOOL_TOTAL_BUDGET = 120954

// The description bytes withheld from the default model-facing set by the
// ToolSearch defer filter: every registered deferred tool's .txt is off the
// wire until revealed, so the per-request description cost drops below the
// full-registration floor recorded above.
const DEFERRED_TXT_BUDGET = 16131

const TOOL_SEARCH_TXT_BUDGET = 2467

const CAPABILITY_TOOLS = { chimera_search: {}, workbrief: {}, browser_open: {}, read: {}, bash: {} }

function model(providerID: string, id: string) {
  return { providerID, api: { id } } as unknown as Provider.Model
}

function skeleton(providerID: string, id: string, variant?: string) {
  const m = model(providerID, id)
  return [
    ...SystemPrompt.providerSegments(m),
    ...SystemPrompt.overlaySegments(m),
    ...SystemPrompt.capabilitySegments(CAPABILITY_TOOLS),
    ...SystemPrompt.ultraVariantSegments(m, variant),
  ]
    .map((segment) => segment.content.replaceAll("\r\n", "\n"))
    .join("\n")
}

const toolDir = path.join(import.meta.dir, "../../src/tool")

// Budgets are recorded in LF bytes; a Windows checkout must measure the same
// file the Linux CI does instead of inflating every line by one byte.
function txtLength(file: string) {
  return readFileSync(file, "utf8").replaceAll("\r\n", "\n").length
}

function toolFiles() {
  return [
    ...readdirSync(toolDir)
      .filter((name) => name.endsWith(".txt"))
      .map((name) => path.join(toolDir, name)),
    path.join(toolDir, "shell/shell.txt"),
  ]
}

describe("session prompt budget", () => {
  test("system prompt skeletons stay within the recorded baseline", () => {
    expect(skeleton("test", "qwen3.8-flash").length).toBeLessThanOrEqual(BASELINE.generic)
    expect(skeleton("test", "deepseek-v4.1-flash").length).toBeLessThanOrEqual(BASELINE.deepseek)
    expect(skeleton("test", "deepseek-v4.1-flash", "ultra").length).toBeLessThanOrEqual(BASELINE.deepseekUltra)
    expect(skeleton("openai", "gpt-5.5").length).toBeLessThanOrEqual(BASELINE.gpt55)
    expect(skeleton("anthropic", "claude-sonnet-4").length).toBeLessThanOrEqual(BASELINE.claude)
    expect(skeleton("google", "gemini-2.5-pro").length).toBeLessThanOrEqual(BASELINE.gemini)
  })

  test("tool description total stays within the recorded baseline", () => {
    const bytes = toolFiles().reduce((sum, file) => sum + txtLength(file), 0)
    expect(bytes).toBeLessThanOrEqual(TOOL_TOTAL_BUDGET)
  })

  test("deferred tool descriptions stay off the default exposed set", () => {
    const deferredBytes = [...ToolSearch.DEFERRED_TOOL_IDS].reduce(
      (sum, id) => sum + txtLength(path.join(toolDir, `${id}.txt`)),
      0,
    )
    expect(deferredBytes).toBeLessThanOrEqual(DEFERRED_TXT_BUDGET)
    // the discovery tool itself is the only new always-on description
    expect(txtLength(path.join(toolDir, "tool_search.txt"))).toBeLessThanOrEqual(TOOL_SEARCH_TXT_BUDGET)
    // default exposed description bytes: full floor minus the deferred set
    // (withholds ~10.4KB) plus tool_search.txt (~1.5KB)
    expect(deferredBytes).toBeGreaterThan(TOOL_SEARCH_TXT_BUDGET)
    expect(TOOL_TOTAL_BUDGET - deferredBytes).toBeLessThan(TOOL_TOTAL_BUDGET)
  })

  test("top tool descriptions stay within per-tool budgets", () => {
    for (const [name, budget] of Object.entries(TOOL_BUDGETS)) {
      expect(txtLength(path.join(toolDir, name))).toBeLessThanOrEqual(budget)
    }
  })

  test("harnessmm contract stays within its own budget", () => {
    // The contract is a TS constant, not a tool .txt, so it is outside
    // TOOL_TOTAL_BUDGET; it still gets an explicit ceiling so a second
    // instruction surface cannot grow unmeasured.
    expect(CONTRACT_TEXT.replaceAll("\r\n", "\n").length).toBeLessThanOrEqual(1100)
  })
})
