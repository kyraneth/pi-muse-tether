import { registerMuseExtension } from "../index.js";
import { createMuseProvider } from "../src/provider.js";
import { openFixtureHost } from "./fixture-host.js";

export default async function (pi: Parameters<typeof registerMuseExtension>[0]) {
  let submitted = false;
  pi.on("turn_start", () => {
    if (submitted) return;
    submitted = true;
    pi.sendMessage({ customType: "fixture-follow-up", content: "Synthetic child result.", display: false },
      { deliverAs: "followUp", triggerTurn: true });
  });
  if (process.env.FIXTURE_REWRITE_PREFIX === "1") {
    let request = 0;
    pi.on("before_provider_request", ({ payload }: any) => ({ ...payload, systemPrompt: `Synthetic request ${++request}` }));
  }
  await registerMuseExtension(pi, createMuseProvider({
    promptModes: ["replace"], promptMode: "replace", instructionMechanisms: ["fixture"], openHost: openFixtureHost,
  }));
}
