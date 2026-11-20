import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/index.js';
import { loadConfig } from '../src/config.js';
import { normalizeSource, sanitizeForImport, scrubSecrets } from '../src/envelope.js';
import { cleanDescription, credentialEnvName, decodeActionResult, statusErrors } from '../src/mpb.js';
import { gzipSync } from 'node:zlib';
import { createMockVcfOps, sampleEnvelope } from './mock-vcfops.js';

async function connect(envOverrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mpb-'));
  const config = loadConfig({
    VCFOPS_HOST: 'https://ops.vmw.lab/', VCFOPS_USER: 'admin', VCFOPS_PASSWORD: 'VMware1!', MPB_DESIGNS_DIR: dir, ...envOverrides,
  });
  const mock = createMockVcfOps();
  const server = createServer(config, { fetchImpl: mock.fetchImpl, sleep: async () => {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content[0].text;
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { isError: !!res.isError, data };
  };
  return { client, call, mock, dir, config };
}

test('config strips scheme and /suite-api from host', () => {
  assert.equal(loadConfig({ VCFOPS_HOST: 'https://ops.vmw.lab/suite-api/' }).host, 'ops.vmw.lab');
});

test('sanitizer wraps bare items and strips flat-format fields', () => {
  const { envelope, changes } = sanitizeForImport(sampleEnvelope());
  assert.ok(envelope.events[0].event, 'event wrapped');
  assert.equal(envelope.events[0].event.regex, undefined);
  assert.equal(envelope.events[0].event._renderer_note, undefined);
  assert.equal(envelope.requests[0].request.params[0].example, undefined);
  assert.equal(envelope.objects[0].object.internalObjectInfo.id, undefined);
  assert.equal(envelope.objects[0].object.metricSets[0].objectBinding, undefined);
  assert.equal(envelope.type, 'HTTP');
  assert.ok(changes.length >= 3);
});

test('9.1.1 helpers: description cleaning, env names, sections status, source shape', () => {
  assert.equal(cleanDescription('Monitors vRO: health, plug-ins.'), 'Monitors vRO health, plug ins.');
  assert.equal(credentialEnvName('api_token'), 'MPB_CRED_API_TOKEN');
  const errs = statusErrors({ status: 'INCOMPLETE', sections: [{ key: 'SOURCE', errors: [{ error: 'Design must contain configured source' }], itemCount: 0 }] });
  assert.deepEqual(errs, [{ section: 'source', refId: undefined, error: 'Design must contain configured source' }]);
  const src = normalizeSource({ configuration: { baseApiPath: 'api' }, authentication: { credentialType: 'CUSTOM', creds: [{ label: 'password', sensitive: true }] } });
  assert.equal(src.type, 'HTTP');
  assert.equal(src.configuration.type, 'HTTP');
  assert.equal(src.authentication.type, 'HTTP');
  assert.equal(src.authentication.credentials[0].usage, '${authentication.credentials.password}');
  assert.equal(src.configuration.sslSetting, 'VERIFY');
  assert.equal(src.configuration.configurationFields.length, 7);
});

test('decodes the 9.1.1 gzip actionResult and adds source ids', () => {
  const inner = { type: 'HTTP_REQUEST_RESPONSE', status: 'SUCCEEDED', result: { responseCode: 200, body: '{}' } };
  const mangled = Buffer.from(gzipSync(Buffer.from(JSON.stringify(inner))).toString('latin1'), 'utf8').toString('base64');
  assert.deepEqual(decodeActionResult(mangled), inner);
  assert.deepEqual(decodeActionResult(Buffer.from(JSON.stringify(inner)).toString('base64')), inner);
  const src = normalizeSource({ authentication: { credentialType: 'CUSTOM', credentials: [{ label: 'x' }], sessionSettings: { sessionVariables: [{ key: 't' }], getSession: { path: 'login' } } }, testRequest: { path: 'about' } }, { ids: true });
  for (const o of [src.authentication.credentials[0], src.authentication.sessionSettings.sessionVariables[0], src.authentication.sessionSettings.getSession, src.testRequest]) assert.ok(o.id);
});

test('scrubSecrets removes credential values', () => {
  const env = sampleEnvelope();
  env.source.source.authentication.creds[1].value = 'secret';
  const { envelope, scrubbed } = scrubSecrets(env);
  assert.equal(scrubbed, 2);
  assert.ok(envelope.source.source.authentication.creds.every((c) => !('value' in c)));
});

test('tool list and guide resource', async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const n of ['mpb_list_designs', 'mpb_import_design', 'mpb_test_source', 'mpb_ship', 'mpb_install', 'mpb_export_design']) assert.ok(names.includes(n), n);
  const r = await client.readResource({ uri: 'mpb://guide' });
  assert.match(r.contents[0].text, /Design name = adapter kind/);
});

test('read-only mode hides write tools', async () => {
  const { client } = await connect({ MPB_READ_ONLY: 'true' });
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes('mpb_list_designs'));
  for (const n of ['mpb_create_design', 'mpb_install', 'mpb_ship', 'mpb_delete_designs', 'mpb_import_design']) assert.ok(!names.includes(n), n);
});

