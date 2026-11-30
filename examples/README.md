# Example management packs

Two MPB designs built end to end with vcf-ops-mpb-mcp on VCF Operations 9.1.1. Both were exported with `mpb_export_design`, so they hold no credential values, hostnames or sample data, only `${authentication.credentials.*}` placeholders.

They are first versions. Each was tested in one lab and not in production. More metrics, dashboards and better alert thresholds are welcome: open an issue or a pull request.

| File | Pack | Source | Contents |
|---|---|---|---|
| [`vcf-orchestrator.json`](vcf-orchestrator.json) | VCF Orchestrator 1.0.0 | VCF Automation 9.1 gateway (embedded Orchestrator) | 16 requests, 5 objects (Server, Node, Plug-in, Workflow, Workflow Run), 5 relationships, 1 event (workflow run logs) |
| [`veeam-backup-and-replication.json`](veeam-backup-and-replication.json) | Veeam Backup and Replication 1.0.0 | Veeam B&R 13.x REST API, port 9419, `x-api-version 1.3-rev1` | 8 requests, 7 objects (Backup Server, Repository, Proxy, Backup, Backup Job, Job Session, Protected Workload), 10 relationships |

## Import

Ask your agent: "Import `examples/veeam-backup-and-replication.json` with mpb_import_design, then verify and install it", or use **Import** in the MPB UI.

Then add the account in VCF Operations (Administration → Integrations → Accounts → Add Account) and enter the credentials there:

- **VCF Orchestrator:** VCF Automation host, `organization` (the org name as in the portal URL) and `api_token` (My Account → API Tokens).
- **Veeam:** VBR host, port 9419, `vbr_user` (a user with the Veeam Backup Viewer role is enough) and `vbr_password`.

Enter passwords and tokens in the MPB UI or the account form, not through the API: re-saving a source through the API with a masked value clears the stored secret.

## Not in the designs

Alert definitions and object icons live in VCF Operations content, not in an MPB design, so recreate them after install if you want them.

- **VCF Orchestrator alerts (7):** workflow run failed, service unhealthy, restart pending, runs stuck waiting, node heap high, node not running, failed runs present.
- **Veeam alerts (7):** job failed, job warning, session failed, repository below 20 GB free, repository offline, last run of a protected workload failed, licence not valid.
- Create them with the Suite API (`POST /api/symptomdefinitions`, `POST /api/alertdefinitions`) and enable each in a policy with `PUT /api/alertdefinitions/{id}/enable?policyId=…`.
- Icons: Administration → Control Panel → Icons → Object Type Icons.

## Known limits

- **Veeam Community Edition:** the REST API answers 400 "License restrictions apply." for jobs, sessions, repositories, proxies, managed servers, backup objects and restore points. Only server info, licence and backups return data, so those objects stay empty (the account may show Warning on the first collection, then Collecting). On a licensed server every request works.
- **VCF Orchestrator run logs:** log lines arrive as events on the Workflow Run (Troubleshooting Workbench → Alerts → Events). The account's minimum event severity defaults to Warning, so info lines are filtered out; set it to Info on the account to keep every line.
- **VCF Orchestrator:** `vro/runs` returns the runs VCF Automation knows about. Runs started directly in Orchestrator may be missing.
