import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerMuseCatalogue } from "./src/catalog-provider.js";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { registerApiDispatch } from "pi-tether-core/register";
import { registerTetherUsage } from "pi-tether-core/usage";
import { registerAllowanceSurfaces } from "pi-tether-core/allowance";
import { createMuseAllowance } from "./src/muse-allowance.js";
import { streamViaMuse, retireAll, setSessionManager, rawCompletionQualified, committedCompaction } from "./src/provider.js";

import { setQuotaListener, quotaStatusLine } from "./src/rate-limit.js";
import { setRetryStatusListener } from "./src/retry-status.js";
import { flushMuseLedger } from "./src/request-ledger.js";
import { Text } from "@earendil-works/pi-tui";
import {
  nativeSearchRequested, strictMuse, nativeSearchLabel, NATIVE_SEARCH_ENTRY, NATIVE_SEARCH_NOTICE, NATIVE_SEARCH_NOTICE_ENTRY,
  type NativeSearchEntry, type NativeSearchSurface,
} from "./src/native-search.js";
import { MUSE_PROVIDER as ID } from "./src/provider-facts.js";

/** The echo catalog entry is a synthetic offline fixture, not Muse model metadata. */
export async function registerMuseExtension(pi: ExtensionAPI, provider = {streamViaMuse,retireAll,setSessionManager,rawCompletionQualified,committedCompaction}, echoCatalog?: {contextWindow:number;maxTokens:number}) {
  const usage = registerTetherUsage(pi as any, ID);
  const allowance = pi.events && createMuseAllowance(pi);
  if (allowance) registerAllowanceSurfaces(pi as any);
  const {streamViaMuse,retireAll,setSessionManager,rawCompletionQualified,committedCompaction}=provider;
  const template = getBuiltinModels("anthropic")[0];
  if (!template)
    throw new Error("Pi supplied no catalog template for offline echo");
  const { legacyDispatch: stream } = registerMuseCatalogue(pi, streamViaMuse, retireAll, echoCatalog ?? template);
  // Preserve the old dispatch registration, but it no longer has an
  // independent spend path. The guarded native API uses a different name.
  registerApiDispatch(ID, stream);
  const displayNativeSearch = nativeSearchRequested() && !strictMuse();
  if (displayNativeSearch) {
    pi.registerEntryRenderer(NATIVE_SEARCH_NOTICE_ENTRY, () => new Text(NATIVE_SEARCH_NOTICE, 1, 0));
    pi.registerEntryRenderer<NativeSearchEntry>(NATIVE_SEARCH_ENTRY, entry =>
      entry.data ? new Text(nativeSearchLabel(entry.data), 1, 0) : undefined);
  }
  pi.on("session_start", async (_event, ctx) => {
    const replayNotice = (stages: number) => {
      const message = `[pi-muse-tether] Replaying earlier conversation in ${stages} preparatory ${stages === 1 ? "stage" : "stages"} before this turn.`;
      if (ctx.hasUI) ctx.ui.notify(message, "info");
      else console.warn(message);
    };
    const toolResultNotice = (message: string) => {
      if (ctx.hasUI) ctx.ui.notify(message, "warning");
      else console.warn(message);
    };
    const observe = {
      onQuotaPush: (figure: unknown) => allowance?.observePush(figure),
      onProviderFact: usage.record,
    };
    setQuotaListener(payload=>ctx.ui.setStatus("muse-rate-limit",quotaStatusLine(payload)));
    setRetryStatusListener(status=>ctx.ui.setStatus("muse-retry",status));
    await retireAll("session_start");
    // Print-mode extensions can queue follow-ups before shutdown. A saved
    // journal, not the UI mode, owns completed-host reuse and retirement.
    const canPark = Boolean(ctx.sessionManager.getSessionFile());
    if (displayNativeSearch) {
      const sessionId = ctx.sessionManager.getSessionId();
      let announced = ctx.sessionManager.getEntries().some(entry => entry.type === "custom" &&
        entry.customType === NATIVE_SEARCH_NOTICE_ENTRY && (entry.data as {sessionId?: string} | undefined)?.sessionId === sessionId);
      const search: NativeSearchSurface = {
        announce() {
          if (announced) return;
          pi.appendEntry(NATIVE_SEARCH_NOTICE_ENTRY, {sessionId, message:NATIVE_SEARCH_NOTICE});
          announced = true;
          if (!ctx.hasUI) console.warn(NATIVE_SEARCH_NOTICE);
        },
        record(entry) {
          pi.appendEntry(NATIVE_SEARCH_ENTRY, entry);
          if (!ctx.hasUI) console.warn(nativeSearchLabel(entry));
        },
      };
      setSessionManager(ctx.sessionManager, canPark, search, replayNotice, toolResultNotice, observe);
    } else setSessionManager(ctx.sessionManager, canPark, undefined, replayNotice, toolResultNotice, observe);
  });
  pi.on("message_end", ({ message }, ctx) => {
    if (ctx.hasUI && message.role === "assistant" && message.provider === ID &&
        "museUsageLabel" in message && typeof message.museUsageLabel === "string")
      ctx.ui.setStatus("muse-usage", message.museUsageLabel);
  });
  pi.on("turn_start", (_event, ctx) => {
    if (ctx.hasUI) ctx.ui.setStatus("muse-usage", undefined);
  });
  pi.on("session_before_compact", (_event, ctx) => {
    if (ctx.model?.provider !== ID || rawCompletionQualified(ctx.model)) return;
    ctx.ui.notify(
      "Muse compaction is unsupported; the branch remains unchanged.",
      "warning",
    );
    return { cancel: true };
  });
  pi.on("session_before_tree", (event, ctx) => {
    if (
      ctx.model?.provider !== ID || rawCompletionQualified(ctx.model) ||
      !event.preparation.userWantsSummary ||
      !event.preparation.entriesToSummarize.length
    )
      return;
    ctx.ui.notify(
      "Muse tree summarization is unsupported; the branch remains unchanged.",
      "warning",
    );
    return { cancel: true };
  });
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (ctx.model?.provider === ID) return { action: "stop" as const };
  });
  pi.on("session_shutdown", async () => {
    await retireAll("session_shutdown");
    await flushMuseLedger();
    setQuotaListener(undefined);
  });
  // Only committed compaction invalidates the coding cache. Preparation or a
  // failed/cancelled auxiliary summary must leave it usable.
  pi.on("session_compact", async (event) => { await committedCompaction(event); });
  pi.on("session_tree", async () => {
    await retireAll("session_tree");
  });
  pi.on("model_select", async () => {
    await retireAll("model_select");
  });
}
export default async function(pi:ExtensionAPI) { return registerMuseExtension(pi); }
