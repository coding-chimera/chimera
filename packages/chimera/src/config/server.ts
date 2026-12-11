import { Schema } from "effect"
import { zod } from "@/util/effect-zod"
import { PositiveInt, withStatics } from "@/util/schema"

export const Server = Schema.Struct({
  port: Schema.optional(PositiveInt).annotate({
    description: "Port to listen on",
  }),
  hostname: Schema.optional(Schema.String).annotate({ description: "Hostname to listen on" }),
  mdns: Schema.optional(Schema.Boolean).annotate({ description: "Enable mDNS service discovery" }),
  mdnsDomain: Schema.optional(Schema.String).annotate({
    description: "Custom domain name for mDNS service (default: chimera.local)",
  }),
  cors: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "Additional domains to allow for CORS",
  }),
  maxActiveInstances: Schema.optional(PositiveInt).annotate({
    description:
      "Retired safety valve: maximum simultaneously active project instances before LRU eviction. Defaults to disabled (unlimited) since instance lifecycle is driven by consumer signals (request leases, session pins, WebUI presence) plus idle TTL, with RSS-budget pressure eviction as the backstop. Set an explicit positive value to restore the legacy count cap. Can also be set via CHIMERA_INSTANCE_MAX_ACTIVE_INSTANCES, which takes precedence.",
  }),
  instanceMemoryBudgetMb: Schema.optional(PositiveInt).annotate({
    description:
      "Process RSS budget in megabytes above which memory-pressure eviction disposes consumer-free project instances, coldest first, until RSS is back at 75% of the budget. Default is machine-aware: 50% of physical RAM clamped to 2048–8192MB (e.g. 8192MB on a 16GB machine). The non-violent kernel (trim-first plus a non-convergence stand-down that pauses destructive eviction when RSS is not reclaimable) makes a higher trigger threshold safe, so values above 8192 are still accepted but not recommended. Can also be set via CHIMERA_INSTANCE_MEMORY_BUDGET_MB, which takes precedence.",
  }),
})
  .annotate({ identifier: "ServerConfig" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type Server = Schema.Schema.Type<typeof Server>

export * as ConfigServer from "./server"
