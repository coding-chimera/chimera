#!/usr/bin/env bun

import { $ } from "bun"
import fs from "fs"
import os from "os"
import path from "path"
import { fileURLToPath } from "url"
import { createSolidTransformPlugin } from "@opentui/solid/bun-plugin"
import { resolveVersion } from "./version"
import { packNpmTarballs } from "./pack-local"
import {
  assertNoEmbeddedBuildPaths,
  createPlatformPackageManifest,
  kernelPrebuildPlatformDir,
  npmPlatformTargets,
  type NpmPlatformTarget,
  packageLicenseFiles,
  parsePackageVariant,
  parsePackageVariantMetadata,
  platformPackageName,
  platformPackageNames,
  transformCommonJsPathGlobals,
  writePackageLicenseFiles,
} from "./package-variant"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const dir = path.resolve(__dirname, "..")

process.chdir(dir)

await import("./generate.ts")

import { Script } from "@opencode-ai/script"
import pkg from "../package.json"

// Load migrations from migration directories
const migrationDirs = (
  await fs.promises.readdir(path.join(dir, "migration"), {
    withFileTypes: true,
  })
)
  .filter((entry) => entry.isDirectory() && /^\d{4}\d{2}\d{2}\d{2}\d{2}\d{2}/.test(entry.name))
  .map((entry) => entry.name)
  .sort()

const migrations = await Promise.all(
  migrationDirs.map(async (name) => {
    const file = path.join(dir, "migration", name, "migration.sql")
    const sql = await Bun.file(file).text()
    const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(name)
    const timestamp = match
      ? Date.UTC(
          Number(match[1]),
          Number(match[2]) - 1,
          Number(match[3]),
          Number(match[4]),
          Number(match[5]),
          Number(match[6]),
        )
      : 0
    return { sql, timestamp, name }
  }),
)
console.log(`Loaded ${migrations.length} migrations`)

const graphSchema = await Bun.file(path.join(dir, "src/graph/db/schema.sql")).text()
const graphWasmOutDir = path.dirname(Bun.resolveSync("tree-sitter-wasms/out/tree-sitter-typescript.wasm", dir))
const graphVendoredWasmDir = path.join(dir, "src/graph/extraction/wasm")
const webTreeSitterRuntimeDir = path.dirname(Bun.resolveSync("web-tree-sitter/tree-sitter.wasm", dir))

async function copyGraphGrammarWasms(targetDir: string) {
  const grammarDir = path.join(targetDir, "tree-sitter-wasms", "out")
  await fs.promises.mkdir(grammarDir, { recursive: true })

  for (const file of (await fs.promises.readdir(graphWasmOutDir)).filter((item) => item.endsWith(".wasm"))) {
    await fs.promises.copyFile(path.join(graphWasmOutDir, file), path.join(grammarDir, file))
  }

  for (const file of (await fs.promises.readdir(graphVendoredWasmDir)).filter((item) => item.endsWith(".wasm"))) {
    await fs.promises.copyFile(path.join(graphVendoredWasmDir, file), path.join(grammarDir, file))
  }
}

async function copyWebTreeSitterRuntime(targetDir: string) {
  const runtimeDir = path.join(targetDir, "web-tree-sitter")
  await fs.promises.mkdir(runtimeDir, { recursive: true })

  for (const file of ["tree-sitter.cjs", "tree-sitter.wasm"]) {
    await fs.promises.copyFile(path.join(webTreeSitterRuntimeDir, file), path.join(runtimeDir, file))
  }
}

