import { expect, it, vi } from "vitest";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerMuseExtension } from "../index.js";

vi.mock("../src/host.js", { spy: true });
import { discoverMuseCatalog } from "../src/host.js";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];

async function withCommand(run: (command: Command, trace: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "muse-login-test-"));
  const bin = join(dir, "muse"), trace = join(dir, "calls");
  await writeFile(bin, `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(process.env.TRACE, JSON.stringify([process.argv.slice(2), process.pid, Object.hasOwn(process.env, 'META_API_KEY'), process.env.MUSE_AUTH_PATH, process.env.MUSE_NO_AUTO_UPDATE]) + '\\n');
if (process.argv[2] === 'usage') {
  console.log(JSON.stringify({tier:'example-plan',ignored:'never display this field'}));
} else {
  process.stderr.write('not a user-facing diagnostic\\nOpen this page to sign in:\\n  https://auth.meta.com/');
  setImmediate(() => {
    process.stderr.write('device?example=1\\nconfirm this code matches:\\n  ABCD-2345\\n');
    if (process.env.LOGIN_CODE) process.stderr.write('and enter this code:\\n  ' + process.env.LOGIN_CODE + '\\n');
    if (process.env.LOGIN_CASE === 'wait') fs.watch(process.env.TRACE, () => {}); // Stay alive until cancellation.
  });
}
`);
  await chmod(bin, 0o700);
  vi.stubEnv("TRACE", trace);
  vi.stubEnv("PI_MUSE_TETHER_LIVE", "0");
  vi.stubEnv("PI_MUSE_TETHER_BINARY", bin);
  vi.stubEnv("MUSE_AUTH_PATH", join(dir, "auth.json"));
  vi.stubEnv("META_API_KEY", "unused-test-value");
  const commands = new Map<string, Command>();
  try {
    await registerMuseExtension({registerCommand: (name: string, command: Command) => commands.set(name, command),
      on: () => {}, registerProvider: () => {}} as unknown as ExtensionAPI);
    expect(commands.has("muse-login"), "the extension must register /muse-login").toBe(true);
    await run(commands.get("muse-login")!, trace);
  } finally {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
}

function ui(hasUI: boolean, cancel = false, onDevicePrompt?: () => void) {
  const visible: string[][] = [];
  const notify = vi.fn();
  const context = {hasUI, cwd: process.cwd(), ui: {notify,
    custom: (factory: Function) => new Promise(resolve => {
      const component = factory({requestRender() {
        const lines: string[] = component.render(160);
        visible.push(lines);
        if (lines.join("\n").includes("ABCD-2345")) {
          onDevicePrompt?.();
          if (cancel) component.handleInput("\x1b");
        }
      }}, null, {matches: (key: string, action: string) => key === "\x1b" && action === "tui.select.cancel"}, resolve);
    }),
  }} as unknown as Parameters<Command["handler"]>[1];
  return {context, notify, visible};
}

it("shows the vendor device prompt, suppresses arbitrary output and reaps the child before returning on Escape", async () => {
  await withCommand(async (command, trace) => {
    vi.stubEnv("LOGIN_CASE", "wait");
    const {context, visible, notify} = ui(true, true);
    await command.handler("", context);
    const [[args, pid, keyPresent, auth, noUpdate]] = (await readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(args).toEqual(["login"]);
    expect(keyPresent).toBe(false);
    expect(auth).toBe(process.env.MUSE_AUTH_PATH);
    expect(noUpdate).toBe("1");
    expect(visible.flat().join("\n")).toContain("https://auth.meta.com/device?example=1");
    expect(visible.flat().join("\n")).not.toContain("not a user-facing diagnostic");
    expect(notify).toHaveBeenCalledWith("Muse sign-in cancelled.", "info");
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    expect(discoverMuseCatalog).not.toHaveBeenCalled();
  });
});

it("reports only official plan and model data without making a model turn", async () => {
  await withCommand(async (command, trace) => {
    vi.mocked(discoverMuseCatalog).mockResolvedValue({source:"providerCatalog", providerId:"meta", profileId:"example",
      models:[{providerId:"meta", modelId:"muse-ember-1.1", displayLabel:"Ember", contextLimit:1000, outputLimit:100,
        variants:["minimal"], defaultReasoningEffort:"minimal"}]} as never);
    const {context, notify} = ui(true);
    await command.handler("", context);
    expect((await readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line)[0])).toEqual([["login"], ["usage", "--json"]]);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("Muse plan: example-plan"), "info");
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("muse-ember-1.1"), "info");
    expect(notify.mock.calls.flat().join(" ")).not.toContain("never display this field");
  });
});

it("shows command usage instead of launching with an argument", async () => {
  await withCommand(async (command, trace) => {
    const {context, notify} = ui(true);
    await command.handler("unexpected", context);
    expect(notify).toHaveBeenCalledWith("Usage: /muse-login", "warning");
    await expect(readFile(trace)).rejects.toMatchObject({code:"ENOENT"});
    expect(discoverMuseCatalog).not.toHaveBeenCalled();
  });
});

it("refuses a second sign-in while the first is active", async () => {
  await withCommand(async (command, trace) => {
    vi.stubEnv("LOGIN_CASE", "wait");
    const controller = new AbortController();
    const ready = Promise.withResolvers<void>();
    const first = ui(true, false, ready.resolve);
    const running = command.handler("", {...first.context, signal:controller.signal});
    try {
      await Promise.race([ready.promise, running.then(() => {
        throw new Error("First sign-in ended before opening the device prompt");
      })]);
      // Only the first fixture holds open. A wrongly admitted second sign-in
      // can complete rather than blocking the test on the intentionally open first.
      vi.stubEnv("LOGIN_CASE", undefined);
      vi.mocked(discoverMuseCatalog).mockResolvedValue(undefined as never);
      const {context, notify} = ui(true);
      await command.handler("", context);
      expect(notify).toHaveBeenCalledWith("Muse sign-in is already open.", "warning");
      expect((await readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line)[0]))
        .toEqual([["login"]]);
      expect(discoverMuseCatalog).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await running;
    }
  });
});

it.each(["abcd-2345", "ABcd2345"])("does not display a lowercase-containing device code: %s", async code => {
  await withCommand(async (command) => {
    vi.stubEnv("LOGIN_CODE", code);
    vi.mocked(discoverMuseCatalog).mockResolvedValue(undefined as never);
    const {context, visible, notify} = ui(true);
    await command.handler("", context);
    const shown = visible.flat().join("\n");
    expect(shown).toContain("Device code: ABCD-2345");
    expect(shown).not.toContain(code);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("Muse sign-in complete."), "info");
  });
});

it("prints the official terminal command without launching in a non-interactive Pi session", async () => {
  await withCommand(async (command, trace) => {
    const {context, notify} = ui(false);
    await command.handler("", context);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining(`'${process.env.PI_MUSE_TETHER_BINARY}' login`), "info");
    await expect(readFile(trace)).rejects.toMatchObject({code:"ENOENT"});
  });
});
