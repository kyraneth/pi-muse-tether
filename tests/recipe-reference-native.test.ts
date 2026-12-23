import { it, expect } from "vitest";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { calculateCost, type Model } from "@earendil-works/pi-ai";
import { usageRecords } from "./recipe-reference-native-fixture.js";
import { refreshFixtureCatalogue } from "./catalog-rpc.js";

it.each(["complete", "no native totals", "missing middle", "missing final"] as const)(
  "native Pi separates final-step occupancy from reply spend (%s)", async (scenario) => {
  const pi = process.env.RECIPE_REFERENCE_PI ?? resolve("node_modules/.bin/pi");
  const modelId = process.env.RECIPE_REFERENCE_MODEL ?? "muse-spark-1.2-contributor";
  const root = await mkdtemp(join(tmpdir(), "muse-reference-native-"));
  const agent = join(root, "agent"), tablesPath = join(root, "tables.json"), ledgerPath = join(root, "requests.jsonl");
  await mkdir(agent);
  await writeFile(join(agent, "settings.json"), JSON.stringify({ retry: { enabled: false }, compaction: { enabled: false } }));
  const { models, ...catalog } = JSON.parse(await readFile(new URL("fixtures/provider-catalog-window.json", import.meta.url), "utf8"));
  const catalogPath = join(root, "catalog.json"), calls = join(root, "calls.jsonl");
  await writeFile(catalogPath, JSON.stringify({ ...catalog, models: [...models, { ...models[0], modelId: "muse-ember-1.1", displayLabel: "Muse Ember" }] }));
  const entry = resolve("tests/recipe-reference-native-fixture.ts");
  const env = { ...process.env, HOME: root, PI_OFFLINE: "1", PI_MUSE_TETHER_LIVE: "1", PI_CODING_AGENT_DIR: agent,
    PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"), XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state"), PI_MUSE_TETHER_BINARY: resolve("tests/fixtures/catalog-discovery.py"),
    CATALOG_ENTRY_FIXTURE: catalogPath, CATALOG_ENTRY_CALLS: calls, FIXTURE_HOST_LOG: join(root, "host.jsonl"),
    RECIPE_REFERENCE_EVIDENCE: JSON.stringify({ tablesPath, ledgerPath, scenario }) };
  const refresh = await refreshFixtureCatalogue(pi, entry, env, root);
  await writeFile(join(root, "refresh.json"), JSON.stringify(refresh));
  expect(refresh.code, refresh.stderr).toBe(0);
  expect(refresh.outcome, refresh.stdout).toBe("success (updated; storage: committed)");
  const child = spawn(pi, ["-ne", "-ns", "-np", "-nc", "--no-mcp", "--mode", "rpc",
    "--provider", "pi-muse-tether", "--model", modelId, "--thinking", "minimal", "--tools", "read",
    "--session-dir", join(root, "sessions"), "-e", entry], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", chunk => stderr += chunk);
  child.stdin.on("error", () => {});
  const wire: any[] = [];
  const lines = createInterface({ input: child.stdout });
  const exit = new Promise<number | null>((yes, no) => { child.once("error", no); child.once("close", yes); });
  child.stdin.write(JSON.stringify({ id: "picker", type: "get_available_models" }) + "\n");
  try {
    for await (const line of lines) {
      const event = JSON.parse(line);
      wire.push(event);
      if (event.id === "picker") child.stdin.write(JSON.stringify({ id: "prompt", type: "prompt", message: "Offline recipe reference fixture." }) + "\n");
      if (event.type === "agent_settled" || event.id === "prompt" && event.success === false) break;
    }
  } finally {
    child.stdin.end();
    await exit;
    await writeFile(join(root, "rpc.jsonl"), wire.map(e => JSON.stringify(e)).join("\n") + "\n");
    await writeFile(join(root, "stderr.txt"), stderr);
    console.log("RECIPE_REFERENCE_NATIVE_EVIDENCE", root);
  }
  expect(await exit, stderr).toBe(0);
  const message = wire.find(e => e.type === "message_end" && e.message?.role === "assistant")?.message;
  expect(message?.stopReason, JSON.stringify(message ?? wire)).toBe("stop");
  const tables: Model<any>[] = JSON.parse(await readFile(tablesPath, "utf8"));
  const table = tables.find(model => model.id === modelId)!;
  expect(table, `Reference table absent for ${modelId}`).toBeDefined();
  const estimates = usageRecords.map(({ usage, totalTokens }) => calculateCost(table, {
    input: usage.inputTokens - usage.cacheReadTokens - usage.cacheWriteTokens, output: usage.outputTokens,
    cacheRead: usage.cacheReadTokens, cacheWrite: usage.cacheWriteTokens,
    totalTokens: scenario === "no native totals" ? 0 : totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }));
  expect(message.model).toBe(modelId);
  expect(message.responseModel).toBe(modelId);
  const missing = scenario === "missing middle" || scenario === "missing final";
  const requestIds = scenario === "missing middle" ? ["request-0", "request-missing", "request-1"]
    : scenario === "missing final" ? ["request-0", "request-1", "request-missing"] : ["request-0", "request-1"];
  const finalCounters = scenario === "missing final"
    ? { input: null, output: null, cacheRead: null, cacheWrite: null, totalTokens: 0 }
    : { input: 9_001, output: 7, cacheRead: 190_000, cacheWrite: 1_000, totalTokens: 200_008 };
  const stepTotals = { input: 18_001, output: 14, cacheRead: 380_000, cacheWrite: 2_000 };
  expect(message.usage.cost.total).toBeCloseTo(estimates[0].total + estimates[1].total, 12);
  expect(message.usage.cost.partial).toBe(missing ? true : undefined);
  expect(message.usage.totalTokens, "Pi context must not use the reply's summed spend").toBe(finalCounters.totalTokens);
  expect(message.usage).toMatchObject(finalCounters);
  expect(message.usage.transport).toMatchObject({ totalTokens: 400_015, stepTotals,
    contextTokens: scenario === "missing final" || scenario === "no native totals" ? null : 200_008,
    reconciliation: { piUsage: { piFields: "finalStep", steps: requestIds.length } },
  });
  expect(message.museUsageLabel).toMatch(/token counter shows the final step/);
  expect(wire.filter(e => e.method === "setStatus" && e.statusKey === "muse-usage").at(-1)?.statusText)
    .toBe(message.museUsageLabel);
  expect(message.nativeUsage.map((step: any) => step.requestId)).toEqual(requestIds);
  if (missing) expect(message.nativeUsage.find((step: any) => step.requestId === "request-missing")).toMatchObject({
    inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, totalTokens: null,
  });
  expect(message.nativeCumulativeCost).toEqual({ usd: 9, partial: true, source: "native:server-estimate;cumulative;not-added" });
  expect(message.usage.transport.reason).toMatch(/missing request identity/);
  expect(message.usage.transport.reconciliation.unattributedNativeUsage).toEqual([
    expect.objectContaining({ reason:"missing_identity",additive:false,
      observed:expect.objectContaining({ outputTokens:123,totalTokens:456,requestId:null }),
      cumulative:expect.objectContaining({costUsd:300}),
    }),
  ]);
  expect(message.usage.transport.basis).toBe("multi-step");
  expect(message.usage.transport.reason).toMatch(/reasoning not reported separately/);
  expect(message.usage.cost.basis).toBe("list-price-estimate");
  expect(message.usage.transport.reconciliation.priceTable).toEqual({ source: "pi-catalog", provider: "meta", model: modelId });
  const picker = wire.find(e => e.id === "picker").data.models.filter((m: any) => m.provider === "pi-muse-tether");
  const selected = picker.find((m: any) => m.id === modelId);
  expect(selected).toMatchObject({ cost: table.cost, inputLimits: table.inputLimits });
  expect(finalCounters.totalTokens).toBeLessThan(selected.contextWindow);
  expect(message.usage.transport.totalTokens).toBeGreaterThan(selected.contextWindow);
  expect(picker.filter((m: any) => m.id.startsWith("muse-spark-1.3")).map(({id, name}: any) => [id, name])).toEqual([
    ["muse-spark-1.3", "muse-spark-1.3 - Contributor (legacy alias)"],
    ["muse-spark-1.3-contributor", "muse-spark-1.3 - Contributor"],
  ]);
  const ledger = (await readFile(ledgerPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const requests = ledger.filter(row => row.type === "request");
  expect(requests.map(row => row.requestId)).toEqual(requestIds);
  expect(new Set(requests.map(row => row.episodeId)).size).toBe(1);
  expect(new Set(requests.map(row => row.turnId)).size).toBe(1);
  estimates.forEach(({ totalFromProvider: _, ...referenceCost }, i) => {
    expect(requests.find(row => row.requestId === `request-${i}`)).toMatchObject({
      pickerModel: modelId, responseModel: modelId, physicalModel: null, referenceCost, referenceCostPartial: false,
    });
  });
  if (missing) expect(requests.find(row => row.requestId === "request-missing")).toMatchObject({
    tokens: { input: null, output: null, cacheRead: null, cacheWrite: null },
    totalTokens: null, referenceCost: null, emptySpendRecord: true,
  });
  expect(ledger.filter(row => row.type === "cumulative").map(row => row.costUsd))
    .toEqual(requestIds.map(id => id === "request-missing" ? null : 9));
  expect(ledger.filter(row => row.type === "usage_unattributed")).toEqual([
    expect.objectContaining({ reason:"missing_identity",additive:false,observed:expect.objectContaining({outputTokens:123,requestId:null}) }),
  ]);
  const sessionDir = join(root, "sessions");
  const files = (await readdir(sessionDir,{recursive:true})).filter(file=>file.endsWith(".jsonl"));
  expect(files).toHaveLength(1);
  const journal = (await readFile(join(sessionDir,files[0]),"utf8")).trim().split("\n").map(line=>JSON.parse(line));
  const facts = journal.filter(row=>row.customType === "pi-tether-core:fact/v1").map(row=>row.data);
  expect(facts.filter(fact=>fact.event === "pi.provider.quota")).toEqual([
    expect.objectContaining({ data:expect.objectContaining({sourceKind:"pushed",lane:expect.objectContaining({binding:"unverified"})}) }),
  ]);
  expect(facts.filter(fact=>fact.event === "pi.provider.retry").map(fact=>fact.data)).toEqual([
    expect.objectContaining({layer:"vendor-turn",failedAttempt:1,nextAttempt:2,delayMs:7}),
    expect.objectContaining({layer:"vendor-model",failedAttempt:2,nextAttempt:3,httpStatus:429}),
  ]);
  const turns = journal.filter(row => row.customType === "pi-tether-core:usage/v1" && row.data.scope === "turn");
  expect(turns).toHaveLength(1);
  expect(turns[0].data).toMatchObject({ ...stepTotals, totalTokens: 400_015,
    cost: message.usage.cost, reconciliation: message.usage.transport.reconciliation,
  });
  const host = (await readFile(join(root, "host.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const methods = host.filter(row => row.kind === "method").map(row => row.method);
  expect(methods).not.toContain("usage/read");
  expect(methods).not.toContain("usage/refresh");
  expect(host.filter(row => row.kind === "input")).toHaveLength(1);
  expect(ledger.filter(row => row.type === "rate_limit")).toEqual([
    expect.objectContaining({ window: expect.objectContaining({ usedPercent: 37 }), weekly: expect.objectContaining({ usedPercent: null }) }),
  ]);
});