/**
 * Copy the native codegraph-kernel addon (when prebuilt for this target) into
 * the platform package at bin/kernel/codegraph-kernel.node — the loader's
 * execPath-adjacent search candidate (src/graph/extraction/kernel/loader.ts,
 * candidate 2: <dir of binary>/kernel/codegraph-kernel.node), same asset
 * convention as copyGraphGrammarWasms above.
 *
 * A MISSING prebuild is a warning, not a build failure, by design: the kernel
 * is optional everywhere and every load failure degrades to the wasm
 * extraction arm (loader resolves to null; indexing stays correct, just
 * slower). Platforms whose prebuild hasn't been built yet therefore ship
 * without the kernel and automatically take the wasm fallback.
 *
 * Matrix-aware (release-side campaign, UPSTREAM_RUST_KERNEL_PLAN.md §2.3/
 * §3 P0.5): the source dir is kernelPrebuildPlatformDir(target) — the
 * (os, arch, libc) axis. musl packages read their own -musl prebuild (a
 * glibc-linked .node will not dlopen on musl); baseline (avx2: false)
 * packages share the non-baseline artifact (the crate compiles with no
 * target-cpu flags). Windows prebuilds are the cargo .dll renamed to
 * .node — the napi/node-gyp convention; Node/Bun dlopen it unchanged.
 * CI stages the legs through the publish.yml kernel-prebuild job into
 * codegraph-kernel/prebuilds/ before this build runs (locally:
 * packages/chimera/script/build-kernel.sh --target …).
 */
async function copyKernelPrebuild(targetBinDir: string, target: NpmPlatformTarget) {
  const platformDir = kernelPrebuildPlatformDir(target)
  const source = path.join(dir, "..", "..", "codegraph-kernel", "prebuilds", platformDir, "codegraph-kernel.node")
  if (!fs.existsSync(source)) {
    console.warn(
      `kernel: no prebuild for ${platformDir} (${path.relative(dir, source)}) — shipping without the native kernel; wasm fallback applies`,
    )
    return
  }
  const kernelDir = path.join(targetBinDir, "kernel")
  await fs.promises.mkdir(kernelDir, { recursive: true })
  await fs.promises.copyFile(source, path.join(kernelDir, "codegraph-kernel.node"))
  console.log(`kernel: bundled ${path.relative(dir, source)} -> ${path.relative(dir, kernelDir)}/codegraph-kernel.node`)
}

/**
 * Copy the native chimera-transport addon (when prebuilt for this target)
 * into the platform package at bin/transport/chimera-transport.node — the
 * loader's execPath-adjacent search candidate
 * (src/provider/sdk/native-transport/loader.ts, candidate 2: <dir of
 * binary>/transport/chimera-transport.node), same asset convention as
 * copyKernelPrebuild above.
 *
 * A MISSING prebuild is a warning, not a build failure: the transport is
 * optional and every load failure degrades to Bun fetch. Reuses
 * kernelPrebuildPlatformDir's (os, arch, libc) axis — the transport crate
 * also compiles with no target-cpu flags, so baseline packages share the
 * non-baseline artifact. Stage legs locally with
 * packages/chimera/script/build-transport.sh --target …
 */
async function copyTransportPrebuild(targetBinDir: string, target: NpmPlatformTarget) {
  const platformDir = kernelPrebuildPlatformDir(target)
  const source = path.join(dir, "..", "..", "chimera-transport", "prebuilds", platformDir, "chimera-transport.node")
  if (!fs.existsSync(source)) {
    console.warn(
      `transport: no prebuild for ${platformDir} (${path.relative(dir, source)}) — shipping without the native transport; Bun fetch fallback applies`,
    )
    return
  }
  const transportDir = path.join(targetBinDir, "transport")
  await fs.promises.mkdir(transportDir, { recursive: true })
  await fs.promises.copyFile(source, path.join(transportDir, "chimera-transport.node"))
  console.log(
    `transport: bundled ${path.relative(dir, source)} -> ${path.relative(dir, transportDir)}/chimera-transport.node`,
  )
}

