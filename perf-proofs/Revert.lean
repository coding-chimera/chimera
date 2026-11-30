/-
# Revert cost model and the scoped-restore fix.

Model transcribed from the 2026-11-27 investigation (scout4 + scout3):

| Model element                  | Code anchor                                      |
|--------------------------------|--------------------------------------------------|
| revert reads FULL history      | packages/chimera/src/session/revert.ts:45-47     |
| stream pages to the end        | packages/chimera/src/session/message-v2.ts:1193-1205 |
| hydrate parses every part      | message-v2.ts:763-769                            |
| restore = read-tree + checkout-index -a -f (whole worktree) | packages/chimera/src/session/snapshot/index.ts:463-489 |
| unbounded revert.diff          | snapshot/index.ts:608-626 (vs diffFull caps :36-38,833-852) |
| cleanup on next send           | packages/chimera/src/session/prompt.ts:2920      |

Proven here: tail-read cost never exceeds full-read cost (strictly less
when the skipped prefix is nonempty), scoped restore produces EXACTLY
the same final file state as full restore, no-drift restore costs zero,
and the combined fix bound.

NOT proven here: actual wall-clock revert latency (no request-level
timing exists in the logs), nor the git subprocess costs themselves.
-/

import Common

namespace Revert

/-! ## Part 1: history read cost -/

/-- Current behavior (revert.ts:47): read every part of the session. -/
def fullReadCost (parts : List Nat) : Nat := Perf.sum parts

/-- Fix (component 4a): read only the suffix after the revert point k. -/
def tailReadCost (parts : List Nat) (k : Nat) : Nat := Perf.sum (parts.drop k)

theorem tail_le_full (parts : List Nat) (k : Nat) :
    tailReadCost parts k ≤ fullReadCost parts := by
  have hsplit := Perf.take_append_drop k parts
  have hsum := congrArg Perf.sum hsplit
  simp only [Perf.sum_append] at hsum
  simp only [fullReadCost, tailReadCost]
  omega

/-- Strict improvement whenever the skipped prefix carries any bytes. -/
theorem tail_lt_full_of_positive_prefix (parts : List Nat) (k : Nat)
    (h : 0 < Perf.sum (parts.take k)) :
    tailReadCost parts k < fullReadCost parts := by
  have hsplit := Perf.take_append_drop k parts
  have hsum := congrArg Perf.sum hsplit
  simp only [Perf.sum_append] at hsum
  simp only [fullReadCost, tailReadCost]
  omega

/-! ## Part 2: worktree restore correctness -/

/-- File contents as a function fileId → content. Full restore
    (snapshot/index.ts:463-489) rewrites EVERY file to the snapshot. -/
def restoreAll (snapshot _current : Nat → Nat) : Nat → Nat := snapshot

/-- Fix (component 4b): scoped restore — rewrite only files whose current
    content differs from the snapshot; leave identical files untouched
    (no mtime refresh, no watcher storm). -/
def restoreScoped (snapshot current : Nat → Nat) : Nat → Nat :=
  fun f => if current f = snapshot f then current f else snapshot f

/-- CORRECTNESS: scoped restore yields exactly the same final state as
    full restore. Skipping unchanged files is semantically free. -/
theorem scoped_restore_correct (snapshot current : Nat → Nat) :
    restoreScoped snapshot current = restoreAll snapshot current := by
  funext f
  simp only [restoreScoped, restoreAll]
  split
  · assumption
  · rfl

/-- When the worktree already matches the snapshot, scoped restore is a
    no-op: justifies skipping the restore entirely on repeated undo/redo
    clicks with no intervening drift. -/
theorem no_drift_restore_noop (snapshot current : Nat → Nat)
    (h : current = snapshot) :
    restoreScoped snapshot current = current := by
  subst h
  funext f
  simp [restoreScoped]

/-! ## Part 3: restore work (files touched) -/

/-- Number of files the scoped restore actually rewrites. -/
def touched (files : List Nat) (snapshot current : Nat → Nat) : Nat :=
  (files.filter (fun f => decide (current f ≠ snapshot f))).length

theorem touched_le_total (files : List Nat) (snapshot current : Nat → Nat) :
    touched files snapshot current ≤ files.length :=
  Perf.length_filter_le _ files

theorem no_drift_zero_touch (files : List Nat) (snapshot current : Nat → Nat)
    (h : current = snapshot) : touched files snapshot current = 0 := by
  subst h
  simp [touched, Perf.filter_false]

/-! ## Part 4: combined bound -/

/-- Total revert cost = history read + restore work + checkout spawns. -/
def revertCost (readCost restoreWork checkoutSpawns : Nat) : Nat :=
  readCost + restoreWork + checkoutSpawns

/-- FIX SUFFICIENCY (component 4): tail read + scoped restore never cost
    more than the current full read + full worktree rewrite. -/
theorem revert_fix_bound (parts : List Nat) (k : Nat) (files : List Nat)
    (snapshot current : Nat → Nat) :
    tailReadCost parts k + touched files snapshot current ≤
    fullReadCost parts + files.length := by
  have h1 := tail_le_full parts k
  have h2 := touched_le_total files snapshot current
  omega

end Revert