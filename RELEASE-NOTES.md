# pi-muse-tether 0.3.1

## What changed

- Steering a Muse-backed turn right after a tool call no longer loses the next tool's result. Before, Muse could replace it with “Tool call continues in the background.” and Pi stopped the turn. Pi now sends the steer first and hands back tool results only once Muse has answered it. Pi still never accepts that placeholder as a tool result.
- If Muse refuses the steer, the tool results still go through. Pi shows a notice and sends the steer once as the next turn, with the same reasoning level and limits. If the turn ends first on an abort, an error or a refusal that stops it, Pi reports the steer as undelivered. If Pi can't tell whether Muse received a steer, it warns you and never resends it.
- If passing a Muse tool call to Pi or reading back a stored tool result fails, the turn now ends with a visible error instead of waiting forever.

**Upgrading:** No sign-in or settings changes. This release still uses `pi-tether-core` 0.1.7 and `@muse-code/sdk` 1.4.14. Muse Code 1.5.x support is unchanged from 0.2.13: large-result truncation handling is qualified for `1.5.0-R11039.1` and `1.5.1-R11278.1`, and `PI_MUSE_TETHER_STRICT_VERSION=1` still refuses clients newer than 1.4.25. The steering fix was tested live with `1.5.1-R11278.1`. The 0.3.0 known limit below, for requests that send no usage frame, still applies.

## Installation check

In one isolated Pi agent directory: install this package build, start Pi with `PI_MUSE_TETHER_LIVE=1`, run `/muse-doctor refresh`, and check that `muse-ember-1.1` was published. Exit Pi, then verify a fresh headless launch with a subagent-style model scope:

```sh
PI_MUSE_TETHER_LIVE=1 pi --offline -p --no-tools \
  --model pi-muse-tether/muse-ember-1.1 --models pi-muse-tether/muse-ember-1.1 \
  'Reply with the word LARCH'
```

Count the install as verified only after the new process replies `LARCH` through Muse. A package install or a picker listing alone does not establish that headless requests work.

## Previous release: 0.3.0

- Find Muse models in Pi’s picker or run `/muse-doctor refresh`. Pi uses its saved model list on startup without opening Muse. `/muse-login` updates that list when sign-in finishes. Unknown API prices stay unknown.
- Run `/tether-usage pi-muse-tether` for the last observed allowance, or `/tether-usage pi-muse-tether refresh` for a fresh reading. A full allowance meter warns without blocking. Muse can still refuse a request.
- When a reply uses several model steps, Pi uses the final step’s tokens for context size and keeps estimated spend across the reply in the usage record. This release uses `pi-tether-core` 0.1.7.

**Upgrading:** No sign-in or settings changes are expected. The old `~/.cache/pi-muse-tether/catalogue.json` is left untouched and no longer used.

**Known limit:** If Muse sends no usage frame at all for a request, the tether cannot detect or count it. The recorded cost is then only a lower bound and cannot be marked partial, and Pi’s context size follows the last request that sent an identifiable usage frame.
