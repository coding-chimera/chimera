import { describe, expect, test } from "bun:test"
import { Config } from "@/config/config"
import { ConfigParse } from "../../src/config/parse"

describe("config.tool_search", () => {
  test("omitted keys stay undefined; defaults live in ModelPolicy", () => {
    const config = ConfigParse.effectSchema(Config.Info, { tool_search: {} }, "test")
    expect(config.tool_search?.enabled).toBeUndefined()
    expect(config.tool_search?.models).toBeUndefined()
  })

  test("parses the global switch and per-model overrides", () => {
    const config = ConfigParse.effectSchema(
      Config.Info,
      { tool_search: { enabled: false, models: { "qwen4-max": true, "deepseek-v4.1": false } } },
      "test",
    )
    expect(config.tool_search?.enabled).toBe(false)
    expect(config.tool_search?.models).toEqual({ "qwen4-max": true, "deepseek-v4.1": false })
  })

  test("rejects non-boolean values", () => {
    expect(() => ConfigParse.effectSchema(Config.Info, { tool_search: { enabled: "yes" } }, "test")).toThrow()
    expect(() =>
      ConfigParse.effectSchema(Config.Info, { tool_search: { models: { "qwen4-max": "on" } } }, "test"),
    ).toThrow()
  })

  test("Config zod schema exposes the tool_search fields", () => {
    const parsed = Config.Info.zod.safeParse({ tool_search: { enabled: true, models: { "qwen4-max": false } } })
    expect(parsed.success).toBe(true)
    if (parsed.success) expect(parsed.data.tool_search?.models?.["qwen4-max"]).toBe(false)
  })
})
