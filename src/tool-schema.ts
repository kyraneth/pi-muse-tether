/**
 * The Muse provider API rejects any tool parameter JSON schema whose total
 * enum values across all `enum` properties exceed 3,000. Vendor-imposed, not
 * chosen here: observed 2026-11-20 against the Muse provider API as
 * `API error 400: JSON schema exceeds the maximum of 3000 total enum values
 * across all enum properties (invalid_request_error) [param=parameters]`
 * (~3,750 enum values rejected; half-size payload accepted).
 */
export const MUSE_TOOL_SCHEMA_ENUM_LIMIT = 3_000;

/** Count total values across every `enum` array inside a JSON Schema object. */
export function countSchemaEnumValues(schema: unknown, seen = new Set<object>()): number {
  if (!schema || typeof schema !== "object") return 0;
  if (seen.has(schema)) return 0;
  seen.add(schema);
  if (Array.isArray(schema)) {
    let total = 0;
    for (const item of schema) total += countSchemaEnumValues(item, seen);
    return total;
  }
  let total = 0;
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (key === "enum" && Array.isArray(value)) {
      total += value.length;
    } else if (value && typeof value === "object") {
      total += countSchemaEnumValues(value, seen);
    }
  }
  return total;
}

/** Nothing was submitted: the provider API rejects schemas above this enum cap. */
export class MuseToolSchemaEnumLimitError extends Error {
  readonly code = "MUSE_TOOL_SCHEMA_ENUM_LIMIT";
  constructor(
    readonly toolName: string,
    readonly enumCount: number,
    readonly limit: number = MUSE_TOOL_SCHEMA_ENUM_LIMIT,
  ) {
    super(
      `Muse request not sent: tool "${toolName}" JSON schema has ${enumCount} total enum values, exceeding the provider limit of ${limit} total enum values across all enum properties (source: observed 2026-11-20 from the Muse provider API as HTTP 400 invalid_request_error [param=parameters]). Simplify or split the schema and retry; nothing was submitted.`,
    );
  }
}

export function assertToolSchemasWithinEnumLimit(
  tools: ReadonlyArray<{ name: string; inputSchema: unknown }>,
  limit: number = MUSE_TOOL_SCHEMA_ENUM_LIMIT,
): void {
  for (const tool of tools) {
    const count = countSchemaEnumValues(tool.inputSchema);
    if (count > limit) throw new MuseToolSchemaEnumLimitError(tool.name, count, limit);
  }
}

type Schema = Record<string, unknown>;
type ProjectionLimit = "unsupported" | "depth" | "budget";
class ProjectionFallback extends Error {
  constructor(readonly reason: ProjectionLimit) { super(reason); }
}
const MAX_REF_DEPTH = 8;
const MAX_SCHEMA_DEPTH = 128;
const MAX_EXPANSION_BYTES = 128 * 1024;

// These are schema positions. Map keys, enum values, examples, defaults and
// extension metadata are data, even when they contain a literal `$ref`.
const single = new Set([
  "additionalProperties", "unevaluatedProperties", "propertyNames", "contains", "additionalItems",
  "unevaluatedItems", "contentSchema", "not", "if", "then", "else", "items",
]);
const lists = new Set(["anyOf", "allOf", "oneOf", "prefixItems", "items"]);
const maps = new Set(["properties", "patternProperties", "dependentSchemas", "dependencies"]);
const annotations = new Set(["title", "description", "default", "examples", "deprecated", "readOnly", "writeOnly", "$comment"]);

