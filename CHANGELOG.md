# Changelog

All notable changes to this project are listed here, newest first.

## Unreleased (planned 1.0.3)

- Export: `mpb_export_design` now handles MPB 9.1.1, which answers `/designs/export` with a ZIP holding `<design name>.json`. The ZIP is read in memory (new `src/zip.js`, no extra dependency); MPB 8.x JSON answers still work. Previously the tool failed with "Export did not return a design envelope." New `test/zip.test.js` covers it.

## 1.0.2 — 2026-11-20

More fixes from live VCF Operations 9.1.1 testing; first successful source test (session login + test connection) through the MCP.

- Job results: decode the 9.1.1 `actionResult` encoding (gzip bytes read as Latin-1, UTF-8 encoded, then base64) and unwrap the `HTTP_REQUEST_RESPONSE` envelope; job status `SUCCEEDED` counts as success. Previously the source test saved an undecodable blob and the design stayed "Source requires healthy test response".
- Source ids: credentials, session variables, the session request, release-session request and test request now get ids. Without them 9.1.1 fails source tests with "Unknown error when executing request" and the UI keeps "Make Session" disabled.
- Items: new requests, objects, relationships and events get a client-side id; 9.1.1 rejects creates without one ("ID must not be null or missing").

## 1.0.1 — 2026-11-20

First fixes from live testing against VCF Operations 9.1.1.

- Design status: read the 9.1.1 shape (`sections[]` keyed `SOURCE`, `HTTP_REQUESTS`, …). Validation errors and item counts were previously reported empty.
- Source writes: `mpb_set_source` now adds the `type: "HTTP"` markers and converts export-style sources (`creds`, bare `baseApiPath`) to the live write shape. Without them MPB answered a bare 400 "Unknown error when executing request".
- Source test: saved responses use the live flat shape (`{responseCode, headers, …}`) instead of the export envelope's `{result: …}` wrapper; live `credentials` list is filled before the export-style `creds`.
- Credentials: `mpb_test_source` and `mpb_ship` read missing values from `MPB_CRED_<LABEL>` environment variables (e.g. `MPB_CRED_API_TOKEN`), so secrets stay on the machine running the server.
- Descriptions: hyphens, colons and other punctuation are replaced before create/update; MPB 9.1.1 rejects them as "illegal characters".
- Export: credential values are removed from both the live and export credential lists before writing the file.
- Test mock follows the 9.1.1 status shape, source type markers and description rule.

## 1.0.0 — 2026-11-15

- First release: MCP server for the VCF Operations Management Pack Builder (`/suite-api/internal/mpbuilder/*`).
- 26 tools covering discover, author, test, ship and a raw API call; `mpb://guide` resource for agents.
- `mpb_ship` runs the full source test → collection preview → verify → install pipeline and stops at the first failure.
- Source test handles collector UUID lookup, two-step session auth, and saves the test response into the source.
- Design import fixes known quirks (unwrapped list items, flat-format fields); export removes credential values before writing JSON.
- Read-only mode (`MPB_READ_ONLY`), dry-run unless `confirm: true` for deletes and installs, install refused on invalid designs.
- Test suite against an in-memory VCF Operations mock.
