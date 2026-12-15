import fs from "fs"

export interface ProcessAliveOptions {
  platform?: NodeJS.Platform
  readProcStat?: (pid: number) => string
  killProbe?: (pid: number) => void
  unknownErrorIsAlive?: boolean
}

/**
 * Extract the single-letter process state from Linux `/proc/<pid>/stat`.
 * Locating the final `)` safely skips executable names containing spaces or `)`.
 */
export function parseLinuxProcStatState(raw: string): string | undefined {
  const closeParen = raw.lastIndexOf(")")
  if (closeParen === -1) return undefined
  const after = raw.slice(closeParen + 1).trimStart()
  return after[0]
}

export function isProcessAlive(pid: number, options?: ProcessAliveOptions): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (!options?.killProbe && pid === process.pid) return true

  try {
    if (options?.killProbe) options.killProbe(pid)
    else process.kill(pid, 0)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "ESRCH") return false
    if (code !== "EPERM") return Boolean(options?.unknownErrorIsAlive)
  }

  const platform = options?.platform ?? process.platform
  if (platform !== "linux") return true

  try {
    const raw = options?.readProcStat
      ? options.readProcStat(pid)
      : fs.readFileSync(`/proc/${pid}/stat`, "utf8")
    const state = parseLinuxProcStatState(raw)
    if (state === "Z" || state === "X" || state === "x") return false
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ESRCH") return false
    return true
  }
}
