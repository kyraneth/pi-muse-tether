import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { priceKnown } from "pi-tether-core/catalog";
import { museCatalogAssessment, museCatalogModels, museCatalogReply } from "../src/catalog.js";
const catalog = JSON.parse(readFileSync(new URL("./fixtures/provider-catalog-window.json", import.meta.url), "utf8"));
const ember = { ...catalog.models[0], modelId: "muse-ember-1.1", displayLabel: "Muse Ember", contextLimit: 1_007_997, outputLimit: 128_000, cost: null };

it("classifies a positive catalogue with nullable profile as partial unbound, with exact price information", () => {
  const reply = museCatalogReply({ ...catalog, profileId: null, models: [ember, ...catalog.models] });
  expect(reply.reply).toMatchObject({ kind: "ok", binding: "unbound", complete: false });
  if (reply.reply.kind !== "ok") throw new Error("fixture catalogue rejected");
  const byId = new Map(reply.reply.rows.map(row => [row.id, row]));
  expect(byId.get(ember.modelId)).toMatchObject({ contextWindow: ember.contextLimit, maxTokens: ember.outputLimit, name: "Muse Ember - Normal" });
  expect(priceKnown(byId.get(ember.modelId)!)).toBe(true);
  expect(byId.has(`${ember.modelId}-contributor`)).toBe(false);
  expect(byId.get("muse-wonder-full-1.0-contributor")).toMatchObject({
    name: expect.stringMatching(/ - Contributor \(pricing unknown\)$/),
    cost: { input: null, output: null, cacheRead: null, cacheWrite: null },
  });
  expect(priceKnown(byId.get("muse-wonder-full-1.0-contributor")!)).toBe(false);
  expect(priceKnown(byId.get("muse-spark-1.3-contributor")!)).toBe(true);
  expect(reply.authority?.[ember.modelId].efforts).toContain("off");
});

it.each([null, "echo", "other-model", "muse-bad id", "--muse-flag", "muse-ember-1.1-contributor", "muse-contributor"])("rejects the whole mixed reply for invalid native id %j", modelId => {
  const mixed = { ...catalog, models: [{ ...ember, modelId }, ...catalog.models] };
  expect(museCatalogModels(mixed)).toEqual([]);
  expect(museCatalogReply(mixed)).toEqual({ reply: { kind: "failed", reason: "invalidReply" } });
});

it.each([
  [{ ...catalog, models: [] }, "invalidReply"],
  [{ ...catalog, source: "bundledCatalog" }, "bundled"],
  [{ ...catalog, source: "unresolvedCatalog" }, "cold"],
  [{ ...catalog, providerId: "CREDENTIAL_CANARY" }, "invalidReply"],
  [{ ...catalog, models: [ember, { ...ember }] }, "invalidReply"],
  [{ ...catalog, models: [ember, { ...catalog.models[0], displayLabel: "unsafe https://test.invalid/?secret=CANARY" }] }, "invalidReply"],
  [{ ...catalog, models: [ember, { ...catalog.models[0], outputLimit: Number.MAX_SAFE_INTEGER }] }, "invalidReply"],
])("distinguishes an ambiguous or malformed result without raw vendor fields", (reply, reason) => {
  expect(museCatalogAssessment(reply)).toEqual({ valid: [], reason });
  expect(museCatalogReply(reply)).toEqual({ reply: { kind: "failed", reason } });
});
