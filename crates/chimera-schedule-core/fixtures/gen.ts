// @ts-nocheck — fixture generator: constructs runtime-shaped JSON inputs as
// plain objects (neutral provider ids, unbranded strings). Production's nominal
// brands (ProviderID/ModelID, IdentityConfidence/source literal unions, State
// version literal 1) intentionally do not apply to fixture construction; the
// shapes are validated at runtime by the dual-arm parity tests, not by tsc.
// Production code and the TS parity test remain fully typechecked.

/**
 * One-shot golden-fixture generator for the chimera-schedule-core PoC.
 *
 * Run from packages/chimera (so the @/ tsconfig paths of the production
 * modules resolve):
 *
 *   bun ../../crates/chimera-schedule-core/fixtures/gen.ts
 *
 * READ-ONLY against production code: imports the live TS implementations and
 * writes fixtures/cases/<id>.json = { id, kind, input, golden }. The Rust arm
 * (tests/parity.rs) recomputes each case and compares canonical JSON; the
 * TS-side test (packages/chimera/test/agent/schedule-rust-parity.test.ts)
 * recomputes live and compares against the Rust arm's fixtures/out/<id>.json.
 *
 * Input constructions are extracted from test/agent/subagent-model-catalog.test.ts
 * and test/agent/subagent-model-scheduling.test.ts, with NEUTRAL provider ids
 * (test-a / test-b / test-relay / test-metered / test-sub / shared / test) per
 * the checkout content discipline. Model identities stay public model names
 * because the size/anchor tables key on them.
 *
 * The `compute` dispatch below MUST stay aligned with src/lib.rs `compute`
 * (the parity tests fail loudly on any drift). Sweep iteration lists must
 * match the Rust sweeps exactly.
 */
import * as fs from "fs"
import * as path from "path"
import {
  buildSnapshot,
  visible,
  applyPreferences,
  routes as catalogRoutes,
  disclosure as catalogDisclosure,
  disclosureProjection as catalogDisclosureProjection,
} from "../../../packages/chimera/src/agent/subagent-model-catalog"
import {
  resolveSchedule,
  buildSchedulingView,
  resolveEffort,
  disclosure as schedulingDisclosure,
  disclosureProjection as schedulingDisclosureProjection,
  selectionForWorkload,
  validateWorkload,
  exclusionMatch,
  resolveArchetypes,
  resolvePolicy,
  detectRegime,
  quotaGate,
  DEFAULT_ARCHETYPES,
  DEFAULT_POLICY,
} from "../../../packages/chimera/src/agent/subagent-model-scheduling"
import { resolveSizeClass, staticSpeedNorm } from "../../../packages/chimera/src/agent/subagent-model-size"
import { tpsToNorm, blendedSpeedNorm, TPS_MIN, TPS_MAX } from "../../../packages/chimera/src/agent/subagent-speed-evidence"
import { projectCost, resolveTokenBasket } from "../../../packages/chimera/src/agent/subagent-model-pricing"
import {
  capabilityAnchor,
  configuredAnchors,
  reconstructScore,
  sharedCurve,
  rationalCapability,
  highestNonUltraVariant,
  lowestNonUltraVariant,
  CAPABILITY_ANCHORS,
  SEMANTIC_TIERS,
} from "../../../packages/chimera/src/agent/subagent-capability-prior"
import { score as routingScore } from "../../../packages/chimera/src/config/subagent-routing"
import { ModelIdentity } from "../../../packages/chimera/src/provider/model-identity"
import { Wildcard } from "../../../packages/chimera/src/util/wildcard"
import { evaluate as permissionEvaluate } from "../../../packages/chimera/src/permission/evaluate"

// ---------------------------------------------------------------------------
// input constructors (mirroring the test corpus, neutral provider ids)
// ---------------------------------------------------------------------------

function capabilities(overrides: Record<string, unknown> = {}) {
  return {
    input: { text: true, image: false, audio: false, video: false, pdf: false },
    output: { text: true, image: false, audio: false, video: false, pdf: false },
    toolcall: true,
    attachment: false,
    reasoning: false,
    temperature: true,
    interleaved: false,
    ...overrides,
  }
}

function model(id: string, override: Record<string, unknown> = {}) {
  return {
    id,
    providerID: "test-a",
    name: "Test Model",
    capabilities: capabilities(),
    api: { id, url: "https://example.com", npm: "@ai-sdk/openai" },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 200_000, output: 10_000 },
    status: "active",
    options: {},
    headers: {},
    release_date: "2025-01-01",
    ...override,
  }
}

function provider(id: string, models: Record<string, unknown>) {
  return { id, name: "Test Provider", source: "config", env: [], options: {}, models }
}

function route(identity: string, providerID: string, variants: string[] = [], extra: Record<string, unknown> = {}) {
  return {
    identity,
    identityConfidence: "explicit",
    providerID,
    modelID: identity,
    model: `${providerID}/${identity}`,
    name: identity,
    variants,
    sizeClass: resolveSizeClass({ identity }),
    source: "config",
    dormant: false,
    preferred: false,
    suppressed: false,
    ...extra,
  }
}

function pricing(input = 1, output = 2, cacheRead = 0.5, cacheWrite = 1) {
  return { input, output, cache: { read: cacheRead, write: cacheWrite } }
}

function archetype(name: string) {
  return DEFAULT_ARCHETYPES.find((item) => item.name === name)!
}

const preferenceProjectID = "test-project-1"
const preferenceIdentity = "shared-routing-identity"

function preferenceEntry(weight: number, revision: number, activity = 0, suppressedRevision?: number) {
  return {
    preference: { weight, activity, revision },
    ...(suppressedRevision === undefined ? {} : { suppressedRevision }),
  }
}

function suppressionEntry(revision: number) {
  return { suppressedRevision: revision }
}

function preferenceState(input: {
  globalProviders?: Record<string, unknown>
  globalRoutes?: Record<string, unknown>
  projectProviders?: Record<string, unknown>
  projectRoutes?: Record<string, unknown>
  globalActivity?: number
  projectActivity?: number
} = {}) {
  return {
    version: 1,
    revision: 1_000,
    activity: {
      global: input.globalActivity ?? 0,
      projects: { [preferenceProjectID]: input.projectActivity ?? 0 },
    },
    global: {
      providers: input.globalProviders ?? {},
      routes: { [preferenceIdentity]: input.globalRoutes ?? {} },
    },
    projects: {
      [preferenceProjectID]: {
        providers: input.projectProviders ?? {},
        routes: { [preferenceIdentity]: input.projectRoutes ?? {} },
      },
    },
  }
}

function preferenceSnapshot() {
  return buildSnapshot({
    providers: {
      "test-a": provider("test-a", { deployment: model("deployment") }),
      "test-b": provider("test-b", { deployment: model("deployment") }),
      "test-relay": provider("test-relay", { deployment: model("deployment") }),
    },
    configuredProviders: {
      "test-a": { models: { deployment: { capability_model_id: preferenceIdentity } } },
      "test-b": { models: { deployment: { capability_model_id: preferenceIdentity } } },
      "test-relay": { models: { deployment: { capability_model_id: preferenceIdentity } } },
    },
  })
}

