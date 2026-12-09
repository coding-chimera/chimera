#!/usr/bin/env bun

import { $ } from "bun"
import fsSync from "fs"
import fs from "fs/promises"
import path from "path"
import pkg from "../package.json"
import { createWebUiPackageManifest, webuiPackageName, writeWebUiLicenseFiles } from "./package-variant"
import { resolveVersion } from "./version"

const projectDir = path.resolve(import.meta.dir, "..")

export async function stageWebUiPackage(input: {
  version: string
  channel: string
  skipViteBuild?: boolean
}) {
  const appDir = path.resolve(projectDir, "../newweb")
  const checkoutSdk = fsSync.realpathSync(path.resolve(appDir, "../sdk/js"))
  const resolvedSdk = fsSync.realpathSync(Bun.resolveSync("@opencode-ai/sdk/v2/client", appDir))
  if (!resolvedSdk.startsWith(checkoutSdk + path.sep)) {
    throw new Error(`NewWeb must resolve @opencode-ai/sdk from the checkout (${checkoutSdk}), received ${resolvedSdk}`)
  }

  if (!input.skipViteBuild) {
    console.log(`Building NewWeb UI package (${webuiPackageName(pkg.name)}@${input.version})`)
    await $`bun run --cwd ${appDir} build`.env({
      ...process.env,
      CHIMERA_VERSION: input.version,
      CHIMERA_CHANNEL: input.channel,
      OPENCODE_VERSION: input.version,
      OPENCODE_CHANNEL: input.channel,
    })
  }

  const sourceDist = path.join(appDir, "dist")
  const files = (await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: sourceDist })))
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !file.endsWith(".map"))
    .sort()
  if (!files.includes("index.html")) {
    throw new Error("NewWeb bundle must contain index.html")
  }

  const name = webuiPackageName(pkg.name)
  const packageDir = path.join(projectDir, "dist", name)
  const targetDist = path.join(packageDir, "dist")
  await fs.rm(packageDir, { recursive: true, force: true })
  await fs.mkdir(targetDist, { recursive: true })

  await Promise.all(
    files.map(async (relPath) => {
      const dest = path.join(targetDist, relPath)
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await fs.copyFile(path.join(sourceDist, relPath), dest)
    }),
  )

  await writeWebUiLicenseFiles({ packageDir, projectDir })
  await Bun.file(path.join(packageDir, "package.json")).write(
    JSON.stringify(createWebUiPackageManifest({ name, version: input.version }), null, 2),
  )

  return { name, packageDir }
}

export async function packStandaloneWebUiTarball(input?: {
  version?: string
  channel?: string
  skipViteBuild?: boolean
}) {
  const version = input?.version ?? resolveVersion({ currentVersion: pkg.version })
  const channel = input?.channel ?? process.env.CHIMERA_CHANNEL ?? process.env.OPENCODE_CHANNEL ?? "latest"
  const { packageDir } = await stageWebUiPackage({
    version,
    channel,
    skipViteBuild: input?.skipViteBuild,
  })

  const tarballDir = path.join(projectDir, "dist", "npm-tarballs")
  await fs.mkdir(tarballDir, { recursive: true })
  const existing = await fs.readdir(tarballDir)
  await Promise.all(
    existing
      .filter((file) => file.startsWith("coding-chimera-chimera-webui-") && file.endsWith(".tgz"))
      .map((file) => fs.rm(path.join(tarballDir, file), { force: true })),
  )

  await $`bun pm pack --destination ${tarballDir}`.cwd(packageDir)
  const packed = (await fs.readdir(tarballDir))
    .filter((file) => file.startsWith("coding-chimera-chimera-webui-") && file.endsWith(".tgz"))
    .sort()
  for (const file of packed) {
    console.log(path.relative(projectDir, path.join(tarballDir, file)))
  }
  return packed.map((file) => path.join(tarballDir, file))
}

if (import.meta.main) {
  const skipViteBuild = process.argv.includes("--skip-vite")
  await packStandaloneWebUiTarball({ skipViteBuild })
}
