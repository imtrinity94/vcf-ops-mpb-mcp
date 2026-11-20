import { randomUUID } from 'node:crypto';

// Helpers for the MPB design exchange format (the JSON the MPB UI's Export button
// produces and POST /internal/mpbuilder/designs/import accepts).
//
// Envelope: { type, design, source, requests[], objects[], relationships[], events[] }
// Each list item is wrapped in its singular key: {request:{}}, {object:{}},
// {relationship:{}}, {event:{}}. Bare items (especially events) make the import
// endpoint answer a generic 400 "Invalid input format.".

const WRAP_KEYS = { requests: 'request', objects: 'object', relationships: 'relationship', events: 'event' };

// Keys that come from MPB's flat template.json format. Present with empty or null
// values they make the import parser reject the whole payload.
const FLAT_ONLY_EMPTY_KEYS = new Set(['example', 'regex', 'regexOutput']);
const ALWAYS_DROP_KEYS = new Set(['_renderer_note']);

export function isEnvelope(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && value.design && value.source;
}

// Returns { envelope, changes[] } with a deep copy that is safe to import.
export function sanitizeForImport(input) {
  const envelope = structuredClone(input);
  const changes = [];

  const designType = envelope.design?.design?.type || envelope.design?.type;
  if (!envelope.type && designType) {
    envelope.type = designType;
    changes.push('added top-level "type" from design.type');
  }

  for (const [section, key] of Object.entries(WRAP_KEYS)) {
    if (envelope[section] === undefined) {
      envelope[section] = [];
      continue;
    }
    if (!Array.isArray(envelope[section])) continue;
    let wrapped = 0;
    envelope[section] = envelope[section].map((item) => {
      if (item && typeof item === 'object' && Object.keys(item).length === 1 && item[key]) return item;
      wrapped += 1;
      return { [key]: item };
    });
    if (wrapped) changes.push(`wrapped ${wrapped} bare item(s) in ${section}[] as {"${key}": …}`);
  }

  let stripped = 0;
  walk(envelope, (node) => {
    for (const k of Object.keys(node)) {
      if (ALWAYS_DROP_KEYS.has(k) || (FLAT_ONLY_EMPTY_KEYS.has(k) && (node[k] === null || node[k] === ''))) {
        delete node[k];
        stripped += 1;
      }
    }
  });
  if (stripped) changes.push(`removed ${stripped} flat-format field(s) (example/regex/regexOutput empty, _renderer_note)`);

  for (const item of envelope.objects || []) {
    const obj = item.object;
    if (!obj) continue;
    if (obj.internalObjectInfo && 'id' in obj.internalObjectInfo) {
      delete obj.internalObjectInfo.id;
      changes.push('removed objects[].object.internalObjectInfo.id');
    }
    for (const ms of obj.metricSets || []) {
      if ('objectBinding' in ms && ms.objectBinding === null) delete ms.objectBinding;
      for (const m of ms.metrics || []) {
        if ('timeseries' in m && m.timeseries === null) delete m.timeseries;
      }
    }
  }

  for (const cred of credentialList(envelope.source?.source)) {
    if ('value' in cred && (cred.value === null || cred.value === '')) delete cred.value;
  }

  return { envelope, changes: dedupe(changes) };
}

// Removes secret values before a design is written to disk or git.
export function scrubSecrets(input) {
  const envelope = structuredClone(input);
  let scrubbed = 0;
  walk(envelope, (node) => {
    // Scrub every credential list present: live shape ("credentials") and export shape ("creds").
    for (const list of [node.creds, node.credentials]) {
      if (!Array.isArray(list)) continue;
      for (const cred of list) {
        if (cred && typeof cred === 'object' && 'value' in cred && cred.value !== null && cred.value !== '') {
          delete cred.value;
          scrubbed += 1;
        }
      }
    }
  });
  return { envelope, scrubbed };
}

export function credentialList(source) {
  const auth = source?.authentication;
  if (!auth) return [];
  // Live GET /source shape uses "credentials"; the export envelope uses "creds".
  if (Array.isArray(auth.credentials)) return auth.credentials;
  if (Array.isArray(auth.creds)) return auth.creds;
  return [];
}

export function summarizeEnvelope(envelope) {
  const d = envelope?.design?.design || envelope?.design || {};
  return {
    name: d.name,
    version: d.version,
    type: envelope?.type || d.type,
    requests: envelope?.requests?.length || 0,
    objects: envelope?.objects?.length || 0,
    relationships: envelope?.relationships?.length || 0,
    events: envelope?.events?.length || 0,
  };
}

function walk(node, visit) {
  if (Array.isArray(node)) {
    node.forEach((n) => walk(n, visit));
  } else if (node && typeof node === 'object') {
    visit(node);
    Object.values(node).forEach((v) => walk(v, visit));
  }
}

function dedupe(list) {
  return [...new Set(list)];
}

// ---- live source write shape (confirmed on VCF Operations 9.1.1) ---------------------
// POST/PUT /designs/{id}/source needs polymorphic "type":"HTTP" markers on the source,
// its configuration and its authentication; without them MPB answers a bare
// 400 "Unknown error when executing request". The export envelope's source.source uses a
// different layout (configuration.baseApiPath only, authentication.creds), so both are
// accepted here and converted.

