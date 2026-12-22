import { AsyncLocalStorage } from "node:async_hooks";
import { createCatalogProvider, type CatalogAdmissionInput, type CatalogProviderOptions, type CatalogReceipt } from "pi-tether-core/catalog";
import type { Model } from "@earendil-works/pi-ai";
import { parseArgs, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { discoverMuseCatalog } from "./host.js";
import { museCatalogReply, museCatalogueOverride, museLive, MUSE_API, MUSE_BASE_URL, MUSE_PROVIDER as ID } from "./catalog.js";
import { museDoctor } from "./doctor.js";
import { registerMuseLogin } from "./login.js";
import { latchMuseAdmission } from "./msp-send.js";

type Handle = ReturnType<typeof createCatalogProvider<typeof MUSE_API>>;
type Stream = Handle["provider"]["streamSimple"];
type BindingChange = Parameters<NonNullable<CatalogProviderOptions<typeof MUSE_API>["onBindingChange"]>>[0];
type Readback = Pick<CatalogReceipt<typeof MUSE_API>, "status" | "reason" | "durability" | "clear" | "resumed">;
const EMPTY_HEADLESS = "Muse models not yet discovered: open /model or run /muse-doctor refresh once. If sign-in is needed, run /muse-login.";

function report(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info") {
  if (ctx.hasUI) ctx.ui.notify(message, level);
  else console.error(message);
}
function receiptDescription(receipt: Readback) {
  return `${receipt.status} (${receipt.reason}; storage: ${receipt.durability}${receipt.clear ? `; clear: ${receipt.clear}` : ""}${receipt.resumed ? "; resumed auth change" : ""})`;
}

export function registerMuseCatalogue(pi: ExtensionAPI, stream: Stream, retireAll: (reason: string) => Promise<void>,
  { contextWindow, maxTokens }: { contextWindow: number; maxTokens: number }) {
  let registry: ExtensionContext["modelRegistry"] | undefined;
  let lastNotice: string | undefined;
  let lastBindingChange: Pick<BindingChange, "origin" | "reason"> | undefined;
  let lastLoginReadback: Readback | undefined;
  let generation = 0;
  // The actual sign-in binary belongs to the single, owning auth-readback query.
  const signIn = new AsyncLocalStorage<string>();
  const live = museLive();
  const args = parseArgs(process.argv.slice(2));
  const headless = args.print || args.mode === "json" || args.mode === "rpc" || !process.stdin.isTTY || !process.stdout.isTTY;
  const prefix = `${ID}/`;
  const requested = args.model?.startsWith(prefix) ? args.model.slice(prefix.length) : args.provider === ID ? args.model : undefined;
  const isLiveSelection = (id: string | undefined) => !!id && id.split(":")[0] !== "echo";
  const wantsLiveMuse = !args.help && headless && (isLiveSelection(requested) || args.listModels === ID ||
    args.models?.some(pattern => pattern.startsWith(prefix) && isLiveSelection(pattern.slice(prefix.length))));
  let hinted = false;
  // The official child owns login. Muse uses the unbound lane, not Core's
  // mutually exclusive credentialScope, and never supplies a credential.
  const handle = createCatalogProvider({
    id: ID, api: MUSE_API, name: "Muse Code", baseUrl: MUSE_BASE_URL, allowUnbound: live,
    staticRows: [{ id: "echo", name: "Muse echo (offline fixture)", provider: ID, api: MUSE_API, baseUrl: MUSE_BASE_URL,
      reasoning: false, input: ["text"], contextWindow, maxTokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    // Keyless Pi dispatch: the official child handles its own login; there is
    // no Pi-resolved Authorization header, API key, or other request header.
    auth: { apiKey: { name: "Muse Code client", check: async () => ({ source: "official-client", type: "api_key" }), resolve: async () => ({ auth: {} }) } },
    headerKeys: [],
    stream: invoke, streamSimple: invoke,
    readback: () => registry && { rows: registry.getAll(), baseUrl: registry.getProvider(ID)?.baseUrl },
    onBindingChange: ({ origin, reason }) => {
      generation++;
      lastBindingChange = { origin, reason };
      void retireAll(`catalogue:${origin}:${reason}`).catch(() => undefined);
    },
    // Doctor shows Core's value-free notice codes as delivered, with no
    // allowlist that could drop new readback, storage, or scope diagnostics.
    onNotice: ({ reason, failure }) => { lastNotice = failure ? `${reason}: ${failure}` : reason; },
    async query({ signal, baseUrl }) {
      if (museCatalogueOverride()) return { reply: { kind: "unverified", reason: "conflictingScope" } };
      try {
        const binary = signIn.getStore();
        const check = admission(baseUrl, signal);
        return museCatalogReply(await discoverMuseCatalog(signal, binary ? { afterLogin: binary } : undefined, check));
      } catch (error) {
        if (error instanceof Error && error.name === "MuseSignedOut") return { reply: { kind: "signed_out", reason: "signedOut" } };
        return { reply: { kind: "failed", reason: "unavailable" } };
      }
    },
  });
  const surface = handle.provider;
  const refreshModels = surface.refreshModels!;
  surface.refreshModels = async context => {
    // Check stays configured for static echo. With live disabled, no online
    // hook runs and offline rejects stored unbound rows in this registration.
    if (!live && context.allowNetwork) return;
    await refreshModels(context);
    // The Pi prepass sees the store before CLI selection. session_start is
    // too late if a cold headless model cannot be resolved.
    if (wantsLiveMuse && !hinted && !registry && !context.allowNetwork && !context.signal.aborted &&
      surface.getModels().every(row => row.id === "echo")) {
      hinted = true;
      console.warn(live ? EMPTY_HEADLESS : `Live Muse is disabled. Start Pi with PI_MUSE_TETHER_LIVE=1. ${EMPTY_HEADLESS}`);
    }
  };
  pi.registerProvider(surface);

  function admission(baseUrl: string, signal?: AbortSignal, model?: Model<typeof MUSE_API>, options?: Parameters<Stream>[2]) {
    const initiatingGeneration = generation;
    function checkLifecycle() {
      signal?.throwIfAborted();
      if (initiatingGeneration !== generation) throw new Error("Muse catalogue lifecycle changed; no request submitted");
    }
    return latchMuseAdmission(() => {
      checkLifecycle();
      // Record only header names. Preserve access to this invocation's current
      // Pi options so a change made during a request hook cannot be missed.
      const input: CatalogAdmissionInput = { baseUrl };
      if (model) input.model = { id: model.id, baseUrl: model.baseUrl, provider: model.provider, api: model.api };
      if (options) input.options = { headers: Object.fromEntries(Object.keys(options.headers ?? {}).map(key => [key, ""])) };
      const id = input.model?.id;
      const routePresent = id === undefined || id === "echo" || live && surface.getModels().some(row => row.id === id);
      // Core can require a live check for a provisional or omitted row.
      // Muse checks official availability on the serving host before every
      // live turn, even when Core did not require a separate check.
      if (!handle.checkAdmission(input).admitted) throw new Error("Muse provider composition is unverified; no request submitted");
      checkLifecycle();
      if (!routePresent) throw new Error("Muse route is not in the current picker catalogue; no model request submitted");
    });
  }
  function invoke(model: Model<typeof MUSE_API>, context: Parameters<Stream>[1], options?: Parameters<Stream>[2]) {
    const assertCatalogueReady = admission(model.baseUrl, options?.signal, model, options);
    const admitted = { ...options, assertCatalogueReady };
    assertCatalogueReady();
    return stream(model, context, admitted);
  }
  const refresh = (ctx: ExtensionCommandContext, signal = ctx.signal) =>
    ctx.modelRegistry.refresh({ providers: [ID], allowNetwork: true, force: true, signal });
  function snapshot() {
    const models = surface.getModels().filter(row => row.id !== "echo").map(model => {
      const { id, name, label } = model;
      // Use Core's typed result, not a reconstruction from the picker label.
      const admission = handle.checkAdmission({ baseUrl: MUSE_BASE_URL, model });
      return { id, name, label, ...(admission.admitted === true && admission.liveCheck && { liveCheck: admission.liveCheck }) };
    });
    return { live, binding: "unbound", visibility: "provisional", overlay: handle.overlay(), lastNotice, lastBindingChange, lastLoginReadback, models,
      ...(!live && { enable: "Live disabled. Set PI_MUSE_TETHER_LIVE=1 before starting Pi to discover live models." }) };
  }
  // A hook can be in flight before a host exists to retire. Fence the
  // invocation even when the new session or branch reuses the same registry.
  pi.on("session_start", (_event, ctx) => { generation++; registry = ctx.modelRegistry; });
  pi.on("session_shutdown", () => { generation++; registry = undefined; });
  const advanceGeneration = () => { generation++; };
  pi.on("session_tree", advanceGeneration);
  pi.on("session_compact", advanceGeneration);
  pi.on("model_select", advanceGeneration);
  pi.registerCommand("muse-doctor", { description: "Muse client and qualification diagnostic; refresh, ledger, qualify [build] [--live]", async handler(args, ctx) {
    registry = ctx.modelRegistry;
    if (args.split(/\s+/).includes("--live") && (!ctx.hasUI || !await ctx.ui.confirm("Live Muse qualification", "Runs model requests in isolated state using your existing login. Proceed?"))) return;
    try {
      const requested = args.trim() === "refresh";
      let outcome: string | undefined;
      if (requested && live) {
        const { receipt } = await handle.runCommand({ kind: "refresh" }, () => refresh(ctx));
        outcome = receiptDescription(receipt);
        if (receipt.status === "success" && receipt.omittedUnconfirmed.length) {
          const ids = receipt.omittedUnconfirmed.join(", ");
          if (ctx.hasUI && await ctx.ui.confirm("Remove unconfirmed models from the picker?", ids)) {
            const { receipt: confirmation } = await handle.runCommand({ kind: "confirmRetirement", receipt }, () =>
              ctx.modelRegistry.refresh({ providers: [ID], allowNetwork: false, signal: ctx.signal }));
            outcome = receiptDescription(confirmation);
            if (confirmation.status === "success" && confirmation.phase === "offline" && confirmation.durability === "committed")
              report(ctx, `Removed from the picker: ${confirmation.removedIds.join(", ")}`);
          } else report(ctx, `Kept models not in the latest reply: ${ids}`, "warning");
        }
      } else if (!requested) {
        // Refresh the overlay report from the current registry without contacting Muse.
        const result = await ctx.modelRegistry.refresh({ providers: [ID], allowNetwork: false, signal: ctx.signal });
        if (result.errors.has(ID)) outcome = "failed (provider store/readback unavailable)";
      }
      report(ctx, JSON.stringify({ ...(requested ? {} : JSON.parse(await museDoctor(ctx.model?.id, args))), catalogue: { ...snapshot(), outcome } }, null, 2));
    } catch { report(ctx, "Muse doctor could not complete its diagnostic.", "error"); }
  } });
  registerMuseLogin(pi, async (binary, ctx, signal) => {
    registry = ctx.modelRegistry;
    // Sign-in succeeded. Invalidate the old rows before awaiting readback.
    handle.invalidate("login");
    const { receipt } = await (live
      ? signIn.run(binary, () => handle.runCommand({ kind: "authChange" }, () => refresh(ctx, signal)))
      : handle.runCommand({ kind: "authChange" }, () =>
          ctx.modelRegistry.refresh({ providers: [ID], allowNetwork: false, signal })));
    const { status, reason, durability, clear, resumed } = receipt;
    lastLoginReadback = { status, reason, durability, clear, resumed };
    const outcome = `Catalogue readback: ${receiptDescription(lastLoginReadback)}.`;
    if (!live) return `${outcome} Live Muse is disabled.`;
    if (reason === "signedOut" && status === "success")
      return `${outcome} Muse then reported it was signed out; the old picker list was cleared.`;
    if (status !== "success" && reason !== "nothingPending") return outcome;
    const ids = surface.getModels().filter(row => row.id !== "echo").map(row => row.id);
    if (reason === "nothingPending") {
      if (!ids.length) return `${outcome} No catalogue recovered: no provisional models are visible.`;
      if (!handle.checkAdmission({ baseUrl: MUSE_BASE_URL }).admitted) return `${outcome} The returned models could not be verified in the picker.`;
      return `${outcome} A refresh already completed the sign-in readback. Available models (provisional): ${ids.join(", ")}.`;
    }
    return `${outcome} Available models (provisional): ${ids.join(", ") || "none reported"}.`;
  });
  return { legacyDispatch: surface.streamSimple };
}