async function copySessionDataPrebuild(targetBinDir: string, target: NpmPlatformTarget) {
  const platformDir = kernelPrebuildPlatformDir(target)
  const source = path.join(
    dir,
    "..",
    "..",
    "chimera-session-data",
    "prebuilds",
    platformDir,
    "chimera-session-data.node",
  )
  if (!fs.existsSync(source)) {
    console.warn(
      `session-data: no prebuild for ${platformDir} (${path.relative(dir, source)}) — shipping without native session data; legacy TS session store fallback applies`,
    )
    return
  }
  const sessionDataDir = path.join(targetBinDir, "session-data")
  await fs.promises.mkdir(sessionDataDir, { recursive: true })
  await fs.promises.copyFile(source, path.join(sessionDataDir, "chimera-session-data.node"))
  console.log(
    `session-data: bundled ${path.relative(dir, source)} -> ${path.relative(dir, sessionDataDir)}/chimera-session-data.node`,
  )
}

/**
 * Copy the native chimera-schedule-core addon (when prebuilt for this target)
 * into the platform package at bin/schedule-core/chimera-schedule-core.node —
 * the loader's execPath-adjacent search candidate (<dir of binary>/
 * schedule-core/chimera-schedule-core.node), same asset convention as
 * copyTransportPrebuild above.
 *
 * A MISSING prebuild is a warning, not a build failure: the scheduling view
 * is optional and every load failure (including an ABI major mismatch) is
 * fail-closed to the in-tree TS arm; CHIMERA_SCHEDULING_VIEW_NATIVE=0 is the
 * emergency kill switch (the native arm is on by default). Reuses
 * kernelPrebuildPlatformDir's (os, arch, libc) axis — the crate compiles with
 * no target-cpu flags, so baseline packages share the non-baseline artifact.
 * Unlike the root-level sibling crates this crate lives under crates/; stage
 * legs at crates/chimera-schedule-core/prebuilds/<platformDir>/ before this
 * build runs.
 */
async function copyScheduleCorePrebuild(targetBinDir: string, target: NpmPlatformTarget) {
  const platformDir = kernelPrebuildPlatformDir(target)
  const source = path.join(
    dir,
    "..",
    "..",
    "crates",
    "chimera-schedule-core",
    "prebuilds",
    platformDir,
    "chimera-schedule-core.node",
  )
  if (!fs.existsSync(source)) {
    console.warn(
      `schedule-core: no prebuild for ${platformDir} (${path.relative(dir, source)}) — shipping without the native scheduling view; TS scheduling arm fallback applies`,
    )
    return
  }
  const scheduleCoreDir = path.join(targetBinDir, "schedule-core")
  await fs.promises.mkdir(scheduleCoreDir, { recursive: true })
  await fs.promises.copyFile(source, path.join(scheduleCoreDir, "chimera-schedule-core.node"))
  console.log(
    `schedule-core: bundled ${path.relative(dir, source)} -> ${path.relative(dir, scheduleCoreDir)}/chimera-schedule-core.node`,
  )
}

const singleFlag = process.argv.includes("--single")
// Cross-leg local builds: --platform=<leg> restricts the matrix to exactly one
// npm platform target ("linux-x64" or the full platform package name). Host-only
// steps (codesign, smoke test) stay gated on the current platform, so a foreign
// leg builds and packs without executing any fresh binary on this machine.
const platformFlag = process.argv.find((arg) => arg.startsWith("--platform="))?.slice("--platform=".length)
if (platformFlag && singleFlag) {
  throw new Error(
    "--platform and --single are mutually exclusive: --platform selects one cross leg, --single builds the host leg",
  )
}
const baselineFlag = process.argv.includes("--baseline")
const skipInstall = process.argv.includes("--skip-install")
const sourcemapsFlag = process.argv.includes("--sourcemaps")
const plugin = createSolidTransformPlugin()
const relocatableCommonJsPlugin: Bun.BunPlugin = {
  name: "chimera-relocatable-commonjs-globals",
  setup(build) {
    build.onLoad({ filter: /node_modules[\\/].*\.[cm]?js$/ }, async (args) => {
      const source = await Bun.file(args.path).text()
      if (!source.includes("__dirname") && !source.includes("__filename")) return
      return {
        contents: await transformCommonJsPathGlobals({ source, filename: args.path }),
        loader: args.loader,
      }
    })
  },
}
const packageVariantFlag = process.argv.find((arg) => arg.startsWith("--package-variant="))
const explicitVariant = packageVariantFlag?.slice("--package-variant=".length)
// WebUI assets embed by default; --no-webui or --package-variant=no-webui opts out.
const noWebUiFlag = process.argv.includes("--no-webui") || explicitVariant === "no-webui"
const withWebUiFlag =
  !noWebUiFlag &&
  (process.argv.includes("--with-webui") ||
    process.argv.includes("--embed-web-ui") ||
    explicitVariant === "with-webui" ||
    explicitVariant === undefined)
