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
    const creds = Array.isArray(node.creds) ? node.creds : Array.isArray(node.credentials) ? node.credentials : null;
    if (!creds) return;
    for (const cred of creds) {
      if (cred && typeof cred === 'object' && 'value' in cred && cred.value !== null && cred.value !== '') {
        delete cred.value;
        scrubbed += 1;
      }
    }
  });
  return { envelope, scrubbed };
}

export function credentialList(source) {
  const auth = source?.authentication;
  if (!auth) return [];
  if (Array.isArray(auth.creds)) return auth.creds;
  if (Array.isArray(auth.credentials)) return auth.credentials;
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