function deploymentSnapshot() {
  return buildSnapshot({
    providers: {
      "test-a": provider("test-a", { first: model("first"), second: model("second") }),
    },
    configuredProviders: {
      "test-a": {
        models: {
          first: { capability_model_id: preferenceIdentity },
          second: { capability_model_id: preferenceIdentity },
        },
      },
    },
  })
}

function mergeLayers(lower: any, higher: any) {
  return {
    ...lower,
    global: {
      providers: { ...lower.global.providers, ...higher.global.providers },
      routes: {
        [preferenceIdentity]: {
          ...lower.global.routes[preferenceIdentity],
          ...higher.global.routes[preferenceIdentity],
        },
      },
    },
    projects: {
      [preferenceProjectID]: {
        providers: {
          ...lower.projects[preferenceProjectID].providers,
          ...higher.projects[preferenceProjectID].providers,
        },
        routes: {
          [preferenceIdentity]: {
            ...lower.projects[preferenceProjectID].routes[preferenceIdentity],
            ...higher.projects[preferenceProjectID].routes[preferenceIdentity],
          },
        },
      },
    },
  }
}

function routeState(tier: "global-provider" | "project-provider" | "global-route" | "project-route", entry: unknown) {
  if (tier === "global-provider") return preferenceState({ globalProviders: { "test-a": entry } })
  if (tier === "project-provider") return preferenceState({ projectProviders: { "test-a": entry } })
  if (tier === "global-route") return preferenceState({ globalRoutes: { "test-a/deployment": entry } })
  return preferenceState({ projectRoutes: { "test-a/deployment": entry } })
}

const openArchetype = { name: "open", description: "", minQuality: 0.5, weights: { quality: 1, speed: 0, cost: 0 } }

// ---------------------------------------------------------------------------
// compute dispatch — MUST mirror crates/chimera-schedule-core/src/lib.rs
// ---------------------------------------------------------------------------

export function compute(kind: string, input: any): unknown {
  switch (kind) {
    case "buildSnapshot":
      return buildSnapshot(input)
    case "visible":
      return visible(input.snapshot, input.ruleset)
    case "applyPreferences":
      return applyPreferences(input.snapshot, input.state, input.projectID)
    case "catalogRoutes":
      return catalogRoutes(input.snapshot, input.query)
    case "catalogDisclosure":
      return catalogDisclosure(input.snapshot, input.maxChars) ?? null
    case "catalogDisclosureProjection":
      return catalogDisclosureProjection(input.snapshot)
    case "resolveSchedule":
      return resolveSchedule(input)
    case "buildSchedulingView":
      return buildSchedulingView(input)
    case "resolveEffort":
      return resolveEffort(input.route, input.archetype, input.opts ?? {})
    case "schedulingDisclosure":
      return schedulingDisclosure(input.view, input.maxChars) ?? null
    case "schedulingDisclosureProjection":
      return schedulingDisclosureProjection(input.view)
    case "selectionForWorkload": {
      const result = selectionForWorkload(input.view, input.workload)
      if ("error" in result) return { error: result.error!.message }
      return {
        workload: result.workload,
        model: result.model,
        ...(result.variant === undefined ? {} : { variant: result.variant }),
        recommendation: result.recommendation,
      }
    }
    case "validateWorkload":
      return validateWorkload(input.workload, input.archetypes)?.message ?? null
    case "exclusionMatch":
      return exclusionMatch(input.archetype, input.route) ?? null
    case "resolveSizeClass":
      return resolveSizeClass(input) ?? null
    case "staticSpeedNorm":
      return staticSpeedNorm(input)
    case "tpsToNorm":
      return tpsToNorm(input.tps)
    case "blendedSpeedNorm":
      return blendedSpeedNorm(input.evidence, input.staticNorm, input.tier)
    case "projectCost":
      return projectCost(input)
    case "resolveTokenBasket":
      return resolveTokenBasket(input.workload, input.tier) ?? null
    case "capabilityAnchor":
      return capabilityAnchor(input.identity, input.anchors) ?? null
    case "configuredAnchors":
      return configuredAnchors(input.anchors)
    case "reconstructScore":
      return reconstructScore(input.anchor, input.tier, input.params) ?? null
    case "sharedCurve":
      return sharedCurve(input.t, input.params) ?? null
    case "rationalCapability":
      return rationalCapability(input.score, input.params) ?? null
    case "routingScore":
      return routingScore(input.signal, input.activity, input.policy)
    case "quotaGate":
      return quotaGate(input)
    case "detectRegime":
      return detectRegime(input.authType, input.override)
    case "resolveArchetypes":
      return resolveArchetypes(input.config)
    case "resolvePolicy":
      return resolvePolicy(input.config)
    case "identityResolve":
      return ModelIdentity.resolve(input)
    case "wildcardMatch":
      return Wildcard.match(input.str, input.pattern)
    case "permissionEvaluate":
      return permissionEvaluate(input.permission, input.pattern, ...input.rulesets)
    case "nonUltraVariants":
      return {
        highest: highestNonUltraVariant(input.variants) ?? null,
        lowest: lowestNonUltraVariant(input.variants) ?? null,
      }
    case "reconstructScoreSweep":
      return CAPABILITY_ANCHORS.flatMap((anchor) =>
        SEMANTIC_TIERS.map((tier) => ({
          identity: anchor.identity,
          anchorTier: anchor.anchorTier,
          tier,
          score: reconstructScore(anchor, tier) ?? null,
        })),
      )
    case "tpsToNormSweep":
      return input.values.map((tps: number) => tpsToNorm(tps))
    case "routingScoreSweep":
      return [1, 8, 0.5].flatMap((weight) =>
        [0, 1, 31, 32, 64, 95, 96, 224].map((activity) => ({
          weight,
          activity,
          score: routingScore({ weight, activity: 0, revision: 1 }, activity),
        })),
      )
    case "staticSpeedNormSweep": {
      const identities = [
        "kimi-k3", "qwen3.8-max", "deepseek-v4-flash", "gpt-5.6-luna",
        "mystery-fast", "mystery-flash", "mystery-pro", "mystery-sol",
        "mystery-terra", "mystery-opus", "mystery-fable", "mystery-ultra",
        "mystery-k3", "mystery-max", "mystery-lite", "mystery-spark",
        "mystery-k2.7", "plain-model",
      ]
      return identities.flatMap((identity) =>
        [undefined, "S", "M", "L", "XL"].map((sizeClass) => ({
          identity,
          sizeClass: sizeClass ?? null,
          norm: staticSpeedNorm({ sizeClass: sizeClass as any, identity }),
        })),
      )
    }
    case "sharedCurveSweep":
      return [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1].map((t) => ({ t, curve: sharedCurve(t) ?? null }))
    case "normToTpsSweep":
      return [0, 0.15, 0.35, 0.5, 0.6, 0.85, 1].map((norm) => ({
        norm,
        tps: TPS_MIN * (TPS_MAX / TPS_MIN) ** norm,
      }))
    default:
      throw new Error(`unknown fixture kind: ${kind}`)
  }
}

// ---------------------------------------------------------------------------
// cases
// ---------------------------------------------------------------------------

