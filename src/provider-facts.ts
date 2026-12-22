import { randomUUID } from "node:crypto";
import type { ErrorFact, Lane, Retry } from "pi-tether-core/allowance";

export const MUSE_PROVIDER = "pi-muse-tether";
const number = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
const integer = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;

function retryCategory(kind: unknown, status: number | null): Retry["category"] {
  if (typeof kind === "string") {
    if (/^(quota[-_]?exceeded|plan_usage_limit_exceeded)$/i.test(kind)) return "quota";
    if (/^(rate[-_]?limit(ed)?|throttled)$/i.test(kind)) return "throttle";
    if (/^(overloaded|backpressured|capacity)$/i.test(kind)) return "capacity";
    if (/^timeout$/i.test(kind)) return "timeout";
    if (/^network$/i.test(kind)) return "network";
    if (/^(authRequired|authentication)$/i.test(kind)) return "auth";
    if (/^(permissionDenied|client_attestation_denied)$/i.test(kind)) return "permission";
  }
  return status === 429 ? "throttle" : status === 403 ? "permission" : status === 401 ? "auth" :
    status !== null && status >= 500 && status <= 599 ? "server" : "unknown";
}

const unboundLane: Lane = { selector: null, scopeRef: null, binding: "unverified", bindingBasis: "none" };
export function museRetryFact(method: "turn/retryScheduled" | "turn/modelRetryScheduled" | "turn/modelAttemptStarted", p: Record<string, unknown>, chainRef: string | null): Retry {
  const httpStatus = integer(p.httpStatus), category = retryCategory(p.errorKind, httpStatus);
  return { schema: "pi-provider-retry/v1", observationId: randomUUID(), provider: MUSE_PROVIDER,
    lane: unboundLane, receivedAt: Date.now(), uncertainty: ["unverified_binding", ...(chainRef ? [] : ["missing_identity" as const])],
    layer: method === "turn/retryScheduled" ? "vendor-turn" : "vendor-model", phase: method === "turn/modelAttemptStarted" ? "attempt-started" : "scheduled",
    chainRef, failedAttempt: integer(p.attempt), nextAttempt: integer(p.nextAttempt), maxAttempts: integer(p.maxAttempts),
    delayMs: number(p.retryDelayMs), httpStatus, category, evidenceClass: "typed", confidence: category === "unknown" ? "uncertain" : "confirmed", outcome: null };
}

export function museQuotaRefusal(phase: "submission" | "terminal" | "stream", typed: boolean, status: unknown, resetsAt: unknown): ErrorFact {
  return { schema: "pi-provider-error/v1", observationId: randomUUID(), provider: MUSE_PROVIDER, lane: unboundLane,
    receivedAt: Date.now(), uncertainty: ["unverified_binding"], category: "quota", phase, quota: true,
    httpStatus: integer(status), evidenceClass: typed ? "typed" : "recognized-text", confidence: typed ? "confirmed" : "uncertain",
    windowRef: null, resetsAt: integer(resetsAt), terminalForEpisode: true, applicability: "unknown", model: null };
}
