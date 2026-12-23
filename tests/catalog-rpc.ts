import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

/** Prime a private Pi store through the shipped refresh command, never by
 * copying or fabricating a production store. The fixture owns all vendor I/O. */
export async function refreshFixtureCatalogue(pi: string, entry: string, env: NodeJS.ProcessEnv, cwd: string) {
  const child = spawn(pi, ["--offline", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-approve", "--no-session", "--no-tools",
    "--mode", "rpc", "--model", "pi-muse-tether/echo", "-e", entry], { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
  const done = once(child, "close");
  let stderr = "", stdout = "", outcome = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  child.stdin.on("error", () => {});
  child.stdin.write(JSON.stringify({ type: "prompt", id: "refresh", message: "/muse-doctor refresh" }) + "\n");
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      stdout += line + "\n";
      const event = JSON.parse(line);
      if (event.method === "notify" && event.message?.includes('"outcome":')) {
        outcome = JSON.parse(event.message).catalogue.outcome;
        break;
      }
      if (event.method === "confirm" || event.method === "notify" && event.message?.includes("Muse doctor could not complete") ||
          event.type === "response" && !event.success) break;
    }
  } finally { child.stdin.end(); await done; }
  return { code: (await done)[0], outcome, stderr, stdout };
}