const cases: { id: string; kind: string; input: any }[] = []
const add = (id: string, kind: string, input: any) => cases.push({ id, kind, input })

// --- buildSnapshot ---------------------------------------------------------

add("bs-capability-filter", "buildSnapshot", {
  providers: {
    "test-a": provider("test-a", {
      full: model("full"),
      "no-toolcall": model("no-toolcall", { capabilities: capabilities({ toolcall: false }) }),
      "no-input-text": model("no-input-text", {
        capabilities: capabilities({ input: { text: false, image: false, audio: false, video: false, pdf: false } }),
      }),
      "no-output-text": model("no-output-text", {
        capabilities: capabilities({ output: { text: false, image: false, audio: false, video: false, pdf: false } }),
      }),
    }),
  },
})

add("bs-projection-neutral", "buildSnapshot", {
  providers: {
    "test-a": provider("test-a", {
      "gpt-5.2": model("gpt-5.2", {
        api: { id: "gpt-5.2", url: "https://example.com", npm: "@ai-sdk/openai" },
        options: { custom: "neutral-option" },
        headers: { "x-test": "neutral-header" },
        variants: { ultra: { reasoningEffort: "max" } },
        cost: { input: 5, output: 15, cache: { read: 1, write: 2 } },
        limit: { context: 200_000, output: 10_000 },
      }),
    }),
  },
})

add("bs-explicit-identity", "buildSnapshot", {
  providers: {
    "test-a": provider("test-a", { "gpt-5.2": model("gpt-5.2") }),
    "test-b": provider("test-b", { "gpt-5.2": model("gpt-5.2") }),
  },
  configuredProviders: {
    "test-a": { models: { "gpt-5.2": { capability_model_id: "gpt-5.6" } } },
    "test-b": { models: { "gpt-5.2": { capability_model_id: " GPT-5.6 " } } },
  },
})

add("bs-api-exact", "buildSnapshot", {
  providers: {
    "test-a": provider("test-a", { "gpt-5.2": model("gpt-5.2") }),
    "test-b": provider("test-b", {
      "gpt-5.2": model("gpt-5.2", { api: { id: "GPT-5.2", url: "https://example.com", npm: "@ai-sdk/openai" } }),
    }),
  },
})

add("bs-runtime-derived-not-explicit", "buildSnapshot", {
  providers: {
    "test-a": provider("test-a", { "gpt-5.2": model("gpt-5.2", { capability_model_id: "gpt-5.6-derived" }) }),
  },
})

add("bs-size-class", "buildSnapshot", {
  providers: {
    "test-a": provider("test-a", {
      "qwen-max": model("qwen-max", { api: { id: "qwen3.8-max", url: "https://example.com", npm: "@ai-sdk/openai" } }),
      "ds-pro": model("ds-pro", { api: { id: "deepseek-v4-pro", url: "https://example.com", npm: "@ai-sdk/openai" } }),
      haiku: model("haiku", { api: { id: "claude-haiku", url: "https://example.com", npm: "@ai-sdk/openai" } }),
    }),
  },
  configuredProviders: { "test-a": { models: { "qwen-max": { size_class: "S" } } } },
})

add("bs-size-unknown", "buildSnapshot", {
  providers: { "test-a": provider("test-a", { "gpt-5.2": model("gpt-5.2") }) },
})

add("bs-size-dash-prefix", "buildSnapshot", {
  providers: {
    "test-a": provider("test-a", {
      "flash-0731": model("flash-0731", {
        api: { id: "deepseek-v4-flash-0731", url: "https://example.com", npm: "@ai-sdk/openai" },
      }),
    }),
  },
})

add("bs-stable-sort-variants", "buildSnapshot", {
  providers: {
    "test-b": provider("test-b", {
      "gpt-5.2": model("gpt-5.2", { api: { id: "alpha-model", url: "https://example.com", npm: "@ai-sdk/openai" } }),
    }),
    "test-a": provider("test-a", {
      "gpt-5.2": model("gpt-5.2", {
        api: { id: "beta-model", url: "https://example.com", npm: "@ai-sdk/openai" },
        variants: { ultra: { reasoningEffort: "max" }, max: { reasoningEffort: "high" } },
      }),
    }),
  },
})

// Collation torture: provider-scoped identities (no api.id) differing only by
// case/punctuation, plus api-exact identities that normalize to one group.
add("bs-collation-torture", "buildSnapshot", {
  providers: {
    "test-a": provider(
      "test-a",
      Object.fromEntries(
        [
          "Alpha", "alpha", "ALPHA", "a-b", "a.b", "a_b", "a b", "a1", "a01",
          "Zeta", "zeta", "_under", "-dash", ".dot", "$dollar", "~tilde",
          "gpt-5.10", "gpt-5.2", "a+b", "a=b", "a~b",
        ].map((id) => [id, model(id, { api: undefined })]),
      ),
    ),
    "test-b": provider("test-b", {
      Alpha: model("Alpha"),
      alpha: model("alpha"),
      ALPHA: model("ALPHA"),
    }),
  },
})

add("bs-24-identities", "buildSnapshot", {
  providers: {
    "test-a": provider(
      "test-a",
      Object.fromEntries(
        Array.from({ length: 24 }, (_, index) => {
          const id = `identity-${index.toString().padStart(2, "0")}-with-a-long-stable-selector`
          return [id, model(id)]
        }),
      ),
    ),
  },
})

add("bs-provider-scoped-encoding", "buildSnapshot", {
  providers: {
    "test-a": provider("test-a", { "a b/c": model("a b/c", { api: undefined }) }),
  },
})

add("bs-empty", "buildSnapshot", { providers: {} })

add("bs-variants-utf16-sort", "buildSnapshot", {
  providers: {
    "test-a": provider("test-a", {
      m: model("m", { variants: { ultra: {}, Max: {}, high: {} } }),
    }),
  },
})

// --- visible ---------------------------------------------------------------

const visSnapshot = buildSnapshot({
  providers: {
    "test-a": provider("test-a", { alpha: model("alpha") }),
    "test-b": provider("test-b", { alpha: model("alpha") }),
    "test-relay": provider("test-relay", { alpha: model("alpha") }),
  },
})

add("vis-deny-ask-allow", "visible", {
  snapshot: visSnapshot,
  ruleset: [
    { permission: "task_model", pattern: "test-a/*", action: "allow" },
    { permission: "task_model", pattern: "test-b/*", action: "ask" },
    { permission: "task_model", pattern: "test-relay/*", action: "deny" },
  ],
})

add("vis-empty-ruleset", "visible", {
  snapshot: buildSnapshot({
    providers: {
      "test-a": provider("test-a", { alpha: model("alpha", { variants: { ultra: { reasoningEffort: "max" } } }) }),
    },
  }),
  ruleset: [],
})

add("vis-last-match-wins", "visible", {
  snapshot: visSnapshot,
  ruleset: [
    { permission: "task_model", pattern: "*", action: "allow" },
    { permission: "task_model", pattern: "test-b/*", action: "deny" },
  ],
})

// --- applyPreferences ------------------------------------------------------

