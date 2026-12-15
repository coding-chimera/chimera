import fs from "fs"
import path from "path"

export type HostWatchEventKind = "add" | "change" | "unlink"

export interface HostWatchEvent {
  file: string
  event: HostWatchEventKind
}

interface Registration {
  realRoot: string
  listeners: Set<(evt: HostWatchEvent) => void>
  closedCallbacks: Set<() => void>
}

const registrations = new Map<string, Registration>()

function canonicalPath(target: string): string {
  const resolved = path.resolve(target)
  try {
    return fs.realpathSync(resolved)
  } catch {
    return resolved
  }
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

export function registerRoot(dir: string): () => void {
  const realRoot = canonicalPath(dir)
  if (!registrations.has(realRoot)) {
    registrations.set(realRoot, {
      realRoot,
      listeners: new Set(),
      closedCallbacks: new Set(),
    })
  }
  return () => {
    const entry = registrations.get(realRoot)
    if (!entry) return
    registrations.delete(realRoot)
    for (const cb of entry.closedCallbacks) {
      try {
        cb()
      } catch {
        // best-effort notification when host watcher shuts down
      }
    }
    entry.listeners.clear()
    entry.closedCallbacks.clear()
  }
}

export function emit(evt: HostWatchEvent): void {
  if (registrations.size === 0) return
  const realFile = canonicalPath(evt.file)
  for (const reg of registrations.values()) {
    if (!isInsideRoot(reg.realRoot, realFile)) continue
    for (const listener of reg.listeners) {
      try {
        listener(evt)
      } catch {
        // isolate subscriber errors
      }
    }
  }
}

export function subscribe(
  projectRoot: string,
  onEvent: (evt: HostWatchEvent) => void,
  options?: { onRootClosed?: () => void },
): (() => void) | null {
  if (registrations.size === 0) return null
  const realProject = canonicalPath(projectRoot)
  let target: Registration | undefined
  for (const reg of registrations.values()) {
    if (isInsideRoot(reg.realRoot, realProject)) {
      target = reg
      break
    }
  }
  if (!target) return null
  target.listeners.add(onEvent)
  const closedCb = options?.onRootClosed
  if (closedCb) target.closedCallbacks.add(closedCb)
  return () => {
    target.listeners.delete(onEvent)
    if (closedCb) target.closedCallbacks.delete(closedCb)
  }
}

export function linuxInotifyDiagnostic(
  errOrText: unknown,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "linux") return undefined
  const text = errOrText instanceof Error ? `${errOrText.message} ${(errOrText as NodeJS.ErrnoException).code ?? ""}` : String(errOrText)
  if (!/ENOSPC|EMFILE|ENFILE|inotify|watch limit|too many open files/i.test(text)) return undefined
  return "Linux inotify limit reached: increase fs.inotify.max_user_instances (e.g. 1024; default 128 causes EMFILE) and fs.inotify.max_user_watches (e.g. 524288; exhaustion causes ENOSPC) via sysctl"
}

export * as HostFileWatch from "./host-file-watch"
