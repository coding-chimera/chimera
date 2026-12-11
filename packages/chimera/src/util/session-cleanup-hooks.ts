type SessionRemoveHook = (sessionID: string) => void | Promise<void>

const hooks = new Set<SessionRemoveHook>()

export function registerSessionRemoveHook(hook: SessionRemoveHook): () => void {
  hooks.add(hook)
  return () => {
    hooks.delete(hook)
  }
}

export async function runSessionRemoveHooks(sessionID: string): Promise<void> {
  if (hooks.size === 0) return
  await Promise.allSettled(Array.from(hooks, (hook) => Promise.resolve().then(() => hook(sessionID))))
}

export * as SessionCleanupHooks from "./session-cleanup-hooks"