add("ap-tier-precedence-1", "applyPreferences", {
  snapshot: preferenceSnapshot(),
  state: preferenceState({ globalProviders: { "test-a": preferenceEntry(8, 900) } }),
  projectID: preferenceProjectID,
})
add("ap-tier-precedence-2", "applyPreferences", {
  snapshot: preferenceSnapshot(),
  state: preferenceState({
    globalProviders: { "test-a": preferenceEntry(8, 900) },
    projectProviders: { "test-b": preferenceEntry(1, 10) },
  }),
  projectID: preferenceProjectID,
})
add("ap-tier-precedence-3", "applyPreferences", {
  snapshot: preferenceSnapshot(),
  state: preferenceState({
    globalProviders: { "test-a": preferenceEntry(8, 900) },
    projectProviders: { "test-b": preferenceEntry(8, 800) },
    globalRoutes: { "test-relay/deployment": preferenceEntry(1, 5) },
  }),
  projectID: preferenceProjectID,
})
add("ap-tier-precedence-4", "applyPreferences", {
  snapshot: preferenceSnapshot(),
  state: preferenceState({
    globalProviders: { "test-a": preferenceEntry(8, 900) },
    projectProviders: { "test-b": preferenceEntry(8, 800) },
    globalRoutes: { "test-relay/deployment": preferenceEntry(8, 700) },
    projectRoutes: { "test-a/deployment": preferenceEntry(1, 1) },
  }),
  projectID: preferenceProjectID,
})

const tiers = ["global-provider", "project-provider", "global-route", "project-route"] as const
for (let index = 0; index < tiers.length - 1; index++) {
  add(`ap-suppress-tier-${index}`, "applyPreferences", {
    snapshot: preferenceSnapshot(),
    state: mergeLayers(routeState(tiers[index], preferenceEntry(1, 900)), routeState(tiers[index + 1], suppressionEntry(1))),
    projectID: preferenceProjectID,
  })
  add(`ap-restore-tier-${index}`, "applyPreferences", {
    snapshot: preferenceSnapshot(),
    state: mergeLayers(routeState(tiers[index], suppressionEntry(900)), routeState(tiers[index + 1], preferenceEntry(1, 1))),
    projectID: preferenceProjectID,
  })
}

add("ap-revision-tie-suppression-wins", "applyPreferences", {
  snapshot: preferenceSnapshot(),
  state: preferenceState({
    globalRoutes: { "test-a/deployment": preferenceEntry(8, 900) },
    projectRoutes: { "test-a/deployment": preferenceEntry(1, 5, 0, 5) },
  }),
  projectID: preferenceProjectID,
})

add("ap-restore-after-suppression", "applyPreferences", {
  snapshot: preferenceSnapshot(),
  state: preferenceState({
    globalRoutes: { "test-a/deployment": { suppressedRevision: 900 } },
    projectRoutes: { "test-a/deployment": preferenceEntry(1, 6, 0, 5) },
  }),
  projectID: preferenceProjectID,
})

add("ap-dormant-boundary-96", "applyPreferences", {
  snapshot: preferenceSnapshot(),
  state: preferenceState({ globalProviders: { "test-a": preferenceEntry(1, 1) }, globalActivity: 96 }),
  projectID: preferenceProjectID,
})

add("ap-dormant-active-95", "applyPreferences", {
  snapshot: preferenceSnapshot(),
  state: preferenceState({ globalProviders: { "test-a": preferenceEntry(1, 1) }, globalActivity: 95 }),
  projectID: preferenceProjectID,
})

add("ap-single-preferred-deployment", "applyPreferences", {
  snapshot: deploymentSnapshot(),
  state: preferenceState({ projectRoutes: { "test-a/second": preferenceEntry(1, 1) } }),
  projectID: preferenceProjectID,
})

add("ap-equal-provider-affinity-ambiguous", "applyPreferences", {
  snapshot: deploymentSnapshot(),
  state: preferenceState({ projectProviders: { "test-a": preferenceEntry(1, 1) } }),
  projectID: preferenceProjectID,
})

add("ap-equal-cross-provider-ambiguous", "applyPreferences", {
  snapshot: preferenceSnapshot(),
  state: preferenceState({
    projectProviders: { "test-a": preferenceEntry(1, 1), "test-b": preferenceEntry(1, 2) },
  }),
  projectID: preferenceProjectID,
})

add("ap-global-project-id-ignores-project", "applyPreferences", {
  snapshot: preferenceSnapshot(),
  state: preferenceState({
    projectRoutes: { "test-a/deployment": preferenceEntry(8, 1) },
    globalProviders: { "test-b": preferenceEntry(1, 1) },
  }),
  projectID: "global",
})

// --- catalogRoutes / disclosure --------------------------------------------

const explicitSnapshot = buildSnapshot({
  providers: {
    "test-a": provider("test-a", { "gpt-5.2": model("gpt-5.2") }),
    "test-b": provider("test-b", { "gpt-5.2": model("gpt-5.2") }),
  },
  configuredProviders: {
    "test-a": { models: { "gpt-5.2": { capability_model_id: "gpt-5.6" } } },
    "test-b": { models: { "gpt-5.2": { capability_model_id: "gpt-5.6" } } },
  },
})

add("routes-identity", "catalogRoutes", { snapshot: explicitSnapshot, query: { modelIdentity: " GPT-5.6 " } })
add("routes-provider-narrow", "catalogRoutes", { snapshot: explicitSnapshot, query: { modelIdentity: "gpt-5.6", provider: "test-b" } })
add("routes-unknown-provider", "catalogRoutes", { snapshot: explicitSnapshot, query: { modelIdentity: "gpt-5.6", provider: "unknown" } })
add("routes-unknown-identity", "catalogRoutes", { snapshot: explicitSnapshot, query: { modelIdentity: "no-such-identity" } })

const tiedSnapshot = applyPreferences(
  preferenceSnapshot(),
  preferenceState({
    globalRoutes: { "test-a/deployment": preferenceEntry(8, 900) },
    projectRoutes: { "test-a/deployment": preferenceEntry(1, 5, 0, 5) },
  }),
  preferenceProjectID,
)
add("routes-suppressed-hidden", "catalogRoutes", { snapshot: tiedSnapshot, query: { modelIdentity: preferenceIdentity, provider: "test-a" } })
add("routes-include-suppressed", "catalogRoutes", {
  snapshot: tiedSnapshot,
  query: { modelIdentity: preferenceIdentity, provider: "test-a", includeSuppressed: true },
})

const snap24 = buildSnapshot({
  providers: {
    "test-a": provider(
      "test-a",
      Object.fromEntries(
        Array.from({ length: 24 }, (_, index) => {
          const id = `identity-${index.toString().padStart(2, "0")}-with-a-long-stable-selector`
          return [id, model(id)]
        }),
      ),
    ),
  },
})
add("disc-default-budget", "catalogDisclosure", { snapshot: snap24 })
add("disc-360-budget", "catalogDisclosure", { snapshot: snap24, maxChars: 360 })
add("disc-80-budget", "catalogDisclosure", { snapshot: snap24, maxChars: 80 })
add("disc-empty", "catalogDisclosure", { snapshot: { routes: [], identities: [] } })
add("disc-variants-union", "catalogDisclosure", {
  snapshot: buildSnapshot({
    providers: {
      "test-a": provider("test-a", { alpha: model("alpha", { variants: { ultra: { reasoningEffort: "max" }, high: {} } }) }),
      "test-b": provider("test-b", {
        alpha: model("alpha", { api: { id: "alpha", url: "https://example.com", npm: "@ai-sdk/openai" }, variants: { max: {} } }),
      }),
    },
  }),
})
add("disc-projection", "catalogDisclosureProjection", { snapshot: preferenceSnapshot() })

