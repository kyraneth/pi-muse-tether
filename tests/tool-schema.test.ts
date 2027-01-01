import { validateToolArguments } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { inlineToolSchemaRefs } from "../src/tool-schema.js";

const ref = (key: string) => ({ $ref: `#/$defs/${key}` });
const object = (properties: Record<string, unknown>) => ({ type: "object", properties });

describe("inlineToolSchemaRefs", () => {
  it("expands shared references independently in arrays, unions and schema maps", () => {
    const id = { type: "string", minLength: 1 };
    const schema = {
      ...object({
        list: { type: "array", items: ref("Item") },
        label: { anyOf: [ref("Id"), { type: "null" }] },
      }),
      required: ["list"],
      $defs: { Item: object({ id: ref("Id") }), Id: id },
    };
    const original = structuredClone(schema);
    expect(inlineToolSchemaRefs(schema)).toEqual({
      ...object({
        list: { type: "array", items: object({ id }) },
        label: { anyOf: [id, { type: "null" }] },
      }),
      required: ["list"],
    });
    expect(schema).toEqual(original);
  });

  it("keeps annotation overrides on legacy definitions", () => {
    const schema = {
      ...object({ item: { $ref: "#/definitions/Item", description: "Use here" } }),
      definitions: { Item: { type: "string", description: "Base" } },
    };
    expect(inlineToolSchemaRefs(schema)).toEqual(object({ item: { type: "string", description: "Use here" } }));
  });

  it("conjoins constraints, including overlapping properties and existing allOf arms", () => {
    const schema = {
      ...object({ item: {
        ...ref("Item"), ...object({ id: { type: "string", maxLength: 100 } }),
        required: ["extra"], allOf: [{ minProperties: 3 }],
      } }),
      $defs: { Item: { ...object({ id: { type: "string", maxLength: 3 } }), required: ["id"] } },
    };
    const parameters = inlineToolSchemaRefs(schema);
    const check = (item: unknown) => validateToolArguments(
      { name: "fixture", description: "synthetic", parameters } as any,
      { type: "toolCall", name: "fixture", id: "one", arguments: { item } },
    );
    expect(() => check({ id: "abc", extra: true, x: 1 })).not.toThrow();
    expect(() => check({ id: "abcd", extra: true, x: 1 })).toThrow();
    expect(() => check({ id: "abc", extra: true })).toThrow();
    expect(() => check({ extra: true, x: 1, y: 2 })).toThrow();
    expect(() => check({ id: "abc", x: 1, y: 2 })).toThrow();
  });

  it("does not overwrite a tighter maxLength with a looser sibling", () => {
    const schema = {
      ...object({ key: { ...ref("Key"), maxLength: 100 } }),
      $defs: { Key: { type: "string", maxLength: 3 } },
    };
    expect(inlineToolSchemaRefs(schema)).toEqual(object({ key: { maxLength: 100, allOf: [schema.$defs.Key] } }));
  });

  it("returns a reference-free schema unchanged, including a property named definitions", () => {
    const schema = { ...object({ definitions: { type: "string" } }), required: ["definitions"] };
    expect(inlineToolSchemaRefs(schema)).toBe(schema);
  });

  it("does not treat property names or literal values as schema keywords", () => {
    const literal = { $ref: "#/$defs/Name", definitions: { keep: true }, $defs: false };
    const properties = JSON.parse('{"__proto__":{"type":"string"}}');
    const data = { const: literal, default: literal, enum: [literal], examples: [literal], "x-extra": literal };
    const schema = {
      ...object({ ...properties, definitions: data, $defs: data, $ref: data }),
      required: ["definitions"],
    };
    expect(inlineToolSchemaRefs(schema)).toBe(schema);
    const mixed = {
      ...object({ ...schema.properties, key: ref("Name") }),
      $defs: { Name: { type: "string" } },
    };
    expect(inlineToolSchemaRefs(mixed)).toStrictEqual(object({ ...schema.properties, key: { type: "string" } }));
  });

  it("preserves boolean targets rather than turning false into an empty schema", () => {
    const schema = { ...object({ no: ref("No"), yes: ref("Yes") }), $defs: { No: false, Yes: true } };
    expect(inlineToolSchemaRefs(schema)).toEqual(object({ no: false, yes: true }));
  });

  it("decodes URI fragments before JSON Pointer escapes and indexes tuples", () => {
    const schema = {
      ...object({ name: { $ref: "#/%24defs/a~1b~0c%20d/prefixItems/0" } }),
      $defs: { "a/b~c d": { prefixItems: [{ type: "string" }] } },
    };
    expect(inlineToolSchemaRefs(schema)).toEqual(object({ name: { type: "string" } }));
  });

  it("cuts only recursive edges of a field selector, retaining their siblings", () => {
    const report = vi.fn();
    const mode = { type: "string", enum: ["text", "rich"] };
    const schema = {
      ...object({ select: ref("Selection") }),
      $defs: {
        Selection: { type: "object", additionalProperties: ref("Field") },
        Field: { anyOf: [{ const: true }, object({ mode, select: { ...ref("Selection"), description: "Nested" } })] },
      },
    };
    expect(inlineToolSchemaRefs(schema, report)).toEqual(object({ select: {
      type: "object", additionalProperties: {
        anyOf: [{ const: true }, object({ mode, select: { description: "Nested" } })],
      },
    } }));
    expect(report).toHaveBeenCalledWith("recursive");
  });

  it("terminates whole-document recursion", () => {
    const schema = object({ next: { $ref: "#", description: "Nested" } });
    const out = inlineToolSchemaRefs(schema);
    expect(JSON.stringify(out)).not.toContain('"$ref"');
    expect(out.properties).toMatchObject({ next: { description: "Nested" } });
  });

  it.each(["https://example.com/schema", "#/$defs/missing", "#/$defs/%XX", "#/$defs/toString", "#anchor", 42])(
    "keeps the original declaration for unsupported reference %s", ($ref) => {
      const schema = { ...object({ first: ref("Key"), second: { $ref } }), $defs: { Key: { type: "string" } } };
      const report = vi.fn();
      expect(inlineToolSchemaRefs(schema, report)).toBe(schema);
      expect(report).toHaveBeenCalledWith("unsupported");
    },
  );

  it("never resolves references inside a nested resource against the outer document", () => {
    const schema = {
      ...object({ nested: { $id: "child", ...object({ key: ref("Key") }), $defs: { Key: false } } }),
      $defs: { Key: true },
    };
    expect(inlineToolSchemaRefs(schema)).toBe(schema);
  });

  it("expands eight reference levels but keeps the original for a longer chain", () => {
    const chain = (length: number) => ({
      ...object({ value: ref("0") }),
      $defs: Object.fromEntries(Array.from({ length }, (_, i) => [i, i === length - 1 ? { type: "number" } : ref(String(i + 1))])),
    });
    expect(inlineToolSchemaRefs(chain(8))).toEqual(object({ value: { type: "number" } }));
    const deep = chain(9);
    const report = vi.fn();
    expect(inlineToolSchemaRefs(deep, report)).toBe(deep);
    expect(report).toHaveBeenCalledWith("depth");
  });

  it("bounds total expansion across siblings even within the depth limit", () => {
    const $defs: Record<string, unknown> = { "7": { type: "string" } };
    for (let i = 0; i < 7; i++) $defs[i] = { anyOf: Array.from({ length: 4 }, () => ref(String(i + 1))) };
    const schema = { ...object({ value: ref("0") }), $defs };
    expect(inlineToolSchemaRefs(schema)).toBe(schema);
    const report = vi.fn();
    expect(inlineToolSchemaRefs(schema, report)).toBe(schema);
    expect(report).toHaveBeenCalledWith("budget");
  });

  it("charges repeated UTF-8 literal bytes, not just schema nodes", () => {
    const schema = {
      ...object({ a: ref("Value"), b: ref("Value") }),
      $defs: { Value: { type: "string", description: "é".repeat(35_000) } },
    };
    expect(inlineToolSchemaRefs(schema)).toBe(schema);
  });
});
