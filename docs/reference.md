# Reference

Technical behavior shared by every installation. Host setup, native media and
usage limits are in the [OpenCode 2.x guide](opencode-2.md).

## Authenticate

Run `/connect` in OpenCode and choose **Grok Build**. Use the browser login
(PKCE) or paste a legacy (`crsr_…`) or fine-grained (`grok_…`) API key. A
fine-grained key needs the
[Sign in to the CLI and SDK permission](https://docs.grok.com/build/agents-window/security/api-keys#permissions).
`CURSOR_API_KEY` is also picked up.

After login, models land in `<host-cache>/cursor-models.json`. Conversation
snapshots live under `<host-cache>/cursor-conversations/` (gzip protobuf, one
file per host session) and are kept for 24 h by default
([`CURSOR_PROVIDER_CACHE_TTL_MS`](#environment-variables)). The [model list](opencode-2.md#how-models-register-current)
refreshes independently on plugin startup, reload and login changes, then on
host activity after ten minutes. A failed refresh keeps the last good list.

### Paths

Resolved in order: `createCursor({ cacheDir })`, the structural host path
bridge, then native OpenCode (`$XDG_CACHE_HOME/opencode` or `~/.cache/opencode`).

| Kind | Default |
|------|---------|
| Model and conversation cache | `~/.cache/opencode/` |
| Usage (one file per account, no token) | `~/.cache/opencode/cursor-usage/` |
| Project metadata (`agent-tools`, terminals) | `~/.cache/opencode/projects/<slug>/` |
| Image probe compatibility store (`auth.json`) | `~/.local/share/opencode/` (`$XDG_DATA_HOME/opencode/` when set) |
| Global config | `$OPENCODE_CONFIG_DIR`, then `$XDG_CONFIG_HOME/opencode` or `~/.config/opencode/` |

## Select a model

The provider ID is `grokbuild`. OpenCode resolves earlier `cursor/<model>` selections on the same login. See [upgrading](opencode-2.md#upgrading-to-the-grokbuild-provider-id) for the distinction between provider, plugin and sign-in IDs.

```bash
opencode run --model grokbuild/composer-2.5 "Hello from Grok Build"
```

### Variants

Model parameters (effort, thinking, fast, context tier) appear as OpenCode
model variants. The variant dialog or `variant_cycle` (default `ctrl+t`)
selects them; the map is sent as `requested_model.parameters`.

Grok Build supplies each model's complete combinations, including its default.
For example, Gemini Helium offers `Minimal`, `Low`, `Medium`, `High` (default)
and `Extra High` (`xhigh`) at 300k and 1M. Other models may expose a thinking
switch, different levels or no effort control. Fast mode and window size are
separate choices. The catalog for the selected login determines what appears.

When the provider can match a single default combination for the selected
window and speed, it sends its name to Desktop as `experimental.defaultVariant`.
Explicit selections still take precedence. A variant can describe something
other than reasoning: for example, Auto's `Balance` is a routing preference.

Picker keys are the delta after the model name (`High`, `No Thinking Low`,
`High 500k`), not the full display string. Fast and dedicated-tier entries also
drop a redundant `Fast` or tier token. An empty delta is keyed `Standard`
(OpenCode reserves `default` for "no variant"). A pick saved under an old
full-name key no longer matches until it is selected again; the host rejects
the prompt instead of running another variant.

A pick from a model list that predates a newly added parameter keeps its values
only when the new parameter cannot raise spend: an added speed setting selects
the standard tier (`fast=false` or `speed=default`), and a
missing context tier is filled only outside max mode. A pick that names its
context tier keeps it. Any other new parameter, a changed or removed value, or
more than one fitting variant fails until a variant is picked again. A
`reasoningEffort` option the model does not offer fails the same way; a model
without an effort parameter ignores it.

### Long context and Fast

When a long-context tier is offered, the plugin adds `<id>-1m` (and similar for
other marked tiers such as `grok-4.7-500k`) with that window's `limit.context`,
only that tier's variants, and the real upstream id in `options.cursorModelId`.
The plugin gives OpenCode a local output budget of `128000` on windows of 1M or more, including native 1M models, and `32000` on smaller windows. Grok Build's catalog does not report a guaranteed output length.

A published Fast rate becomes `<id>-fast` (or `<id>-1m-fast`). Reselect a saved
Fast choice under the new entry.

Grok Build catalogs can express Fast as `fast=true`, `fast=fast` or
`speed=fast`. The provider keeps the exact spelling the current catalog
offers. If a saved choice uses an older spelling, it follows the same tier
only when one entry matches all the other parameters.

Context limits prefer live `AvailableModels`, then the generated docs table,
then a `200000` fallback. Docs never invent variants the service did not
advertise.

### Image input and Max mode

Image input is advertised only for models with a positive probe in
[`src/image-input-data.ts`](../src/image-input-data.ts). Probe with
`bun run generate:images` (this invokes models and can incur charges); check
coverage with `bun run generate:images:check`. The plugin forwards explicitly
attached images to newly listed, unprobed models without claiming vision
support. A model may silently ignore them. A negative probe blocks forwarding.
Input images travel as bytes;
[saving a file](#saving-images) is separate.

The standalone probe first uses `CURSOR_API_KEY`. Otherwise it reads the
`cursor` entry from `OPENCODE_AUTH_CONTENT` when set, or from `auth.json`.
OpenCode 2's running plugin resolves the active connection separately. A
Desktop switch need not update the standalone probe's compatibility store.

Max mode follows the variant markers (including `*-1m` and other max tiers) or
`providerOptions.grokbuild.maxMode`.

## Retry limits

Runs retry like the Grok Build CLI's Run loop. Defaults: 10 transport and 3
server retries, a 500 ms full-jitter base and an 8 s delay cap
(`createCursor({ retry })`). `CURSOR_ENDLESS_RETRIES=1` removes the count
limits; the safety cutoffs remain: two resumed attempts that stream without a
new checkpoint end the turn, and a stall with no host step is given up after
180 s.

Final errors, required actions, `isRetryable: false` and bare
`permission_denied` end the turn. They reach OpenCode as `APICallError` with
`x-should-retry: false`. A transient failure after only text or reasoning, with
no checkpoint in the turn, is handed to OpenCode to resend. Name-resolution and
routing outages wait inside the provider; Stop cancels the wait.

## Native subagent routing

A Task call runs as OpenCode's `task` or `subagent` tool. A requested name that
matches one of the host's agents, including your own, is used as is. Otherwise
known upstream types map to the closest OpenCode agent: general-purpose, shell,
debug, browser and media types run as `general`; guide types run as `explore`;
review and security-review types try `explore`, then `general`. When the host
supplied its complete, permission-filtered agent catalog and none of those
agents is in it, the call is refused instead of guessed.

## Saving images

Pasting an image, reading one or switching to Grok Build with images in history
does not create another file. The service may ask the client to copy those
bytes into its cache. A copy of this turn's attachment is answered without
saving only when it names a file directly in the project cache's `assets/`
folder, with no tool call or generation in progress. A copy of an image from an
earlier turn, and any binary write whose origin or target cannot be verified, is
refused without saving. A later read of a skipped copy's path returns the
attachment while its bytes are still held; otherwise it fails and points to the
attachment. `copyInputImages: true` on `createCursor` saves this turn's copies.
Plan mode and session edit restrictions still take precedence.

For an occasional local path, keep `copyInputImages` off and use
`cursor_image_path` ([native media](opencode-2.md#native-media)). It takes a
one-based user image index, verifies an existing local source or creates a
permission-checked, content-addressed copy on demand.

Generated images and explicit image writes go through the permission-gated
`cursor_image_save` tool. It accepts a single-use image id, never a path or
content from the model, and only the session that staged the image can commit
it. A save never overwrites: a name that holds other bytes, a link or a
directory moves to `<name>-<hash12>[-<n>]<ext>`, permission is asked again for
that path, and the model is told the path actually written. Bytes that are not
a PNG, JPEG, GIF or WebP image are refused. Staging is limited to 50 MiB per
image and 400 MiB in total.

## Tool discovery

The conversation keeps a stable prefix of tool names. Each request, including a
tool continuation, supplies the available definitions for discovery and
execution. A disabled or empty catalog returns no tools. A new definition under
an old name takes effect immediately. OpenCode decides which tools appear
directly and which stay inside Code Mode `execute`.

## Compaction

On a Grok Build model, OpenCode compaction uses the service's own
`summarize_action`. Mid-turn compaction ends the held turn first. It summarizes
in place when the checkpoint covers the host history, and imports the transcript
first when it does not. Compaction on another provider rebases the next Grok
Build turn from the compacted host history
([details](opencode-2.md#compaction-with-another-provider)). A history import
follows the Run retry policy; its reply is discarded.

When switching to Grok Build without a usable checkpoint, completed tools and
failures are included as host observations, including results paired with
provider-executed calls. Text and image attachments stay separate; typed
reasoning and signatures are excluded. The current user request stays separate
from history.

A tool withdrawn by the service has an unknown outcome. Rebuilt history keeps
the withdrawal and excludes late output from that call. Up to 256 withdrawals
are kept per session; after that, other tool results in a rebuild are marked
unconfirmed. A cancellation during delivery blocks automatic history replay.

## Progress notes

OpenCode times each thinking block from its first nonempty delta; the provider
ends it on completion or at the next boundary such as text or a tool. This
measures local event delivery, so network buffering can make it differ from the
model's own duration.

On tool-enabled turns the provider holds the content until classification. Only
an explicit `narration: true` marker makes a block visible as assistant text;
missing, false, malformed and incomplete markers leave it in reasoning.
Ordinary assistant text, including explanations before questions, stays
visible. Tool-free titles and summaries never promote thinking.

## File edits and patches

The current tool catalog decides whether a file change uses native `edit` or a
`patch`. For a correlated native edit, an LF reply for a CRLF file does not put
unchanged lines into history because only the line endings differ. Native edits
match text without a leading UTF-8 byte order mark and check for overlapping
matches. Patch operations that would lose CRLF bytes are refused before the file
changes. Direct writes and explicit line-ending changes keep their requested
bytes. Details: [OpenCode 2.x file editing](opencode-2.md#file-editing).

### Tool call order around file changes

OpenCode starts every tool call of a step as soon as it arrives. In a step that
changes a file, calls the model wrote after the change reach OpenCode in a later
step, once the change has finished. A denied or stopped change cancels them, and
the model is told they did not run.

## Known limitations

- Only validated edit requests open a tool row. Failed or unfinished edits that
  never reached the host appear as notices.
- A progress-only fragment may get one follow-up Run so the model can call a
  tool or finish (`CURSOR_PROGRESS_CONTINUATION=0` turns this off). Title and
  compaction helper turns do not continue that way.
- Auto stays unpriced when billing can vary by route; priced catalog rows use
  the published rates, including Fast and long context.
- Conversation bindings survive restarts through private snapshots; a failed
  save invalidates the earlier snapshot for that session.
- Standalone audio input is not supported. Inline video is limited to Gemini
  models; other models get a text answer through `cursor_watch_video`. Native PDF reads and tool-result images share a 20 MiB continuation
  budget.

## Programmatic usage

```ts
import { createCursor } from "opencode-grokbuild-provider"

const grokBuild = createCursor({
  name: "grokbuild",
  accessToken: process.env.CURSOR_ACCESS_TOKEN,
  // apiBaseURL, agentBaseURL, cacheDir, telemetryEnabled, retry, continuation, nativeMedia
})

const model = grokBuild.languageModel("composer-2.5")
```

The SDK still exports `createCursor`. Set request options under `providerOptions.grokbuild`. Options supplied only under `providerOptions.cursor` continue to apply.

One credential source is used, first match wins: `getAccessToken` (renewable),
then `accessToken` (sent as-is), then `apiKey` (`crsr_…` or `grok_…`, exchanged
near expiry). Without an explicit agent host, `GetServerConfig` resolves the Run
host once per process. Native media is off for a bare factory unless
`nativeMedia` is passed; the OpenCode plugin passes its defaults.

## Package exports

| Export | Contents |
|--------|----------|
| `.` | `createCursor`; default export is the OpenCode 2 plugin |
| `./server`, `./plugin/opencode2` | OpenCode 2 plugin (`{ id, setup }`) |
| `./tui` | Usage in the sidebar and prompt footer |
| `./rpc` | `cursorUsageRpc` definition for `client.rpc(...)` callers |
| `./errors`, `./models`, `./pricing`, `./auth`, `./image-save` | Subpath APIs |

## Environment variables

| Variable | Description |
|----------|-------------|
| `CURSOR_API_KEY` | API key picked up by `/connect` |
| `CURSOR_WEBSITE_URL` | Provider OAuth login base (default `https://cursor.com`). The optional `cursor.usage` widget also uses this origin for its [usage summary](opencode-2.md#usage-limits) fallback; use a trusted HTTPS origin (HTTP only on loopback). The bundled multi-account panel uses `https://cursor.com` for its own sign-in links and readings. |
| `CURSOR_API_BASE_URL` | Auth, models and `GetServerConfig` (default `https://api2.cursor.sh`) |
| `CURSOR_GET_SERVER_CONFIG_TELEMETRY` | `1` / `true` opts `GetServerConfig` into telemetry |
| `HTTPS_PROXY` / `https_proxy` | HTTP CONNECT proxy for HTTPS (`http://` only for the Run tunnel) |
| `NO_PROXY` / `no_proxy` | Hosts that bypass the proxy |
| `CURSOR_ENDLESS_RETRIES` | `1` / `true` removes retry count limits; safety cutoffs remain |
| `CURSOR_PROGRESS_CONTINUATION` | `0` / `false` / `off` / `no` turns off the progress-fragment follow-up Run |
| `CURSOR_PROVIDER_DEBUG` | `1` wire debug; `2` / `verbose` per frame |
| `CURSOR_PROVIDER_RECOVERY_DEBUG` | Recovery metadata only (same log path) |
| `CURSOR_PROVIDER_DEBUG_FILE` | Log path (default under `$TMPDIR/cursor-provider-logs-<uid>/`) |
| `CURSOR_PROVIDER_DEBUG_LOG_MODE` | `trim` (default) or `rotate` ([rotation](cache-log-runbook.md#numbered-rotation)) |
| `CURSOR_PROVIDER_DEBUG_ROTATE_MAX_BYTES` | Rotate at this size (default 50 MiB) |
| `CURSOR_PROVIDER_DEBUG_ROTATE_BACKUPS` | Archives to keep (1 to 100, default 5) |
| `CURSOR_PROVIDER_CACHE_TTL_MS` | Snapshot retention in ms (default `86400000`); use the same value in every process sharing the cache |
| `CURSOR_AGENT_TRANSCRIPTS_FOLDER` | Existing directory advertised as past-chat transcripts; frozen per conversation |
| `CURSOR_OPENCODE2_DEV_ENTRY` | Absolute built entry (`aisdk:file://…`) used instead of the plugin's own `dist/index.js`; set before `opencode service start` |
| `CURSOR_OPENCODE2_TODOS` | `1` / `true` registers in-memory `todowrite` / `todoread` |
| `CURSOR_OPENCODE2_NATIVE_COMPACTION` | `1` / `true` keeps [Grok Build compaction](opencode-2.md#compaction-with-another-provider) on Grok Build sessions when the global summary model belongs to another provider. Off by default. |
| `CURSOR_USAGE_UI` | `0` / `false` starts the legacy `cursor.usage` display hidden. The [multi-account panel](opencode-2.md#usage-limits) has independent controls. |
| `XDG_CACHE_HOME` / `XDG_DATA_HOME` | Native OpenCode cache and auth roots when no bridge or `cacheDir` is set |

## Development

```bash
bun install --frozen-lockfile
bun run build
bun run build:pdf          # PDF reader for this platform; needs Rust 1.92+
bun run typecheck
bun run test:package       # build and check every export path
bun test
bun run test:node-http2
```

`live-test`, `generate:pricing` and `generate:images` contact external services;
image probes invoke models and can incur charges. Cross-platform harness:
`python3 -B scripts/test-harness.py` (`--diagnose` lists prerequisites). For a
clean build use a fresh checkout: `tsc` leaves obsolete files in an existing
`dist/`. Module ownership, invariants and the release gate are in
[AGENTS.md](../AGENTS.md); cache, token and billing log reading is in the
[log runbook](cache-log-runbook.md).
