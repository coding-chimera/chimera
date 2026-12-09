import { describe, expect, test } from "bun:test"
import pkg from "../../package.json"
import { createNpmPackageManifest } from "../../script/npm-package"
import workspace from "../../../../package.json"
import {
  parsePackageVariantMetadata,
  platformPackageNames,
  validatePlatformPackageSet,
  webuiPackageName,
} from "../../script/package-variant"

const platformPackages = {
  "@coding-chimera/chimera-darwin-arm64": "1.2.3",
}

describe("script.npm-package", () => {
  test("materializes browser runtime dependencies from the workspace catalog", () => {
    const manifest = createNpmPackageManifest({ version: "1.2.3", platformPackages })

    expect(pkg.dependencies["playwright-core"]).toBe("catalog:")
    expect(pkg.dependencies["chromium-bidi"]).toBe("catalog:")
    expect(manifest.dependencies).toEqual({
      "playwright-core": workspace.workspaces.catalog["playwright-core"],
      "chromium-bidi": workspace.workspaces.catalog["chromium-bidi"],
    })
    expect(manifest.dependencies["playwright-core"]).toBe("1.59.1")
    expect(manifest.dependencies["chromium-bidi"]).toBe("12.0.0")
    expect(manifest.license).toBe("MIT")
  })

  test("declares platform packages and @coding-chimera/chimera-webui as optionalDependencies while keeping main package MIT", () => {
    const manifest = createNpmPackageManifest({ version: "1.2.3", platformPackages })

    expect(manifest.name).toBe("@coding-chimera/chimera")
    expect(manifest.version).toBe("1.2.3")
    expect(manifest.type).toBe("module")
    expect(manifest.license).toBe("MIT")
    expect(manifest.bin).toEqual({ chimera: "./bin/chimera" })
    expect(manifest.scripts).toEqual({ postinstall: "bun ./postinstall.mjs || node ./postinstall.mjs" })
    expect(manifest.files).toEqual(["bin", "postinstall.mjs", "README.md", "LICENSE"])
    expect(manifest.optionalDependencies).toEqual({
      ...platformPackages,
      "@coding-chimera/chimera-webui": "1.2.3",
    })
    expect(manifest.dependencies).not.toHaveProperty("@coding-chimera/chimera-darwin-arm64")
    expect(manifest.dependencies).not.toHaveProperty("@coding-chimera/chimera-webui")
    expect(manifest.optionalDependencies).not.toHaveProperty("playwright-core")
    expect(manifest.optionalDependencies).not.toHaveProperty("chromium-bidi")

    const withoutWebUi = createNpmPackageManifest({ version: "1.2.3", platformPackages, includeWebUi: false })
    expect(withoutWebUi.optionalDependencies).toEqual(platformPackages)
  })

  test("uses the validated ordered exact-12 platform map plus standalone webui for a publish manifest", () => {
    const expectedPlatformPackages = platformPackageNames(pkg.name)
    const metadata = parsePackageVariantMetadata(
      {
        version: "1.2.3",
        embedLegacyWebUi: false,
        includeWebUiPackage: true,
        expectedPlatformPackages,
      },
      pkg.name,
    )
    const exactPlatforms = validatePlatformPackageSet({
      metadata,
      packages: expectedPlatformPackages.toReversed().map((name) => ({ name, version: "1.2.3" })),
      requiredPlatformPackages: expectedPlatformPackages,
      requiredVersion: "1.2.3",
    })
    const manifest = createNpmPackageManifest({
      version: "1.2.3",
      platformPackages: exactPlatforms,
      includeWebUi: metadata.includeWebUiPackage,
    })

    expect(Object.keys(manifest.optionalDependencies)).toEqual([
      ...expectedPlatformPackages,
      webuiPackageName(pkg.name),
    ])
    expect(Object.values(manifest.optionalDependencies)).toEqual(Array(13).fill("1.2.3"))
  })
})
