/-
# Eviction mechanism: why `evicted=0` in all 188 budget warnings.

Model transcribed from the 2026-11-27 investigation (scout7 + round-2 R1):

| Model element            | Code anchor                                        |
|--------------------------|----------------------------------------------------|
| heartbeat period 30s     | newweb/src/hooks/usePresenceHeartbeat.ts:6,34      |
| presence pin TTL 90s     | packages/chimera/src/project/instance-store.ts:66-79 |
| evictable predicate      | instance-store.ts:285-289 (active=0, !pinned, past grace) |
| pressure sweep           | instance-store.ts:371-426                          |
| wide set incl. saved     | newweb/src/App.tsx:137-152,175                     |
| narrow set (route/panes) | newweb/src/App.tsx:156-168                         |
| budget 1024MB configurable | instance-store.ts:131                            |

What IS proven here: the logical/arithmetic consequences of the model.
What is NOT proven here: that the TypeScript code equals the model
(checked by human review of the anchors above), nor any empirical
claim about RSS measurements or GC behavior.
-/

import Common

namespace Eviction

/-- Presence heartbeat configuration. -/
structure Presence where
  period : Nat
  ttl : Nat
  period_pos : 0 < period

/-- Last heartbeat arrival at or before `now` (milliseconds). -/
def lastHeartbeat (p : Presence) (now : Nat) : Nat :=
  (now / p.period) * p.period

/-- KEY ARITHMETIC FACT: if heartbeats arrive every `period` and each pin
    lasts `ttl > period`, the pin set by the latest heartbeat is ALWAYS
    active. There is no moment at which a continuously-refreshed instance
    is unpinned. -/
theorem pin_active (p : Presence) (h : p.period < p.ttl) (now : Nat) :
    now < lastHeartbeat p now + p.ttl := by
  unfold lastHeartbeat
  have hdiv := Nat.div_add_mod' now p.period
  have hmod := Nat.mod_lt now p.period_pos
  omega

/-- A loaded project instance. `saved` = member of savedDirectories
    (wide presence set); `viewed` = member of route/current/panes
    (narrow set). -/
structure Instance where
  id : Nat
  active : Nat
  saved : Bool
  viewed : Bool
  deriving DecidableEq

/-- Eviction predicate (instance-store.ts:285-289). `wide` selects which
    presence set pins the instance:
    - wide = true  : saved instances are pinned  (CURRENT code, App.tsx:137-152)
    - wide = false : viewed instances are pinned (PROPOSED fix, narrow set) -/
def evictable (p : Presence) (wide : Bool) (grace bootedAt now : Nat)
    (i : Instance) : Bool :=
  (i.active == 0) &&
  decide (bootedAt + grace ≤ now) &&
  !((if wide then i.saved else i.viewed) && decide (now < lastHeartbeat p now + p.ttl))

def candidates (p : Presence) (wide : Bool) (grace bootedAt now : Nat)
    (is : List Instance) : List Instance :=
  is.filter (evictable p wide grace bootedAt now)

/-- DIAGNOSIS (R1 F1): with wide presence, period < ttl, every instance
    saved, all idle, past boot grace → the candidate set is EMPTY at every
    sweep time. Eviction can never fire. Matches the log: 188 warnings,
    all `evicted=0`, zero dispose events over 25.1h. -/
theorem wide_presence_evicts_nothing
    (p : Presence) (h : p.period < p.ttl) (grace bootedAt now : Nat)
    (is : List Instance)
    (hsaved : ∀ i ∈ is, i.saved = true)
    (hidle : ∀ i ∈ is, i.active = 0)
    (hgrace : bootedAt + grace ≤ now) :
    candidates p true grace bootedAt now is = [] := by
  apply Perf.filter_none
  intro i hi
  simp [evictable, hidle i hi, hgrace, hsaved i hi, pin_active p h now]

/-- Memory freed by a sweep = footprint of the evicted candidates. -/
def freed (cs : List Instance) (perInstance : Nat) : Nat :=
  cs.length * perInstance

/-- DIAGNOSIS (R1 F2) composed: zero candidates → zero freed → a budget
    below the idle baseline stays exceeded forever, regardless of extra
    heap growth. The budget is structurally unreachable. -/
