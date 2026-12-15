import fs from "fs"
import path from "path"

export const LINUX_FS_MAGICS = {
  NFS: 0x6969,
  SMB: 0x517b,
  SMB2: 0xfe534d42,
  CIFS: 0xff534d42,
  FUSE: 0x65735546,
  FUSE_CTL: 0x65735543,
  V9FS: 0x01021997,
  CEPH: 0x00c36400,
  LUSTRE: 0x0bd00bd0,
  GPFS: 0x47504653,
  BEEGFS: 0x19830326,
  NCP: 0x564c,
  SSHFS: 0x73736866,
  VBOXSF: 0x786f4256,
  AUFS: 0x61756673,
  OVERLAYFS: 0x794c7630,
} as const

const NETWORK_FS_MAGIC_SET = new Set<number>([
  LINUX_FS_MAGICS.NFS,
  LINUX_FS_MAGICS.SMB,
  LINUX_FS_MAGICS.SMB2,
  LINUX_FS_MAGICS.CIFS,
  LINUX_FS_MAGICS.FUSE,
  LINUX_FS_MAGICS.FUSE_CTL,
  LINUX_FS_MAGICS.V9FS,
  LINUX_FS_MAGICS.CEPH,
  LINUX_FS_MAGICS.LUSTRE,
  LINUX_FS_MAGICS.GPFS,
  LINUX_FS_MAGICS.BEEGFS,
  LINUX_FS_MAGICS.NCP,
  LINUX_FS_MAGICS.SSHFS,
  LINUX_FS_MAGICS.VBOXSF,
  LINUX_FS_MAGICS.AUFS,
])

export type SqliteFilesystemKind = "local" | "overlayfs" | "network" | "memory"

export interface SqliteFilesystemPolicy {
  readonly kind: SqliteFilesystemKind
  readonly journalMode: "WAL" | "TRUNCATE"
  readonly allowMmap: boolean
  readonly fsTypeHex?: string
}

export const LOCAL_FILESYSTEM_POLICY: SqliteFilesystemPolicy = {
  kind: "local",
  journalMode: "WAL",
  allowMmap: true,
}

const warnedDirectories = new Set<string>()

function isMemoryPath(dbPath: string): boolean {
  return !dbPath || dbPath === ":memory:" || dbPath.startsWith("file::memory:")
}

function nearestExistingDirectory(dbPath: string): string | null {
  let cur = path.dirname(path.resolve(dbPath))
  while (cur) {
    if (fs.existsSync(cur)) return cur
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

function statfsTypeNumber(dir: string, statfsFn?: (target: string) => { type?: number | bigint }): number | undefined {
  try {
    const stat = (statfsFn ?? ((target: string) => fs.statfsSync(target)))(dir)
    if (stat.type === undefined) return undefined
    return Number(BigInt(stat.type) & 0xffffffffn)
  } catch {
    return undefined
  }
}

export function classifyLinuxFsMagic(magic: number): SqliteFilesystemPolicy {
  const unsigned = magic >>> 0
  const fsTypeHex = `0x${unsigned.toString(16)}`
  if (unsigned === LINUX_FS_MAGICS.OVERLAYFS) {
    return {
      kind: "overlayfs",
      journalMode: "WAL",
      allowMmap: false,
      fsTypeHex,
    }
  }
  if (NETWORK_FS_MAGIC_SET.has(unsigned)) {
    return {
      kind: "network",
      journalMode: "TRUNCATE",
      allowMmap: false,
      fsTypeHex,
    }
  }
  return {
    kind: "local",
    journalMode: "WAL",
    allowMmap: true,
    fsTypeHex,
  }
}

export function classifySqliteFilesystem(
  dbPath: string,
  options?: {
    platform?: NodeJS.Platform
    statfs?: (dir: string) => { type?: number | bigint }
    envPolicy?: string
  },
): SqliteFilesystemPolicy {
  if (isMemoryPath(dbPath)) {
    return {
      kind: "memory",
      journalMode: "WAL",
      allowMmap: true,
    }
  }
  const envPolicy = options?.envPolicy ?? process.env.CHIMERA_SQLITE_FS_POLICY
  if (envPolicy?.toLowerCase() === "default") return LOCAL_FILESYSTEM_POLICY

  const platform = options?.platform ?? process.platform
  if (platform !== "linux") return LOCAL_FILESYSTEM_POLICY

  const probeDir = options?.statfs ? path.dirname(path.resolve(dbPath)) : nearestExistingDirectory(dbPath)
  if (!probeDir) return LOCAL_FILESYSTEM_POLICY

  const magic = statfsTypeNumber(probeDir, options?.statfs)
  if (magic === undefined) return LOCAL_FILESYSTEM_POLICY

  const policy = classifyLinuxFsMagic(magic)
  if (
    policy.kind === "network" &&
    !options &&
    process.env.CHIMERA_SQLITE_FS_QUIET !== "1" &&
    !warnedDirectories.has(probeDir)
  ) {
    warnedDirectories.add(probeDir)
    process.stderr.write(
      `[chimera] SQLite directory ${probeDir} is on non-coherent Linux filesystem (${policy.fsTypeHex}); disabling mmap and switching journal_mode=TRUNCATE (prefer local storage via OPENCODE_DB)\n`,
    )
  }
  return policy
}

export function resetSqliteFsWarningsForTests(): void {
  warnedDirectories.clear()
}
