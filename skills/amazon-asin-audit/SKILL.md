---
name: amazon-asin-audit
description: Use when auditing ASINs or Amazon affiliate links for tag, marketplace or stock issues.
---

# Audit a bounded set of Amazon links

Confirm the intended site with `amazon_list_sites`. Pass its alias to `amazon_audit_asins` with `asins`, `asinFiles` or `scanPaths`. Prefer explicit ASINs for a short list. Use `offline: true` (or `--offline`) for zero-quota local tag, marketplace and shortlink checks without live catalog lookups. Scanning requires an authorized path within the MCP audit root (`AMAZON_AUDIT_ROOT` or server working directory). Keep local files within the requested scope. Live catalog lookups can use quota.

For a CLI report run `amz audit --site demo --scan ./article.md --json` with the confirmed alias and file. Exit 2 flags findings. Inspect the report before retrying. Exit 1 indicates an error. Leave the shared cache intact.

Group occurrences by ASIN and source. Separate WRONG_MARKETPLACE, MISSING_TAG and TAG_MISMATCH from OUT_OF_STOCK and NON_BUY_BOX_ONLY. DEAD_OR_INACCESSIBLE may reflect access. Verify before suggesting removal. Healthy entries can be omitted, symlinks and files over 5 MiB skipped. State scope, skipped or unknown coverage and proposed fixes without editing content.
