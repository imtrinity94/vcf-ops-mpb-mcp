// VCF Operations content (dashboards, views, alert definitions, super metrics, ...) through
// the supported Suite API Content Management endpoints:
//   POST /api/content/operations/export      start an export (scope + contentTypes)
//   GET  /api/content/operations/export      status of the last export
//   GET  /api/content/operations/export/zip  download the last export
//   POST /api/content/operations/import      upload a ZIP (multipart field "contentFile")
//   GET  /api/content/operations/import      status of the last import
// Plus ZIP helpers: the export is a ZIP that can hold further ZIPs (for example one per
// dashboard), so entries are addressed with "outer.zip!/inner.json" style paths.

import { deflateRawSync } from 'node:zlib';
import { isZip, readZipEntries } from './zip.js';

export const CONTENT_TYPES = [
  'VIEW_DEFINITIONS', 'REPORT_DEFINITIONS', 'DASHBOARDS', 'REPORT_SCHEDULES', 'POLICIES',
  'ALERT_DEFINITIONS', 'SYMPTOM_DEFINITIONS', 'RECOMMENDATION_DEFINITIONS', 'CUSTOM_GROUPS',
  'CUSTOM_METRICGROUPS', 'SUPER_METRICS', 'CONFIG_FILES', 'COMPLIANCE_SCORECARDS',
  'NOTIFICATION_RULES', 'OUTBOUND_SETTINGS', 'PAYLOAD_TEMPLATES', 'INTEGRATIONS', 'USERS',
  'USER_GROUPS', 'ROLES', 'AUTH_SOURCES', 'HTTP_PROXIES', 'COST_DRIVERS', 'SDMP_CUSTOM_SERVICES',
  'SDMP_CUSTOM_APPLICATIONS', 'CUSTOM_PROFILES', 'DISCOVERY_RULES', 'APP_DEF_ASSIGNMENTS',
  'GLOBAL_SETTINGS',
];

const BASE = '/api/content/operations';
const BUSY = /RUNNING|IN_PROGRESS|STARTED|PENDING|QUEUED|SCHEDULED/i;

export class ContentApi {
  constructor(client, { pollMs = 2000, timeoutMs = 300000 } = {}) {
    this.c = client;
    this.pollMs = pollMs;
    this.timeoutMs = timeoutMs;
  }

  exportStatus() { return this.c.get(`${BASE}/export`); }
  importStatus() { return this.c.get(`${BASE}/import`); }

  async waitFor(statusFn, startedAt) {
    const deadline = Date.now() + this.timeoutMs;
    let last;
    for (;;) {
      last = await statusFn();
      const fresh = !startedAt || !last?.startTime || last.startTime >= startedAt - 5000;
      if (fresh && last?.state && !BUSY.test(last.state) && last.state !== 'NOT_INITIALIZED') return last;
      if (Date.now() > deadline) return { ...last, timedOut: true };
      await sleep(this.pollMs);
    }
  }

  async export({ contentTypes, scope }) {
    const startedAt = Date.now();
    const body = { scope: scope || (contentTypes?.length ? 'CUSTOM' : 'ALL') };
    if (contentTypes?.length) body.contentTypes = contentTypes;
    await this.c.request('POST', `${BASE}/export`, { body, allowStatus: [202] });
    const status = await this.waitFor(() => this.exportStatus(), startedAt);
    if (status.timedOut || /FAIL|ERROR/i.test(status.state || '') || (status.errorCode && status.errorCode !== 'NONE')) {
      return { ok: false, status };
    }
    const res = await this.c.getRaw(`${BASE}/export/zip`);
    if (!isZip(res.buffer)) return { ok: false, status, note: 'Download did not return a ZIP.', body: res.text?.slice(0, 2000) };
    return { ok: true, status, buffer: res.buffer };
  }

  async import(buffer, { force = true, fileName = 'content.zip' } = {}) {
    const startedAt = Date.now();
    const form = new FormData();
    form.append('contentFile', new Blob([buffer], { type: 'application/zip' }), fileName);
    const res = await this.c.request('POST', `${BASE}/import`, {
      form, query: { force }, allowStatus: [202, 400, 409, 422, 500],
    });
    if (!res.ok) return { ok: false, httpStatus: res.status, body: res.json ?? res.text };
    const status = await this.waitFor(() => this.importStatus(), startedAt);
    const failed = status.timedOut || /FAIL|ERROR/i.test(status.state || '') || (status.errorCode && status.errorCode !== 'NONE');
    return { ok: !failed, accepted: res.json, status };
  }
}

// ---------------------------------------------------------------- ZIP helpers

// Lists every entry, descending into nested ZIPs ("a.zip!/b.json").
export function listZip(buf, prefix = '', depth = 0) {
  const out = [];
  for (const e of readZipEntries(buf)) {
    if (e.name.endsWith('/')) continue;
    const path = prefix + e.name;
    out.push({ path, bytes: e.data.length });
    if (depth < 4 && isZip(e.data)) out.push(...listZip(e.data, `${path}!/`, depth + 1));
  }
  return out;
}

// Returns the bytes of one entry; "a.zip!/b.json" reads b.json inside a.zip.
export function readZipPath(buf, path) {
  const [head, ...rest] = path.split('!/');
  const entry = readZipEntries(buf).find((e) => e.name === head);
  if (!entry) throw new Error(`Entry not found: ${head}`);
  return rest.length ? readZipPath(entry.data, rest.join('!/')) : entry.data;
}

// Builds a ZIP from [{ path, content }]. Paths containing "!/" become nested ZIPs:
// { path: 'dash.zip!/dashboard/dashboard.json' } creates dash.zip holding that file.
export function buildZip(files) {
  const top = new Map();
  const nested = new Map();
  for (const f of files) {
    const data = Buffer.isBuffer(f.content) ? f.content : Buffer.from(String(f.content), f.encoding === 'base64' ? 'base64' : 'utf8');
    const i = f.path.indexOf('!/');
    if (i < 0) { top.set(f.path, data); continue; }
    const outer = f.path.slice(0, i);
    if (!nested.has(outer)) nested.set(outer, []);
    nested.get(outer).push({ path: f.path.slice(i + 2), content: data });
  }
  for (const [outer, inner] of nested) top.set(outer, buildZip(inner));
  return writeZip([...top.entries()].map(([name, data]) => ({ name, data })));
}

// Replaces (or adds) entries in an existing ZIP, nested paths included.
export function patchZip(buf, changes) {
  const entries = new Map(readZipEntries(buf).filter((e) => !e.name.endsWith('/')).map((e) => [e.name, e.data]));
  const nested = new Map();
  for (const c of changes) {
    const data = Buffer.isBuffer(c.content) ? c.content : Buffer.from(String(c.content), c.encoding === 'base64' ? 'base64' : 'utf8');
    const i = c.path.indexOf('!/');
    if (i < 0) { entries.set(c.path, data); continue; }
    const outer = c.path.slice(0, i);
    if (!nested.has(outer)) nested.set(outer, []);
    nested.get(outer).push({ path: c.path.slice(i + 2), content: data });
  }
  for (const [outer, inner] of nested) {
    entries.set(outer, entries.has(outer) && isZip(entries.get(outer)) ? patchZip(entries.get(outer), inner) : buildZip(inner));
  }
  return writeZip([...entries.entries()].map(([name, data]) => ({ name, data })));
}

export function writeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const deflated = deflateRawSync(data);
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt32LE(0, 10); // time/date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(useDeflate ? 8 : 0, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

let CRC_TABLE;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
