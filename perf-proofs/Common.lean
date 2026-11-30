/-
# Common helpers for the chimera performance proofs.

Core Lean only: no mathlib, no `sorry`, no axioms.
Everything is kernel-checked by `lake build`.

These proofs formalize the *mechanism models* extracted from the
2026-11-27 slowdown investigation (10 scouts). Each model assumption
is annotated with the code anchor it was transcribed from. The
model-to-code correspondence itself is NOT machine-checked; empirical
claims (GC attribution, measured timings) are never asserted as
theorems — they appear only as explicitly labeled hypotheses.
-/

namespace Perf

/-- Sum of natural numbers (self-contained to avoid library API drift). -/
def sum : List Nat → Nat
  | [] => 0
  | x :: xs => x + sum xs

theorem sum_nil : sum [] = 0 := rfl

theorem sum_cons (x : Nat) (xs : List Nat) : sum (x :: xs) = x + sum xs := rfl

theorem sum_append (xs ys : List Nat) : sum (xs ++ ys) = sum xs + sum ys := by
  induction xs with
  | nil => simp [sum]
  | cons x xs ih =>
    simp [sum_cons, ih]
    omega

/-- Filtering keeps at most as many elements as the original list. -/
theorem length_filter_le {α : Type} (p : α → Bool) (xs : List α) :
    (xs.filter p).length ≤ xs.length := by
  induction xs with
  | nil => simp [List.filter]
  | cons x xs ih =>
    simp only [List.filter]
    split
    · show (List.filter p xs).length + 1 ≤ xs.length + 1
      omega
    · show (List.filter p xs).length ≤ xs.length + 1
      omega

/-- If every element fails the predicate, the filter result is empty. -/
theorem filter_none {α : Type} (p : α → Bool) (xs : List α)
    (h : ∀ x ∈ xs, p x = false) : xs.filter p = [] := by
  induction xs with
  | nil => rfl
  | cons x xs ih =>
    have hx : p x = false := h x (List.mem_cons.mpr (Or.inl rfl))
    have hxs : ∀ y ∈ xs, p y = false := fun y hy => h y (List.mem_cons.mpr (Or.inr hy))
    simp [List.filter, hx, ih hxs]

/-- Filtering by the constantly-false predicate yields the empty list. -/
theorem filter_false {α : Type} (xs : List α) : xs.filter (fun _ => false) = [] := by
  induction xs with
  | nil => rfl
  | cons x xs ih => simp [List.filter, ih]

/-- If some element satisfies the predicate, the filter result is nonempty. -/
theorem length_filter_pos {α : Type} (p : α → Bool) (xs : List α) (x : α)
    (hx : x ∈ xs) (hp : p x = true) : 0 < (xs.filter p).length := by
  induction xs with
  | nil => cases hx
  | cons a as ih =>
    cases hpa : p a
    · -- p a = false: the head is dropped, x must live in the tail
      have hf : List.filter p (a :: as) = List.filter p as := by
        simp [List.filter, hpa]
      rw [hf]
      cases List.mem_cons.mp hx with
      | inl heq => subst heq; rw [hp] at hpa; cases hpa
      | inr hmem => exact ih hmem
    · -- p a = true: the head is kept, length ≥ 1
      have hf : List.filter p (a :: as) = a :: List.filter p as := by
        simp [List.filter, hpa]
      rw [hf]
      exact Nat.succ_pos _

theorem length_tail (m : List Nat) : m.tail.length = m.length - 1 := by
  cases m with
  | nil => rfl
  | cons a as => rfl

/-- take k ++ drop k reconstructs the list (proved here to avoid API drift). -/
theorem take_append_drop (k : Nat) (xs : List Nat) : xs.take k ++ xs.drop k = xs := by
  induction xs generalizing k with
  | nil => simp
  | cons x xs ih =>
    cases k with
    | zero => rfl
    | succ k => simp [List.take, List.drop, ih]

end Perf