import { calculateCost } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { applyTetherStepUsage, applyTetherUsage, sumPartialCost, type TetherUsageInput } from "pi-tether-core/usage";
import { priceKnown } from "pi-tether-core/catalog";
import { museResponseIdentity } from "./model-route.js";

/** API reference metadata, not entitlement or an observed physical model. */
export function museApiReference(pickerId: string) {
  const { responseModel } = museResponseIdentity(pickerId);
  return responseModel ? getBuiltinModels("meta").find(model => model.id === responseModel) : undefined;
}
const keys = ["input", "output", "cacheRead", "cacheWrite"] as const;
export const UNKNOWN_RATES = { input: null, output: null, cacheRead: null, cacheWrite: null } as const;
export const UNAVAILABLE_COST = { ...UNKNOWN_RATES, total: null, basis: "unavailable" } as const;
function pricedReference(pickerId: string | null) {
  const row = pickerId ? museApiReference(pickerId) : undefined;
  return row && priceKnown(row) ? row : undefined;
}
export const NO_PRICE_TABLE = "unknown:no-applicable-price-table;not-subscription-billing";
export const NO_USAGE = "unknown:no-usable-native-usage;not-subscription-billing";
export const USAGE_BASIS = "msp:session/tokenUsage";
export function usageIdentity(p: any): string | undefined {
  return [p?.sourceRange?.last?.id, p?.viewCursor].find(v => typeof v === "string" && v.length > 0);
}
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const counter = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;

export type MuseNativeRecord = {
  inputTokens: number | null; outputTokens: number | null;
  cacheReadTokens: number | null; cacheWriteTokens: number | null;
  cachedTokens: number | null; reasoningTokens: number | null;
  totalTokens: number | null; promptTokens: number | null;
  requestId: string | null;
};

/** Derive Pi spend tokens from one raw native record. Never throws for data
 * shape; ambiguity and invalid splits become null-with-reason, preserved in
 * reconciliation. Native Meta input includes the cached components; Pi input
 * is uncached (inputTokens minus cacheRead and cacheWrite) only when all
 * three are known. Missing components stay null, never zero-guessed. */
function deriveTokens(native: Pick<MuseNativeRecord,
  "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "cachedTokens">) {
  const issues: string[] = [];
  let cacheRead: number | null;
  if (native.cacheReadTokens !== null && native.cachedTokens !== null) {
    if (native.cacheReadTokens === native.cachedTokens) cacheRead = native.cacheReadTokens;
    else {
      cacheRead = null;
      issues.push(`cacheReadTokens(${native.cacheReadTokens}) != cachedTokens(${native.cachedTokens}); ambiguous, preserved`);
    }
  } else cacheRead = native.cacheReadTokens ?? native.cachedTokens;
  const cacheWrite = native.cacheWriteTokens;
  let input: number | null;
  if (native.inputTokens === null) input = null;
  else if (cacheRead === null || cacheWrite === null) {
    input = null;
    issues.push(`inputTokens(${native.inputTokens}) present but cache split incomplete ` +
      `(cacheRead=${cacheRead}, cacheWrite=${cacheWrite}); noncached input not attributable`);
  } else {
    const split = native.inputTokens - cacheRead - cacheWrite;
    if (split < 0) {
      input = null;
      issues.push(`cache exceeds input (inputTokens=${native.inputTokens}, cacheRead=${cacheRead}, ` +
        `cacheWrite=${cacheWrite}); preserved, not attributed`);
    } else input = split;
  }
  return { tokens: { input, output: native.outputTokens, cacheRead, cacheWrite }, issues };
}

type Tokens = ReturnType<typeof deriveTokens>["tokens"];
const emptySpend = (n: MuseNativeRecord) => keys.every(key => n[`${key}Tokens`] === null) &&
  n.cachedTokens === null && n.reasoningTokens === null;

