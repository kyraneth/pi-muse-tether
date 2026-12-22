import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, vi } from "vitest";
import { validModelId, validDisplayTitle } from "pi-tether-core/catalog";
import { museCatalogReply } from "../src/catalog.js";

vi.mock("pi-tether-core/catalog", async (actual) => {
  const core = await actual<typeof import("pi-tether-core/catalog")>();
  return { ...core, validModelId: vi.fn(core.validModelId), validDisplayTitle: vi.fn(core.validDisplayTitle) };
});
const catalog = JSON.parse(readFileSync(new URL("./fixtures/provider-catalog-window.json", import.meta.url), "utf8"));
const row = catalog.models[0];
const modified = (change: object) => ({ ...catalog, models: [...catalog.models.slice(1), { ...row, ...change }] });

test("rev16 validation rejects a whole Muse reply when a shared title or ID rule fails", () => {
  assert.equal(museCatalogReply(catalog).reply.kind, "ok");
  for (const displayLabel of [null, "", "Wonder ", " Wonder", "Wonder · Full"]) {
    assert.deepEqual(museCatalogReply(modified({ displayLabel })).reply, {kind: "failed", reason: "invalidReply"});
  }
  for (const modelId of [null, "", "muse-ember/../alt", "muse-ember:", "muse-ember://alt"]) {
    assert.deepEqual(museCatalogReply(modified({ modelId })).reply, {kind: "failed", reason: "invalidReply"});
  }
  assert.ok(validModelId("namespace/yours:free"), "generic projection permits namespaces without widening Muse wire IDs");
  assert.equal(museCatalogReply(modified({ modelId: "namespace/yours:free" })).reply.kind, "failed");
});

test("rev16 Muse delegates to both actual Core validator bindings", () => {
  for (const [exported, rejected] of [[validModelId, row.modelId], [validDisplayTitle, row.displayLabel]] as const) {
    const spy = vi.mocked(exported);
    const original = spy.getMockImplementation()!;
    try {
      spy.mockImplementation(value => value === rejected ? false : original(value));
      assert.deepEqual(museCatalogReply(catalog).reply, { kind: "failed", reason: "invalidReply" }, "a stricter shared check must reach Muse");
    } finally { spy.mockImplementation(original); }
  }
});
