import { assertOfflineModel, fixtureModel } from "./verification-offline-guard.js";
import { describe, it, expect, afterEach, vi } from "vitest";
import { readFile, stat, mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertQualifiedVersions } from "../src/cli-version.js";
import {
  museEffort,
  museThinkingLevelMap,
  thinkingFrame,
} from "../src/thinking-config.js";
import { museUserParts, museHistoryParts } from "../src/image-input.js";
import { applyMuseUsage, initMuseUsage } from "../src/usage.js";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import {
  quotaPayload,
  quotaMeterFull,
  setQuotaListener,
  publishQuota,
} from "../src/rate-limit.js";
import {
  MuseLedger,
  flushMuseLedger,
  museLedgerPath,
} from "../src/request-ledger.js";
import { museLaunchOptions } from "../src/host.js";
import { MUSE_CACHE_POLICY } from "../src/cache-policy.js";
afterEach(() => {
  vi.unstubAllEnvs();
  setQuotaListener(undefined);
});
const make = () => {
  const o: any = { model: "muse-spark-1.3", content: [], usage: {}, nativeUsage: [] };
  initMuseUsage(o);
  return o;
};
describe("Muse surface contracts; no inference", () => {
  it("requires the client floor and independently pinned SDK, never forwards Meta key", () => {
    expect(
      assertQualifiedVersions("Muse Code 1.4.14 (1.4.14-R7309.1)", "1.4.14"),
    ).toEqual({ client: "1.4.14", sdk: "1.4.14" });
    for (const version of [
      "Muse Code 1.4.13",
      "Muse Code 1.4.0",
      "not Muse 1.4.14",
      "Muse Code 1.4.14 garbage",
    ])
      expect(() => assertQualifiedVersions(version, "1.4.14")).toThrow(
        /Unqualified/,
      );
    expect(() => assertQualifiedVersions("Muse Code 1.4.14", "1.4.15")).toThrow(
      /SDK/,
    );
    vi.stubEnv("META_API_KEY", "SYNTHETIC-KEY-MUST-NOT-PASS");
    vi.stubEnv("PI_MUSE_TETHER_LIVE", "1");
    expect(
      museLaunchOptions({
        cwd: process.cwd(),
        tools: ["read"],
        promptMode: "none",
      }).env,
    ).not.toHaveProperty("META_API_KEY");
  });
  it("maps every Pi tier explicitly; off never inherits max", () => {
    for (const [level, expected] of [
      [undefined, "none"],
      ["off", "none"],
      ["minimal", "minimal"],
      ["low", "low"],
      ["medium", "medium"],
      ["high", "high"],
      ["xhigh", "xhigh"],
      ["max", "max"],
    ])
      expect(museEffort(level)).toBe(expected);
    expect(() => museEffort("ultra")).toThrow(/Unsupported/);
  });
  it("emits only exposed reasoning and no made-up signature", () => {
    const o = make(),
      events: any[] = [],
      stream = { push: (e: any) => events.push(e) },
      map = new Map<string, number>();
    thinkingFrame(
      o,
      stream,
      {
        method: "item/started",
        params: { item: { kind: "reasoning", itemId: "r" } },
      },
      map,
    );
    expect(o.content).toEqual([]);
    thinkingFrame(
      o,
      stream,
      {
        method: "item/delta",
        params: { itemId: "r", field: "summary.0", delta: "native summary" },
      },
      map,
    );
    thinkingFrame(
      o,
      stream,
      {
        method: "item/completed",
        params: {
          item: { kind: "reasoning", itemId: "r", text: "not duplicated" },
        },
      },
      map,
    );
    expect(o.content).toEqual([
      { type: "thinking", thinking: "native summary" },
    ]);
    expect(events.map((x) => x.type)).toEqual([
      "thinking_start",
      "thinking_delta",
      "thinking_end",
    ]);
  });
  it("supports real MSP image parts and preserves images from imported history", () => {
    const image = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
    expect(
      museUserParts({ content: [{ type: "text", text: "look" }, image] }),
    ).toEqual([
      { type: "text", text: "look" },
      { type: "image", mediaType: "image/png", base64Data: "aW1hZ2U=" },
    ]);
    const imported = museHistoryParts([
      { role: "user", content: [image] },
      { role: "assistant", content: [{ type: "text", text: "old" }] },
      { role: "user", content: "new" },
    ]);
    expect(imported.filter((p) => p.type === "image")).toHaveLength(1);
    expect(imported[0].text).toContain("PI IMAGE entry=0 block=0");
    expect(() =>
      museUserParts({ content: [{ ...image, data: "invalid" }] }),
    ).toThrow(/base64/);
    expect(() => museUserParts({ content: [{ type: "audio" }] })).toThrow(
      /unsupported/,
    );
  });
  it("retains native counters, subtracts cache once, and prices the legacy alias as contributor", () => {
    const o = make();
    const p = {
      usage: {
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 80,
        cacheWriteTokens: 0,
        cachedTokens: 80,
        reasoningTokens: 5,
      },
      totalTokens: 110,
      cumulative: { cost: { usd: 3, partial: true } },
    };
    applyMuseUsage(o, p);
    applyMuseUsage(o, { ...p, totalTokens: 111 });
    expect(o.nativeUsage[0].inputTokens).toBe(100);
    expect(o.usage.input).toBe(20);
    expect(o.usage.cacheRead).toBe(80);
    expect(o.usage.output).toBe(10);
    expect(o.usage.reasoning).toBe(10);
    expect(o.usage.totalTokens).toBe(111);
    expect(o.usage.transport.contextTokens).toBe(111);
    expect(o.usage.transport.totalTokens).toBe(220);
    expect(o.usage.availability).toBe("reported");
    expect(o.usage.transport.basis).toBe("multi-step");
    expect(o.usage.transport.stepTotals).toEqual({ input: 40, output: 20, cacheRead: 160, cacheWrite: 0 });
    expect(o.usage.transport.reason).toBeNull();
    const { cost } = getBuiltinModels("meta").find(row => row.id === "muse-spark-1.3-contributor")!;
    expect(o.usage.cost.total).toBeCloseTo((40 * cost.input + 160 * cost.cacheRead + 20 * cost.output) / 1e6, 12);
    expect(o.usage.cost.basis).toBe("list-price-estimate");
    expect(o.usage.transport.reconciliation.priceTable).toEqual({ source: "pi-catalog", provider: "meta", model: "muse-spark-1.3-contributor" });
    expect(o.nativeCumulativeCost.usd).toBe(3);
    // Invalid splits never throw; they become null-with-reason plus evidence.
    const bad = make();
    applyMuseUsage(bad, { usage: { inputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 0 } });
    expect(bad.usage.input).toBeNull();
    expect(bad.usage.cacheRead).toBe(2);
    expect(bad.usage.transport.reason).toMatch(/cache exceeds input/);
    expect(bad.usage.transport.reconciliation.invalidInput[0]).toMatchObject({ inputTokens: 1, cacheRead: 2, cacheWrite: 0 });
    const unknown = make();
    applyMuseUsage(unknown, { usage: { outputTokens: 0 } });
    expect(unknown.usage.input).toBeNull();
    expect(unknown.usage.output).toBe(0);
    expect(unknown.nativeUsage[0].inputTokens).toBeNull();
    expect(unknown.usage.transport.reason).toMatch(/input|cache/);
    expect(unknown.usage.cost.total).toBeNull();
  });
  it("never prices absent usage or mistakes a known subtotal for a complete price", () => {
    const o = make();
    applyMuseUsage(o, { totalTokens: 123, cumulative: { cost: { usd: 4 } } });
    expect(o.usage.cost.total).toBeNull();
    expect(o.usage.transport.reason).toMatch(/unknown:no-usable-native-usage/);
    expect(o.usage.totalTokens).toBe(123);
    expect(o.usage.transport.contextTokens).toBe(123);
    // Partial cache splits are not zero-guessed: input stays null with reason.
    applyMuseUsage(o, { usage: { inputTokens: 10, cachedTokens: 3 } });
    applyMuseUsage(o, { usage: { outputTokens: 5, cacheWriteTokens: 0 } });
    expect(o.usage.input).toBeNull();
    expect(o.usage.output).toBe(5);
    expect(o.usage.cacheRead).toBeNull();
    expect(o.usage.cacheWrite).toBe(0);
    expect(o.usage.totalTokens).toBe(0); // Pi's fallback; no final-step total was observed.
    expect(o.usage.transport).toMatchObject({ contextTokens: null, totalTokens: null,
      stepTotals: { input: null, output: 5, cacheRead: 3, cacheWrite: 0 } });
    expect(o.usage.transport.reason).toMatch(/cache split incomplete|not reported/);
    expect(o.usage.cost).toMatchObject({ input: null, partial: true });
    expect(o.usage.cost.total).toBeGreaterThan(0);
    expect(o.usage.transport.reconciliation.nonEmpty).toBe(2);
    const cost = { ...o.usage.cost };
    applyMuseUsage(o, { usage: {} });
    expect(o.usage.cost).toEqual(cost);
    expect(o.usage.transport.reconciliation.empty).toBe(2);
  });
  it("preserves ambiguous cache observations without guessing a correlation", () => {
    const o = make();
    applyMuseUsage(o, { usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 80, cachedTokens: 70, cacheWriteTokens: 0 } });
    expect(o.usage.cacheRead).toBeNull();
    expect(o.usage.input).toBeNull();
    expect(o.usage.output).toBe(10);
    expect(o.usage.transport.reason).toMatch(/ambiguous/);
    expect(o.usage.transport.reconciliation.ambiguousCache[0]).toMatchObject({ cacheReadTokens: 80, cachedTokens: 70 });
    // Raw native values are never withheld behind the ambiguity.
    expect(o.nativeUsage[0]).toMatchObject({ inputTokens: 100, cacheReadTokens: 80, cachedTokens: 70 });
  });
  it("flags unverified transport versions without withholding counters", () => {
    const o = make();
    applyMuseUsage(o, {
      usage: { inputTokens: 50, outputTokens: 5, cacheReadTokens: 10, cacheWriteTokens: 0 },
      totalTokens: 55,
    }, { versionVerified: false, clientVersion: "9.9.9", sdkVersion: "1.4.14" });
    expect(o.usage.input).toBe(40);
    expect(o.usage.output).toBe(5);
    expect(o.usage.transport.versionVerified).toBe(false);
    expect(o.usage.transport.reason).toMatch(/transport version not verified/);
    expect(o.usage.transport.reconciliation.transportVersions).toMatchObject({ client: "9.9.9", sdk: "1.4.14" });
  });
  it("projects quota verbatim, reports unknown as null, publishes status and exhausted boundary", () => {
    const usage = {
      observedAtMs: 123,
      tier: "contributor",
      window: { usedPercent: 101, resetsAtMs: 456, windowDurationMins: 300 },
      weekly: { usedPercent: 25, resetsAtMs: 789 },
      secret: "NEVER",
    };
    const payload = quotaPayload(usage);
    expect(payload.window.usedPercent).toBe(101);
    expect(JSON.stringify(payload)).not.toContain("NEVER");
    expect(quotaPayload(undefined).weekly.usedPercent).toBeNull();
    expect(quotaMeterFull(usage)).toBe(true);
    expect(quotaMeterFull({ window: { usedPercent: 99 } })).toBe(false);
    const received: any[] = [];
    setQuotaListener((p) => received.push(p));
    publishQuota(usage);
    expect(received).toEqual([payload]);
  });
  it.each(["on", "off"] as const)("writes selected %s tier private metadata, deduplicates native requests, does not add cumulative counters", async (contributorMode) => {
    const dir = await mkdtemp(join(tmpdir(), "muse-verification-ledger-"));
    vi.stubEnv("XDG_STATE_HOME", dir);
    await mkdir(join(dir, "pi-muse-tether"));
    await writeFile(museLedgerPath(), "", { mode: 0o666 });
    const pickerModel = contributorMode === "on" ? "muse-wonder-1.0-contributor" : "muse-wonder-1.0";
    const ledger = new MuseLedger("pi-session", "muse-wonder-1.0", contributorMode, pickerModel);
    ledger.opened("msp-session");
    ledger.beginEpisode();
    const frame = {
      method: "session/tokenUsage",
      params: {
        sourceRange: { last: { id: "request1" } },
        turnId: "turn1",
        modelId: "native-model",
        usage: {
          inputTokens: 100,
          outputTokens: 10,
          cacheReadTokens: 80,
          secret: "NEVER-LEDGER",
        },
        cumulative: {
          promptTokens: 100,
          totalTokens: 110,
          cost: { usd: 2, partial: true },
        },
        promptTokens: 100,
        totalTokens: 110,
        content: "NEVER-LEDGER",
        toolArgs: { secret: "NEVER-LEDGER" },
      },
    };
    ledger.observe(frame);
    ledger.observe(frame);
    ledger.endEpisode();
    ledger.observe({
      ...frame,
      params: { ...frame.params, sourceRange: { last: { id: "request2" } } },
    });
    ledger.quota({ window: { usedPercent: 10 }, secret: "NEVER-LEDGER" });
    ledger.retire("session_shutdown");
    await flushMuseLedger();
    const body = await readFile(museLedgerPath(), "utf8"),
      rows = body.trim().split("\n").map((line) => JSON.parse(line));
    expect(body).not.toContain("NEVER-LEDGER");
    expect(rows.every(r => r.contributorMode === contributorMode && r.pickerModel === pickerModel && r.requestedModel === "muse-wonder-1.0")).toBe(true);
    expect((await stat(museLedgerPath())).mode & 0o777).toBe(0o600);
    const requests = rows.filter((r) => r.type === "request");
    expect(requests).toHaveLength(2);
    expect(requests[0].usage.inputTokens).toBe(100);
    expect(requests[0].nativeReportedModel).toBe("native-model");
    expect(requests[0].physicalModel).toBeNull();
    expect(requests[0].physicalModelSource).toMatch(/^unknown:/);
    expect(requests[0].episodeId).not.toBeNull();
    expect(requests[1].episodeId).toBeNull();
    expect(requests[1].receivedDetached).toBe(true);
    expect(rows.filter((r) => r.type === "cumulative")).toHaveLength(2);
    expect(rows.at(-1).reason).toBe("session_shutdown");
  });
  it("parks without invented TTL or billed refresh", () => {
    expect(MUSE_CACHE_POLICY.ttlSeconds).toBeNull();
    expect(MUSE_CACHE_POLICY.billedKeepalive).toBe(false);
    expect(MUSE_CACHE_POLICY.parking).toBe("until-Pi-retires");
  });
});

