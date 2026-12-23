import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, readFile, lstat, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MspError } from "@muse-code/sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isProviderFact, queryAllowance, type AllowanceBinding } from "pi-tether-core/allowance";
import { createMuseAllowance, dedicatedMuseRefresh, readMuseCliAllowance } from "../src/muse-allowance.js";
import { MUSE_PROVIDER, museRetryFact } from "../src/provider-facts.js";

const filesystem = vi.hoisted(() => ({ canonical: new Map<string, string>(), identity: new Map<string, string>() }));
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual,
    realpath: vi.fn((path: string) => actual.realpath(filesystem.canonical.get(path) ?? path)),
    stat: (path: string, options: { bigint: true }) => actual.stat(filesystem.identity.get(path) ?? path, options),
  };
});
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock("node:os", async importOriginal => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, userInfo: () => ({ homedir: passwdHome }) };
});

let scratch: string, passwdHome: string;
beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), "muse-test-allowance-")));
  passwdHome = join(scratch, "passwd-home");
  vi.stubEnv("HOME", join(scratch, "env-home"));
  vi.stubEnv("XDG_CONFIG_HOME", undefined);
  vi.stubEnv("PI_MUSE_TETHER_STRICT_VERSION", undefined);
  vi.clearAllMocks();
});
afterEach(async () => {
  filesystem.canonical.clear();
  filesystem.identity.clear();
  vi.mocked(spawn).mockReset();
  vi.unstubAllEnvs();
  await rm(scratch, { recursive: true, force: true });
});

const signal = () => new AbortController().signal;
function bus() {
  const emitter = new EventEmitter();
  return { events: {
    emit(key: string, value: unknown) { emitter.emit(key, value); },
    on(key: string, handler: (data: unknown) => void) { emitter.on(key, handler); return () => { emitter.off(key, handler); }; },
  } };
}
async function directory() {
  const root = await mkdtemp(join(scratch, "config-fixture-"));
  const config = join(root, "config"), muse = join(config, "muse");
  await mkdir(muse, { recursive: true, mode: 0o700 });
  return { root, config, muse, auth: join(muse, "auth.json") };
}
const target = { provider: MUSE_PROVIDER };
const verified: AllowanceBinding = { generation:"fixture", lane:{selector:null, scopeRef:"scoped", binding:"verified", bindingBasis:"same-session"} };

it("does not run CLI on registration, push or a cache-only query; coalesces one explicit same-home mint", async () => {
  const d = await directory();
  await writeFile(d.auth, "fixture-original", { mode: 0o600 });
  const executable = join(d.root, "muse-bin-1.5.0-R11039.1"), count = join(d.root, "calls");
  await writeFile(executable, `#!/bin/sh
set -eu
if read unused; then exit 9; fi
test "$MUSE_NO_AUTO_UPDATE" = 1
test "$XDG_CONFIG_HOME" = '${d.config}'
case "$*" in
--version) printf '%s\\n' 'Muse Code 1.5.0 (1.5.0-R11039.1)' ;;
'usage --json')
  printf '%s\\n' mint >> '${count}'
  umask 077
  printf '%s\\n' fixture-renewed > "$XDG_CONFIG_HOME/muse/.auth.json.tmp"
  mv "$XDG_CONFIG_HOME/muse/.auth.json.tmp" "$XDG_CONFIG_HOME/muse/auth.json"
  printf '%s\\n' '{"schemaVersion":1,"allowance":{"asOfMs":4000,"source":"mint","tier":"not-projectable","window":{"usedPercent":0,"resetsAtMs":9000}}}' ;;
*) exit 7 ;;
esac
`, { mode: 0o700 });
  const pi = bus();
  const { reader, observePush } = createMuseAllowance(pi, { live: () => true, config: () => `${d.config}/.`, binary: () => executable });
  try {
    observePush({ observedAtMs: 2000, window: {usedPercent: 100}, tier: "not-projectable" });
    const cached = await queryAllowance(pi, { targets: [target] });
    expect(cached.results[0].sources[0].observation).toMatchObject({sourceKind:"pushed", lane:{binding:"unverified"}});
    await expect(readFile(count)).rejects.toHaveProperty("code", "ENOENT");
    const [a, b] = await Promise.all([reader.read(target, true), reader.read(target, true)]);
    expect(a.lastAttempt?.outcome).toBe("ok");
    expect(b.lastAttempt?.outcome).toBe("ok");
    const read = a.sources.find(source => source.observation.sourceKind === "refreshed")!.observation;
    expect(read).toMatchObject({ method: "cli-read", sourceScope:"muse-cli-1.5.0-R11039.1", clock:{observedAt:4000},
      windows:{rows:[{ usedPercent:0, durationMins:null, remainingPercent:null }]}, lane:{binding:"unverified"} });
    expect(JSON.stringify(a)).not.toContain("not-projectable");
    expect(await readFile(count, "utf8")).toBe("mint\n");
    expect(await readFile(d.auth, "utf8")).toBe("fixture-renewed\n");
    // An unexplained replacement (not this mint) retires the old generation.
    await writeFile(join(d.muse,"new-auth"),"different-fixture",{mode:0o600});
    await rename(join(d.muse,"new-auth"),d.auth);
    expect((await reader.read(target)).sources).toEqual([]);
  } finally { reader.dispose(); }
});

