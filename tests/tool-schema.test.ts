import { describe, expect, it } from "vitest";
import { assertToolSchemasWithinEnumLimit, inlineToolSchemaRefs } from "../src/tool-schema.js";

function keysDeep(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) keysDeep(item, found);
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      found.add(key);
      keysDeep(child, found);
    }
  }
  return found;
}

describe("inlineToolSchemaRefs", () => {
  it("inlines local $defs references and removes $defs and $ref from the result", () => {
    const schema = {
      type: "object",
      properties: {
        entities: {
          type: "array",
          items: { $ref: "#/$defs/EntityRef" },
        },
      },
      required: ["entities"],
      $defs: {
        EntityRef: {
          type: "object",
          properties: { id: { $ref: "#/$defs/IdType" } },
          required: ["id"],
        },
        IdType: { type: "string", minLength: 1 },
      },
    };
    const snapshot = JSON.stringify(schema);
    const out = inlineToolSchemaRefs(schema);
    expect(JSON.stringify(schema)).toBe(snapshot);
    expect(out).toEqual({
      type: "object",
      properties: {
        entities: {
          type: "array",
          items: {
            type: "object",
            properties: { id: { type: "string", minLength: 1 } },
            required: ["id"],
          },
        },
      },
      required: ["entities"],
    });
    expect(keysDeep(out).has("$ref")).toBe(false);
    expect(keysDeep(out).has("$defs")).toBe(false);
  });

  it("merges $ref sibling keywords with the target schema", () => {
    const schema = {
      type: "object",
      properties: {
        item: {
          $ref: "#/definitions/Item",
          description: "Call-specific override",
          required: ["id", "extra"],
          properties: { extra: { type: "boolean" } },
        },
      },
      definitions: {
        Item: {
          type: "object",
          description: "Base description",
          required: ["id"],
          properties: { id: { type: "integer" }, name: { type: "string" } },
        },
      },
    };
    const out = inlineToolSchemaRefs(schema);
    expect((out.properties as any).item).toEqual({
      type: "object",
      description: "Call-specific override",
      required: ["id", "extra"],
      properties: {
        id: { type: "integer" },
        name: { type: "string" },
        extra: { type: "boolean" },
      },
    });
    expect(keysDeep(out).has("definitions")).toBe(false);
  });

  it("terminates mutually recursive $refs without leaving any $ref behind", () => {
    const schema = {
      type: "object",
      properties: {
        select: { $ref: "#/$defs/EntitySelection" },
      },
      required: ["select"],
      $defs: {
        EntitySelection: {
          type: "object",
          properties: {
            fields: { type: "object", additionalProperties: { $ref: "#/$defs/FieldSelection" } },
          },
        },
        FieldSelection: {
          type: "object",
          properties: {
            mode: { type: "string", enum: ["text", "rich"] },
            select: { $ref: "#/$defs/EntitySelection" },
          },
        },
      },
    };
    const out = inlineToolSchemaRefs(schema);
    expect(keysDeep(out).has("$ref")).toBe(false);
    expect(keysDeep(out).has("$defs")).toBe(false);
    expect(JSON.stringify(out)).toContain('"enum":["text","rich"]');
    expect(out.required).toEqual(["select"]);
    expect(() => assertToolSchemasWithinEnumLimit([{ name: "fixture", inputSchema: out }])).not.toThrow();
  });

  it("terminates a $ref pointing to the whole document", () => {
    const schema = {
      type: "object",
      properties: { next: { $ref: "#", description: "Nested node" } },
    };
    const out = inlineToolSchemaRefs(schema);
    expect(keysDeep(out).has("$ref")).toBe(false);
    expect((out.properties as any).next).toBeDefined();
  });

  it("drops external or unresolvable $refs while keeping their siblings", () => {
    const schema = {
      type: "object",
      properties: {
        missing: { $ref: "#/$defs/DoesNotExist", description: "Keep me" },
        remote: { $ref: "https://example.com/schema.json" },
        nonString: { $ref: 42 },
      },
      $defs: {},
    };
    const out = inlineToolSchemaRefs(schema);
    expect(out).toEqual({
      type: "object",
      properties: {
        missing: { description: "Keep me" },
        remote: {},
        nonString: {},
      },
    });
  });

  it("unescapes JSON Pointer tokens (~1 and ~0)", () => {
    const schema = {
      type: "object",
      properties: { value: { $ref: "#/$defs/a~1b~0c" } },
      $defs: { "a/b~c": { type: "string", enum: ["x"] } },
    };
    const out = inlineToolSchemaRefs(schema);
    expect((out.properties as any).value).toEqual({ type: "string", enum: ["x"] });
  });

  it("leaves schemas without $ref or $defs structurally unchanged", () => {
    const schema = {
      type: "object",
      properties: { q: { type: "string", enum: ["a", "b"] } },
      required: ["q"],
      additionalProperties: false,
    };
    expect(inlineToolSchemaRefs(schema)).toEqual(schema);
  });

  it("normalizes a non-object root to an object schema", () => {
    expect(inlineToolSchemaRefs(undefined)).toEqual({ type: "object", properties: {} });
  });
});
