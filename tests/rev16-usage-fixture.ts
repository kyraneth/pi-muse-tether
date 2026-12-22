import { applyTetherUsage, registerTetherUsage } from "pi-tether-core/usage";
import { applyMuseUsage, initMuseUsage, museRequestUsage } from "../src/usage.js";

// Capture existing Muse and Core cost output at their entry surfaces. The
// encoder adds an explicit sentinel for -0 so JSON cannot conceal a change.
export function usageSnapshot() {
  const priced = "muse-ember-1.1", unpriced = "muse-wonder-full-1.0";
  const complete = { inputTokens: 85, outputTokens: 21, cacheReadTokens: 13, cacheWriteTokens: 8, reasoningTokens: 3 };
  const usageCases = [
    [priced, []], [priced, [complete]], [priced, [complete, complete]],
    [priced, [complete, { outputTokens: 3 }]], [priced, [{ outputTokens: 0 }]],
    [priced, [{ cacheReadTokens: -0 }]], [priced, [{ reasoningTokens: 3 }]],
    [priced, [{ ...complete, cachedTokens: 14 }]], [unpriced, [complete]],
  ] as const;
  const journal: unknown[] = [];
  const events = new Map<string, Function[]>();
  const pi = { on: (event: string, handler: Function) => events.set(event, [...(events.get(event) ?? []), handler]) };
  const emit = (event: string, value: unknown, ctx?: unknown) => events.get(event)?.forEach(handler => handler(value, ctx));
  const usage = registerTetherUsage(pi as any, "pi-muse-tether");
  const branch = [{ id: "parent", type: "message", message: { role: "user" } },
    { id: "assistant", type: "message", message: { role: "assistant" } }];
  const ctx = { sessionManager: { getSessionId: () => "session", getLeafId: () => "assistant", getBranch: () => branch,
    getSessionFile: () => "/fixture/session.jsonl" } };
  Object.assign(pi, { appendEntry: (customType: string, data: unknown) => {
    const id = `record-${journal.length}`;
    journal.push(data);
    branch.push({ id, type: "custom", customType, data } as any);
  } });
  emit("session_start", {}, ctx);
  const message = (model: string): any => ({ role: "assistant", provider: "pi-muse-tether", model, timestamp: 17 });
  const reports = usageCases.map(([model, frames]) => {
    const output = message(model);
    initMuseUsage(output);
    const requests = frames.map((frame, i) => {
      const p = { usage: frame, totalTokens: 90, cumulative: { cost: { usd: 0, partial: true } } };
      applyMuseUsage(output, p, { requestId: `frame-${i}`, versionVerified: false });
      return museRequestUsage(model, p, `frame-${i}`);
    });
    emit("turn_start", { turnIndex: 1, timestamp: 11 }, ctx);
    emit("turn_end", { messageEntryId: "assistant", message: output }, ctx);
    const turn = journal.at(-1);
    usage.captureStepRecorder()({ ...output.usage, ...output.usage.transport, idx: 0, timestamp: 17, model, source: "fixture" });
    return { output, requests, turn, step: journal.at(-1) };
  });
  const supplied = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 99, basis: "list-price-estimate" } as const;
  const costCases = [
    [{ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, supplied],
    [{ input: 1 }, supplied], [{ input: 1 }, { ...supplied, input: -0 }],
    [{ input: 1, output: 1 }, { ...supplied, input: Number.MAX_VALUE, output: Number.MAX_VALUE }],
    [{}, supplied], [{}, { total: 0, basis: "provider-reported" }],
    [{ input: 8 }, { total: null, basis: "unavailable" }],
  ] as const;
  const normalized = costCases.map(([counts, cost]) => {
    const output = message(priced);
    applyTetherUsage(output, { ...counts, cost, basis: "fixture" });
    return output.usage;
  });
  const native = message(priced);
  native.usage = { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { ...supplied, totalFromProvider: false } };
  emit("message_end", { message: native });
  return { reports, normalized, nativeFallback: native.usage, journalCount: journal.length };
}

export const renderUsageSnapshot = () => JSON.stringify(usageSnapshot(), (_key, value) => Object.is(value, -0) ? "<negative-zero>" : value, 2) + "\n";
