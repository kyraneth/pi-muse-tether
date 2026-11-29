import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const parse = (jsonl: string) => jsonl.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));

it.each(["unchanged", "changed instructions", "no session"])("print-mode queued follow-up: %s", async scenario => {
  const root = await mkdtemp(join(tmpdir(), "print-follow-up-"));
  const agent = join(root, "agent"), hostLog = join(root, "host.jsonl");
  await mkdir(agent);
  const child = promisify(execFile)(process.execPath, [resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
    "--offline", "--mode", "json", "-p", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-themes",
    "--provider", "pi-muse-tether", "--model", "echo", "--tools", "read",
    ...(scenario === "no session" ? ["--no-session"] : ["--session-dir", join(root, "sessions")]),
    "--system-prompt", "Synthetic instructions.", "-e", resolve("tests/print-follow-up-fixture.ts"), "Synthetic parent request."], {
    cwd: root,
    env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_MUSE_TETHER_LIVE: "0", FIXTURE_HOST_LOG: hostLog,
      FIXTURE_REWRITE_PREFIX: scenario === "changed instructions" ? "1" : "0" },
  });
  child.child.stdin!.end(); // Noninteractive Pi reads stdin through EOF.
  const { stdout } = await child;
  const assistants = parse(stdout).filter(row => row.type === "message_end" && row.message?.role === "assistant");
  expect(assistants.map(row => row.message.stopReason)).toEqual(["stop", "stop"]);
  const rows = parse(await readFile(hostLog, "utf8"));
  const inputs = rows.filter(row => row.kind === "input");
  expect(inputs).toHaveLength(2);
  expect(inputs[0].text).toBe("Synthetic parent request.");
  const sameHost = scenario === "unchanged";
  if (sameHost) {
    expect(inputs[1].id).toBe(inputs[0].id);
    expect(inputs[1].text).toBe("Synthetic child result.");
  } else {
    expect(inputs[1].id).not.toBe(inputs[0].id);
    expect(inputs[1].text).toContain('"text":"Synthetic parent request."');
    expect(inputs[1].text.endsWith("NEW USER REQUEST\nSynthetic child result.")).toBe(true);
  }
  expect(rows.map(row => row.kind)).toEqual(sameHost
    ? ["open", "input", "input", "close"]
    : ["open", "input", "close", "open", "input", "close"]);
});
