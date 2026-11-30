// Management Pack Builder API (VCF Operations 9.x, /suite-api/internal/mpbuilder/*).
// The API is undocumented and unsupported; shapes follow the community research in
// sentania-labs/vcf-content-factory (MIT) plus defensive handling where it is uncertain.

import { gunzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { credentialList, normalizeSource } from './envelope.js';
import { VcfOpsError } from './client.js';
import { isZip, readZipEntries } from './zip.js';

const MPB = '/internal/mpbuilder';
export const SECTIONS = ['requests', 'objects', 'relationships', 'events'];
const TERMINAL_ACTION = /COMPLETED|SUCCESS|FAIL|ERROR|CANCEL|ABORT|TIMEOUT/i;
const ACTION_OK = /COMPLETED_SUCCESSFULLY|^SUCCESS|^SUCCEEDED$|^COMPLETED$/i;

export class MpbApi {
  constructor(client, { sleep, env } = {}) {
    this.c = client;
    this.env = env || process.env;
    this.sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  // ---- designs -------------------------------------------------------------
  listDesigns() { return this.c.get(`${MPB}/designs`); }
  getDesign(id) { return this.c.get(`${MPB}/designs/${enc(id)}`); }
  getStatus(id) { return this.c.get(`${MPB}/designs/${enc(id)}/status`); }

  createDesign({ name, description = '', type = 'HTTP' }) {
    return this.c.post(`${MPB}/designs`, { id: null, name, description: cleanDescription(description), type });
  }

  // PUT /designs/{id} accepts only the summary shape (name/description/type/version).
  async updateDesignInfo(id, patch) {
    const current = await this.getDesign(id);
    const body = {
      id,
      name: patch.name ?? current?.name,
      description: cleanDescription(patch.description ?? current?.description ?? ''),
      type: patch.type ?? current?.type ?? 'HTTP',
      version: patch.version ?? current?.version,
    };
    return this.c.put(`${MPB}/designs/${enc(id)}`, body);
  }

  // Query-param form only: the path-param DELETE /designs/{id} answers 500.
  deleteDesigns(ids) { return this.c.del(`${MPB}/designs`, { id: ids }); }

  importDesign(envelope) { return this.c.post(`${MPB}/designs/import`, envelope); }

  // Works only once the design is VALID (otherwise 403, apiErrorCode 1518).
  async exportDesign(id) {
    // MPB 8.x answers with JSON; MPB 9.1.x answers with a ZIP holding <design name>.json.
    const res = await this.c.getRaw(`${MPB}/designs/export`, { id, userWillVerifySensitiveInfo: true });
    if (res.buffer && isZip(res.buffer)) {
      const entry = readZipEntries(res.buffer).find((e) => e.name.toLowerCase().endsWith('.json'));
      if (!entry) throw new Error('Export ZIP holds no .json design file');
      return JSON.parse(entry.data.toString('utf8'));
    }
    return res.json;
  }

  // ---- source --------------------------------------------------------------
  getSource(id) { return this.c.get(`${MPB}/designs/${enc(id)}/source`); }
  getSourceSummary(id) { return this.c.get(`${MPB}/designs/${enc(id)}/source/summary`); }
  getSourceConfiguration(id) { return this.c.get(`${MPB}/designs/${enc(id)}/source/configuration`); }
  putSourceConfiguration(id, payload) { return this.c.put(`${MPB}/designs/${enc(id)}/source/configuration`, payload); }

  // POST answers "already exists" when a source is bound; PUT replaces it.
  async setSource(id, input) {
    const source = normalizeSource(input, { ids: true });
    try {
      return { mode: 'created', result: await this.c.post(`${MPB}/designs/${enc(id)}/source`, source) };
    } catch (err) {
      if (err instanceof VcfOpsError && err.status >= 400 && err.status < 500 && /exist/i.test(JSON.stringify(err.body ?? ''))) {
        return { mode: 'replaced', result: await this.c.put(`${MPB}/designs/${enc(id)}/source`, source) };
      }
      throw err;
    }
  }

  replaceSource(id, source) { return this.c.put(`${MPB}/designs/${enc(id)}/source`, normalizeSource(source, { ids: true })); }

  // ---- requests / objects / relationships / events -------------------------
  listSection(id, section) { return this.c.get(`${MPB}/designs/${enc(id)}/${section}`); }
  getSectionItem(id, section, itemId) { return this.c.get(`${MPB}/designs/${enc(id)}/${section}/${enc(itemId)}`); }
  getSectionDefault(id, section) { return this.c.get(`${MPB}/designs/${enc(id)}/${section}/default`); }
  // 9.1.1: requests need a client-supplied id ("ID must not be null or missing"), while objects,
  // relationships and events must be created without one ("ID must be null or omitted").
  // Events are also rejected when created with filled expressions, so they are created empty and
  // then completed with a PUT that carries the server-assigned id.
  async createSectionItem(id, section, payload) {
    const body = prepareCreate(section, payload);
    if (section !== 'events') return this.c.post(`${MPB}/designs/${enc(id)}/${section}`, body);
    const full = body.event || {};
    const skeleton = { ...body, event: { ...full, message: { expressionText: '', expressionParts: [] }, severity: { expressionText: '', expressionParts: [] }, severityMap: [], eventMatchers: [] } };
    const created = await this.c.post(`${MPB}/designs/${enc(id)}/events`, skeleton);
    const eventId = created?.id;
    if (eventId) await this.c.put(`${MPB}/designs/${enc(id)}/events`, { ...body, event: { ...full, id: eventId } });
    return created;
  }
  updateSectionItem(id, section, payload) { return this.c.put(`${MPB}/designs/${enc(id)}/${section}`, payload); }
  deleteSectionItems(id, section, ids) { return this.c.del(`${MPB}/designs/${enc(id)}/${section}`, { id: ids }); }

  // ---- helpers ---------------------------------------------------------------
  listExistingObjectTypes() { return this.c.get(`${MPB}/existingobjecttypes`); }
  getExistingObjectType(adapterKindKey, resourceKindKey) {
    return this.c.get(`${MPB}/existingobjecttypes/details`, { adapterKindKey, resourceKindKey });
  }
  testRegex(regex, sample) { return this.c.post(`${MPB}/testregex`, { regex, sample }); }
  listCollectors() { return this.c.get('/api/collectors'); }

  // ---- jobs ----------------------------------------------------------------
  submitJob(id, payload) { return this.c.request('POST', `${MPB}/designs/${enc(id)}/jobs`, { body: payload }); }
  latestPreviewJob(id) { return this.c.get(`${MPB}/designs/${enc(id)}/jobs/collectionpreview/latest`); }
  verifyDesign(id, jobId) { return this.c.request('PUT', `${MPB}/designs/${enc(id)}/verifyDesign/${enc(jobId)}`, { body: {} }); }
  actionStatus(actionId) { return this.c.get(`/api/actions/${enc(actionId)}/status`, { detail: true }); }

  // Turns a job/action response into { status, ok, result, errorMessage, raw }.
  // Polls /api/actions/{id}/status when the job is still running.
  async resolveJob(response, { timeoutMs = 180000, intervalMs = 3000 } = {}) {
    let body = response?.json ?? response;
    const direct = extractActionResult(body);
    if (direct !== undefined || isTerminal(body)) return normalizeJob(body, direct);

    const actionId = body?.actionId || body?.id;
    if (!actionId) return normalizeJob(body, undefined);

    const deadline = Date.now() + timeoutMs;
    let last = body;
    while (Date.now() < deadline) {
      try {
        last = await this.actionStatus(actionId);
      } catch (err) {
        if (err instanceof VcfOpsError && err.status === 404) {
          return { ...normalizeJob(body, undefined), note: `Job ${actionId} has no /api/actions status entry; it may run asynchronously inside MPB.` };
        }
        throw err;
      }
      if (isTerminal(last)) return normalizeJob(last, extractActionResult(last));
      await this.sleep(intervalMs);
    }
    return { ...normalizeJob(last, extractActionResult(last)), timedOut: true, jobId: actionId };
  }

  async pickCollectorUuid(preferred) {
    if (preferred) return preferred;
    const data = await this.listCollectors();
    const list = data?.collector || data?.collectors || (Array.isArray(data) ? data : []);
    const up = list.find((c) => /UP|ONLINE|OK/i.test(String(c.state || c.status || ''))) || list[0];
    const uuid = up?.uuId || up?.uuid || up?.collectorUuid;
    if (!uuid) throw new VcfOpsError('Could not find a collector UUID via GET /api/collectors; pass collectorId explicitly.');
    return uuid;
  }

  // Source test: GET_SESSION (only when session auth is configured) then TEST_CONNECTION.
  // A successful test response must be written back into source.testRequest.response,
  // otherwise the design stays INVALID even after a good test.
  async testSource(id, { collectorId, credentials = {}, persist = true, trustedCertificates = [], timeoutMs } = {}) {
    const steps = [];
    const source = await this.getSource(id);
    const live = decodeEntities(structuredClone(source));

    live.configuration = live.configuration || {};
    live.configuration.collectorId = await this.pickCollectorUuid(collectorId || live.configuration.collectorId);
    steps.push({ step: 'collector', collectorId: live.configuration.collectorId });

    const missingCreds = [];
    const fromEnv = [];
    const ignoredSensitive = [];
    let hasSensitive = false; // true when a sensitive credential is only known by its masked stored value
    for (const cred of credentialList(live)) {
      const label = cred.label || cred.key || cred.name;
      const envValue = label ? this.env[credentialEnvName(label)] : undefined;
      const given = label && credentials[label] !== undefined ? credentials[label] : (envValue !== undefined && envValue !== '' ? envValue : undefined);
      if (cred.sensitive) {
        // Seen on MPB 9.1.1 (Veeam test, 2026-11-30): a sensitive value sent in the test job was
        // ignored and the credential's label was substituted, because nothing was stored yet.
        // The value is still sent, but the reliable path is storing it once in the MPB UI.
        if (given !== undefined) { cred.value = given; ignoredSensitive.push(label); }
        else {
          hasSensitive = true; // only the masked stored value is known
          if (cred.value === undefined || cred.value === null || cred.value === '') missingCreds.push(label);
        }
        continue;
      }
      if (given !== undefined) {
        cred.value = given;
        if (!(label && credentials[label] !== undefined)) fromEnv.push(credentialEnvName(label));
      }
    }
    if (fromEnv.length) steps.push({ step: 'credentials', note: `Using values from ${fromEnv.join(', ')}.` });
    if (ignoredSensitive.length) steps.push({ step: 'credentials', warning: `MPB 9.1.1 can ignore a value sent for sensitive credential(s) ${ignoredSensitive.join(', ')} and use the stored one instead. If the session step fails with an auth error, enter the value once in the MPB UI (Source, Test Connection, Save).` });
    if (missingCreds.length) steps.push({ step: 'credentials', warning: `No stored value for sensitive credential(s): ${missingCreds.join(', ')}. Enter them in the MPB UI first.` });

    const sessionHolder = live.authentication?.sessionSettings ? live.authentication : (live.sessionSettings ? live : null);
    const job = (testType) => ({ jobType: 'TEST_SOURCE', type: 'HTTP', testType, source: live, additionalTrustedCertificates: trustedCertificates });

    if (sessionHolder?.sessionSettings?.getSession) {
      const res = await this.resolveJob(await this.submitJob(id, job('GET_SESSION')), { timeoutMs });
      steps.push({ step: 'GET_SESSION', ...summarizeJob(res) });
      if (!res.ok) return { ok: false, steps };
      // Live shape stores the response flat ({responseCode, headers, ...}); the export envelope wraps it in {result}.
      sessionHolder.sessionSettings.getSession.response = flatResponse(res.result);
    }

    const conn = await this.resolveJob(await this.submitJob(id, job('TEST_CONNECTION')), { timeoutMs });
    steps.push({ step: 'TEST_CONNECTION', ...summarizeJob(conn) });
    if (!conn.ok) return { ok: false, steps };

    if (persist && hasSensitive) {
      // Writing the source back with only the masked value ("*******") clears the stored secret.
      steps.push({ step: 'persist', note: 'Not saved: a sensitive credential has no value in this call, and writing the source back with the masked value would clear the stored secret. Pass the value, or save the test response from the MPB UI (Source, Test Connection, Save).' });
    } else if (persist) {
      live.testRequest = live.testRequest || {};
      live.testRequest.response = flatResponse(conn.result);
      await this.replaceSource(id, live);
      steps.push({ step: 'persist', note: 'Wrote the test response into source.testRequest.response.' });
    }
    return { ok: true, steps, result: conn.result };
  }

  async runRequest(id, request, { timeoutMs } = {}) {
    const res = await this.resolveJob(await this.submitJob(id, { jobType: 'REQUEST', request }), { timeoutMs });
    return res;
  }

  // COLLECTION_PREVIEW needs logLevel, or the job fails with "Unexpected value for 'logLevel'".
  async collectionPreview(id, { logLevel = 'INFO', wait = true, timeoutMs = 300000 } = {}) {
    const submitted = await this.submitJob(id, { jobType: 'COLLECTION_PREVIEW', logLevel });
    const body = submitted.json || {};
    let jobId = body.id || body.jobId;
    if (!jobId) {
      const latest = await this.latestPreviewJob(id).catch(() => null);
      jobId = latest?.jobId;
    }
    if (!wait) return { jobId, submitted: body };
    const resolved = await this.resolveJob(body, { timeoutMs });
    return { jobId: jobId || resolved.jobId, ...resolved };
  }

  async verify(id, jobId) {
    let useJob = jobId;
    if (!useJob) {
      const latest = await this.latestPreviewJob(id);
      useJob = latest?.jobId;
      if (!useJob) throw new VcfOpsError('No collection preview job found for this design. Run mpb_collection_preview first.');
    }
    const res = await this.verifyDesign(id, useJob);
    return { jobId: useJob, httpStatus: res.status, verify: res.json ?? res.text };
  }

  async install(id, { wait = true, timeoutMs = 900000, intervalMs = 5000 } = {}) {
    const started = await this.c.post(`${MPB}/designs/${enc(id)}/install`, {});
    const deploymentId = started?.id;
    if (!wait || !deploymentId) return { deploymentId, status: started?.status, started };
    const deadline = Date.now() + timeoutMs;
    let last = started;
    while (Date.now() < deadline) {
      last = await this.installStatus(id, deploymentId);
      if (last && !/IN_PROGRESS|RUNNING|PENDING|QUEUED/i.test(String(last.status))) {
        return { deploymentId, status: last.status, errorMessage: last.errorMessage, deployment: last };
      }
      await this.sleep(intervalMs);
    }
    return { deploymentId, status: last?.status, timedOut: true, deployment: last };
  }

  installStatus(id, deploymentId) {
    return this.c.get(`${MPB}/designs/${enc(id)}/install/${enc(deploymentId)}`);
  }
}

export function designIsValid(status) {
  return /^(VALID|VERIFIED)$/i.test(String(status?.status || status?.designStatus?.status || ''));
}

// VCF Operations 9.1.1 returns {status, installStatus, sections:[{key, errors[], itemCount}]}
// with keys DESIGN_INFO, SOURCE, HTTP_REQUESTS, OBJECTS, EVENTS, RELATIONSHIPS, CONFIGURATION.
// Older builds used one property per section; both are read.
const SECTION_KEYS = {
  DESIGN_INFO: 'designInfo', SOURCE: 'source', HTTP_REQUESTS: 'requests', REQUESTS: 'requests',
  OBJECTS: 'objects', EVENTS: 'events', RELATIONSHIPS: 'relationships', CONFIGURATION: 'configuration',
};

export function statusSections(status) {
  const s = status?.designStatus || status;
  if (Array.isArray(s?.sections)) {
    return s.sections.map((x) => ({ section: SECTION_KEYS[x.key] || String(x.key).toLowerCase(), errors: x.errors || [], itemCount: x.itemCount }));
  }
  return ['designInfo', 'source', 'requests', 'objects', 'events', 'relationships', 'configuration']
    .filter((k) => s?.[k])
    .map((k) => ({ section: k, errors: s[k].errors || [], itemCount: s[k].itemCount }));
}

export function statusErrors(status) {
  const out = [];
  for (const sec of statusSections(status)) {
    for (const e of sec.errors) out.push({ section: sec.section, refId: e.refId, error: e.error });
  }
  return out;
}

export function statusCounts(status) {
  const out = {};
  for (const sec of statusSections(status)) if (sec.itemCount !== undefined) out[sec.section] = sec.itemCount;
  return out;
}

function enc(v) { return encodeURIComponent(String(v)); }

export function prepareCreate(section, payload) {
  const p = structuredClone(payload || {});
  if (section === 'requests') { if (!p.id) p.id = randomUUID(); return p; }
  const inner = section === 'relationships' ? p.relationship : section === 'events' ? p.event : p;
  if (inner && typeof inner === 'object') delete inner.id;
  return p;
}

// MPB 9.1.1 HTML-escapes every string it stores (& becomes &amp;). The MPB UI and the collector
// decode it before sending a request; a source test built from GET /source must do the same,
// or a form body like grant_type=password&username=... reaches the target as ...&amp;username=...
const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#x27;': "'", '&apos;': "'" };
export function decodeEntities(value) {
  if (typeof value === 'string') return value.replace(/&(amp|lt|gt|quot|apos|#39|#x27);/g, (m) => ENTITIES[m]);
  if (Array.isArray(value)) return value.map(decodeEntities);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = decodeEntities(v);
    return out;
  }
  return value;
}

// MPB 9.1.1 rejects descriptions with hyphens, colons and most punctuation
// ("contains illegal characters"). Letters, digits, spaces, . , ( ) are accepted.
export function cleanDescription(text) {
  return String(text ?? '').replace(/[^A-Za-z0-9 .,()]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 5000);
}

function flatResponse(result) {
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const { _jobStatus, _errorMessage, ...rest } = result;
    return { headers: [], ...rest };
  }
  return { responseCode: 200, headers: [], body: typeof result === 'string' ? result : JSON.stringify(result ?? '') };
}

// Credential label "api_token" -> MPB_CRED_API_TOKEN
export function credentialEnvName(label) {
  return `MPB_CRED_${String(label).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

function isTerminal(body) {
  const s = body?.status || body?.state || body?.taskState;
  return !!s && TERMINAL_ACTION.test(String(s)) && !/IN_PROGRESS|RUNNING/i.test(String(s));
}

function extractActionResult(body) {
  const raw = body?.actionResult ?? body?.result?.actionResult ?? body?.details?.actionResult;
  if (raw === undefined || raw === null) {
    if (body && (body.responseCode !== undefined || body.dataModelLists)) return body;
    return undefined;
  }
  return unwrapJobResult(decodeActionResult(raw));
}

// VCF Operations 9.1.1: actionResult = base64( UTF-8 encoding of the gzip bytes read as Latin-1 ).
// Older builds: base64(JSON) or plain JSON. Every layer is tried in turn.
export function decodeActionResult(raw) {
  if (typeof raw !== 'string') return raw;
  const tryJson = (t) => { try { return JSON.parse(t); } catch { return undefined; } };
  let buf;
  try { buf = Buffer.from(raw, 'base64'); } catch { return tryJson(raw) ?? raw; }
  const candidates = [buf];
  const asText = buf.toString('utf8');
  if (asText.charCodeAt(0) === 0x1f && asText.charCodeAt(1) === 0x8b) candidates.unshift(Buffer.from(asText, 'latin1'));
  for (const c of candidates) {
    if (c[0] === 0x1f && c[1] === 0x8b) {
      try { const j = tryJson(gunzipSync(c).toString('utf8')); if (j !== undefined) return j; } catch { /* next */ }
    }
  }
  return tryJson(asText) ?? tryJson(raw) ?? raw;
}

// An HTTP_REQUEST_RESPONSE wrapper carries the HTTP result in .result.
function unwrapJobResult(decoded) {
  if (decoded && typeof decoded === 'object' && decoded.type === 'HTTP_REQUEST_RESPONSE' && decoded.result) {
    return { ...decoded.result, _jobStatus: decoded.status, _errorMessage: decoded.errorMessage };
  }
  return decoded;
}

function normalizeJob(body, result) {
  const status = body?.status || body?.state || body?.taskState || (result ? 'COMPLETED' : 'UNKNOWN');
  const code = result?.responseCode;
  const httpOk = code === undefined || (code >= 200 && code < 300);
  const statusOk = ACTION_OK.test(String(status)) || (!body?.status && result !== undefined);
  const innerStatus = result?._jobStatus;
  const innerFailed = innerStatus && !ACTION_OK.test(String(innerStatus));
  const errorMessage = body?.errorMessage || result?.errorMessage || result?._errorMessage || (innerFailed ? `Job status ${innerStatus}` : undefined);
  return { status, ok: statusOk && httpOk && !errorMessage, result, errorMessage, raw: body };
}

export function summarizeJob(job) {
  const r = job?.result;
  return {
    status: job?.status,
    ok: job?.ok,
    responseCode: r?.responseCode,
    errorMessage: job?.errorMessage,
    attributesFound: Array.isArray(r?.dataModelLists) ? r.dataModelLists.reduce((n, l) => n + (l?.attributes?.length || 0), 0) : undefined,
    bodyPreview: typeof r?.body === 'string' ? r.body.slice(0, 400) : undefined,
    note: job?.note,
    timedOut: job?.timedOut,
  };
}
