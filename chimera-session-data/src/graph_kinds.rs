//! Canonical node and edge kind vocabulary shared with `codegraph-kernel`.
//! Keep indices aligned with `codegraph-kernel/src/buffers.rs`.

pub const NONE: u32 = 0xFFFF_FFFF;

pub const NODE_KINDS: [&str; 24] = [
    "file",
    "module",
    "class",
    "struct",
    "interface",
    "trait",
    "protocol",
    "function",
    "method",
    "property",
    "field",
    "variable",
    "constant",
    "enum",
    "enum_member",
    "type_alias",
    "namespace",
    "parameter",
    "import",
    "export",
    "route",
    "component",
    "union",
    "statement",
];

pub const EDGE_KINDS: [&str; 13] = [
    "contains",
    "calls",
    "imports",
    "exports",
    "extends",
    "implements",
    "references",
    "type_of",
    "returns",
    "instantiates",
    "overrides",
    "decorates",
    "navigates",
];
