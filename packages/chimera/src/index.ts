import yargs, { type CommandModule } from "yargs"
import { hideBin } from "yargs/helpers"
import * as Log from "@opencode-ai/core/util/log"
import { UI } from "./cli/ui"
import { Installation } from "./installation"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { NamedError } from "@opencode-ai/core/util/error"
import { Filesystem } from "@/util/filesystem"
import { EOL } from "os"
import path from "path"
import { Global } from "@opencode-ai/core/global"
import { errorMessage } from "./util/error"
import { Heap } from "./cli/heap"
import { ensureProcessMetadata } from "@opencode-ai/core/util/opencode-process"
import { graphCliArgs } from "./cli/graph-route"
import {
  type LazyCommandDescriptor,
  resolveLazyCommandNames,
  stubCommand,
} from "./cli/lazy-command"

const processMetadata = ensureProcessMetadata("main")

process.on("unhandledRejection", (e) => {
  Log.Default.error("rejection", {
    e: errorMessage(e),
  })
})

process.on("uncaughtException", (e) => {
  Log.Default.error("exception", {
    e: errorMessage(e),
  })
})

const args = hideBin(process.argv)
const graphArgs = graphCliArgs(args, process.argv.slice(1))
if (graphArgs) {
  const { runChimeraCli } = await import("@/graph/cli/chimera")
  await runChimeraCli(graphArgs, {
    programName: "chimera graph",
    // Composition-root injection keeps `chimera graph` free of a chimera-module import.
    compactEvidence: (projectPath, options) =>
      import("@/chimera/store").then((store) => store.compactCommittedChangeEvidence(projectPath, options)),
  })
  process.exit()
}

const LAZY_COMMANDS: readonly LazyCommandDescriptor[] = [
  {
    command: "mcp",
    describe: "manage MCP (Model Context Protocol) servers",
    load: () => import("./cli/cmd/mcp").then((m) => m.McpCommand),
  },
  {
    command: "$0 [project]",
    describe: "start chimera tui",
    load: () => import("./cli/cmd/tui/thread").then((m) => m.TuiThreadCommand),
  },
  {
    command: "attach <url>",
    describe: "attach to a running chimera server",
    load: () => import("./cli/cmd/tui/attach").then((m) => m.AttachCommand),
  },
  {
    command: "run [message..]",
    describe: "run Chimera with a message",
    load: () => import("./cli/cmd/run").then((m) => m.RunCommand),
  },
  {
    command: "generate",
    load: () => import("./cli/cmd/generate").then((m) => m.GenerateCommand),
  },
  {
    command: "debug",
    describe: "debugging and troubleshooting tools",
    load: () => import("./cli/cmd/debug").then((m) => m.DebugCommand),
  },
  {
    command: "console",
    describe: false,
    load: () => import("./cli/cmd/account").then((m) => m.ConsoleCommand),
  },
  {
    command: "providers",
    aliases: ["auth"],
    describe: "manage AI providers and credentials",
    load: () => import("./cli/cmd/providers").then((m) => m.ProvidersCommand),
  },
  {
    command: "agent",
    describe: "manage agents",
    load: () => import("./cli/cmd/agent").then((m) => m.AgentCommand),
  },
  {
    command: "upgrade [target]",
    describe: "upgrade Chimera to the latest or a specific version",
    load: () => import("./cli/cmd/upgrade").then((m) => m.UpgradeCommand),
  },
  {
    command: "uninstall",
    describe: "uninstall Chimera and remove all related files",
    load: () => import("./cli/cmd/uninstall").then((m) => m.UninstallCommand),
  },
  {
    command: "serve",
    describe: "starts a headless chimera server",
    load: () => import("./cli/cmd/serve").then((m) => m.ServeCommand),
  },
  {
    command: "bun-worker [directory]",
    describe: false,
    load: () => import("./cli/cmd/bun-worker").then((m) => m.BunWorkerCommand),
  },
  {
    command: "web",
    describe: "start chimera server and open web interface",
    load: () => import("./cli/cmd/web").then((m) => m.WebCommand),
  },
  {
    command: "acp",
    describe: "start ACP (Agent Client Protocol) server",
    load: () => import("./cli/cmd/acp").then((m) => m.AcpCommand),
  },
  {
    command: "models [provider]",
    describe: "list all available models",
    load: () => import("./cli/cmd/models").then((m) => m.ModelsCommand),
  },
  {
    command: "stats",
    describe: "show token usage and cost statistics",
    load: () => import("./cli/cmd/stats").then((m) => m.StatsCommand),
  },
  {
    command: "export [sessionID]",
    describe: "export session data as JSON",
    load: () => import("./cli/cmd/export").then((m) => m.ExportCommand),
  },
  {
    command: "import <file>",
    describe: "import session data from JSON file or URL",
    load: () => import("./cli/cmd/import").then((m) => m.ImportCommand),
  },
  {
    command: "pr <number>",
    describe: "fetch and checkout a GitHub PR branch, then run Chimera",
    load: () => import("./cli/cmd/pr").then((m) => m.PrCommand),
  },
  {
    command: "session",
    describe: "manage sessions",
    load: () => import("./cli/cmd/session").then((m) => m.SessionCommand),
  },
  {
    command: "memory",
    describe: "manage cross-session memory",
    load: () => import("./cli/cmd/memory").then((m) => m.MemoryCommand),
  },
  {
    command: "plugin <module>",
    aliases: ["plug"],
    describe: "install plugin and update config",
    load: () => import("./cli/cmd/plug").then((m) => m.PluginCommand),
  },
  {
    command: "db",
    describe: "database tools",
    load: () => import("./cli/cmd/db").then((m) => m.DbCommand),
  },
]

