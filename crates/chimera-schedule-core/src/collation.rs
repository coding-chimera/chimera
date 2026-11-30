//! Deterministic collation for the scheduling-snapshot port.
//!
//! # Why this module exists
//!
//! The TS implementation sorts with `String.prototype.localeCompare` (no
//! arguments) in `subagent-model-catalog.ts` (summarize / buildSnapshot /
//! applyPreferences) and `subagent-model-scheduling.ts` (candidateOrder).
//! Rust's default `Ord` for `str` is byte/code-point order, which is NOT the
//! same ordering. Porting the sorts on top of plain `cmp` would silently
//! reorder routes whenever case or punctuation is involved.
//!
//! # Observed TS semantics (empirical pin)
//!
//! Probed against the live Bun/JSC runtime of this checkout (see
//! `fixtures/gen.ts` header and the TS-side collation canary in
//! `packages/chimera/test/agent/schedule-rust-parity.test.ts`):
//!
//! ```text
//! new Intl.Collator().resolvedOptions() =
//!   { locale: "en-US", usage: "sort", sensitivity: "variant",
//!     ignorePunctuation: false, collation: "default",
//!     numeric: false, caseFirst: "false" }
//! ```
//!
//! i.e. ICU root/en-US collation, all levels significant, punctuation
//! NON-ignorable, no numeric ordering, lowercase-first at the case level.
//!
//! # The fixed sort-key mapping
//!
//! For the printable-ASCII domain (chars 32..=126) the probe established:
//!
//! 1. No two distinct ASCII characters compare equal (`localeCompare == 0`
//!    never happens for distinct chars), so the primary level is a strict
//!    total order per character — the rank table below, read off the
//!    locale-sorted ASCII sequence:
//!
//!    ```text
//!    " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789aAbBcC…zZ"
//!    ```
//!
//! 2. Comparison is MULTI-LEVEL, not interleaved per char: the primary rank
//!    sequences are compared first; only when they are equal does the case
//!    (tertiary) level decide, lowercase before uppercase, per character.
//!    Pin: `"Aa".localeCompare("aB") === -1` (primary `aa < ab` beats the
//!    case difference at position 0), while `"aB".localeCompare("Ab") === -1`
//!    (primary equal, `a < A` at tertiary).
//! 3. Prefix rule: a proper prefix sorts before the longer string
//!    (`"x" < "x "`, `"" < " "`).
//!
//! # Documented divergence points vs naive Rust `str::cmp`
//!
//! | # | Divergence | Example (locale vs byte) |
//! |---|------------|--------------------------|
//! | 1 | Case: byte order puts ALL uppercase before lowercase; ICU primary is case-insensitive, tertiary lowercase-first | `"a" < "A"` locale, `"A" < "a"` byte |
//! | 2 | Punctuation ranks differ: ICU `_ < - < , < ; < : < ! < ? < .`; byte order `- < . < _` | `"_".localeCompare("-") === -1`, byte `>` |
//! | 3 | `$` sorts AFTER `~` and before digits in ICU; byte order puts `$` (36) before digits but also before most punctuation | `"$" > "~"` locale, `"$" < "0"` both |
//! | 4 | Punctuation is non-ignorable (verified): `"a-b" < "ab"` | shifted/ignorable collations would differ; we do NOT ignore |
//! | 5 | No numeric ordering: `"a1" > "a01"`, `"gpt-5.10" < "gpt-5.2"` | numeric:true collations would differ |
//! | 6 | Multi-level: a later primary difference beats an earlier case difference | `"Aa" < "aB"` |
//! | 7 | Default `.sort()` / `.toSorted()` WITHOUT comparator (variant names, providerIDs/variants unions in summarize) is UTF-16 code-unit order, NOT locale order — use [`utf16_compare`] there | `["B","a","A","b"].sort() == ["A","B","a","b"]` |
//! | 8 | Stability: JS `Array.prototype.sort`/`toSorted` are stable (ES2019+); Rust `sort_by` is stable too — equal-comparing elements keep input order on both arms | — |
//!
//! # Domain limits (deliberate PoC scope)
//!
//! - The rank table covers printable ASCII only. Chars outside 32..=126 get
//!   rank `0x10000 + code point` (sort after all ASCII, case-neutral). Real
//!   ICU interleaves accented letters at the primary level and accents at the
//!   secondary level; that is NOT modeled. Fixture inputs stay in the ASCII
//!   domain (model/provider ids are ASCII); a non-ASCII input is a contract
//!   violation of this PoC, not a supported case.
//! - `localeCompare` with no arguments uses the RUNTIME DEFAULT locale. The
//!   table pins the observed `en-US` default of the build host. The TS-side
//!   parity test carries a collation canary that fails loudly if a host's
//!   default collation differs, instead of silently producing drifted goldens.
//! - JS `.length` and default-sort comparisons count UTF-16 code units;
//!   [`utf16_len`] / [`utf16_compare`] mirror that (identical to bytes for
//!   ASCII, correct for astral chars).

use std::cmp::Ordering;

/// Primary collation rank for printable ASCII, derived from the live
/// Bun/JSC `localeCompare` probe (en-US, variant, non-ignorable).
/// Letters are case-insensitive at this level (a and A share a rank).
fn primary_rank(c: char) -> u32 {
    match c {
        ' ' => 0,
        '_' => 1,
        '-' => 2,
        ',' => 3,
        ';' => 4,
        ':' => 5,
        '!' => 6,
        '?' => 7,
        '.' => 8,
        '\'' => 9,
        '"' => 10,
        '(' => 11,
        ')' => 12,
        '[' => 13,
        ']' => 14,
        '{' => 15,
        '}' => 16,
        '@' => 17,
        '*' => 18,
        '/' => 19,
        '\\' => 20,
        '&' => 21,
        '#' => 22,
        '%' => 23,
        '`' => 24,
        '^' => 25,
        '+' => 26,
        '<' => 27,
        '=' => 28,
        '>' => 29,
        '|' => 30,
        '~' => 31,
        '$' => 32,
        '0'..='9' => 33 + (c as u32 - '0' as u32),
        'a'..='z' => 43 + (c as u32 - 'a' as u32),
        'A'..='Z' => 43 + (c as u32 - 'A' as u32),
        // Out-of-domain fallback (see module docs): after all ASCII,
        // code-point order, case-neutral. NOT real ICU behavior.
        _ => 0x10000 + c as u32,
    }
}

