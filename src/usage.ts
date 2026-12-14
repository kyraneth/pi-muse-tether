import { calculateCost } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { applyTetherUsage, type TetherUsageInput } from "pi-tether-core/usage";
import { museResponseIdentity } from "./model-route.js";

/** API reference metadata, not entitlement or an observed physical model. */
export function museApiReference(pickerId: string) {
  const { responseModel } = museResponseIdentity(pickerId);
  return responseModel ? getBuiltinModels("meta").find(model => model.id === responseModel) : undefined;
}
const keys = ["input", "output", "cacheRead", "cacheWrite"] as const;
export const UNKNOWN_RATES = { input: null, output: null, cacheRead: null, cacheWrite: null } as const;
export const NO_PRICE_TABLE = "unknown:no-applicable-price-table;not-subscription-billing";
export const NO_USAGE = "unknown:no-usable-native-usage;not-subscription-billing";
export const USAGE_BASIS = "msp:session/tokenUsage";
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

/** Analyze one distinct MSP usage record. The caller owns deduplication by
 * native request identity. Never withholds available counters behind version,
 * reconciliation or presence checks; unknown stays null with reason. */
export function museRequestUsage(pickerId: string | null, p: any, requestId: string | null = null) {
  const u = p?.usage;
  const native: MuseNativeRecord = {
    inputTokens: counter(u?.inputTokens), outputTokens: counter(u?.outputTokens),
    cacheReadTokens: counter(u?.cacheReadTokens), cacheWriteTokens: counter(u?.cacheWriteTokens),
    cachedTokens: counter(u?.cachedTokens), reasoningTokens: counter(u?.reasoningTokens),
    totalTokens: counter(p?.totalTokens), promptTokens: counter(p?.promptTokens),
    requestId: typeof requestId === "string" ? requestId : null,
  };
  const { tokens, issues } = deriveTokens(native);
  const empty = native.inputTokens === null && native.outputTokens === null &&
    native.cacheReadTokens === null && native.cacheWriteTokens === null &&
    native.cachedTokens === null && native.reasoningTokens === null;
  const table = pickerId ? museApiReference(pickerId) : undefined;
  let recordCost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } | null = null;
  let recordCostBasis: string;
  if (!table?.cost) recordCostBasis = NO_PRICE_TABLE;
  else if (keys.every(key => tokens[key] === null)) recordCostBasis = NO_USAGE;
  else {
    const estimate = calculateCost(table, {
      input: tokens.input ?? 0, output: tokens.output ?? 0,
      cacheRead: tokens.cacheRead ?? 0, cacheWrite: tokens.cacheWrite ?? 0,
      totalTokens: native.totalTokens ?? 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
    recordCost = {
      input: estimate.input, output: estimate.output, cacheRead: estimate.cacheRead,
      cacheWrite: estimate.cacheWrite, total: estimate.total,
    };
    recordCostBasis = `derived:Pi-meta:${table.id};not-subscription-billing`;
    if (keys.some(key => tokens[key] === null))
      issues.push("partial counters; per-record estimate understates true spend");
  }
  if (!empty && native.inputTokens !== null && tokens.input === null && !issues.some(i => i.includes("inputTokens"))) {
    // Derive already explains input nulls when inputTokens present; this guards
    // future derivation gaps without inventing a correlation.
    issues.push("input not attributable from observed counters");
  }
  return { native, tokens, recordCost, recordCostBasis, issues, empty };
}

type Cumulative = {
  input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null;
  reasoning: number | null; contextTokens: number | null; totalTokens: number | null;
};

/** Sum one counter across non-empty records only when every such record has
 * it known; otherwise null (unknown total, never zero-guessed). Empty
 * records (no spend counters) carry no spend and do not taint totals, but
 * are counted in reconciliation. */
function sumKnown(values: Array<{ value: number | null; empty: boolean }>): number | null {
  const relevant = values.filter(v => !v.empty);
  if (!relevant.length) return null;
  if (relevant.some(v => v.value === null)) return null;
  return relevant.reduce((sum, v) => sum + (v.value as number), 0);
}

/** Initial normalized usage for a new assistant message. Unknown stays null
 * with reason, never zero; Pi compaction reads totalTokens 0 until the first
 * occupancy observation arrives via applyTetherUsage. */
export function initMuseUsage(output: any) {
  if (!Array.isArray(output.nativeUsage)) output.nativeUsage = [];
  applyTetherUsage(output, {
    basis: USAGE_BASIS, versionVerified: null, reason: "transport usage not observed",
    cost: { ...UNKNOWN_RATES, total: null, basis: "unavailable" },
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
} = {}) {
  if (!Array.isArray(output.nativeUsage)) output.nativeUsage = [];
  const requestId = opts.requestId ?? p?.sourceRange?.last?.id ?? p?.viewCursor ?? null;
  const rec = museRequestUsage(output.model, p, typeof requestId === "string" ? requestId : null);
  output.nativeUsage.push(rec.native);
  const records: MuseNativeRecord[] = output.nativeUsage;

  // Recompute cumulative deterministically from all observed records so a
  // later partial never silently keeps an earlier complete total.
  const derived = records.map(native => {
    const { tokens, issues } = deriveTokens(native);
    const empty = native.inputTokens === null && native.outputTokens === null &&
      native.cacheReadTokens === null && native.cacheWriteTokens === null &&
      native.cachedTokens === null && native.reasoningTokens === null;
    return { native, tokens, issues, empty };
  });
  const nonEmpty = derived.filter(d => !d.empty);
  const cumulative: Cumulative = {
    input: sumKnown(derived.map(d => ({ value: d.tokens.input, empty: d.empty }))),
    output: sumKnown(derived.map(d => ({ value: d.tokens.output, empty: d.empty }))),
    cacheRead: sumKnown(derived.map(d => ({ value: d.tokens.cacheRead, empty: d.empty }))),
    cacheWrite: sumKnown(derived.map(d => ({ value: d.tokens.cacheWrite, empty: d.empty }))),
    reasoning: sumKnown(derived.map(d => ({ value: d.native.reasoningTokens, empty: d.empty }))),
    contextTokens: null, totalTokens: null,
  };
  for (const { native } of derived) {
    if (native.totalTokens !== null) cumulative.contextTokens = native.totalTokens;
  }
  if (cumulative.input !== null && cumulative.output !== null &&
    cumulative.cacheRead !== null && cumulative.cacheWrite !== null) {
    cumulative.totalTokens = cumulative.input + cumulative.output + cumulative.cacheRead + cumulative.cacheWrite;
  }

  // Cost: sum per-record estimates (preserving tier boundaries) only when
  // every non-empty record is fully known; otherwise unknown total.
  const table = output.model ? museApiReference(output.model) : undefined;
  let cost: NonNullable<TetherUsageInput["cost"]>;
  const perRecordCosts: Array<number | null> = [];
  let costKnown = Boolean(table?.cost) && nonEmpty.length > 0;
  if (costKnown) {
    const sums = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    for (const d of derived) {
      if (d.empty) continue;
      if (keys.some(key => d.tokens[key] === null)) { costKnown = false; break; }
      const estimate = calculateCost(table!, {
        input: d.tokens.input as number, output: d.tokens.output as number,
        cacheRead: d.tokens.cacheRead as number, cacheWrite: d.tokens.cacheWrite as number,
        totalTokens: d.native.totalTokens ?? 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      });
      perRecordCosts.push(estimate.total);
      sums.input += estimate.input; sums.output += estimate.output;
      sums.cacheRead += estimate.cacheRead; sums.cacheWrite += estimate.cacheWrite;
      sums.total += estimate.total;
    }
    cost = costKnown
      ? { ...sums, basis: "list-price-estimate" }
      : { ...UNKNOWN_RATES, total: null, basis: "unavailable" };
  } else {
    for (const _record of derived) perRecordCosts.push(null);
    cost = { ...UNKNOWN_RATES, total: null, basis: "unavailable" };
  }

  // Reason: join distinct record issues plus cumulative-level explanations.
  // Never empty when any counter is null; null only when all seven counters
  // are known and the transport build is verified or untracked.
  const reasons: string[] = [];
  const pushReason = (r: string) => { if (r && !reasons.includes(r)) reasons.push(r); };
  if (!nonEmpty.length) pushReason(table?.cost ? NO_USAGE : NO_PRICE_TABLE);
  else if (!table?.cost) pushReason(NO_PRICE_TABLE);
  else if (derived.every(d => d.empty || keys.every(k => d.tokens[k] === null)))
    pushReason(NO_USAGE);
  for (const d of derived) for (const issue of d.issues) pushReason(issue);
  for (const key of keys) {
    if (cumulative[key] === null && nonEmpty.some(d => (d.tokens as any)[key] === null)) {
      // At least one spend record lacks this counter; total is unknown.
      // Suppress only when a record issue already names this counter.
      const named = key === "input" ? "input" : key === "output" ? "output" : "cache";
      if (!reasons.some(r => r.includes(named))) {
        pushReason(`${key} not reported in every native request; total unknown`);
      }
    }
  }
  if (cumulative.reasoning === null) {
    if (nonEmpty.length && nonEmpty.every(d => d.native.reasoningTokens === null))
      pushReason("reasoning not reported separately");
    else if (nonEmpty.some(d => d.native.reasoningTokens === null))
      pushReason("reasoning missing in some native requests; total unknown");
  }
  if (cumulative.contextTokens === null && nonEmpty.length)
    pushReason("context occupancy (totalTokens) not reported");
  const versionVerified = opts.versionVerified ?? null;
  if (versionVerified === false) pushReason("transport version not verified");
  // Core adds its own generic fallback when reason is null and any counter
  // is null; pass explicit null only when everything is known.
  const allKnown = cumulative.input !== null && cumulative.output !== null &&
    cumulative.cacheRead !== null && cumulative.cacheWrite !== null &&
    cumulative.reasoning !== null && cumulative.contextTokens !== null &&
    cumulative.totalTokens !== null;
  const reason = reasons.length ? reasons.join("; ") : null;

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
    lastOccupancy: cumulative.contextTokens,
    spendTotal: cumulative.totalTokens,
    perRecordCostTotals: perRecordCosts,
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
  if (!costKnown && nonEmpty.length && table?.cost)
    reconciliation.costNote = "cumulative list-price total unknown; per-record partials preserved";
  else if (!table?.cost && nonEmpty.length)
    reconciliation.costNote = NO_PRICE_TABLE;

  applyTetherUsage(output, {
    input: cumulative.input, output: cumulative.output,
    cacheRead: cumulative.cacheRead, cacheWrite: cumulative.cacheWrite,
    reasoning: cumulative.reasoning,
    contextTokens: cumulative.contextTokens, totalTokens: cumulative.totalTokens,
    basis: USAGE_BASIS, versionVerified, reason: allKnown && !reasons.length ? null : reason,
    reconciliation, cost,
  });
  output.nativeCumulativeCost = finite(p?.cumulative?.cost?.usd)
    ? { usd: p.cumulative.cost.usd, partial: p.cumulative.cost.partial === true, source: "native:server-estimate;cumulative;not-added" }
    : output.nativeCumulativeCost ?? null;
}