// --- resolveSchedule -------------------------------------------------------

add("rs-builder-low-curve", "resolveSchedule", {
  routes: [route("deepseek-v4-pro", "test-metered", ["low", "max"])],
  archetype: archetype("builder"),
  regimes: { "test-metered": "metered" },
  pricing: { "test-metered/deepseek-v4-pro": pricing() },
})

add("rs-semantic-tiers-high-cap", "resolveSchedule", {
  routes: [route("gpt-5.5", "test-metered", ["high", "max"])],
  archetype: { ...archetype("builder"), minQuality: 0.5, effortCap: "high" },
  regimes: { "test-metered": "metered" },
  pricing: { "test-metered/gpt-5.5": pricing() },
})

add("rs-semantic-tiers-xhigh-anchor", "resolveSchedule", {
  routes: [route("gpt-5.5", "test-metered", ["xhigh", "max"])],
  archetype: { ...archetype("builder"), minQuality: 0.5, effortCap: "xhigh" },
  regimes: { "test-metered": "metered" },
  pricing: { "test-metered/gpt-5.5": pricing() },
})

add("rs-minimal-unproven", "resolveSchedule", {
  routes: [route("gpt-5.6-sol", "test-metered", ["minimal", "max"])],
  archetype: { ...archetype("builder"), minQuality: 0.4, effortCap: "minimal" },
  regimes: { "test-metered": "metered" },
  pricing: { "test-metered/gpt-5.6-sol": pricing() },
})

add("rs-effort-mismatch-ultra", "resolveSchedule", {
  routes: [route("gpt-5.6-sol", "test-metered", ["ultra"])],
  archetype: archetype("builder"),
  regimes: { "test-metered": "metered" },
  pricing: { "test-metered/gpt-5.6-sol": pricing() },
})

const subRoutes = [route("kimi-k3", "test-metered", ["medium", "max"]), route("gpt-5.6-sol", "test-sub", ["medium", "max"])]
const subRegimes = { "test-metered": "metered", "test-sub": "subscription" }
add("rs-subscription-first", "resolveSchedule", {
  routes: subRoutes,
  archetype: archetype("reviewer"),
  regimes: subRegimes,
  pricing: { "test-metered/kimi-k3": pricing(3, 15, 0.3, 3.75) },
})
add("rs-quota-strained", "resolveSchedule", {
  routes: subRoutes,
  archetype: archetype("reviewer"),
  regimes: subRegimes,
  pricing: { "test-metered/kimi-k3": pricing() },
  quota: { "test-sub/gpt-5.6-sol": { state: "strained", remainingPercent: 20 } },
})
add("rs-quota-exhausted", "resolveSchedule", {
  routes: subRoutes,
  archetype: archetype("reviewer"),
  regimes: subRegimes,
  pricing: { "test-metered/kimi-k3": pricing() },
  quota: { "test-sub/gpt-5.6-sol": { state: "exhausted", remainingPercent: 5 } },
})
add("rs-metered-first-strained", "resolveSchedule", {
  routes: subRoutes,
  archetype: archetype("reviewer"),
  regimes: subRegimes,
  pricing: { "test-metered/kimi-k3": pricing() },
  quota: { "test-sub/gpt-5.6-sol": { state: "strained", remainingPercent: 20 } },
  policy: { ...DEFAULT_POLICY, spend: "metered-first" },
})

add("rs-all-zero-pricing-unknown", "resolveSchedule", {
  routes: [route("deepseek-v4-pro", "test-metered", ["max"])],
  archetype: archetype("scout"),
  regimes: { "test-metered": "metered" },
  pricing: { "test-metered/deepseek-v4-pro": { input: 0, output: 0, cache: { read: 0, write: 0 } } },
})

add("rs-unknown-cost-penalty", "resolveSchedule", {
  routes: [route("deepseek-v4-pro", "free", ["max"]), route("deepseek-v4-pro", "test-metered", ["max"])],
  archetype: archetype("scout"),
  regimes: { "free/deepseek-v4-pro": "free", "test-metered/deepseek-v4-pro": "metered" },
  pricing: { "test-metered/deepseek-v4-pro": { input: 0, output: 0, cache: { read: 0, write: 0 } } },
})

add("rs-confidence-tiebreak", "resolveSchedule", {
  routes: [
    { ...route("alpha", "test-a"), identityConfidence: "provider-scoped" },
    route("beta", "test-z"),
  ],
  archetype: archetype("scout"),
  regimes: { "test-a/alpha": "metered", "test-z/beta": "metered" },
})

add("rs-no-cap-fill-lowest", "resolveSchedule", {
  routes: [route("deepseek-v4-flash", "test-relay", ["low", "high", "max", "ultra"])],
  archetype: archetype("scout"),
  regimes: { "test-relay": "metered" },
  pricing: { "test-relay/deepseek-v4-flash": pricing() },
})

const sizeRoutes = [route("qwen3.8-max", "test-relay", ["low", "max"]), route("deepseek-v4-flash", "test-relay", ["low", "max"])]
add("rs-size-gate-scout", "resolveSchedule", { routes: sizeRoutes, archetype: archetype("scout"), regimes: { "test-relay": "metered" } })
add("rs-size-gate-builder", "resolveSchedule", { routes: sizeRoutes, archetype: archetype("builder"), regimes: { "test-relay": "metered" } })
add("rs-size-gate-reviewer", "resolveSchedule", { routes: sizeRoutes, archetype: archetype("reviewer"), regimes: { "test-relay": "metered" } })

add("rs-unknown-size-eligible", "resolveSchedule", {
  routes: [route("mystery-model", "test", ["low"])],
  archetype: archetype("scout"),
  regimes: { test: "metered" },
})

add("rs-proven-before-unproven", "resolveSchedule", {
  routes: [route("mystery-model", "test-metered", ["low"]), route("deepseek-v4-pro", "test-metered", ["low"])],
  archetype: archetype("scout"),
  regimes: { "test-metered": "metered" },
  pricing: {
    "test-metered/mystery-model": pricing(0.01, 0.02, 0.005, 0.01),
    "test-metered/deepseek-v4-pro": pricing(),
  },
})

add("rs-suppressed-dormant-excluded", "resolveSchedule", {
  routes: [
    { ...route("mystery-suppressed", "test", ["low"]), suppressed: true },
    { ...route("mystery-dormant", "test", ["low"]), dormant: true },
    route("mystery-model", "test", ["low"]),
  ],
  archetype: archetype("builder"),
  regimes: { test: "metered" },
})

