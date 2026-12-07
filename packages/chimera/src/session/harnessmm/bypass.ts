export * as HarnessMMBypass from "./bypass"

import type { Bypass } from "./service"

export type { Bypass } from "./service"

/**
 * A bypass step is a complete deterministic step: it emits the same event
 * family the provider would have emitted. The order is part of the contract;
 * the processor feeds these events through the regular handler so persistence,
 * permissions, truncation, and ledger accounting stay on one path.
 */
export function startEvents(input: {
  readonly callID: string
  readonly tool: string
  readonly args: Record<string, unknown>
}): ReadonlyArray<Record<string, unknown>> {
  return [
    { type: "start-step" },
    { type: "tool-input-start", id: input.callID, toolName: input.tool },
    { type: "tool-call", toolCallId: input.callID, toolName: input.tool, input: input.args },
  ]
}

export type BypassResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: unknown }

// Zero usage is not a placeholder: no provider request happened. The finish
// reason is "tool-calls" so the loop continues exactly like a provider step
// that only requested one tool.
export function finishEvents(input: {
  readonly callID: string
  readonly result: BypassResult
}): ReadonlyArray<Record<string, unknown>> {
  const terminal = input.result.ok
    ? { type: "tool-result", toolCallId: input.callID, output: input.result.value }
    : { type: "tool-error", toolCallId: input.callID, error: input.result.error }
  return [
    terminal,
    {
      type: "finish-step",
      finishReason: "tool-calls",
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    },
  ]
}

export function planOf(bypass: Bypass): ReadonlyArray<Record<string, unknown>> {
  return startEvents({ callID: bypass.callID, tool: bypass.node.tool, args: bypass.node.args })
}
