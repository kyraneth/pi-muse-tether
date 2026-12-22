const num = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

export function quotaPayload(u: any, source = "native:Muse-usage/changed") {
  return {
    source,
    observedAtMs: num(u?.observedAtMs),
    window: {
      usedPercent: num(u?.window?.usedPercent),
      resetsAtMs: num(u?.window?.resetsAtMs),
      windowDurationMins: num(u?.window?.windowDurationMins),
    },
    weekly: {
      usedPercent: num(u?.weekly?.usedPercent),
      resetsAtMs: num(u?.weekly?.resetsAtMs),
    },
  };
}

/** Full on Muse's reported percent scale is advisory, never a turn refusal. */
export function quotaMeterFull(u: any) {
  const windowPct = num(u?.window?.usedPercent);
  const weeklyPct = num(u?.weekly?.usedPercent);
  return (windowPct !== null && windowPct >= 100) || (weeklyPct !== null && weeklyPct >= 100);
}

/** Compact footer line; accepted observations are recorded separately. */
export function quotaStatusLine(p: ReturnType<typeof quotaPayload>) {
  const pct = (v: number | null) => v === null ? "?" : `${Math.round(v)}%`;
  const at = (ms: number | null) => ms === null ? "" :
    ` (resets ${new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })})`;
  const mins = p.window.windowDurationMins;
  const span = mins === null ? "window" : mins % 60 === 0 ? `${mins / 60}h` : `${mins}m`;
  const warning = quotaMeterFull(p) ? " · reported full; Muse decides admission" : "";
  return `Muse ${span} ${pct(p.window.usedPercent)}${at(p.window.resetsAtMs)} · week ${pct(p.weekly.usedPercent)}${warning}`;
}

export function hasQuotaData(u: any): boolean {
  const p = quotaPayload(u);
  return Object.values(p.window).some(n => n !== null) || Object.values(p.weekly).some(n => n !== null);
}

let listener: ((p: ReturnType<typeof quotaPayload>) => void) | undefined;
let lastIdentity: string | undefined;
export function setQuotaListener(fn: typeof listener) {
  lastIdentity = undefined;
  listener = fn;
}
export function publishQuota(u: any) {
  try {
    const payload = quotaPayload(u);
    const { observedAtMs: _, ...state } = payload;
    const identity = JSON.stringify(state);
    if (identity === lastIdentity) return;
    lastIdentity = identity;
    listener?.(payload);
  } catch {
    /* status cannot break requests */
  }
}
