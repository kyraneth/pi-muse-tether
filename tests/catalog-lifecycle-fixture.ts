import { AsyncResource } from "node:async_hooks";
import { writeFile } from "node:fs/promises";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { registerApiDispatch } from "pi-tether-core/register";
import { CatalogAdmissionError } from "pi-tether-core/catalog";
import { registerMuseExtension } from "../index.js";

// Real loaded extension and registry, with only the interactive device and
// confirmation controls replaced. The offline Muse executable owns MSP.
export default async function (pi: ExtensionAPI) {
  const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  let piOptions: { headers?: Record<string, string> } | undefined;
  let nativeRefusal: { errorClass: string; reason: CatalogAdmissionError["reason"] } | undefined;
  const treeHandlers: Array<(event: unknown, ctx: ExtensionCommandContext) => unknown> = [];
  let nativeRows: () => { id: string }[];
  let publications: string[] | undefined;
  await registerMuseExtension(new Proxy(pi, { get(target, key, receiver) {
    if (key === "registerCommand") return (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
      commands.set(name, command);
      pi.registerCommand(name, command);
    };
    if (key === "on") return (event: any, handler: any) => {
      if (event === "session_tree") treeHandlers.push(handler);
      return pi.on(event, handler);
    };
    if (key === "registerProvider") return (provider: any) => {
      nativeRows = () => provider.getModels();
      const refresh = provider.refreshModels;
      provider.refreshModels = (context: Parameters<typeof refresh>[0]) => refresh({ ...context, async publish(publication: any) {
        const accepted = await context.publish(publication);
        if (accepted && publication.persist !== undefined) publications?.push(publication.persist === null ? "clear" : "write");
        return accepted;
      } });
      for (const method of ["stream", "streamSimple"]) {
        const dispatch = provider[method];
        provider[method] = (model: unknown, ctx: unknown, options: typeof piOptions) => {
          piOptions = options;
          try { return dispatch(model, ctx, options); }
          catch (error) {
            // Pi may convert the thrown refusal into an assistant error event.
            if (error instanceof CatalogAdmissionError) nativeRefusal = { errorClass: error.name, reason: error.reason };
            throw error;
          }
        };
      }
      return pi.registerProvider(provider);
    };
    return Reflect.get(target, key, receiver);
  } }));
  const rows = (ctx: ExtensionCommandContext) => ctx.modelRegistry.getAll().filter(model => model.provider === "pi-muse-tether");
  registerApiDispatch("catalog-foreign-fixture", model => {
    const stream = createAssistantMessageEventStream();
    const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [{ type: "text", text: "UNMANAGED_FIXTURE_DISPATCH" }],
      stopReason: "stop", timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } as const;
    stream.end(message as any);
    return stream;
  });
  pi.registerCommand("fixture-dispatch", { description: "Fixture driver for both registry streams", async handler(args, ctx) {
    const [selection, change] = args.split(" ");
    const model = selection === "retained-selection" ? ctx.model : rows(ctx).find(row => row.id === selection);
    if (!model) {
      ctx.ui.notify(JSON.stringify({ fixtureDispatch: { absent: args } }), "info");
      return;
    }
    const result = [];
    for (const method of ["stream", "streamSimple"] as const) {
      const registry = ctx.modelRegistry;
      const originalAll = registry.getAll;
      const originalProvider = registry.getProvider;
      try {
        if (change === "entry-readback") registry.getAll = () => { throw Error("READBACK_VALUE_CANARY"); };
        const output = await registry[method](model, { messages: [{ role: "user", content: "Fixture", timestamp: Date.now() }] }, {
          async onPayload() {
            await Promise.resolve();
            switch (change) {
              case "url": registry.getProvider = id => {
                const provider = originalProvider.call(registry, id);
                return id === model.provider && provider ? { ...provider, baseUrl: "https://example.invalid/URL_VALUE_CANARY" } : provider;
              }; break;
              case "cost": registry.getAll = () => originalAll.call(registry).map(row => row.id === model.id && row.provider === model.provider
                ? { ...row, cost: { ...row.cost, input: 0 } } : row); break;
              case "absent": registry.getAll = () => undefined as never; break;
              case "throw": registry.getAll = () => { throw Error("READBACK_VALUE_CANARY"); }; break;
              case "header": piOptions!.headers = { "x-canary": "HEADER_VALUE_CANARY" }; break;
              case "lifecycle": for (const handler of treeHandlers) await handler({ type: "session_tree" }, ctx); break;
            }
          },
        }).result();
        result.push({ error: output.errorMessage, text: output.content[0]?.type === "text" ? output.content[0].text : undefined, ...nativeRefusal });
      } catch (error) { result.push({ error: error instanceof Error ? error.message : String(error), ...nativeRefusal }); }
      finally { nativeRefusal = undefined; piOptions = undefined; registry.getAll = originalAll; registry.getProvider = originalProvider; }
    }
    ctx.ui.notify(JSON.stringify({ fixtureDispatch: result }), "info");
  } });
  pi.registerCommand("fixture-catalogue", { description: "Fixture driver for native catalogue commands", async handler(args, ctx) {
    let questions: string[] = [];
    const notices: string[] = [];
    const login = args === "login" || args.startsWith("login-");
    const assisted = args === "yes" || args === "no" || login || args === "doctor" || args === "doctor-readback";
    const registry = ctx.modelRegistry;
    const originalRefresh = registry.refresh;
    const background = async () => {
      const result = await originalRefresh.call(registry, { providers: ["pi-muse-tether"], allowNetwork: true, signal: ctx.signal });
      if (result.errors.size) throw Error("Synthetic background refresh failed");
    };
    let waitingRows: string[] | undefined, gapRows: string[] | undefined;
    let gateStarted = false, gateError: unknown;
    const ui = { ...ctx.ui, notify(message: string) { notices.push(message); }, async confirm(_title: string, detail: string) {
      questions.push(detail);
      return args === "yes";
    }, custom: (factory: Function) => new Promise(resolve => {
      const component = factory({ requestRender() {
        const gate = process.env.CATALOG_ENTRY_LOGIN_GATE;
        if (!gate || gateStarted || !component.render(160).join("\n").includes("FIXTURE-LOGIN")) return;
        gateStarted = true;
        waitingRows = nativeRows().map(row => row.id);
        if (args === "login-cancel") { component.handleInput("\x1b"); return; }
        void (async () => {
          if (args === "login-background") {
            await background();
            gapRows = rows(ctx).map(row => row.id);
          }
          await writeFile(gate, args === "login-fail" ? "failure" : "success");
        })().catch(error => { gateError = error; component.handleInput("\x1b"); });
      } }, null, { matches: (data: string) => data === "\x1b" }, resolve);
    }) };
    // Native RPC itself offers confirmation over the protocol. Explicitly
    // model the caller with no UI for the unattended command path.
    const fixtureCtx = (assisted ? { ...ctx, hasUI: true, ui } : { ...ctx, hasUI: false }) as ExtensionCommandContext;
    publications = [];
    if (args === "retire-request-options") {
      if (!piOptions) throw Error("No completed fixture request options to retire");
      piOptions.headers = { "x-retired-fixture-request": "Never forward a prior request's options" };
    } else if (login) {
      const independent = new AsyncResource("fixture-background-refresh");
      if (args === "login-post-refresh") registry.refresh = async options => {
        // A separate Pi refresh reaches the hook first, *after* credentials
        // changed but before the explicit command gets its offline phase.
        if (options?.force) await independent.runInAsyncScope(background);
        return originalRefresh.call(registry, options);
      };
      try { await commands.get("muse-login")!.handler("", fixtureCtx); }
      finally { registry.refresh = originalRefresh; independent.emitDestroy(); }
      if (gateError) throw gateError;
    } else if (args === "background") {
      await background();
    } else if (args === "doctor-readback") {
      const registry = ctx.modelRegistry;
      const originalAll = registry.getAll;
      registry.getAll = () => { throw Error("READBACK_VALUE_CANARY"); };
      try { await commands.get("muse-doctor")!.handler("", fixtureCtx); }
      finally { registry.getAll = originalAll; }
    } else if (args !== "read") await commands.get("muse-doctor")!.handler(args === "doctor" ? "" : "refresh", fixtureCtx);
    ctx.ui.notify(JSON.stringify({ fixtureCatalogue: rows(ctx), questions, notices, waitingRows, gapRows, publications }), "info");
    publications = undefined;
  } });
}
