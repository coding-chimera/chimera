import type { CommandModule } from "yargs"

export interface AnyCommandModule {
  readonly command?: string | readonly string[]
  readonly aliases?: string | readonly string[]
  readonly describe?: string | false
  readonly builder?: any
  readonly handler: (...args: any[]) => any
}

export interface LazyCommandDescriptor {
  readonly command: string
  readonly aliases?: readonly string[]
  readonly describe?: string | false
  readonly load: () => Promise<AnyCommandModule>
}

const VALUE_GLOBAL_FLAGS = new Set(["--log-level"])
const BOOLEAN_GLOBAL_FLAGS = new Set(["--print-logs", "--pure", "-h", "--help", "-v", "--version", "--get-yargs-completions"])

export function extractCommandToken(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--") break
    if (arg.startsWith("--log-level=")) continue
    if (VALUE_GLOBAL_FLAGS.has(arg)) {
      i += 1
      continue
    }
    if (BOOLEAN_GLOBAL_FLAGS.has(arg)) continue
    if (arg.startsWith("-")) continue
    return arg
  }
  return undefined
}

function commandNames(desc: LazyCommandDescriptor) {
  const primary = desc.command.split(/\s+/)[0]
  return [primary, ...(desc.aliases ?? [])]
}

export function resolveLazyCommandNames(
  args: readonly string[],
  descriptors: readonly LazyCommandDescriptor[],
): { mode: "version" | "run"; loadKeys: Set<string> } {
  if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
    return { mode: "version", loadKeys: new Set() }
  }

  const token = extractCommandToken(args)
  if (token === "completion") {
    return { mode: "run", loadKeys: new Set() }
  }

  if (token) {
    const matched = descriptors.find((desc) => commandNames(desc).includes(token))
    if (matched) {
      return { mode: "run", loadKeys: new Set([matched.command]) }
    }
  }

  return { mode: "run", loadKeys: new Set(["$0 [project]"]) }
}

export function stubCommand(desc: LazyCommandDescriptor): CommandModule<any, any> {
  return {
    command: desc.command,
    aliases: desc.aliases ? [...desc.aliases] : undefined,
    describe: desc.describe,
    builder: (y) => y,
    handler() {},
  }
}

export * as LazyCommand from "./lazy-command"
