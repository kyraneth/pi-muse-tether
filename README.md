# pi-muse-tether

Use your Meta Muse Code subscription in [Pi](https://pi.dev) through the official Muse Code client in an empty temporary workspace; Pi runs your tools and keeps your history, with Pi's system prompt preserved, plus the client's own guidance.

## How it works

- **Client:** Uses the official Muse Code client.
- **Access:** Uses your Meta Muse Code subscription.
- **System prompt:** Preserves Pi's system prompt text byte for byte.
- **Client guidance:** The client adds its own instructions or context.
- **Tools:** Pi runs your tools.
- **History:** Pi keeps your conversation history.
- **Workspace:** The client starts in an empty temporary workspace.

Muse doesn’t load your project’s own rules files or run its built-in skills and workflows. Pi runs tool requests in **your working directory** with your usual checks, saves the results and sends them back. Muse’s own workspace, permissions and memory context remain even in the default replacement mode. If a client doesn’t support replacement, the tether can append the Pi instructions instead and reports the change. [Prompt and client details](docs/DETAILS.md)

Start Pi with `PI_MUSE_TETHER_LIVE=1` to use live models.

```mermaid
flowchart LR
  Pi["Pi"] -->|prompt| Tether["pi-muse-tether"]
  Tether --> Client["Muse Code"]
  Client <--> Service["Meta Muse"]
  Client -->|tool request| Tether
  Tether -->|run in Pi| Pi
```

Follow-ups can reuse the same client, including in print mode with saved history. Restarting Pi opens a new client and replays your history without reusing the prompt cache.

## Requirements

- **Node.js:** 24 or newer
- **Pi:** 1.10.0 for the native model catalogue
- **Official client:** Muse Code 1.4.14 or newer. Tested through 1.4.25. Newer clients run by default.
- **Account:** An active Meta Muse Code subscription

## Install and sign in

```sh
pi install npm:pi-muse-tether
PI_MUSE_TETHER_LIVE=1 pi
```

1. Run `/muse-login` in Pi or `muse login` in a terminal.
2. Open the Meta link, check the device code and approve in your browser. In Pi, press Escape to cancel.
3. After `/muse-login` confirms the picker update, open `/model` and choose a model under **pi-muse-tether**. If you signed in from a separate terminal, or sign-in succeeded but the picker update did not, use `/muse-doctor refresh` once the official client is signed in to load the list into Pi.

The current picker list stays available while sign-in is pending. Only a successful sign-in replaces it; if Pi already refreshed after sign-in, the command reports what is in the picker. `/muse-doctor` shows the last sign-in readback outcome in this Pi session.

Keep `PI_MUSE_TETHER_LIVE=1` set every time you start Pi. Otherwise you’ll see only the offline `echo` test model.

### First start after upgrading

The old tether cache is not imported. If Pi’s store has no Muse entry yet, `--list-models` shows only `echo` for this provider, and cold `pi -p --model pi-muse-tether/<id>` cannot use a live Muse model. Before using cold print or automated launches, open Pi with live Muse enabled and run `/muse-doctor refresh` once. `/muse-login` also publishes the list if you need to sign in. The next cold launch can restore the saved rows without discovery. If no live Muse rows can be restored, an explicit `--model` or provider-scoped `--models` selection gets a discovery hint on stderr. If Pi rejects a store before calling the extension, only Pi’s own error is shown.

Pi 1.10.0 also starts a background model refresh after the interactive screen opens, unless you use `--offline`. This runs after initial model selection, and Pi aborts the attempt after 15 seconds (`dist/modes/interactive/interactive-mode.js:940–948` in Pi 1.10.0). Use the explicit refresh and check its result when preparing a cold launch.

**Local SDK handoff.** The official Muse SDK owns the stdio queue and has no public pre-write hook. The tether checks live Pi provider composition, cancellation and the request lifecycle immediately before entering the SDK, with plain request data. SDK command retries are disabled; a new attempt has to pass the tether’s checks. Once the SDK’s public API accepts a request, a queued request—including discovery or a potentially spend-bearing `turn/start`—may still be written after a registry or lifecycle change, without another check or any guarantee of cancellation. A Pi registry change cannot redirect the fixed local stdio handoff or move credential headers. That is not a guarantee of zero stale writes or zero spend.

### Verify an install for headless use

Use the **same isolated Pi agent directory** for all three steps. Installation is verified only when the final process answers through Muse.

1. Install the package build (`pi install npm:pi-muse-tether` for the published build).
2. Open `PI_MUSE_TETHER_LIVE=1 pi`. Run `/muse-doctor refresh` and check that it reports success and lists `muse-ember-1.1`. Exit Pi.
3. Launch a fresh headless Pi process with the scope a subagent uses. The expected answer is `LARCH`:

   ```sh
   PI_MUSE_TETHER_LIVE=1 pi --offline -p --no-tools \
     --model pi-muse-tether/muse-ember-1.1 --models pi-muse-tether/muse-ember-1.1 \
     'Reply with the word LARCH'
   ```

## Commands, tools and settings

The tether adds no model tools to Pi. You can optionally let Muse search the web itself.

| In Pi | When to use it |
| --- | --- |
| `/muse-login` | Sign in and see models when Muse reports them. |
| `/tether-usage pi-muse-tether [refresh]` | Show observed allowance. Add `refresh` for an explicit vendor read, which may renew the official login. |
| `/muse-doctor` | Check versions, features and model discovery without calling a model. |
| `/muse-doctor refresh` | Update the picker from the official client. If a previously listed model is missing from this reply, Pi asks before removing it. |
| `/muse-doctor ledger` | See counts by event type and by model, excluding test and legacy records. |
| `/muse-doctor qualify [build] [--live]` | Check the installed client offline. Add `--live` and confirm in Pi to test parallel tools with real model requests in an isolated session. |

Set environment variables before starting Pi.

| Variable | Effect |
| --- | --- |
| `PI_MUSE_TETHER_LIVE=1` | Enable live models. |
| `PI_MUSE_TETHER_BINARY` | Give the absolute path to `muse` if it’s not at `~/.local/bin/muse`. |
| `PI_MUSE_TETHER_NATIVE_SEARCH=1` | Enable Muse web search. Pi shows queries and reported source titles and URLs. |
| `PI_MUSE_TETHER_STRICT=1` | Refuse native search and stop instead of warning when Muse reports a shortened reply. |
| `PI_MUSE_TETHER_STRICT_VERSION=1` | Reject clients newer than 1.4.25. |

### Details

Use `PI_MUSE_TETHER_LEDGER_PATH` for an absolute request log path and `PI_MUSE_TETHER_QUALIFICATION_HOME` for a custom client test directory.

Pi runs tools one at a time unless the exact client build has passed [parallel tool checks](https://github.com/kyraneth/pi-muse-tether/blob/main/docs/CLIENT-QUALIFICATION.md) and the running client supports them. A version number alone isn’t enough.

## Models

The picker uses Muse’s model list, context and output limits, and thinking levels. Muse reports a catalogue profile, not an account identity, and does not attest that the reply is complete. Pi keeps the display list as **unbound and provisional** between sign-ins; there is no offline account check. A restart can display a former account’s rows. The tether checks the selected route with the current official serving client before sending; a stored row is not permission to use a model.

Use `/muse-doctor` to see each model’s `liveCheck` requirement: `provisional`, or `retainedOmission` when the picker still holds a model marked “not in latest reply.” It also shows whether Pi’s provider composition is pending, clear or refused. Do not configure this provider through `models.json`: overrides on managed rows cause refusal. Foreign-API rows defined there are unmanaged. The tether does not supply or accept Pi-side authentication headers; the official Muse client handles its own login.

Choose the plain model ID for **Normal** or an ID ending in `-contributor` for **Contributor** where offered. Spark 1.2, Wonder 1.0 and Wonder Full 1.0 offer both. Ember 1.1 is Normal only.

**Exception: Spark 1.3 is Contributor only.** Both `muse-spark-1.3` (the old name) and `muse-spark-1.3-contributor` select Contributor mode.

## Usage and limits

- **Quota:** Check Pi’s footer for the current usage window and weekly percentage. When you run out, Pi stops and shows the reset time if available.
- **Tokens and cost:** The tether records reported counts even on unverified clients, but flags them. Missing or conflicting counts stay unknown. Prices are Meta API estimates from exact Pi catalogue matches, not subscription charges. A picker row marked `(pricing unknown)` records no price estimate. Pi 1.10.0’s own footer and `/session` can treat unknown cost as zero or omit it from the subtotal; consult the tether usage record instead.
- **Long conversations:** The tether splits long history and summaries into parts. Turn off native search if a replay needs to be split.
- **Tool results:** Muse may replace sensitive-looking text with `[REDACTED]`, mark shortened output with `<truncated-output>` or omit images from failed tools. Don’t rely on it seeing GIFs, WebP or every image in a group.
- **Timeouts and retries:** Muse allows an hour per Pi tool. If it times out, Muse continues without replaying a late result. Muse may retry server errors itself. Pi shows those retries.

## Privacy and terms

Muse Code manages your login in `~/.config/muse/auth.json` or `$XDG_CONFIG_HOME/muse/auth.json`. The tether links that file into a private temporary configuration without reading or copying credentials. It removes `META_API_KEY` from the client environment.

The default request log, `~/.local/state/pi-muse-tether/requests.jsonl`, records timing, token counts, retries and refusals, not prompts, tool contents, images or credentials. The provisional model list lives in Pi’s own models store. Client qualification records remain in `~/.local/share/pi-muse-tether/qualifications/`.

This independent project isn’t affiliated with Meta or Muse. It uses the official client and [Meta’s SDK](https://github.com/meta-models/muse-code-sdk), not private APIs. Review the Muse Code terms before use.

## Troubleshooting

- **Only `Muse echo (offline fixture)` appears:** Start with `PI_MUSE_TETHER_LIVE=1 pi`, sign in and run `/muse-doctor refresh`.
- **A model you expect is missing after `/muse-doctor refresh`:** The refresh shows only what the Muse client currently holds. Opening and closing the official Muse Code app once, without sending a prompt, has refreshed its list; this isn’t guaranteed. See [client lifecycle](https://github.com/kyraneth/pi-muse-tether/blob/main/docs/CLIENT-LIFECYCLE.md).
- **Empty catalogue on some cloud networks:** Try `muse exec` directly. If it also fails on IPv6, try IPv4 or another network.
- **Client not found or `Muse binary must be absolute`:** Set `PI_MUSE_TETHER_BINARY` to the executable’s absolute path.
- **Client version refused:** Check `/muse-doctor`. Update clients older than 1.4.14. For clients above 1.4.25, unset `PI_MUSE_TETHER_STRICT_VERSION` if you accept an untested version.
- **`MUSE_FRAME_TOO_LARGE`:** Reduce the message or attachment. Each part sent to Muse must fit within 10 MiB, including formatting. The current message can’t be split.

## Versions

**0.3.0** moves Muse discovery into Pi’s picker, makes a full allowance meter a warning rather than a block, and shows context size from the final model step rather than the reply’s total spend. [Changelog](https://github.com/kyraneth/pi-muse-tether/blob/main/CHANGELOG.md) · [Releases](https://github.com/kyraneth/pi-muse-tether/releases)

Part of the Pi tether family:

- [pi-tether-core](https://github.com/kyraneth/pi-tether-core) — shared library for building Pi tethers.
- [pi-agy-tether](https://github.com/kyraneth/pi-agy-tether) — Google Antigravity through `agy`.
- [pi-claude-tether](https://github.com/kyraneth/pi-claude-tether) — Claude through Claude Code.
- [pi-mistral-vibe-tether](https://github.com/kyraneth/pi-mistral-vibe-tether) — Mistral through Vibe.
- [pi-refuseless](https://github.com/kyraneth/pi-refuseless) (`pi-refuseless-tether` on npm) — Refuseless models and credits with an API key.

## License

[MIT](https://github.com/kyraneth/pi-muse-tether/blob/main/LICENSE)
