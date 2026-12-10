export * as HarnessMMSchemaCheck from "./schema-check"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function pointer(root: unknown, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined
  return ref
    .slice(2)
    .split("/")
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
    .reduce<unknown>((node, part) => (isRecord(node) ? node[part] : undefined), root)
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  return JSON.stringify(a) === JSON.stringify(b)
}

function typeOf(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number"
  return typeof value
}

function matchesType(expected: string, value: unknown): boolean {
  if (expected === "integer") return typeof value === "number" && Number.isInteger(value)
  if (expected === "number") return typeof value === "number" && Number.isFinite(value)
  return typeOf(value) === expected
}

/**
 * Conservative JSON-Schema subset validator used by the EDG compiler. It covers
 * the keywords the live tool schemas actually emit (Zod-derived objects with
 * inline properties, enums, arrays and local $refs). Unknown keywords are
 * ignored rather than guessed, so an exotic schema can only widen acceptance —
 * the compiler's other five rules still hold.
 */
export function validate(
  schema: unknown,
  value: unknown,
  root: unknown = schema,
  path = "$",
): string | undefined {
  if (schema === true || schema === undefined) return undefined
  if (schema === false) return `${path}: schema rejects every value`
  if (!isRecord(schema)) return undefined
  if (typeof schema.$ref === "string") {
    const target = pointer(root, schema.$ref)
    if (target === undefined) return `${path}: unresolved $ref ${schema.$ref}`
    return validate(target, value, root, path)
  }
  if (Array.isArray(schema.allOf)) {
    for (const item of schema.allOf) {
      const error = validate(item, value, root, path)
      if (error) return error
    }
  }
  if (Array.isArray(schema.anyOf)) {
    if (!schema.anyOf.some((item) => validate(item, value, root, path) === undefined))
      return `${path}: does not match anyOf`
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((item) => validate(item, value, root, path) === undefined).length
    if (matches !== 1) return `${path}: matches ${matches} oneOf branches`
  }
  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((item) => deepEqual(item, value))) return `${path}: not in enum`
  }
  if ("const" in schema && !deepEqual(schema.const, value)) return `${path}: not equal to const`
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (types.every((item) => typeof item === "string") && !types.some((item) => matchesType(item as string, value)))
      return `${path}: expected ${types.join(" | ")}, got ${typeOf(value)}`
  }
  if (isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {}
    const required = Array.isArray(schema.required) ? schema.required : []
    for (const key of required) {
      if (typeof key === "string" && !(key in value)) return `${path}.${key}: required property missing`
    }
    for (const [key, item] of Object.entries(value)) {
      if (key in properties) {
        const error = validate(properties[key], item, root, `${path}.${key}`)
        if (error) return error
        continue
      }
      if (schema.additionalProperties === false) return `${path}.${key}: additional property not allowed`
      if (isRecord(schema.additionalProperties)) {
        const error = validate(schema.additionalProperties, item, root, `${path}.${key}`)
        if (error) return error
      }
    }
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    if (Array.isArray(schema.items)) {
      for (let index = 0; index < Math.min(value.length, schema.items.length); index++) {
        const error = validate(schema.items[index], value[index], root, `${path}[${index}]`)
        if (error) return error
      }
    } else {
      for (let index = 0; index < value.length; index++) {
        const error = validate(schema.items, value[index], root, `${path}[${index}]`)
        if (error) return error
      }
    }
  }
  return undefined
}
