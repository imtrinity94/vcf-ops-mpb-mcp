# VCF Operations Management Pack Builder (MPB): agent guide

MPB builds REST-API management packs inside VCF Operations 9.x. This server drives it
through `/suite-api/internal/mpbuilder/*`, an internal, unsupported API. It can change
between VCF Operations releases, and Broadcom support does not cover MPB.

## Pipeline

1. `mpb_create_design` (or `mpb_import_design` from a JSON file in git)
2. `mpb_set_source`: host config, auth, global headers, test request
3. `mpb_upsert_item` for `requests`, then `objects`, then `relationships` / `events`
   (start each from `mpb_get_item` with `itemId: "default"`)
4. `mpb_test_source` with credentials (saves the test response into the source)
5. `mpb_collection_preview`, then `mpb_verify_design`
6. `mpb_install` with `confirm: true`
7. `mpb_export_design` to keep the result as code

`mpb_ship` runs steps 4 to 6 in one call and stops at the first failure.

## Rules that save time

- **Design name = adapter kind.** Choose it once. Renaming after install creates a second adapter kind.
- **Bump `version` before every reinstall** (`mpb_update_design_info`). It drives `OUT_OF_DATE`.
- **Install on an invalid design does nothing, silently.** Check `mpb_get_design_status` first; `mpb_install` refuses anyway.
- **The source test must be persisted.** A passing test is not enough: its response has to be written into
  `source.testRequest.response` (`mpb_test_source` does this by default), or the design stays INVALID.
- **collectorId is the collector's `uuId`**, not its short id (`mpb_list_collectors`).
- **Session auth is two-step:** GET_SESSION, then TEST_CONNECTION with the session response carried forward. `mpb_test_source` handles it.
- **Imported designs lose credential values.** Pass `credentials` to `mpb_test_source` after every import.
- **Export only works on a VALID design.** The server does not remove secrets; this server removes credential values before writing the file.
- **Import errors carry no detail.** A 400 "Invalid input format." usually means unwrapped list items or flat-format fields;
  `mpb_import_design` fixes the known ones. Bisect against a known-good export if it still fails.
- **The live source shape differs from the export shape.** `mpb_set_source` wants what `GET /source` returns, not the envelope's `source.source`.
- **Per-object PUT can answer 500.** If an object edit fails, export → edit the JSON → re-import is the reliable path.
- **Live source shape (9.1.1) needs `type: "HTTP"`** on the source, `configuration` and `authentication`, plus
  `configuration.hostname/port/sslSetting/configurationFields` and `authentication.credentials`. `mpb_set_source` adds them.
- **Paths are relative to `baseApiPath`.** Leave it empty when the login call and the data calls live under different
  prefixes (e.g. `iaas/api/login` and `vco/api/...`).
- **Descriptions accept only letters, digits, spaces and `. , ( )`.** Hyphens and colons are rejected; the tools clean them.
- **Credentials:** set `MPB_CRED_<LABEL>` (e.g. `MPB_CRED_API_TOKEN`) in the server's environment instead of passing secrets as tool arguments.
- **Everything needs an id on 9.1.1:** new items, and inside the source every credential, session variable,
  session request and test request. The tools add them.
- **Request bodies are HTML-escaped when stored** (`&` becomes `&amp;`). Put form values in `params` instead of a
  `key=value&key=value` body.
- **Bulk deletes use repeated ids** (`?id=A&id=B`); this server builds that for you.

## Designs as code

Keep one JSON file per pack in git (`MPB_DESIGNS_DIR`). After a VCF Operations upgrade that breaks MPB-built
packs (9.1.1 did), re-import the file, re-run `mpb_ship`, and the pack is rebuilt with the new MPB runtime.

## Credits

API research: sentania-labs/vcf-content-factory (MIT), knowledge/context/mpb/.
