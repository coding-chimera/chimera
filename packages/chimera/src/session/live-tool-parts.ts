import type { PartID, SessionID } from "@/contracts/session-ids"
import type { MessageV2 } from "./message-v2"

const live = new Map<SessionID, Map<PartID, MessageV2.ToolPart>>()

function cloneToolPart(part: MessageV2.ToolPart): MessageV2.ToolPart {
  const state = {
    ...part.state,
    ...("time" in part.state && part.state.time ? { time: { ...part.state.time } } : {}),
  } as MessageV2.ToolState
  return {
    ...part,
    state,
  }
}

export function set(part: MessageV2.ToolPart): MessageV2.ToolPart | undefined {
  if (part.state.status !== "running" && part.state.status !== "pending") {
    remove(part.sessionID, part.id)
    return undefined
  }
  const cloned = cloneToolPart(part)
  let byPart = live.get(cloned.sessionID)
  if (!byPart) {
    byPart = new Map()
    live.set(cloned.sessionID, byPart)
  }
  byPart.set(cloned.id, cloned)
  return cloned
}

export function get(sessionID: SessionID, partID: PartID): MessageV2.ToolPart | undefined {
  return live.get(sessionID)?.get(partID)
}

export function remove(sessionID: SessionID, partID: PartID): void {
  const byPart = live.get(sessionID)
  if (!byPart) return
  byPart.delete(partID)
  if (byPart.size === 0) live.delete(sessionID)
}

export function clearSession(sessionID: SessionID): void {
  live.delete(sessionID)
}

export function hasSession(sessionID: SessionID): boolean {
  return live.has(sessionID)
}

export function overlayPart<T extends MessageV2.Part>(part: T): T {
  if (part.type !== "tool") return part
  if (part.state.status === "completed" || part.state.status === "error") return part
  const current = get(part.sessionID, part.id)
  if (!current) return part
  return current as T
}

export * as LiveToolParts from "./live-tool-parts"
