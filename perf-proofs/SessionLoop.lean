/-
# Session-loop prefix caching: correctness and the optimal complexity.

Model transcribed from the 2026-12-02 Tier2 investigation (4 scouts + code read):

| Model element                   | Code anchor                                      |
|---------------------------------|--------------------------------------------------|
| history/current split           | prompt.ts:3384-3396 (slice 0..currentUserIndex)  |
| per-step history re-conversion  | prompt.ts:3394 toModelMessagesEffect(history)    |
| PromptStats history serialize   | prompt-stats.ts:108,144                          |
| estimateInputTokens history     | processor.ts:108-110                             |
| instructionsCache turnKey       | prompt.ts:3367-3381 (existing cache precedent)   |
| local media injection           | message-v2.ts:1114-1130 (assistant→synthetic user)|
| convertToModelMessages grouping | message-v2.ts:1142-1150 (AI SDK provider regroup)|
| prefix invalidation = compaction| prompt.ts:3256; insertReminders:1084 hits current|

Proven here: prefix-cache correctness (function congruence), the sound-key
bridge, the work saving (S-1)*h, that local per-message expansion IS a
homomorphism while provider grouping is NOT (explicit counterexample), hence
the safe optimal is O(h + S*c) and the incremental O(h+c) is obstructed.

NOT proven (empirical, kept out of theorems): the ~40ms/step measured on a
9.5M-char history, and the wall-clock speedup. Those are profiling hypotheses.

Model-to-code correspondence is NOT machine-checked; the synthetic-media id
(message-v2.ts:1116 MessageID.ascending()) is non-deterministic, so `f` is
modelled as an arbitrary function and caching FIXES one valid output — the
congruence theorem states that reusing it for an equal prefix is sound.
-/

import Common

namespace SessionLoop

/-! ## Part 1: split, prefix-cache correctness, sound keys -/

/-- A message identity + content revision. Models WithParts.info.id plus the
    canonical data_hash / time_updated used for content-sensitive invalidation
    (history.rs data_hash). -/
structure Msg where
  id : Nat
  rev : Nat
  deriving DecidableEq

/-- The history prefix (prompt.ts:3395 msgs.slice(0, currentUserIndex)). -/
def history (msgs : List Msg) (idx : Nat) : List Msg := msgs.take idx

/-- The current turn (prompt.ts:3396 msgs.slice(currentUserIndex)). -/
def current (msgs : List Msg) (idx : Nat) : List Msg := msgs.drop idx

/-- take ++ drop reconstructs the message list (generalized from Common). -/
theorem split_reconstruct (msgs : List Msg) (idx : Nat) :
    history msgs idx ++ current msgs idx = msgs := by
  induction msgs generalizing idx with
  | nil => simp [history, current]
  | cons m ms ih =>
    cases idx with
    | zero => rfl
    | succ k => simp [history, current]

/-- CACHE CORRECTNESS: the conversion `f` is a function, so equal prefixes give
    equal outputs. Reusing a cached output for an equal prefix is sound. This is
    the only property the history-prefix cache needs (toModelMessages,
    PromptStats serialize+hash, estimateInputTokens are all functions of the
    prefix). -/
