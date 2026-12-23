import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { sumPartialCost } from "pi-tether-core/usage";
import { renderUsageSnapshot, usageSnapshot } from "./rev16-usage-fixture.js";

const empty = { input: null, output: null, cacheRead: null, cacheWrite: null };
test("rev16 cost sums distinguish missing evidence, zero and absence", () => {
  assert.deepEqual(sumPartialCost({ ...empty, cacheRead: 0 }), { total: 0, partial: true, missing: ["input", "output", "cacheWrite"] });
  assert.deepEqual(sumPartialCost({ ...empty, cacheRead: -0 }), { total: -0, partial: true, missing: ["input", "output", "cacheWrite"] });
  assert.deepEqual(sumPartialCost(empty), { total: null, partial: true, missing: ["input", "output", "cacheRead", "cacheWrite"] });
  assert.deepEqual(sumPartialCost({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }), { total: 10, partial: false, missing: [] });
  assert.equal(sumPartialCost({ ...empty, input: Number.MAX_VALUE, output: Number.MAX_VALUE }).total, null);
});

test("rev16 complete supplied total wins and partial costs sum only evidenced terms", () => {
  const { normalized } = usageSnapshot();
  assert.equal(normalized[0].cost.total, 99, "a sum must not override a complete supplied total");
  assert.deepEqual(normalized[1].cost, { ...empty, input: 1, total: 1, basis: "list-price-estimate", totalFromProvider: false, partial: true });
  assert.deepEqual(normalized[4].cost, { ...empty, total: null, basis: "unavailable" });
  assert.deepEqual(normalized[5].cost, { ...empty, total: 0, basis: "provider-reported", totalFromProvider: true });
});

test("keeps single-step Muse usage and per-request evidence identical to the earlier build", () => {
  const actual = JSON.parse(renderUsageSnapshot());
  const previous = JSON.parse(readFileSync(new URL("./fixtures/usage-rev14-muse.json", import.meta.url), "utf8"));
  assert.equal(actual.journalCount, 18, "nine turns and nine steps recorded, not silently dropped");
  for (const [i, report] of actual.reports.entries()) {
    // Reply roll-ups intentionally changed; the individual request evidence did not.
    assert.deepEqual(report.requests, previous.reports[i].requests);
    if (report.requests.length < 2) assert.deepEqual(report, previous.reports[i]);
  }
  assert.deepEqual(actual.normalized, previous.normalized);
  assert.deepEqual(actual.nativeFallback, previous.nativeFallback);
});
