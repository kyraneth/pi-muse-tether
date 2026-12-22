import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import {
  registerAllowanceSurfaces,
  type AllowanceBinding,
  type AllowanceCommandOptions,
  type AllowanceToolDefinition,
} from "pi-tether-core/allowance";
import { createMuseAllowance } from "../src/muse-allowance.js";
import { MUSE_PROVIDER } from "../src/provider-facts.js";

function surfaces() {
  const emitter = new EventEmitter();
  const commands = new Map<string, AllowanceCommandOptions>();
  const tools = new Map<string, AllowanceToolDefinition>();
  const pi = {
    events: {
      emit(key: string, value: unknown) { emitter.emit(key, value); },
      on(key: string, handler: (data: unknown) => void) {
        emitter.on(key, handler);
        return () => { emitter.off(key, handler); };
      },
    },
    registerCommand(name: string, command: AllowanceCommandOptions) { commands.set(name, command); },
    registerTool(tool: AllowanceToolDefinition) { tools.set(tool.name, tool); },
  };
  expect(registerAllowanceSurfaces(pi)).toBe(true);
  return { pi, command: commands.get("tether-usage")!, tool: tools.get("provider_allowance")! };
}

it("declares only the unnamed Muse lane while allowing a cold broad refresh", async () => {
  const { pi, tool } = surfaces();
  const binding: AllowanceBinding = { generation: "fixture", lane: {
    selector: null, scopeRef: null, binding: "unverified", bindingBasis: "none",
  } };
  const pull = vi.fn(async () => ({ at: Date.now(), outcome: "unavailable", reason: "source_unavailable" } as const));
  const dedicated = vi.fn(() => ({ binding, pull }));
  const { reader } = createMuseAllowance(pi, { live: () => true, dedicated });
  try {
    const invented = await tool.execute("invented", {
      targets: [{ provider: MUSE_PROVIDER, selector: "unknown" }], refresh: true,
    });
    expect(invented.details).toMatchObject({ results: [{ targeting: {
      code: "unsupported_selector", choices: [{ selector: null }], suggestedTarget: { provider: MUSE_PROVIDER },
    } }] });
    expect(dedicated).not.toHaveBeenCalled();
    const broad = await tool.execute("broad", { targets: [{ provider: MUSE_PROVIDER }], refresh: true });
    expect(broad.details).toMatchObject({ results: [{ lastAttempt: { reason: "source_unavailable" } }] });
    expect(pull).toHaveBeenCalledExactlyOnceWith(binding, expect.any(AbortSignal));
  } finally { reader.dispose(); }
});

it("keeps carried Muse pushes unbound in both allowance surfaces", async () => {
  const { pi, tool, command } = surfaces();
  const { reader, observePush } = createMuseAllowance(pi, { live: () => false });
  try {
    const now = Date.now();
    observePush({ observedAtMs: now - 1, window: { usedPercent: 12 }, weekly: { usedPercent: 34 } });
    observePush({ observedAtMs: now, window: { usedPercent: 20 } });
    const result = await tool.execute("cached", { targets: [{ provider: MUSE_PROVIDER }] });
    expect(result.details).toMatchObject({ results: [{ sources: expect.arrayContaining([
      expect.objectContaining({ windows: [expect.objectContaining({ key: "weekly", state: "unbound" })] }),
      expect.objectContaining({ windows: [expect.objectContaining({ key: "window", state: "unbound" })] }),
    ]) }] });
    const label = /window weekly:.*used 34%.*\[view unbound,/;
    expect(result.content[0].text).toMatch(label);
    const notify = vi.fn();
    await command.handler(MUSE_PROVIDER, { ui: { notify } });
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(label), "info");
  } finally { reader.dispose(); }
});