const SSL = { VERIFY: 'VERIFY', 'NO VERIFY': 'NO_VERIFY', NO_VERIFY: 'NO_VERIFY', 'NO SSL': 'NO_SSL', NO_SSL: 'NO_SSL' };
const SEVERITY = ['CRITICAL', 'IMMEDIATE', 'WARNING', 'INFO'];

export const DEFAULT_CONFIGURATION_FIELDS = [
  { label: 'Hostname', key: 'mpb_hostname', defaultValue: '', description: 'The hostname used to connect to the target API.', advanced: false, editable: false, configType: 'STRING' },
  { label: 'Port', key: 'mpb_port', defaultValue: '443', description: 'The port used to connect to the target API.', advanced: true, editable: false, configType: 'NUMBER' },
  { label: 'Connection Timeout (s)', key: 'mpb_connection_timeout', defaultValue: '30', description: 'The maximum number of seconds to wait for a response from the endpoint.', advanced: true, editable: false, configType: 'NUMBER' },
  { label: 'Maximum Concurrent Requests', key: 'mpb_concurrent_requests', defaultValue: '2', description: 'The maximum number of request that can be run simultaneously.', advanced: true, editable: false, configType: 'NUMBER' },
  { label: 'Maximum Retries', key: 'mpb_max_retries', defaultValue: '2', description: 'The maximum number of times a call to an endpoint will be retried if it fails.', advanced: true, editable: false, configType: 'NUMBER' },
  { label: 'SSL Configuration', key: 'mpb_ssl_config', defaultValue: 'Verify', description: 'The SSL mode to use when connecting to the target. Can be configured without SSL (No SSL), to use SSL but do not verify the target\'s certificate (No Verify), or to use SSL and verify the target\'s certificate (Verify).', advanced: true, editable: false, configType: 'SINGLE_SELECTION', options: ['No Verify', 'Verify', 'No SSL'] },
  { label: 'Minimum VMware Aria Operations Severity', key: 'mpb_min_event_severity', defaultValue: 'Warning', description: 'The minimum event severity to collect.', advanced: true, editable: false, configType: 'SINGLE_SELECTION', options: ['Critical', 'Immediate', 'Warning', 'Info'] },
];

export function normalizeSource(input, { exportConfiguration, ids = false } = {}) {
  const src = structuredClone(input || {});
  src.type = src.type || 'HTTP';

  const cfg = src.configuration || {};
  cfg.type = cfg.type || 'HTTP';
  const fields = Array.isArray(cfg.configurationFields) && cfg.configurationFields.length
    ? cfg.configurationFields
    : structuredClone(Array.isArray(exportConfiguration) && exportConfiguration.length ? exportConfiguration : DEFAULT_CONFIGURATION_FIELDS);
  cfg.configurationFields = fields;
  const def = (key) => fields.find((f) => f.key === key)?.defaultValue;
  if (cfg.hostname === undefined) cfg.hostname = def('mpb_hostname') ?? '';
  if (cfg.port === undefined) cfg.port = Number(def('mpb_port') ?? 443);
  if (cfg.baseApiPath === undefined) cfg.baseApiPath = '';
  cfg.sslSetting = SSL[String(cfg.sslSetting ?? def('mpb_ssl_config') ?? 'VERIFY').toUpperCase()] || 'VERIFY';
  if (cfg.connectionTimeout === undefined) cfg.connectionTimeout = Number(def('mpb_connection_timeout') ?? 30);
  if (cfg.maxConcurrentRequests === undefined) cfg.maxConcurrentRequests = Number(def('mpb_concurrent_requests') ?? 2);
  if (cfg.maxRetries === undefined) cfg.maxRetries = Number(def('mpb_max_retries') ?? 2);
  const sev = String(cfg.minEventSeverity ?? def('mpb_min_event_severity') ?? 'WARNING').toUpperCase();
  cfg.minEventSeverity = SEVERITY.includes(sev) ? sev : 'WARNING';
  if (!Array.isArray(cfg.customConfigs)) cfg.customConfigs = [];
  src.configuration = cfg;

  const auth = src.authentication || { credentialType: 'NONE' };
  auth.type = auth.type || 'HTTP';
  if (!auth.credentials && Array.isArray(auth.creds)) auth.credentials = auth.creds;
  delete auth.creds;
  if (!Array.isArray(auth.credentials)) auth.credentials = [];
  for (const c of auth.credentials) {
    if (c.value === undefined || c.value === null) c.value = '';
    if (!c.usage && c.label) c.usage = `\${authentication.credentials.${c.label}}`;
  }
  for (const v of auth.sessionSettings?.sessionVariables || []) {
    if (v.example === undefined) v.example = '';
    if (!v.usage && v.key) v.usage = `\${authentication.session.${v.key}}`;
  }
  src.authentication = auth;

  if (!Array.isArray(src.globalHeaders)) src.globalHeaders = [];

  // 9.1.1 runs source tests with a server-side error ("Unknown error when executing request")
  // when credentials, session variables or session/test requests have no id, and the UI
  // keeps "Make Session" disabled. Give every one an id.
  if (ids) {
    const give = (o) => { if (o && typeof o === 'object' && !o.id) o.id = randomUUID(); };
    auth.credentials.forEach(give);
    (auth.sessionSettings?.sessionVariables || []).forEach(give);
    give(auth.sessionSettings?.getSession);
    give(auth.sessionSettings?.releaseSession);
    give(src.testRequest);
  }
  return src;
}