function isObject(value: unknown): value is Schema {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Only document-local JSON Pointers. Don't fetch remote resources or guess
// what an anchor or a pointer crossing a nested resource means.
function resolvePointer(root: Schema, ref: unknown): Schema | boolean | undefined {
  if (typeof ref !== "string" || !ref.startsWith("#")) return;
  let fragment: string;
  try { fragment = decodeURIComponent(ref.slice(1)); } catch { return; }
  if (!fragment) return root;
  if (!fragment.startsWith("/")) return;
  let node: unknown = root;
  for (const part of fragment.slice(1).split("/")) {
    if (/~(?![01])/.test(part)) return;
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(node)) {
      if (!/^(0|[1-9]\d*)$/.test(key) || !Object.hasOwn(node, key)) return;
      node = node[Number(key)];
    } else if (isObject(node) && Object.hasOwn(node, key)) {
      if (node !== root && (typeof node.$id === "string" || typeof node.id === "string")) return;
      node = node[key];
    } else return;
  }
  return isObject(node) || typeof node === "boolean" ? node : undefined;
}

function conjoin(target: Schema | boolean, siblings: Schema): Schema | boolean {
  const keys = Object.keys(siblings);
  if (!keys.length) return target;
  if (target === true) return siblings;
  if (target !== false && keys.every(key => annotations.has(key))) return { ...target, ...siblings };
  // Assertion siblings apply independently. Even merging disjoint properties
  // can change the meaning of additionalProperties: false.
  const arms = Array.isArray(siblings.allOf) ? siblings.allOf : [];
  return { ...siblings, allOf: [target, ...arms] };
}

/** Muse 1.5.5 can omit tools with references from model context. Project
 * only the bridge copy; Pi retains the original schema for validation. */
export function inlineToolSchemaRefs(
  schema: Schema,
  report?: (reason: ProjectionLimit | "recursive") => void,
): Schema {
  if (!JSON.stringify(schema).includes('"$ref"')) return schema;
  const active = new Set<Schema>();
  let remaining = MAX_EXPANSION_BYTES;
  let recursive = false;
  let expanded = false;

  function visit(node: Schema, depth: number): Schema | boolean {
    if (depth > MAX_SCHEMA_DEPTH) throw new ProjectionFallback("depth");
    if ((node !== schema && ("$id" in node || "id" in node)) || "$dynamicRef" in node || "$recursiveRef" in node)
      throw new ProjectionFallback("unsupported");
    const child = (value: unknown): unknown => isObject(value) ? visit(value, depth + 1) : value;
    const out = { ...node };
    delete out.$defs;
    delete out.definitions;
    delete out.$ref;
    for (const [key, value] of Object.entries(node)) {
      if (maps.has(key) && isObject(value)) {
        out[key] = Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, child(entry)]));
      } else if (lists.has(key) && Array.isArray(value)) out[key] = value.map(child);
      else if (single.has(key)) out[key] = child(value);
    }
    if (!Object.hasOwn(node, "$ref")) return out;
    const target = resolvePointer(schema, node.$ref);
    if (target === undefined) throw new ProjectionFallback("unsupported");
    expanded = true;
    if (typeof target !== "boolean" && active.has(target)) {
      // Only genuine cycles are approximated. Keep the edge's own constraints.
      recursive = true;
      return out;
    }
    if (active.size >= MAX_REF_DEPTH) throw new ProjectionFallback("depth");
    // Charge every occurrence before expanding it. A depth bound alone does
    // not bound fan-out, and counting nodes alone misses large literal values.
    remaining -= Buffer.byteLength(JSON.stringify(target)) + 16; // allow for an allOf wrapper
    if (remaining < 0) throw new ProjectionFallback("budget");
    if (typeof target === "boolean") return conjoin(target, out);
    active.add(target);
    const result = visit(target, depth + 1);
    active.delete(target);
    return conjoin(result, out);
  }

  try {
    const result = visit(schema, 0);
    if (!expanded) return schema;
    if (recursive) report?.("recursive");
    // MCP requires an object at the root even for a boolean target.
    return typeof result === "boolean" ? { type: "object", allOf: [result] } : result;
  } catch (error) {
    // Roll back the whole projection, including any removed definitions.
    if (!(error instanceof ProjectionFallback)) throw error;
    report?.(error.reason);
    return schema;
  }
}
