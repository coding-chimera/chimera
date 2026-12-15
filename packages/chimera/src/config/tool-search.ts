export * as ConfigToolSearch from "./tool-search"
import { Schema } from "effect"
import { zod } from "@/util/effect-zod"
import { withStatics } from "@/util/schema"

export const Info = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean).annotate({
    description:
      "Global progressive-disclosure switch. When true (default for most models), deferred tools stay hidden until the model reveals them with tool_search. When false, every deferred tool is exposed in the tool list from the first turn.",
  }),
  models: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)).annotate({
    description:
      "Per-model progressive-disclosure overrides. Keys match the model id exactly or as a versioned prefix (entry + \"-\"), case-insensitively; the longest matching key wins. true keeps disclosure (tools hidden until revealed), false exposes every deferred tool directly. Built-in default: qwen4-max is off, every other model is on.",
  }),
})
  .annotate({ identifier: "ToolSearchConfig" })
  .pipe(withStatics((s) => ({ get zod() { return zod(s) } })))
export type Info = Schema.Schema.Type<typeof Info>