const lazyRoute = resolveLazyCommandNames(args, LAZY_COMMANDS)
if (lazyRoute.mode === "version") {
  process.stdout.write(InstallationVersion + EOL)
  process.exit(0)
}

function show(out: string) {
  const text = out.trimStart()
  if (!text.startsWith("chimera ")) {
    process.stderr.write(UI.logo() + EOL + EOL)
    process.stderr.write(text)
    return
  }
  process.stderr.write(out)
}

const cli = yargs(args)
  .parserConfiguration({ "populate--": true })
  .scriptName("chimera")
  .wrap(100)
  .help("help", "show help")
  .alias("help", "h")
  .version("version", "show version number", InstallationVersion)
  .alias("version", "v")
  .option("print-logs", {
    describe: "print logs to stderr",
    type: "boolean",
  })
  .option("log-level", {
    describe: "log level",
    type: "string",
    choices: ["DEBUG", "INFO", "WARN", "ERROR"],
  })
  .option("pure", {
    describe: "run without external plugins",
    type: "boolean",
  })
  .middleware(async (opts) => {
    if (opts.pure) {
      process.env.OPENCODE_PURE = "1"
    }

    await Log.init({
      print: process.argv.includes("--print-logs"),
      dev: Installation.isLocal(),
      level: (() => {
        if (opts.logLevel) return opts.logLevel as Log.Level
        if (Installation.isLocal()) return "DEBUG"
        return "INFO"
      })(),
    })

    Heap.start()

    process.env.AGENT = "1"
    process.env.OPENCODE = "1"
    process.env.OPENCODE_PID = String(process.pid)

    Log.Default.info("chimera", {
      version: InstallationVersion,
      args: process.argv.slice(2),
      process_role: processMetadata.processRole,
      run_id: processMetadata.runID,
    })

    const marker = path.join(Global.Path.data, "chimera.db")
    if (!(await Filesystem.exists(marker))) {
      const tty = process.stderr.isTTY
      process.stderr.write("Performing one time database migration, may take a few minutes..." + EOL)
      const width = 36
      const orange = "\x1b[38;5;214m"
      const muted = "\x1b[0;2m"
      const reset = "\x1b[0m"
      let last = -1
      if (tty) process.stderr.write("\x1b[?25l")
      try {
        const [{ JsonMigration }, { Database }, { drizzle }] = await Promise.all([
          import("@/storage/json-migration"),
          import("@/storage/db"),
          import("drizzle-orm/bun-sqlite"),
        ])
        await JsonMigration.run(drizzle({ client: Database.Client().$client }), {
          progress: (event) => {
            const percent = Math.floor((event.current / event.total) * 100)
            if (percent === last && event.current !== event.total) return
            last = percent
            if (tty) {
              const fill = Math.round((percent / 100) * width)
              const bar = `${"■".repeat(fill)}${"･".repeat(width - fill)}`
              process.stderr.write(
                `\r${orange}${bar} ${percent.toString().padStart(3)}%${reset} ${muted}${event.label.padEnd(12)} ${event.current}/${event.total}${reset}`,
              )
              if (event.current === event.total) process.stderr.write("\n")
            } else {
              process.stderr.write(`sqlite-migration:${percent}${EOL}`)
            }
          },
        })
      } finally {
        if (tty) process.stderr.write("\x1b[?25h")
        else {
          process.stderr.write(`sqlite-migration:done${EOL}`)
        }
      }
      process.stderr.write("Database migration complete." + EOL)
    }
  })
  .usage("")
  .completion("completion", "generate shell completion script")

for (const desc of LAZY_COMMANDS) {
  cli.command((lazyRoute.loadKeys.has(desc.command) ? await desc.load() : stubCommand(desc)) as CommandModule<any, any>)
}

cli
  .fail((msg, err) => {
    if (
      msg?.startsWith("Unknown argument") ||
      msg?.startsWith("Not enough non-option arguments") ||
      msg?.startsWith("Invalid values:")
    ) {
      if (err) throw err
      cli.showHelp(show)
    }
    if (err) throw err
    process.exit(1)
  })
  .strict()

try {
  if (args.includes("-h") || args.includes("--help")) {
    await cli.parse(args, (err: Error | undefined, _argv: unknown, out: string) => {
      if (err) throw err
      if (!out) return
      show(out)
    })
  } else {
    await cli.parse()
  }
} catch (e) {
  let data: Record<string, any> = {}
  if (e instanceof NamedError) {
    const obj = e.toObject()
    Object.assign(data, {
      ...obj.data,
    })
  }

  if (e instanceof Error) {
    Object.assign(data, {
      name: e.name,
      message: e.message,
      cause: e.cause?.toString(),
      stack: e.stack,
    })
  }

  if (e instanceof ResolveMessage) {
    Object.assign(data, {
      name: e.name,
      message: e.message,
      code: e.code,
      specifier: e.specifier,
      referrer: e.referrer,
      position: e.position,
      importKind: e.importKind,
    })
  }
  Log.Default.error("fatal", data)
  const { FormatError } = await import("./cli/error")
  const formatted = FormatError(e)
  if (formatted) UI.error(formatted)
  if (formatted === undefined) {
    UI.error("Unexpected error, check log file at " + Log.file() + " for more details" + EOL)
    process.stderr.write(errorMessage(e) + EOL)
  }
  process.exitCode = 1
} finally {
  // Some subprocesses don't react properly to SIGTERM and similar signals.
  // Most notably, some docker-container-based MCP servers don't handle such signals unless
  // run using `docker run --init`.
  // Explicitly exit to avoid any hanging subprocesses.
  process.exit()
}
