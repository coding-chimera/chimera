// Native `scheduling.view.v1` loader — production face of the sibling crate
// chimera-schedule-core. Reverse mirror pointer (CONTRACT.md rule 8): the napi
// face lives in crates/chimera-schedule-core/src/napi.rs (scheduleView /
// contractInfo); the TS source of truth for the compute dispatch is
// crates/chimera-schedule-core/fixtures/gen.ts `compute` plus the pure modules
// under src/agent. Loader conventions mirror src/session/data-plane.ts load()
// (read-only reference; the session-data addon itself is never touched).
//
// Fail-closed contract (crates/chimera-schedule-core/CONTRACT.md):
// - abiMajor !== 1 disables the face and logs once (rule 4);
// - the capability probe requires "scheduling.view.v1" (rule 1);
// - CHIMERA_SCHEDULING_VIEW_NATIVE=0 is the emergency per-face kill switch,
//   DEFAULT-ON (rule 5); every miss/error falls back to the in-tree TS arm.

import { createRequire } from "module"
import path from "path"
import * as Log from "@opencode-ai/core/util/log"

const log = Log.create({ service: "schedule-native" })

export interface ContractInfo {
  abiMajor: number
  abiMinor: number
  capabilities: string[]
}

export interface ScheduleDriver {
  contractInfo(): ContractInfo
  scheduleView(inputJson: string): Promise<string>
}

let driver: ScheduleDriver | null | undefined
let driverEpoch = 0
let abiMismatchLogged = false
let callErrorLogged = false

function artifacts(directory: string) {
  const library = process.platform === "darwin" ? "dylib" : process.platform === "win32" ? "dll" : "so"
  return [
    path.join(directory, "prebuilds", `${process.platform}-${process.arch}`, "chimera-schedule-core.node"),
    path.join(directory, "target", "debug", `libchimera_schedule_core.${library}`),
    path.join(directory, "target", "release", `libchimera_schedule_core.${library}`),
  ]
}

function candidates() {
  return [
    // Install layout: bin/schedule-core/ adjacent to the executable (staged by
    // script/build.ts copyScheduleCorePrebuild).
    path.join(path.dirname(process.execPath), "schedule-core", "chimera-schedule-core.node"),
    // Dev layout: the crate lives under crates/ at the repo root; cover both a
    // repo-root cwd and a packages/chimera cwd (tests run from the package).
    ...artifacts(path.join(process.cwd(), "crates", "chimera-schedule-core")),
    ...artifacts(path.join(process.cwd(), "..", "..", "crates", "chimera-schedule-core")),
  ]
}

function load(): ScheduleDriver | null {
  if (process.env.CHIMERA_SCHEDULING_VIEW_NATIVE === "0") return null
  const require = createRequire(import.meta.url)
  const explicit = process.env.CHIMERA_SCHEDULING_VIEW_NATIVE_PATH
  for (const candidate of explicit ? [explicit] : candidates()) {
    try {
      const loaded = require(candidate) as ScheduleDriver
      const contract = loaded.contractInfo()
      if (contract.abiMajor !== 1) {
        if (!abiMismatchLogged) {
          abiMismatchLogged = true
          log.warn("scheduling.view.v1 ABI major mismatch; native scheduling disabled, TS arm applies", {
            abiMajor: contract.abiMajor,
            candidate,
          })
        }
        continue
      }
      return loaded
    } catch {
      // Native acceleration is optional. Never build or write during discovery.
    }
  }
  return null
}

// Availability probe: null means the caller must use the TS reference arm.
export function getScheduleDriver() {
  if (driver === undefined) {
    const loaded = load()
    driver =
      loaded &&
      loaded.contractInfo().capabilities.includes("scheduling.view.v1") &&
      typeof loaded.scheduleView === "function"
        ? loaded
        : null
  }
  return driver
}

export function setScheduleDriverForTests(value: ScheduleDriver | null | undefined) {
  driver = value
  driverEpoch += 1
}

export function scheduleDriverEpoch() {
  return driverEpoch
}

// Returns the raw compute-result JSON string, or null when the native face is
// unavailable (kill switch, missing/mismatched artifact, or a structured napi
// error) — the caller then falls back to the TS arm. Never rejects.
export async function scheduleViewNative(inputJson: string): Promise<string | null> {
  // Checked per call as well as at load time so the emergency switch takes
  // effect without a process restart.
  if (process.env.CHIMERA_SCHEDULING_VIEW_NATIVE === "0") return null
  const loaded = getScheduleDriver()
  if (!loaded) return null
  try {
    return await loaded.scheduleView(inputJson)
  } catch (error) {
    if (!callErrorLogged) {
      callErrorLogged = true
      log.warn("scheduling.view.v1 call failed; TS arm applies", { error: String(error) })
    }
    return null
  }
}

export * as ScheduleNative from "./schedule-native"
