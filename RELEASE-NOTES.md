# pi-muse-tether 0.3.0

## What changed

- Find Muse models in Pi’s picker or run `/muse-doctor refresh`. Pi uses its saved model list on startup without opening Muse. `/muse-login` updates that list when sign-in finishes. Unknown API prices stay unknown.
- Run `/tether-usage pi-muse-tether` for the last observed allowance, or `/tether-usage pi-muse-tether refresh` for a fresh reading. A full allowance meter warns without blocking. Muse can still refuse a request.
- When a reply uses several model steps, Pi uses the final step’s tokens for context size and keeps estimated spend across the reply in the usage record. This release uses `pi-tether-core` 0.1.7.

**Upgrading:** No sign-in or settings changes are expected. The old `~/.cache/pi-muse-tether/catalogue.json` is left untouched and no longer used.

**Known limit:** If Muse sends no usage frame at all for a request, the tether cannot detect or count it. The recorded cost is then only a lower bound and cannot be marked partial, and Pi’s context size follows the last request that sent an identifiable usage frame.

## Installation check

In one isolated Pi agent directory: install this package build, start Pi with `PI_MUSE_TETHER_LIVE=1`, run `/muse-doctor refresh`, and check that `muse-ember-1.1` was published. Exit Pi, then verify a fresh headless launch with a subagent-style model scope:

```sh
PI_MUSE_TETHER_LIVE=1 pi --offline -p --no-tools \
  --model pi-muse-tether/muse-ember-1.1 --models pi-muse-tether/muse-ember-1.1 \
  'Reply with the word LARCH'
```

Count the install as verified only after the new process replies `LARCH` through Muse. A package install or a picker listing alone does not establish that headless requests work.

## Previous release: 0.2.13

Muse Code 1.5.x cuts large tool results down to about 31.8 KB. Before this update, that could stop a turn with “text projection mismatch.” Pi now accepts the shortened result and continues. Muse shows the model that it got only part of the result; Pi tells you which tool was cut and how many bytes Muse showed and omitted. Pi keeps the full result in the session journal. The model can ask for a smaller page or a filtered result if it needs more.

This truncation handling is qualified for Muse Code `1.5.0-R11039.1` and `1.5.1-R11278.1`. That does not qualify native parallel tool batching or change the strict tested-version policy. Historical failures immediately after a steer message are still being investigated.

This hotfix also fixes the installed-package smoke test when it starts from an empty npm cache. It still uses `pi-tether-core` 0.1.4 and `@muse-code/sdk` 1.4.14.
