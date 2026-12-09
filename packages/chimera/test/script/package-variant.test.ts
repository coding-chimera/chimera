import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import {
  assertNoEmbeddedBuildPaths,
  createPlatformPackageManifest,
  createWebUiPackageManifest,
  kernelPrebuildPlatformDir,
  npmPlatformTargets,
  parsePackageVariantMetadata,
  platformPackageName,
  platformPackageNames,
  RUNTIME_PACKAGE_LICENSE,
  runtimeLicenseFiles,
  transformCommonJsPathGlobals,
  validatePlatformPackageSet,
  WEBUI_PACKAGE_LICENSE,
  webuiLicenseFiles,
  webuiPackageName,
  writeRuntimeLicenseFiles,
  writeWebUiLicenseFiles,
  type PackageVariantMetadata,
} from "../../script/package-variant"
import pkg from "../../package.json"

const dirs: string[] = []
const projectDir = path.resolve(import.meta.dir, "../..")
// CI checks out without submodules on some jobs; the with-WebUI license is
// vendored from packages/newweb, so this case can only run when it exists.
const hasNewWebLicense = await Bun.file(path.join(projectDir, "..", "newweb", "LICENSE")).exists()

const expectedPlatformPackages = [
  "@coding-chimera/chimera-linux-arm64",
  "@coding-chimera/chimera-linux-x64",
  "@coding-chimera/chimera-linux-x64-baseline",
  "@coding-chimera/chimera-linux-arm64-musl",
  "@coding-chimera/chimera-linux-x64-musl",
  "@coding-chimera/chimera-linux-x64-baseline-musl",
  "@coding-chimera/chimera-darwin-arm64",
  "@coding-chimera/chimera-darwin-x64",
  "@coding-chimera/chimera-darwin-x64-baseline",
  "@coding-chimera/chimera-windows-arm64",
  "@coding-chimera/chimera-windows-x64",
  "@coding-chimera/chimera-windows-x64-baseline",
]

function metadata(overrides: Partial<PackageVariantMetadata> = {}): PackageVariantMetadata {
  return {
    version: "1.2.3",
    embedLegacyWebUi: false,
    includeWebUiPackage: true,
    expectedPlatformPackages: [...expectedPlatformPackages],
    ...overrides,
  }
}

