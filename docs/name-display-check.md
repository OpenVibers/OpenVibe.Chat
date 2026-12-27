# Visible names and intentional handles

Use `display_name || username` (or the matching camel-case fields) for a person’s visible name. Keep usernames in links, lookup keys, mentions and copyable identifiers. Mark an intentionally decorated handle with `data-ov-handle`; Shared still applies its equipment but leaves its spelling alone.

Run `ov test test/visible-names-use-display-spelling.test.js`. It uses Shared’s `name-display-audit` whole-tree check. Exact exceptions and their reasons live in `test/name-display-exceptions.json`, one entry per occurrence: its `context` is text on that occurrence's line (it contains the expression), and each entry excuses one finding only, so a second bare use of the same expression in the same file fails (`test/helpers/name-display-guard.js`). Stale entries fail. Do not add a file-wide exemption.

The audit ships in `openvibe-shared` v4.547.0, the release this repo pins. The test loads it only from that pinned package and checks the installed version against the pin, so a missing or stale Shared fails the run; it never skips.
