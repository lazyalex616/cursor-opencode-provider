# OpenCode 2.x

This provider supports OpenCode 2.x only. Install the npm package `opencode-grokbuild-provider` or load a built local checkout once ([Install](#install)). Its `./server` export and its package root both resolve to the same `{ id, setup }` plugin in `dist/plugin-opencode2.js`. OpenCode 1.x is not supported.

Shared catalog behavior (variants, 1M, Fast, images) is in the [reference](reference.md#select-a-model).

If you previously ran this plugin against **OpenCode next** (`ctx.catalog`) or against a build that **wrote Grok Build models into `opencode.json`**, start at [Safe transition](#safe-transition).

This guide covers the `grokbuild-opencode-provider` branch. See the [changelog](../CHANGELOG.md) for release details.

## Upgrading to the grokbuild provider ID

Use `grokbuild/<model>` for new model selections, for example `grokbuild/composer-2.5`. OpenCode checks a saved selection before plugins can resolve it. Existing `cursor/<model>` sessions therefore keep a second route on the same login, labelled **Grok Build (legacy)**. Its models stay active, because Desktop reports a saved deprecated model as unavailable. An old release date keeps them collapsed in Desktop's model list.

| Setting | Value |
| --- | --- |
| Repository and release branch | [`grokbuild-opencode-provider`](https://github.com/lazyalex616/grokbuild-opencode-provider/tree/grokbuild-opencode-provider) |
| npm package in `plugins` | `opencode-grokbuild-provider` |
| Provider ID | `grokbuild` |
| Sign-in integration | `cursor` |
| Plugin ID | `cursor.provider` |

Keep your existing sign-in, command names, `CURSOR_*` environment variables and cache directories. New SDK calls can use `providerOptions.grokbuild`. The plugin still reads `providerOptions.cursor`, with the new key taking precedence for options supplied in both places.

## How models register (current)

The `./server` and `./plugin/opencode2` exports point to the same module.
Repeated setup on one host context shares its registrations until the last
cleanup. A new Location receives independent registrations even at the same
directory. Load one entry only; separate installations have separate lifetimes.

Discovered Grok Build models are published **in memory** through `ctx.provider.transform` → `editor.add({ info, models })` → `ctx.provider.reload()`. The plugin does **not** write a model list into `opencode.json`.

At startup and on `/reload`, OpenCode shows the cached entries immediately and
checks `AvailableModels` in the background. A change of login triggers a new
check. A switch releases this project's pending lookup and gives the new login
a full timeout even if the project stays idle. A shared lookup continues while
another project still needs it. After a successful check, the next host activity at least ten minutes
later checks again. A turn also triggers the check if the event stream is
unavailable. Idle sessions need no polling. Concurrent Locations using the same
login and endpoint share an in-flight request for the same cache directory.

Changes to variants and defaults update the picker even when all model IDs stay
the same. Unchanged results renew the interval without reloading the provider.
If discovery fails, times out or returns an empty list, the last good list stays
available. After a login switch the next activity can retry after five seconds,
with repeated failures increasing the delay to one minute. A routine refresh
for an unchanged login backs off from one minute to 15 minutes.

On OpenCode 2.1.4, session requests wait for plugin activation before resolving
their model. With no usable cache, setup waits for authenticated discovery and
inventory publication, sharing a 10-second readiness budget. A populated cache
publishes immediately without waiting for credential renewal or fresh discovery.
Endpoint warmup runs separately from catalog readiness.

Switching accounts keeps the last list visible until the new list arrives.
Each Run uses the current login. During a refresh the picker may still show
a model the new account cannot use. Signing out of every account hides the list.

Requests and compaction resolve defaults and explicit variants from the list
published in this project. Replacing or removing the shared disk cache cannot
invalidate its choices. The standalone SDK still uses its own cache directory.

Missing credentials leave `/connect` available. Authentication, network, empty
catalog, publication and readiness-timeout failures are reported in startup
warnings and provider debug logs; setup stays active so later credential events,
host activity and the startup retry window can recover. The host may still
report `Model unavailable` when discovery actually fails: its public plugin API
has no hook to replace that routing error before a model exists. Results from
superseded credentials, expired attempts or disposed setups cannot publish a
new inventory. See [startup acceptance checks](host-compat-acceptance.md#opencode-2x-model-startup).

You do **not** need a hand-written `providers` entry, and there is no `enabled` flag.

Grok Build's `AvailableModels` does not expose release dates. The primary entries use `time.released: 0` and the legacy entries use `1` so Desktop can collapse them.

## Compaction on a Grok Build model

The plugin answers OpenCode's session `compaction` hook with Grok Build's own
summary (`summarize_action`, as Grok Build CLI's `/summarize`), so OpenCode skips
its model request and its summary-template check. In-place compaction keeps the
conversation id, and the next turn resumes Grok Build's checkpoint.

- **Mid-turn** (Grok Build waits on tool results): the provider first ends that
  turn with the tool results in the hook's messages, cancels any call without
  one (saying the tool may have run) and waits for Grok Build to end the turn. If
  Grok Build has checkpointed those replies, the provider summarizes the
  conversation in place once. OpenCode does not resume the
  waiting Run after a compaction: its next request opens with the summary as a
  `<conversation-checkpoint>` user message. When the checkpoint already holds
  the summary, the plugin skips that copy and keeps OpenCode's recent messages,
  subagent status and background jobs. These lists can be newer than the
  summary. A pending request appears once, after the retained history. If the
  checkpoint lacks the summary, the plugin sends OpenCode's full message.
  If the drain ends without a checkpoint
  covering the delivered replies, the provider imports the hook's messages.
  It remembers an incomplete checkpoint across restarts, including when the
  assistant had started replying after the tool result. If that turn never
  ended (a Run error, a shutdown, a failed or stopped import), the next turn
  rebuilds from the host history.
- The plugin resolves the selected model and variant from OpenCode's current
  catalog and provider settings. This works as the first request after a
  plugin reload, even when OpenCode has cached the language model.
- After a plugin reload, turns can keep running on the provider copy the host
  cached while the compaction hook comes from the new one. The compaction asks
  the copy that holds the session's Run to save and close it, then imports the
  hook's messages if that Run still waited on tool results. It fails only while
  that Run is mid-step, or when the copy predates this hand-off.
- **History Grok Build does not hold** (another model answered, no checkpoint, an
  uncheckpointed request, an unanswered steer, a history rewrite, or a restart
  with unanswered tool calls): the hook's messages are imported into a fresh
  conversation as earlier turns, then summarized.
  An uncheckpointed request is imported once among the user's messages; it is
  not appended again as the latest request when tool media, a host note or
  another message followed it. If trimming older history to fit the model would
  drop that request, the import fails even when a tool result quotes it.
  The import carries the compaction agent's system prompt, so the next turn
  replaces that conversation's system rule with the session agent's once,
  instead of resending the agent's prompt as a context update.
  History-import setup, upload and stream failures share the provider's Run
  retry budget. A credential Grok Build rejects is renewed once, as in an ordinary
  turn.
  Stop cancels any retry wait. A failed import keeps the prior checkpoint.
  After an import whose latest answer is only tool calls, a failed summary still
  leaves that import in place for the next turn or compaction.
- **Host notes** the conversation's checkpoint holds, such as nested
  `AGENTS.md` instructions, stay with that checkpoint across turns. When a
  summary or a history import replaces it, the next turn sends those notes
  again (after a restart too), up to the newest 64K characters. A failed or
  stopped import does not resend notes the prior checkpoint already holds. A
  failed summary repeats nothing.
- **Background summaries** (`compaction.background`, on by default) are
  declined without a Run: Grok Build summarizes in the background itself. OpenCode
  stops asking after two declines until the next compaction; set
  `compaction.background: false` to skip them.
- A summary Grok Build reports as failed, or that is empty, model marker tokens
  or under 100 characters, is asked for once more.
- A failed compaction records where it stopped, such as model resolution,
  the held Run, history import or the summary Run. A recognized rejection
  includes a fixed code and, for an Anthropic policy block, the reason. A
  refusal during history import means the summary has not started. OpenCode records the failure
  without shrinking or retrying the request. The session keeps its latest
  valid checkpoint. With `CURSOR_PROVIDER_DEBUG=1`, the provider trace includes
  the original error.
- A Stop cancels a summary in progress; the conversation keeps its checkpoint.

## Compaction with another provider

To keep native summaries for Grok Build sessions while `agents.compaction.model`
points to another provider, set `CURSOR_OPENCODE2_NATIVE_COMPACTION=1` in
the server environment before startup. The plugin follows the session's
selected Grok Build model and variant for automatic and manual compaction.
Other providers' sessions keep the configured summary model. The option is
off by default. An explicit Grok Build summary model still takes precedence.

You can use another provider's model for the host's compaction summary. After
OpenCode commits that summary, the next normal Grok Build request starts from the
compacted host history, keeping the recent messages and completed tool results.
The conversation group stays stable; subsequent turns reuse the new checkpoint.
Preparing a background summary or failing a summary does not reset Grok Build.
Host notes the interrupted Run carried, such as system reminders, are sent
again with that request unless the compacted history still holds them.
Completion notices a checkpoint already held are not sent again. A helper call
on the same session, such as a memory or task child with a smaller tool list,
stays isolated and leaves the rebase to the next normal request.

The rebase requirement is saved with the conversation snapshot and survives a
server restart, including a shutdown save from a held tool Run, which also
keeps that Run's host notes. A warm request retains those notes for recovery:
if Grok Build cannot load its saved checkpoint, the rebuilt request carries them.
If saving that
requirement fails, the next Grok Build request reports the error and retries saving
on a later request. No extra configuration is needed. See the
[compaction acceptance checks](host-compat-acceptance.md#opencode-2x-foreign-compaction).

If a full conversation save fails, the provider invalidates the older snapshot
and its quarantine copies without allocating a directory or inode. After a
restart, the next turn builds from host history until a successful save lands.
A returning Location that cannot read the latest snapshot also drops its own
older checkpoint. See [conversation persistence](reference.md#known-limitations).

## Network interruptions

Name-resolution and routing outages wait inside the provider under the
[shared retry limits](reference.md#retry-limits). Native Stop cancels the wait
even before a Run opens or while its replacement cannot connect. Another
session's Stop does not cancel this turn.

When a tracked background command finishes, OpenCode can wake an idle session
just to report the result. The plugin checks a reused connection before sending
the notice. If the connection drops after only a local terminal poll, a completed
inline tool lookup or a completed sleep or timed-out wait, it can send the
notice again from history. This uses the existing retry budget. The shell's
exit code belongs to its result, even when nonzero. The plugin does not run
the command again to recover the result.

If a tool may have run or the service sent an unrecognized response, the saved
message explains in Chinese why automatic retries stopped. It includes the
attempt number and available details such as the socket error, HTTP status,
gRPC code or HTTP/2 reset code. For example, `ECONNRESET` means the connection
was reset. Check the tool's recorded result before continuing unfinished work.

## Install

In `opencode.json(c)`, add the npm package to `plugins`. This loads `./server` and `./tui`:

```json
{ "plugins": ["opencode-grokbuild-provider"] }
```

To run a [local clone](#from-a-local-clone) instead, add the absolute checkout directory. On Windows use forward slashes, for example `C:/projects/grokbuild-opencode-provider`.

```json
{ "plugins": ["/absolute/path/to/grokbuild-opencode-provider"] }
```

Use the [wrapper](#config-isolation) only if you need separate control over the TUI. Choose one installation method.
Never add a subpath spec such as `opencode-grokbuild-provider/server` to `plugins`: npm reads it as a GitHub shorthand.

The upstream `cursor-opencode-provider` shares the plugin ID `cursor.provider` with this package. OpenCode 2.x activates the first plugin with that ID. Load only the package you intend to use.

## Config isolation

If the same `~/.config/opencode` once held OpenCode 1.x `plugin` / `provider` entries, set `OPENCODE_CONFIG_DIR` to a dedicated directory so they do not mix with 2.x `plugins/`:

```bash
export OPENCODE_CONFIG_DIR=~/.config/opencode2
```

To load a [local build](#from-a-local-clone), create a **plugin directory** under `$OPENCODE_CONFIG_DIR/plugins/` (OpenCode 2.x rejects a bare `.js` path in config — it must be a directory with `package.json`):

```bash
mkdir -p "$OPENCODE_CONFIG_DIR/plugins/grokbuild"
cat > "$OPENCODE_CONFIG_DIR/plugins/grokbuild/package.json" <<'EOF'
{ "name": "grokbuild-local", "type": "module", "main": "./index.js" }
EOF
cat > "$OPENCODE_CONFIG_DIR/plugins/grokbuild/index.js" <<EOF
export { default } from "/absolute/path/to/grokbuild-opencode-provider/dist/plugin-opencode2.js"
EOF
cat > "$OPENCODE_CONFIG_DIR/plugins/grokbuild/tui.js" <<EOF
export { default } from "/absolute/path/to/grokbuild-opencode-provider/quotas/tui.tsx"
EOF
```

`index.js` loads the provider, tools and usage RPC. `tui.js` displays [usage limits](#usage-limits) in the terminal. A directory without `exports` in its `package.json` loads them by these file names. If you declare `exports`, map both `".": "./index.js"` and `"./tui": "./tui.js"`. The provider also works without the optional TUI entry.

## Authenticate

Inside `opencode2`, run `/connect`, choose **Grok Build**, then browser login or an API key. `CURSOR_API_KEY` is also picked up automatically.

After login, Grok Build returns the models and variants available to the selected account. OpenCode publishes them in memory and uses `<host-cache>/cursor-models.json` for subsequent startups.

The 500k max tier appears as `grok-4.7-500k` (and `grok-4.7-500k-fast` when offered),
with its own context limit and variant list. These entries still send
`grok-4.7` to Grok Build and retain the tier's declared default effort;
see [shared model selection](reference.md#select-a-model).
Saved 500k variants on the original base/Fast entries remain available after
upgrading. Select the dedicated 500k entry for its full host context budget.

### Short variant ids

The picker shows one entry per variant, using the original display label.
Native OpenCode 2.x session runs also accept an unambiguous short id through
the host's model resolution hook. For example, both of these pick the same tuple:

```
grokbuild/gemini-helium-1m#Minimal
grokbuild/gemini-helium-1m#minimal
```

Ids are the effort value (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`,
`max`) plus a `-1m` / `-500k` context token and/or `-fast` when that entry mixes
those variants. On a mixed-tier entry the bare id uses the entry's own
context tier. An omitted context counts as that tier. `extra-high` normalizes to
`xhigh`.

A short id resolves only when exactly one variant in the effective model
catalog maps to it. Exact variant IDs from the catalog take precedence. A
variant with conflicting effort fields keeps its label and gains no short id.
When `claude-haiku-5-5` lists both `No Thinking High` and `High`, it keeps only those
labels and offers no `#high`; picking one for you would silently change whether
the request thinks. `grok-4.7` mixes context tiers, so it accepts `low`,
`low-500k`, … and reserves the bare id for the 256k tier.

`default` is never published: both OpenCode majors read it as "no variant
override", so a tuple under that id could not be selected. A variant with an
effort value of `default` keeps its display label and gains no short id.

Use the display label with ACP effort selectors, which validate catalog IDs
before the session model resolution hook runs. Older OpenCode versions without
that hook also require the display label.

The plugin supplies its own Grok Build SDK even when the host's generic package loader already created one. Each new Run resolves the active integration credential and applies on-demand renewal; a token captured by the generic loader or its options cannot bypass that resolver.

Input images are available directly. Generated images, explicit saves and
opted-in copies use [native image permissions](reference.md#saving-images).
The host retains the save tool for Grok Build's binary writes. It is omitted from
Grok Build's dynamic catalog and from other providers' per-request definitions.

## From a local clone

```bash
git clone --branch grokbuild-opencode-provider --single-branch https://github.com/lazyalex616/grokbuild-opencode-provider.git /absolute/path/to/grokbuild-opencode-provider
cd /absolute/path/to/grokbuild-opencode-provider
bun install --frozen-lockfile
bun run build
```

When the plugin's `sdk` hook leaves model creation to OpenCode, the host uses the AI SDK `package` from the provider catalog. A build publishes its own entry, `aisdk:file:///absolute/path/to/grokbuild-opencode-provider/dist/index.js`. After resolving symlinks, the plugin catalog and `dist/index.js` must belong to the same package directory, whose `package.json` must name `opencode-grokbuild-provider` and directly declare `dist/index.js` as its root ESM entry; the directory's own name does not matter. Source runs and unverified layouts publish `…/opencode-grokbuild-provider-unverified-entry.js`, a file no build writes, so the host's fallback fails instead of installing a package from npm.

```bash
export OPENCODE_CONFIG_DIR=~/.config/opencode2
```

If the wrapper is auto-discovered in `plugins/`, omit the explicit plugin entry. Both installation methods should point the catalog to the clone's `dist/index.js`. Check the `package` of the `grokbuild` provider:

```bash
opencode2 api provider.list
```

- **Choose another entry only when you need one.** `CURSOR_OPENCODE2_DEV_ENTRY`, an absolute path to a built entry file that exports `createCursor`, takes priority over every other choice.
- **Set them before starting the daemon.** `opencode2 serve` / `service start` inherit env at start time, and the package is chosen when the plugin loads. After changing `CURSOR_OPENCODE2_DEV_ENTRY`, `OPENCODE_CONFIG_DIR`, or rebuilding `dist/`, restart the service:

  ```bash
  opencode2 service stop
  export OPENCODE_CONFIG_DIR=~/.config/opencode2
  opencode2 service set env OPENCODE_CONFIG_DIR "$OPENCODE_CONFIG_DIR"
  opencode2 service start
  ```

- **Unset `CURSOR_OPENCODE2_DEV_ENTRY` when you are done with it.** It overrides the plugin's own build, so the host's loader would keep importing that file.
- **OpenCode does not install dependencies for local plugin files.** Keep the clone's `bun install` intact and load the plugin from inside the clone (a copied-out file will not resolve `protobufjs`).
- **Rebuild after every change** (`bun run build`). The daemon reads `dist/`, not `src/`.
- **Plugin reload does not refresh the running AI SDK.** The daemon caches SDKs and language models separately from plugin hooks. A new plugin `copy=#…` header can therefore appear while turns still use earlier code. Fully restart the daemon after rebuilding; for cost-reporting changes, confirm fresh `billing: step=` records on tool and final finishes.

## Progress notes

[Progress notes](reference.md#progress-notes) appear as assistant text in the
timeline. Hiding reasoning leaves these notes visible.
The terminal omits the empty timing span of a marked note. For reasoning,
the displayed duration runs from the first nonempty delta to the block's end.

## Side questions and warming

OpenCode's `/btw` questions and cache-warming requests do not change the session's
Grok Build conversation. They resume its saved state read-only, with tools refused, so
the next turn continues as if they had not run. While a turn is running or waiting
for a tool, after another provider answered, or when the saved state lacks tool
results, they run in a temporary conversation with the session's history instead,
which sends the whole history again.

Side questions receive current instruction updates. The next ordinary turn
still receives those updates. If Grok Build resumes an interrupted answer from a
checkpoint, the text received before the interruption stays in the answer.

## Usage and cost

Tool steps report estimates of streamed output and reasoning; the final step
reconciles them with Grok Build's Run counters. Input plus output still equals the
accepted checkpoint occupancy. Unexplained isolated jumps can retain the prior
measurement with `checkpoint-held-spike` metadata; see the [confirmation policy](checkpoint-occupancy.md).
Estimates and the one-token display minimum can
exceed measured output, and output at its catalog rate can raise the minimum
settlement cost. See [accounting limits](reference.md#known-limitations) and
the [billing diagnostics](cache-log-runbook.md#3-validate-the-totals-sent-to-opencode).

## Usage limits

OpenCode loads the terminal, Desktop and server entries from one package. With a local checkout, register the package directory to include Desktop. A minimal wrapper that exports only the server and TUI does not include Desktop. Disable the old standalone quota sidebar and remove any separate `dist/gui-experimental` plugin path before upgrading. Desktop may ask to approve the new panel's sign-in and disconnect capability.

Open the panel and select Grok Build, GitHub Copilot or ChatGPT. Pick a saved login or follow the host's sign-in prompt. Confirm the selected account before removing it. A switch changes the active OpenCode connection on this machine. An in-flight request can still finish on its original login. API keys and ChatGPT subscription allowances are separate. The public package reads OpenCode connections locally and has no account synchronization service.

Desktop follows the active project when you switch tabs. Each project reads its own quota settings. A late reply from another project or from a previous account selection cannot replace the current list. Two projects that request the same login and allowance at the same time share the pending request.

Within each card, unlimited accounts appear first, followed by the highest remaining percentage. Accounts without a reading appear last. Sorting leaves the active login and the order of the main cards unchanged. During a refresh, cached readings retain their colors and Desktop shows progress in the footer. Desktop follows the host's reduced motion setting when the list changes.

The Grok Build card and account list read the allowance for each login. With one signed-in Grok Build account, the panel uses `providers.grokbuild.headers["x-cursor-team-id"]` when set, falling back to the legacy provider's header if absent. The value is a positive decimal ID supplied as a string. A missing or invalid value leaves the login's own selection in place.

With multiple sign-ins, the panel uses each login's own saved ID or its dashboard default. A global header cannot identify which account it belongs to. If an allowance request fails, the panel can show an earlier reading only for the same login and the same allowance.

The panel reads the personal plan first, then the account's overall allowance. If Grok Build supplies only a percentage, the panel leaves the dollar fields blank. A pooled or on-demand allowance is separate from the personal balance.

The usage RPC checks the configured ID against the signed-in account before sending it with a dashboard request. If the account has no access to that ID, the RPC uses the account’s default.

| Command | Action |
| --- | --- |
| `/quota` | Refresh the readings |
| `/quota-cursor`, `/quota-copilot`, `/quota-openai` | Open the provider's account list |
| `/quota-names` | Toggle account labels |
| `/quota-language auto`, `en`, `zh` | Choose the interface language |

Clients using `./rpc` can subscribe to `quota` events or call `view({inspect: true})` to inspect a running server without subscribing or requesting balances. While the panel is open, it refreshes readings independently. Switching one login refreshes only its card, even when another service is slow. Opening a different provider's list dismisses pending edits that you have not confirmed. A failed reading can be retried without signing out.

### Optional Desktop widget

The old Grok Build composer widget in `dist/gui-experimental` remains available for installations with a custom server-only wrapper. It uses the separate `cursor.usage` RPC. The bundled multi-account panel uses `quota`; settings for the old widget do not hide or refresh the new panel.

If the login or allowance changes during a refresh, the widget checks the new selection once before returning a reading or login error. A second switch ends that read. Hiding the widget during login lookup stops the pending dashboard request from starting.

## Workspace directory

OpenCode 2.x's long-lived daemon often starts from `$HOME` (or another spawn cwd), so `process.cwd()` is not the active project. The provider resolves the session workspace in this order:

1. Request header `x-opencode-directory` (URI-encoded absolute path; per-request). The plugin adds it on `session.hook("model.request")` for the `grokbuild` provider from `ctx.session.get()` → `info.location.directory`, falling back to the last known session directory, then `ctx.location.directory`. It rides the AI SDK call options only and is never sent to Grok Build, so it does not depend on in-memory state shared with the module copy that runs the model.
2. Session mark from session hooks → `ctx.session.get()` (`info.location.directory`) — fallback within the same module copy only
3. Static `createSdk({ workspaceRoot })` / process cwd as last resort

The plugin also forces OpenCode 2.x's `path` / `shell` tool dialect when advertised schemas are opaque, so bridged file tools do not fall back to the legacy `filePath` / `bash` names under a multi-project daemon.

## Native media

Native media is on by default. The provider starts with these settings and selects the PDF models automatically:

```json
{
  "nativeMedia": {
    "pdfPages": true,
    "imagePaths": true,
    "videoModels": ["gemini-*"],
    "generatedVideo": true,
    "restrictAttachmentTools": false
  },
  "mediaCommands": true
}
```

To change one setting, pass an object with just that field in the plugin entry's `options`; the other fields keep their defaults. For example `{ "nativeMedia": { "imagePaths": false } }` keeps PDF, video and generation on and removes `cursor_image_path`. Turn everything off with `{ "nativeMedia": false }`, which also removes the media tools and both commands. `{ "mediaCommands": false }` removes only `/cursor-imagine` and `/cursor-imagine-video`.

Model lists hold upstream wire IDs. An entry may end in `*` to match every ID with that prefix, so `gemini-*` also covers Gemini versions released later; an entry without `*` must match exactly. The default video list includes only Gemini. You can explicitly list a verified wire ID from any family. This advertises video input in OpenCode, but the service can still refuse it. An empty list (`"pdfModels": []`) turns that input off.

The settings apply only to the `grokbuild` provider; other providers' requests keep their tools and attachments. Fast and context-tier choices resolve to their upstream ID before matching. The provider publishes only models it discovers and never changes the selected model. Account-specific results still need a live check.

### PDF documents and pages

The automatic PDF list includes `gpt-6.3-astra*` and `gemini-*`. When the local reader is installed and `pdfPages` is on, it also includes these tested wire IDs and their context and Fast entries:

- `claude-sonnet-5-6`, `claude-sonnet-5-5`, `claude-opus-5-6`, `claude-opus-5-5`, `claude-haiku-5-5`, `claude-haiku-4-5`
- `gpt-6.2-astra`, `gpt-6-astra`, `gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-6-sol`, `gpt-5.6-sol`, `gpt-6.1-terra`, `gpt-5.6-terra`, `gpt-6-luna`, `gpt-5.6-luna`
- `grok-4.7`, `grok-4.6`, `composer-2.5`, `muse-ember-1.1`, `muse-spark-1.3`, `muse-wonder-1.0`, `auto-smart`

Each of these models read a text page and a scanned page with the reader. The PDF indicator describes this attachment path. Scan quality, the selected model and permission to read the file affect the answer. To choose your own list, set `nativeMedia.pdfModels`. A list you supply replaces both parts of the automatic list, including when it is empty.

The original PDF travels as `SelectedContext.selected_documents`. Grok Build may request a copy under the provider's `uploads/` folder for subsequent reads. A native `ReadFile` can request the original bytes via `ReadSuccess.data`. The remote agent can then return just the text layer. Text-only reads cannot expose scans or figures.

`pdfPages` enables the [Grok Build Rust page reader](../00_Native-PDF/README.md) when the binary for the running platform is present at `dist/pdf-reader/<platform>-<arch>/cursor-pdf-reader` (`.exe` on Windows), for example `dist/pdf-reader/win32-x64/`. A local clone builds it with `bun run build:pdf`, separately from `bun run build`, on the same operating system and architecture as the OpenCode service. A missing binary leaves the original-file transport available and keeps the extra schema fields out of the tool catalog.

The provider guides the model to try Grok Build's native reader first and ask for visual pages when needed. The model chooses the call order. In the `opencode` namespace, `read` accepts two additional PDF parameters:

- `pages`: one-based page or range, e.g. `2`, `1-3`, `8-` or `1,4`. Selections are sorted and deduplicated. Required for documents longer than 10 pages. At most 20 pages per request.
- `format`: `image` (default, 150 DPI JPEG, quality 85) or `text` (selected text layers with page headers).

OpenCode's original read tool handles the actual path and permissions. If the host reports its 20 MiB ingest limit for a PDF explicitly attached to this turn, an enabled larger attachment budget allows the plugin to read the same unchanged document after a fresh permission check. A refusal or cancellation stops the read. The provider verifies a managed upload against its save receipt and content digest. The worker has a 60-second deadline. It receives only bytes on stdin and returns the selected pages on stdout. The provider sends individual MCP image parts and a page count to Grok Build. No page files, OCR service or Python runtime are required. The original file and requested pages can both reach the selected provider and count towards context usage.

### Images and video

- Set `nativeMedia.videoFps` to a number in the inclusive range 0.25–20. The per-request SDK option `providerOptions.grokbuild.videoFps` takes precedence. The plugin sends field 4 of each `SelectedVideo` with the original bytes. An invalid value rejects video turns. Omit it to leave sampling up to the service. The server controls the effective sampling rate.
- Desktop can omit the model on an existing chat. The provider uses the selected session model for explicit attachments and still checks the file name, path marker, read permission and file identity. The outgoing message replaces the generated video path with an inline attachment marker.
- An ordinary question with an attached video runs without tools, including shell, file reads and delegation. After a reconnect, the answer keeps its streamed text and the provider checks delivery against the original message. The restriction ends with that turn. Media generation commands retain their save permissions.
- With provider debugging enabled, `native video: encoded` reports the count, lengths and requested FPS. `native video: checkpoint matched=true` means the returned turn references the same ordered video bytes. A missing or mismatched receipt produces an unverified notice. This confirms delivery only. Sampling and interpretation happen on the server.
- Select a model that accepts the actual file. The plugin does not open live streams, transcribe audio, extract frames or send a video to a generic subagent. An audio track inside a supported video travels with the container. Standalone audio is rejected.
- When several new user messages arrive together, their images retain message order and take priority over older images. If the current batch exceeds the shared budget, submit fewer files together. Before delivery, queued attachments must still match the published model, enabled formats, permissions and original files. A rejected file stops the entire batch. Attach changed files again.
- With an explicit `maxAttachmentBytes`, supported images above 288 KiB are captured before host normalization. Set `originalImages: true` to apply this to smaller images as well. This covers directly supplied file and data URLs and recognized desktop selections. A reference to an existing host blob can only carry its stored bytes. Local files require permission and a matching file identity at delivery.
- The server can enforce a smaller decoded request limit, such as 16 MiB, including request metadata and conversation state. When the server returns an explicit `readMaxBytes` failure, the provider stops retransmission and observes that limit in memory for ten minutes for the same endpoint and login. A new sign-in or process may have to discover the limit again.
- At most 16 original PDFs and five MP4 or WebM files per request. Each video is limited to 15 MiB. PDFs, video and images share 20 MiB by default. Set `nativeMedia.maxAttachmentBytes` in bytes to change the shared budget and enable explicit large-file intake. `maxInlineVideoBytes` and `maxRequestBytes` can lower the per-video and full request limits. The uncompressed request including context must fit within 50,000,000 bytes. Lower model limits apply when reported. The checks validate the PDF prefix and video container structure. They do not decode the file. Host and remote limits can be smaller.
- `imagePaths` makes `cursor_image_path` available for a writable Grok Build session with user images. It takes only `index`, counted from 1 across the latest batch of user images in message order. It checks the owning session. A regular unchanged local file can be reused after read authorization. A path-only attachment must still match the selected file. If the original bytes are available inline, pasted images and changed or missing sources use those bytes under `assets/input-<digest>.<ext>` with external-directory and edit permission checks where applicable. Another request for the same bytes can reuse the same file. A declined read or write is final. Keep `copyInputImages` off for this mode.
- Inline videos use `SelectedContext.selected_videos` on enabled `gemini-` IDs. In OpenCode 2.6.3 generic `ai-sdk` video parts are filtered out. The Grok Build hook keeps the bytes in JSON-safe request options, with a temporary slot for each file. The SDK checks the selected model and restores the files in order before calculating retry identity. The slot is absent from the Grok Build prompt. The raw video stays in the provider request; it never becomes a sequence of images or a transcript.
- Files are selected from the current user batch. The plugin checks PDF and video support before the SDK processes new attachments, even when ordinary coding tools are enabled. Title and compaction helpers skip the additional transport. A locally rejected upload or generation command stays visible in history. A subsequent question excludes it when OpenCode records the failed step between the requests. Network failures alone do not discard attachments. Pending messages in the same batch stay together.
- A Gemini checkpoint can contain a video reference even on a later text-only question. When you disable video or switch to a model without inline video, the next fresh turn rebuilds the same conversation from OpenCode history, including completed tool results. This can cost more input tokens. Previous written descriptions remain available, and the model is told that it cannot inspect the original recording. The next compatible checkpoint resumes normally. To inspect the recording again after this change, select a supported model and reattach it. This policy leaves a held tool step and an in-flight recovery alone.
- `restrictAttachmentTools` narrows the host catalog for PDF and video attachment turns to native reads and the applicable private saver, including during tool continuations. Use it to evaluate native handling in an isolated location. It also removes ordinary coding tools from those turns. Other coding turns keep their normal host tools.

### Watching a local video from any model

OpenCode's `read` refuses video files. `cursor_watch_video` closes that gap for every `grokbuild` model and for subagents. It takes a `path` and a `question`, with optional `start`, `end` (seconds) and `model`. It is registered while `videoModels` is not empty and the host offers permission checks; other providers' requests do not list it.

Attach a whole MP4 or WebM directly to send the original bytes to a model with video input. A text mention of a local filename, including one in a compacted summary or tool result, does not count as an attachment or change tool permissions. A matching receipt confirms the bytes reached the conversation checkpoint. It cannot prove how the service sampled them or whether the answer is correct.

If a note, a follow-up instruction or a second clip arrived after the video, the provider checks that each later message still matches what this Run sent. A missing clip, changed follow-up or conflicting reference leaves the answer marked `unverified`, including after a reconnect.

By default a model can also advertise video input in the catalog. An explicit denial wins over any match. If you supply `videoModels`, only your patterns are eligible and an empty list disables video. A model name or an image-input flag alone does not establish native video support.

The tool first checks `external_directory` where applicable and `read` for the actual file. With the default settings the clip then takes one of two routes:

- **Into the current conversation**, when the calling model receives video itself, no `model` is set and the range is at most `nativeMedia.videoInjectSeconds` (default 180; 0 disables this route). The provider sends the clip as the attachment of a mid-turn message (`inject_context_action` with `selected_videos`) before the tool result, and the model answers from it. Follow-up questions need no second upload. The clip counts as context on every later turn: about 200 tokens per second on Gemini 4 Neon, measured with clips of 100 and 176 seconds.
  - Grok Build keeps a clip twice in the conversation state, as raw bytes and as base64, and its CLI does not transfer a state above 100 MiB. The provider attaches clips only while the state stays under 80 MiB, which leaves room for about 33 MiB of video per conversation. Beyond that the tool uses a separate Run.
  - Compaction, a rebuilt history or a change to a model without video drops the clip. The tool result names the path and range, so the model can call again. In a history rebuilt after a dropped connection or a restart, that result states that the clip is gone. A Run resumed from a checkpoint without the clip gets the same warning as a note.
  - If the write fails, or Grok Build rejects, cancels or defers the clip, the model is told that it has not seen the video. It can request a separate Run by setting `model`. If the returned checkpoint does not confirm the clip, the answer ends with an "unverified" notice.
- **A separate Run** in every other case, with the clip as `SelectedContext.selected_videos`. The default reader is Gemini 4 Neon, else the first listed model with native video. The Run has no host session: it does not see or change the caller's conversation, runs no tools, and its bytes are released when it ends.

For both routes:

- Picture and sound are uploaded to Grok Build. Do not use the tool for material that must stay on the computer.
- `videoFps` applies.
- An MP4 or WebM within the inline limit travels unchanged. The tool re-encodes other supported containers, larger files and time ranges to H.264 with FFmpeg from `PATH`, up to 720p, in a temporary directory that is removed. At the lowest accepted quality about eleven minutes fit in one call; for a longer recording the tool asks for `start` and `end`. Playlists and remote sources are refused.
- A MOV, MKV, AVI or similar file attached to a model with video input stays in the message as a path, and the model opens it with this tool. Attached MP4 and WebM files still travel with the prompt itself.
- A separate Run's result names the reader, the bytes sent and the range offset. `verified: false` means the returned checkpoint did not confirm the clip. An answer without a normal finish starts with an `INCOMPLETE` notice and has `complete: false`. Grok Build's end-of-turn message has no known stop reason, so an answer the server itself shortened but ended normally cannot be detected.
- Each call uses quota on the signed-in account. OpenCode does not add a separate Run to the session's displayed cost; the tool metadata has its token counts.

### Generation and saving

With native media enabled, the plugin registers `/cursor-imagine <prompt>` and, when `generatedVideo` is true, `/cursor-imagine-video <prompt>`. Each queues a Grok Build turn in a writable session. It asks for the directly listed tool or discovery through `GetDynamicTools` in the `cursor` namespace and invocation through `CallDynamicTool`. These commands limit host tools to reads, the applicable private savers and on-demand reference paths. There is no new inference endpoint or automatic substitute. The account can be charged for the model turn or generation even if a local save is declined.

`GenerateImage` uses its existing approval and binary image save path. `GenerateVideo` display events describe activity. A local MP4 requires an ordinary binary write into `assets/` matching a unique pending generation and filename. A remote upload remains remote. The provider skips its signed URL. A command which lacks a confirmed local receipt emits a notice.

The private `cursor_artifact_save` takes one opaque handle for a document or generated video. It checks the owning session, resolved cache directory, `external_directory` where applicable, `edit`, cancellation and collisions. A PDF upload must match the submitted bytes and filename. An occupied document path with different content fails; generated video may get a distinct name. The shared staging budget is 50 MiB per file and 400 MiB overall. Successful receipts refer to the actual file. Display payloads never authorize writes.

The [wire fixtures](../test/fixtures/grok-build-media.vendor.json) are derived from Grok Build agent host 2.0.21. The CLI's local video service has a feature gate. Only a live remote Run can establish service availability, media interpretation and generation results for a specific account.

## Run limits and task status

Grok Build's `SubagentAwait` can check a background task with an id returned by an authorized Task execution on the same Run. A check waits up to one second for a running child and has a 1.5-second host lookup deadline. A still-running result permits a later check. The adapter verifies the parent before reading the child and again before returning the final text. It withholds tool outputs, reasoning and host errors. A replacement Run cannot look up an old child by guessing its id.

On Windows the host can move a command to the background even at a cancellation deadline. A result notice names the running job. Check that job before repeating an operation with side effects.

The response reader slows a single Run when 256 frames or 8 MiB are queued. It resumes below the lower thresholds. A single frame is limited to 64 MiB before and after decompression. Pending tool frames have a separate 64 MiB budget. These are per-queue limits. On an overflow, check what the host already executed before continuing. The provider refuses an automatic retry.

## MCP tools

OpenCode 2.x routes MCP servers through Code Mode unless their config sets `codemode: false` (the host default is `true`). Code Mode tools do not reach the model individually: the provider only sees a single `execute` tool, so Grok Build cannot call an MCP tool such as `github_create_pull_request` by name.

OpenCode owns placement. This plugin leaves the shared registry and server configuration unchanged. The direct catalog can contain both `execute` and individually exposed tools. Only `execute` can resolve its nested catalog.

**Grok Build layer:** Grok Build discovers direct definitions through GetDynamicTools and invokes them with CallDynamicTool. The MCP-state reply (exec #36) and execution use the current request's permitted tools, exact namespaces, aliases and schemas. Cached names keep their prefix order but grant no access. A continuation can add, replace or withdraw tools without rebuilding the conversation.

No extra configuration is needed. Declare MCP servers in `opencode.json` as usual:

```json
{
  "mcp": {
    "servers": {
      "github": { "type": "local", "command": ["github-mcp-server", "stdio"], "codemode": false },
      "docs": { "type": "remote", "url": "https://example.com/mcp" },
      "executor": { "type": "local", "command": ["my-executor"], "codemode": true }
    }
  }
}
```

Here `github` requests direct placement, `docs` follows the host default and `executor` explicitly uses Code Mode. Server names are normalized into tool namespaces (`my.docs` becomes `my_docs`). The longest configured prefix determines the server for a flattened host name.

A prompt sent before those servers finish connecting will not see their tools. OpenCode connects MCP servers asynchronously and does not block startup on a slow server. The next turn in the same session includes the tools that have connected. That first-turn gap is expected host behavior, not a missing catalog placement.

## Feature parity vs the classic plugin

| Former classic plugin (OpenCode 1.x, removed in 0.11.0) | OpenCode 2.x plugin |
|---|---|
| `config` hook registers provider + models | `ctx.provider.transform` + `editor.add` + `reload()` |
| `auth` hook (OAuth + API key) | `ctx.integration.transform` + `/connect` |
| `tool` hook (`custom_websearch`, `cursor_image_save`) | `ctx.tool.transform` registers handle-only `cursor_image_save` (`codemode: false`, `permission: "edit"`, output schema) so generated images can be committed. `todowrite`/`todoread` only when `CURSOR_OPENCODE2_TODOS=1` (or `true`) and the host catalog omits them. Off by default. OpenCode 2.x's native `websearch` tool owns permission checks and uses the provider registered through `ctx.websearch.transform`. Plugin tools call the public `ctx.permission.assert` with the executing session, agent, tool source and actual resource before accessing data or saving an image. Image saves assert `external_directory` and `edit`; optional todos assert their own actions. Missing permission APIs fail closed. Web search keeps its native executor. |
| `event` hook (session activity) | `ctx.event.subscribe` |
| `tool.execute.before` / `.after` | `ctx.tool.hook(...)` |
| Post-approval `shell.env` injects soft-bg / spawn wrappers (1.x has no background jobs) | Soft-background and background-spawn use the host `shell` tool (`timeout` without `background`, or `background: true`). `ctx.shell.hook("create.before")` installs a same-basename adapter for Grok Build deadlines the host would otherwise clear. The command stays unchanged for the host's permission scan; the payload uses the selected shell and `-o`/`+o` options before `-c`. A soft-background call with a hard deadline keeps that deadline inside the host-owned process group. Never open shells through HTTP `ShellApi` from the plugin. |
| `chat.params` flags compaction turns and names the current agent | `session.hook("context")` / `"compaction"` sets `options.opencodeCompaction`, `options.opencodeHostAgent`, and the session marker |
| `plan_enter` / `plan_exit` | OpenCode 2.x's primary `plan` / `build` agents are selected through `session.switchAgent`. Grok Build mode entry is applied after its Run reaches a safe terminal boundary. CreatePlan persists the plan through an advertised host `write` or `patch` into the Plan directory, shows it, and asks through `question` whether to switch to `build` and start implementing; Yes ends the plan Run before selecting `build` and continuing. No or dismissal ends the current turn, keeps `plan`, and requires a new user message before further work. Typed freeform feedback continues the same turn in plan mode with that text as the CreatePlan reply. |
| Host `todowrite` builtin | OpenCode 2.x dropped host todo tools. Plugin-owned `todowrite`/`todoread` stay **off** unless `CURSOR_OPENCODE2_TODOS=1` (or `true`). When enabled they register as **direct** catalog tools (`codemode: false` + `output` schema, in-memory per session) unless `editor.get`/`list` already owns those names. With the flag unset, no provider todo tools are registered. Grok Build TodoWrite/TodoRead mirror into them only when they are advertised. |
| Host `task` tool | Native Grok Build Task uses the advertised `task`, or OpenCode 2.x `subagent` (`agent`, `description`, `prompt`, optional `sessionID`). OpenCode runs it in the background. |
| — | `credential.switched` clears the token cache and reloads models |
| — | `activation: "auto"` lists the inventory while any Grok Build login exists. It is not bound to one with `sourceConnection`, which would hide every model during an account switch |
| — | `ctx.websearch.transform` publishes Exa results as `{url,title,content,time}` for OpenCode 2.x's native permission-gated `websearch` tool |
| Package root / `plugin` | OpenCode 2.x `Host.resolve` loads `exports["./server"]` → this entry (`{ id, setup }`); the package root default-exports the same plugin. The 1.x `./plugin` and `./plugin/v2` entries are removed. |

Only validated host calls open edit rows. Deferrals and handoffs add no extra
row. An outcome without a write, including a refusal after an authorized read,
is text. For other providers the request hook converts only matching old
empty edit calls and results from Grok Build to notices. It leaves stored history
and real tools intact and does not add Grok Build's private request options or
status metadata.

Native soft-background and spawn results come from the host shell tool. Grok Build
cancel-on-timeout still wraps the command so the process is killed at Grok Build's
deadline (the host otherwise moves a foreground timeout to the background and
would report exit 0). A host notice that the user moved a command to the
background is reported as backgrounded, not as success. The native final
`Exit code: N` block remains in history on its own line and is removed
from live stdout when it matches the captured outcome, including when a
command printed nothing and the notice is the whole result. Native signal and
timeout notices also start on their own line. Other text blocks retain their
exact bytes.

AwaitShell polls a session-owned `terminals/<id>.txt` backed by the host's shell
handle and output file. Its footer uses the host's exit status. Past 8 MiB the
record keeps the newest output; it and every read of it say so, and the record
names the host's file with the full log. The native job
appears in OpenCode's job inventory and its Stop action belongs to OpenCode.
A managed server restart with a daemon handoff can recover the same job. A
positive soft window with a hard deadline keeps the deadline inside the native
shell process group, so restarting the server does not restart the deadline. At
the deadline the command's output ends with `Timed out after <N>ms.`

If the OpenCode server stops and takes the job with it, the host never reports
the job's end. After a restart the provider checks whether the recorded process
still runs on this machine. If it does not, the record ends as `aborted` with
`exit_code: unknown`. Its end time is the job's last sign of life: its newest
output, or a read of the record that found its process running. The notice
also says when the provider found the job gone.

OpenCode posts
[`<background-result kind="shell" …>`](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/shell/result.ts#L79-L100)
for native background jobs; the provider treats final-state wrappers (all kinds)
as host notes and filters them for #150 (one report; suppress after AwaitShell
final or Stop). OpenCode starts a turn for each notice. When every notice of that
turn was already reported, the provider ends the turn without a request to Grok Build.
A shell that a signal ended during, or within 10 seconds after, the session's own
`kill`, `pkill`, `killall` or `fuser` command gets no reply either; its notice goes to Grok Build
with your next message.

Shell output keeps path-like text, whitespace and successful timeout-shaped
text unchanged. Internal wrapper markers are removed without trimming command
output, and failed shell streams retain partial output alongside their error.
A host shell failure reaches Grok Build once as stderr in streamed and unary
results; distinct command output remains on stdout.

The shell integration follows the host's execution order.
OpenCode 2.5.1 [runs `create.before` before its permission callback and then spawns the selected executable](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/shell.ts#L960-L985),
so the adapter keeps the original command and shell basename intact for
[the native scanner](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/shell.ts#L376-L411).
OpenCode 2.x's [AI SDK conversion lowers tool errors to ordinary text](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/aisdk.ts#L694-L712).
The session hooks preserve the native result status in each tool part's provider
metadata before conversion, so reads, writes, deletes and other tools remain
failures in continuations and replayed history. The tool after hook retains typed
permission causes to distinguish configured denials from user rejection;
successful output that resembles an error is left successful.
A [decline without feedback bypasses the tool after hook](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/permission.ts#L363-L369).
The permission and terminal-failure events release unstarted shell reservations
immediately; running jobs retain their records. Disposing another project's setup
keeps pending shell approvals while an event observer remains. A replacement
setup retains rejections received during its reload gap, including across module
copies. Only the final live observer releases the remaining pending wrappers;
an event subscription that fails during startup does not retain that ownership.

Generated-image saving uses the handle-only `cursor_image_save` tool. Stock OpenCode 2.x has no public `ask` on its tool context, so the 2.x entrypoint advertises the tool with `permission: "edit"` (agents that deny edits do not get it) and, before writing, asserts `external_directory` and `edit` on the actual target through the plugin's `ctx.permission.assert`; without that API the save is refused. The id is opaque, so the model cannot write arbitrary files.

## Background task results

OpenCode returns a child session ID when it starts a subagent. Grok Build receives the ID and the host's launch instructions. The child reports back automatically. A follow-up with a prompt goes to that child through the host's `subagent` tool.

If a native Task names a model, the provider looks it up in the current Grok Build catalog and passes the matching model and variant to OpenCode. Exact model IDs take precedence over effort suffixes. For example, `gemini-4-carbon-high` can select `grokbuild/gemini-4-carbon-1m#high` when the 1M entry is the visible choice. An unavailable or ambiguous selection returns a tool error. A Task without a model keeps OpenCode's inheritance rules.

Grok Build can also request a status check, a timed wait or a read-only resume with an empty prompt. The provider handles these without sending a new instruction to the child. A zero timeout requests one status check. Up to 16 waits can run concurrently. While a wait is open the provider sends a heartbeat every three seconds and continues to process incoming requests. Withdrawing a wait leaves the child running.

The provider verifies that the current Run received the launch receipt, that the host still permits `subagent`, and that the session still belongs to this parent. A follow-up waiting in the child's inbox keeps the wait open until the new turn is visible. A completed wait returns the final answer and tool count for that turn. The child's intermediate work stays in its own session.

## Task attachments

Grok Build Task attachments reach the native `subagent` prompt as exact, quoted
file paths, retaining Grok Build's description input. The child opens each file
through its own permission-checked tools; attachment bytes are not read into
the parent. Choose an image-capable child model for image inspection. See
[shared subagent routing](reference.md#native-subagent-routing).

## File editing

OpenCode 2.x selects `patch` (input `{ patchText }`) for eligible GPT models and
removes `edit` / `write`. The provider accepts direct dynamic patch calls and
converts native Grok Build file operations from the current permitted catalog. It refuses
patch operations that would lose CRLF bytes before changing a file. Native
`edit` keeps the changed region and any lines needed to identify it even when
Grok Build returns LF text for a CRLF file. In mixed files, native text edits
check for overlapping matches after converting CRLF to LF for comparison.
Direct writes keep their requested bytes.

OpenCode 2.x starts every tool call of a step as soon as it arrives. In a step
that changes a file, calls the model wrote after the change reach OpenCode in a
later step, once the change finished. A denied or stopped change cancels them,
and Grok Build is told they did not run. See [tool call order](reference.md#tool-call-order-around-file-changes).

## Interrupted model requests

If Grok Build resumes a plain answer from a checkpoint and starts by repeating
everything already shown, OpenCode displays only the new suffix. A partial
match is kept. This check applies within one interrupted turn, before tools,
steering or progress notes. It skips short answers (under 32 characters after
trimming) and answers longer than 65,536 UTF-16 code units.

OpenCode retries a transient failure after only text or reasoning when the
turn has no new checkpoint. An unfinished tool display row also permits retry
if no exec or started tool lifecycle arrived; it closes without execution.
Stateful activity stays a replay barrier; Grok Build summarizing an oversized
history inside the turn is not one. Like Grok Build CLI, an active Run with no
pending host work fails after 30 s without an inbound frame; heartbeats and
partial inputs renew that deadline, while client heartbeats do not. The 600 s
transport read-idle watchdog remains a backstop. A drop immediately after
completed tool results can rebuild from complete host history
before new output; missing results or unrepresented activity remain final.
Earlier polls of a background shell's terminal record, which the provider
answers itself, need no result in history; nor does the provider's bare-status
refusal of Grok Build's request to move a running shell or subagent to the
background, or an AwaitShell Grok Build ran that slept its whole length or timed
out with the shell still running. A drop during a poll of that same waiting
shell can also recover. A wake, a reported exit or a separate terminal read
still counts as new information on the interrupted step.
An early steer or host note Grok Build took into that Run does not block the
rebuild when host history holds it: a steer once OpenCode has added its copy,
a note while its text is still in history.
The rebuilt history goes in as earlier user turns, so Grok Build summarizes what
does not fit and keeps the request. A model with a measured silent cutoff
([effective context](effective-context.md)) reports a rebuild over 80% of that
limit as a context overflow (413), so OpenCode compacts instead of retrying. Recovery retains the latest eligible checkpoint across token renewal, including
a rejected credential on an untouched resumed attempt. Checkpoints received
while a completed tool result drains remain eligible only after Grok Build acknowledges
the matching tool completion. A late pre-result checkpoint cannot authorize replay.
Question, mode-switch and plan replies use the same acknowledgement guard;
display-only todo mirrors do not wait for a second completion. Saves of
Grok Build's input-image copies, which name no call and are never completed, do
not wait either; Grok Build gets their reply at once, and a Run it finishes while a
save waits for approval is kept until the save is answered. [Passive cache copies](reference.md#saving-images)
are opt-in. A skipped copy is answered without staging bytes. Explicit workspace
saves wait for the host result even if the bytes match an attachment. A generated image's save waits for its
GenerateImage completion. A resumed Run counts the images
the interrupted Run sent. Terminal drains
recognize matching completions too. Follow-ups retain
checkpoints received while opening the new Run. Two resumed attempts that stream without saving a
checkpoint end the turn.
History recovery keeps completed results from earlier resumed Runs too.
Completed inline catalog lookups, validated timing fields and model usage updates
do not block it. Unfinished, spilled, malformed and unknown server-side work still do.
If recovery stops, check the tool results in the turn before continuing. A message
the provider could not verify may have arrived several tool calls before the disconnect.

For connection and sleep/wake diagnostics, set
`CURSOR_PROVIDER_RECOVERY_DEBUG=1` before starting the daemon. This records recovery
metadata without prompts or tool payloads. `recovery: h2 terminal` records the events
the runtime reported. An abort alone can produce `ERR_HTTP2_STREAM_CANCEL`; only a
reported reset supplies a numeric `rst`. Connection loss and GOAWAY reflect
what was known at the first terminal event, before connection cleanup.
Compare `turnBarrier` on the interruption
with the first unknown field layout logged for that attempt.
By default, full and recovery-only logs share the
[recycling policy](cache-log-runbook.md#log-recycling-design): on the first write
and hourly thereafter, a file above 50 MiB is compacted in place to roughly its
newest 25 MiB of complete lines.
Set `CURSOR_PROVIDER_DEBUG_LOG_MODE=rotate` before starting the daemon for
configurable [numbered archives](cache-log-runbook.md#numbered-rotation).

The provider shares Grok Build CLI's limits of 10 transport retries and 3 server
retries across this turn, including OpenCode's retries. OpenCode can stop earlier.
The host's plain-text interruption notice does not reset the provider's budget,
including appended `<system-reminder>` or `<system-update>` text parts.
Only retry identity ignores these notes; Grok Build still receives their content.
Set `CURSOR_ENDLESS_RETRIES=1` or `true` before starting the host (or its daemon)
to bypass count limits while retaining replay guards, Stop, final errors, the
two-resume cutoff and the 180 s consecutive semantic-stall retry window. A step
the host receives ends that window; the next stall starts a new one.
See [retry limits](reference.md#retry-limits) for classification and SDK options.

## Mid-turn steers and Stop

A plain-text steer without files or skills can reach an actively pumping Grok Build
Run before OpenCode reaches its next step boundary, including during AwaitShell.
Messages that cannot be admitted early retain the normal host delivery path.
Answered copies are deduplicated across restart/retry, while later identical
requests, unmatched messages and attachments remain intact. If a Run fails after
an unanswered steer was promoted or checkpointed and recovery cannot preserve
it, the provider saves the receipt with the checkpoint. The next attempt or
compaction rebuilds from host history, including after a restart and when that
rebuilt turn itself failed before its Run opened. Compaction fails
if the import would lose a promoted steer. The next turn sends any answered
steer's host copy that arrives after the import. Stop
notifies the Grok Build Run and saves recoverable state; the next turn preserves the checkpoint
when safe and otherwise rebuilds from host history. See [2.x incident lessons](../tasks/lessons/opencode-2.md#early-steers-stop-and-restart)
and [acceptance checks](host-compat-acceptance.md#opencode-2x-early-steers-and-stop).

## Planning and prompt ownership

Grok Build tools use their advertised invocation route. A supplied top-level
function is called directly; a SwitchMode, CreatePlan or GenerateImage listed
in a dynamic namespace is discovered and invoked through GetDynamicTools /
CallDynamicTool with its namespace, tool name and arguments. Discovery alone
does not invoke the tool or install a new top-level function. Each tool's
route is chosen per turn: SwitchMode can be dynamic while the following plan
turn supplies CreatePlan directly, so the model looks up a tool only in the
turn that invokes it and never looks up a supplied function.

If OpenCode cannot save a CreatePlan file, no review opens. When Grok Build gives
no final text, the provider reports the save failure and any reason the tool supplied.

An approved CreatePlan review ends the old plan Run before the host switches
to its build agent and continues implementation. Declining leaves it in plan.
Selecting the already active native agent keeps the current Run and adds no
continuation turn.

OpenCode 2.x owns its full system prompt and its vendor-maintained Plan agent. The provider forwards the host prompt verbatim as Grok Build's always-apply system-instructions rule (Grok Build does not follow a client-seeded `system` message); it does not copy or replace the 2.x prompt templates. Provider-added guidance is limited to protocol facts the host cannot know, such as Grok Build interaction bridging and the advertised direct tool catalog.

Call direct tools by their advertised names. For nested tools, Grok Build calls `execute` with `{ code }` and uses the exact paths and signatures from the host Code Mode catalog (or its `search` function). OpenCode still applies its own tool availability and permission checks when `execute` runs.

When Grok Build raises SwitchMode for `plan` or `spec`, the plugin selects OpenCode 2.x's `plan` primary agent after the current Grok Build Run has safely ended. Approved implementing targets select `build`. Grok Build's read-only Ask targets (`chat`, `ask`, `search`) keep the current agent, so they are approved even under the `plan` agent or a session edit deny. While the session runs the `plan` agent and no native `plan_exit` tool exists, a Grok Build SwitchMode out of plan mode is declined with a pointer to CreatePlan, whose `question` prompt is the approval to start implementing (without `question`, the user switches agents). A user switching agents in the OpenCode UI follows the same state path because `session.hook("context")` carries the active agent into the provider. After its own switch the plugin waits briefly for OpenCode's plan-mode note before continuing the turn, so that note is written once.

A session-wide edit deny keeps a saved plan from approving implementation or
switching to build, even if edits to the plan file are allowed. Change that
session rule in the client first. The plugin reads current `permissions` on
each context request and retries a failed lookup once. If the rules remain
unreadable, CreatePlan and implementing mode switches are blocked; ordinary
requests and native tool permission checks remain usable. Unknown rules are
never treated as an empty ruleset. Saving a plan under an edit deny ends that
turn before queued tools can run. Compaction reads no rules; a plan approval it
delivers for a waiting turn follows that turn's rules, and the session continues
under the build agent.
Current rule reminders also reach held tool continuations. Lifting a deny
supersedes its earlier reminder while preserving normal plan approval, including
when a deferred note restores an older deny. Ordinary tool steps without a deny
to supersede send no rule reminder.

An OpenCode agent or system-prompt change keeps the sticky Grok Build conversation, as Grok Build CLI keeps its conversation across mode flips. The conversation's first system context stays frozen as the system-instructions rule, so the prompt cache survives; the new agent and the changed host instructions arrive as a Mid-Conversation System Message on the next user turn, which the model follows. The host agent and prompt hash are persisted with the checkpoint for diagnostics only. Ephemeral title/generation calls do not alter that identity.

## Safe transition

Three plugin shapes have existed for OpenCode 2.x. Only the last one is current.

| Era | How models showed up | Status |
|---|---|---|
| OpenCode 2.x **next** (`@opencode-ai/plugin@next`, `ctx.catalog`) | In-memory `ctx.catalog.transform` | **Removed.** OpenCode 2.x has no `ctx.catalog`. |
| Config dump (`55126a8` and follow-ups) | Surgical JSONC upsert into `$OPENCODE_CONFIG_DIR/opencode.json(c)` → `providers.cursor` (often a large `models` map) | **Deprecated.** The plugin no longer writes config. A leftover `providers.cursor` is a second writer and can fight the in-memory inventory. |
| **Current** | In-memory `ctx.provider.transform` + `editor.add` + `reload()` | **Use this.** Nothing is written into `opencode.json`. |

`55126a8` (`fix(opencode2): support stable 2.x without ctx.catalog`) is the commit that introduced the `opencode.json` dump: stable OpenCode 2.x had dropped `ctx.catalog`, so the plugin copied the discovered list into `providers.cursor`. That file could grow to thousands of lines. The current plugin replaces that workaround with the host's in-memory provider editor.

### Before you switch

1. **Stop the daemon** so it cannot rewrite config while you edit it:

   ```bash
   opencode2 service stop
   ```

2. **Use a dedicated config dir** (recommended even if you already do):

   ```bash
   export OPENCODE_CONFIG_DIR=~/.config/opencode2
   ```

   Mixing OpenCode 1.x `plugin` / `provider.cursor` with OpenCode 2.x `plugins/` in `~/.config/opencode` is the usual source of “models vanished after upgrade” reports.

3. **Back up config** before deleting the dump:

   ```bash
   cp "$OPENCODE_CONFIG_DIR/opencode.json" "$OPENCODE_CONFIG_DIR/opencode.json.bak"
   ```

4. **Install the current plugin** (a rebuilt [local clone](#from-a-local-clone)). Do not keep a next-era or dump-era `dist/` loaded via `$OPENCODE_CONFIG_DIR/plugins/cursor`.

### Remove the deprecated catalog dump

Open `$OPENCODE_CONFIG_DIR/opencode.json` (or `opencode.jsonc`).

- Remove the generated `models`, `name`, `package` and `integrationID` fields from the old `providers.cursor` dump. Keep settings you added yourself, such as quota headers. Remove the `cursor` object if it is now empty.
- If `"providers"` is then empty, delete `"providers"` too.
- **Keep** MCP, permissions, `plugin` / `plugins/` entries, and anything else you added.
- Do **not** leave a stub such as:

  ```json
  "providers": {
    "cursor": {
      "name": "Grok Build",
      "package": "aisdk:file:///…/dist/index.js",
      "integrationID": "cursor"
    }
  }
  ```

  OpenCode 2.x still applies that block through its built-in config-provider plugin. Name, package, and integration belong to the in-memory inventory now.

You can leave `<host-cache>/cursor-models.json` alone. That cache is discovery input, not the deprecated config dump.

Old `opencode.json.bak-*` copies from the dump era are safe to delete after the picker works.

### Load only the OpenCode 2.x entrypoint

Load exactly one Grok Build plugin: the npm package, the built checkout, or a wrapper that re-exports `dist/plugin-opencode2.js` ([Install](#install)).

Remove, if present:

- `cursor-opencode-provider` (the upstream package) or the old local name `cursor-for-opencode` under `plugins`, with or without a version or subpath, and any subpath spec of `opencode-grokbuild-provider`
- `"plugin": [...]` entries for either package (the 1.x key; 2.x uses `plugins`)
- any `file://…/dist/plugin.js` or `plugin-v2.js` path under this config dir (0.11.0 no longer builds them)
- `@opencode-ai/plugin-next` / “next” plugin pins in this package (the current 2.x entrypoint duck-types the host; it does not depend on `@opencode/plugin`)

### Restart and confirm

```bash
opencode2 service set env OPENCODE_CONFIG_DIR "$OPENCODE_CONFIG_DIR"
opencode2 service start
```

A local clone needs no further variable; see [From a local clone](#from-a-local-clone).

Then `/connect` → **Grok Build** if credentials are missing. Filter the picker by provider **Grok Build**. Models should appear without a generated model list in the config.

## Troubleshooting

| Problem | What to try |
|---------|-------------|
| `opencode2 plugin list` shows `-` for the ID and version, or the log says `Plugin entrypoint not found` or `Package checks only support registry and Git package specs` | The `plugins` entry is a package spec or subpath. Replace it with the local plugin directory ([Install](#install)), then restart the service. |
| No Grok Build models in the picker | Run `/connect` and select **Grok Build**. Check the built directory or wrapper ([Install](#install)). Filter by provider **Grok Build** and remove any [generated model dump](#safe-transition). |
| Daemon publishes an unverified entry | `opencode2 api provider.list` shows `"package": "aisdk:file:///…/opencode-grokbuild-provider-unverified-entry.js"` for `grokbuild`, so a model the `sdk` hook does not create fails to load. Rebuild (`bun run build`) so `dist/index.js` exists, keep the build's `package.json` (name `opencode-grokbuild-provider`, root entry `dist/index.js`), and restart the daemon. To name the entry yourself, set `CURSOR_OPENCODE2_DEV_ENTRY` before start; see [From a local clone](#from-a-local-clone). |
| No *Grok Build Usage* sidebar section or footer | **No `/cursor-usage` in the palette:** check that a local wrapper includes `tui.js` or a `"./tui"` export ([Config isolation](#config-isolation)). **Show Grok Build usage** means the display is off. The footer appears only on Grok Build sessions, as does the section until a first snapshot exists. The TUI waits for the server plugin's `cursor.usage` RPC, retrying up to every 30 s. With `CURSOR_PROVIDER_DEBUG=1`, a host that refuses the RPC logs `opencode2 usage: rpc registration failed`. A fetch error appears as `Usage unavailable: …`; automatic retries wait 30 min. |
| Usage cards but no cost grid | The grid needs every usage event of the last 7 days. A page that fails, a count that changes while paging, or a malformed event drops the grid until the next refresh; the cards stay. |
| The model cannot find an MCP tool and searches files for it instead | OpenCode puts tools inside `execute` by default. Set `"codemode": false` on that server for direct calls; see [MCP tools](#mcp-tools). |
| A prompt immediately after startup does not see MCP tools | Expected. OpenCode connects MCP servers asynchronously and does not block startup on a slow server. The next turn in the same session includes tools that have connected. Do not treat this as a catalog bug or delay startup to wait for MCP. |
| Picker / auth broke after an upgrade | You are likely still on the next-era `ctx.catalog` build or the dump-era plugin. Follow [Safe transition](#safe-transition) and restart. |
| `opencode.json` ballooned to thousands of lines | An earlier version wrote a `providers.cursor.models` map. [Remove the generated entries](#remove-the-deprecated-catalog-dump). The current plugin will not recreate them. |
| `401` / "sign in to Grok Build again" | A browser login is renewed through Grok Build's `/oauth/token` when a request needs a token and less than 1272 h of the 60-day session remain. The credential stores the JWT expiry as `expires`; the 2.x host refreshes it within five minutes of that and persists the renewal the plugin already holds in memory. A daemon that serves no request for the whole 60 days lets the session expire; reconnect (`/connect` → **Grok Build**) then. API keys (`/connect` key or `CURSOR_API_KEY`) are re-exchanged within five minutes of the exchanged JWT's expiry. |
| Content refusal that looks like auth | When the model's provider refuses the request for its content, Grok Build can return the same Connect code and login action as a rejected session. The provider reports that as a refused request and records it as a content-filter failure (final, no token renewal), not as a failed login. Do not reconnect for that message. |
