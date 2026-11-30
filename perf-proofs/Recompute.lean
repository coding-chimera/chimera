/-
# Recompute tax and process-level accumulation.

Model transcribed from the 2026-11-27 investigation (scout8 + round-2 R2 + R1 F5):

| Model element                     | Code anchor                                   |
|-----------------------------------|-----------------------------------------------|
| 30s scheduling snapshot window    | packages/chimera/src/tool/registry.ts:112,211-213 |
| write-after-compute cache         | registry.ts:480-485                           |
| unbounded concurrent resolveTools | registry.ts:523-549                           |
| describeTask = the only slow path | registry.ts:431-465 (task/orchestrate/swarm)  |
| writers Map, released only on remove | packages/chimera/src/session/session.ts:1085,943,1103-1107 |
| histories Map, no LRU             | packages/chimera/src/session/data-plane.ts:260,269,437-446 |
| instance dispose scope            | packages/chimera/src/project/instance-store.ts:235-271 |

Proven here: the ×3 concurrency amplification, the ≤1 dedup bound,
unbounded growth of process-global maps under fresh writes, the LRU
cap invariant, and that instance disposal cannot free process maps.

NOT proven here (empirical, kept out of theorems): the ~5ms → ~300ms
single-compute slowdown under heap pressure, and its GC attribution.
Those are hypotheses for profiling, not logical facts.
-/

import Common

namespace Recompute

/-! ## Part 1: the scheduling snapshot cache -/

/-- The observed window constant (registry.ts:112). -/
def observedWindowMs : Nat := 30000

/-- Cache key window: floor(now / windowMs). -/
def window (now windowMs : Nat) : Nat := now / windowMs

/-- Cache state: the window whose computed value is stored. -/
structure Cache where
  stored : Option Nat

/-- A miss happens whenever the stored window differs from the current one. -/
def miss (c : Cache) (now windowMs : Nat) : Bool :=
  decide (c.stored ≠ some (window now windowMs))

theorem stale_cache_misses (c : Cache) (now windowMs : Nat)
    (h : c.stored ≠ some (window now windowMs)) :
    miss c now windowMs = true := by
  simp [miss, h]

/-- Write-after-compute semantics (registry.ts:480-485): the cache is
    updated only AFTER the computation finishes. Under unbounded
    concurrency (registry.ts:548), every caller arriving while the cache
    is stale observes a miss and runs the FULL computation independently.
    Work = number of callers. -/
def concurrentComputations (callers : Nat) (c : Cache) (now windowMs : Nat) : Nat :=
  if miss c now windowMs then callers else 0

/-- DIAGNOSIS (scout8/R2): the three delegation tools (task, orchestrate,
    chimera_swarm) miss simultaneously at each window boundary and each
    pay the full recompute: work is tripled. -/
theorem triple_computation (c : Cache) (now windowMs : Nat)
    (h : miss c now windowMs = true) :
    concurrentComputations 3 c now windowMs = 3 := by
  simp [concurrentComputations, h]

/-- FIX (component 2a): in-flight dedup — concurrent callers share ONE
    computation regardless of how many arrive. -/
def dedupComputations (callers : Nat) (c : Cache) (now windowMs : Nat) : Nat :=
  if miss c now windowMs then (if callers = 0 then 0 else 1) else 0

theorem dedup_at_most_one (callers : Nat) (c : Cache) (now windowMs : Nat) :
    dedupComputations callers c now windowMs ≤ 1 := by
  unfold dedupComputations
  split
  · split <;> omega
  · omega

/-- FIX (component 2b): on-demand invalidation — key the cache by input
    revision instead of time. Stable inputs never miss. -/
def revisionMiss (stored current : Nat) : Bool :=
  decide (stored ≠ current)

theorem stable_inputs_no_recompute (r : Nat) : revisionMiss r r = false := by
  simp [revisionMiss]

/-- COMPLETENESS CHECK: on-demand invalidation ALONE (no dedup) still
    triples the work at every genuine input change. -/
theorem on_demand_alone_insufficient (stored current : Nat)
    (h : stored ≠ current) :
    (if revisionMiss stored current then 3 else 0) = 3 := by
  simp [revisionMiss, h]