const evidenceRoute = route("deepseek-v4-flash", "test-relay", ["low"])
const evidenceInput = {
  routes: [evidenceRoute],
  archetype: archetype("scout"),
  regimes: { "test-relay": "metered" },
  pricing: { "test-relay/deepseek-v4-flash": pricing() },
}
add("rs-speed-local", "resolveSchedule", {
  ...evidenceInput,
  speedEvidence: {
    "test-relay/deepseek-v4-flash": { samples: 12, trustworthy: true, decodeTokPerSec: { low: 108 }, decodeSamples: { low: 12 } },
  },
})
add("rs-speed-blended", "resolveSchedule", {
  ...evidenceInput,
  speedEvidence: {
    "test-relay/deepseek-v4-flash": { samples: 2, trustworthy: true, decodeTokPerSec: { low: 108 }, decodeSamples: { low: 2 } },
  },
})
add("rs-speed-untrustworthy", "resolveSchedule", {
  ...evidenceInput,
  speedEvidence: { "test-relay/deepseek-v4-flash": { samples: 12, trustworthy: false, decodeTokPerSec: { low: 108 } } },
})

const exclRoutes = [route("qwen3.8-flash", "test-relay", ["low"]), route("deepseek-v4-flash", "test-relay", ["low"])]
add("rs-exclude-identity", "resolveSchedule", {
  routes: exclRoutes,
  archetype: { ...archetype("scout"), excludeModels: ["qwen3.8-flash"] },
  regimes: { "test-relay": "metered" },
})
add("rs-exclude-route", "resolveSchedule", {
  routes: exclRoutes,
  archetype: { ...archetype("scout"), excludeModels: ["test-relay/qwen3.8-flash"] },
  regimes: { "test-relay": "metered" },
})
add("rs-exclude-provider", "resolveSchedule", {
  routes: exclRoutes,
  archetype: { ...archetype("scout"), excludeModels: ["test-relay"] },
  regimes: { "test-relay": "metered" },
})

add("rs-configured-anchors-explicit", "resolveSchedule", {
  routes: [route("brand-new-model", "test-relay", ["low", "max"])],
  archetype: archetype("scout"),
  regimes: { "test-relay": "metered" },
  anchors: configuredAnchors({ "brand-new-model": { score: 0.8 } }),
})

add("rs-limit-1", "resolveSchedule", {
  routes: sizeRoutes,
  archetype: archetype("builder"),
  regimes: { "test-relay": "metered" },
  limit: 1,
})

add("rs-budget-filter", "resolveSchedule", {
  routes: [route("deepseek-v4-pro", "test-metered", ["low"]), route("mystery-model", "test-metered", ["low"])],
  archetype: { ...archetype("builder"), budgetUsdPerWorker: 0.05 },
  regimes: { "test-metered": "metered" },
  pricing: {
    "test-metered/deepseek-v4-pro": pricing(),
    "test-metered/mystery-model": pricing(0.01, 0.02, 0.005, 0.01),
  },
})

// --- resolveEffort ---------------------------------------------------------

add("re-anchored-lowest", "resolveEffort", {
  route: route("claude-opus-5", "test", ["low", "medium", "high", "max"]),
  archetype: archetype("scout"),
})
add("re-unanchored-climb", "resolveEffort", {
  route: route("tiny-helper", "test", ["low", "medium", "high"]),
  archetype: archetype("builder"),
})
add("re-xl-drops-top-qwen", "resolveEffort", {
  route: route("qwen3.8-max", "test-relay", ["low", "medium", "high", "xhigh"]),
  archetype: openArchetype,
})
add("re-xl-drops-top-kimi", "resolveEffort", {
  route: route("kimi-k3", "test", ["low", "high", "max"]),
  archetype: openArchetype,
})
add("re-l-keeps-max", "resolveEffort", {
  route: route("deepseek-v4-pro", "test", ["low", "max"]),
  archetype: openArchetype,
})
add("re-cap-builder", "resolveEffort", {
  route: route("deepseek-v4-pro", "test", ["low", "high", "max"]),
  archetype: archetype("builder"),
})
add("re-no-variants", "resolveEffort", { route: route("alpha", "test"), archetype: archetype("scout") })
add("re-anchor-xhigh", "resolveEffort", {
  route: route("qwen3.8-max", "test-relay", ["low", "medium", "high", "xhigh", "max"]),
  archetype: { ...archetype("builder"), minQuality: 0.57 },
})
add("re-anchor-xhigh-capped", "resolveEffort", {
  route: route("qwen3.8-max", "test-relay", ["low", "medium", "high", "xhigh", "max"]),
  archetype: { ...archetype("builder"), minQuality: 0.57, effortCap: "high" },
})
const mismatchCap = { ...archetype("builder"), minQuality: 0.1, effortCap: "low" }
add("re-mismatch-ultra", "resolveEffort", { route: route("gpt-5.6-sol", "test", ["ultra"]), archetype: mismatchCap })
add("re-mismatch-none", "resolveEffort", { route: route("gpt-5.6-sol", "test", ["none"]), archetype: mismatchCap })
add("re-mismatch-empty", "resolveEffort", { route: route("gpt-5.6-sol", "test", []), archetype: mismatchCap })
add("re-mismatch-ultra-low", "resolveEffort", { route: route("gpt-5.5", "test", ["ultra", "low"]), archetype: mismatchCap })
add("re-mismatch-max-capped", "resolveEffort", { route: route("gpt-5.6-sol", "test", ["max"]), archetype: mismatchCap })

// --- buildSchedulingView ---------------------------------------------------