function platformVersions(names = expectedPlatformPackages, version = "1.2.3") {
  return names.map((name) => ({ name, version }))
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe("script.package-variant", () => {
  test("derives canonical package identities across the 3-package distribution", () => {
    expect(pkg.name).toBe("@coding-chimera/chimera")
    expect(pkg.bin).toEqual({ chimera: "./bin/chimera" })
    expect(webuiPackageName(pkg.name)).toBe("@coding-chimera/chimera-webui")
    expect(platformPackageName(pkg.name, { os: "darwin", arch: "arm64" })).toBe("@coding-chimera/chimera-darwin-arm64")
    expect(platformPackageName(pkg.name, { os: "win32", arch: "x64", avx2: false })).toBe(
      "@coding-chimera/chimera-windows-x64-baseline",
    )
  })

  test("separates MIT runtime licenses from GPL-3.0-only standalone WebUI license files", () => {
    expect(RUNTIME_PACKAGE_LICENSE).toBe("MIT")
    expect(WEBUI_PACKAGE_LICENSE).toBe("GPL-3.0-only")
    expect(runtimeLicenseFiles()).toEqual(["LICENSE"])
    expect(webuiLicenseFiles()).toEqual(["LICENSE", "NOTICE"])
  })

  test("writes the root MIT license and cleans stale GPL files for runtime packages", async () => {
    const packageDir = await fs.mkdtemp(path.join(os.tmpdir(), "chimera-runtime-license-"))
    dirs.push(packageDir)
    await Promise.all([
      Bun.write(path.join(packageDir, "LICENSE-MIT"), "stale"),
      Bun.write(path.join(packageDir, "NOTICE"), "stale"),
    ])
    await writeRuntimeLicenseFiles({ packageDir, projectDir })
    expect(new Set(await fs.readdir(packageDir))).toEqual(new Set(["LICENSE"]))
    expect(await Bun.file(path.join(packageDir, "LICENSE")).text()).toBe(
      await Bun.file(path.join(projectDir, "..", "..", "LICENSE")).text(),
    )
  })

  test.skipIf(!hasNewWebLicense)("writes GPLv3 LICENSE and NOTICE for @coding-chimera/chimera-webui", async () => {
    const packageDir = await fs.mkdtemp(path.join(os.tmpdir(), "chimera-webui-license-"))
    dirs.push(packageDir)
    await Bun.write(path.join(packageDir, "LICENSE-MIT"), "stale")
    await writeWebUiLicenseFiles({ packageDir, projectDir })
    expect(new Set(await fs.readdir(packageDir))).toEqual(new Set(["LICENSE", "NOTICE"]))
    expect(await Bun.file(path.join(packageDir, "LICENSE")).text()).toBe(
      await Bun.file(path.join(projectDir, "..", "newweb", "LICENSE")).text(),
    )
    expect(await Bun.file(path.join(packageDir, "NOTICE")).text()).toBe(
      await Bun.file(path.join(projectDir, "NOTICE")).text(),
    )
  })

  test("creates the standalone @coding-chimera/chimera-webui manifest", () => {
    expect(
      createWebUiPackageManifest({
        name: "@coding-chimera/chimera-webui",
        version: "1.2.3",
      }),
    ).toEqual({
      name: "@coding-chimera/chimera-webui",
      version: "1.2.3",
      license: "GPL-3.0-only",
      files: ["dist", "LICENSE", "NOTICE"],
    })
  })

  test("defines the complete npm platform matrix once in release order", () => {
    expect(npmPlatformTargets).toHaveLength(12)
    expect(platformPackageNames(pkg.name)).toEqual(expectedPlatformPackages)
    expect(new Set(expectedPlatformPackages).size).toBe(12)
  })

  test("emits MIT platform manifests with exact npm libc constraints only for Linux targets", () => {
    expect(
      createPlatformPackageManifest({
        name: "@coding-chimera/chimera-linux-x64",
        version: "1.2.3",
        target: { os: "linux", arch: "x64" },
      }),
    ).toEqual({
      name: "@coding-chimera/chimera-linux-x64",
      version: "1.2.3",
      os: ["linux"],
      cpu: ["x64"],
      libc: ["glibc"],
      license: "MIT",
      files: ["bin", "LICENSE"],
    })
    expect(
      createPlatformPackageManifest({
        name: "@coding-chimera/chimera-linux-x64-musl",
        version: "1.2.3",
        target: { os: "linux", arch: "x64", abi: "musl" },
      }).libc,
    ).toEqual(["musl"])
    expect(
      createPlatformPackageManifest({
        name: "@coding-chimera/chimera-darwin-arm64",
        version: "1.2.3",
        target: { os: "darwin", arch: "arm64" },
      }),
    ).not.toHaveProperty("libc")
  })

  test("collapses the 12-package matrix onto the 8 kernel prebuild legs and guards the build-kernel.sh mapping", async () => {
    const dirs = npmPlatformTargets.map(kernelPrebuildPlatformDir)
    expect([...new Set(dirs)].sort()).toEqual([
      "darwin-arm64",
      "darwin-x64",
      "linux-arm64",
      "linux-arm64-musl",
      "linux-x64",
      "linux-x64-musl",
      "win32-arm64",
      "win32-x64",
    ])
    expect(kernelPrebuildPlatformDir({ os: "linux", arch: "x64", abi: "musl", avx2: false })).toBe("linux-x64-musl")
    expect(kernelPrebuildPlatformDir({ os: "win32", arch: "x64" })).toBe("win32-x64")
    expect(platformPackageName(pkg.name, { os: "win32", arch: "x64" })).toBe("@coding-chimera/chimera-windows-x64")
    const script = await fs.readFile(path.resolve(projectDir, "script/build-kernel.sh"), "utf8")
    for (const dir of new Set(dirs)) {
      expect(script).toContain(`echo "${dir}"`)
    }
  })

  test("stages session data prebuilds with the loader and package naming contract", async () => {
    const script = await fs.readFile(path.resolve(projectDir, "script/build-session-data.sh"), "utf8")
    for (const dir of new Set(npmPlatformTargets.map(kernelPrebuildPlatformDir))) {
      expect(script).toContain(`echo "${dir}"`)
    }
    const build = await fs.readFile(path.resolve(projectDir, "script/build.ts"), "utf8")
    expect(build).toContain('path.join(targetBinDir, "session-data")')
    expect(build).toContain('"chimera-session-data.node"')
    const dataPlane = await fs.readFile(path.resolve(projectDir, "src/session/data-plane.ts"), "utf8")
    expect(dataPlane).toContain('@/storage/session-addon')
    const loader = await fs.readFile(path.resolve(projectDir, "src/storage/session-addon.ts"), "utf8")
    expect(loader).toContain('path.join(path.dirname(process.execPath), "session-data", "chimera-session-data.node")')
  })

  test("excludes stale tarballs from platform and WebUI package contents", async () => {
    const packageDir = await fs.mkdtemp(path.join(os.tmpdir(), "chimera-platform-pack-"))
    dirs.push(packageDir)
    await fs.mkdir(path.join(packageDir, "bin"))
    await Promise.all([
      Bun.write(
        path.join(packageDir, "package.json"),
        JSON.stringify(
          createPlatformPackageManifest({
            name: "@coding-chimera/chimera-darwin-arm64",
            version: "1.2.3",
            target: { os: "darwin", arch: "arm64" },
          }),
        ),
      ),
      Bun.write(path.join(packageDir, "bin", "chimera"), "binary"),
      Bun.write(path.join(packageDir, "LICENSE"), "license"),
      Bun.write(path.join(packageDir, "stale.tgz"), "stale"),
    ])
    const child = Bun.spawn([process.execPath, "pm", "pack", "--dry-run"], {
      cwd: packageDir,
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(exitCode).toBe(0)
    expect(stdout + stderr).toContain("bin/chimera")
    expect(stdout + stderr).not.toContain("stale.tgz")
    expect((await fs.readdir(packageDir)).filter((file) => file.endsWith(".tgz"))).toEqual(["stale.tgz"])
  })

  test("rewrites only free CommonJS path globals to relocatable import.meta paths", async () => {
    const transformed = await transformCommonJsPathGlobals({
      filename: "/tmp/dependency.js",
      source: [
        'const local = { __dirname: "property" }',
        "function bound(__dirname) { return __dirname }",
        'module.exports = [__dirname, __filename, local.__dirname, "__filename", bound("value")]',
      ].join("\n"),
    })
    expect(transformed.match(/import\.meta\.dirname/g)).toHaveLength(1)
    expect(transformed.match(/import\.meta\.filename/g)).toHaveLength(1)
    expect(transformed).toContain("local.__dirname")
    expect(transformed).toContain('"__filename"')
    expect(transformed).toContain("return __dirname")
  })

  test("rejects UTF-8 and UTF-16 absolute build roots in binary bytes", () => {
    const root = path.join(os.tmpdir(), "chimera-build-root")
    const clean = { artifactPath: "dist/chimera", bytes: Buffer.from("clean"), roots: [root] }
    expect(() => assertNoEmbeddedBuildPaths(clean)).not.toThrow()
    expect(() => assertNoEmbeddedBuildPaths({ ...clean, bytes: Buffer.from(`prefix:${root}:suffix`) })).toThrow(
      "contains an absolute build path",
    )
    expect(() =>
      assertNoEmbeddedBuildPaths({ ...clean, bytes: Buffer.from(`prefix:${root}:suffix`, "utf16le") }),
    ).toThrow("utf16le")
  })

  test("parses valid fail-closed package metadata for 3-package and --skip-webui builds", () => {
    expect(parsePackageVariantMetadata(metadata(), pkg.name)).toEqual(metadata())
    expect(
      parsePackageVariantMetadata(
        metadata({ embedLegacyWebUi: true, includeWebUiPackage: false }),
        pkg.name,
      ),
    ).toEqual(metadata({ embedLegacyWebUi: true, includeWebUiPackage: false }))
  })

  test("rejects malformed package metadata", () => {
    expect(() => parsePackageVariantMetadata(null, pkg.name)).toThrow("must be an object")
    expect(() => parsePackageVariantMetadata({ ...metadata(), version: "latest" }, pkg.name)).toThrow(
      "version must be an exact npm version",
    )
    expect(() => parsePackageVariantMetadata({ ...metadata(), extra: true }, pkg.name)).toThrow(
      "metadata fields mismatch",
    )
    expect(() =>
      parsePackageVariantMetadata({ ...metadata(), includeWebUiPackage: "yes" }, pkg.name),
    ).toThrow("boolean flags must be booleans")
    expect(() =>
      parsePackageVariantMetadata(
        metadata({ expectedPlatformPackages: [`${pkg.name}-webui`] }),
        pkg.name,
      ),
    ).toThrow("unsupported platform packages")
    expect(() =>
      parsePackageVariantMetadata(
        metadata({ expectedPlatformPackages: [expectedPlatformPackages[0], expectedPlatformPackages[0]] }),
        pkg.name,
      ),
    ).toThrow("duplicate platform packages")
    expect(() =>
      parsePackageVariantMetadata(
        metadata({ expectedPlatformPackages: [...expectedPlatformPackages].reverse() }),
        pkg.name,
      ),
    ).toThrow("platform order mismatch")
  })

  test("validates and orders an exact 12-platform package set", () => {
    const result = validatePlatformPackageSet({
      metadata: metadata(),
      packages: platformVersions().reverse(),
      requiredPlatformPackages: expectedPlatformPackages,
      requiredVersion: "1.2.3",
    })
    expect(Object.keys(result)).toEqual(expectedPlatformPackages)
    expect(new Set(Object.values(result))).toEqual(new Set(["1.2.3"]))
  })

  test("preserves a validated single-build subset without requiring all 12 platforms", () => {
    const expectedPlatformPackages = ["@coding-chimera/chimera-darwin-arm64"]
    expect(
      validatePlatformPackageSet({
        metadata: metadata({ expectedPlatformPackages }),
        packages: platformVersions(expectedPlatformPackages),
      }),
    ).toEqual({ "@coding-chimera/chimera-darwin-arm64": "1.2.3" })
  })

  test("rejects missing, extra, duplicate, and wrong-version platform packages", () => {
    expect(() => validatePlatformPackageSet({ metadata: metadata(), packages: platformVersions().slice(1) })).toThrow(
      "missing",
    )
    expect(() =>
      validatePlatformPackageSet({
        metadata: metadata(),
        packages: [...platformVersions(), { name: `${pkg.name}-plan9-x64`, version: "1.2.3" }],
      }),
    ).toThrow("extra")
    expect(() =>
      validatePlatformPackageSet({
        metadata: metadata(),
        packages: [...platformVersions(), platformVersions()[0]],
      }),
    ).toThrow("duplicate")
    expect(() =>
      validatePlatformPackageSet({
        metadata: metadata(),
        packages: platformVersions().map((item, index) => (index === 0 ? { ...item, version: "1.2.4" } : item)),
      }),
    ).toThrow("must equal 1.2.3")
  })

  test("rejects a subset or metadata version when a full publish matrix is required", () => {
    const subset = [expectedPlatformPackages[0]]
    expect(() =>
      validatePlatformPackageSet({
        metadata: metadata({ expectedPlatformPackages: subset }),
        packages: platformVersions(subset),
        requiredPlatformPackages: expectedPlatformPackages,
      }),
    ).toThrow("platform matrix mismatch")
    expect(() =>
      validatePlatformPackageSet({
        metadata: metadata(),
        packages: platformVersions(),
        requiredVersion: "1.2.4",
      }),
    ).toThrow("does not match required version 1.2.4")
  })
})
