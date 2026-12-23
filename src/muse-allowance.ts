import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { lstat, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { MspError, type Connection } from "@muse-code/sdk";
import {
  createAllowanceReader, type AllowanceBinding, type AllowanceReaderHost, type AllowanceRequestBridge,
  type AllowancePull, type AllowancePullFailure, type Meter, type Quota, type ReasonCode,
} from "pi-tether-core/allowance";
import { assertQualifiedVersions, QUALIFIED_SDK } from "./cli-version.js";
import { resolveMuseBinary } from "./qualification-records.js";
import { createVendorRoot } from "./settings.js";
import { MUSE_PROVIDER } from "./provider-facts.js";

const newUnbound = (): AllowanceBinding => ({generation: randomUUID(), lane: {
  selector: null, scopeRef: null, binding: "unverified", bindingBasis: "none",
}});
const number = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
const integer = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
const object = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const unavailable = (reason: ReasonCode): AllowancePullFailure => ({ at: Date.now(), outcome: "unavailable", reason });

function meter(key: string, value: unknown): Meter | undefined {
  const row = object(value);
  if (!row) return;
  const resetsAt = integer(row.resetsAtMs), usedPercent = number(row.usedPercent);
  const durationMins = number(row.windowDurationMins);
  if (resetsAt === null && usedPercent === null && durationMins === null) return;
  return { key, pool: null, kind: "rolling", models: null, surface: null, applicability: "unknown",
    durationMins, resetsAt, resetSource: resetsAt !== null ? "vendor-absolute" : "none", anchor: null,
    usedPercent, usedCount: null, remainingPercent: null, remainingCount: null, limit: null,
    unit: "percent", severity: "unknown" };
}

function observation(binding: AllowanceBinding, usage: unknown, method: Quota["method"], sourceKind: Quota["sourceKind"], sourceScope: string, stamp: unknown): Quota | undefined {
  const raw = object(usage);
  if (!raw) return;
  const rows = [meter("window", raw.window), meter("weekly", raw.weekly)].flatMap(row => row ? [row] : []);
  if (!rows.length) return;
  const observedAt = integer(stamp);
  const uncertainty: ReasonCode[] = ["unknown_applicability", "partial_source"];
  if (binding.lane.binding !== "verified") uncertainty.push("unverified_binding");
  if (observedAt === null) uncertainty.push("clock_unknown");
  if (sourceKind === "cached") uncertainty.push("cached_source");
  return { schema: "pi-provider-quota/v1", observationId: randomUUID(), provider: MUSE_PROVIDER,
    lane: binding.lane, receivedAt: Date.now(), method, sourceKind, sourceScope, sequence: null,
    clock: { observedAt, basis: observedAt === null ? "unknown" : "vendor", precision: observedAt === null ? null : "ms" },
    windows: { complete: false, rows }, credits: null, paygEnabled: null, refusalRef: null, uncertainty };
}

const defaultConfig = (home: string) => `${home}/.config`;
const errorCode = (error: unknown) => object(error)?.code;
const lstatIfPresent = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (errorCode(error) === "ENOENT") return undefined;
  throw error;
});

/** All credentials are vendor-owned. A regular, owner-private single-link auth
 * file is the only acceptable mint destination. Check metadata, never bytes. */
async function mintDestination(rawConfig: string, dedicated: boolean) {
  const uid = process.getuid?.();
  if (uid === undefined || !isAbsolute(rawConfig)) return;
  try {
    // Resolve the path as the OS will walk it, before any lexical normalization.
    const config = await realpath(rawConfig);
    if (config !== resolve(rawConfig)) return;
    const muse = join(config, "muse"), auth = join(muse, "auth.json");
    const [dir, child] = await Promise.all([lstat(config, { bigint: true }), lstatIfPresent(muse)]);
    const owner = BigInt(uid);
    if (!dir.isDirectory() || dir.uid !== owner || (dedicated && (dir.mode & 0o077n) !== 0n)) return;
    if (!child) return "logged_out" as const;
    if (!child.isDirectory() || child.uid !== owner || (dedicated && (child.mode & 0o077n) !== 0n) ||
        await realpath(muse) !== muse) return;

    const file = await lstatIfPresent(auth);
    if (!file) return "logged_out" as const;
    if (!file.isFile() || file.uid !== owner || (file.mode & 0o077n) !== 0n || file.nlink !== 1n) return;

    return { config, entries: [[config, dir], [muse, child], [auth, file]] as const,
      rootIdentity: `${dir.dev}:${dir.ino}:${child.dev}:${child.ino}`,
      authIdentity: `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}` };
  } catch { return undefined; }
}

type MintDestination = Exclude<Awaited<ReturnType<typeof mintDestination>>, string | undefined>;

