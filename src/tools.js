// MCP tool definitions for the VCF Operations Management Pack Builder.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { VcfOpsError, truncate } from './client.js';
import { isEnvelope, sanitizeForImport, scrubSecrets, summarizeEnvelope } from './envelope.js';
import { SECTIONS, designIsValid, statusCounts, statusErrors, summarizeJob } from './mpb.js';
import { CONTENT_TYPES, ContentApi, buildZip, listZip, patchZip, readZipPath } from './content.js';

const section = z.enum(SECTIONS).describe('Design section: requests, objects, relationships or events');
const designId = z.string().min(1).describe('MPB design UUID (see mpb_list_designs)');
const confirm = z.boolean().optional().describe('Must be true to actually perform this destructive change');

export function registerTools(server, { api, config }) {
  const out = (value) => ({ content: [{ type: 'text', text: render(value, config.maxOutputChars) }] });
  const fail = (err) => ({ isError: true, content: [{ type: 'text', text: render(errorInfo(err), config.maxOutputChars) }] });

  const tool = (name, { title, description, input = {}, write = false, annotations = {} }, handler) => {
    if (write && config.readOnly) return;
    server.registerTool(name, {
      title,
      description,
      inputSchema: input,
      annotations: { readOnlyHint: !write, destructiveHint: false, openWorldHint: true, ...annotations },
    }, async (args) => {
      try { return out(await handler(args || {})); } catch (err) { return fail(err); }
    });
  };

  const resolvePath = (p) => (isAbsolute(p) ? p : resolve(config.designsDir, p));

  // ---------------------------------------------------------------- discover
  tool('mpb_connection_status', {
    title: 'Check VCF Operations connection',
    description: 'Checks the configured VCF Operations connection (token acquire + MPB design list) and reports host, read-only mode and design count.',
  }, async () => {
    const designs = await api.listDesigns();
    const list = designList(designs);
    return { host: config.host, readOnly: config.readOnly, mpbReachable: true, designCount: list.length };
  });

  tool('mpb_list_designs', {
    title: 'List MPB designs',
    description: 'Lists Management Pack Builder designs with id, name, version, validation status and install status. Optional name filter.',
    input: { nameContains: z.string().optional().describe('Case-insensitive filter on design name') },
  }, async ({ nameContains }) => {
    let list = designList(await api.listDesigns());
    if (nameContains) list = list.filter((d) => String(d.name || '').toLowerCase().includes(nameContains.toLowerCase()));
    return list.map((d) => ({
      id: d.id, name: d.name, version: d.version, description: d.description,
      status: d.status || d.designStatus?.status, installStatus: d.designStatus?.installStatus || d.installStatus, installed: d.installed,
    }));
  });

  tool('mpb_get_design', {
    title: 'Get MPB design detail',
    description: 'Returns a design: info, validation status (with per-section errors) and, if requested, the source, source configuration and the request/object/relationship/event lists.',
    input: {
      designId,
      include: z.array(z.enum(['source', 'sourceSummary', 'configuration', ...SECTIONS])).optional()
        .describe('Extra parts to fetch. Default: sourceSummary plus all four section lists.'),
    },
  }, async ({ designId: id, include }) => {
    const parts = include || ['sourceSummary', ...SECTIONS];
    const [info, status] = await Promise.all([api.getDesign(id), api.getStatus(id)]);
    const result = { info, status: status?.status, installStatus: status?.installStatus, errors: statusErrors(status), sectionCounts: counts(status) };
    const fetchers = {
      source: () => api.getSource(id),
      sourceSummary: () => api.getSourceSummary(id),
      configuration: () => api.getSourceConfiguration(id),
      requests: () => api.listSection(id, 'requests'),
      objects: () => api.listSection(id, 'objects'),
      relationships: () => api.listSection(id, 'relationships'),
      events: () => api.listSection(id, 'events'),
    };
    await Promise.all(parts.map(async (p) => {
      try { result[p] = await fetchers[p](); } catch (err) { result[p] = { unavailable: errorInfo(err).message }; }
    }));
    return result;
  });

  tool('mpb_get_design_status', {
    title: 'Get MPB design validation status',
    description: 'Returns VALID/INVALID/VERIFIED, install status (DRAFT/INSTALLED/OUT_OF_DATE) and every per-section validation error with its refId.',
    input: { designId },
  }, async ({ designId: id }) => {
    const status = await api.getStatus(id);
    return { status: status?.status, installStatus: status?.installStatus, valid: designIsValid(status), errors: statusErrors(status), sectionCounts: counts(status) };
  });

  tool('mpb_get_item', {
    title: 'Get one design item',
    description: 'Returns the full form for one request, object, relationship or event (the item plus what it can reference). Use itemId "default" for a blank, defaults-filled form to base a new item on.',
    input: { designId, section, itemId: z.string().describe('Item UUID, or "default" for a new-item template') },
  }, async ({ designId: id, section: s, itemId }) =>
    (itemId === 'default' ? api.getSectionDefault(id, s) : api.getSectionItem(id, s, itemId)));

  tool('mpb_list_existing_object_types', {
    title: 'List existing object types',
    description: 'Lists object types already declared by installed adapters (e.g. VMWARE VirtualMachine, HostSystem). Use these to extend built-in objects or relate new objects to them.',
    input: {
      filter: z.string().optional().describe('Case-insensitive substring match on adapter or object type'),
      limit: z.number().int().positive().max(2000).optional().describe('Max entries returned (default 200)'),
    },
  }, async ({ filter, limit = 200 }) => {
    const data = await api.listExistingObjectTypes();
    let list = Array.isArray(data) ? data : (data?.existingObjectTypes || data?.objectTypes || Object.values(data || {}).find(Array.isArray) || []);
    if (filter) list = list.filter((e) => JSON.stringify(e).toLowerCase().includes(filter.toLowerCase()));
    return { total: list.length, items: list.slice(0, limit) };
  });

  tool('mpb_get_existing_object_type', {
    title: 'Get existing object type detail',
    description: 'Returns MPB\'s view of one existing object type, including its metric set, e.g. adapterKindKey VMWARE + resourceKindKey VirtualMachine.',
    input: { adapterKindKey: z.string(), resourceKindKey: z.string() },
  }, async ({ adapterKindKey, resourceKindKey }) => api.getExistingObjectType(adapterKindKey, resourceKindKey));

  tool('mpb_list_collectors', {
    title: 'List collectors',
    description: 'Lists VCF Operations collectors / cloud proxies with their uuId, which source tests need as collectorId.',
  }, async () => {
    const data = await api.listCollectors();
    const list = data?.collector || data?.collectors || [];
    return list.map((c) => ({ id: c.id, uuId: c.uuId, name: c.name, state: c.state, hostname: c.hostName || c.hostname }));
  });

  tool('mpb_test_regex', {
    title: 'Test an MPB regex',
    description: 'Runs a regular expression against a sample string with MPB\'s own regex engine, the same check the MPB UI uses for metric/property extraction.',
    input: { regex: z.string(), sample: z.string() },
  }, async ({ regex, sample }) => api.testRegex(regex, sample));

  tool('mpb_export_design', {
    title: 'Export design to a JSON file',
    description: 'Exports a VALID design in MPB exchange format, removes credential values, and writes it to a file (design as code, git-friendly). Relative paths resolve under MPB_DESIGNS_DIR.',
    input: {
      designId,
      outputPath: z.string().optional().describe('File to write. Default: <MPB_DESIGNS_DIR>/<name>-<version>.json'),
    },
  }, async ({ designId: id, outputPath }) => {
    const exported = await api.exportDesign(id);
    if (!isEnvelope(exported)) throw new VcfOpsError('Export did not return a design envelope.', { body: exported });
    const { envelope, scrubbed } = scrubSecrets(exported);
    const summary = summarizeEnvelope(envelope);
    const file = resolvePath(outputPath || `${slug(summary.name || id)}-${summary.version || '0.0.0'}.json`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(envelope, null, 2)}\n`);
    return { file, secretsRemoved: scrubbed, ...summary };
  });

  // ---------------------------------------------------------------- author
  tool('mpb_create_design', {
    title: 'Create MPB design',
    description: 'Creates an empty HTTP design. The name becomes the adapter kind once installed, so pick a stable one: renaming later creates a second adapter kind.',
    input: {
      name: z.string().min(1),
      description: z.string().optional(),
      version: z.string().optional().describe('Pack version, e.g. 1.0.0'),
    },
    write: true,
  }, async ({ name, description, version }) => {
    const created = await api.createDesign({ name, description });
    if (version && created?.id) await api.updateDesignInfo(created.id, { version });
    return { id: created?.id, name, version, next: 'Set the source with mpb_set_source (start from mpb_get_design include:["source"] or an exported design as a template).' };
  });

  tool('mpb_update_design_info', {
    title: 'Update design name/description/version',
    description: 'Updates design info. Bump version before every reinstall: it flows to the adapter and drives the OUT_OF_DATE install status.',
    input: { designId, name: z.string().optional(), description: z.string().optional(), version: z.string().optional() },
    write: true,
  }, async ({ designId: id, ...patch }) => {
    await api.updateDesignInfo(id, patch);
    return api.getDesign(id);
  });

  tool('mpb_set_source', {
    title: 'Set the design source',
    description: 'Creates or replaces the HTTP source. Accepts the live GET /source shape or the export envelope\'s source.source shape; it is normalised to the live write shape (type markers, configuration.hostname/port/sslSetting, authentication.credentials, default configurationFields). Saving a sensitive credential with its masked value ("*******") or no value clears the stored secret, so after a password has been entered in the MPB UI, avoid re-saving the source here or pass the real value again. MPB stores text HTML-escaped (& becomes &amp;); that is expected and decoded again at collection time.',
    input: { designId, source: z.record(z.string(), z.any()).describe('HttpSource object') },
    write: true,
  }, async ({ designId: id, source }) => api.setSource(id, source));

  tool('mpb_set_source_configuration', {
    title: 'Set source configuration fields',
    description: 'Writes the adapter-instance configuration fields and credential definitions (ConfigurationPayload) users fill in when adding an account.',
    input: { designId, payload: z.record(z.string(), z.any()) },
    write: true,
  }, async ({ designId: id, payload }) => api.putSourceConfiguration(id, payload));

  tool('mpb_upsert_item', {
    title: 'Create or update a design item',
    description: [
      'Creates (POST) or updates (PUT, payload carries its id) a request, object, relationship or event.',
      'Body shapes: requests = HttpRequest; objects = ObjectDefinition; relationships = {existingObjectTypeReferences:[], relationship:{...}}; events = {existingObjectTypeReferences:[], event:{...}}.',
      'Start from mpb_get_item itemId:"default" (new) or an existing item, then edit. Note: per-object PUT is known to answer 500 on some builds; if so, re-import the design instead.',
      'On create, a request gets an id if it has none (MPB 9.1.1 requires one); objects, relationships and events are sent without a top-level id (MPB assigns it), and an event is created empty and then completed with a PUT, because MPB rejects an event created with its expressions filled in.',
      'Constant relationships (every child under one parent): use expressionText "x@@@MPB_QUOTE <partId> @@@MPB_QUOTE" on both sides with a METRIC part whose regex is "^()".',
    ].join(' '),
    input: {
      designId, section,
      mode: z.enum(['create', 'update']).describe('create = POST new item, update = PUT existing item'),
      payload: z.record(z.string(), z.any()),
    },
    write: true,
  }, async ({ designId: id, section: s, mode, payload }) => {
    const result = mode === 'create' ? await api.createSectionItem(id, s, payload) : await api.updateSectionItem(id, s, payload);
    const status = await api.getStatus(id).catch(() => null);
    return { result, designStatus: status?.status, errors: status ? statusErrors(status).filter((e) => e.section === s) : undefined };
  });

  tool('mpb_delete_items', {
    title: 'Delete design items',
    description: 'Deletes one or more requests, objects, relationships or events from a design. Requires confirm: true.',
    input: { designId, section, ids: z.array(z.string()).min(1), confirm },
    write: true,
    annotations: { destructiveHint: true },
  }, async ({ designId: id, section: s, ids, confirm: ok }) => {
    if (!ok) return { dryRun: true, wouldDelete: { section: s, ids }, hint: 'Call again with confirm: true.' };
    await api.deleteSectionItems(id, s, ids);
    return { deleted: ids.length, section: s };
  });

  tool('mpb_delete_designs', {
    title: 'Delete designs',
    description: 'Deletes MPB designs (not installed management packs). Requires confirm: true.',
    input: { designIds: z.array(z.string()).min(1), confirm },
    write: true,
    annotations: { destructiveHint: true },
  }, async ({ designIds, confirm: ok }) => {
    if (!ok) {
      const all = designList(await api.listDesigns());
      return { dryRun: true, wouldDelete: designIds.map((i) => all.find((d) => d.id === i) || { id: i, note: 'not found' }), hint: 'Call again with confirm: true.' };
    }
    await api.deleteDesigns(designIds);
    return { deleted: designIds };
  });

  tool('mpb_import_design', {
    title: 'Import design from JSON',
    description: 'Imports a design envelope (MPB export format) from a file or inline JSON, first fixing known import quirks (unwrapped list items, flat-format fields). The server assigns a new design id. Credentials must be re-entered (mpb_test_source credentials) before a source test passes.',
    input: {
      filePath: z.string().optional().describe('Envelope file; relative paths resolve under MPB_DESIGNS_DIR'),
      envelope: z.record(z.string(), z.any()).optional().describe('Inline envelope instead of filePath'),
      sanitize: z.boolean().optional().describe('Apply import fixes (default true)'),
      version: z.string().optional().describe('Override design.version before import'),
    },
    write: true,
  }, async ({ filePath, envelope, sanitize = true, version }) => {
    if (!filePath && !envelope) throw new VcfOpsError('Give filePath or envelope.');
    let doc = envelope || JSON.parse(readFileSync(resolvePath(filePath), 'utf8'));
    if (!isEnvelope(doc)) throw new VcfOpsError('Not an MPB design envelope: expected top-level "design" and "source".');
    let changes = [];
    if (sanitize) ({ envelope: doc, changes } = sanitizeForImport(doc));
    if (version) {
      const d = doc.design?.design || doc.design;
      d.version = version;
    }
    const created = await api.importDesign(doc);
    const id = created?.id;
    const status = id ? await api.getStatus(id).catch(() => null) : null;
    return { id, ...summarizeEnvelope(doc), importFixes: changes, status: status?.status, errors: status ? statusErrors(status) : undefined };
  });

  // ---------------------------------------------------------------- test
  tool('mpb_test_source', {
    title: 'Test the design source connection',
    description: 'Runs the MPB source test on a collector (GET_SESSION when session auth is configured, then TEST_CONNECTION) and, by default, saves the test response into the source, which MPB requires before the design can become VALID.',
    input: {
      designId,
      collectorId: z.string().optional().describe('Collector uuId; default = first UP collector'),
      credentials: z.record(z.string(), z.string()).optional().describe('Credential values by label, e.g. {"username":"x"}. Prefer MPB_CRED_<LABEL> environment variables (e.g. MPB_CRED_API_TOKEN) so secrets never pass through the chat. Never stored by this server.'),
      persist: z.boolean().optional().describe('Write the test response back into the source (default true)'),
      trustedCertificates: z.array(z.string()).optional().describe('Extra PEM certificates to trust for this test'),
    },
    write: true,
  }, async ({ designId: id, collectorId, credentials, persist = true, trustedCertificates }) =>
    api.testSource(id, { collectorId, credentials, persist, trustedCertificates }));

  tool('mpb_run_request', {
    title: 'Run one HTTP request',
    description: 'Runs one design request against the target through MPB (REQUEST job) and returns the response and attributes MPB found. Pass the request object from mpb_get_item.',
    input: { designId, request: z.record(z.string(), z.any()) },
  }, async ({ designId: id, request }) => {
    const res = await api.runRequest(id, request);
    return { ...summarizeJob(res), result: res.result };
  });

  tool('mpb_collection_preview', {
    title: 'Run a collection preview',
    description: 'Runs a full collection preview of the design (objects, metrics, properties, relationships) and returns the job id needed by mpb_verify_design.',
    input: {
      designId,
      logLevel: z.enum(['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR']).optional().describe('Default INFO'),
      wait: z.boolean().optional().describe('Wait for the preview to finish (default true)'),
    },
  }, async ({ designId: id, logLevel, wait = true }) => {
    const res = await api.collectionPreview(id, { logLevel, wait });
    return { jobId: res.jobId, ...summarizeJob(res), result: res.result };
  });

  tool('mpb_verify_design', {
    title: 'Verify design from preview',
    description: 'Marks the design verified using a collection preview job (default: the latest one). Required before install.',
    input: { designId, jobId: z.string().optional() },
    write: true,
  }, async ({ designId: id, jobId }) => {
    const res = await api.verify(id, jobId);
    const status = await api.getStatus(id).catch(() => null);
    return { ...res, designStatus: status?.status, errors: status ? statusErrors(status) : undefined };
  });

  // ---------------------------------------------------------------- ship
  tool('mpb_install', {
    title: 'Build and install the management pack',
    description: 'Builds the pack from the design and installs it on this VCF Operations instance, waiting for the deployment. Refuses a design that is not VALID/VERIFIED, because MPB then silently does nothing. Requires confirm: true.',
    input: { designId, wait: z.boolean().optional(), confirm },
    write: true,
  }, async ({ designId: id, wait = true, confirm: ok }) => {
    const status = await api.getStatus(id);
    if (!designIsValid(status)) {
      return { installed: false, reason: `Design status is ${status?.status}; install would be a silent no-op.`, errors: statusErrors(status) };
    }
    if (!ok) {
      const info = await api.getDesign(id);
      return { dryRun: true, wouldInstall: { id, name: info?.name, version: info?.version, installStatus: status?.installStatus }, hint: 'Call again with confirm: true.' };
    }
    return api.install(id, { wait });
  });

  tool('mpb_install_status', {
    title: 'Get install deployment status',
    description: 'Polls one install deployment started by mpb_install.',
    input: { designId, deploymentId: z.string() },
  }, async ({ designId: id, deploymentId }) => api.installStatus(id, deploymentId));

  tool('mpb_ship', {
    title: 'Test, preview, verify and install',
    description: 'Runs the full MPB pipeline for a design and stops at the first failing step: source test (+ persist), collection preview, verify, install. Requires confirm: true to install; without it, it stops after verify.',
    input: {
      designId,
      collectorId: z.string().optional(),
      credentials: z.record(z.string(), z.string()).optional(),
      skipSourceTest: z.boolean().optional().describe('Skip when the source test already passed and was persisted'),
      logLevel: z.enum(['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR']).optional(),
      confirm,
    },
    write: true,
  }, async ({ designId: id, collectorId, credentials, skipSourceTest, logLevel, confirm: ok }) => {
    const steps = [];
    const stop = (reason) => ({ completed: false, stoppedAt: steps[steps.length - 1]?.step, reason, steps });

    if (!skipSourceTest) {
      const t = await api.testSource(id, { collectorId, credentials, persist: true });
      steps.push({ step: 'source_test', ok: t.ok, details: t.steps });
      if (!t.ok) return stop('Source test failed.');
    }
    const preview = await api.collectionPreview(id, { logLevel, wait: true });
    steps.push({ step: 'collection_preview', jobId: preview.jobId, ...summarizeJob(preview) });
    if (preview.ok === false && !preview.note) return stop('Collection preview failed.');

    const verified = await api.verify(id, preview.jobId);
    steps.push({ step: 'verify', ...verified });
    const status = await api.getStatus(id);
    steps.push({ step: 'status', status: status?.status, errors: statusErrors(status) });
    if (!designIsValid(status)) return stop(`Design is ${status?.status} after verify.`);

    if (!ok) return { completed: false, readyToInstall: true, steps, hint: 'Design verified. Call mpb_install (or mpb_ship) with confirm: true to install.' };
    const install = await api.install(id, { wait: true });
    steps.push({ step: 'install', ...install });
    const success = /COMPLETED|SUCCESS/i.test(String(install.status)) && !install.errorMessage;
    return { completed: success, steps };
  });

  // ---------------------------------------------------------------- content (dashboards, views, ...)
  const content = new ContentApi(api.c);
  const contentFile = z.string().describe('Path of a content ZIP; relative paths resolve against MPB_DESIGNS_DIR');

  tool('ops_content_export', {
    title: 'Export VCF Operations content',
    description: 'Exports VCF Operations content (dashboards, views, alert and symptom definitions, super metrics, ...) with the supported Content Management API and saves the ZIP locally. Returns the saved path and every entry, nested ZIPs included ("outer.zip!/inner.json"). Read entries with ops_content_read. The export holds only content the signed-in user can see.',
    input: {
      contentTypes: z.array(z.enum(CONTENT_TYPES)).min(1).describe('What to export, e.g. ["DASHBOARDS","VIEW_DEFINITIONS"]'),
      file: z.string().optional().describe('Where to save the ZIP (default: content-export-<time>.zip in MPB_DESIGNS_DIR)'),
    },
  }, async ({ contentTypes, file }) => {
    const res = await content.export({ contentTypes });
    if (!res.ok) return { exported: false, ...res, buffer: undefined };
    const path = resolvePath(file || `content-export-${new Date().toISOString().replace(/[:.]/g, '-')}.zip`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, res.buffer);
    return { exported: true, file: path, bytes: res.buffer.length, state: res.status?.state, entries: listZip(res.buffer) };
  });

  tool('ops_content_read', {
    title: 'Read an entry of a content ZIP',
    description: 'Lists the entries of a local content ZIP, or returns the text of one entry. Nested ZIPs are addressed as "outer.zip!/inner.json".',
    input: {
      file: contentFile,
      entry: z.string().optional().describe('Entry to read; omit to list all entries'),
      maxChars: z.number().int().positive().optional(),
    },
  }, async ({ file, entry, maxChars }) => {
    const buf = readFileSync(resolvePath(file));
    if (!entry) return { file: resolvePath(file), entries: listZip(buf) };
    const data = readZipPath(buf, entry);
    return { entry, bytes: data.length, text: truncate(data.toString('utf8'), maxChars || config.maxOutputChars - 500) };
  });

  tool('ops_content_build', {
    title: 'Build or patch a content ZIP',
    description: 'Writes a content ZIP locally from text files, for ops_content_import. With baseFile, starts from that ZIP and replaces or adds the given entries; otherwise builds a new ZIP. A path with "!/" goes into a nested ZIP ("dash.zip!/dashboard/dashboard.json"). Nothing is sent to VCF Operations.',
    input: {
      file: contentFile,
      baseFile: z.string().optional().describe('Existing ZIP to start from (for example an export)'),
      files: z.array(z.object({
        path: z.string().min(1),
        content: z.string(),
        encoding: z.enum(['utf8', 'base64']).optional(),
      })).min(1),
    },
  }, async ({ file, baseFile, files }) => {
    const buf = baseFile ? patchZip(readFileSync(resolvePath(baseFile)), files) : buildZip(files);
    const path = resolvePath(file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, buf);
    return { file: path, bytes: buf.length, entries: listZip(buf) };
  });

  tool('ops_content_import', {
    title: 'Import VCF Operations content',
    description: 'Imports a local content ZIP (as produced by ops_content_export or ops_content_build) with the supported Content Management API and waits for the result. With force (default true) existing content of the same name is overwritten. Without confirm: true it only lists what the ZIP holds.',
    input: {
      file: contentFile,
      force: z.boolean().optional().describe('Overwrite content that already exists (default true)'),
      confirm,
    },
    write: true,
  }, async ({ file, force = true, confirm: ok }) => {
    const path = resolvePath(file);
    const buf = readFileSync(path);
    if (!ok) return { dryRun: true, file: path, force, entries: listZip(buf), hint: 'Call again with confirm: true to import.' };
    const res = await content.import(buf, { force, fileName: path.split(/[\\/]/).pop() });
    return { imported: res.ok, ...res };
  });

  // ---------------------------------------------------------------- escape hatch
  tool('mpb_api_call', {
    title: 'Raw MPB / Suite API call',
    description: 'Calls any /internal/mpbuilder/* or /api/* path (relative to /suite-api) for cases the other tools do not cover. Non-GET methods are not available in read-only mode.',
    input: {
      method: z.enum(['GET', 'POST', 'PUT', 'DELETE']),
      path: z.string().describe('e.g. /internal/mpbuilder/designs/{id}/requests'),
      query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).optional(),
      body: z.any().optional(),
    },
  }, async ({ method, path, query, body }) => {
    if (!/^\/(internal\/mpbuilder|api)\//.test(path)) throw new VcfOpsError('Path must start with /internal/mpbuilder/ or /api/.');
    if (/^\/api\/auth\//.test(path)) throw new VcfOpsError('Auth endpoints are not callable through this tool.');
    if (method !== 'GET' && config.readOnly) throw new VcfOpsError('Read-only mode: only GET is allowed.');
    const res = await api.c.request(method, path, { query, body, allowStatus: [400, 403, 404, 409, 422, 500] });
    return { httpStatus: res.status, body: res.json ?? truncate(res.text, 20000) };
  });
}

function designList(data) {
  if (Array.isArray(data)) return data;
  return data?.designSummaries || data?.designs || [];
}

function counts(status) {
  return statusCounts(status);
}

function slug(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'design';
}

function errorInfo(err) {
  if (err instanceof VcfOpsError) {
    return { error: true, message: err.message, httpStatus: err.status, method: err.method, path: err.path, body: err.body };
  }
  return { error: true, message: err?.message || String(err) };
}

function render(value, max) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return truncate(text ?? 'null', max);
}
