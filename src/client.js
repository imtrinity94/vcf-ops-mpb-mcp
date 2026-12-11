// Minimal VCF Operations Suite API client.
// Auth: POST /suite-api/api/auth/token/acquire -> "Authorization: vRealizeOpsToken <token>".
// Every call also sends "X-Ops-API-use-unsupported: true", which the internal
// /suite-api/internal/mpbuilder/* namespace requires (without it the server answers 404).

import { readFileSync } from 'node:fs';
import { Agent } from 'undici';
import { missingConfig } from './config.js';

export class VcfOpsError extends Error {
  constructor(message, { status, method, path, body } = {}) {
    super(message);
    this.name = 'VcfOpsError';
    this.status = status;
    this.method = method;
    this.path = path;
    this.body = body;
  }
}

const UNSUPPORTED_HEADER = { 'X-Ops-API-use-unsupported': 'true' };

export class VcfOpsClient {
  constructor(config, { fetchImpl } = {}) {
    this.config = config;
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.token = null;
    this.tokenExpiresAt = 0;
    this.dispatcher = null;
    if (config.insecureTls || config.caFile) {
      const connect = {};
      if (config.insecureTls) connect.rejectUnauthorized = false;
      if (config.caFile) connect.ca = readFileSync(config.caFile, 'utf8');
      this.dispatcher = new Agent({ connect });
    }
  }

  get baseUrl() {
    return `https://${this.config.host}/suite-api`;
  }

  ensureConfigured() {
    const missing = missingConfig(this.config);
    if (missing.length) {
      throw new VcfOpsError(`Missing environment variables: ${missing.join(', ')}`);
    }
  }

  async acquireToken() {
    this.ensureConfigured();
    const body = { username: this.config.username, password: this.config.password };
    if (this.config.authSource) body.authSource = this.config.authSource;
    const res = await this.rawFetch('POST', '/api/auth/token/acquire', { body, auth: false });
    if (!res.ok) {
      throw new VcfOpsError(`Token request failed with HTTP ${res.status}. Check VCFOPS_USER, VCFOPS_PASSWORD and VCFOPS_AUTH_SOURCE.`, {
        status: res.status, method: 'POST', path: '/api/auth/token/acquire', body: truncate(res.text, 500),
      });
    }
    const data = res.json || {};
    if (!data.token) throw new VcfOpsError('Token response did not contain a token.');
    this.token = data.token;
    // "validity" is an absolute epoch-ms expiry; fall back to 25 minutes if absent.
    const validity = Number(data.validity);
    this.tokenExpiresAt = Number.isFinite(validity) && validity > Date.now() ? validity : Date.now() + 25 * 60 * 1000;
    return this.token;
  }

  async ensureToken() {
    if (!this.token || Date.now() > this.tokenExpiresAt - 60000) {
      await this.acquireToken();
    }
    return this.token;
  }

  buildUrl(path, query) {
    const url = new URL(this.baseUrl + (path.startsWith('/') ? path : `/${path}`));
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null) continue;
        // Repeatable params (?id=A&id=B) are how MPB bulk deletes work.
        if (Array.isArray(value)) value.forEach((v) => url.searchParams.append(key, String(v)));
        else url.searchParams.append(key, String(value));
      }
    }
    return url;
  }

  async rawFetch(method, path, { query, body, form, auth = true, headers = {}, binary = false } = {}) {
    const url = this.buildUrl(path, query);
    const reqHeaders = { Accept: 'application/json', ...UNSUPPORTED_HEADER, ...headers };
    if (auth) reqHeaders.Authorization = `vRealizeOpsToken ${this.token}`;
    let payload;
    if (form !== undefined) {
      // multipart/form-data: fetch sets the Content-Type with its boundary.
      payload = form;
    } else if (body !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      payload = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
    let res;
    try {
      res = await this.fetchImpl(url, {
        method, headers: reqHeaders, body: payload, signal: controller.signal,
        ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
      });
    } catch (err) {
      const reason = err.name === 'AbortError' ? `timed out after ${this.config.requestTimeoutMs} ms` : (err.cause?.message || err.message);
      const tlsHint = /certificate|self[- ]signed|CERT/i.test(reason) ? ' (self-signed lab certificate? set VCFOPS_INSECURE_TLS=true or VCFOPS_CA_FILE)' : '';
      throw new VcfOpsError(`${method} ${path} failed: ${reason}${tlsHint}`, { method, path });
    } finally {
      clearTimeout(timer);
    }
    if (binary) {
      const buffer = Buffer.from(await res.arrayBuffer());
      const text = buffer.subarray(0, 4).toString('latin1') === 'PK\u0003\u0004' ? '' : buffer.toString('utf8');
      let json;
      if (text) {
        try { json = JSON.parse(text); } catch { json = undefined; }
      }
      return { ok: res.ok, status: res.status, text, json, buffer, headers: res.headers };
    }
    const text = await res.text();
    let json;
    if (text) {
      try { json = JSON.parse(text); } catch { json = undefined; }
    }
    return { ok: res.ok, status: res.status, text, json, headers: res.headers };
  }

  // Authenticated request. Retries once with a fresh token on 401.
  async request(method, path, opts = {}) {
    await this.ensureToken();
    let res = await this.rawFetch(method, path, opts);
    if (res.status === 401) {
      this.token = null;
      await this.ensureToken();
      res = await this.rawFetch(method, path, opts);
    }
    if (!res.ok && !opts.allowStatus?.includes(res.status)) {
      const detail = res.json?.message || truncate(res.text, 800) || '(empty body)';
      throw new VcfOpsError(`${method} ${path} returned HTTP ${res.status}: ${detail}`, {
        status: res.status, method, path, body: res.json ?? truncate(res.text, 2000),
      });
    }
    return res;
  }

  async get(path, query) { return (await this.request('GET', path, { query })).json; }
  async getRaw(path, query) { return this.request('GET', path, { query, binary: true }); }
  async post(path, body, query) { return (await this.request('POST', path, { body, query })).json; }
  async put(path, body, query) { return (await this.request('PUT', path, { body, query })).json; }
  async del(path, query) { return (await this.request('DELETE', path, { query })).json; }
}

export function truncate(text, max) {
  if (typeof text !== 'string') return text;
  return text.length > max ? `${text.slice(0, max)}… [${text.length - max} more chars]` : text;
}
