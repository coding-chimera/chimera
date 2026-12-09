# Chimera agent package

This package is the complete Chimera agent runtime: the opencode-derived agent plus the built-in Chimera graph and propagation-audit runtime. The npm package name is `@coding-chimera/chimera`; the only public CLI command is `chimera`.

To install from npm:

```bash
npm install -g @coding-chimera/chimera
chimera
```

Graph/runtime commands are available under the agent command:

```bash
chimera graph status
chimera --graph status
```

Do not publish or document `opencode` or `codegraph` as public bins for this package.

## Development

Install development dependencies from the `chimera/` workspace root:

```bash
bun install
```

Run the agent from this package directory:

```bash
bun run --conditions=browser src/index.ts
```

Typecheck from this package directory:

```bash
bun typecheck
```

## Build And Package

Build the 3-package distribution for the current platform from this package directory:

```bash
OPENCODE_CHANNEL=latest bun run build --single --skip-install
```

Chimera decouples the CLI binary from the NewWeb static assets into three packages:

1. `@coding-chimera/chimera` — MIT-licensed CLI launcher and meta-package (`optionalDependencies` declares the platform binaries plus `@coding-chimera/chimera-webui`).
2. `@coding-chimera/chimera-<os>-<arch>` — MIT-licensed compiled platform binary and CodeGraph runtime assets (contains no embedded NewWeb payload).
3. `@coding-chimera/chimera-webui` — GPL-3.0-only platform-independent static WebUI package (`dist/`, `LICENSE`, `NOTICE`).

To build and pack **only** `@coding-chimera/chimera-webui` (for fast WebUI updates without recompiling the CLI binary):

```bash
bun run build:webui
```

Pass `--skip-webui` to `bun run build` if you want to build only the MIT CLI and platform packages without staging `@coding-chimera/chimera-webui`.

The tarballs are written under:

```text
dist/npm-tarballs/
```

For example, on `darwin-arm64`:

- `coding-chimera-chimera-<version>.tgz`
- `coding-chimera-chimera-darwin-arm64-<version>.tgz`
- `coding-chimera-chimera-webui-<version>.tgz`

Standalone CLI archives keep compatibility names such as `chimera-darwin-arm64.zip` and include the MIT `LICENSE` at the archive root.

Install the locally built tarballs into a temporary npm prefix:

```bash
prefix="$(mktemp -d)"
npm install -g --prefix "$prefix" \
  dist/npm-tarballs/coding-chimera-chimera-darwin-arm64-*.tgz \
  dist/npm-tarballs/coding-chimera-chimera-webui-*.tgz \
  dist/npm-tarballs/coding-chimera-chimera-[0-9]*.tgz
"$prefix/bin/chimera" --version
"$prefix/bin/chimera" --graph --help
```

To upgrade only the WebUI assets on an existing installation (a running `chimera web` server hot-reloads the updated assets automatically without restarting):

```bash
npm install -g dist/npm-tarballs/coding-chimera-chimera-webui-*.tgz
```

You can also point `CHIMERA_WEBUI_DIR` to any built `packages/newweb/dist` directory to override the installed `@coding-chimera/chimera-webui` package at runtime.

Smoke-test the installed graph runtime from a temporary TypeScript project:

```bash
project="$(mktemp -d)"
printf 'export function add(a: number, b: number) { return a + b }\n' > "$project/add.ts"
"$prefix/bin/chimera" graph init "$project"
"$prefix/bin/chimera" graph status "$project"
"$prefix/bin/chimera" graph query add --path "$project"
```

The generated main tarball has `package.json.name === "@coding-chimera/chimera"` and exposes only the `chimera` bin. The platform tarball is named `@coding-chimera/chimera-<os>-<arch>` internally and contains the compiled `bin/chimera` binary plus graph runtime assets.

## Package licenses

`@coding-chimera/chimera` and `@coding-chimera/chimera-<os>-<arch>` use `license: MIT`, include the repository root MIT `LICENSE`, and contain no NewWeb payload.

`@coding-chimera/chimera-webui` uses `license: GPL-3.0-only`, includes the GPLv3 `LICENSE` from `packages/newweb/LICENSE`, and includes `NOTICE` identifying the OpenCodeUI-derived static frontend assets and their standalone package boundary.

## Platform verification help wanted

The current maintainer has not yet verified the full Linux and Windows build,
pack, and install matrix. Linux and Windows users are encouraged to try the
commands above on their own machines. If you hit a platform-specific problem,
please report it to the maintainer with the OS, architecture, command output,
and any relevant logs. Fixes or pull requests are especially welcome if you are
able to investigate and patch the issue locally.
