# Changelog

All notable changes to this project are listed here, newest first.

## 1.0.4 — 2026-12-11

Dashboards and views for the packs you build. MPB packs carry objects, metrics and events, but not dashboards or list views, so these now go through VCF Operations' supported Content Management API.

- New tools: `ops_content_export` (export content types such as `DASHBOARDS` and `VIEW_DEFINITIONS` to a local ZIP and list every entry, nested ZIPs included), `ops_content_read` (list a ZIP or read one entry, addressed as `outer.zip!/inner.json`), `ops_content_build` (write a ZIP from text files, or patch entries of an exported one) and `ops_content_import` (import a ZIP and wait for the result; a dry run unless `confirm: true`, hidden in read-only mode).
- The same ZIP moves content between VCF Operations instances, for example a pack's dashboard from the lab to another environment.
- Client: multipart uploads (`form` option); the import sends the ZIP as `contentFile`.
- Tests: new `test/content.test.js` (ZIP build, nested patch, multipart import with status polling); `npm test` runs 19 tests.

## Unreleased (examples, not in the npm package)

- Examples: new `examples/` folder with the two packs built with the MCP, exported by `mpb_export_design` (no credential values): `vcf-orchestrator.json` and `veeam-backup-and-replication.json`, plus a README on importing them, the alerts to recreate and known limits. Not part of the npm package.

## 1.0.3 — 2026-11-30

Fixes from building two complete packs on VCF Operations 9.1.1 with the MCP: VCF Orchestrator (vRO) and Veeam Backup & Replication 13.

- Export: `mpb_export_design` now handles MPB 9.1.1, which answers `/designs/export` with a ZIP holding `<design name>.json`. The ZIP is read in memory (new `src/zip.js`, no extra dependency); MPB 8.x JSON answers still work. Previously the tool failed with "Export did not return a design envelope."
- Source test: MPB stores every string HTML-escaped (`&` becomes `&amp;`). The MPB UI and the collector decode it, but `mpb_test_source` sent the stored text unchanged, so a form-encoded session body such as `grant_type=password&username=…` reached the target as `…&amp;username=…` and the login failed (Veeam: "Value cannot be null (Parameter 'key')"). The source is now decoded before the test job.
- Source test: no longer writes the source back when a sensitive credential is only known by its masked value. That write cleared the stored secret. The result says to pass the value or save from the MPB UI. A warning notes that MPB 9.1.1 can ignore a sensitive value sent with a test and use the stored one instead.
- Create: objects, relationships and events are created without a top-level id (MPB 9.1.1 answers "ID must be null or omitted"); requests still get one. Events are created empty and then completed with a PUT, because MPB rejects an event created with its expressions filled in.
- Tool descriptions: `mpb_set_source` explains the masked-secret and escaping behaviour; `mpb_upsert_item` documents the create rules and the constant-relationship pattern (`^()` regex).
- Tests: new `test/zip.test.js` and `test/create.test.js`; `npm test` runs all three files (16 tests).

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
