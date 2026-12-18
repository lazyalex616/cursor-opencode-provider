# Grok Build PDF reader for the Grok Build provider

Source: [xai-org/grok-build at 2bdd1d6](https://github.com/xai-org/grok-build/tree/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8). The original [read_file/pdf.rs](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-tools/src/implementations/read_file/pdf.rs) has Git blob ID `3413a0ffef451e0f769a1912ff2cf42f67cb5238`. The [tool's input contract](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-tools/src/implementations/grok_build/read_file/mod.rs#L131-L165) specifies `pages` and `format`. See [LICENSE](LICENSE) for the upstream Apache-2.0 terms. This directory is a locally modified distribution. The provider outside this directory retains its own license.

This port uses the published Rust read module and the `pdf_oxide` version and rendering feature from its workspace. The release binary also names `pdf_oxide-0.3.74` and the same options. There is no verified source tag for the exact Windows agent build. Keep the stock Cursor host's original PDF handling and this page-reading path distinguishable when comparing results.

The executable reads already-authorized bytes from stdin. The host owns file resolution, permissions, cancellation and the deadline. The reader has no file-path argument, login or network client. It writes structured page results to a private stdout pipe. The provider feeds real image items back through the OpenCode read tool without writing out page files.

## Build and operation

From the provider root with Node, Bun, a Rust 1.92+ toolchain and its native linker:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build
bun run build:pdf
bun run test:pdf
bun test test/native-pdf.test.ts test/native-media.test.ts test/native-attachment-path.test.ts
```

The build uses `Cargo.lock`, the local architecture and a Cargo build cache outside the source tree. `CARGO_TARGET_DIR` can override the cache. The deliverable is `dist/pdf-reader/<platform>-<arch>/cursor-pdf-reader` (`.exe` on Windows), for example `dist/pdf-reader/win32-x64/`, plus `dist/pdf-reader/LICENSE-grok-build` and `dist/pdf-reader/THIRD_PARTY.md`. Build once on each platform you publish for; a platform without its reader sends PDFs as the original document only. [THIRD_PARTY.md](THIRD_PARTY.md) lists the linked crates and their licenses from `Cargo.lock` (`node scripts/build-pdf.mjs --notices` regenerates it). Neither compilation nor a package manager runs during a model call. See [the plugin options](../docs/opencode-2.md#native-media).

## Port boundary

The upstream page selection, `pdf_oxide` rendering and page-labelled text extraction remain in `pdf.rs`. `main.rs` projects the relevant output fields and replaces the larger workspace runtime. The TypeScript adapter supervises the worker in place of the original Tokio wrapper. Upstream unit cases have been adapted to that synchronous entrypoint. The source is pinned to a public repository snapshot; it is independent of the installed client executable.

Image mode uses 150 DPI with JPEG quality 85. Text mode does not perform OCR. A document with more than 10 pages requires a selection; a call returns at most 20 pages. The worker retains the 50 MiB upstream input guard, with a stricter 20 MiB limit at the provider boundary. Additional guards reject unauthenticated encrypted input, oversized page ranges, pages above 8,192 pixels on one side or 20 million pixels in total, extracted text above 512 KiB, and JPEG output above 20 MiB. The child is killed on timeout or cancellation. Partial image sets are never reported as a complete selection.
