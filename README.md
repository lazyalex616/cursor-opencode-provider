# Grok Build for OpenCode

<img src="assets/grokbuild/banner.png" width="100%" alt="Illustration: a terminal connects through a protocol bridge to cloud models, with a document, a video and an image travelling across the bridge">

Use your **Grok Build subscription models** in [OpenCode 2](https://opencode.ai). The plugin signs in with your Grok Build account, lists the models your plan includes, and talks to them over the **Grok Build agent protocol**, so OpenCode keeps its own tools, permissions and session history.

Grok Build is the new name of Cursor: SpaceX/xAI renamed the product on 2026-11-30, and `@Cursor` became `@Build` on 2026-12-07.

This project is an enhanced and fixed version of [oakimov/cursor-opencode-provider](https://github.com/oakimov/cursor-opencode-provider) by Oleksiy Akimov. Sincere thanks to him and to everyone who contributed upstream: this version stands entirely on that work.

> [!NOTE]
> **Derived from [oakimov/cursor-opencode-provider](https://github.com/oakimov/cursor-opencode-provider)** (base commit [`46b9ed15`](https://github.com/oakimov/cursor-opencode-provider/tree/46b9ed15e5ad940ae1978d76f951652e3ed84e18), upstream fixes pending at that commit included).
>
> - **Migrated:** OpenCode 2 only; Grok Build naming; installs as an npm package.
> - **Updated:** native PDF, image and video handling ported from the Grok Build client, on by default.
> - **Fixed:** reasoning display, isolation from other providers, image saves, history after model switches, per-request tool permissions, Windows-specific issues.
> - **Why use this version:** media works without setup, other providers in the same OpenCode stay untouched, and long sessions survive model switches, compaction and restarts.
>
> Found a problem or have an idea? [Pull requests](https://github.com/lazyalex616/cursor-opencode-provider/pulls) are very welcome. Problems that also affect the original project belong in its [issue tracker](https://github.com/oakimov/cursor-opencode-provider/issues), and fixes that also apply upstream are offered back to it.

## What's new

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
- **One quota panel.** See Grok Build, GitHub Copilot and ChatGPT usage. Select a card to sign in or change the active account.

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

By default Gemini receives inline video. The video tool can also call a separate reader or convert a file. To require original media in the selected model’s conversation, set `nativeMedia.strictNative` to `true`. This keeps original images and rejects video that would require conversion, a time range or a second request. On a recognized video request the provider also restricts tools that could extract frames. The next coding request gets its usual tools. Video paths in compacted history do not trigger these restrictions. See [strict input](docs/opencode-2.md#watching-a-local-video-from-any-model).

- **PDF pages.** The original PDF is sent first. When the model needs to see scans, figures or layout, it asks for specific pages, and a local reader ported from the Grok Build client renders them as images or extracts their text. Documents over 10 pages need a page selection; at most 20 pages per request. If the reader binary is unavailable on your platform, the original PDF is still sent. The package ships readers for Windows x64 and Linux x64.
- **Image paths on demand.** Pasted images stay in the conversation. Only when the model asks for an image's file path is it saved, after OpenCode's permission checks; unchanged local files and repeated images are reused instead of copied again.
- **Inline video.** MP4 and WebM attachments go unchanged to models listed in `nativeMedia.videoModels` (default `["gemini-*"]`), up to five files per request and 15 MiB per file, within the shared attachment budget. The plugin rejects new PDF and video attachments that the selected model cannot receive.
- **Watch a local video from any model.** Name a video file and the model can call `cursor_watch_video`. A Gemini session receives up to three minutes, picture and sound, in its own conversation and can answer follow-up questions about it. In a Claude, GPT or Grok session, and for longer ranges, Gemini 4 Neon watches the clip in a separate request and the answer comes back as text. The three-minute route needs `ffprobe`, and MOV, large files and time ranges need FFmpeg, on `PATH`. Each call uses your quota. See [the guide](docs/opencode-2.md#watching-a-local-video-from-any-model).
- **Video sampling.** Set `nativeMedia.videoFps` to a number from 0.25 to 20 to send an optional sampling hint to Grok Build. Leave it unset for the service default. Video support covers uploaded clips. Live streams and standalone audio are unavailable.
- **Original images.** Use `nativeMedia.originalImages` to send explicitly attached images without host resizing or JPEG conversion. The decoded request must fit the server's limit, including conversation context. A server may allow less than the local attachment budget.
- **Background tasks.** The provider marks a newly launched OpenCode subagent as running. It can answer a status query from the same Run if Grok Build sends one. The service may decline to wait and deliver the answer through OpenCode later. Results are limited to the verified child's final answer and tool count. If Windows keeps a timed-out command running, check the reported job before trying it again.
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

Load either this package or the original `cursor-opencode-provider`, not both.

### Side questions and warming

OpenCode 2.x [side questions and warming](docs/opencode-2.md#side-questions-and-warming)
can read the session's context without running tools or replacing its checkpoint.

## Set up

1. Restart OpenCode, run `/connect` and choose **Grok Build**. Sign in through the browser or paste an API key.
2. Open the model picker and filter by **Grok Build**. Each effort, long-context and Fast variant has its own entry, for example `cursor/<model>#high`.

The plugin manages your model list automatically. It checks for updates on startup, reload and login changes, then on activity after ten minutes. The [reference](docs/reference.md) covers model variants, retries, image saves, environment variables and the programmatic API. See the [OpenCode 2 guide](docs/opencode-2.md) for host details.

Open the quota panel in the terminal or Desktop. Select a card to choose an account. Use `/quota` to refresh, `/quota-cursor`, `/quota-copilot` or `/quota-openai` for accounts, and `/quota-language zh` or `en` to change the language. If upgrading from a [separate sidebar or widget](docs/opencode-2.md#usage-limits), remove its plugin entry to avoid duplicate panels.

If `agents.compaction.model` points to another provider, set `CURSOR_OPENCODE2_NATIVE_COMPACTION=1` to [use native summaries for Grok Build sessions](docs/opencode-2.md#compaction-with-another-provider).

<img src="assets/grokbuild/demo.png" width="720" alt="OpenCode 2 with a Grok Build model selected: a short chat, the context panel and the Grok Build usage card in the sidebar (redrawn from a real session)">

## Known limitations

- **Astra and video:** Grok Build's server rejects inline video sent to GPT-6.3 Astra, so video input is limited to Gemini models.
- **Video generation:** in testing, the server's tool catalog offered no video generation tool, so `/cursor-imagine-video` cannot produce a video yet.
- **macOS:** untested. This version is tested on Windows x64 with OpenCode 2.6.3; selected test suites also pass on Linux.

## Contributing

Bug reports, ideas and pull requests are welcome in [lazyalex616/cursor-opencode-provider](https://github.com/lazyalex616/cursor-opencode-provider). To work on the code:

```bash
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