const embedLegacyWebUiFlag = withWebUiFlag || process.argv.includes("--embed-legacy-web-ui")
const embedNewWebUiFlag = withWebUiFlag || process.argv.includes("--embed-newweb-ui")
const skipEmbedWebUi = process.argv.includes("--skip-embed-web-ui")
const skipEmbedNewWebUi = process.argv.includes("--skip-embed-newweb-ui")
const embedLegacyWebUi = !skipEmbedWebUi && embedLegacyWebUiFlag
const embedNewWebUi = !skipEmbedWebUi && !skipEmbedNewWebUi && embedNewWebUiFlag
const packageVariant = parsePackageVariant(
  packageVariantFlag?.slice("--package-variant=".length) ??
    (embedLegacyWebUi || embedNewWebUi ? "with-webui" : "no-webui"),
)
if (packageVariant === "no-webui" && (embedLegacyWebUi || embedNewWebUi)) {
  throw new Error("no-webui package variant cannot embed WebUI assets")
}
if (packageVariant === "with-webui" && !embedNewWebUi) {
  throw new Error("with-webui package variant requires embedded NewWeb UI assets")
}
const preserveNpmTarballs = process.argv.includes("--preserve-npm-tarballs")
console.log(`Package variant: ${packageVariant}`)
const buildVersion = resolveVersion({ currentVersion: pkg.version })
const forbiddenBuildRoots = [
  dir,
  path.resolve(dir, "../.."),
  path.resolve(dir, "../../.."),
  os.homedir(),
  process.env.GITHUB_WORKSPACE,
  process.env.CI_PROJECT_DIR,
  process.env.BUILD_WORKSPACE_DIRECTORY,
].filter((root): root is string => Boolean(root))

const createEmbeddedWebUIBundle = async (input: { label: string; packageDir: string }) => {
  console.log(`Building ${input.label} UI to embed in the binary`)
  const appDir = path.join(import.meta.dirname, input.packageDir)
  if (input.label === "NewWeb") {
    const checkoutSdk = fs.realpathSync(path.resolve(appDir, "../sdk/js"))
    const resolvedSdk = fs.realpathSync(Bun.resolveSync("@opencode-ai/sdk/v2/client", appDir))
    if (!resolvedSdk.startsWith(checkoutSdk + path.sep)) {
      throw new Error(
        `NewWeb must resolve @opencode-ai/sdk from the checkout (${checkoutSdk}), received ${resolvedSdk}`,
      )
    }
  }
  const dist = path.join(appDir, "dist")
  await $`bun run --cwd ${appDir} build`.env({
    ...process.env,
    CHIMERA_VERSION: buildVersion,
    CHIMERA_CHANNEL: Script.channel,
    OPENCODE_VERSION: buildVersion,
    OPENCODE_CHANNEL: Script.channel,
  })
  const files = (await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: dist })))
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !file.endsWith(".map"))
    .sort()
  if (input.label === "NewWeb" && !files.includes("index.html")) {
    throw new Error("NewWeb bundle must contain index.html")
  }
  const imports = files.map((file, i) => {
    const spec = path.relative(dir, path.join(dist, file)).replaceAll("\\", "/")
    return `import file_${i} from ${JSON.stringify(spec.startsWith(".") ? spec : `./${spec}`)} with { type: "file" };`
  })
  const entries = files.map((file, i) => `  ${JSON.stringify(file)}: file_${i},`)
  return [
    `// Import all files as file_$i with type: "file"`,
    ...imports,
    `// Export with original mappings`,
    `export default {`,
    ...entries,
    `}`,
  ].join("\n")
}

