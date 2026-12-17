# cursor-for-opencode

> **`refined`** is an enhancement branch of
> [oakimov/cursor-opencode-provider](https://github.com/oakimov/cursor-opencode-provider/tree/46b9ed15e5ad940ae1978d76f951652e3ed84e18)
> by Oleksiy Akimov, under the [MIT license](LICENSE). `0.10.1` is this branch's own
> version. Build it from source; this branch does not publish to npm. See the [changelog](CHANGELOG.md).

Use [Cursor](https://cursor.com) subscription models from [OpenCode](https://opencode.ai) by speaking Cursor's Connect-RPC agent protocol.

AI SDK `LanguageModelV3` provider plus an OpenCode plugin for auth and model discovery. Runs encode/decode Cursor's protobuf agent protocol over HTTP/2 — not a generic chat-completions API.

## What `refined` changes

Compared with upstream `main` at [`46b9ed15`](https://github.com/oakimov/cursor-opencode-provider/tree/46b9ed15e5ad940ae1978d76f951652e3ed84e18),
which already includes fixes that are not in the npm `0.10.0` release. The provider id
`cursor`, plugin id `cursor.provider`, model ids, credentials and existing sessions are
unchanged. Model quality and speed come from Cursor and are not affected.

### Highlights

| Area | Upstream | `refined` |
|---|---|---|
| **Thinking display** | Unmarked thinking before text can become a visible reply; long thinking can be timed as a few milliseconds | Only `narration: true` is shown as text; other thinking stays folded and is timed from its first delta |
| **Other providers** | Loading the plugin moves MCP tools out of Code Mode for every provider; Cursor-only request options can reach other providers | OpenCode keeps control of tool placement; Cursor options and the image save tool stay on Cursor requests |
| **Generated images** | Two images saved under one name: the second overwrites the first | The second moves to `<name>-<hash12>`, asks permission again, and Cursor is told the real path |
| **Switching models** | Without a Cursor checkpoint, another model's tool results can be missing from the rebuilt history | Completed results, errors and interruptions are kept in order as history |
| **Tool permissions** | The tool catalog is fixed with the conversation | Every request uses its current tools and permissions; revoked tools are refused |
| **Cancel and reconnect** | Late output from a withdrawn tool can be treated as completed | Withdrawn calls stay withdrawn; replay happens only when history accounts for every effect |

The first three are also proposed upstream in
[#288](https://github.com/oakimov/cursor-opencode-provider/pull/288),
[#285](https://github.com/oakimov/cursor-opencode-provider/pull/285) and
[#289](https://github.com/oakimov/cursor-opencode-provider/pull/289). The diagrams below are illustrations, not screenshots.

#### Thinking stays thinking

<img src="assets/refined/reasoning-display.png" width="720" alt="Upstream shows a long thinking block timed at 2 ms as the reply; refined folds it into one reasoning row timed at 41 seconds above a short answer">

In one replayed tool step, 5,386 characters of reasoning appeared above a 102-character
message. `refined` shows the 102-character message and keeps the reasoning folded.

#### Cursor no longer changes other providers

<img src="assets/refined/provider-isolation.png" width="720" alt="Upstream pushes extra MCP tool definitions and Cursor-only options into a Copilot request; refined keeps them inside Cursor and Code Mode">

In one measured setup, loading upstream added 32 MCP tool definitions (about 8.7k tokens
by the host's estimate) to Copilot requests. Cursor-only flags could also make another
provider reject a request, for example `opencodeCompaction: Extra inputs are not permitted`.

#### Same-named images are both kept

<img src="assets/refined/same-name-images.png" width="720" alt="Two images saved as assets/fox.png: upstream keeps only the second; refined keeps fox.png and fox-hash.png">

A save never overwrites. Success is reported only from this provider's own save receipt,
and bytes that are not a PNG, JPEG, GIF or WebP image are refused.

#### History survives a model switch

<img src="assets/refined/model-switch-history.png" width="720" alt="After switching from Copilot to Cursor, upstream can lose the read and test results; refined carries them in order">

Private reasoning and signatures from other models are left out. The current request stays separate from history.

<details>
<summary><b>All changes compared with upstream</b></summary>

#### Display

| Behavior | Upstream | `refined` |
|---|---|---|
| Thinking timer | Can start late and show a few milliseconds | Starts at the first nonempty delta and ends at the next boundary |
| Progress notes | Inferred from the thinking style | Only an explicit `narration: true` marker; missing, false or malformed markers stay reasoning |
| Ordinary assistant text | Shown | Shown, independent of the marker |
| Tool-free titles and summaries | — | Never promote thinking |

#### Multiple providers

| Behavior | Upstream | `refined` |
|---|---|---|
| MCP tool placement | Plugin moves MCP tools into the shared AI SDK catalog | OpenCode decides; Cursor finds nested tools through Code Mode `execute` |
| Cursor request flags and tool metadata | Can be added to other providers' requests | Added to Cursor requests only |
| `cursor_image_save` | Advertised to every model | Removed from other providers' tool lists |
| Old Cursor edit notices in history | — | Projected as text for other providers |

#### Tools and permissions

| Behavior | Upstream | `refined` |
|---|---|---|
| Tool definitions | Taken from the frozen conversation prefix | The prefix keeps continuity; each request, including continuations, supplies live definitions |
| Revoked or retired tools | Older state can still resolve them | Refused; a revoked bare name never maps to another tool |
| MCP servers with similar names | Shorter prefixes can match | The longest exact server prefix wins |
| Empty or disabled catalog | — | Returns no tools |

#### Images and file writes

| Behavior | Upstream | `refined` |
|---|---|---|
| Pasting or reading an image | Can be copied into the cache `assets/` folder | Stays in the conversation; opt in with `copyInputImages: true` |
| Same-name saves | Overwrite | New name, permission asked again, real path reported |
| Save success | Can follow a tool's text reply | Requires this provider's receipt for that image and session |
| Write kind (`WriteArgs.part_of_another_tool_call`) | Not read | Read from the raw field; unknown or conflicting values are refused |
| Non-image binary writes | Can be staged as an image | Refused |
| Text write size reported to Cursor | Length of the host's message | Real file size |
| Reading a copy that was not saved | Can return an older file with that name | Returns the attachment while held, otherwise fails |

#### History, cancellation and recovery

| Behavior | Upstream | `refined` |
|---|---|---|
| Other models' tool results on the first switch | Can be missing | Kept in order, including errors and interruptions |
| Withdrawn tool calls | Late output can count as completed | Stay withdrawn; late output excluded |
| Late search replies after Stop | — | Ignored only for one strictly matched cancellation after full delivery |
| Reconnect after a failed Run | Replays from history | Replays only when the prompt accounts for every effect, otherwise stops |
| Reading the response stream | Several readers | One owner per Run keeps arrival order |

#### Packaging

| Behavior | Upstream | `refined` |
|---|---|---|
| Install | npm `cursor-opencode-provider` | Build `cursor-for-opencode` from this branch; npm publishing is disabled |
| AI SDK entry | Can fall back to npm | Always this build's own `dist/index.js` |
| Desktop app widget | `./gui-experimental` | Removed; the TUI sidebar, footer and `cursor.usage` RPC remain |
| TUI usage summary | Per lane | Total remaining allowance or the tightest lane; details on toggle |

#### Upstream fixes included

Merged on upstream `main` after the npm `0.10.0` release:
[#269](https://github.com/oakimov/cursor-opencode-provider/issues/269) background shell notices,
[#271](https://github.com/oakimov/cursor-opencode-provider/issues/271) hidden Windows child processes,
[#272](https://github.com/oakimov/cursor-opencode-provider/issues/272) Enterprise and team allowances,
[#274](https://github.com/oakimov/cursor-opencode-provider/pull/274) plan-mode image copies,
[#281](https://github.com/oakimov/cursor-opencode-provider/pull/281) CRLF and BOM edits.

</details>

## Coding-agent compatibility

OpenCode loads the local build directly. The other hosts below use upstream
[OCP](https://github.com/oakimov/opencode-plugin-compat) adapters. Their guides
describe upstream installations; compatibility with this branch is unverified.

| Coding agent | How this package runs |
|---|---|
| **OpenCode 1.x** | Native plugin — [setup](docs/opencode-1.md) |
| **OpenCode 2.x** | Native plugin — [setup](docs/opencode-2.md) |
| **Kilo / MiMo Code** | Unchanged via OCP's OpenCode-clone layer |
| **pi / oh-my-pi** | Unchanged via `@opencode-compat/pi-bridge` |
| **DeepSeek Harness** | Unchanged via `@opencode-compat/dsh-bridge` |

Host guides: [OpenCode clones](https://github.com/oakimov/opencode-plugin-compat/blob/main/docs/hosts/opencode-clones.md) · [Pi family](https://github.com/oakimov/opencode-plugin-compat/blob/main/docs/hosts/pi-family.md) · [DSH](https://github.com/oakimov/opencode-plugin-compat/blob/main/docs/hosts/dsh-family.md).

## Demo

![OpenCode running a Grok model via cursor-opencode-provider](https://raw.githubusercontent.com/oakimov/cursor-opencode-provider/main/assets/opencode-grok.png)

## Features

- Auth via browser OAuth (PKCE) or a [Grok Build API key](https://docs.grok.com/build/agents-window/security/api-keys#create-a-key)
- Live model discovery with local cache; OpenCode 2.x refreshes an expired catalog on host activity without reloading the Location
- Streaming Runs with HTTP/2 health checks, held-tool continuations, and checkpoint-based recovery
- Tools from the advertised OpenCode catalog (Task → `task` / `subagent`; OCP translates other host vocabularies)
- Native Cursor compaction (`summarize_action`) for Cursor models; image input only where live probes recorded a positive result
- Reasoning deltas, plan/todo display bridges, and priced Fast / long-context catalog entries
- OpenCode 2.x: remaining Cursor allowance in the TUI sidebar and prompt footer. *Toggle Cursor usage details* adds lane cards, pace, reset and the 7-day cost grid ([guide](docs/opencode-2.md#usage-limits)).

## Requirements

- [Bun](https://bun.sh) (development and tests)
- [OpenCode](https://opencode.ai), or a host via [OCP](https://github.com/oakimov/opencode-plugin-compat)
- An active Cursor account with API access

## Installation

| Host | Guide |
|------|--------|
| **OpenCode 1.x** | [docs/opencode-1.md](docs/opencode-1.md) — classic `plugin`, optional 1.18 `plugin/v2` |
| **OpenCode 2.x** | [docs/opencode-2.md](docs/opencode-2.md) — local plugin directory in `plugins` |
| **Other agents** | [Coding-agent compatibility](#coding-agent-compatibility) |

Do not load the 1.x and 2.x entrypoints in the same host.

This branch does not publish to npm. Never put its package name, or the upstream
`cursor-opencode-provider`, in a `plugin` / `plugins` list: the host would
install whatever npm holds under that name. Build a clone and load its files:

```bash
git clone --branch refined --single-branch https://github.com/lazyalex616/cursor-opencode-provider.git cursor-for-opencode
cd cursor-for-opencode
bun install --frozen-lockfile
bun run build
```

OpenCode 1.x (`~/.config/opencode/opencode.json`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["file:///absolute/path/to/cursor-for-opencode/dist/plugin.js"]
}
```

OpenCode 2.x loads the built checkout by absolute directory path. Replace the example with the root containing `package.json` and `dist/`. A [wrapper](docs/opencode-2.md#config-isolation) is optional.

```json
{
  "plugins": ["/absolute/path/to/cursor-for-opencode"]
}
```

The upstream package registers the same provider and plugin ids; load one of the two, not both. `plugin/v2` and leftover `providers.cursor` cleanup are in the host guides.

## OpenCode setup

Follow [OpenCode 1.x](docs/opencode-1.md) or [OpenCode 2.x](docs/opencode-2.md) for host config and local wiring.

### Authenticate

| Host | How |
|------|-----|
| **1.x** | `opencode auth login` → **cursor** |
| **2.x** | `/connect` → **Cursor** (`CURSOR_API_KEY` is also picked up) |

Then use **browser login** (PKCE) or paste a legacy (`crsr_…`) or fine-grained (`grok_…`) API key from the [Cursor API Keys page](https://cursor.com/dashboard/api). For a fine-grained key, select the [Sign in to the Cursor CLI and SDK permission](https://docs.grok.com/build/agents-window/security/api-keys#permissions).

After login, models land in `<host-cache>/cursor-models.json`. Conversation snapshots live under `<host-cache>/cursor-conversations/` (gzip protobuf, one file per host session). Retention defaults to 24 h via [`CURSOR_PROVIDER_CACHE_TTL_MS`](#environment-variables). OpenCode 2.x also rechecks the model catalog after expiry on host activity; a failed refresh keeps the last good catalog.

### Paths (host cache)

Resolved in order: `createCursor({ cacheDir })` → structural host path bridge → native OpenCode (`$XDG_CACHE_HOME/opencode` or `~/.cache/opencode`).

| Kind | Default (OpenCode) |
|------|--------------------|
| Model / conversation cache | `~/.cache/opencode/` |
| Cursor usage (one file per account, no token) | `~/.cache/opencode/cursor-usage/` |
| Project metadata (`agent-tools`, terminals, …) | `~/.cache/opencode/projects/<slug>/` |
| Auth (`auth.json`) | `~/.local/share/opencode/` (`$XDG_DATA_HOME/opencode/` when set) |
| Config | `~/.config/opencode/` |

### Select a model

```bash
opencode run --model cursor/composer-2.5 "Hello from Cursor via OpenCode"
```

#### Variants

Cursor parameters (effort, thinking, fast, context tier, …) appear as OpenCode model variants. The TUI variant dialog / `variant_cycle` (default `ctrl+t`) selects them; the map is sent as `requested_model.parameters`.

Picker keys are the **delta after the model name** (`High`, `No Thinking Low`, `High 500k`), not Cursor's full display string. Fast / dedicated-tier entries also drop a redundant `Fast` or tier token. An empty delta is keyed `Standard` (OpenCode reserves `default` for "no variant"). A pick saved under an old full-name key (for example `grok-4.7#Grok 4.7 High 500k`) no longer matches until re-selected: both hosts reject the prompt instead of running another variant.

A pick from a model list that predates a parameter Cursor added later keeps its values only when the new parameter cannot raise spend: `fast` becomes `false`, and a missing context tier is filled only outside max mode. A pick that names its context tier keeps it. Any other new parameter, a value Cursor changed or removed, or more than one fitting variant fails until you pick a variant again. A `reasoningEffort` option the model does not offer (in max mode, when `maxMode` is set) fails the same way; a model without an effort parameter ignores it.

#### 1M / long context and Fast

When Cursor offers a long-context tier, the plugin adds `<id>-1m` (and similar for other marked tiers such as `grok-4.7-500k`) with that window's `limit.context`, only that tier's variants, and the real Cursor id in `options.cursorModelId`. Output limit is `128000` on 1M entries (`32000` on base).

A published Fast rate becomes `<id>-fast` (or `<id>-1m-fast`). Reselect any saved Fast choice under the new entry.

Context limits prefer live `AvailableModels`, then the generated Cursor docs table, then a `200000` fallback. Docs never invent variants Cursor did not advertise.

#### Image input and Max mode

Image input is advertised only for models with a positive probe in [`src/image-input-data.ts`](src/image-input-data.ts). Probe with `bun run generate:images`; check coverage with `bun run generate:images:check`. Input images travel as bytes; [saving a file](#saving-cursor-images) is separate.

Max mode follows Cursor's variant markers (including `*-1m` and other max tiers) or `providerOptions.cursor.maxMode`. There is no separate Max Mode chrome in OpenCode.

#### Saving Cursor images

Pasting an image, reading one or switching to Cursor with images in history does
not normally create another file. Cursor may ask the client to copy those bytes
into its cache. This build answers a copy of this turn's attachment without
saving it only when it names a file directly in the project's cache `assets/`
directory, with no tool call or generation in progress. A copy of an image from
an earlier turn, and any binary write whose origin or target cannot be verified,
is refused without saving. The model can still see the image, but a local cache
path is not guaranteed; a later read of a skipped copy's path returns the
attachment itself while its bytes are still held, otherwise it fails and points
to the attachment. To save copies of this turn's attachments, pass
`copyInputImages: true` to `createCursor`. Plan mode and session edit
restrictions still take precedence.

Generated outputs and explicit writes still go through the permission-gated
`cursor_image_save` bridge. It accepts a single-use image id, not a path or
content from the model, and only this provider's saver, in the session that
staged the image, can commit it. A save never overwrites: a name that holds other
bytes, a link or a directory moves to `<name>-<hash12>[-<n>]<ext>`, permission is
asked again for that path, and Cursor is told the path actually written. Bytes
that are not a PNG, JPEG, GIF or WebP image are refused. Staging is limited to
50 MiB per image, 400 MiB total.

#### Tool discovery

The conversation keeps a stable prefix of tool names. Each request, including
a tool continuation, independently supplies the available definitions for
discovery and execution. A disabled or empty catalog returns no tools. A new
definition under an old name takes effect immediately. OpenCode controls which
tools appear directly and which remain inside Code Mode `execute`.

#### Compaction

On a Cursor model, OpenCode compaction uses Cursor's own `summarize_action`. Mid-turn compaction ends the held turn first. It summarizes in place when Cursor's checkpoint covers the host history, and imports the transcript first when the checkpoint lacks it. OpenCode 2.x answers the `compaction` hook with that summary. Compaction on another provider rebases the next Cursor turn from the compacted host history. See the [OpenCode 2.x guide](docs/opencode-2.md#compaction-with-another-provider).

A history import follows the provider's Run retry policy. Its reply is discarded.

When switching to Cursor without a usable checkpoint, the provider includes
completed tools and failures as host observations, including results paired
with provider-executed calls inside an assistant message. It keeps text and
image attachments separate and excludes typed reasoning and signatures.
These observations are history only. The current user request stays separate.

A tool withdrawn by Cursor has an unknown outcome. Rebuilding history keeps
the withdrawal and excludes any late output from that call. The provider
retains up to 256 withdrawals per session; after overflow, other Cursor tool
results in a rebuild are marked unconfirmed. Only a single, strictly matched
search cancellation received after the complete reply has drained can be
ignored. A cancellation during delivery still blocks automatic history replay.

### Progress notes

OpenCode starts timing each thinking block at its first nonempty delta. The
provider ends it on completion or the next boundary, such as text or a tool.
This measures local event delivery. Network buffering and queued frames can
make the displayed time differ from the model's own duration.

On tool-enabled turns the provider holds the content until classification.
Only an explicit `narration: true` makes a block visible as assistant text.
Missing, false, malformed and incomplete markers leave it in reasoning. A
marked note closes an empty, metadata-free timing span before its text appears.
Both terminal interfaces hide that span. Ordinary assistant text, including
explanations before questions, stays visible independently of the marker.
Tool-free titles and summaries never promote thinking. Visible notes can enter
assistant history when a conversation is rebuilt.

### apply_patch / patch on GPT models

The current tool catalog determines whether a file change uses native `edit`
or a patch. For a correlated native edit, an LF reply for a CRLF file no longer
puts unchanged lines in history just because the line endings differ. Native
edits match text without the file’s leading UTF-8 byte order mark. The provider
checks for overlapping matches and refuses unsafe mixed-ending edits on 1.x.
Direct writes and explicit line-ending changes keep their original handling.
See [OpenCode 1.x](docs/opencode-1.md) and [OpenCode 2.x](docs/opencode-2.md).

## Programmatic usage

```ts
// From a module at the root of the built checkout:
import { createCursor } from "./dist/index.js"

const cursor = createCursor({
  name: "cursor",
  accessToken: process.env.CURSOR_ACCESS_TOKEN,
  // apiBaseURL, agentBaseURL, cacheDir, telemetryEnabled, retry, continuation
})

const model = cursor.languageModel("composer-2.5")
```

One credential source, first wins: `getAccessToken` (renewable), then `accessToken` (JWT as-is), then `apiKey` (`crsr_…` or `grok_…`, exchanged near expiry). Legacy `baseURL` aliases `agentBaseURL`. Without an explicit agent host, `GetServerConfig` resolves an HTTPS `*.cursor.sh` Run host once per process (in memory only).

Shell results, terminal files, and `agent-tools/` spills are covered in [OpenCode 1.x](docs/opencode-1.md#shell-failures-and-interruption) and [OpenCode 2.x](docs/opencode-2.md#feature-parity-vs-the-classic-plugin). On OpenCode 2.x, soft-background and spawn use the host shell tool with a synthetic AwaitShell view and filtered host completion notices; OpenCode 1.x keeps the classic supervisor fallback. Retry budgets and `CURSOR_ENDLESS_RETRIES` match Cursor CLI's Run loop with the same safety cutoffs (two stream-without-checkpoint resumes; a 180 s window for stalls with no host step between them).

## Environment variables

| Variable | Description |
|----------|-------------|
| `CURSOR_WEBSITE_URL` | OAuth login base (default `https://cursor.com`). For accounts without plan usage, OpenCode 2.x also sends the session cookie to this origin for the [usage summary](docs/opencode-2.md#usage-limits). Use a trusted HTTPS origin. HTTP works only on loopback. |
| `CURSOR_API_BASE_URL` | Auth / models / `GetServerConfig` (default `https://api2.cursor.sh`) |
| `CURSOR_GET_SERVER_CONFIG_TELEMETRY` | `1` / `true` to opt GetServerConfig into telemetry |
| `HTTPS_PROXY` / `https_proxy` | HTTP CONNECT proxy for HTTPS (`http://` only for the Run tunnel) |
| `NO_PROXY` / `no_proxy` | Hosts that bypass the proxy |
| `CURSOR_ENDLESS_RETRIES` | `1` / `true` bypasses retry count limits; safety cutoffs remain |
| `CURSOR_PROGRESS_CONTINUATION` | `0` / `false` / `off` / `no` turns off the progress-fragment follow-up Run |
| `CURSOR_PROVIDER_DEBUG` | `1` wire debug; `2` / `verbose` per-frame |
| `CURSOR_PROVIDER_RECOVERY_DEBUG` | Recovery metadata only (same log path) |
| `CURSOR_PROVIDER_DEBUG_FILE` | Log path (default under `$TMPDIR/cursor-provider-logs-<uid>/`) |
| `CURSOR_PROVIDER_DEBUG_LOG_MODE` | `trim` (default) or `rotate` — [rotation](docs/cache-log-runbook.md#numbered-rotation) |
| `CURSOR_PROVIDER_DEBUG_ROTATE_MAX_BYTES` | Rotate at this size (default 50 MiB) |
| `CURSOR_PROVIDER_DEBUG_ROTATE_BACKUPS` | Archives to keep (1–100, default 5) |
| `CURSOR_PROVIDER_CACHE_TTL_MS` | Snapshot retention ms (default `86400000`). Same value in every process that shares the cache |
| `CURSOR_AGENT_TRANSCRIPTS_FOLDER` | Existing directory advertised as past-chat transcripts; frozen per conversation |
| `CURSOR_OPENCODE2_DEV_ENTRY` | Absolute built entry for 2.x (`aisdk:file://…`), instead of the plugin's own `dist/index.js`; set before `opencode2 service start` |
| `CURSOR_OPENCODE2_TODOS` | `1` / `true` registers in-memory 2.x `todowrite` / `todoread` |
| `XDG_CACHE_HOME` / `XDG_DATA_HOME` | Native OpenCode cache / auth roots when no bridge or `cacheDir` |

## Development

Docs index: [docs/README.md](docs/README.md). Review harness: [docs/review-harness.md](docs/review-harness.md). Architecture and release gates: [AGENTS.md](AGENTS.md).

```bash
bun install --frozen-lockfile
bun run build
bun run typecheck
bun run test:package        # build and check all 12 local export paths
bun test
bun run test:node-http2
```

`live-test`, `generate:pricing` and `generate:images` contact external services. Image probes invoke models and can incur charges. None is required for a local build.

Cross-platform harness: `python3 -B scripts/test-harness.py` (`--diagnose` for prerequisites).

`refined` has no npm release workflow. `private: true` and a failing `prepublishOnly` guard the local build. For a clean build use a fresh checkout; `tsc` leaves obsolete files in an existing `dist/`.

## Architecture

```
OpenCode
  └── CursorPlugin (auth, model cache)
        └── createCursor() → LanguageModelV3
              ├── prompt-history / turn-tools   history and current capabilities
              ├── session / activity            held Run and leases
              ├── run-frames / run-exec         ordered input and exec admission
              ├── run-interaction / narration   host calls and display boundaries
              ├── run-finish                    step settlement and follow-ups
              ├── run-recovery / run-cancellation
              ├── protocol/                     protobuf and persistence
              └── transport/                    Connect-RPC HTTP/2
```

Module ownership and invariants live in [AGENTS.md](AGENTS.md). Cache / token / billing log reading: [docs/cache-log-runbook.md](docs/cache-log-runbook.md).

## Package exports

| Export | Contents |
|--------|----------|
| `.` | `createCursor`, classic plugin |
| `./plugin` | Classic OpenCode 1.x plugin |
| `./plugin/v2` | OpenCode 1.18 v2 (load beside classic) |
| `./plugin/opencode2` / `./server` | OpenCode 2.x plugin. A host loading the package directory resolves `./server`, which also re-exports classic for the 1.18 loader |
| `./tui` | OpenCode 2.x TUI plugin: Cursor usage in the sidebar and prompt footer |
| `./rpc` | `cursorUsageRpc` definition for `client.rpc(...)` callers |
| `./errors`, `./models`, `./pricing`, `./auth`, `./image-save` | Subpath APIs |

## Troubleshooting

| Symptom | What to try |
|---------|-------------|
| Disconnects / sleep-wake | `CURSOR_PROVIDER_RECOVERY_DEBUG=1`; search `recovery:` by `hostSessionId` |
| Auth / 401 mid-session | Browser sessions renew via `/oauth/token`; API keys re-exchange near JWT expiry. Sign in again if the session or key was rejected |
| Content refusal that looks like auth | A model-provider content refusal can reuse Cursor's unauthenticated/login shape. It is reported as refused (OpenCode 2: content-filter), final, with no token renewal — do not re-authenticate for that message |
| 2.x publishes `…/cursor-for-opencode-unverified-entry.js` | The plugin's build is not verified, so the host's fallback fails instead of installing from npm. Rebuild so `dist/index.js` exists, keep its `package.json` (`cursor-for-opencode`, root entry `dist/index.js`), restart; or set `CURSOR_OPENCODE2_DEV_ENTRY` |
| Silent HTTP 200 | Need `turn_ended` / trailers; enable `CURSOR_PROVIDER_DEBUG=1` |
| Wire dumps | `CURSOR_PROVIDER_DEBUG=1` or `2`; optional `CURSOR_PROVIDER_DEBUG_FILE` |

## Security

Trust model and reporting: [SECURITY.md](SECURITY.md). Disclaimer: [DISCLAIMER.md](DISCLAIMER.md).

## Known limitations

- Only validated edit requests open a tool row. Failed or unfinished edits that never reached the host appear as notices. Switching providers projects matching old Cursor display rows as text in the outgoing request only.
- Progress-only fragments may get one follow-up Run so the model can call a tool or finish; opt out with `CURSOR_PROGRESS_CONTINUATION=0`
- Title / compaction helper turns (`allowTools=false`) do not continue that way
- Auto stays unpriced when billing can vary by route; priced catalog rows use Cursor's published rates (including Fast and long-context)
- Conversation bindings survive restarts via private snapshots; a failed save invalidates the prior snapshot for that session
- Direct PDF / audio / video attachments are unsupported; tool-result images use Cursor's image fields within a 20 MiB continuation budget

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