it("refuses an unsafe auth link and keeps a pushed figure readable with unavailable refresh", async () => {
  const d = await directory();
  await symlink(join(d.root,"not-the-config-auth"), d.auth);
  const cli = vi.fn();
  const { reader, observePush } = createMuseAllowance(bus(), { live:()=>true, config:()=>d.config, binary:()=>"/never-spawned", cli });
  try {
    observePush({ observedAtMs: 3000, weekly: {usedPercent: 82} });
    const result = await reader.read(target,true);
    expect(result.lastAttempt).toMatchObject({outcome:"unavailable", reason:"reader_cannot_isolate_lane"});
    expect(result.sources[0].observation).toMatchObject({sourceKind:"pushed",lane:{binding:"unverified"}});
    expect(cli).not.toHaveBeenCalled();
  } finally { reader.dispose(); }
});

it("refuses an auth symlink before requesting a dedicated RPC refresh", async () => {
  const d = await directory(), other = join(d.root,"other-auth");
  await writeFile(other,"other-fixture",{mode:0o600});
  await symlink(other,d.auth);
  const request = vi.fn();
  const refresh = dedicatedMuseRefresh({request},d.config,true,()=>true);
  expect(await refresh(verified,signal())).toMatchObject({outcome:"unavailable", reason:"reader_cannot_isolate_lane"});
  expect(request).not.toHaveBeenCalled();
  expect((await lstat(d.auth)).isSymbolicLink()).toBe(true);
  expect(await readFile(other,"utf8")).toBe("other-fixture");
});

it.each(["config", "muse directory"] as const)("both readers refuse a linked %s on disk", async kind => {
  const d = await directory();
  await writeFile(d.auth,"fixture",{mode:0o600});
  const wrapper = join(d.root,"wrapper");
  const link = kind === "config" ? wrapper : join(wrapper,"muse");
  if (kind === "muse directory") await mkdir(wrapper,{mode:0o700});
  await symlink(kind === "config" ? d.config : d.muse,link);
  expect(await realpath(link)).toBe(kind === "config" ? d.config : d.muse);
  const request = vi.fn();
  const refusal = { outcome:"unavailable", reason:"reader_cannot_isolate_lane" };
  expect(await readMuseCliAllowance(verified,join(d.root,"unused-client"),wrapper,signal())).toMatchObject(refusal);
  expect(await dedicatedMuseRefresh({request},wrapper,true,()=>true)(verified,signal())).toMatchObject(refusal);
  expect(spawn).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  expect((await lstat(link)).isSymbolicLink()).toBe(true);
  expect(await readFile(d.auth,"utf8")).toBe("fixture");
});

