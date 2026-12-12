# amazon-creators-kit evaluation · 2026-12-12

Local working tree based on `6fc0c97cf3682633db8121d5fe9129c78100fd87`, package version `1.1.1`. See the [installation and workflow guide](PLUGIN.md). Running `npm run plugin:pack` produces a plugin directory and local marketplace manifests. The separate `npm run plugin:check` command writes a receipt under the temporary directory. ZIPs and evaluation reports were created separately for the local review and are excluded from Git.

## CLI and use case

Use `amz sites --json` to verify routing before a product lookup or link audit. The synthetic site returned the expected alias, region, normalized marketplace and tag through both interfaces. The test used no live token. Catalog eligibility and live pricing remain unverified.

A scoped purge previously returned success and removed both sites in a temporary two-site cache. The CLI now rejects site filters before opening SQLite and retains both rows. Use `--expired-only` for expired entries across all sites. A mistyped command now fails before database creation.

## Static evaluation

Plugin Eval package 0.1.2 (result engine 0.1.0) scored the prepared plugin **58/100**, with three failing checks. The checkout originally had no plugin manifest or workflow skills. A source-directory score would not be a comparable plugin baseline.

| Skill | Initial | Prepared |
| --- | ---: | ---: |
| `amazon-asin-audit` | New | 100 |
| `amazon-catalog` | New | 100 |

The checker expects published privacy and terms URLs. Neither was verified for this integration. The package retains third-party license notices, which account for most of the deferred text. Estimated active text is 970 tokens and deferred text is 8,846. These are static estimates. No paid model benchmarks, measured usage, directory submission or publication occurred.

To repeat with Plugin Eval available, ask “Evaluate this plugin” or run the following from the checkout.

```sh
PLUGIN="$(npm run --silent plugin:pack)"
plugin-eval start "$PLUGIN" --request "Evaluate this plugin." --format markdown
plugin-eval analyze "$PLUGIN" --format markdown
```

## Execution evidence

- `npm run typecheck`, `npm test` (17 passed, none skipped), `npm run build`, `npm pack --dry-run --ignore-scripts --offline` and `git diff --check` exited 0. No lint script is declared. The three new packaging scripts passed `node --check`.
- `npm run plugin:check` passed on Node 26.15.0. The same check passed on 22.18.0. Both produced the same file digest. Agent Plugins 1.0.0 schemas and skill YAML parsed and validated.
- In temporary homes Codex 0.177.3, Claude Code 2.1.346 and Antigravity 1.5.30 installed and listed the package. Claude strict validation passed. Antigravity reported expected alternate-file notices and a generic icon. No tool name exceeded its limit.
- Verified all payload files in each installed copy and extracted ZIP against the source package. Each copy independently initialized over stdio, listed 6 tools and answered `amazon_list_sites` on a synthetic fixture. These direct process tests do not establish a model's tool choice.
- Copilot CLI discovered the external plugin. Gemini CLI 0.35.0's installed manifest loader expanded the correct server path. Extension installation in the blank profile stopped with exit 41 for missing authentication. OpenCode 2.5.1 parsed the generated config, but standalone MCP discovery reported no configured servers. VS Code and generic stdio snippets passed local path checks. No end-to-end chat or live provider session was tested.

## Proposed feedback loop

For a new region, verify that a request for one site cannot inherit a sibling site's tag. Track incorrect routes and unsupported claims of availability. Keep a second marketplace and an ambiguous alias outside the examples. An authorization failure should lead to an access check.

Use the [review procedure](PLUGIN.md#review-a-recurring-failure) only after observing repeated failures with the same cause. Store the fixture trace, proposed single-skill diff, exact package hash and both split results. Reject any regression or tie. Keep rejected proposals for comparison. The independent holdout, runtime isolation for an optimizer and model capability trial have not been established. No autonomous editing or promotion is enabled.

## Rollback

Disable the new registration and restore the prior verified package. Keep the old directory until its replacement is confirmed.

Format references checked on 2026-12-12 include [Agent Plugins](https://agent-plugins.org/specification), [OpenAI packaging](https://developers.openai.com/plugins/build/plugins), [Claude Code](https://code.claude.com/docs/en/plugins/manifest-reference), [Antigravity](https://antigravity.google/docs/build-plugins/), [Gemini CLI](https://geminicli.com/docs/extensions/reference/), [Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference) and [OpenCode](https://opencode.ai/docs/mcp-servers/). Local test results above apply to the inspected versions.
