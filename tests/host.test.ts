import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { Connection, Session, type DuplexTransport } from "@muse-code/sdk";
import { createCatalogProvider } from "pi-tether-core/catalog";
import { guardMuseConnection, latchMuseAdmission } from "../src/msp-send.ts";
import { MuseHost, openMuseHost, museLaunchOptions, queryMuseModels,
  type MuseHostOptions, type MuseHostEvent, type MuseFrame } from "../src/host.ts";

// An inherited live opt-in must never turn an offline test into paid inference.
delete process.env.PI_MUSE_TETHER_LIVE;
type Wire = Record<string, any>;
const options = (extra: Partial<MuseHostOptions> = {}): MuseHostOptions => ({
  cwd: process.cwd(), tools: ["lookup"], promptMode: "none", echo: true, ...extra,
});
const initialized = { sessionDurability: "ephemeral", grantedCapabilities: ["sessionMcp","rawLog"] } as Parameters<typeof MuseHost["prototype"]["hostExited"]>[0] & any;

class Frames implements AsyncIterable<string> {
  #queued: IteratorResult<string>[] = [];
  #waiters: ((value: IteratorResult<string>) => void)[] = [];
  push(frame: Wire): void { this.#send({ value: JSON.stringify(frame) + "\n", done: false }); }
  end(): void { this.#send({ value: undefined, done: true }); }
  #send(value: IteratorResult<string>): void {
    const waiter = this.#waiters.shift();
    if (waiter) waiter(value); else this.#queued.push(value);
  }
  [Symbol.asyncIterator](): AsyncIterator<string> {
    return { next: () => Promise.resolve(this.#queued.shift() ?? new Promise<IteratorResult<string>>((resolve) => this.#waiters.push(resolve))) };
  }
}

function fixture(extra: Partial<MuseHostOptions> = {}, beforeOpen?: (f: ReturnType<typeof fixture>) => void, queued = false,
  observe?: { state(): string; onCall?(method: string): void; onWrite?(frame: Wire): Wire | undefined }) {
  const incoming = new Frames();
  const writes: Wire[] = [];
  const calls: Wire[] = [];
  let turn = 0;
  let session!: Session;
  const waits: { predicate: (frame: Wire) => boolean; resolve: (frame: Wire) => void }[] = [];
  const reply = (request: Wire, result: Wire) => incoming.push({ jsonrpc: "2.0", id: request.id, result });
  const transport: DuplexTransport = {
    incoming,
    async write(chunk) {
      const frame = JSON.parse(chunk);
      writes.push(observe ? { ...frame, admission: observe.state() } : frame);
      const answer = observe?.onWrite?.(frame);
      if (answer) { incoming.push({ jsonrpc: "2.0", id: frame.id, ...answer }); return; }
      for (const waiter of [...waits]) if (waiter.predicate(frame)) {
        waits.splice(waits.indexOf(waiter), 1); waiter.resolve(frame);
      }
      // Real 1.4.14 answers the 1.4.15 session-MCP inventory query methodNotFound.
      if (frame.method === "mcpServer/readInventory") { incoming.push({jsonrpc:"2.0",id:frame.id,error:{code:-32601,message:"method not found",data:{kind:"methodNotFound",retryable:false}}}); return; }
      if (frame.method === "session/start") {
        beforeOpen?.(result);
        reply(frame, { session: { sessionId: "server-session",
          ...(extra.privatePrompt ? {permissionState: {reviewerAuthority:"human"}} : {}),
        }, viewCursor: "0" });
      } else if (frame.method === "usage/read") {
        reply(frame, {usage:{}});
      } else if (frame.method === "turn/start") {
        turn++;
        const turnId = `turn-${turn}`;
        if (!queued) incoming.push({ jsonrpc: "2.0", method: "turn/started", params: {
          sessionId: "server-session", commandId: frame.params.commandId, turnId,
          viewCursor: String(turn), sourceRange: {},
        } });
        reply(frame, { commandId: frame.params.commandId, status: "accepted", disposition: queued ? "queued" : "started", startedNewTurn: !queued, turnId });
      } else if (frame.method === "log/streams") {
        reply(frame,{streams:[{stream:{kind:"session.live",id:"server-session"}}]});
      } else if (frame.method === "log/subscribe") {
        reply(frame,{subscriptionId:1});
      } else if (frame.method === "test/barrier") {
        reply(frame, {});
      } else if (frame.method === "approval/decide" || frame.method === "turn/cancel") {
        reply(frame, { commandId: frame.params.commandId, terminal: false, status: "accepted" });
      }
    },
    close() { incoming.end(); },
  };
  const sdk = new Connection(transport);
  const connection = observe ? new Proxy(sdk, { get(target, key) {
    if (key === "request" || key === "command") return (method: string, ...args: any[]) => {
      calls.push({ method, admission: observe.state() });
      observe.onCall?.(method);
      return (target[key] as Function).call(target, method, ...args);
    };
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  } }) : sdk;
  const events: MuseHostEvent[] = [];
  const host = new MuseHost(connection, initialized, options({ ...extra, onEvent: (event) => {
    events.push(event); extra.onEvent?.(event);
  } }), () => connection.close(), (opts) => (session = new Session(opts)));
  const result = { host, events, writes, calls, incoming, connection, reply,
    get session() { return session; },
    waitWrite(predicate: (frame: Wire) => boolean): Promise<Wire> {
      const existing = writes.find(predicate);
      return existing ? Promise.resolve(existing) : new Promise((resolve) => waits.push({ predicate, resolve }));
    },
  };
  return result;
}

function approval(turnId: string, extra: Wire = {}): Wire {
  return { sessionId: "server-session", turnId, approvalId: "approval", toolCallId: "call-1",
    itemId: "item-1", taskId: "task-1", toolName: "mcp__pi__lookup", rawArgs: '{"key":"value"}',
    subject: { kind: "tool", toolName: "mcp__pi__lookup" },
    currentRequirementId: { approvalId: "approval", sourceIndex: 0 },
    availableChoices: [
      { choiceId: "allow_once", decision: "approved", scope: "once", label: "Allow once" },
      { choiceId: "persist", decision: "approvedForSession", scope: "session", label: "Always" },
      { choiceId: "deny-server-id", decision: "denied", scope: "once", label: "Deny" },
    ], sourceRange: {}, viewCursor: "10", judgeEscalated: false, protectedWrite: false, ...extra };
}
function frame(method: string, params: Wire = {}): MuseFrame {
  return { method, params: { sessionId: "server-session", sourceRange: {}, viewCursor: "20", ...params } };
}

function changingRegistry() {
  let state: "clean" | "stale" | "lost" = "clean";
  const baseUrl = "local-fixture";
  const handle = createCatalogProvider({ id: "local-muse-fixture", api: "fixture-msp", baseUrl,
    auth: { apiKey: { name: "Fixture", check: async () => ({ source: "fixture", type: "api_key" }), resolve: async () => ({ auth: {} }) } },
    stream: () => { throw Error("unused"); }, streamSimple: () => { throw Error("unused"); },
    query: async () => ({ reply: { kind: "failed", reason: "unavailable" } }),
    readback: () => state === "lost" ? undefined : { baseUrl: state === "clean" ? baseUrl : "other-local-fixture", rows: [] },
  });
  const check = latchMuseAdmission(() => {
    const result = handle.checkAdmission({ baseUrl });
    if (!result.admitted) throw new Error(`fresh refusal: ${result.reason}`);
  });
  return { check, state: () => state, set: (value: typeof state) => { state = value; }, handle };
}
const boundary = (rows: Wire[], method: string) => rows.filter(row => row.method === method).map(row => row.admission);
const overloaded = { error: { code: -32001, message: "fixture overloaded", data: { kind: "overloaded" } } };

test("rev16 discovery and adopter retry wait for SDK readiness, check fresh and latch refusal", async () => {
  for (const retry of [false, true]) {
    const r = changingRegistry();
    let answer = retry ? overloaded : { result: {} };
    const f = fixture({}, undefined, false, { state: r.state, onWrite(frame) { if (frame.method === "model/list") return answer; } });
    try {
      if (retry) await assert.rejects(queryMuseModels(f.connection, undefined, r.check), /Official Muse model\/list failed/);
      answer = { result: {} };
      const ready = Promise.resolve().then(() => { r.set("stale"); return f.connection; });
      const result = await queryMuseModels(ready, undefined, r.check).then(() => "sent", error => error.message);
      assert.deepEqual(boundary(f.calls, "model/list"), retry ? ["clean"] : [], "unexpected public discovery/retry invocation");
      assert.deepEqual(boundary(f.writes, "model/list"), retry ? ["clean"] : [], "unexpected discovery/retry write");
      assert.match(result, /fresh refusal: overlay/);
      r.set("clean");
      await assert.rejects(queryMuseModels(f.connection, undefined, r.check), /fresh refusal: overlay/);
      assert.equal(boundary(f.calls, "model/list").length, retry ? 1 : 0, "recovery cannot reopen this request's latched refusal");
    } finally { await f.connection.close(); }
  }
});

test("rev16 the turn boundary follows its final pre-turn await; no allowance query", async () => {
  const r = changingRegistry();
  // Only constructor validation sees the live opt-in; its transport is the
  // in-memory SDK fixture, never a spawned client. Allowance is advisory, so
  // the last await before turn/start is the login check, not a quota read.
  process.env.PI_MUSE_TETHER_LIVE = "1";
  const f = (() => {
    try { return fixture({ echo: false, assertCatalogueReady: r.check, verifyLogin: async () => { r.set("stale"); return {} as any; } },
      undefined, false, { state: r.state }); }
    finally { delete process.env.PI_MUSE_TETHER_LIVE; }
  })();
  try {
    await f.host.open();
    const result = await f.host.submitInput("fixture").then(() => "sent", error => error.message);
    assert.equal(f.writes.filter(frame => frame.method === "usage/read").length, 0, "no pre-turn allowance query");
    assert.deepEqual(boundary(f.calls, "turn/start"), [], "unexpected public turn invocation after the final await");
    assert.deepEqual(boundary(f.writes, "turn/start"), [], "unexpected turn write after the final await");
    assert.match(result, /fresh refusal: overlay/);
  } finally { await f.host.close(); }
});

test("rev16 SDK queue can write after a clean public turn call; no second admission or redirection is claimed", async () => {
  for (const changeInQueue of [false, true]) {
    const r = changingRegistry();
    const f = fixture({ assertCatalogueReady: r.check }, undefined, false, { state: r.state, onCall(method) {
      if (changeInQueue && method === "turn/start") queueMicrotask(() => r.set("stale"));
    } });
    try {
      await f.host.open();
      await f.host.submitInput("fixture");
      assert.deepEqual(boundary(f.calls, "turn/start"), ["clean"]);
      assert.deepEqual(boundary(f.writes, "turn/start"), [changeInQueue ? "stale" : "clean"]);
    } finally { await f.host.close(); }
  }
});

test("rev16 retryable session/start yields one SDK call and exactly one write", async () => {
  const r = changingRegistry();
  let writes = 0;
  const f = fixture({ assertCatalogueReady: r.check }, undefined, false, { state: r.state, onWrite(frame) {
    if (frame.method !== "session/start" || writes++ !== 0) return;
    r.set("stale");
    return overloaded;
  } });
  try {
    const result = await f.host.open().then(() => "opened", error => error.message);
    assert.deepEqual(boundary(f.calls, "session/start"), ["clean"]);
    assert.deepEqual(boundary(f.writes, "session/start"), ["clean"], "SDK must not issue its internal retry");
    assert.match(result, /fixture overloaded/);
  } finally { await f.host.close(); }
});

test("retryable turn/steer is submitted once and does not replay", async () => {
  const r = changingRegistry();
  const f = fixture({ assertCatalogueReady: r.check }, undefined, false, {
    state: r.state, onWrite(frame) { if (frame.method === "turn/steer") return overloaded; },
  });
  try {
    await f.host.open();
    await f.host.submitInput("fixture turn");
    await assert.rejects(f.host.steerInput("fixture steer"), /fixture overloaded/);
    assert.deepEqual(boundary(f.calls, "turn/steer"), ["clean"]);
    assert.deepEqual(boundary(f.writes, "turn/steer"), ["clean"], "SDK must not replay a refused steer");
  } finally { await f.host.close(); }
});

test("rawLog setup propagates fresh admission refusal rather than degrading and opening", async () => {
  const r = changingRegistry();
  const f = fixture({ toolBatches: true, assertCatalogueReady: r.check }, undefined, false, {
    state: r.state, onWrite(frame) { if (frame.method === "log/streams") r.set("stale"); },
  });
  try {
    await assert.rejects(f.host.open(), /fresh refusal: overlay/);
    assert.deepEqual(boundary(f.calls, "log/streams"), ["clean"]);
    assert.deepEqual(boundary(f.writes, "log/streams"), ["clean"]);
    assert.deepEqual(boundary(f.calls, "log/subscribe"), []);
    assert.deepEqual(boundary(f.writes, "log/subscribe"), []);
    assert.ok(!f.events.some(event => event.kind === "degraded"), "an admission refusal is not an unsupported feature");
  } finally { await f.host.close(); }
});

test("rev16 getter spread control: plain snapshots precede the final check", async () => {
  for (const safe of [false, true]) {
    const r = changingRegistry();
    const f = fixture({}, undefined, false, { state: r.state });
    const source = { get sessionId() { r.set("stale"); return "fixture"; } };
    try {
      const result = safe
        ? await guardMuseConnection(f.connection, r.check).request("test/barrier", source).then(() => "sent", error => error.message)
        : (r.check(), await f.connection.request("test/barrier", { ...source }), "sent");
      assert.deepEqual(boundary(f.calls, "test/barrier"), safe ? [] : ["stale"], "SDK invocation after re-entrant argument preparation");
      assert.deepEqual(boundary(f.writes, "test/barrier"), safe ? [] : ["stale"]);
      if (safe) assert.match(result, /fresh refusal: overlay/);
    } finally { await f.connection.close(); }
  }
});

test("rev16 pending and lost-readback discovery refuse before invoking the SDK", async () => {
  for (const priorClean of [false, true]) {
    const r = changingRegistry();
    if (priorClean) r.check();
    r.set("lost");
    const f = fixture({}, undefined, false, { state: r.state });
    try {
      await assert.rejects(queryMuseModels(f.connection, undefined, r.check), priorClean ? /unverified/ : /pending/);
      assert.deepEqual(f.calls, []);
      assert.deepEqual(f.writes, []);
      assert.equal(r.handle.overlay().status, priorClean ? "refused" : "pending");
    } finally { await f.connection.close(); }
  }
});

// No process or filesystem side effect can precede these preflight refusals.
test("pre-spawn gates and immutable official launch recipe", async () => {
  await assert.rejects(openMuseHost(options({ tools: [], binary: "/does-not-exist" })), /tools-empty/);
  await assert.rejects(openMuseHost(options({ promptMode: "replace", binary: "/does-not-exist" })), /prompt mode/);
  await assert.rejects(openMuseHost(options({ promptMode: "append" })), /prompt mode/);
  await assert.rejects(openMuseHost(options({ echo: false, binary: "/does-not-exist" })), /PI_MUSE_TETHER_LIVE=1/);
  const launch = museLaunchOptions(options());
  assert.deepEqual(launch.args, ["serve", "--preset", "empty", "--no-session-log", "--contributor-mode", "on",
    "--config", 'run.toolset=["mcp__pi__lookup"]', "--disable-request-user-input", "--provider", "echo"]);
  assert.equal(launch.env?.MUSE_NO_AUTO_UPDATE, "1");
  assert.equal(launch.shutdownTimeoutMs, undefined, "SDK, not tether, owns its default deadline");
});

test("live launch adds exactly client web_search without changing the declared Pi names", () => {
  const original = process.env.PI_MUSE_TETHER_LIVE;
  try {
    process.env.PI_MUSE_TETHER_LIVE = "1";
    const args = museLaunchOptions(options({
      echo: false, nativeSearch: true, tools: ["web_search", "lookup"],
      binary: "/synthetic-muse", promptMode: "replace", privatePrompt: {systemPrompt:"fixture"},
    })).args;
    assert.ok(args?.includes('run.toolset=["mcp__pi__web_search","mcp__pi__lookup","web_search"]'));
    assert.ok(args?.includes('tools.web_search.mode="client"'));
    assert.ok(args?.includes("tools.web_fetch.enabled=false"));
  } finally {
    if (original === undefined) delete process.env.PI_MUSE_TETHER_LIVE;
    else process.env.PI_MUSE_TETHER_LIVE = original;
  }
});

test("client search stays out of Pi batches and emits ordered, correlated display data", async () => {
  const wire = JSON.parse(readFileSync(new URL("./fixtures/vendor-retry.json", import.meta.url), "utf8"));
  process.env.PI_MUSE_TETHER_LIVE = "1";
  const f = (() => {
    try {
      return fixture({ tools: ["read"], toolBatches: true, nativeSearch: true, echo: false,
        promptMode:"replace", privatePrompt:{systemPrompt:"fixture"} });
    } finally { delete process.env.PI_MUSE_TETHER_LIVE; }
  })();
  try {
    await f.host.open();
    const {turnId} = await f.host.submitInput("offline search");
    const batch = structuredClone(wire.batch);
    const rec = batch.params.record;
    rec.payload.run_id = turnId;
    for (const key of ["payload_schema_version","payload_type","record_type","recorded_at","schema_version","sequence","stream"])
      rec[key] ??= rec.payload[key];
    const args = '{"query":"find something"}';
    const piCalls = rec.payload.event.tool_calls.map((call: any) => call.call_id);
    rec.payload.event.tool_calls.unshift({call_id:"native-1",name:"web_search",args});
    f.host.receive(batch);
    const item = {kind:"toolCall", tool:"web_search", turnId, itemId:"item-1", callId:"native-1", args};
    const start = frame("item/started", {item:{...item, revision:1, status:"inProgress"}});
    const completion = frame("item/completed", {item:{...item, revision:2, status:"completed",
      visibleOutput:JSON.stringify({query:"find something",results:[{title:"Example",url:"https://example.org/",snippet:"untrusted"}]})}});
    for (const event of [start,start,completion,completion]) f.host.receive(event);
    assert.equal(f.host.fencedReason, undefined);
    assert.equal(f.host.batches, true);
    assert.deepEqual(f.events.filter(e=>e.kind==="tool-batch").map(e=>e.calls.map(c=>c.callId)),[piCalls]);
    const search = f.events.filter(e=>e.kind==="native-search").map(e=>e.entry);
    assert.deepEqual(search.map(e=>[e.phase,e.query,e.callId]),
      [["started","find something","native-1"],["completed","find something","native-1"]]);
    assert.deepEqual(search[1].sources, [{title:"Example",url:"https://example.org/"}]);
    // Same query, different call, terminal-only and without source bytes.
    f.host.receive(frame("item/completed", {item:{...item, itemId:"item-2", callId:"native-2",
      revision:1, status:"completed", truncated:true, visibleOutput:"{\"query\":"}}));
    assert.deepEqual(f.events.filter(e=>e.kind==="native-search").at(-1)?.entry,
      {phase:"completed",status:"completed",sources:null,sessionId:"server-session",turnId,callId:"native-2",query:"find something"});
    f.host.receive(frame("item/started", {item:{...item, tool:"web_fetch"}}));
    assert.equal(f.host.fencedReason, "Undeclared Muse tool item");
    const cancel = await f.waitWrite(w=>w.method==="turn/cancel");
    assert.equal(cancel.params.turnId, turnId);
  } finally { await f.host.close(); }
});

test("preflight capability refuses compaction and unsupported mode", () => {
  assert.throws(() => museLaunchOptions(options({ tools: [] })), /tools-empty/);
  assert.throws(() => museLaunchOptions(options({ promptMode: "replace" })), /prompt mode/);
});

test("pre-open server requests receipt immediately; ordered drain chooses server id", async () => {
  const f = fixture({}, (f) => {
    f.incoming.push({ jsonrpc: "2.0", id: 101, method: "approval/request", params: approval("early") });
    f.incoming.push({ jsonrpc: "2.0", method: "test/first", params: { sessionId: "server-session" } });
    f.incoming.push({ jsonrpc: "2.0", method: "test/foreign", params: { sessionId: "foreign-session" } });
    f.incoming.push({ jsonrpc: "2.0", method: "test/second", params: { sessionId: "server-session" } });
  });
  try {
    await f.host.open();
    const receipt = await f.waitWrite((w) => w.id === 101 && "result" in w);
    assert.deepEqual(receipt.result, {});
    const decide = await f.waitWrite((w) => w.method === "approval/decide");
    assert.equal(decide.params.choiceId, "deny-server-id");
    assert.deepEqual(f.events.filter((e) => e.kind === "frame").map((e) => e.frame.method),
      ["approval/request", "test/first", "test/second"]);
    f.incoming.push({ jsonrpc: "2.0", id: 102, method: "unknown/request", params: {} });
    const unknown = await f.waitWrite((w) => w.id === 102);
    assert.equal(unknown.error.code, -32601);
  } finally { await f.host.close(); }
});

test("approval only exact declared name + current turn/call/args validator + offered one-shot choice", async () => {
  const checked: Wire[] = [];
  const f = fixture({ validateApproval: (request) => {
    checked.push(request); return request.toolCallId === "call-1" && request.rawArgs === '{"key":"value"}';
  } });
  try {
    await f.host.open();
    const { turnId } = await f.host.submitInput("synthetic");
    for (const [index, change, expected] of [
      [0, {}, "allow_once"],
      [1, { toolName: "mcp__pi__lookup_extra", subject: { kind: "tool", toolName: "mcp__pi__lookup_extra" } }, "deny-server-id"],
      [2, { toolName: "bash", subject: { kind: "shell" } }, "deny-server-id"],
      [3, { turnId: "foreign-turn" }, "deny-server-id"],
      [4, { rawArgs: "not-json" }, "deny-server-id"],
      [5, { toolCallId: "different-call" }, "deny-server-id"],
      [6, { subagentOrigin: {} }, "deny-server-id"],
      [7, { availableChoices: [{ choiceId: "deny-server-id", decision: "denied", scope: "once" },
        { choiceId: "persist", decision: "approved", scope: "session" }] }, "deny-server-id"],
    ] as const) {
      const approvalId = `a-${index}`;
      const params = approval(turnId, { ...change, approvalId, currentRequirementId: { approvalId, sourceIndex: 0 } });
      // If the allow choice is not offered, implementation must deny, never invent it.
      f.incoming.push({ jsonrpc: "2.0", id: 200 + index, method: "approval/request", params });
      const decision = await f.waitWrite((w) => w.method === "approval/decide" && w.params.approvalId === approvalId);
      assert.equal(decision.params.choiceId, expected);
      assert.deepEqual(decision.params.requirementId, params.currentRequirementId);
    }
    assert.equal(checked.length, 2, "only scoped, parseable, declared Pi requests reach broker validator");
  } finally { await f.host.close(); }
});

test("refreshed requirements deduplicate per stage, never stale remembered requirement", async () => {
  const f = fixture({ validateApproval: () => true });
  try {
    await f.host.open();
    const { turnId } = await f.host.submitInput("synthetic");
    const first = approval(turnId);
    f.host.receive({ method: "approval/request", params: first });
    f.host.receive({ method: "approval/request", params: first });
    await f.waitWrite((w) => w.method === "approval/decide");
    const refreshed = approval(turnId, { currentRequirementId: { approvalId: "approval", sourceIndex: 1 } });
    f.host.receive({ method: "approval/request", params: refreshed });
    await f.waitWrite((w) => w.method === "approval/decide" && w.params.requirementId.sourceIndex === 1);
    assert.deepEqual(f.writes.filter((w) => w.method === "approval/decide").map((w) => w.params.requirementId.sourceIndex), [0, 1]);
  } finally { await f.host.close(); }
});

test("foreground is nonterminal, actual native usage retained, completed permits append without replay", async () => {
  const f = fixture();
  try {
    await f.host.open();
    const { turnId } = await f.host.submitInput("synthetic one");
    f.host.receive(frame("turn/foregroundCompleted", { turnId, blockingAgents: [] }));
    await assert.rejects(f.host.submitInput("must not append"), /no turn\/completed/);
    assert.equal(f.events.filter((e) => e.kind === "terminal").length, 0);
    const usage = { inputTokens: 13, outputTokens: 2, cacheReadTokens: 7, cacheWriteTokens: 0 };
    f.host.receive(frame("turn/completed", { turnId, terminal: "completed", usage }));
    const terminal = f.events.find((e) => e.kind === "terminal");
    assert.deepEqual(terminal?.frame.params?.usage, usage);
    await f.host.submitInput("synthetic two");
    assert.equal(f.session.pending.size, 0);
    assert.equal(f.writes.filter((w) => w.method === "turn/start").length, 2);
  } finally { await f.host.close(); }
});

test("child, blocking agents, view gaps, native tools and user questions fence before reuse", async () => {
  for (const bad of [
    frame("turn/foregroundCompleted", { blockingAgents: ["child"] }),
    ...["reminderChild", "subagent", "workflow", "userShell"].map((kind) => frame("item/started", { item: { kind } })),
    frame("view/gap"),
    frame("item/started", { item: { kind: "toolCall", toolName: "bash" } }),
    frame("userInput/requested", { userInputId: "question", questions: [] }),
  ]) {
    const f = fixture();
    try {
      await f.host.open();
      const { turnId } = await f.host.submitInput("synthetic");
      f.host.receive(bad);
      assert.ok(f.host.fencedReason, bad.method);
      f.host.receive(frame("turn/completed", { turnId, terminal: "completed" }));
      await assert.rejects(f.host.submitInput("forbidden"));
      assert.equal(f.events.filter((e) => e.kind === "terminal").length, 0);
      assert.equal(f.writes.filter((w) => w.method === "turn/start").length, 1);
      assert.equal(f.writes.filter((w) => w.method === "view/page").length, 0);
    } finally { await f.host.close(); }
  }
});

test("native MCP tool item uses the real tool field", async () => {
  const f = fixture();
  try {
    await f.host.open();
    const {turnId} = await f.host.submitInput("synthetic");
    f.host.receive(frame("item/completed", { item: { kind: "toolCall", tool: "mcp__pi__lookup", itemId: "item", turnId, revision: 2, status: "completed", callId: "call", visibleOutput: "synthetic" } }));
    assert.equal(f.host.fencedReason, undefined);
  } finally { await f.host.close(); }
});

test("mistaken pending enrollment retired BEFORE queue movement can replay", async () => {
  const f = fixture();
  try {
    await f.host.open();
    await f.host.submitInput("synthetic");
    f.session.pending.submitted({ commandId: "mistaken", input: [], anchorAfterItemId: null });
    f.session.pending.acked("mistaken", { turnId: "queued", disposition: "queued" });
    f.host.receive(frame("turn/started", { turnId: "other", commandId: "other" }));
    assert.match(f.host.fencedReason!, /pending/);
    assert.equal(f.session.pending.size, 0);
    assert.equal(f.writes.filter((w) => w.method === "turn/start").length, 1);
  } finally { await f.host.close(); }
});

test("unexpected EOF and death discharge ephemeral lineage; orderly EOF suppressed", async () => {
  const f = fixture();
  await f.host.open();
  await f.host.submitInput("synthetic");
  f.incoming.end();
  await f.connection.closed;
  assert.match(f.host.fencedReason!, /host died/);
  f.host.hostExited({ kind: "crash", exitCode: 1, exitSignal: null, stderrTail: [] });
  await assert.rejects(f.host.submitInput("never replay"));
  assert.equal(f.session.pending.size, 0);
  assert.equal(f.writes.filter((w) => w.method === "turn/start").length, 1);
  const g = fixture();
  await g.host.open(); await g.host.close();
  assert.equal(g.host.fencedReason, undefined);
});

// Real official client, no network model, no credentials: host creates a fresh
// HOME/XDG config/data/cache/state and launches only --provider echo.
for (const contributorMode of ["on", "off"] as const) test(`real official echo transport; ${contributorMode} argv + isolated credential home + native terminal`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-muse-launch-test-"));
  const binary = process.env.PI_MUSE_TETHER_BINARY ?? join(homedir(), ".local/bin/muse");
  const wrapper = join(dir, "official-muse-wrapper");
  const evidence = join(dir, "launch.json");
  await writeFile(wrapper, `#!/usr/bin/env python3\nimport os,sys,json\nwith open(${JSON.stringify(evidence)},'w') as f: json.dump({'argv':sys.argv[1:],'config':os.environ.get('XDG_CONFIG_HOME'),'home':os.environ.get('HOME'),'auto':os.environ.get('MUSE_NO_AUTO_UPDATE')},f)\nos.execv(${JSON.stringify(binary)},[${JSON.stringify(binary)}]+sys.argv[1:])\n`, { mode: 0o700 });
  const events: MuseHostEvent[] = [];
  let settle!: (event: MuseHostEvent) => void;
  const terminal = new Promise<MuseHostEvent>((resolve) => { settle = resolve; });
  let host: MuseHost | undefined;
  try {
    host = await openMuseHost(options({ binary: wrapper, contributorMode, onEvent: (event) => {
      events.push(event); if (event.kind === "terminal" || event.kind === "fenced") settle(event);
    } }));
    await host.submitInput("OFFLINE_ECHO_SYNTHETIC");
    const end = await terminal;
    assert.equal(end.kind, "terminal", JSON.stringify(events));
    if (end.kind === "terminal") assert.equal(end.status, "completed", JSON.stringify(end.frame));
    assert.ok(events.some((e) => e.kind === "frame" && e.frame.method === "item/delta"), JSON.stringify(events));
    const launched = JSON.parse(await readFile(evidence, "utf8"));
    assert.deepEqual(launched.argv, ["serve", "--preset", "empty", "--no-session-log", "--contributor-mode", contributorMode, "--config", 'run.toolset=["mcp__pi__lookup"]', "--disable-request-user-input", "--provider", "echo"], "actual child argv must contain selected contributor-mode and exact Pi-only toolset");
    assert.notEqual(launched.home, homedir());
    assert.equal(launched.config, join(launched.home, "config"));
    assert.equal(launched.auto, "1");
    // Echo may omit token counters. Never synthesize zero usage.
    console.log("real echo terminal:", JSON.stringify(end));
  } finally { await host?.close(); await rm(dir, { recursive: true, force: true }); }
});

// Recorded long-history wire: completed at :08, queued ack, same command started at :09.
for (const outcome of ["own-start", "foreign-start", "death", "session-close", "close"] as const) {
  test(`queued admission waits for its own started event; ${outcome}`, async () => {
    const f = fixture({}, undefined, true);
    try {
      await f.host.open();
      let settled = false;
      const result = f.host.submitInput("synthetic queued").then(value => { settled = true; return {value}; }, error => { settled = true; return {error}; });
      const request = await f.waitWrite(w => w.method === "turn/start");
      await f.connection.request("test/barrier", {});
      assert.equal(settled, false, "queued acknowledgement cannot satisfy admission");
      if (outcome === "own-start" || outcome === "foreign-start")
        f.host.receive(frame("turn/started", {commandId:outcome === "own-start" ? request.params.commandId : "foreign",turnId:"turn-1"}));
      else if (outcome === "death") f.host.hostExited({kind:"transportEof"});
      else if (outcome === "session-close") f.host.receive(frame("session/closed",{reason:"hostShutdown"}));
      else await f.host.close();
      const response = await result;
      if (outcome === "own-start") assert.equal((response as any).value.turnId,"turn-1");
      else assert.ok((response as any).error,"foreign start/close/death must reject without resend");
      assert.equal(f.writes.filter(w=>w.method === "turn/start").length,1);
      assert.equal(f.session.pending.size,0);
    } finally { await f.host.close(); }
  });
}

test("pinned official echo client grants rawLog and opens its session subscription without inference", async()=>{
  const host=await openMuseHost(options({toolBatches:true}));
  try { assert.equal(host.batches,true); } finally {await host.close();}
});

test("fixture wire retry and recommitted batch retain one dispatch before and after completion", async () => {
  const wire=JSON.parse(readFileSync(new URL("./fixtures/vendor-retry.json",import.meta.url),"utf8"));
  const f=fixture({tools:["read"],toolBatches:true});
  try {
    await f.host.open();const {turnId}=await f.host.submitInput("offline replay");
    const batch=structuredClone(wire.batch);batch.params.record.payload.run_id=turnId;
    // This older anonymized fixture nested envelope metadata inside payload.
    // Project its retained fields into the actual exported envelope contract;
    // production never normalizes a malformed frame this way.
    for (const key of ["payload_schema_version","payload_type","record_type","recorded_at","schema_version","sequence","stream"])
      batch.params.record[key] ??= batch.params.record.payload[key];
    f.host.receive(batch);f.host.receive({...wire.retry,params:{...wire.retry.params,sessionId:"server-session",turnId}});
    f.host.receive(batch);
    assert.equal(f.host.fencedReason,undefined);
    assert.equal(f.events.filter(e=>e.kind==="tool-batch").length,1);
    assert.deepEqual((f.events.find(e=>e.kind==="tool-batch") as any).calls.map((c:any)=>c.callId),wire.batch.params.record.payload.event.tool_calls.map((c:any)=>c.call_id));
    f.host.receive(frame("turn/completed",{turnId,terminal:"completed"}));
    f.host.receive(batch); // Late recommit after terminal is fenced, never dispatched.
    assert.equal(f.events.filter(e=>e.kind==="tool-batch").length,1);
    assert.equal(f.writes.filter(w=>w.method==="turn/start").length,1);
  } finally {await f.host.close();}
});

test("malformed batch schema and later gaps degrade once without refusing the turn", async () => {
  const wire=JSON.parse(readFileSync(new URL("./fixtures/vendor-retry.json",import.meta.url),"utf8"));
  const f=fixture({tools:["read"],toolBatches:true,clientBuild:"1.4.20-R8619.1"});
  const original=console.warn, notices:string[]=[];console.warn=(message)=>notices.push(String(message));
  try {
    await f.host.open(); const {turnId}=await f.host.submitInput("offline malformed schema");
    const malformed=structuredClone(wire.batch);malformed.params.record.payload.run_id=turnId;
    f.host.receive(malformed);f.host.receive({method:"log/gap",params:{subscriptionId:1}});
    assert.equal(f.host.batches,false);assert.equal(f.host.fencedReason,undefined);
    assert.equal(notices.length,1);assert.match(notices[0],/MUSE_FEATURE_DEGRADED/);assert.match(notices[0],/1.4.20-R8619.1/);
    f.host.receive(frame("turn/completed",{turnId,terminal:"completed"}));
    assert.equal(f.events.filter(event=>event.kind==="terminal").length,1);
  } finally { console.warn=original;await f.host.close(); }
});

test("Spark 1.2 catalogue effort guard refuses unsupported turns before submission, including max on a later turn", async () => {
  const catalog = JSON.parse(readFileSync(new URL("./fixtures/provider-catalog-window.json", import.meta.url), "utf8"));
  const row = catalog.models.find((m: any) => m.modelId === "muse-spark-1.2");
  const f = fixture({model:row.modelId, catalogueEfforts:row.variants});
  try {
    await f.host.open();
    await assert.rejects(f.host.submitInput("unsupported off", "none"), /absent from official model\/list/);
    assert.equal(f.writes.filter(w=>w.method === "turn/start").length,0);
    const {turnId} = await f.host.submitInput("supported", "high");
    f.host.receive(frame("turn/completed", {turnId,terminal:"completed"}));
    await assert.rejects(f.host.submitInput("unsupported continuation", "max"), /absent from official model\/list/);
    assert.equal(f.writes.filter(w=>w.method === "turn/start").length,1);
  } finally {await f.host.close();}
});

test("omitted Pi effort selects the supported floor on the actual MSP frame, including warm turns", async () => {
  const f = fixture({model:"muse-ember-1.1", catalogueEfforts:["ultra", "high", "minimal"]});
  try {
    await f.host.open();
    let turn = await f.host.submitInput("first fixture turn");
    f.host.receive(frame("turn/completed", {turnId:turn.turnId,terminal:"completed"}));
    turn = await f.host.submitInput("explicit warm level", "high");
    f.host.receive(frame("turn/completed", {turnId:turn.turnId,terminal:"completed"}));
    await assert.rejects(f.host.submitInput("request true off", "off" as any), /absent from official model\/list/);
    turn = await f.host.submitInput("warm omission");
    f.host.receive(frame("turn/completed", {turnId:turn.turnId,terminal:"completed"}));
    assert.deepEqual(f.writes.filter(x=>x.method === "turn/start").map(x=>x.params.reasoningEffort), ["minimal","high","minimal"]);
  } finally { await f.host.close(); }
});

// The policy latch is process-wide and intentionally cannot be reset.
test("actual status denial is nonretryable, identifier containing 403 is harmless", async () => {
  const f = fixture();
  try {
    await f.host.open();
    const { turnId } = await f.host.submitInput("synthetic");
    f.host.receive(frame("provider/opaque403", { providerId: "opaque403" }));
    assert.equal(f.host.fencedReason, undefined);
    f.host.receive(frame("turn/completed", { turnId, terminal: "failed", error: { status: 403, message: "denied" } }));
    assert.match(f.host.fencedReason!, /nonretryable/);
    assert.ok(f.events.some((e) => e.kind === "frame" && e.frame.params?.error), "full native terminal error retained");
    await assert.rejects(f.host.submitInput("never replay"));
  } finally { await f.host.close(); }
});

