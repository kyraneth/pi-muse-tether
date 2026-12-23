import { registerMuseExtension } from "../index.js";
import { createMuseProvider } from "../src/provider.js";
import { fixtureState, openFixtureHost } from "./fixture-host.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { writeFile } from "node:fs/promises";

// Synthetic request records: exactly at the Ember API tier boundary (mostly
// cache), then just above it; a repeated notification is not another request.
export const usageRecords = [200_000, 200_001].map((inputTokens, i) => ({
  sourceRange: { last: { id: `request-${i}` } },
  usage: { inputTokens, outputTokens: 7, cacheReadTokens: 190_000, cacheWriteTokens: 1_000 },
  totalTokens: inputTokens + 7,
  cumulative: { cost: { usd: 9, partial: true } },
}));
export default async function (pi: ExtensionAPI) {
  const { tablesPath, ledgerPath, scenario } = JSON.parse(process.env.RECIPE_REFERENCE_EVIDENCE!);
  // The test preload gives the process a disposable state directory. Keep only
  // this fixture's ledger in its native test evidence directory for readback.
  process.env.PI_MUSE_TETHER_LEDGER_PATH = ledgerPath;
  await writeFile(tablesPath, JSON.stringify(getBuiltinModels("meta")));
  const missing = { sourceRange: { last: { id: "request-missing" } } };
  const [first, final] = usageRecords.map(record => scenario === "no native totals"
    ? { ...record, totalTokens: undefined } : record);
  fixtureState.usageRecords = [first, first,
    ...(scenario === "missing middle" ? [missing] : []),
    final, ...(scenario === "missing final" ? [missing] : []), {
    sourceRange: null, viewCursor: null, usage: { outputTokens: 123 }, totalTokens: 456,
    cumulative: { cost: { usd: 300, partial: true } },
  }];
  fixtureState.quotaPush = { window: { usedPercent: 37 } };
  fixtureState.retryFacts = [
    ["turn/retryScheduled", {attempt:1,nextAttempt:2,retryDelayMs:7,errorKind:"overloaded"}],
    ["turn/modelRetryScheduled", {attempt:2,nextAttempt:3,httpStatus:429}],
  ];
  return registerMuseExtension(pi, createMuseProvider({ openHost: openFixtureHost, toolBatches: false }));
}