function estimateRequest(table: ReturnType<typeof pricedReference>, tokens: Tokens, nativeTotal: number | null) {
  if (!table?.cost || keys.every(key => tokens[key] === null)) return;
  const estimate = calculateCost(table, {
    input: tokens.input ?? 0, output: tokens.output ?? 0,
    cacheRead: tokens.cacheRead ?? 0, cacheWrite: tokens.cacheWrite ?? 0,
    totalTokens: nativeTotal ?? 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  const subtotal = sumPartialCost({
    input: tokens.input === null ? null : estimate.input,
    output: tokens.output === null ? null : estimate.output,
    cacheRead: tokens.cacheRead === null ? null : estimate.cacheRead,
    cacheWrite: tokens.cacheWrite === null ? null : estimate.cacheWrite,
  });
  // Keep the trusted complete estimate and the ledger's legacy unsigned zero.
  return { partial: subtotal.partial, cost: {
    input: estimate.input, output: estimate.output,
    cacheRead: estimate.cacheRead, cacheWrite: estimate.cacheWrite,
    total: subtotal.partial ? (subtotal.total === 0 ? 0 : subtotal.total) : estimate.total,
  } };
}

function captureNative(p: any, requestId: string | null): MuseNativeRecord {
  const u = p?.usage;
  return {
    inputTokens: counter(u?.inputTokens), outputTokens: counter(u?.outputTokens),
    cacheReadTokens: counter(u?.cacheReadTokens), cacheWriteTokens: counter(u?.cacheWriteTokens),
    cachedTokens: counter(u?.cachedTokens), reasoningTokens: counter(u?.reasoningTokens),
    totalTokens: counter(p?.totalTokens), promptTokens: counter(p?.promptTokens),
    requestId: typeof requestId === "string" ? requestId : null,
  };
}

/** Analyze one distinct MSP usage record. The caller owns deduplication by
 * native request identity. Never withholds available counters behind version,
 * reconciliation or presence checks; unknown stays null with reason. */
export function museRequestUsage(pickerId: string | null, p: any, requestId: string | null = null) {
  const native = captureNative(p, requestId);
  const { tokens, issues } = deriveTokens(native);
  const empty = emptySpend(native);
  const table = pricedReference(pickerId);
  const estimate = estimateRequest(table, tokens, native.totalTokens);
  const recordCost = estimate?.cost ?? null;
  const recordCostBasis = !table?.cost ? NO_PRICE_TABLE : !estimate ? NO_USAGE
    : `derived:Pi-meta:${table.id};not-subscription-billing`;
  if (estimate?.partial)
    issues.push("partial counters; per-record estimate understates true spend");
  if (!empty && native.inputTokens !== null && tokens.input === null && !issues.some(i => i.includes("inputTokens"))) {
    // Derive already explains input nulls when inputTokens present; this guards
    // future derivation gaps without inventing a correlation.
    issues.push("input not attributable from observed counters");
  }
  return { native, tokens, recordCost, recordCostBasis, issues, empty };
}

/** Initial normalized usage for a new assistant message. Unknown stays null
 * with reason; Pi's numeric totalTokens starts at 0. */
export function initMuseUsage(output: any) {
  if (!Array.isArray(output.nativeUsage)) output.nativeUsage = [];
  applyTetherUsage(output, {
    basis: USAGE_BASIS, versionVerified: null, reason: "transport usage not observed",
    cost: UNAVAILABLE_COST,
  });
  output.nativeCumulativeCost = null;
}

/** Fold one MSP session/tokenUsage payload into the assistant message at the
 * provider output boundary. Raw evidence is numeric/metadata only (no
 * text/secrets); totals stay valid (non-negative integers or null).
 * Never throws for data shape; invalid or ambiguous observations become
 * null-with-reason plus structured reconciliation evidence. */
export function applyMuseUsage(output: any, p: any, opts: {
  requestId?: string | null; clientVersion?: string | null; sdkVersion?: string | null;
  versionVerified?: boolean | null;
  unattributed?: boolean;
} = {}) {
  if (!Array.isArray(output.nativeUsage)) output.nativeUsage = [];
  const requestId = opts.unattributed ? null : opts.requestId ?? usageIdentity(p) ?? null;
  const native = captureNative(p, requestId);
  if (opts.unattributed) {
    // Numeric observations without a native key are visible, but not additive
    // and not safe to deduplicate. Preserve the observed cumulative separately.
    (output.nativeUnattributedUsage ??= []).push(unattributedUsage(p, native));
  } else output.nativeUsage.push(native);
  const unbound: unknown[] = output.nativeUnattributedUsage ?? [];
  const records: MuseNativeRecord[] = output.nativeUsage;

  const derived = records.map(native => ({ native, ...deriveTokens(native), empty: emptySpend(native) }));
  const nonEmpty = derived.filter(d => !d.empty);
  const table = pricedReference(output.model);
  const versionVerified = opts.versionVerified ?? null;
  const multiStep = records.length > 1;

  // Join distinct evidence gaps. Keep the last observed occupancy for
  // diagnostics only; never promote an earlier observation into Pi's fields.
  const reasons: string[] = [];
  const pushReason = (r: string) => { if (r && !reasons.includes(r)) reasons.push(r); };
  if (!nonEmpty.length) pushReason(table?.cost ? NO_USAGE : NO_PRICE_TABLE);
  else if (!table?.cost) pushReason(NO_PRICE_TABLE);
  else if (derived.every(d => d.empty || keys.every(k => d.tokens[k] === null)))
    pushReason(NO_USAGE);
  for (const d of derived) for (const issue of d.issues) pushReason(issue);
  for (const key of keys) {
    const named = key === "input" ? "input" : key === "output" ? "output" : "cache";
    if (nonEmpty.some(d => d.tokens[key] === null) && !reasons.some(r => r.includes(named)))
      pushReason(`${key} not reported in every native request; total unknown`);
  }
  if (nonEmpty.length && nonEmpty.every(d => d.native.reasoningTokens === null))
    pushReason("reasoning not reported separately");
  else if (nonEmpty.some(d => d.native.reasoningTokens === null))
    pushReason("reasoning missing in some native requests; total unknown");
  if (nonEmpty.length && records.at(-1)?.totalTokens === null)
    pushReason("context occupancy (totalTokens) not reported");
  if (multiStep && nonEmpty.length < records.length) pushReason("some native requests reported no spend counters");
  if (unbound.length) pushReason("native usage missing request identity; unattributed evidence is not included in totals");
  if (versionVerified === false) pushReason("transport version not verified");
  const common = { basis: USAGE_BASIS, versionVerified, reason: reasons.join("; ") || null };

  // Pass one step per observed identity in frame order, even when it has no
  // counters. Price each request separately to keep its original price tier.
  // Keep the historical unsigned-zero convention for normalized counters,
  // and the historical single-step estimate completeness rule.
  const unsignedZero = (n: number | null) => n === 0 ? 0 : n;
  const steps: TetherUsageInput[] = derived.map(({ native, tokens }) => {
    const complete = keys.every(key => tokens[key] !== null);
    const estimate = (multiStep || complete) ? estimateRequest(table, tokens, native.totalTokens) : undefined;
    return {
      ...common, input: unsignedZero(tokens.input), output: unsignedZero(tokens.output),
      cacheRead: unsignedZero(tokens.cacheRead), cacheWrite: unsignedZero(tokens.cacheWrite),
      reasoning: unsignedZero(native.reasoningTokens), contextTokens: native.totalTokens,
      totalTokens: complete ? keys.reduce((sum, key) => sum + tokens[key]!, 0) : null,
      cost: estimate ? { ...estimate.cost, basis: "list-price-estimate" } : UNAVAILABLE_COST,
    };
  });
  const label = steps.length ? applyTetherStepUsage(output, steps) : null;
  if (!steps.length) applyTetherUsage(output, { ...common, cost: UNAVAILABLE_COST });
  if (label) output.museUsageLabel = label;
  else delete output.museUsageLabel;
  const { transport, cost } = output.usage;

  // Reconciliation: numeric/metadata only, no text/secrets. Preserve every
  // ambiguous or invalid observation with its raw values; never guess a
  // correlation between occupancy and spend.
  const sumRaw = (pick: (n: MuseNativeRecord) => number | null) => {
    let sum = 0, known = 0, missing = 0;
    for (const d of derived) {
      if (d.empty) continue;
      const v = pick(d.native);
      if (v === null) missing++;
      else { sum += v; known++; }
    }
    return { sum, known, missing };
  };
  const reconciliation: Record<string, unknown> = {
    records: records.length, nonEmpty: nonEmpty.length, empty: records.length - nonEmpty.length,
    nativeInputTokens: sumRaw(n => n.inputTokens), nativeOutputTokens: sumRaw(n => n.outputTokens),
    nativeCacheReadTokens: sumRaw(n => n.cacheReadTokens), nativeCacheWriteTokens: sumRaw(n => n.cacheWriteTokens),
    nativeCachedTokens: sumRaw(n => n.cachedTokens), nativeReasoningTokens: sumRaw(n => n.reasoningTokens),
    occupancyObservations: derived.filter(d => d.native.totalTokens !== null).length,
    lastOccupancy: records.findLast(n => n.totalTokens !== null)?.totalTokens ?? null,
    spendTotal: transport.totalTokens,
    ...(unbound.length ? { unattributedNativeUsage: unbound } : {}),
    perRecordCostTotals: !multiStep && table?.cost && nonEmpty.length && cost.total === null
      ? [] : steps.map(step => step.cost?.total ?? null),
    ...(table?.cost ? { priceTable: { source: "pi-catalog", provider: "meta", model: table.id } } : {}),
  };
  const ambiguousCache: Array<Record<string, unknown>> = [];
  const invalidInput: Array<Record<string, unknown>> = [];
  const unattributedInput: Array<Record<string, unknown>> = [];
  derived.forEach((d, idx) => {
    const n = d.native;
    if (n.cacheReadTokens !== null && n.cachedTokens !== null && n.cacheReadTokens !== n.cachedTokens)
      ambiguousCache.push({ idx, requestId: n.requestId, cacheReadTokens: n.cacheReadTokens, cachedTokens: n.cachedTokens });
    if (n.inputTokens !== null && d.tokens.cacheRead !== null && d.tokens.cacheWrite !== null) {
      const split = n.inputTokens - (d.tokens.cacheRead as number) - (d.tokens.cacheWrite as number);
      if (split < 0) invalidInput.push({ idx, requestId: n.requestId, inputTokens: n.inputTokens,
        cacheRead: d.tokens.cacheRead, cacheWrite: d.tokens.cacheWrite });
    } else if (n.inputTokens !== null && d.tokens.input === null)
      unattributedInput.push({ idx, requestId: n.requestId, inputTokens: n.inputTokens,
        cacheRead: d.tokens.cacheRead, cacheWrite: d.tokens.cacheWrite });
  });
  if (ambiguousCache.length) reconciliation.ambiguousCache = ambiguousCache;
  if (invalidInput.length) reconciliation.invalidInput = invalidInput;
  if (unattributedInput.length) reconciliation.unattributedInput = unattributedInput;
  if (opts.clientVersion ?? opts.sdkVersion) {
    reconciliation.transportVersions = {
      ...(opts.clientVersion ? { client: opts.clientVersion } : {}),
      ...(opts.sdkVersion ? { sdk: opts.sdkVersion } : {}),
    };
  }
  if (!table?.cost && nonEmpty.length)
    reconciliation.costNote = NO_PRICE_TABLE;
  else if (table?.cost && nonEmpty.length && cost.total === null)
    reconciliation.costNote = "cumulative list-price total unknown; per-record partials preserved";
  else if (cost.partial === true)
    reconciliation.costNote = "cumulative list-price subtotal is partial (lower bound)";

  // Core owns the final-step marker. Retain the Muse evidence beside it.
  transport.reconciliation = { ...reconciliation, ...transport.reconciliation };
  if (!opts.unattributed && finite(p?.cumulative?.cost?.usd))
    output.nativeCumulativeCost = { usd: p.cumulative.cost.usd, partial: p.cumulative.cost.partial === true, source: "native:server-estimate;cumulative;not-added" };
}

export function unattributedUsage(p: any, native: MuseNativeRecord) {
  const c = p?.cumulative;
  return {
    reason: "missing_identity", additive: false,
    observed: native,
    cumulative: c ? {
      promptTokens: counter(c.promptTokens), outputTokens: counter(c.outputTokens),
      totalTokens: counter(c.totalTokens), cacheReadTokens: counter(c.cacheReadTokens),
      cacheWriteTokens: counter(c.cacheWriteTokens),
      costUsd: finite(c.cost?.usd) ? c.cost.usd : null,
      costPartial: typeof c.cost?.partial === "boolean" ? c.cost.partial : null,
    } : null,
  };
}
