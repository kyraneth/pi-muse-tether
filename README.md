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
- **Pi:** Tested with 1.5.0 and 1.6.0
- **Official client:** Muse Code 1.4.14 or newer. Tested through 1.4.25. Newer clients run by default.
- **Account:** An active Meta Muse Code subscription

## Install and sign in

```sh
pi install npm:pi-muse-tether
PI_MUSE_TETHER_LIVE=1 pi
```

1. Run `/muse-login` in Pi or `muse login` in a terminal.
2. Open the Meta link, check the device code and approve in your browser. In Pi, press Escape to cancel.
3. Run `/muse-doctor refresh`, then open `/model` and choose a model under **pi-muse-tether**.

Keep `PI_MUSE_TETHER_LIVE=1` set every time you start Pi. Otherwise you’ll see only the offline `echo` test model.

## Commands, tools and settings

The tether adds no model tools to Pi. You can optionally let Muse search the web itself.

| In Pi | When to use it |
| --- | --- |
| `/muse-login` | Sign in and see your plan and models when Muse reports them. |
| `/muse-doctor` | Check versions, features and model discovery without calling a model. |
| `/muse-doctor refresh` | Update the model picker after signing in or when models change. |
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

The picker uses Muse’s model list, context and output limits, and thinking levels. Unsupported levels are refused before sending.

Choose the plain model ID for **Normal** or an ID ending in `-contributor` for **Contributor** where offered. Spark 1.2, Wonder 1.0 and Wonder Full 1.0 offer both. Ember 1.1 is Normal only.

**Exception: Spark 1.3 is Contributor only.** Both `muse-spark-1.3` (the old name) and `muse-spark-1.3-contributor` select Contributor mode.

## Usage and limits

- **Quota:** Check Pi’s footer for the current usage window and weekly percentage. When you run out, Pi stops and shows the reset time if available.
- **Tokens and cost:** Pi records reported counts even on unverified clients, but flags them. Missing or conflicting counts stay unknown. Prices are Meta API estimates from Pi’s catalog, not subscription charges. If no rate is listed, the cost is unknown.
- **Long conversations:** The tether splits long history and summaries into parts. Turn off native search if a replay needs to be split.
- **Tool results:** Muse may replace sensitive-looking text with `[REDACTED]`, mark shortened output with `<truncated-output>` or omit images from failed tools. Don’t rely on it seeing GIFs, WebP or every image in a group.
- **Timeouts and retries:** Muse allows an hour per Pi tool. If it times out, Muse continues without replaying a late result. Muse may retry server errors itself. Pi shows those retries.

## Privacy and terms

Muse Code manages your login in `~/.config/muse/auth.json` or `$XDG_CONFIG_HOME/muse/auth.json`. The tether links that file into a private temporary configuration without reading or copying credentials. It removes `META_API_KEY` from the client environment.

The default request log, `~/.local/state/pi-muse-tether/requests.jsonl`, records timing, token counts, retries and refusals, not prompts, tool contents, images or credentials. The model list is cached in `~/.cache/pi-muse-tether/catalogue.json` and client test records in `~/.local/share/pi-muse-tether/qualifications/`.

This independent project isn’t affiliated with Meta or Muse. It uses the official client and [Meta’s SDK](https://github.com/meta-models/muse-code-sdk), not private APIs. Review the Muse Code terms before use.

## Troubleshooting

- **Only `Muse echo (offline fixture)` appears:** Start with `PI_MUSE_TETHER_LIVE=1 pi`, sign in and run `/muse-doctor refresh`.
- **A model you expect is missing after `/muse-doctor refresh`:** The refresh shows only what the Muse client currently holds. Opening and closing the official Muse Code app once, without sending a prompt, has refreshed its list; this isn’t guaranteed. See [client lifecycle](https://github.com/kyraneth/pi-muse-tether/blob/main/docs/CLIENT-LIFECYCLE.md).
- **Empty catalogue on some cloud networks:** Try `muse exec` directly. If it also fails on IPv6, try IPv4 or another network.
- **Client not found or `Muse binary must be absolute`:** Set `PI_MUSE_TETHER_BINARY` to the executable’s absolute path.
- **Client version refused:** Check `/muse-doctor`. Update clients older than 1.4.14. For clients above 1.4.25, unset `PI_MUSE_TETHER_STRICT_VERSION` if you accept an untested version.
- **`MUSE_FRAME_TOO_LARGE`:** Reduce the message or attachment. Each part sent to Muse must fit within 10 MiB, including formatting. The current message can’t be split.

## Versions

**0.2.13** keeps turns running when Muse cuts a large tool result and retains the original result in Pi’s session journal. [Changelog](https://github.com/kyraneth/pi-muse-tether/blob/main/CHANGELOG.md) · [Releases](https://github.com/kyraneth/pi-muse-tether/releases)

Part of the Pi tether family:

- [pi-tether-core](https://github.com/kyraneth/pi-tether-core) — shared library for building Pi tethers.
- [pi-agy-tether](https://github.com/kyraneth/pi-agy-tether) — Google Antigravity through `agy`.
- [pi-claude-tether](https://github.com/kyraneth/pi-claude-tether) — Claude through Claude Code.
- [pi-mistral-vibe-tether](https://github.com/kyraneth/pi-mistral-vibe-tether) — Mistral through Vibe.
- [pi-refuseless](https://github.com/kyraneth/pi-refuseless) (`pi-refuseless-tether` on npm) — Refuseless models and credits with an API key.

## License

[MIT](https://github.com/kyraneth/pi-muse-tether/blob/main/LICENSE)
