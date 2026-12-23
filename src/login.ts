import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { resolveMuseBinary } from "./qualification-records.js";

function runOfficial(binary: string, args: string[], cwd: string, signal: AbortSignal,
  readLine: (line: string, source: "stdout" | "stderr") => void) {
  signal.throwIfAborted();
  const { META_API_KEY: _, ...env } = process.env;
  // Keep the official auth location, but do not upgrade in the middle of sign-in.
  const group = process.platform !== "win32";
  const child = spawn(binary, args, { cwd, env: { ...env, MUSE_NO_AUTO_UPDATE: "1" },
    detached: group, stdio: ["ignore", "pipe", "pipe"] });
  const abort = () => {
    if (!child.pid) return;
    try { if (group) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  };
  signal.addEventListener("abort", abort, {once: true});
  for (const source of ["stdout", "stderr"] as const) {
    createInterface({input: child[source], crlfDelay: Infinity}).on("line", line => readLine(line.trim(), source));
  }
  return new Promise<number | null>((resolve, reject) => {
    // Wait for reaping and pipe closure, including when a launcher has a descendant.
    let startError: Error | undefined;
    child.once("error", error => { startError = error; });
    child.once("close", code => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) reject(signal.reason);
      else if (startError) reject(startError);
      else resolve(code);
    });
  });
}

function devicePrompt(update: (prompt: {url?: string; code?: string}) => void) {
  const pending = new Map<string, "url" | "code">();
  const prompt: {url?: string; code?: string} = {};
  return (line: string, source: "stdout" | "stderr") => {
    const expected = pending.get(source);
    pending.delete(source);
    if (line === "Open this page to sign in:") pending.set(source, "url");
    else if (line === "confirm this code matches:" || line === "and enter this code:") pending.set(source, "code");
    else if (expected === "url" && /^https:\/\/auth\.meta\.com\/[^\s\p{C}]+$/u.test(line)) {
      prompt.url = line; update(prompt);
    } else if (expected === "code" && /^[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(line)) {
      prompt.code = line; update(prompt);
    }
  };
}

export function registerMuseLogin(pi: ExtensionAPI, publishCatalogue: (binary: string, ctx: ExtensionCommandContext, signal: AbortSignal) => Promise<string>) {
  let active: AbortController | undefined;
  pi.on("session_shutdown", () => active?.abort());
  pi.registerCommand("muse-login", {description: "Sign in to Muse Code with your Meta account", async handler(args, ctx) {
    if (args.trim()) { ctx.ui.notify("Usage: /muse-login", "warning"); return; }
    let binary: string;
    try { binary = resolveMuseBinary(); }
    catch { ctx.ui.notify("Set PI_MUSE_TETHER_BINARY to an absolute path to the official Muse client.", "error"); return; }
    const terminal = `env -u META_API_KEY MUSE_NO_AUTO_UPDATE=1 '${binary.replaceAll("'", "'\\''")}' login`;
    if (!ctx.hasUI) { ctx.ui.notify(`Run the official sign-in in a terminal: ${terminal}`, "info"); return; }
    if (active) { ctx.ui.notify("Muse sign-in is already open.", "warning"); return; }
    const controller = active = new AbortController();
    const signal = ctx.signal ? AbortSignal.any([controller.signal, ctx.signal]) : controller.signal;
    let signedIn = false;
    try {
      const message = await ctx.ui.custom<string>((tui, _theme, keys, done) => {
        const text = new Text("Starting official Muse sign-in…\nEscape to cancel", 1, 0);
        const show = (message: string) => { text.setText(`${message}\nEscape to cancel`); tui.requestRender(); };
        const begin = async () => {
          const code = await runOfficial(binary, ["login"], ctx.cwd, signal, devicePrompt(prompt =>
            show(["Open this page to sign in to Muse:", prompt.url, prompt.code && `Device code: ${prompt.code}`].filter(Boolean).join("\n"))));
          if (code !== 0) throw new Error("Official login did not finish successfully");
          signedIn = true;
          // Starts synchronous invalidation immediately after sign-in, then one
          // registry-owned catalogue read. No allowance query or mint follows sign-in.
          const catalogue = publishCatalogue(binary, ctx, signal);
          show("Muse signed in. Checking available models…");
          const modelStatus = await catalogue.catch(() => "Catalogue readback: failed.");
          signal.throwIfAborted();
          return `Muse sign-in complete. ${modelStatus}\n`
            + "To explicitly read allowance, use /tether-usage pi-muse-tether refresh (may renew the official login).";
        };
        // A pre-aborted command can resolve before Pi mounts its component.
        void Promise.resolve().then(begin).then(done, () => done(""));
        return {render: width => text.render(width), invalidate: () => text.invalidate(), handleInput(data) {
          if (keys.matches(data, "tui.select.cancel") || data === "\x03") controller.abort();
        }};
      });
      if (signal.aborted) ctx.ui.notify(signedIn ? "Muse signed in; model lookup cancelled." : "Muse sign-in cancelled.", "info");
      else if (message) ctx.ui.notify(message, "info");
      else ctx.ui.notify(`Muse sign-in could not complete. The official terminal command is: ${terminal}`, "error");
    } finally {
      controller.abort();
      active = undefined;
    }
  }});
}