/-- Both fixes together: at most one computation, and only on change. -/
theorem combined_bound (callers stored current : Nat) :
    (if revisionMiss stored current then (if callers = 0 then 0 else 1) else 0) ≤ 1 := by
  split
  · split <;> omega
  · omega

/-! ## Part 2: process-global maps (writers / histories) -/

/-- Unique-insert into the resident map. Models `writers` (session.ts:1085):
    an entry is created on first write of a session and released ONLY when
    the session is removed. Membership is decidable; proofs split on the
    Prop-level condition. -/
def insertUnique (s : Nat) (m : List Nat) : List Nat :=
  if s ∈ m then m else s :: m

theorem insertUnique_monotone (s : Nat) (m : List Nat) :
    m.length ≤ (insertUnique s m).length := by
  unfold insertUnique
  split
  · exact Nat.le_refl _
  · show m.length ≤ m.length + 1
    omega

theorem insertUnique_le_succ (s : Nat) (m : List Nat) :
    (insertUnique s m).length ≤ m.length + 1 := by
  unfold insertUnique
  split
  · omega
  · show m.length + 1 ≤ m.length + 1
    omega

theorem insertUnique_fresh (s : Nat) (m : List Nat) (h : s ∉ m) :
    insertUnique s m = s :: m := by
  simp [insertUnique, h]

/-- A workload that keeps writing fresh sessions and never removes any:
    each step inserts the current size as a brand-new key. -/
def grow : Nat → List Nat
  | 0 => []
  | n + 1 => insertUnique (grow n).length (grow n)

theorem grow_spec (n : Nat) : (grow n).length = n ∧ ∀ x ∈ grow n, x < n := by
  induction n with
  | zero =>
    constructor
    · rfl
    · intro x hx
      cases hx
  | succ n ih =>
    have hnot : (grow n).length ∉ grow n := by
      intro hm
      have := ih.2 _ hm
      omega
    constructor
    · simp only [grow]
      rw [insertUnique_fresh _ _ hnot]
      show (grow n).length + 1 = n + 1
      omega
    · intro x hx
      simp only [grow] at hx
      rw [insertUnique_fresh _ _ hnot] at hx
      cases List.mem_cons.mp hx with
      | inl heq => subst heq; omega
      | inr hmem =>
        have := ih.2 x hmem
        omega

/-- DIAGNOSIS (R1 F5): without removes, the resident map grows beyond ANY
    bound. This accumulation is process-level and time-driven — it matches
    the "degradation needs >~3h uptime" signature, independent of DB size. -/
theorem writers_unbounded (K : Nat) : K < (grow (K + 1)).length := by
  have := (grow_spec (K + 1)).1
  omega

/-- FIX (component 3): cap resident entries; evict the oldest on overflow.
    Models an LRU bound on `writers` / `histories`. -/
def insertBounded (cap : Nat) (s : Nat) (m : List Nat) : List Nat :=
  if (insertUnique s m).length > cap then (insertUnique s m).tail else insertUnique s m

theorem insertBounded_preserves_cap (cap : Nat) (s : Nat) (m : List Nat)
    (hm : m.length ≤ cap) : (insertBounded cap s m).length ≤ cap := by
  unfold insertBounded
  split
  · have hle := insertUnique_le_succ s m
    rw [Perf.length_tail]
    omega
  · omega

/-! ## Part 3: instance eviction cannot free process-global maps -/

def totalMem (instanceMem writersMem historiesMem : Nat) : Nat :=
  instanceMem + writersMem + historiesMem

/-- Disposing instances releases only per-instance memory
    (instance-store.ts:235-271 → ScopedCache.invalidate per directory). -/
def disposeInstances (instanceMem writersMem historiesMem freed : Nat) : Nat :=
  totalMem (instanceMem - freed) writersMem historiesMem

theorem dispose_only_frees_instances (im wm hm freed : Nat) (h : freed ≤ im) :
    disposeInstances im wm hm freed = totalMem im wm hm - freed := by
  simp only [disposeInstances, totalMem]
  omega

/-- DIAGNOSIS (R1 F5) composed: even disposing ALL instance memory leaves
    the process-global writers + histories resident. Fixing eviction alone
    cannot bound total process memory. -/
theorem process_maps_survive_full_dispose (im wm hm : Nat) :
    disposeInstances im wm hm im = wm + hm := by
  simp only [disposeInstances, totalMem]
  omega

end Recompute