add("bv-free-billing", "buildSchedulingView", {
  routes: [route("alpha", "shared"), route("beta", "shared")],
  authTypes: { shared: "api" },
  config: { overrides: { "shared/alpha": { billing: "free" } } },
  pricing: { "shared/alpha": { input: 0, output: 0, cache: { read: 0, write: 0 } }, "shared/beta": pricing() },
})
add("bv-identity-override", "buildSchedulingView", {
  routes: [route("alpha", "shared"), route("beta", "shared")],
  authTypes: { shared: "api" },
  config: { overrides: { alpha: { billing: "subscription" } } },
  pricing: { "shared/beta": pricing() },
})
add("bv-custom-workload", "buildSchedulingView", {
  routes: [route("custom-flash", "test", ["low"])],
  authTypes: { test: "oauth" },
  config: {
    archetypes: {
      triage: { description: "Fast custom triage.", minQuality: 0.4, effortCap: "low", weights: { quality: 0.2, speed: 0.6, cost: 0.2 } },
    },
  },
})
add("bv-custom-workload-order", "buildSchedulingView", {
  routes: [route("custom-flash", "test", ["low"])],
  authTypes: { test: "oauth" },
  config: {
    archetypes: {
      zeta: { description: "Zeta workload." },
      triage: { description: "Fast custom triage." },
      alpha: { description: "Alpha workload." },
    },
  },
})
add("bv-projection-fast", "buildSchedulingView", {
  routes: [route("gpt-5.6-sol", "test-sub", ["low"])],
  authTypes: { "test-sub": "oauth" },
  config: { archetypes: { triage: { description: "Fast triage." } } },
})
add("bv-projection-careful", "buildSchedulingView", {
  routes: [route("gpt-5.6-sol", "test-sub", ["low"])],
  authTypes: { "test-sub": "oauth" },
  config: { archetypes: { triage: { description: "Careful triage." } } },
})
add("bv-no-proven", "buildSchedulingView", {
  routes: [route("mystery-model", "test", ["low"])],
  authTypes: { test: "oauth" },
})
add("bv-exclusions-per-workload", "buildSchedulingView", {
  routes: [route("alpha", "shared"), route("beta", "shared")],
  authTypes: { shared: "api" },
  config: { archetypes: { scout: { excludeModels: ["alpha"] } } },
})
add("bv-configured-anchor-lift", "buildSchedulingView", {
  routes: [route("brand-new-model", "test-relay", ["low", "max"])],
  authTypes: { "test-relay": "api" },
  config: { capability_anchors: { "brand-new-model": { score: 0.8 } } },
})
add("bv-configured-anchor-override", "buildSchedulingView", {
  routes: [route("deepseek-v4-flash", "test-relay", ["low", "max"])],
  authTypes: { "test-relay": "api" },
  config: { capability_anchors: { "deepseek-v4-flash": { score: 0.99 } } },
})
add("bv-configured-anchor-prefix", "buildSchedulingView", {
  routes: [route("my-model-20260901", "test-relay", ["low", "max"])],
  authTypes: { "test-relay": "api" },
  config: { capability_anchors: { "my-model": { score: 0.8 } } },
})
add("bv-configured-anchor-invalid", "buildSchedulingView", {
  routes: [route("mystery-model", "test-relay", ["low"])],
  authTypes: { "test-relay": "api" },
  config: { capability_anchors: { "mystery-model": { score: 0.9, tier: "bogus" } } },
})
add("bv-empty-routes", "buildSchedulingView", { routes: [] })
add("bv-speed-evidence", "buildSchedulingView", {
  routes: [route("deepseek-v4-flash", "test-relay", ["low"])],
  authTypes: { "test-relay": "api" },
  speedEvidence: {
    "test-relay/deepseek-v4-flash": { samples: 12, trustworthy: true, decodeTokPerSec: { low: 108 }, decodeSamples: { low: 12 } },
  },
})
add("bv-mixed-regimes", "buildSchedulingView", {
  routes: [
    route("gpt-5.6-sol", "test-sub", ["low", "medium", "max"]),
    route("kimi-k3", "test-metered", ["medium", "max"]),
    route("deepseek-v4-flash", "test-relay", ["low", "max"]),
    route("mystery-model", "test", ["low"]),
  ],
  authTypes: { "test-sub": "oauth", "test-metered": "api", "test-relay": "api", test: "api" },
  pricing: {
    "test-metered/kimi-k3": pricing(3, 15, 0.3, 3.75),
    "test-relay/deepseek-v4-flash": pricing(),
    "test/mystery-model": pricing(0.01, 0.02, 0.005, 0.01),
  },
  quota: { "test-sub/gpt-5.6-sol": { state: "ok", remainingPercent: 80 } },
})

// view-dependent outputs
const bvBudget = buildSchedulingView({
  routes: [route("gpt-5.6-sol", "test-sub", ["low", "medium", "max"])],
  authTypes: { "test-sub": "oauth" },
})
add("sched-disc-500", "schedulingDisclosure", { view: bvBudget, maxChars: 500 })
add("sched-disc-default", "schedulingDisclosure", { view: bvBudget })
add("sched-disc-projection", "schedulingDisclosureProjection", { view: bvBudget })

const bvOverflow = buildSchedulingView({
  routes: [route("gpt-5.6-sol", "test-sub", ["medium", "max"])],
  authTypes: { "test-sub": "oauth" },
  quota: { "test-sub/gpt-5.6-sol": { state: "strained", remainingPercent: 20 } },
})
add("sched-disc-overflow-only", "schedulingDisclosure", { view: bvOverflow })
add("selection-overflow-error", "selectionForWorkload", { view: bvOverflow, workload: "reviewer" })
add("selection-ok", "selectionForWorkload", { view: bvBudget, workload: "scout" })
add("selection-unknown-workload", "selectionForWorkload", { view: bvBudget, workload: "nope" })
add("validate-workload-ok", "validateWorkload", { workload: "scout", archetypes: DEFAULT_ARCHETYPES })
add("validate-workload-unknown", "validateWorkload", { workload: "unknown", archetypes: DEFAULT_ARCHETYPES })
add("validate-workload-undefined", "validateWorkload", { archetypes: DEFAULT_ARCHETYPES })

// --- exclusionMatch / helpers ----------------------------------------------

add("excl-route-key", "exclusionMatch", { archetype: { excludeModels: ["prov/model"] }, route: { model: "prov/model", providerID: "prov", identity: "ident" } })
add("excl-provider-key", "exclusionMatch", { archetype: { excludeModels: ["prov"] }, route: { model: "prov/model", providerID: "prov", identity: "ident" } })
add("excl-identity-key", "exclusionMatch", { archetype: { excludeModels: ["ident"] }, route: { model: "prov/model", providerID: "prov", identity: "ident" } })
add("excl-miss", "exclusionMatch", { archetype: { excludeModels: ["other"] }, route: { model: "prov/model", providerID: "prov", identity: "ident" } })
add("excl-no-identity", "exclusionMatch", { archetype: { excludeModels: ["ident"] }, route: { model: "prov/model", providerID: "prov" } })
add("excl-empty", "exclusionMatch", { archetype: {}, route: { model: "prov/model", providerID: "prov", identity: "ident" } })

add("sz-known", "resolveSizeClass", { identity: "qwen3.8-max" })
add("sz-config-override", "resolveSizeClass", { identity: "qwen3.8-max", configured: "S" })
add("sz-config-invalid", "resolveSizeClass", { identity: "qwen3.8-max", configured: "bogus" })
add("sz-dash-prefix", "resolveSizeClass", { identity: "deepseek-v4-flash-0731" })
add("sz-unknown", "resolveSizeClass", { identity: "gpt-5.2" })
add("sz-empty", "resolveSizeClass", { identity: "  " })

add("ss-l-pro", "staticSpeedNorm", { sizeClass: "L", identity: "deepseek-v4-pro" })
add("ss-m-flash-demoted", "staticSpeedNorm", { sizeClass: "M", identity: "deepseek-v4-flash" })
add("ss-legacy-slow", "staticSpeedNorm", { identity: "deepseek-v4-pro" })
add("ss-legacy-fast", "staticSpeedNorm", { identity: "gpt-5.6-luna" })
add("ss-legacy-neutral", "staticSpeedNorm", { identity: "mystery-model" })

add("tps-108", "tpsToNorm", { tps: 108 })
add("blend-local", "blendedSpeedNorm", {
  evidence: { samples: 12, trustworthy: true, decodeTokPerSec: { low: 108 }, decodeSamples: { low: 12 } },
  staticNorm: 0.6,
  tier: "low",
})
add("blend-blended", "blendedSpeedNorm", {
  evidence: { samples: 2, trustworthy: true, decodeTokPerSec: { low: 108 }, decodeSamples: { low: 2 } },
  staticNorm: 0.6,
  tier: "low",
})
add("blend-untrustworthy", "blendedSpeedNorm", {
  evidence: { samples: 12, trustworthy: false, decodeTokPerSec: { low: 108 } },
  staticNorm: 0.6,
  tier: "low",
})
add("blend-absent", "blendedSpeedNorm", { staticNorm: 0.6, tier: "low" })
add("blend-pooled", "blendedSpeedNorm", {
  evidence: {
    samples: 3,
    trustworthy: true,
    decodeTokPerSec: { low: 100, max: 50 },
    decodeSamples: { low: 1, max: 3 },
  },
  staticNorm: 0.6,
  tier: "high",
})