test('full pipeline: import -> ship -> export -> delete', async () => {
  const { call, mock, dir } = await connect();
  writeFileSync(join(dir, 'demo.json'), JSON.stringify(sampleEnvelope()));

  const imp = await call('mpb_import_design', { filePath: 'demo.json', version: '1.0.1' });
  assert.equal(imp.isError, false, JSON.stringify(imp.data));
  assert.equal(imp.data.status, 'INVALID');
  const id = imp.data.id;

  // Install must refuse an invalid design.
  const early = await call('mpb_install', { designId: id, confirm: true });
  assert.equal(early.data.installed, false);

  // Wrong password: source test fails and the pipeline stops there.
  const bad = await call('mpb_ship', { designId: id, credentials: { password: 'nope' }, confirm: true });
  assert.equal(bad.data.completed, false);
  assert.equal(bad.data.stoppedAt, 'source_test');

  // Without confirm, ship stops after verify. Password comes from MPB_CRED_PASSWORD.
  process.env.MPB_CRED_PASSWORD = 'target-secret';
  const dry = await call('mpb_ship', { designId: id });
  delete process.env.MPB_CRED_PASSWORD;
  assert.equal(dry.data.readyToInstall, true, JSON.stringify(dry.data, null, 1));

  const shipped = await call('mpb_ship', { designId: id, skipSourceTest: true, confirm: true });
  assert.equal(shipped.data.completed, true, JSON.stringify(shipped.data, null, 1));

  const status = await call('mpb_get_design_status', { designId: id });
  assert.equal(status.data.installStatus, 'INSTALLED');

  const exp = await call('mpb_export_design', { designId: id });
  assert.equal(exp.isError, false, JSON.stringify(exp.data));
  const saved = JSON.parse(readFileSync(exp.data.file, 'utf8'));
  assert.ok(!JSON.stringify(saved).includes('target-secret'), 'password must not be written to disk');
  assert.equal(exp.data.version, '1.0.1');

  const dryDelete = await call('mpb_delete_designs', { designIds: [id] });
  assert.equal(dryDelete.data.dryRun, true);
  const del = await call('mpb_delete_designs', { designIds: [id], confirm: true });
  assert.deepEqual(del.data.deleted, [id]);
  assert.ok(mock.state.calls.some((c) => c.startsWith('DELETE /internal/mpbuilder/designs?id=')), 'query-param delete used');
});

test('authoring from scratch with section items', async () => {
  const { call } = await connect();
  const created = await call('mpb_create_design', { name: 'Scratch Pack', version: '1.0.0', description: 'Monitors things: health, plug-ins.' });
  assert.equal(created.isError, false, JSON.stringify(created.data));
  const id = created.data.id;
  const src = sampleEnvelope().source.source;
  delete src.id;
  const s1 = await call('mpb_set_source', { designId: id, source: src });
  assert.equal(s1.data.mode, 'created');
  const s2 = await call('mpb_set_source', { designId: id, source: { ...src, id: 'x' } });
  assert.equal(s2.data.mode, 'replaced');

  const def = await call('mpb_get_item', { designId: id, section: 'requests', itemId: 'default' });
  assert.ok(def.data.request);
  const req = await call('mpb_upsert_item', { designId: id, section: 'requests', mode: 'create', payload: { name: 'jobs', path: 'jobs', method: 'GET' } });
  const obj = await call('mpb_upsert_item', { designId: id, section: 'objects', mode: 'create', payload: { isListObject: true, metricSets: [] } });
  assert.ok(req.data.result.id && obj.data.result.id);

  const upd = await call('mpb_upsert_item', { designId: id, section: 'requests', mode: 'update', payload: { id: req.data.result.id, name: 'jobs2', path: 'jobs', method: 'GET' } });
  assert.equal(upd.isError, false);

  const design = await call('mpb_get_design', { designId: id });
  assert.equal(design.data.requests.summaries[0].name, 'jobs2');
  assert.ok(design.data.errors.some((e) => /environment test/.test(e.error)));

  const v = await call('mpb_update_design_info', { designId: id, version: '1.0.2' });
  assert.equal(v.data.version, '1.0.2');

  const rx = await call('mpb_test_regex', { regex: 'v(\\d+)', sample: 'v42' });
  assert.equal(rx.data.output, '42');
  const types = await call('mpb_list_existing_object_types', { filter: 'host' });
  assert.equal(types.data.total, 1);
  const cols = await call('mpb_list_collectors');
  assert.equal(cols.data[0].uuId, 'col-uuid-1');
});

test('api_call guards and error reporting', async () => {
  const { call } = await connect();
  const bad = await call('mpb_api_call', { method: 'GET', path: '/api/auth/token/acquire' });
  assert.equal(bad.isError, true);
  const outside = await call('mpb_api_call', { method: 'GET', path: '/../admin' });
  assert.equal(outside.isError, true);
  const ok = await call('mpb_api_call', { method: 'GET', path: '/internal/mpbuilder/designs' });
  assert.equal(ok.data.httpStatus, 200);
  const missing = await call('mpb_get_design_status', { designId: 'nope' });
  assert.equal(missing.isError, true);
  assert.equal(missing.data.httpStatus, 404);
});

test('bad credentials give a clear error', async () => {
  const { call } = await connect({ VCFOPS_PASSWORD: 'wrong' });
  const res = await call('mpb_connection_status');
  assert.equal(res.isError, true);
  assert.match(res.data.message, /Token request failed with HTTP 401/);
});
