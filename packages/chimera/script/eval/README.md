# HarnessMM evaluation driver

`harnessmm.ts` runs a frozen task dataset through `chimera run --format json` and reports, per task and per run, success, full-factor token accounting (input, cache read, cache write, output, reasoning), real USD cost, prefix-hash stability, and receipt coverage. It never infers success from assistant text.

## Groups

The driver sets `experimental.harnessmm` through `OPENCODE_CONFIG_CONTENT` for each child process:

| Group | Configuration | Purpose |
| --- | --- | --- |
| `A0` | `{ enabled: false }` | Baseline; every path stays byte-identical to the pre-feature behavior. |
| `A1` | `{ enabled: true, bypass: false, abstainOnOpenQuestions: false }` | Plans compile and admit, but the model executes every step. |
| `A2` | `{ enabled: true, oncePerGraph: true, abstainOnOpenQuestions: false }` | At most one bypass per compiled graph, then the rest of the graph is discarded. |
| `A3` | `{ enabled: true, abstainOnOpenQuestions: false }` | Full MVP kernel without the open-question abstain policy. |
| `A4` | `{ enabled: true, abstainOnOpenQuestions: true }` | Full kernel plus the open-question abstain policy. |

A0 must be measured before A1–A4: its cost variation coefficient is the reproducibility floor.

## Dataset

```json
{
  "version": 1,
  "name": "harnessmm-mvp",
  "tasks": [
    {
      "id": "task-1",
      "split": "TEST",
      "prompt": "...",
      "verify": "bun -e \"process.exit(0)\"",
      "cwd": "optional/relative/to/dataset"
    }
  ]
}
```

- `id` must be unique; `split` is `TRAIN`, `VAL`, or `TEST`.
- `verify` is optional. When present, it runs through PowerShell on Windows and `bash` elsewhere, and exit code 0 is the only success signal.
- Without `verify`, success requires CLI exit 0 and no error event.
- The bundled `harnessmm-dataset.example.json` is a smoke dataset, not the frozen benchmark. Freeze the real 20/20/60 set separately, commit its hash in the experiment record, and pass it with `--dataset`.
- Per the design decision on evaluation spend, use real provider calls only for `TEST`, cap them with `--budget-usd`, and stop rather than silently degrading to a simulated provider.

## Commands

```powershell
bun script/eval/harnessmm.ts --group A0 --runs 3 --dry-run
bun script/eval/harnessmm.ts --group A0 --runs 3 --dataset path/to/frozen.json
bun script/eval/harnessmm.ts --group A3 --runs 3 --dataset path/to/frozen.json --budget-usd 5
```

Defaults: `--command "bun src/index.ts"`, `--runs 3`, 10-minute timeout per run, artifacts under `.artifacts/harnessmm-eval/<stamp>/` (gitignored).

## Artifacts

- `summary.json`: group configuration, dataset hash, split counts, per-run totals, per-task means and cost CV, receipt coverage.
- `records.jsonl`: one row per task/run with tokens, USD, prefix hashes, tool-call counts, shell receipt coverage, errors, and the truncated final text.
- `raw/<task>-run<n>.jsonl`: the unmodified JSON event stream, unless `--no-raw`.
- `manifest.json`: invocation metadata.

## Checks

The summary distinguishes three receipt properties:

- `receipts.shellMissingExit`: completed `bash` calls whose host receipt carries no numeric exit code. Interrupted and timed-out calls are excluded.
- `receipts.prefixRecorded`: runs whose JSON stream contained at least one prompt-stats fingerprint.
- `receipts.prefixStable`: runs where every prompt-stats fingerprint in the run was identical.

`--strict` exits non-zero when any task failed or receipt coverage is incomplete. This is the gate for the Phase 0 exit criteria.
