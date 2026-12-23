# Documentation

Start with the [project README](../README.md) for features and installation. The
[reference](reference.md) covers models, retries, images, compaction,
environment variables, package exports and known limitations. The provider
supports OpenCode 2.x only; host setup is in the
[OpenCode 2.x guide](opencode-2.md).

| Guide | Purpose |
|-------|---------|
| [Reference](reference.md) | Authentication, model selection, retry limits, image saves, compaction, exports, environment variables, development |
| [OpenCode 2.x](opencode-2.md) | Installation, daemon/local builds, tools, [native media](opencode-2.md#native-media), [usage limits](opencode-2.md#usage-limits) and migration |
| [Cache and token logs](cache-log-runbook.md) | Continuity, usage, billing and cache evidence |
| [Checkpoint occupancy](checkpoint-occupancy.md) | Confirmation policy for isolated unexplained context spikes |
| [Host acceptance](host-compat-acceptance.md) | Planning, patch tools, steering and caching checks |
| [Execution self-verification](execution-self-verify.md) | Native shell, permissions, failures and cleanup |
| [CLI parity](cli-parity.md) | Provider support inventory and historical CLI comparison |
| [Effective context](effective-context.md) | Routes with a measured silent cutoff, and how to find and record one |
| [Cache decisions](cache-aggressive-hold-approval.md) | Approved conversation-retention design and source guards |
| [Review rules](review-rules.md) | PR review criteria |
| [Review harness](review-harness.md) | First-time setup: credentials, use, what gets posted, architecture / tests / evals |
| [Pull request review](pr-review.md) | Agent procedure: isolated checks, ledger, publication, and live plugin test |

Maintainers: [AGENTS.md](../AGENTS.md) owns current architecture and release
requirements, with implementation pointers rather than incident histories;
[CONTRIBUTING.md](../CONTRIBUTING.md) owns contribution workflow.
The [lessons index](../tasks/lessons.md) separates general and 2.x incident
rationale. Future work is tracked in [tasks/todo.md](../tasks/todo.md).

[SECURITY.md](../SECURITY.md) covers the trust model and private reporting;
[CHANGELOG.md](../CHANGELOG.md) records shipped and unreleased behavior.
Keep current behavior in guides, failure rationale in lessons, and dated test
results in separate run reports. Source/test links support implementation
claims; a checklist is not a claim that a live test has passed.

<!-- Trigger test for the Grok Cloud macOS automation. Do not merge. -->
