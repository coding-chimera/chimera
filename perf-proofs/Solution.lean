/-
# Solution composition and logical completeness.

This file composes the per-mechanism results into:

1. `diagnosis_chain` — the full causal chain of the slowdown diagnosis,
   kernel-checked end to end within the model.
2. `fix_package_sufficiency` — the six-component fix package, each
   component's invariant proven.
3. Six `*_insufficient` theorems — kernel-checked counterexamples showing
   that NO single fix (nor any proper subset of the key pairs) restores
   all invariants. This is the "logical completeness" check: the solution
   is not just sufficient, its components are demonstrably necessary in
   the modeled scenarios.

Scope honesty: everything below is a statement about the MODEL transcribed
from the code anchors listed in Eviction/Recompute/Revert. The empirical
layer (GC attribution of the 60x pure-function slowdown, measured RSS and
latency numbers, the model↔TypeScript correspondence itself) is NOT
formalized and must be verified by profiling / instrumentation / review.
-/

import Eviction
import Recompute
import Revert

namespace Solution

/-! ## 1. The diagnosis chain, composed -/

theorem diagnosis_chain
    (p : Eviction.Presence) (h : p.period < p.ttl)
    (grace bootedAt now per baseline budget extra : Nat)
    (is : List Eviction.Instance)
    (hsaved : ∀ i ∈ is, i.saved = true)
    (hidle : ∀ i ∈ is, i.active = 0)
    (hgrace : bootedAt + grace ≤ now)
    (hbase : budget < baseline) :
    Eviction.candidates p true grace bootedAt now is = [] ∧
    budget < baseline + extra -
      Eviction.freed (Eviction.candidates p true grace bootedAt now is) per :=
  ⟨Eviction.wide_presence_evicts_nothing p h grace bootedAt now is hsaved hidle hgrace,
   Eviction.pressure_persists p h grace bootedAt now per baseline budget extra is
     hsaved hidle hgrace hbase⟩

/-- The observed scale instantiates the chain's arithmetic premises:
    30s heartbeat < 90s pin TTL, and 1024MB budget < 14 × 88MB baseline. -/
theorem observed_scale_premises :
    Eviction.observedPresence.period < Eviction.observedPresence.ttl ∧
    1024 < 14 * 88 :=
  ⟨Eviction.observed_period_lt_ttl, Eviction.observed_budget_gap⟩

/-! ## 2. The fix package: componentwise sufficiency -/

/-- THE COMPLETE FIX PACKAGE. Each conjunct is a proven invariant:
    1. narrow presence → idle unviewed instances become evictable
    2. budget alignment → the idle baseline no longer exceeds budget
    3. in-flight dedup → at most one concurrent recompute
    4. bounded maps (LRU) → resident entries never exceed the cap
    5. scoped restore → identical final state, no redundant work
    6. tail read → revert history cost never exceeds the current full read -/
theorem fix_package_sufficiency
    (p : Eviction.Presence)
    (grace bootedAt now : Nat) (i : Eviction.Instance)
    (hidle : i.active = 0) (hgrace : bootedAt + grace ≤ now)
    (hunviewed : i.viewed = false)
    (baseline budget : Nat) (halign : baseline ≤ budget)
    (callers : Nat) (c : Recompute.Cache) (w : Nat)
    (cap : Nat) (s : Nat) (m : List Nat) (hm : m.length ≤ cap)
    (parts : List Nat) (k : Nat) (_files : List Nat) (snapshot current : Nat → Nat) :
    Eviction.evictable p false grace bootedAt now i = true ∧
    ¬ budget < baseline ∧
    Recompute.dedupComputations callers c now w ≤ 1 ∧
    (Recompute.insertBounded cap s m).length ≤ cap ∧
    Revert.restoreScoped snapshot current = Revert.restoreAll snapshot current ∧
    Revert.tailReadCost parts k ≤ Revert.fullReadCost parts :=
  ⟨Eviction.narrow_evicts_unviewed p grace bootedAt now i hidle hgrace hunviewed,
   by omega,
   Recompute.dedup_at_most_one callers c now w,
   Recompute.insertBounded_preserves_cap cap s m hm,
   Revert.scoped_restore_correct snapshot current,
   Revert.tail_le_full parts k⟩

/-! ## 3. Completeness: no single fix suffices -/

/-- (a) Narrow presence ALONE: when the user genuinely views every
    project, all instances stay pinned and eviction is still impossible.
    Hence budget alignment (or pin degradation) is also required. -/
theorem narrow_alone_insufficient :
    Eviction.candidates Eviction.observedPresence false 60000 0 100000
      [Eviction.viewedInstance] = [] :=
  Eviction.narrow_alone_counterexample

/-- (b) In-flight dedup ALONE: the time-windowed cache still misses at
    every window boundary — the mandatory periodic recompute remains. -/
theorem dedup_alone_still_misses :
    Recompute.miss { stored := none } 0 30000 = true := by
  decide

/-- (c) On-demand invalidation ALONE: at a genuine input change, three
    concurrent callers still triple the work without dedup. -/
theorem on_demand_alone_insufficient :
    (if Recompute.revisionMiss 0 1 then 3 else 0) = 3 :=
  Recompute.on_demand_alone_insufficient 0 1 (by decide)

/-- (d) Any OTHER fix alone (bounded maps, tail read, scoped restore…):
    wide presence still pins even saved-but-UNVIEWED instances, so
    eviction remains disabled. The presence fix is unavoidable. -/
theorem wide_presence_still_blocks :
    Eviction.candidates Eviction.observedPresence true 60000 0 100000
      [{ id := 0, active := 0, saved := true, viewed := false }] = [] := by
  decide

/-- (e) Raising the budget ALONE: process-global map growth exceeds ANY
    bound under fresh writes without removes. -/
theorem budget_raise_alone_insufficient (K : Nat) :
    ∃ n, K < (Recompute.grow n).length :=
  ⟨K + 1, Recompute.writers_unbounded K⟩

/-- (f) Fixing eviction ALONE cannot bound total process memory: even
    disposing ALL instance memory leaves writers + histories resident. -/
theorem eviction_fix_alone_insufficient (wm hm : Nat) (h : 0 < wm + hm) :
    ∃ im, 0 < Recompute.disposeInstances im wm hm im :=
  ⟨0, by
    simp only [Recompute.disposeInstances, Recompute.totalMem]
    omega⟩

end Solution