const embeddedWebUIFileMap = embedLegacyWebUi
  ? await createEmbeddedWebUIBundle({ label: "Web", packageDir: "../../app" })
  : null
const embeddedNewWebUIFileMap = embedNewWebUi
  ? await createEmbeddedWebUIBundle({ label: "NewWeb", packageDir: "../../newweb" })
  : null

const targets = platformFlag
  ? npmPlatformTargets.filter((item) => {
      const legName = platformPackageName(pkg.name, item)
      return legName === platformFlag || legName === `${pkg.name}-${platformFlag}`
    })
  : singleFlag
    ? npmPlatformTargets.filter((item) => {
        if (item.os !== process.platform || item.arch !== process.arch) {
          return false
        }

        // When building for the current platform, prefer a single native binary by default.
        // Baseline binaries require additional Bun artifacts and can be flaky to download.
        if (item.avx2 === false) {
          return baselineFlag
        }

        // also skip abi-specific builds for the same reason
        if (item.abi !== undefined) {
          return false
        }

        return true
      })
    : npmPlatformTargets
if (platformFlag && targets.length !== 1) {
  throw new Error(
    `--platform=${platformFlag} must select exactly one leg (matched: ${
      targets.map((item) => platformPackageName(pkg.name, item)).join(", ") || "none"
    }; e.g. "linux-x64")`,
  )
}

const preservedTarballDir = preserveNpmTarballs
  ? await fs.promises.mkdtemp(path.join(os.tmpdir(), "chimera-npm-tarballs-"))
  : undefined
const existingTarballDir = path.join(dir, "dist", "npm-tarballs")
if (preservedTarballDir && fs.existsSync(existingTarballDir)) {
  for (const file of (await fs.promises.readdir(existingTarballDir)).filter((item) => item.endsWith(".tgz"))) {
    await fs.promises.copyFile(path.join(existingTarballDir, file), path.join(preservedTarballDir, file))
  }
}

await $`rm -rf dist`
await fs.promises.mkdir(path.join(dir, "dist"), { recursive: true })
await Bun.file(path.join(dir, "dist", "package-variant.json")).write(
  JSON.stringify(
    parsePackageVariantMetadata(
      {
        variant: packageVariant,
        version: buildVersion,
        embedLegacyWebUi,
        embedNewWebUi,
        expectedPlatformPackages: platformPackageNames(pkg.name, targets),
      },
      pkg.name,
    ),
    null,
    2,
  ),
)

