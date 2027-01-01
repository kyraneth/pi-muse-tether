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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveLocalPointer(root: Record<string, unknown>, pointer: string): unknown {
  if (pointer === "#") return root;
  if (!pointer.startsWith("#/")) return undefined;
  let current: unknown = root;
  for (const rawToken of pointer.slice(2).split("/")) {
    const token = rawToken.replace(/~1/g, "/").replace(/~0/g, "~");
    if (isPlainObject(current) || Array.isArray(current)) {
      if (!Object.prototype.hasOwnProperty.call(current, token)) return undefined;
      current = (current as Record<string, unknown>)[token];
    } else return undefined;
  }
  return current;
}

function mergeRefSiblings(
  target: Record<string, unknown>,
  siblings: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...target, ...siblings };
  if (Array.isArray(target.required) && Array.isArray(siblings.required)) {
    merged.required = [...new Set([...target.required, ...siblings.required])];
  }
  if (isPlainObject(target.properties) && isPlainObject(siblings.properties)) {
    merged.properties = { ...target.properties, ...siblings.properties };
  }
  return merged;
}

function inlineNode(
  node: unknown,
  root: Record<string, unknown>,
  stack: readonly string[],
  refDepth: number,
  maxRefDepth: number,
): unknown {
  if (Array.isArray(node)) {
    return node.map(item => inlineNode(item, root, stack, refDepth, maxRefDepth));
  }
  if (!isPlainObject(node)) return node;

  const siblings: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "$ref" || key === "$defs" || key === "definitions") continue;
    siblings[key] = inlineNode(value, root, stack, refDepth, maxRefDepth);
  }

  if ("$ref" in node) {
    const pointer = node.$ref;
    const target = typeof pointer === "string" ? resolveLocalPointer(root, pointer) : undefined;
    if (typeof pointer === "string" && target !== undefined && !stack.includes(pointer) && refDepth < maxRefDepth) {
      const inlined = inlineNode(target, root, [...stack, pointer], refDepth + 1, maxRefDepth);
      if (isPlainObject(inlined)) return mergeRefSiblings(inlined, siblings);
    }
  }
  return siblings;
}

/**
 * Inline local JSON Pointer `$ref`s in a tool input schema and omit `$defs` and
 * `definitions` once resolved. The official Muse client omits tools whose
 * parameter schemas contain `$ref` from model-facing context even when they are
 * active in its tool registry. Recursive or over-deep references terminate as
 * their sibling keywords, and external or unresolvable references do too, so the
 * result contains no `$ref` and tool execution still validates arguments in Pi.
 */
export function inlineToolSchemaRefs(
  schema: unknown,
  maxRefDepth = 8,
): Record<string, unknown> {
  if (!isPlainObject(schema)) return { type: "object", properties: {} };
  return inlineNode(schema, schema, [], 0, maxRefDepth) as Record<string, unknown>;
}