async function overlapsOrdinaryConfig(destination: MintDestination) {
  try {
    const roots = new Set([defaultConfig(homedir()), process.env.XDG_CONFIG_HOME, defaultConfig(userInfo().homedir)]);
    for (const root of roots) {
      if (!root) continue;
      if (!isAbsolute(root)) return true;
      // Preserve the OS's lookup of every ordinary path too, including links.
      for (const path of [root, `${root}/muse`, `${root}/muse/auth.json`]) {
        if (destination.entries.some(([candidate]) => candidate === resolve(path))) return true;
        let canonical: string;
        try { canonical = await realpath(path); }
        catch (error) {
          if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") continue;
          throw error;
        }
        if (destination.entries.some(([candidate]) => candidate === canonical)) return true;
        const { dev, ino } = await stat(canonical, { bigint: true });
        if (destination.entries.some(([, entry]) => entry.dev === dev && entry.ino === ino)) return true;
      }
    }
    return false;
  } catch { return true; }
}

function cliUsage(binary: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  return new Promise<{code: number | null; stdout: string; stderr: string}>((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(binary, args, { cwd, env, signal, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", failure: unknown;
    child.stdout.setEncoding("utf8").on("data", data => { stdout += data; });
    child.stderr.setEncoding("utf8").on("data", data => { stderr += data; });
    child.once("error", error => { failure = error; });
    child.once("close", code => failure ? reject(failure) : resolve({ code, stdout, stderr }));
  });
}

/** Same-home CLI is an explicit vendor mint, not a local file reader. A known
 * profile override is not equivalent to the host's default config lane. */
export async function readMuseCliAllowance(binding: AllowanceBinding, binary: string, config: string, signal: AbortSignal): Promise<AllowancePull> {
  const destination = await mintDestination(config, false);
  if (!destination || destination === "logged_out") return unavailable(destination ?? "reader_cannot_isolate_lane");
  const root = await createVendorRoot("pi-muse-allowance-");
  try {
    const env = { PATH: process.env.PATH, HOME: homedir(), TMPDIR: tmpdir(),
      XDG_CONFIG_HOME: destination.config, XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"),
      XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: root, MUSE_NO_AUTO_UPDATE: "1" };
    signal.throwIfAborted();
    const version = await cliUsage(binary, ["--version"], root, env, signal);
    if (version.code !== 0) return unavailable("read_failed");
    const { client } = assertQualifiedVersions(version.stdout, QUALIFIED_SDK);
    const fullBuild = /\((\d+\.\d+\.\d+-R[\d.]+)\)/.exec(version.stdout)?.[1];
    let executable = binary;
    if (binary.endsWith("/muse")) {
      if (!fullBuild) return unavailable("unverified_build");
      // Do not let a launcher selector race attach a mint to the wrong build.
      executable = join(dirname(binary), `muse-bin-${fullBuild}`);
      const exact = await cliUsage(executable, ["--version"], root, env, signal);
      if (exact.code !== 0 || exact.stdout.trim() !== version.stdout.trim()) return unavailable("unverified_build");
    }
    const current = await mintDestination(config, false);
    if (current === "logged_out") return unavailable("logged_out");
    if (current?.rootIdentity !== destination.rootIdentity) return unavailable("superseded");
    const result = await cliUsage(executable, ["usage", "--json"], root, env, signal);
    if (result.code !== 0) {
      if (/\bnot logged in\b/i.test(result.stderr)) return unavailable("logged_out");
      return unavailable("read_failed");
    }
    let response: Record<string, unknown> | undefined;
    try { response = object(JSON.parse(result.stdout)); }
    catch { return unavailable("invalid_field"); }
    if (response?.schemaVersion !== 1) return unavailable("unsupported");
    const usage = object(response.allowance);
    const quota = observation(binding, usage, "cli-read", usage?.source === "mint" ? "refreshed" : "unknown",
      `muse-cli-${fullBuild ?? client}`, usage?.asOfMs);
    return quota ?? unavailable("source_unavailable");
  } catch {
    return signal.aborted ? { at: Date.now(), outcome: "cancelled", reason: "cancelled" } : unavailable("read_failed");
  } finally { await rm(root, { recursive: true, force: true }).catch(() => undefined); }
}

/** Call only with the exact config actually used by the retained MSP host.
 * Never run this refresh on the current legacy private host: the vendor's tmp
 * + rename would replace its auth.json link, silently forking the credential
 * rather than renewing the global file (Phase 1 mint trace + symlink fixture).
 * Dedicated serving is not activated by this boundary. */
export function dedicatedMuseRefresh(connection: Pick<Connection, "request">, config: string, experimental: boolean,
    active: () => boolean, now = () => performance.now()) {
  let eligibleAt: number | undefined;
  return async (binding: AllowanceBinding, signal: AbortSignal): Promise<AllowancePull> => {
    if (!active() || binding.lane.binding !== "verified") return unavailable("reader_cannot_isolate_lane");
    const destination = await mintDestination(config, true);
    if (!destination || destination === "logged_out") return unavailable(destination ?? "reader_cannot_isolate_lane");
    if (await overlapsOrdinaryConfig(destination)) return unavailable("reader_cannot_isolate_lane");
    if (!experimental) return unavailable("unsupported");
    if (signal.aborted) return {at: Date.now(), outcome: "cancelled", reason: "cancelled"};
    if (!active()) return unavailable("superseded");
    if (eligibleAt !== undefined && now() < eligibleAt) return unavailable("read_throttled");
    try {
      const result = await connection.request("usage/refresh", {});
      if (signal.aborted) return {at: Date.now(), outcome: "cancelled", reason: "cancelled"};
      const usage = object(result.usage);
      return observation(binding, usage, "rpc-read", "refreshed", "muse-msp-usage-refresh", usage?.observedAtMs) ?? unavailable("source_unavailable");
    } catch (error) {
      if (error instanceof MspError) {
        if (error.code === -32601) return unavailable("unsupported");
        if (error.code === -32080) {
          // Vendor MSP 1.5 experimental schema, ADR 32563 D6: retryAfterMs
          // is the remaining per-host pacing. No local interval or auto-retry.
          const wait = number(error.data.retryAfterMs);
          if (wait !== null) eligibleAt = now() + wait;
          return unavailable("read_throttled");
        }
        if (error.code === -32081) return unavailable("source_unavailable");
      }
      return unavailable("read_failed");
    }
  };
}

export function createMuseAllowance(pi: AllowanceReaderHost, options: {
  cli?: typeof readMuseCliAllowance;
  live?: () => boolean;
  config?: () => string;
  binary?: () => string;
  /** Only a separately qualified owner may offer an already bound dedicated
   * host. Production supplies no such offer and never creates one on demand. */
  dedicated?: () => { binding: AllowanceBinding; pull: (binding: AllowanceBinding, signal: AbortSignal) => Promise<AllowancePull> } | undefined;
} = {}) {
  let fallback = newUnbound();
  let fallbackReason: ReasonCode = "reader_cannot_isolate_lane";
  const configHome = options.config ?? (() => process.env.XDG_CONFIG_HOME || defaultConfig(homedir()));
  const live = options.live ?? (() => process.env.PI_MUSE_TETHER_LIVE === "1");
  const cli = options.cli ?? readMuseCliAllowance;
  let resolved: { config: string; binary: string; identity: string; authIdentity: string; binding: AllowanceBinding } | undefined;
  const retire = (reason: ReasonCode = "reader_cannot_isolate_lane") => {
    if (resolved) fallback = newUnbound();
    resolved = undefined;
    fallbackReason = reason;
    return fallback;
  };
  const reader = createAllowanceReader(pi, {
    provider: MUSE_PROVIDER,
    selectors: () => [null],
    async resolve() {
      if (!live() || Object.keys(process.env).some(name => /^MUSE_(?:PROFILE|CONFIG|HOME)(?:_|$)/.test(name))) return retire();
      const dedicated = options.dedicated?.();
      if (dedicated) return dedicated.binding;
      const config = configHome(), binary = (options.binary ?? resolveMuseBinary)();
      const destination = await mintDestination(config, false);
      if (!destination || destination === "logged_out") return retire(destination);
      const identity = JSON.stringify([binary, destination.config, destination.rootIdentity]);
      if (resolved?.identity === identity && resolved.authIdentity === destination.authIdentity) return resolved.binding;
      // A path cannot identify a login; an unexplained auth metadata change
      // makes earlier figures ineligible, even if the same path was reused.
      const binding = retire();
      resolved = { config, binary, identity, authIdentity: destination.authIdentity, binding };
      return binding;
    },
    async pull(binding, signal) {
      if (!live()) return unavailable("unsupported");
      const dedicated = options.dedicated?.();
      if (dedicated) return binding === dedicated.binding ? dedicated.pull(binding, signal) : unavailable("superseded");
      const selected = resolved;
      if (!selected || binding !== selected.binding)
        return unavailable(binding === fallback ? fallbackReason : "reader_cannot_isolate_lane");
      const result = await cli(binding, selected.binary, selected.config, signal);
      if (!Array.isArray(result) && "sourceKind" in result && result.sourceKind === "refreshed" && resolved === selected) {
        const after = await mintDestination(selected.config, false);
        if (after && after !== "logged_out" && selected.identity === JSON.stringify([selected.binary, after.config, after.rootIdentity])) {
          // The vendor explicitly says this operation minted in this home.
          // Keep this observation readable, but never claim login continuity;
          // the lane remains unverified even while metadata is unchanged.
          selected.authIdentity = after.authIdentity;
        }
      }
      return result;
    },
    compare(previous, next) {
      const a = previous.clock.observedAt, b = next.clock.observedAt;
      if (a === null || b === null || previous.clock.basis !== "vendor" || next.clock.basis !== "vendor") return "unknown";
      return a < b ? "newer" : a > b ? "older" : "unknown";
    },
  });
  return {
    reader,
    observePush(usage: unknown, request?: AllowanceRequestBridge) {
      const quota = observation(fallback, usage, "stream-push", "pushed", "muse-msp-usage-changed", object(usage)?.observedAtMs);
      if (quota) reader.observePush(fallback, quota, request);
    },
  };
}