const binaries: Record<string, string> = {}
if (!skipInstall) {
  await $`bun install --no-save --os="*" --cpu="*" @opentui/core@${pkg.dependencies["@opentui/core"]}`
  await $`bun install --no-save --os="*" --cpu="*" @parcel/watcher@${pkg.dependencies["@parcel/watcher"]}`
}
for (const item of targets) {
  const name = platformPackageName(pkg.name, item)
  console.log(`building ${name}`)
  await $`mkdir -p dist/${name}/bin`

  const localPath = path.resolve(dir, "node_modules/@opentui/core/parser.worker.js")
  const rootPath = path.resolve(dir, "../../node_modules/@opentui/core/parser.worker.js")
  const parserWorker = fs.realpathSync(fs.existsSync(localPath) ? localPath : rootPath)
  const workerPath = "./src/cli/cmd/tui/worker.ts"
  const parseWorkerPath = "./src/graph/extraction/parse-worker.ts"
  // The graph writer worker entry is embedded like the parse worker; source
  // runs keep the literal new URL fallback in src/graph/worker/index.ts.
  const graphWriterWorkerPath = "./src/graph/worker/graph-writer.worker.ts"

  // Use platform-specific bunfs root path based on target OS
  const bunfsRoot = item.os === "win32" ? "B:/~BUN/root/" : "/$bunfs/root/"
  const workerRelativePath = path.relative(dir, parserWorker).replaceAll("\\", "/")

  const binaryName = item.os === "win32" ? "chimera.exe" : "chimera"
  const embeddedWebUIEntrypoint = "chimera-web-ui.gen.ts"
  const embeddedNewWebUIEntrypoint = "chimera-newweb-ui.gen.ts"

  const binaryPath = path.join(dir, "dist", name, "bin", binaryName)
  await Bun.build({
    conditions: ["node"],
    tsconfig: "./tsconfig.json",
    plugins: [relocatableCommonJsPlugin, plugin],
    external: ["node-gyp", "playwright-core"],
    format: "esm",
    minify: true,
    sourcemap: sourcemapsFlag ? "linked" : "none",
    splitting: true,
    compile: {
      autoloadBunfig: false,
      autoloadDotenv: false,
      autoloadTsconfig: true,
      autoloadPackageJson: true,
      target: name.replace(pkg.name, "bun") as any,
      outfile: `dist/${name}/bin/${binaryName}`,
      execArgv: ["--liftoff-only", `--user-agent=chimera/${buildVersion}`, "--use-system-ca", "--"],
      windows: {},
    },
    files: {
      ...(embeddedWebUIFileMap ? { [embeddedWebUIEntrypoint]: embeddedWebUIFileMap } : {}),
      ...(embeddedNewWebUIFileMap ? { [embeddedNewWebUIEntrypoint]: embeddedNewWebUIFileMap } : {}),
    },
    entrypoints: [
      "./src/entry.ts",
      parserWorker,
      workerPath,
      parseWorkerPath,
      graphWriterWorkerPath,
      ...(embeddedWebUIFileMap ? [embeddedWebUIEntrypoint] : []),
      ...(embeddedNewWebUIFileMap ? [embeddedNewWebUIEntrypoint] : []),
    ],
    define: {
      OPENCODE_VERSION: `'${buildVersion}'`,
      OPENCODE_MIGRATIONS: JSON.stringify(migrations),
      CHIMERA_DB_SCHEMA: JSON.stringify(graphSchema),
      CHIMERA_BUNDLED_RUNTIME: "true",
      OTUI_TREE_SITTER_WORKER_PATH: bunfsRoot + workerRelativePath,
      OPENCODE_WORKER_PATH: workerPath,
      CHIMERA_PARSE_WORKER_PATH: parseWorkerPath,
      CHIMERA_GRAPH_WRITER_WORKER_PATH: graphWriterWorkerPath,
      OPENCODE_CHANNEL: `'${Script.channel}'`,
      OPENCODE_LIBC: item.os === "linux" ? `'${item.abi ?? "glibc"}'` : "",
    },
  })

  // Bun's compile step can emit a Mach-O whose embedded adhoc signature does
  // not match the file contents (observed on darwin-arm64 with a large
  // embedded WebUI payload): the kernel then SIGKILLs every exec ("Killed: 9")
  // on any later exec, while the build-time smoke test can still pass through
  // macOS's stale per-inode signature cache. Force a fresh adhoc signature
  // and verify it on disk so broken artifacts fail the build here.
  // Gated to darwin hosts: publish.yml's build-cli cross-compiles the full
  // target matrix on ubuntu-latest where no codesign tool exists — darwin
  // artifacts built on Linux stay unprotected until rcodesign lands there.
  if (item.os === "darwin" && process.platform === "darwin") {
    await $`codesign --sign - --force ${binaryPath}`
    await $`codesign --verify ${binaryPath}`
  }

  assertNoEmbeddedBuildPaths({
    artifactPath: path.relative(dir, binaryPath),
    bytes: new Uint8Array(await Bun.file(binaryPath).arrayBuffer()),
    roots: forbiddenBuildRoots,
  })

  await copyGraphGrammarWasms(path.join(dir, "dist", name, "bin"))
  await copyWebTreeSitterRuntime(path.join(dir, "dist", name, "bin"))
  await copyKernelPrebuild(path.join(dir, "dist", name, "bin"), item)
  await copyTransportPrebuild(path.join(dir, "dist", name, "bin"), item)
  await copySessionDataPrebuild(path.join(dir, "dist", name, "bin"), item)
  await copyScheduleCorePrebuild(path.join(dir, "dist", name, "bin"), item)

  // Smoke test: only run if binary is for current platform. Set
  // CHIMERA_BUILD_SKIP_SMOKE=1 to skip it where executing a freshly built
  // binary is restricted — binary execution verification is then a
  // separately authorized step (CI covers the same check on release builds).
  const skipSmoke = ["1", "true"].includes(process.env.CHIMERA_BUILD_SKIP_SMOKE ?? "")
  if (!skipSmoke && item.os === process.platform && item.arch === process.arch && !item.abi) {
    const smokeCwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), "chimera-smoke-"))
    console.log(`Running smoke test: ${path.relative(dir, binaryPath)} --version`)
    try {
      const versionOutput = await $`${binaryPath} --version`.cwd(smokeCwd).text()
      console.log(`Smoke test passed: ${versionOutput.trim()}`)
    } catch (e) {
      console.error(`Smoke test failed for ${name}:`, e)
      process.exit(1)
    } finally {
      await fs.promises.rm(smokeCwd, { recursive: true, force: true })
    }
  }

  await $`rm -rf ./dist/${name}/bin/tui`
  await writePackageLicenseFiles({ packageDir: path.join(dir, "dist", name), variant: packageVariant, projectDir: dir })
  await Bun.file(`dist/${name}/package.json`).write(
    JSON.stringify(
      createPlatformPackageManifest({ name, version: buildVersion, target: item, variant: packageVariant }),
      null,
      2,
    ),
  )
  binaries[name] = buildVersion
}

