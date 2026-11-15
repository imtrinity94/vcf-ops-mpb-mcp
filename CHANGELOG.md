# Changelog

All notable changes to this project are listed here, newest first.

## 1.0.0 — 2026-11-15

- First release: MCP server for the VCF Operations Management Pack Builder (`/suite-api/internal/mpbuilder/*`).
- 26 tools covering discover, author, test, ship and a raw API call; `mpb://guide` resource for agents.
- `mpb_ship` runs the full source test → collection preview → verify → install pipeline and stops at the first failure.
- Source test handles collector UUID lookup, two-step session auth, and saves the test response into the source.
- Design import fixes known quirks (unwrapped list items, flat-format fields); export removes credential values before writing JSON.
- Read-only mode (`MPB_READ_ONLY`), dry-run unless `confirm: true` for deletes and installs, install refused on invalid designs.
- Test suite against an in-memory VCF Operations mock.
