//! Port of `packages/chimera/src/util/wildcard.ts` `match` and
//! `packages/chimera/src/permission/evaluate.ts` `evaluate` — the pure
//! pieces `catalog.visible` needs. The Permission Effect service, request
//! flow, storage and bus events stay TS.
//!
//! Wildcard.match builds a regex from the pattern:
//! 1. backslashes → '/' in both input and pattern;
//! 2. escape regex specials `. + ^ $ { } ( ) | [ ] \`;
//! 3. `*` → `.*`, `?` → `.`;
//! 4. trailing " .*" becomes "( .*)?" (space-star optional tail);
//! 5. anchored `^…$` with dotAll ("s" flag on non-win32).
//!
//! Divergence notes: on win32 the TS flags are "si" (case-INSENSITIVE);
//! this PoC ports the unix "s" semantics (build host is darwin). JS regex
//! without /u operates on UTF-16 code units; the regex crate operates on
//! Unicode scalars — identical for the ASCII fixture domain, divergent for
//! astral/surrogate inputs (out of domain).

use regex::Regex;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Allow,
    Deny,
    Ask,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Rule {
    pub permission: String,
    pub pattern: String,
    pub action: Action,
}

pub type Ruleset = Vec<Rule>;

/// Wildcard.match (unix flags).
pub fn wildcard_match(input: &str, pattern: &str) -> bool {
    let input = input.replace('\\', "/");
    let pattern = pattern.replace('\\', "/");
    let mut escaped = String::new();
    for c in pattern.chars() {
        if matches!(c, '.' | '+' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\') {
            escaped.push('\\');
        }
        escaped.push(c);
    }
    let escaped = escaped.replace('*', ".*").replace('?', ".");
    let escaped = match escaped.strip_suffix(" .*") {
        Some(core) => format!("{}( .*)?", core),
        None => escaped,
    };
    let re = Regex::new(&format!("(?s)^{}$", escaped)).expect("escaped pattern is a valid regex");
    re.is_match(&input)
}

/// Permission.evaluate: LAST matching rule wins (findLast); no match →
/// { action: "ask", permission, pattern: "*" }.
pub fn evaluate(permission: &str, pattern: &str, rulesets: &[Ruleset]) -> Rule {
    let rules = rulesets.iter().flatten();
    let mut found: Option<&Rule> = None;
    for rule in rules {
        if wildcard_match(permission, &rule.permission) && wildcard_match(pattern, &rule.pattern) {
            found = Some(rule);
        }
    }
    found.cloned().unwrap_or(Rule {
        permission: permission.to_string(),
        pattern: "*".to_string(),
        action: Action::Ask,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wildcard_pins() {
        assert!(wildcard_match("test-a/alpha", "test-a/*"));
        assert!(wildcard_match("test-a/alpha", "*"));
        assert!(!wildcard_match("test-b/alpha", "test-a/*"));
        assert!(wildcard_match("ls", "ls *"));
        assert!(wildcard_match("ls -la", "ls *"));
        assert!(wildcard_match("a?c", "a?c")); // literal ? in input, escaped in pattern
        assert!(wildcard_match("abc", "a?c"));
        assert!(wildcard_match("a/b", "a\\b")); // backslash normalized to /
        assert!(wildcard_match("a.b", "a.b"));
        assert!(!wildcard_match("axb", "a.b")); // dot escaped, not wildcard
        assert!(wildcard_match("a\nb", "a*b")); // dotAll
    }

    #[test]
    fn evaluate_last_match_wins() {
        let ruleset: Ruleset = vec![
            Rule { permission: "task_model".into(), pattern: "*".into(), action: Action::Allow },
            Rule { permission: "task_model".into(), pattern: "test-b/*".into(), action: Action::Deny },
        ];
        assert_eq!(evaluate("task_model", "test-a/x", &[ruleset.clone()]).action, Action::Allow);
        assert_eq!(evaluate("task_model", "test-b/x", &[ruleset]).action, Action::Deny);
        assert_eq!(evaluate("task_model", "x", &[]).action, Action::Ask);
    }
}