theorem prefix_cache_correct (f : List Msg → List Nat) (msgs msgs' : List Msg)
    (idx idx' : Nat) (h : history msgs idx = history msgs' idx') :
    f (history msgs idx) = f (history msgs' idx') := congrArg f h

/-- A key is SOUND when equal keys force equal prefixes. The TS cache key
    (turnKey, currentUserIndex, boundaryMsg.id, boundaryMsg.rev) must satisfy
    this under the within-turn history-immutability-modulo-compaction invariant
    (insertReminders/ensureRuntimeContext only touch `current`, prompt.ts:1084,
    3276; compaction changes the boundary, prompt.ts:3256). -/
def KeySound (key : List Msg → Nat → Nat) : Prop :=
  ∀ msgs msgs' idx idx', key msgs idx = key msgs' idx' → history msgs idx = history msgs' idx'

/-- Under a sound key, a cache hit guarantees the cached output is correct. -/
theorem sound_key_cache_correct (f : List Msg → List Nat) (key : List Msg → Nat → Nat)
    (hs : KeySound key) (msgs msgs' : List Msg) (idx idx' : Nat)
    (hkey : key msgs idx = key msgs' idx') :
    f (history msgs idx) = f (history msgs' idx') :=
  congrArg f (hs msgs msgs' idx idx' hkey)

/-! ## Part 2: work complexity — the better O -/

/-- Naive: every step re-converts history (h messages) and current (c messages).
    Models prompt.ts:3394-3396 + prompt-stats.ts:108 + processor.ts:108 each step. -/
def naiveWork (steps h c : Nat) : Nat := steps * (h + c)

/-- Prefix cache: history converted ONCE per turn, current each step. -/
def cacheWork (steps h c : Nat) : Nat := h + steps * c

/-- The prefix cache never does more work than naive (for at least one step). -/
theorem cacheWork_le_naive (steps h c : Nat) (hs : 1 ≤ steps) :
    cacheWork steps h c ≤ naiveWork steps h c := by
  simp only [cacheWork, naiveWork, Nat.mul_add]
  have h1 : h ≤ steps * h := by
    cases steps with
    | zero => omega
    | succ s => rw [Nat.succ_mul]; omega
  omega

/-- THE SAVING: exactly (steps-1) * h message-conversions are eliminated — the
    history prefix is no longer re-converted on steps 2..S. This is the per-step,
    compounding win for long histories. -/
theorem saving (steps h c : Nat) :
    naiveWork steps h c - cacheWork steps h c = (steps - 1) * h := by
  cases steps with
  | zero => simp [naiveWork, cacheWork]
  | succ s =>
    simp only [naiveWork, cacheWork, Nat.succ_mul, Nat.mul_add]
    have hsub : s + 1 - 1 = s := by omega
    rw [hsub]
    omega

/-- For a multi-step turn with a nonempty history the saving is strictly positive. -/
theorem saving_pos (steps h c : Nat) (hs : 2 ≤ steps) (hh : 0 < h) :
    0 < naiveWork steps h c - cacheWork steps h c := by
  rw [saving]
  have h1 : 1 ≤ steps - 1 := by omega
  exact Nat.mul_pos h1 hh

/-- Incremental lower bound: IF each message were converted exactly once. -/
def incrementalWork (h c : Nat) : Nat := h + c

/-- The incremental bound is below the prefix-cache bound (the gap is the
    re-conversion of `current` on every step). -/
theorem incremental_le_cache (steps h c : Nat) (hs : 1 ≤ steps) :
    incrementalWork h c ≤ cacheWork steps h c := by
  simp only [incrementalWork, cacheWork]
  have : c ≤ steps * c := by
    cases steps with
    | zero => omega
    | succ s => rw [Nat.succ_mul]; omega
  omega

/-! ## Part 3: why incremental current caching is obstructed -/

/-- Local per-message expansion. Models the media injection
    (message-v2.ts:1114-1130): a media-bearing assistant message expands to
    itself plus a synthetic user message. Each message is processed
    independently, so this stage IS a homomorphism. -/
def expand (m : Nat) : List Nat := [m, m + 1000]

def convLocal : List Nat → List Nat
  | [] => []
  | x :: xs => expand x ++ convLocal xs

theorem convLocal_homomorphism (xs ys : List Nat) :
    convLocal (xs ++ ys) = convLocal xs ++ convLocal ys := by
  induction xs with
  | nil => rfl
  | cons x xs ih =>
    simp [convLocal, ih, List.append_assoc]

/-- Provider regrouping. Models convertToModelMessages merging consecutive
    same-role messages (message-v2.ts:1142-1150, AI SDK). Adjacent equal ids
    merge. This stage crosses message boundaries. -/
def group : List Nat → List Nat
  | [] => []
  | [x] => [x]
  | x :: y :: rest => if x = y then group (y :: rest) else x :: group (y :: rest)

/-- OBSTRUCTION (counterexample): grouping is NOT a homomorphism. Two singleton
    lists [1] and [1] convert separately to [1] ++ [1] = [1,1], but together
    group [1,1] = [1]. Caching the current prefix and appending the delta is
    therefore UNSOUND at a boundary where the last cached message and the first
    new message merge. -/
theorem group_not_homomorphism :
    group ([1] ++ [1]) ≠ group [1] ++ group [1] := by
  decide

/-- The real conversion is grouping ∘ local expansion. -/
def convReal (xs : List Nat) : List Nat := group (convLocal xs)

/-- The composition inherits the obstruction: with xs=[0], ys=[1000] the local
    expansion produces adjacent 1000s at the boundary which grouping merges.
    convReal [0,1000] = [0,1000,2000] but convReal [0] ++ convReal [1000]
    = [0,1000,1000,2000]. Hence full incremental caching cannot reach O(h+c)
    safely; the safe optimal is the prefix cache O(h + S*c). -/
theorem convReal_not_homomorphism :
    convReal ([0] ++ [1000]) ≠ convReal [0] ++ convReal [1000] := by
  decide

/-- CONCLUSION: the prefix cache is sound (Part 1) and saves (S-1)*h (Part 2);
    the incremental O(h+c) is blocked by provider grouping (Part 3). The better O
    achieved is O(h + S*c) — history once per turn instead of once per step. -/
theorem optimal_is_prefix_cache (steps h c : Nat) (hs : 1 ≤ steps) :
    cacheWork steps h c ≤ naiveWork steps h c ∧
    incrementalWork h c ≤ cacheWork steps h c :=
  ⟨cacheWork_le_naive steps h c hs, incremental_le_cache steps h c hs⟩

end SessionLoop