add("pc-builder-low", "projectCost", { pricing: pricing(), disposition: "metered", workload: "builder", tier: "low" })
add("pc-subscription", "projectCost", { disposition: "subscription" })
add("pc-free", "projectCost", { disposition: "free" })
add("pc-unknown-disposition", "projectCost", { disposition: "unknown" })
add("pc-missing-pricing", "projectCost", { disposition: "metered", workload: "scout", tier: "max" })
add("pc-zero-pricing", "projectCost", {
  pricing: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  disposition: "metered",
  workload: "scout",
  tier: "max",
})
add("pc-context-tier", "projectCost", {
  pricing: {
    ...pricing(),
    tiers: [
      { input: 2, output: 4, cache: { read: 1, write: 2 }, tier: { type: "context", size: 100_000 } },
      { input: 3, output: 6, cache: { read: 1.5, write: 3 }, tier: { type: "context", size: 200_000 } },
    ],
  },
  disposition: "metered",
  workload: "reviewer",
  tier: "max",
})
add("pc-over-200k", "projectCost", {
  pricing: { ...pricing(), experimentalOver200K: { input: 2, output: 4, cache: { read: 1, write: 2 } } },
  disposition: "metered",
  // Default workload baskets never exceed 200k context tokens; an explicit
  // basket is the only way to reach the experimentalOver200K branch.
  basket: { input: 250_000, output: 8_000, reasoning: 32_000, cacheRead: 0, cacheWrite: 0 },
})
add("basket-scout-low", "resolveTokenBasket", { workload: "scout", tier: " LOW " })
add("basket-custom-max", "resolveTokenBasket", { workload: "custom", tier: "max" })
add("basket-bogus", "resolveTokenBasket", { workload: "scout", tier: "bogus" })

add("anchor-exact", "capabilityAnchor", { identity: "qwen3.8-max-0902" })
add("anchor-prefix", "capabilityAnchor", { identity: "deepseek-v4-flash-0731" })
add("anchor-miss", "capabilityAnchor", { identity: "no-such-model" })
add("anchors-configured", "configuredAnchors", {
  anchors: {
    "brand-new-model": { score: 0.8 },
    " Bad Tier ": { score: 0.9, tier: "bogus" },
    "with-tier": { score: 0.6, tier: "high", uncertainty: 0.05 },
  },
})
add("reconstruct-low", "reconstructScore", { anchor: capabilityAnchor("deepseek-v4-pro"), tier: "low" })
add("curve-025", "sharedCurve", { t: 0.25 })
add("rational-05", "rationalCapability", { score: 0.5 })
add("routing-score-decay", "routingScore", { signal: { weight: 1, activity: 0, revision: 1 }, activity: 96 })
add("quota-ok", "quotaGate", { remainingPercent: 80 })
add("quota-strained", "quotaGate", { remainingPercent: 20 })
add("quota-exhausted", "quotaGate", { remainingPercent: 5 })
add("quota-no-data", "quotaGate", {})
add("quota-rl-strain", "quotaGate", { rlEffective: 3 })
add("quota-insufficient", "quotaGate", { insufficientQuotaRecent: true, remainingPercent: 80 })
add("regime-oauth", "detectRegime", { authType: "oauth" })
add("regime-api", "detectRegime", { authType: "api" })
add("regime-wellknown", "detectRegime", { authType: "wellknown" })
add("regime-undefined", "detectRegime", {})
add("regime-override", "detectRegime", { authType: "api", override: "subscription" })
add("archetypes-default", "resolveArchetypes", {})
add("archetypes-custom", "resolveArchetypes", {
  config: { archetypes: { triage: { description: "Fast triage." }, scout: { minQuality: 0.4 } } },
})
add("policy-default", "resolvePolicy", {})
add("policy-partial", "resolvePolicy", { config: { spend: "metered-first", quotaFloorPercent: 10 } })
add("identity-explicit", "identityResolve", { providerID: "test-a", modelID: "deployment", apiID: "API-ID", explicitCapabilityModelID: " Explicit " })
add("identity-api", "identityResolve", { providerID: "test-a", modelID: "deployment", apiID: "API-ID" })
add("identity-provider-scoped", "identityResolve", { providerID: "test-a", modelID: "deployment" })
add("identity-empty", "identityResolve", { providerID: "  ", modelID: "" })
add("wildcard-star", "wildcardMatch", { str: "test-a/alpha", pattern: "test-a/*" })
add("wildcard-space-star", "wildcardMatch", { str: "ls", pattern: "ls *" })
add("wildcard-question", "wildcardMatch", { str: "abc", pattern: "a?c" })
add("wildcard-dot-literal", "wildcardMatch", { str: "axb", pattern: "a.b" })
add("wildcard-backslash", "wildcardMatch", { str: "a/b", pattern: "a\\b" })
add("permission-last-wins", "permissionEvaluate", {
  permission: "task_model",
  pattern: "test-b/x",
  rulesets: [[
    { permission: "task_model", pattern: "*", action: "allow" },
    { permission: "task_model", pattern: "test-b/*", action: "deny" },
  ]],
})
add("permission-default-ask", "permissionEvaluate", { permission: "task_model", pattern: "x", rulesets: [] })
add("non-ultra-mixed", "nonUltraVariants", { variants: ["ultra", "low", "max"] })
add("non-ultra-only", "nonUltraVariants", { variants: ["ultra"] })
add("non-ultra-untiered", "nonUltraVariants", { variants: ["custom-b", "custom-a"] })

// --- sweeps (constant tables + f64 precision) -------------------------------

add("sweep-reconstruct", "reconstructScoreSweep", {})
add("sweep-tps", "tpsToNormSweep", { values: [0, 5, 10, 10.0001, 11, 20, 50, 108, 149, 150, 200, 1000] })
add("sweep-routing-score", "routingScoreSweep", {})
add("sweep-static-speed", "staticSpeedNormSweep", {})
add("sweep-curve", "sharedCurveSweep", {})
add("sweep-norm-to-tps", "normToTpsSweep", {})

// ---------------------------------------------------------------------------
// emit
// ---------------------------------------------------------------------------

// Emit only when run directly (`bun .../gen.ts`); importing this module (the
// TS-side parity test imports `compute`) must not rewrite fixtures.
if (import.meta.main) {
  const outDir = path.join(import.meta.dirname, "cases")
  fs.mkdirSync(outDir, { recursive: true })
  for (const item of cases) {
    const golden = compute(item.kind, item.input)
    const file = path.join(outDir, `${item.id}.json`)
    fs.writeFileSync(file, JSON.stringify({ id: item.id, kind: item.kind, input: item.input, golden }, null, 1) + "\n")
  }
  console.log(`wrote ${cases.length} golden cases to ${outDir}`)
}