theorem pressure_persists
    (p : Presence) (h : p.period < p.ttl)
    (grace bootedAt now per baseline budget extra : Nat)
    (is : List Instance)
    (hsaved : ∀ i ∈ is, i.saved = true)
    (hidle : ∀ i ∈ is, i.active = 0)
    (hgrace : bootedAt + grace ≤ now)
    (hbase : budget < baseline) :
    budget < baseline + extra - freed (candidates p true grace bootedAt now is) per := by
  rw [wide_presence_evicts_nothing p h grace bootedAt now is hsaved hidle hgrace]
  simp [freed]
  omega

/-- The observed configuration: 30s heartbeat, 90s pin TTL. -/
def observedPresence : Presence :=
  { period := 30000, ttl := 90000, period_pos := by decide }

theorem observed_period_lt_ttl : observedPresence.period < observedPresence.ttl := by
  decide

/-- Observed scale (scout7): 14 instances, ~88MB/instance inferred floor
    (1240MB at +32s with zero load), budget 1024MB. The inequality is
    kernel-checked; the per-instance footprint is an empirical input. -/
theorem observed_budget_gap : 1024 < 14 * 88 := by
  decide

/-- COMPLETENESS CHECK (fix sufficiency is NOT trivial): switching presence
    to the narrow set ALONE does not restore eviction in states where the
    user genuinely views every project. All viewed → all pinned → still
    zero candidates. A complete solution must also address the budget vs
    baseline conflict (or allow degrading pins for background projects). -/
theorem narrow_still_pins_viewed
    (p : Presence) (h : p.period < p.ttl) (grace bootedAt now : Nat)
    (is : List Instance)
    (hviewed : ∀ i ∈ is, i.viewed = true)
    (hidle : ∀ i ∈ is, i.active = 0)
    (hgrace : bootedAt + grace ≤ now) :
    candidates p false grace bootedAt now is = [] := by
  apply Perf.filter_none
  intro i hi
  simp [evictable, hidle i hi, hgrace, hviewed i hi, pin_active p h now]

def viewedInstance : Instance :=
  { id := 0, active := 0, saved := true, viewed := true }

/-- Concrete kernel-checked counterexample: narrow presence, one idle
    viewed instance past grace (bootedAt=0, grace=60s, now=100s) → still
    no candidates. -/
theorem narrow_alone_counterexample :
    candidates observedPresence false 60000 0 100000 [viewedInstance] = [] := by
  decide

/-- FIX SUFFICIENCY (component 1): with narrow presence, any idle
    saved-but-not-viewed instance past grace IS evictable. -/
theorem narrow_evicts_unviewed
    (p : Presence) (grace bootedAt now : Nat) (i : Instance)
    (hidle : i.active = 0) (hgrace : bootedAt + grace ≤ now)
    (hunviewed : i.viewed = false) :
    evictable p false grace bootedAt now i = true := by
  simp [evictable, hidle, hgrace, hunviewed]

/-- Hence the candidate set is nonempty and a sweep evicts ≥ 1 instance. -/
theorem narrow_positive_eviction
    (p : Presence) (grace bootedAt now : Nat) (is : List Instance) (i : Instance)
    (hi : i ∈ is) (hidle : i.active = 0) (hgrace : bootedAt + grace ≤ now)
    (hunviewed : i.viewed = false) :
    0 < (candidates p false grace bootedAt now is).length := by
  apply Perf.length_filter_pos (evictable p false grace bootedAt now) is i hi
  exact narrow_evicts_unviewed p grace bootedAt now i hidle hgrace hunviewed

/-- HIDDEN PREMISE EXPOSED: the pathology requires the WebUI to stay open
    and keep heartbeating. Model a FIXED last arrival (heartbeats stopped,
    e.g. WebUI closed): once `lastArrival + ttl ≤ now`, the pin expires and
    idle saved instances become evictable again. This is why the diagnosis
    is conditional on "WebUI open" — and why a restart temporarily helps. -/
def evictableFixed (p : Presence) (lastArrival grace bootedAt now : Nat)
    (i : Instance) : Bool :=
  (i.active == 0) && decide (bootedAt + grace ≤ now) &&
  !(i.saved && decide (now < lastArrival + p.ttl))

theorem closed_webui_evicts
    (p : Presence) (lastArrival grace bootedAt now : Nat) (i : Instance)
    (hidle : i.active = 0) (hgrace : bootedAt + grace ≤ now)
    (hstop : lastArrival + p.ttl ≤ now) :
    evictableFixed p lastArrival grace bootedAt now i = true := by
  have hnot : ¬ now < lastArrival + p.ttl := by omega
  simp [evictableFixed, hidle, hgrace, hnot]

end Eviction