await packNpmTarballs({ variant: packageVariant })
if (preservedTarballDir) {
  const tarballDir = path.join(dir, "dist", "npm-tarballs")
  await fs.promises.mkdir(tarballDir, { recursive: true })
  for (const file of await fs.promises.readdir(preservedTarballDir)) {
    const target = path.join(tarballDir, file)
    if (!fs.existsSync(target)) await fs.promises.copyFile(path.join(preservedTarballDir, file), target)
  }
  await fs.promises.rm(preservedTarballDir, { recursive: true, force: true })
}

if (Script.release) {
  const archiveVariantSuffix = packageVariant === "with-webui" ? "-with-webui" : ""
  for (const key of Object.keys(binaries)) {
    const archiveName = `${key}${archiveVariantSuffix}`
    const packageDir = path.join(dir, "dist", key)
    const binDir = path.join(packageDir, "bin")
    const licenseFiles = packageLicenseFiles(packageVariant)
    await Promise.all(
      licenseFiles.map((file) => fs.promises.copyFile(path.join(packageDir, file), path.join(binDir, file))),
    )
    try {
      if (key.includes("linux")) {
        await $`tar -czf ../../${archiveName}.tar.gz *`.cwd(binDir)
      } else {
        await $`zip -r ../../${archiveName}.zip *`.cwd(binDir)
      }
    } finally {
      await Promise.all(licenseFiles.map((file) => fs.promises.rm(path.join(binDir, file), { force: true })))
    }
  }
  const releaseArchives = (await fs.promises.readdir(path.join(dir, "dist")))
    .filter((file) => file.endsWith(".zip") || file.endsWith(".tar.gz"))
    .map((file) => path.join(dir, "dist", file))
  await $`gh release upload v${buildVersion} ${releaseArchives} --clobber --repo ${process.env.GH_REPO}`
}

export { binaries }