it("rejects builtin transport metadata before offline dispatch", () => {
  const builtin = {
    api: "openai-responses",
    provider: "meta",
    baseUrl: "https://api.meta.ai/v1",
    cost: {},
    contextWindow: 1048576,
    maxTokens: 131072,
  };
  const definition = fixtureModel(builtin);
  expect(definition).not.toHaveProperty("api");
  expect(definition).not.toHaveProperty("baseUrl");
  expect(definition).not.toHaveProperty("provider");
  expect(() =>
    assertOfflineModel({ ...builtin, id: "echo", provider: "pi-muse-tether" }),
  ).toThrow(/OFFLINE ROUTE GUARD/);
  expect(() =>
    assertOfflineModel({
      ...definition,
      api: "pi-muse-tether",
      provider: "pi-muse-tether",
      baseUrl: "pi-muse-tether",
    }),
  ).not.toThrow();
});

it("picker offers only official catalog effort tiers, not unsupported max or fabricated unknown", () => {
  expect(museThinkingLevelMap(["none", "low", "high"])).toEqual({
    off: "none",
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: null,
    max: null,
  });
  expect(
    Object.values(museThinkingLevelMap("unknown")).every((x) => x === null),
  ).toBe(true);
});

it("retains committed reasoning summary when the vendor sent no live delta", () => {
  const o = make(),
    stream = { push: () => {} },
    map = new Map<string, number>();
  thinkingFrame(
    o,
    stream,
    {
      method: "item/completed",
      params: {
        item: {
          kind: "reasoning",
          itemId: "summary-only",
          summary: ["one", "two"],
        },
      },
    },
    map,
  );
  expect(o.content).toEqual([{ type: "thinking", thinking: "one\ntwo" }]);
});