/// Tertiary (case) weight: lowercase-first (`caseFirst: "false"`).
/// Non-letters are case-neutral.
fn case_rank(c: char) -> u8 {
    if c.is_ascii_uppercase() {
        1
    } else {
        0
    }
}

/// Port of `a.localeCompare(b)` for the pinned en-US/ASCII domain.
/// Multi-level: primary rank sequence first, then per-char case sequence.
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    let mut ia = a.chars();
    let mut ib = b.chars();
    loop {
        match (ia.next(), ib.next()) {
            (None, None) => break,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(x), Some(y)) => {
                let ord = primary_rank(x).cmp(&primary_rank(y));
                if ord != Ordering::Equal {
                    return ord;
                }
            }
        }
    }
    // Primary equal ⇒ same length and same case-insensitive skeleton.
    // Secondary level is trivial for ASCII (no accents); tertiary = case.
    for (x, y) in a.chars().zip(b.chars()) {
        let ord = case_rank(x).cmp(&case_rank(y));
        if ord != Ordering::Equal {
            return ord;
        }
    }
    Ordering::Equal
}

/// Port of the default `Array.prototype.sort()` / `.toSorted()` string
/// comparison: UTF-16 code-unit lexicographic order (NOT locale order).
pub fn utf16_compare(a: &str, b: &str) -> Ordering {
    let mut ia = a.encode_utf16();
    let mut ib = b.encode_utf16();
    loop {
        match (ia.next(), ib.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(x), Some(y)) => {
                let ord = x.cmp(&y);
                if ord != Ordering::Equal {
                    return ord;
                }
            }
        }
    }
}

/// JS `String.prototype.length` (UTF-16 code units).
pub fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lc(a: &str, b: &str) -> i32 {
        match locale_compare(a, b) {
            Ordering::Less => -1,
            Ordering::Equal => 0,
            Ordering::Greater => 1,
        }
    }

    #[test]
    fn pinned_probe_pairs() {
        // Exact pairs probed against Bun/JSC (signs only; localeCompare
        // returns -1/0/1 in JSC).
        let pins: &[(&str, &str, i32)] = &[
            ("a", "A", -1),
            ("A", "a", 1),
            ("aB", "Ab", -1),
            ("Aa", "aB", -1),
            ("aB", "AB", -1),
            ("a-b", "ab", -1),
            ("a.b", "ab", -1),
            ("a_b", "ab", -1),
            ("a b", "ab", -1),
            ("a/b", "ab", -1),
            ("a-b", "a.b", -1),
            ("a-b", "a_b", 1),
            ("a.b", "a_b", 1),
            ("-", "_", 1),
            (".", "-", 1),
            ("a1", "a01", 1),
            ("gpt-5.10", "gpt-5.2", -1),
            ("alpha", "ALPHA", -1),
            ("Alpha", "alpha", 1),
            ("Z", "a", 1),
            ("0", "A", -1),
            ("a", "0", 1),
            ("x", "x ", -1),
            ("a", "a ", -1),
            (" ", "", 1),
            ("a~b", "a-b", 1),
            ("a+b", "a-b", 1),
            ("a=b", "a-b", 1),
            ("ab", "aB", -1),
            ("deepseek-v4-flash", "deepseek-v4-pro", -1),
            ("kimi-k3", "kimi-k3.1", -1),
            ("route:test-a/m", "route:test-a/n", -1),
        ];
        for (a, b, want) in pins {
            assert_eq!(lc(a, b), *want, "{a:?} vs {b:?}");
        }
    }

    #[test]
    fn full_ascii_primary_order() {
        let chars: Vec<String> = (32u8..=126).map(|c| (c as char).to_string()).collect();
        let mut sorted = chars.clone();
        sorted.sort_by(|a, b| locale_compare(a, b));
        assert_eq!(
            sorted.concat(),
            " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789aAbBcCdDeEfFgGhHiIjJkKlLmMnNoOpPqQrRsStTuUvVwWxXyYzZ"
        );
        // No distinct ASCII chars compare equal.
        for a in &chars {
            for b in &chars {
                if a != b {
                    assert_ne!(locale_compare(a, b), Ordering::Equal, "{a:?} == {b:?}");
                }
            }
        }
    }

    #[test]
    fn utf16_default_sort_is_code_unit_order() {
        let mut v = ["B", "a", "A", "b"];
        v.sort_by(|a, b| utf16_compare(a, b));
        assert_eq!(v, ["A", "B", "a", "b"]);
        // Astral vs BMP: UTF-16 order puts U+10000 (surrogates D800…) before
        // U+E000 (EE00…) even though code-point order is the opposite.
        assert_eq!(utf16_compare("\u{10000}", "\u{E000}"), Ordering::Less);
        assert_eq!(utf16_len("\u{10000}"), 2);
    }

    #[test]
    fn locale_sort_of_mixed_case_words() {
        let mut v = ["beta", "Alpha", "alpha", "ALPHA", "Beta"];
        v.sort_by(|a, b| locale_compare(a, b));
        assert_eq!(v, ["alpha", "Alpha", "ALPHA", "beta", "Beta"]);
    }
}