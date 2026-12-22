import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pi = process.env.CATALOG_ENTRY_PI ?? resolve(here, "../node_modules/.bin/pi");
const provider = "pi-muse-tether";
const current = JSON.parse(await readFile(join(here, "fixtures/provider-catalog-window.json"), "utf8"));
// Actual windows observed on Muse 1.4.28; the wire reply itself is synthetic.
const ember = { ...current.models[0], modelId: "muse-ember-1.1", displayLabel: "Muse Ember 1.1",
  contextLimit: 1_007_997, outputLimit: 128_000, cost: null,
  variants: ["minimal", "low", "medium", "high", "xhigh", "max"], defaultReasoningEffort: "high" };
const wonder = current.models.find((m: any) => m.modelId === "muse-wonder-full-1.0");
const catalogue = (...models: any[]) => ({ ...current, models });
const methods = (wire: any[], name: string) => wire.filter(row => row.method === name);
const find = (rows: any[], id: string) => rows.find(row => row.id === id);

async function box() {
  const out = await mkdtemp(join(tmpdir(), "muse-picker-"));
  const agent = join(out, "agent"), home = join(out, "home"), config = join(out, "config"), cataloguePath = join(out, "catalog.json"), admissionPath = join(out, "admission.json"), calls = join(out, "wire.jsonl");
  await mkdir(agent);
  await mkdir(home);
  await mkdir(join(config, "muse"), { recursive: true });
  await writeFile(join(config, "muse/auth.json"), "synthetic fixture; never read by adapter");
  await writeFile(join(agent, "settings.json"), JSON.stringify({ retry: { enabled: false }, compaction: { enabled: false } }));
  await writeFile(cataloguePath, JSON.stringify(catalogue(ember, wonder)));
  await writeFile(admissionPath, JSON.stringify(catalogue(ember, wonder)));
  await writeFile(calls, "");
  const env = { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: join(agent, "sessions"),
    XDG_CACHE_HOME: join(out, "cache"), XDG_CONFIG_HOME: config, XDG_STATE_HOME: join(out, "state"), XDG_DATA_HOME: join(out, "data"),
    PI_OFFLINE: "1", PI_MUSE_TETHER_LIVE: "1", PI_MUSE_TETHER_SYSTEM_PROMPT: "replace", MUSE_NO_AUTO_UPDATE: "1",
    PI_MUSE_TETHER_PROOF_HOME: out, PI_MUSE_TETHER_QUALIFICATION_HOME: join(out, "qualification"),
    PI_MUSE_TETHER_LEDGER_PATH: join(out, "ledger.jsonl"), PI_MUSE_TETHER_LEDGER_ORIGIN: "test",
    PI_MUSE_TETHER_BINARY: join(here, "fixtures/catalog-discovery.py"), CATALOG_ENTRY_LOGIN: "1",
    CATALOG_ENTRY_FIXTURE: cataloguePath, CATALOG_ENTRY_ADMISSION: admissionPath, CATALOG_ENTRY_CALLS: calls };
  const args = ["--offline", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-approve", "-e", join(here, "catalog-lifecycle-fixture.ts")];
  function start(mode: string[], stdin: "ignore" | "pipe", overrides?: Record<string, string>) {
    const child = spawn(pi, [...args, ...mode], { cwd: out, env: { ...env, ...overrides }, stdio: [stdin, "pipe", "pipe"] });
    let stderr = "";
    child.stderr!.on("data", chunk => { stderr += chunk; });
    const exited = once(child, "close");
    return { child, exited, stderr: () => stderr };
  }
  async function cli(...mode: string[]) {
    const { child, exited, stderr } = start(mode, "ignore");
    let stdout = "";
    child.stdout!.on("data", chunk => { stdout += chunk; });
    const [exit] = await exited;
    return { exit, stdout, stderr: stderr() };
  }
  async function rpc(run: (connection: any) => Promise<void>, modelId = "echo", overrides?: Record<string, string>) {
    const { child, exited, stderr } = start(["--mode", "rpc", "--no-tools", "--model", `${provider}/${modelId}`, "--thinking", modelId === "echo" ? "off" : "high"], "pipe", overrides);
    child.stdin!.on("error", () => {});
    const events = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
    let seq = 0;
    const until = async (predicate: (event: any) => boolean) => {
      for (;;) {
        const line = await events.next();
        if (line.done) throw Error(`Pi RPC closed before the expected event: ${stderr()}`);
        const event = JSON.parse(line.value);
        if (event.type === "response" && !event.success) throw Error(event.error);
        if (event.type === "extension_ui_request" && ["confirm", "select", "input", "editor"].includes(event.method))
          assert.fail(`Unexpected interactive request: ${event.method}`);
        if (predicate(event)) return event;
      }
    };
    const send = async (type: string, value: Record<string, unknown> = {}) => {
      const id = `fixture-${++seq}`;
      child.stdin!.write(JSON.stringify({ type, id, ...value }) + "\n");
      return until(event => event.type === "response" && event.id === id);
    };
    const command = async (mode: string) => {
      // Notifications from a command may precede the RPC acknowledgement.
      child.stdin!.write(JSON.stringify({ type: "prompt", message: `/fixture-catalogue ${mode}` }) + "\n");
      return JSON.parse((await until(event => event.method === "notify" && event.message?.includes('"fixtureCatalogue"'))).message);
    };
    const prompt = async (message: string) => {
      child.stdin!.write(JSON.stringify({ type: "prompt", message }) + "\n");
      return (await until(event => event.type === "agent_end")).messages.at(-1);
    };
    const dispatch = async (id: string) => {
      child.stdin!.write(JSON.stringify({ type: "prompt", message: `/fixture-dispatch ${id}` }) + "\n");
      return JSON.parse((await until(event => event.method === "notify" && event.message?.includes('"fixtureDispatch"'))).message).fixtureDispatch;
    };
    try { await run({ command, prompt, send, dispatch }); }
    finally { child.stdin!.end(); await exited; }
    assert.equal((await exited)[0], 0, stderr());
    return stderr();
  }
  const jsonl = async (path: string) => (await readFile(path, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  return { cli, rpc, out, agent, wire: () => jsonl(calls), journal: jsonl, ledger: () => jsonl(env.PI_MUSE_TETHER_LEDGER_PATH),
    async stageLogin(next: unknown) {
      const gate = join(out, "login-gate"), file = join(out, "after-login.json");
      execFileSync("mkfifo", [gate], { stdio: ["ignore", "pipe", "pipe"] });
      await writeFile(file, JSON.stringify(next));
      return { CATALOG_ENTRY_LOGIN_GATE: gate, CATALOG_ENTRY_LOGIN_NEXT: file };
    },
    discover: (value: any) => writeFile(cataloguePath, JSON.stringify(value)), admit: (value: any) => writeFile(admissionPath, JSON.stringify(value)),
    overlay: (value: any) => writeFile(join(agent, "models.json"), JSON.stringify({ providers: { [provider]: value } })),
    stored: async () => JSON.parse(await readFile(join(agent, "models-store.json"), "utf8")) };
}

const unknown = { input: null, output: null, cacheRead: null, cacheWrite: null, total: null, basis: "unavailable" };
function assertUnknownUsage(cost: unknown) { assert.deepEqual(cost, unknown); }

test("isolated cold CLI spawns no discovery, forced partial persists, cold list and exact print admit the official fixture route", async () => {
  const s = await box();
  const cold = await s.cli("--list-models", provider);
  assert.equal(cold.exit, 0, cold.stderr);
  assert.match(cold.stdout, /\becho\b/);
  assert.doesNotMatch(cold.stdout, /muse-ember-1\.1|not yet discovered/);
  assert.match(cold.stderr, /Muse models not yet discovered/);
  assert.deepEqual(await s.wire(), []);
  await s.rpc(async ({ command }) => {
    const rows = (await command("refresh")).fixtureCatalogue;
    const priced = find(rows, ember.modelId);
    assert.ok(priced, "forced refresh must publish Ember before the cold launch");
    assert.equal(priced.rank, 1);
    assert.equal(priced.contextWindow, ember.contextLimit);
    assert.equal(priced.maxTokens, ember.outputLimit);
    assert.doesNotMatch(priced.name, /pricing unknown/);
    const unpriced = find(rows, wonder.modelId + "-contributor");
    assert.match(unpriced.name, / - Contributor \(pricing unknown\)$/);
    assert.match(unpriced.label, /unverified; live check required/);
    assert.deepEqual(unpriced.cost, { input: null, output: null, cacheRead: null, cacheWrite: null });
  });
  assert.equal(methods(await s.wire(), "model/list").length, 1);
  assert.equal((await s.stored())[provider]?.etag, `pi-tether-catalog:v1:${provider}:unbound`, "Muse continues to store non-keyed provisional rows");
  const list = await s.cli("--list-models", provider);
  assert.equal(list.exit, 0, list.stderr);
  assert.match(list.stdout, /muse-ember-1\.1/);
  assert.equal(methods(await s.wire(), "model/list").length, 1);
  const printed = await s.cli("-p", "--model", `${provider}/${ember.modelId}`, "--thinking", "high", "--no-tools", "Fixture");
  assert.equal(printed.exit, 0, printed.stderr);
  assert.match(printed.stdout, /SYNTHETIC_LIFECYCLE_OK/);
  assert.doesNotMatch(printed.stderr, /custom.model|not yet discovered/i);
  const wire = await s.wire();
  assert.equal(methods(wire, "model/list").filter(row => !row.serving).length, 1);
  assert.ok(wire.findIndex(row => row.method === "model/list" && row.inSession) < wire.findIndex(row => row.method === "turn/start"));
  assert.equal(methods(wire, "turn/start").length, 1);
});

test("empty-store exact headless launch prints the discovery hint before Pi's error and admits zero turns", async () => {
  const s = await box();
  const failed = await s.cli("-p", "--model", `${provider}/${ember.modelId}`, "--models", `${provider}/${ember.modelId}`, "--no-tools", "Fixture must not reach Muse");
  const [first, ...later] = failed.stderr.trim().split("\n");
  assert.equal(failed.exit, 1, failed.stderr);
  assert.equal(failed.stdout, "");
  assert.equal(first, "Muse models not yet discovered: open /model or run /muse-doctor refresh once. If sign-in is needed, run /muse-login.");
  assert.match(later.join("\n"), /not found|not in the current picker catalogue/i);
  assert.deepEqual(await s.wire(), []);
  const ledger = await s.ledger().catch(error => { if (error.code === "ENOENT") return []; throw error; });
  assert.ok(!ledger.some(row => row.type === "turn_admitted"));
});

test("provider-scoped --models alone and a rejected stored entry receive the cold discovery hint", async () => {
  const s = await box();
  // No prompt and closed stdin: Pi may fall back on another provider when a
  // scope matches nothing, but this test never asks that fallback to run.
  const scoped = await s.cli("-p", "--models", `${provider}/${ember.modelId}`, "--no-tools");
  assert.match(scoped.stderr, /Muse models not yet discovered/);
  assert.equal(scoped.stdout, "");

  await writeFile(join(s.agent, "models-store.json"), JSON.stringify({ [provider]: { etag: "rejected-fixture", models: [] } }));
  const rejected = await s.cli("--list-models", provider);
  assert.equal(rejected.exit, 0, rejected.stderr);
  assert.match(rejected.stderr, /Muse models not yet discovered/);
  assert.match(rejected.stdout, /\becho\b/);
  assert.doesNotMatch(rejected.stdout, /not yet discovered/);
  assert.deepEqual(await s.wire(), []);
});

test("owned force retains omissions without UI or on no; checked yes retires with no second vendor query", async () => {
  const s = await box();
  const stderr = await s.rpc(async ({ command }) => {
    await command("refresh");
    await s.discover(catalogue(ember));
    const unattended = await command("refresh");
    assert.equal(unattended.questions.length, 0);
    const unattendedWonder = find(unattended.fixtureCatalogue, wonder.modelId);
    assert.ok(unattendedWonder, "no UI must retain the omitted route");
    assert.match(unattendedWonder.label, /not in latest reply/);
    const declined = await command("no");
    assert.equal(declined.questions.length, 1);
    assert.ok(find(declined.fixtureCatalogue, wonder.modelId));
    const accepted = await command("yes");
    assert.equal(accepted.questions.length, 1);
    assert.ok(!find(accepted.fixtureCatalogue, wonder.modelId));
    assert.ok(accepted.notices.some((line: string) => /Removed from the picker:.*muse-wonder-full/.test(line)));
    assert.equal(methods(await s.wire(), "model/list").length, 4);
  });
  assert.match(stderr, /Kept models not in the latest reply/);
  assert.equal(methods(await s.wire(), "turn/start").length, 0);
});

test("doctor reports Core live-check status for provisional and background-retained rows", async () => {
  const s = await box();
  await s.rpc(async ({ command, dispatch }) => {
    await command("yes");
    await s.discover(catalogue(ember));
    const background = await command("background");
    assert.deepEqual(background.questions, []);
    assert.ok(find(background.fixtureCatalogue, ember.modelId));
    const retained = find(background.fixtureCatalogue, wonder.modelId);
    assert.ok(retained, "background omissions must stay in the picker");
    assert.equal(retained.label, "not in latest reply · unverified; live check required");
    const stored = find((await s.stored())[provider].models, wonder.modelId);
    assert.ok(stored);
    assert.equal(stored.label, "not in latest reply");
    assert.ok(!Object.hasOwn(stored, "liveCheck"), "Core admission status is not a storage field");

    const diagnostic = async () => {
      const notices = (await command("doctor")).notices;
      const body = notices.find((line: string) => line.includes('"catalogue"'));
      assert.ok(body);
      return JSON.parse(body).catalogue.models;
    };
    let rows = await diagnostic();
    assert.equal(find(rows, ember.modelId)?.liveCheck, "provisional");
    assert.equal(find(rows, wonder.modelId)?.liveCheck, "retainedOmission");
    assert.equal(find(rows, wonder.modelId)?.label, retained.label);

    await s.admit(catalogue(ember));
    const refused = await dispatch(wonder.modelId);
    assert.equal(refused.length, 2);
    for (const stream of refused) assert.match(stream.error, /absent from official Muse model\/list/);
    assert.equal(methods(await s.wire(), "turn/start").length, 0);

    await s.discover(catalogue(ember, wonder));
    await command("background");
    rows = await diagnostic();
    assert.equal(find(rows, wonder.modelId)?.liveCheck, "provisional");
    assert.equal(find(rows, wonder.modelId)?.label, "unverified; live check required");
  });
});

test("fake official login replaces rows in the same Pi picker; no plan query, mint or inference", async () => {
  const s = await box();
  await s.rpc(async ({ command }) => {
    await command("refresh");
    await s.discover(catalogue(ember));
    const signedIn = await command("login");
    assert.deepEqual(signedIn.fixtureCatalogue.map((row: any) => row.id), ["echo", ember.modelId]);
    assert.deepEqual(signedIn.publications, ["clear", "write"]);
    assert.ok(signedIn.notices.some((line: string) => line.includes("Available models (provisional): muse-ember-1.1")
      && line.includes("/tether-usage pi-muse-tether refresh") && !line.includes("Synthetic plan")));
  });
  const wire = await s.wire();
  const login = wire.findIndex(row => row.argv?.[0] === "login");
  assert.ok(login >= 0);
  assert.equal(wire.filter(row => row.argv?.[0] === "usage").length, 0, "sign-in must not run the official usage mint");
  assert.equal(wire.slice(login + 1).filter(row => row.method === "model/list").length, 1);
  assert.equal(methods(wire, "turn/start").length, 0);
});

const pickerIds = (view: any) => view.fixtureCatalogue.map((row: any) => row.id);
const beforeLogin = ["echo", ember.modelId, wonder.modelId, `${wonder.modelId}-contributor`];
const doctorCatalogue = (view: any) => JSON.parse(view.notices.find((line: string) => line.includes('"catalogue"'))).catalogue;

test("a background refresh during sign-in keeps the old list until successful sign-in replaces it", async () => {
  const s = await box();
  const login = await s.stageLogin(catalogue(ember));
  await s.rpc(async ({ command }) => {
    await command("refresh");
    const result = await command("login-background");
    assert.deepEqual({ waiting: result.waitingRows, gap: result.gapRows, final: pickerIds(result), publications: result.publications },
      { waiting: beforeLogin, gap: beforeLogin, final: ["echo", ember.modelId], publications: ["clear", "write"] }, result.notices.join("\n"));
    assert.match(result.notices.join("\n"), /Available models \(provisional\): muse-ember-1\.1/);
    assert.doesNotMatch(result.notices.join("\n"), /nothingPending/);
    assert.equal(doctorCatalogue(await command("doctor")).lastLoginReadback.status, "success");
  }, "echo", login);
  assert.deepEqual((await s.stored())[provider].models.map((row: any) => row.id), [ember.modelId]);
  assert.equal(methods(await s.wire(), "model/list").length, 3);
  assert.equal(methods(await s.wire(), "turn/start").length, 0);
});

for (const [caseName, notice] of [["fail", /Muse sign-in could not complete/], ["cancel", /Muse sign-in cancelled/]] as const) {
  test(`${caseName} during the fake sign-in leaves the current catalogue intact`, async () => {
    const s = await box();
    const login = await s.stageLogin(catalogue(ember));
    await s.rpc(async ({ command }) => {
      await command("refresh");
      const result = await command(`login-${caseName}`);
      assert.deepEqual(result.waitingRows, beforeLogin);
      assert.deepEqual(pickerIds(result), beforeLogin);
      assert.deepEqual(result.publications, []);
      assert.match(result.notices.join("\n"), notice);
      assert.deepEqual((await s.stored())[provider].models.map((row: any) => row.id), beforeLogin.slice(1));
      const next = await command("background");
      assert.deepEqual(pickerIds(next), beforeLogin);
      assert.deepEqual(next.publications, [], "no pending clear may carry over to the next refresh");
    }, "echo", login);
    const wire = await s.wire();
    assert.equal(wire.filter(row => row.argv?.[0] === "usage").length, 0);
    assert.equal(methods(wire, "model/list").length, 2);
    assert.equal(methods(wire, "turn/start").length, 0);
  });
}

test("no-live sign-in clears the stored catalogue without a vendor query", async () => {
  const s = await box();
  await s.rpc(async ({ command }) => { await command("refresh"); });
  await s.rpc(async ({ command }) => {
    const result = await command("login");
    assert.deepEqual(pickerIds(result), ["echo"]);
    assert.deepEqual(result.publications, ["clear"]);
    assert.match(result.notices.join("\n"), /Catalogue readback: skipped .*clear: committed.*Live Muse is disabled/);
    assert.equal((await s.stored())[provider], undefined);
  }, "echo", { PI_MUSE_TETHER_LIVE: "0" });
  assert.equal(methods(await s.wire(), "model/list").length, 1);
});

for (const signedOut of [false, true]) test(`sign-in reports nothingPending honestly when a post-login refresh wins (signedOut=${signedOut})`, async () => {
  const s = await box();
  const login = await s.stageLogin(signedOut ? { signedOut: true } : catalogue(ember));
  await s.rpc(async ({ command }) => {
    await command("refresh");
    const result = await command("login-post-refresh");
    assert.deepEqual(result.waitingRows, beforeLogin);
    assert.deepEqual(pickerIds(result), signedOut ? ["echo"] : ["echo", ember.modelId]);
    assert.deepEqual(result.publications, signedOut ? ["clear"] : ["clear", "write"]);
    const notice = result.notices.join("\n");
    assert.match(notice, /skipped \(nothingPending;/);
    if (signedOut) {
      assert.match(notice, /no provisional models are visible/);
      assert.doesNotMatch(notice, /already completed|Available models/);
    } else assert.match(notice, /already completed.*Available models \(provisional\): muse-ember-1\.1/);
    const doctor = doctorCatalogue(await command("doctor"));
    assert.deepEqual(doctor.lastLoginReadback, { status: "skipped", reason: "nothingPending", durability: "unchanged" });
  }, "echo", login);
  assert.equal(methods(await s.wire(), "model/list").length, 2);
  assert.equal(methods(await s.wire(), "turn/start").length, 0);
});

for (const [label, reply, notice] of [
  ["failed", { ...current, source: "unresolvedCatalog", models: [] }, /Catalogue readback: failed \(failed; storage: committed; clear: committed\)/],
  ["signedOut", { signedOut: true }, /Muse then reported it was signed out; the old picker list was cleared/],
] as const) test(`a committed refresh restores both Pi streams after ${label} login readback`, async () => {
  const s = await box();
  await s.rpc(async ({ command }) => { await command("refresh"); });
  await s.rpc(async ({ command, dispatch }) => {
    await s.discover(reply);
    const login = await command("login");
    assert.match(login.notices.join("\n"), notice);
    assert.deepEqual(login.fixtureCatalogue.map((row: any) => row.id), ["echo"]);
    assert.equal((await s.stored())[provider], undefined, "the former picker list must have been durably cleared");
    const fenced = await dispatch("retained-selection");
    assert.equal(fenced.length, 2);
    for (const result of fenced) assert.match(result.error, /not in the current picker catalogue/);
    assert.equal(methods(await s.wire(), "turn/start").length, 0);

    await s.discover(catalogue(ember));
    const recovered = await command("yes");
    assert.match(recovered.notices.join("\n"), label === "failed"
      ? /success \(updated; storage: committed; clear: committed; resumed auth change\)/
      : /success \(updated; storage: committed\)/);
    assert.deepEqual(recovered.fixtureCatalogue.map((row: any) => row.id), ["echo", ember.modelId]);
    assert.ok(find((await s.stored())[provider]?.models ?? [], ember.modelId), "recovery must persist the re-discovered route");
    assert.deepEqual(await dispatch(ember.modelId), [{ text: "SYNTHETIC_LIFECYCLE_OK" }, { text: "SYNTHETIC_LIFECYCLE_OK" }]);
    assert.equal(methods(await s.wire(), "turn/start").length, 2);
  }, ember.modelId);
});

for (const [label, offered, expected] of [
  ["absent route", catalogue(wonder), /absent from official Muse model\/list/],
  ["changed effort", catalogue({ ...ember, variants: ["minimal"], defaultReasoningEffort: "minimal" }), /effort high absent/],
  ["changed limit", catalogue({ ...ember, outputLimit: wonder.outputLimit }), /serving model limits changed/],
] as const) test(`stored selection plus ${label} refuses before spend`, async () => {
  const s = await box();
  await s.rpc(async ({ command }) => { await command("refresh"); });
  await s.admit(offered);
  await s.rpc(async ({ prompt }) => {
    const result = await prompt("Fixture prompt must not be submitted");
    assert.equal(result.stopReason, "error");
    assert.match(result.errorMessage, expected);
  }, ember.modelId);
  const wire = await s.wire();
  assert.equal(methods(wire, "model/list").filter(row => row.serving).length, 1);
  assert.equal(methods(wire, "session/start").length, 0);
  assert.equal(methods(wire, "usage/read").length, 0);
  assert.equal(methods(wire, "turn/start").length, 0);
});

test("unknown price retains real token evidence in the native Pi message and Muse request ledger", async () => {
  const s = await box();
  await s.rpc(async ({ command }) => { await command("refresh"); });
  let sessionFile = "";
  await s.rpc(async ({ prompt, send }) => {
    const response = await prompt("Fixture unpriced turn");
    assert.equal(response.stopReason, "stop", response.errorMessage);
    assert.equal(response.usage.transport.totalTokens, 5);
    assertUnknownUsage(response.usage.cost);
    const { data: stats } = await send("get_session_stats");
    sessionFile = stats.sessionFile;
    assert.ok(sessionFile);
    // Pi /session substitutes zero; this is explicitly not tether price evidence.
    assert.equal(stats.cost, 0);
  }, wonder.modelId);
  const turn = (await s.journal(sessionFile)).find(row => row.customType === "pi-tether-core:usage/v1" && row.data?.scope === "turn");
  assert.ok(turn, "Core must actually append the turn evidence to the native journal");
  assert.equal(turn.data.totalTokens, 5);
  assertUnknownUsage(turn.data.cost);
  const record = (await s.ledger()).find(row => row.type === "request");
  assert.equal(record.tokens.output, 2);
  assertUnknownUsage(record.cost);
  assert.throws(() => assertUnknownUsage({ ...unknown, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }));
});

const overlayRow = { name: "Fixture replacement", reasoning: false, input: ["text"], contextWindow: ember.contextLimit, maxTokens: ember.outputLimit,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
for (const [label, overlay, expected] of [
  ["headers", { headers: { "x-fixture-overlay": "HEADER_VALUE_CANARY" } }, /unverified provider overlay|x-fixture-overlay/],
  ["base URL", { baseUrl: "https://example.invalid/URL_VALUE_CANARY" }, /baseUrl/],
  ["same-ID native replacement", { models: [{ ...overlayRow, id: ember.modelId, api: "pi-muse-tether-native" }] }, /muse-ember-1\.1/],
] as const) test(`${label} refuses both streams before a vendor call and the doctor does not expose values`, async () => {
  const s = await box();
  await s.rpc(async ({ command }) => { await command("refresh"); });
  const before = await s.stored();
  await s.overlay(overlay);
  await s.rpc(async ({ command, dispatch }) => {
    const result = await dispatch(ember.modelId);
    assert.equal(result.length, 2);
    for (const stream of result) {
      assert.equal(stream.errorClass, "CatalogAdmissionError");
      assert.equal(stream.reason, "overlay");
      assert.equal(stream.error, "Catalogue provider overlay refused");
    }
    const doctor = (await command("doctor")).notices.join("\n");
    assert.match(doctor, /"status": "refused"/);
    assert.match(doctor, /"cause": "composition"/);
    assert.match(doctor, expected);
    assert.doesNotMatch(doctor, /HEADER_VALUE_CANARY|URL_VALUE_CANARY/);
  });
  assert.deepEqual(await s.stored(), before);
  assert.equal(methods(await s.wire(), "model/list").length, 1);
  assert.equal(methods(await s.wire(), "turn/start").length, 0);
});

test("doctor distinguishes a lost registry readback from a configured overlay", async () => {
  const s = await box();
  await s.rpc(async ({ command, dispatch }) => {
    await command("yes"); // Establish a clean registry before losing its readback.
    const refused = await dispatch(`${ember.modelId} entry-readback`);
    assert.deepEqual(refused, Array(2).fill({ error: "Catalogue provider readback refused", errorClass: "CatalogAdmissionError", reason: "unverified" }));
    const notices = (await command("doctor-readback")).notices;
    const text = notices.find((line: string) => line.includes('"catalogue"'));
    assert.ok(text, "doctor must report its catalogue even when readback is unavailable");
    const { catalogue: doctor } = JSON.parse(text);
    assert.equal(doctor.overlay.status, "refused");
    assert.equal(doctor.overlay.cause, "readback");
    assert.equal(doctor.lastNotice, "readbackFailed");
    assert.doesNotMatch(text, /READBACK_VALUE_CANARY/);
  });
  assert.equal(methods(await s.wire(), "model/list").length, 1);
  assert.equal(methods(await s.wire(), "turn/start").length, 0);
});

test("rev16 both Pi streams refuse when onPayload changes the registry after clean entry", async () => {
  const s = await box();
  await s.rpc(async ({ command }) => { await command("refresh"); });
  const before = await s.wire();
  await s.rpc(async ({ dispatch }) => {
    for (const change of ["url", "cost", "absent", "throw", "header"]) {
      const results = await dispatch(`${ember.modelId} ${change}`);
      assert.equal(results.length, 2);
      for (const row of results) {
        assert.match(row.error, /Muse provider composition is unverified; no request submitted/);
        assert.doesNotMatch(row.error, /URL_VALUE_CANARY|READBACK_VALUE_CANARY|HEADER_VALUE_CANARY/);
      }
    }
    const lifecycle = await dispatch(`${ember.modelId} lifecycle`);
    assert.equal(lifecycle.length, 2);
    for (const row of lifecycle) assert.match(row.error, /Muse catalogue lifecycle changed; no request submitted/);
  });
  assert.deepEqual(await s.wire(), before, "no discovery, host start or turn reached the synthetic wire");
});

test("an added foreign API row is unmanaged; native Pi may dispatch it independently", async () => {
  const s = await box();
  await s.rpc(async ({ command }) => { await command("refresh"); });
  await s.overlay({ models: [{ ...overlayRow, id: "foreign-added", api: "catalog-foreign-fixture" }] });
  await s.rpc(async ({ command, dispatch }) => {
    const doctor = (await command("doctor")).notices.join("\n");
    assert.match(doctor, /unmanaged/);
    assert.match(doctor, /foreign-added/);
    const result = await dispatch("foreign-added");
    assert.deepEqual(result.map((row: any) => row.text), ["UNMANAGED_FIXTURE_DISPATCH", "UNMANAGED_FIXTURE_DISPATCH"]);
  });
  assert.equal(methods(await s.wire(), "turn/start").length, 0);
});

test("same warm serving session rechecks changed effort before another turn, without starting a replacement host", async () => {
  const s = await box();
  await s.rpc(async ({ command }) => { await command("refresh"); });
  await s.rpc(async ({ command, prompt }) => {
    const first = await prompt("First synthetic turn");
    assert.equal(first.stopReason, "stop", first.errorMessage);
    // The old request's captured options are no longer relevant once the
    // same host serves a new request. An inherited guard would reject them.
    await command("retire-request-options");
    const second = await prompt("Second synthetic turn must use its own options");
    assert.equal(second.stopReason, "stop", second.errorMessage);
    await s.admit(catalogue({ ...ember, variants: ["minimal"], defaultReasoningEffort: "minimal" }));
    const next = await prompt("Third synthetic turn must not be sent");
    assert.equal(next.stopReason, "error");
    assert.match(next.errorMessage, /effort high absent/);
  }, ember.modelId);
  const wire = await s.wire();
  assert.equal(methods(wire, "model/list").filter(row => row.inSession && row.serving).length, 3);
  assert.equal(methods(wire, "session/start").length, 1);
  assert.equal(methods(wire, "turn/start").length, 2);
});

test("positive sign-out clears dynamic rows; a retained native selection reaches only the refusal on both streams", async () => {
  const s = await box();
  await s.rpc(async ({ command }) => { await command("refresh"); });
  await s.rpc(async ({ command, dispatch }) => {
    await s.discover({ signedOut: true });
    const state = await command("yes");
    assert.deepEqual(state.fixtureCatalogue.map((row: any) => row.id), ["echo"]);
    const doctor = JSON.parse(state.notices.find((line: string) => line.includes('"catalogue"')));
    assert.deepEqual(doctor.catalogue.lastBindingChange, { origin: "refresh", reason: "signedOut" });
    const result = await dispatch("retained-selection");
    assert.equal(result.length, 2);
    for (const stream of result) assert.match(stream.error, /not in the current picker catalogue/);
  }, ember.modelId);
  assert.equal(methods(await s.wire(), "turn/start").length, 0);
});

test("Pi selection paths use provisional rank only for the documented fuzzy preference", async () => {
  const s = await box();
  let provisional: any;
  await s.rpc(async ({ command }) => { provisional = find((await command("refresh")).fixtureCatalogue, ember.modelId); });
  assert.ok(provisional, "selection scenarios require a restored provisional route");
  assert.equal(provisional.rank, 1);
  const resolverPath = resolve(here, "../node_modules/@earendil-works/pi-coding-agent/dist/core/model-resolver.js");
  const { resolveModelReference, resolveModelScopeFromModels, findInitialModel } = await import(resolverPath);
  const verified = { ...provisional, provider: "fixture-verified", id: "fixture-ember", name: "Fixture Ember", rank: 0 };
  const resolveName = (text: string, rows: any[]) => resolveModelReference({ text, fuzzy: true, thinkingSuffix: "strict" }, rows, () => true);
  assert.equal(resolveName("ember", [provisional, verified]).model.provider, verified.provider);
  assert.equal(resolveName(ember.modelId, [provisional, { ...verified, id: ember.modelId }]).status, "ambiguous");
  assert.equal(resolveName(`${provider}/${ember.modelId}`, [provisional, verified]).model.id, ember.modelId);
  const scoped = resolveModelScopeFromModels([`${provider}/${ember.modelId}:high`], [provisional, verified]).scopedModels;
  assert.deepEqual(scoped, [{ model: provisional, thinkingLevel: "high" }]);
  const modelRuntime = { getModel: (p: string, id: string) => [provisional, verified].find(row => row.provider === p && row.id === id),
    hasConfiguredAuth: () => true, getAvailableSnapshot: () => [provisional, verified] };
  for (const options of [{ scopedModels: scoped }, { defaultProvider: provider, defaultModelId: ember.modelId }, {}]) {
    const result = await findInitialModel({ scopedModels: [], isContinuing: false, ...options, modelRuntime });
    assert.equal(result.model.id, ember.modelId);
  }
  await s.rpc(async ({ send }) => {
    const { data } = await send("get_state");
    assert.equal(data.model.id, ember.modelId);
    assert.equal(data.model.rank, 1);
  }, ember.modelId);
  assert.equal(methods(await s.wire(), "model/list").length, 1);
  assert.equal(methods(await s.wire(), "turn/start").length, 0);
});
