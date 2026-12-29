# Grok Build for OpenCode

<img src="assets/grokbuild/banner.png" width="100%" alt="Illustration: a terminal connects through a protocol bridge to cloud models, with a document, a video and an image travelling across the bridge">

Use your **Grok Build subscription models** in [OpenCode 2](https://opencode.ai). The plugin signs in with your Grok Build account, lists the models your plan includes, and talks to them over the **Grok Build agent protocol**, so OpenCode keeps its own tools, permissions and session history.

The repository and release branch are both named `grokbuild-opencode-provider`. The npm package remains [`opencode-grokbuild-provider`](https://www.npmjs.com/package/opencode-grokbuild-provider).

> [!NOTE]
> **Derived from [oakimov/cursor-opencode-provider](https://github.com/oakimov/cursor-opencode-provider)** (base commit [`46b9ed15`](https://github.com/oakimov/cursor-opencode-provider/tree/46b9ed15e5ad940ae1978d76f951652e3ed84e18), upstream fixes pending at that commit included).
>
> - **Migrated:** OpenCode 2 only; Grok Build naming; installs as an npm package.
> - **Updated:** native PDF, image and video handling ported from the Grok Build client, on by default.
> - **Fixed:** reasoning display, isolation from other providers, image saves, history after model switches, per-request tool permissions, Windows-specific issues.
> - **Why use this version:** media works without setup, other providers in the same OpenCode stay untouched, and long sessions survive model switches, compaction and restarts.
>
> Found a problem or have an idea? [Pull requests](https://github.com/lazyalex616/grokbuild-opencode-provider/pulls) are very welcome. Problems that also affect the original project belong in its [issue tracker](https://github.com/oakimov/cursor-opencode-provider/issues), and fixes that also apply upstream are offered back to it.

## What's new

**0.18.0**

- The Desktop picker now follows Grok Build's default effort for each context window and speed. Explicit choices still take precedence.
- The bundled reader adds PDF input to 23 more models. Claude Sonnet 5.6, Grok 4.7 and Composer 2.5 can read text and scanned pages with it. See [PDF documents and pages](docs/opencode-2.md#pdf-documents-and-pages).
- A task can choose a subagent model and wait for several results at once. After compaction, Grok Build keeps the recent messages and running jobs that OpenCode includes with the summary. See [background task results](docs/opencode-2.md#background-task-results).

**0.17.1**

- The model picker stays available during an account switch, including when the first refresh fails. Saved `cursor/<model>` selections work in Desktop again. Each request uses the current login.
- The quota panel follows the active project. A late reply from an earlier selection can no longer replace the current reading. See [usage limits](docs/opencode-2.md#usage-limits).

**0.17.0**

- Use `grokbuild/<model>` for new sessions. Existing `cursor/<model>` references, saved logins and SDK options still work. See [upgrading](docs/opencode-2.md#upgrading-to-the-grokbuild-provider-id).
- The quota panel now reads `x-cursor-team-id` for a single Grok Build login. With multiple logins it checks each account separately. Changing the allowance being queried clears the old reading if the new request fails. [Quota settings](docs/opencode-2.md#usage-limits)

**0.16.4**

- A connection drop while receiving a background command's result can recover automatically after a terminal status check or a completed tool lookup. The plugin retries the notification and leaves the command alone. [Retry messages](docs/opencode-2.md#network-interruptions) now explain the failure in Chinese and include available error codes.

**0.11.0**

- **Native media, built in.** PDFs, pasted images and short videos reach the model the way the Grok Build client sends them. See [Native media](#native-media).
- **Video history survives a model switch.** Moving from a Gemini model to one without video input keeps the earlier observations as text; a failed media request no longer blocks the next text-only turn.
- **OpenCode 2 only.** OpenCode 1.x support is dropped.

**0.10.1** (first release of this version)

- Reasoning stays folded; only marked progress notes appear as reply text.
- Loading the plugin no longer changes other providers: OpenCode keeps control of MCP tool placement, and Grok Build request options stay on Grok Build requests.
- Two generated images saved under one name are both kept.
- Switching models keeps completed tool results, errors and interruptions in history.
- Each request uses the current tool list and permissions; withdrawn tools stay withdrawn.
- Edits keep CRLF files intact; on Windows, no console window flashes at the start of a turn.
- **One quota panel.** See Grok Build, GitHub Copilot and ChatGPT usage. Select a card to sign in or switch accounts. Each account list shows the highest remaining percentage first.

Full history: [CHANGELOG.md](CHANGELOG.md).

## How it works

```mermaid
flowchart LR
    U["You in OpenCode 2"] --> S["OpenCode session"]
    S -->|"model request"| P["Grok Build plugin"]
    P -->|"agent protocol over HTTP/2"| G["Grok Build service"]
    G --> M["Subscription models"]
    G -->|"tool call"| P
    P -->|"runs through OpenCode tools and permissions"| S
    S -->|"tool result"| P
    P --- PDF["PDF page reader, local"]
    P --- C["Model list, login, usage"]
```

The plugin does not replace OpenCode's tools. When a model wants to read a file, run a command or edit code, the request comes back to OpenCode, which applies its normal permission checks and returns the result.

## Features

```mermaid
mindmap
  root((Grok Build for OpenCode))
    Models
      Automatic model list after login
      Effort, long context and Fast variants
      Plan usage in the sidebar
    Native media
      PDF pages as images or text
      Image paths on demand
      Gemini inline video
      Image and video generation commands
    Agent behaviour
      OpenCode tools and permissions
      MCP tools
      Plan and build agents
      Background shells
    Long sessions
      Compaction by Grok Build
      History kept across model switches
      Recovery after restarts and network drops
```

## Native media

<img src="assets/grokbuild/native-media.png" width="720" alt="Illustration: a PDF passes through a local reader and becomes rendered page images; an MP4 goes to the model unchanged; a PNG goes straight to the model, with a dashed line to a permission-checked folder">

By default Gemini receives inline video. The video tool can also call a separate reader or convert a file. A filename in text or compacted history does not count as an attachment. To send a video directly, attach the original MP4 or WebM to a model with video input. See [local video](docs/opencode-2.md#watching-a-local-video-from-any-model).

- **PDF pages.** The plugin sends the original document. The selected model can request text or rendered pages through OpenCode's `read` tool. The Windows x64 and Linux x64 packages include the reader, which also enables PDF input on [additional verified models](docs/opencode-2.md#pdf-documents-and-pages) such as Claude Sonnet 5.6. Documents over 10 pages need a page selection. A request can read up to 20 pages. Without a reader, the default PDF list covers Gemini and GPT-6.3 Astra.
- **Image paths on demand.** Pasted images stay in the conversation. Only when the model asks for an image's file path is it saved, after OpenCode's permission checks; unchanged local files and repeated images are reused instead of copied again.
- **Inline video.** MP4 and WebM attachments go unchanged to models listed in `nativeMedia.videoModels` (default `["gemini-*"]`), up to five files per request and 15 MiB per file, within the shared attachment budget. The plugin rejects new PDF and video attachments that the selected model cannot receive.
- **Watch a local video from any model.** Name a video file and the model can call `cursor_watch_video`. A Gemini session receives up to three minutes, picture and sound, in its own conversation and can answer follow-up questions about it. In a Claude, GPT or Grok session, and for longer ranges, Gemini 4 Neon watches the clip in a separate request and the answer comes back as text. The three-minute route needs `ffprobe`, and MOV, large files and time ranges need FFmpeg, on `PATH`. Each call uses your quota. See [the guide](docs/opencode-2.md#watching-a-local-video-from-any-model).
- **Video sampling.** Set `nativeMedia.videoFps` to a number from 0.25 to 20 to send an optional sampling hint to Grok Build. Leave it unset for the service default. Video support covers uploaded clips. Live streams and standalone audio are unavailable.
- **Original images.** Use `nativeMedia.originalImages` to send explicitly attached images without host resizing or JPEG conversion. The decoded request must fit the server's limit, including conversation context. A server may allow less than the local attachment budget.
- **Background tasks.** OpenCode delivers a subagent's report when it finishes. If Grok Build asks to wait, the provider can check several children while still handling other requests and Stop. Only the Run that received the launch receipt can read the child's final answer and tool count. See [background tasks](docs/opencode-2.md#background-task-results).
- **Generation.** `/cursor-imagine <prompt>` asks the model to generate an image, and `/cursor-imagine-video <prompt>` a video. Saving the result asks for permission. Your account may be charged for the generation even if you decline the save.

To turn native media off, give the plugin entry this option:

```jsonc
{
  "plugins": [
    { "package": "opencode-grokbuild-provider", "options": { "nativeMedia": false } }
  ]
}
```

## Install

You need OpenCode 2 and a Grok Build account.

```bash
opencode plugin add opencode-grokbuild-provider
```

Or add it to `opencode.json(c)` yourself:

```jsonc
{
  "plugins": ["opencode-grokbuild-provider"]
}
```

This package shares the plugin ID `cursor.provider` with the original `cursor-opencode-provider`. Load one package at a time.

### Side questions and warming

OpenCode 2.x [side questions and warming](docs/opencode-2.md#side-questions-and-warming)
can read the session's context without running tools or replacing its checkpoint.

## Set up

1. Restart OpenCode, run `/connect` and choose **Grok Build**. Sign in through the browser or paste an API key.
2. Open the model picker and filter by **Grok Build**. Each effort, long-context and Fast variant has its own entry, for example `grokbuild/<model>#high`.

The plugin manages your model list automatically. It checks for updates on startup, reload and login changes, then on activity after ten minutes. The [reference](docs/reference.md) covers model variants, retries, image saves, environment variables and the programmatic API. See the [OpenCode 2 guide](docs/opencode-2.md) for host details.

Open the quota panel in the terminal or Desktop. Select a card to choose an account. The panel follows the current project and ignores late readings from a previous selection. Use `/quota` to refresh, `/quota-cursor`, `/quota-copilot` or `/quota-openai` for accounts, and `/quota-language zh` or `en` to change the language. If upgrading from a [separate sidebar or widget](docs/opencode-2.md#usage-limits), remove its plugin entry to avoid duplicate panels.

If `agents.compaction.model` points to another provider, set `CURSOR_OPENCODE2_NATIVE_COMPACTION=1` to [use native summaries for Grok Build sessions](docs/opencode-2.md#compaction-with-another-provider).

<img src="assets/grokbuild/demo.png" width="720" alt="OpenCode 2 with a Grok Build model selected: a short chat, the context panel and the Grok Build usage card in the sidebar (redrawn from a real session)">

## Known limitations

- **Astra and video:** Grok Build's server rejects inline video sent to GPT-6.3 Astra, so video input is limited to Gemini models.
- **Video generation:** in testing, the server's tool catalog offered no video generation tool, so `/cursor-imagine-video` cannot produce a video yet.
- **macOS:** untested. This version is tested on Windows x64 with OpenCode 2.6.3; selected test suites also pass on Linux.

## Contributing

Contributions are welcome in [lazyalex616/grokbuild-opencode-provider](https://github.com/lazyalex616/grokbuild-opencode-provider). To work on the code, start with the release branch.

```bash
git clone --branch grokbuild-opencode-provider --single-branch https://github.com/lazyalex616/grokbuild-opencode-provider.git
cd grokbuild-opencode-provider
bun install --frozen-lockfile
bun run build
bun run build:pdf   # PDF reader; needs Rust 1.92+
bun run typecheck
```

Please describe what you saw and which model you used. Leave out API keys and private files.

## License and credits

- The provider is released under the [MIT License](LICENSE), copyright (c) 2026 Oleksiy Akimov, with changes by lazyalex616 and contributors.
- The PDF reader in [`00_Native-PDF/`](00_Native-PDF/README.md) is ported from [xai-org/grok-build](https://github.com/xai-org/grok-build/tree/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8) under the [Apache License 2.0](00_Native-PDF/LICENSE).
- Thanks to Oleksiy Akimov for the original provider, to the upstream contributors whose fixes are included here, and to xAI for publishing the Grok Build source.