it("both readers check the raw config and refuse when its canonical path differs", async () => {
  const d = await directory(), other = await directory();
  await writeFile(d.auth,"fixture",{mode:0o600});
  const raw = `${d.config}/.`;
  filesystem.canonical.set(raw, other.config);
  vi.mocked(spawn).mockImplementation(() => { throw new Error("fixture must not spawn"); });
  const request = vi.fn();
  const refusal = { outcome:"unavailable", reason:"reader_cannot_isolate_lane" };
  expect(await readMuseCliAllowance(verified,join(d.root,"unused-client"),raw,signal())).toMatchObject(refusal);
  expect(await dedicatedMuseRefresh({request},raw,true,()=>true)(verified,signal())).toMatchObject(refusal);
  expect(vi.mocked(realpath).mock.calls.filter(([path]) => path === raw)).toHaveLength(2);
  expect(spawn).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it("reports logged_out without probing the executable when auth is absent", async () => {
  const d = await directory(), binary = join(d.root,"unused-client");
  const refusal = { outcome:"unavailable", reason:"logged_out" };
  expect(await readMuseCliAllowance(verified,binary,d.config,signal())).toMatchObject(refusal);
  const emptyConfig = join(d.root,"empty-config");
  await mkdir(emptyConfig,{mode:0o700});
  expect(await readMuseCliAllowance(verified,binary,emptyConfig,signal())).toMatchObject(refusal);
  const cli = vi.fn();
  const { reader } = createMuseAllowance(bus(), { live:()=>true, config:()=>d.config, binary:()=>binary, cli });
  try { expect((await reader.read(target,true)).lastAttempt).toMatchObject(refusal); }
  finally { reader.dispose(); }
  const request = vi.fn();
  expect(await dedicatedMuseRefresh({request},d.config,true,()=>true)(verified,signal())).toMatchObject(refusal);
  expect(spawn).not.toHaveBeenCalled();
  expect(cli).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it("strict version policy stops an allowance read after probing the client version", async () => {
  const d = await directory(), binary = join(d.root,"fake-client");
  await writeFile(d.auth,"fixture",{mode:0o600});
  await writeFile(binary, `#!/bin/sh
if read unused; then exit 9; fi
[ "$*" = '--version' ] || exit 7
printf '%s\\n' 'Muse Code 1.5.1 (1.5.1-R11278.1)'
`, {mode:0o700});
  vi.stubEnv("PI_MUSE_TETHER_STRICT_VERSION", "1");
  expect(await readMuseCliAllowance(verified,binary,d.config,signal())).toMatchObject({outcome:"unavailable",reason:"read_failed"});
  expect(spawn).toHaveBeenCalledExactlyOnceWith(binary,["--version"],expect.anything());
});

it.each(["default home", "XDG override", "aliased XDG override"] as const)(
  "does not let the dedicated RPC path mint against ordinary auth: %s", async ordinary => {
    const d = await directory();
    const config = ordinary === "default home" ? join(d.root, ".config") : d.config;
    if (ordinary === "default home") await rename(d.config, config);
    const auth = join(config, "muse/auth.json");
    await writeFile(auth, "ordinary-fixture", {mode:0o600});
    const alias = join(d.root, "ordinary-alias");
    if (ordinary === "aliased XDG override") await symlink(config, alias);
    vi.stubEnv("HOME", d.root);
    vi.stubEnv("XDG_CONFIG_HOME", ordinary === "default home" ? undefined : ordinary === "aliased XDG override" ? alias : config);
    const request = vi.fn();
    const refresh = dedicatedMuseRefresh({request},`${config}/.`,true,()=>true);
    expect(await refresh(verified,signal())).toMatchObject({outcome:"unavailable", reason:"reader_cannot_isolate_lane"});
    expect(request).not.toHaveBeenCalled();
    expect(await readFile(auth,"utf8")).toBe("ordinary-fixture");
  },
);

it.each([
  ["HOME", "muse", "path"],
  ["XDG_CONFIG_HOME", "muse/auth.json", "path"],
  ["passwd home", "muse", "path"],
  ["passwd home", "muse/auth.json", "identity"],
  ["passwd home", ".", "path"],
] as const)("refuses an ordinary %s entry (%s) with matching %s", async (home, child, match) => {
  const d = await directory();
  await writeFile(d.auth,"fixture",{mode:0o600});
  const ordinary = home === "HOME" ? join(process.env.HOME!,".config") :
    home === "passwd home" ? join(passwdHome,".config") : join(scratch,"xdg-config");
  if (home === "XDG_CONFIG_HOME") vi.stubEnv("XDG_CONFIG_HOME", ordinary);
  await mkdir(join(ordinary,"muse"),{recursive:true,mode:0o700});
  await writeFile(join(ordinary,"muse/auth.json"),"ordinary-fixture",{mode:0o600});
  // Model path and inode aliases as filesystem observations, not writes.
  (match === "path" ? filesystem.canonical : filesystem.identity).set(join(ordinary,child),join(d.config,child));
  const request = vi.fn();
  expect(await dedicatedMuseRefresh({request},d.config,true,()=>true)(verified,signal()))
    .toMatchObject({outcome:"unavailable", reason:"reader_cannot_isolate_lane"});
  expect(request).not.toHaveBeenCalled();
});

it("a linked ordinary directory does not block a distinct dedicated directory on disk", async () => {
  const dedicated = await directory(), ordinary = await directory();
  await writeFile(dedicated.auth,"dedicated-fixture",{mode:0o600});
  await writeFile(ordinary.auth,"ordinary-fixture",{mode:0o600});
  const configured = join(scratch,"xdg-config");
  await mkdir(configured,{mode:0o700});
  await symlink(ordinary.muse,join(configured,"muse"));
  vi.stubEnv("XDG_CONFIG_HOME",configured);
  const request = vi.fn().mockResolvedValue({usage:{observedAtMs:2000,window:{usedPercent:4}}});
  const result = await dedicatedMuseRefresh({request},dedicated.config,true,()=>true)(verified,signal());
  expect(result).toMatchObject({method:"rpc-read",sourceKind:"refreshed"});
  expect(request).toHaveBeenCalledExactlyOnceWith("usage/refresh",{});
  expect(await readFile(ordinary.auth,"utf8")).toBe("ordinary-fixture");
});

it("uses only the vendor's exact retryAfterMs and never blindly resends a refused refresh", async () => {
  const d = await directory();
  await writeFile(d.auth,"dedicated-fixture",{mode:0o600});
  let now = 100;
  const request = vi.fn()
    .mockRejectedValueOnce(new MspError({code:-32080,message:"synthetic pacing",data:{kind:"usageRefreshRateLimited",retryAfterMs:17,retryable:true}}))
    .mockRejectedValueOnce(new MspError({code:-32601,message:"synthetic method missing",data:{kind:"methodNotFound",retryable:false}}));
  const refresh = dedicatedMuseRefresh({request},d.config,true,()=>true,()=>now);
  const { reader, observePush } = createMuseAllowance(bus(), {live:()=>true, dedicated:()=>({binding:verified,pull:refresh})});
  try {
    await reader.read(target); // establish accepted dedicated generation
    observePush({observedAtMs:3000,window:{usedPercent:67}});
    const limited = await reader.read(target,true);
    expect(limited.lastAttempt).toMatchObject({reason:"read_throttled"});
    expect(limited.sources[0].observation).toMatchObject({sourceKind:"pushed",uncertainty:expect.arrayContaining(["unverified_binding"])});
    expect(request).toHaveBeenCalledExactlyOnceWith("usage/refresh",{});
    now = 116;
    expect((await reader.read(target,true)).lastAttempt).toMatchObject({reason:"read_throttled"});
    expect(request).toHaveBeenCalledTimes(1);
    now = 117;
    expect((await reader.read(target,true)).lastAttempt).toMatchObject({outcome:"unavailable",reason:"unsupported"});
    expect(request).toHaveBeenCalledTimes(2);
  } finally { reader.dispose(); }
});

// --- On-disk regression layouts from review-117/repro-hunt.mts (layouts 1, 2, 2b, 3, 4) ---
// Real directories, real symlinks and disposable HOME/XDG under the per-test scratch dir.
// No filesystem mock in these layouts: the canonical/identity maps stay empty, so the
// mocked realpath/stat delegate to the actual filesystem.
async function mkdir700(path: string) { await mkdir(path, { recursive: true, mode: 0o700 }); }
async function bytesOf(paths: string[]) { return Promise.all(paths.map(path => readFile(path, "utf8"))); }
function fakeRpcMint(configPath: string) {
  return vi.fn(async () => {
    // String concatenation, as in the fixture script: the OS, not path.join, walks `..`.
    const museDir = `${configPath}/muse`;
    await writeFile(`${museDir}/.auth.json.tmp`, "rpc-minted-new-token", { mode: 0o600 });
    await rename(`${museDir}/.auth.json.tmp`, `${museDir}/auth.json`);
    return { usage: { observedAtMs: 6000, window: { usedPercent: 25 } } };
  });
}
async function fakeCli(root: string) {
  const binary = join(root, "muse-bin-1.5.0-R11039.1"), calls = join(root, "calls.log");
  await writeFile(binary, `#!/bin/sh
set -eu
if read unused; then exit 9; fi
printf '%s\\n' "$*" >> '${calls}'
case "$*" in
--version) printf '%s\\n' 'Muse Code 1.5.0 (1.5.0-R11039.1)' ;;
'usage --json')
  umask 077
  printf '%s\\n' minted-new-token > "$XDG_CONFIG_HOME/muse/.auth.json.tmp"
  mv "$XDG_CONFIG_HOME/muse/.auth.json.tmp" "$XDG_CONFIG_HOME/muse/auth.json"
  printf '%s\\n' '{"schemaVersion":1,"allowance":{"asOfMs":5000,"source":"mint","window":{"usedPercent":12,"resetsAtMs":9000}}}' ;;
*) exit 7 ;;
esac
`, { mode: 0o700 });
  return { binary, calls };
}

it("layout 1 on disk: CLI refuses .. after a symlinked parent and never invokes the fake client", async () => {
  const d = join(scratch, "layout1");
  await mkdir700(join(d, "sub/real_dir"));
  await mkdir700(join(d, "sub/target/muse"));
  await mkdir700(join(d, "target/muse"));
  const globalAuth = join(d, "global-auth"), linkedAuth = join(d, "sub/target/muse/auth.json"), decoyAuth = join(d, "target/muse/auth.json");
  await writeFile(globalAuth, "global-original", { mode: 0o600 });
  await symlink(globalAuth, linkedAuth);
  await writeFile(decoyAuth, "decoy-auth", { mode: 0o600 });
  await symlink(join(d, "sub/real_dir"), join(d, "sym_dir"));
  vi.stubEnv("HOME", join(d, "home"));
  vi.stubEnv("XDG_CONFIG_HOME", join(d, "xdg"));
  const { binary, calls } = await fakeCli(d);
  const files = [globalAuth, decoyAuth], before = await bytesOf(files);
  const result = await readMuseCliAllowance(verified, binary, `${d}/sym_dir/../target`, signal());
  expect(result).toMatchObject({ outcome: "unavailable", reason: "reader_cannot_isolate_lane" });
  expect(spawn).not.toHaveBeenCalled();
  await expect(readFile(calls, "utf8")).rejects.toHaveProperty("code", "ENOENT");
  expect(await bytesOf(files)).toEqual(before);
  expect((await lstat(linkedAuth)).isSymbolicLink()).toBe(true);
  expect(await readFile(linkedAuth, "utf8")).toBe("global-original");
});

it("layout 2 on disk: dedicated refresh refuses .. after a symlinked parent into ordinary HOME/.config and never dispatches", async () => {
  const d = join(scratch, "layout2");
  await mkdir700(join(d, "sub/real_dir"));
  await mkdir700(join(d, "sub/.config/muse"));
  await mkdir700(join(d, ".config/muse"));
  const ordinaryAuth = join(d, "sub/.config/muse/auth.json"), decoyAuth = join(d, ".config/muse/auth.json");
  await writeFile(ordinaryAuth, "ordinary-global-auth", { mode: 0o600 });
  await writeFile(decoyAuth, "decoy-auth", { mode: 0o600 });
  await symlink(join(d, "sub/real_dir"), join(d, "sym_dir"));
  vi.stubEnv("HOME", join(d, "sub"));
  vi.stubEnv("XDG_CONFIG_HOME", undefined);
  const config = `${d}/sym_dir/../.config`, request = fakeRpcMint(config);
  const files = [ordinaryAuth, decoyAuth], before = await bytesOf(files);
  const result = await dedicatedMuseRefresh({ request }, config, true, () => true)(verified, signal());
  expect(result).toMatchObject({ outcome: "unavailable", reason: "reader_cannot_isolate_lane" });
  expect(request).not.toHaveBeenCalled();
  expect(await bytesOf(files)).toEqual(before);
});

it("layout 2b on disk: dedicated refresh refuses .. after a symlinked parent to a symlinked auth.json and never dispatches", async () => {
  const d = join(scratch, "layout2b");
  await mkdir700(join(d, "sub/real_dir"));
  await mkdir700(join(d, "sub/priv/muse"));
  await mkdir700(join(d, "priv/muse"));
  const globalAuth = join(d, "global-auth"), linkedAuth = join(d, "sub/priv/muse/auth.json"), decoyAuth = join(d, "priv/muse/auth.json");
  await writeFile(globalAuth, "global-original", { mode: 0o600 });
  await symlink(globalAuth, linkedAuth);
  await writeFile(decoyAuth, "decoy-auth", { mode: 0o600 });
  await symlink(join(d, "sub/real_dir"), join(d, "sym_dir"));
  vi.stubEnv("HOME", join(d, "empty-home"));
  vi.stubEnv("XDG_CONFIG_HOME", undefined);
  const config = `${d}/sym_dir/../priv`, request = fakeRpcMint(config);
  const files = [globalAuth, decoyAuth], before = await bytesOf(files);
  const result = await dedicatedMuseRefresh({ request }, config, true, () => true)(verified, signal());
  expect(result).toMatchObject({ outcome: "unavailable", reason: "reader_cannot_isolate_lane" });
  expect(request).not.toHaveBeenCalled();
  expect(await bytesOf(files)).toEqual(before);
  expect((await lstat(linkedAuth)).isSymbolicLink()).toBe(true);
  expect(await readFile(linkedAuth, "utf8")).toBe("global-original");
});

it("layout 3 on disk: dedicated refresh refuses when ordinary muse/ is symlinked to the candidate muse/ and never dispatches", async () => {
  const d = join(scratch, "layout3"), ordinary = join(d, "ordinary"), dedicated = join(d, "dedicated");
  await mkdir700(ordinary);
  await mkdir700(join(dedicated, "muse"));
  const auth = join(dedicated, "muse/auth.json");
  await writeFile(auth, "ordinary-via-muse-symlink", { mode: 0o600 });
  await symlink(join(dedicated, "muse"), join(ordinary, "muse"));
  vi.stubEnv("HOME", join(d, "empty-home"));
  vi.stubEnv("XDG_CONFIG_HOME", ordinary);
  const request = fakeRpcMint(dedicated);
  const before = await bytesOf([auth]);
  const result = await dedicatedMuseRefresh({ request }, dedicated, true, () => true)(verified, signal());
  expect(result).toMatchObject({ outcome: "unavailable", reason: "reader_cannot_isolate_lane" });
  expect(request).not.toHaveBeenCalled();
  expect(await bytesOf([auth])).toEqual(before);
  expect(await readFile(join(ordinary, "muse/auth.json"), "utf8")).toBe("ordinary-via-muse-symlink");
});

it("layout 4 on disk: dedicated refresh refuses when ordinary muse/auth.json is symlinked to the candidate auth and never dispatches", async () => {
  const d = join(scratch, "layout4"), ordinary = join(d, "ordinary"), dedicated = join(d, "dedicated");
  await mkdir700(join(ordinary, "muse"));
  await mkdir700(join(dedicated, "muse"));
  const auth = join(dedicated, "muse/auth.json"), linkedAuth = join(ordinary, "muse/auth.json");
  await writeFile(auth, "ordinary-via-auth-symlink", { mode: 0o600 });
  await symlink(auth, linkedAuth);
  vi.stubEnv("HOME", join(d, "empty-home"));
  vi.stubEnv("XDG_CONFIG_HOME", ordinary);
  const request = fakeRpcMint(dedicated);
  const before = await bytesOf([auth]);
  const result = await dedicatedMuseRefresh({ request }, dedicated, true, () => true)(verified, signal());
  expect(result).toMatchObject({ outcome: "unavailable", reason: "reader_cannot_isolate_lane" });
  expect(request).not.toHaveBeenCalled();
  expect(await bytesOf([auth])).toEqual(before);
  expect((await lstat(linkedAuth)).isSymbolicLink()).toBe(true);
  expect(await readFile(linkedAuth, "utf8")).toBe("ordinary-via-auth-symlink");
});

it("layout H2c on disk: dedicated refresh refuses a relative XDG_CONFIG_HOME naming the candidate from cwd and never dispatches", async () => {
  const d = join(scratch, "layout-h2c"), candidate = join(d, "rel/cfg");
  await mkdir700(join(candidate, "muse"));
  const auth = join(candidate, "muse/auth.json");
  await writeFile(auth, "relative-xdg-auth", { mode: 0o600 });
  vi.stubEnv("HOME", join(d, "home"));
  vi.stubEnv("XDG_CONFIG_HOME", "rel/cfg");
  const request = fakeRpcMint(candidate);
  const before = await bytesOf([auth]);
  const originalCwd = process.cwd();
  process.chdir(d);
  try {
    const result = await dedicatedMuseRefresh({ request }, candidate, true, () => true)(verified, signal());
    expect(result).toMatchObject({ outcome: "unavailable", reason: "reader_cannot_isolate_lane" });
  } finally { process.chdir(originalCwd); }
  expect(request).not.toHaveBeenCalled();
  expect(await bytesOf([auth])).toEqual(before);
});

it("layout H2d on disk: dedicated refresh refuses a relative HOME naming the candidate from cwd and never dispatches", async () => {
  const d = join(scratch, "layout-h2d"), candidate = join(d, "rel-home/.config");
  await mkdir700(join(candidate, "muse"));
  const auth = join(candidate, "muse/auth.json");
  await writeFile(auth, "relative-home-auth", { mode: 0o600 });
  vi.stubEnv("HOME", "rel-home");
  vi.stubEnv("XDG_CONFIG_HOME", undefined);
  const request = fakeRpcMint(candidate);
  const before = await bytesOf([auth]);
  const originalCwd = process.cwd();
  process.chdir(d);
  try {
    const result = await dedicatedMuseRefresh({ request }, candidate, true, () => true)(verified, signal());
    expect(result).toMatchObject({ outcome: "unavailable", reason: "reader_cannot_isolate_lane" });
  } finally { process.chdir(originalCwd); }
  expect(request).not.toHaveBeenCalled();
  expect(await bytesOf([auth])).toEqual(before);
});

it("preserves distinct retry layers without retaining vendor prose or inventing attempt counters", () => {
  const turn = museRetryFact("turn/retryScheduled",{attempt:1,nextAttempt:2,retryDelayMs:7,errorKind:"overloaded",reason:"not-projectable"},"chain");
  const model = museRetryFact("turn/modelRetryScheduled",{httpStatus:429},"chain");
  const started = museRetryFact("turn/modelAttemptStarted",{},"chain");
  for (const fact of [turn,model,started]) expect(isProviderFact("pi.provider.retry",fact)).toBe(true);
  expect(turn).toMatchObject({layer:"vendor-turn",failedAttempt:1,nextAttempt:2,delayMs:7,category:"capacity"});
  expect(model).toMatchObject({layer:"vendor-model",failedAttempt:null,nextAttempt:null,delayMs:null,category:"throttle"});
  expect(started).toMatchObject({layer:"vendor-model",phase:"attempt-started",category:"unknown"});
  expect(JSON.stringify(turn)).not.toContain("not-projectable");
});
