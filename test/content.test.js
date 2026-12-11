import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ContentApi, buildZip, listZip, patchZip, readZipPath } from '../src/content.js';
import { readZipEntries } from '../src/zip.js';

test('buildZip round-trips text and nested zips', () => {
  const buf = buildZip([
    { path: 'a.txt', content: 'hello' },
    { path: 'dash.zip!/dashboard/dashboard.json', content: '{"x":1}' },
    { path: 'big.txt', content: 'x'.repeat(5000) },
  ]);
  const paths = listZip(buf).map((e) => e.path);
  assert.deepEqual(paths.sort(), ['a.txt', 'big.txt', 'dash.zip', 'dash.zip!/dashboard/dashboard.json'].sort());
  assert.equal(readZipPath(buf, 'dash.zip!/dashboard/dashboard.json').toString(), '{"x":1}');
  assert.equal(readZipPath(buf, 'big.txt').length, 5000);
});

test('patchZip replaces nested entries and keeps the rest', () => {
  const base = buildZip([
    { path: 'keep.txt', content: 'k' },
    { path: 'v.zip!/content.xml', content: '<old/>' },
    { path: 'v.zip!/other.xml', content: '<o/>' },
  ]);
  const out = patchZip(base, [{ path: 'v.zip!/content.xml', content: '<new/>' }, { path: 'add.txt', content: 'a' }]);
  assert.equal(readZipPath(out, 'v.zip!/content.xml').toString(), '<new/>');
  assert.equal(readZipPath(out, 'v.zip!/other.xml').toString(), '<o/>');
  assert.equal(readZipPath(out, 'keep.txt').toString(), 'k');
  assert.equal(readZipPath(out, 'add.txt').toString(), 'a');
  assert.equal(readZipEntries(out).length, 3);
});

test('import sends multipart contentFile and waits for the result', async () => {
  const calls = [];
  let polls = 0;
  const client = {
    async request(method, path, opts) {
      calls.push({ method, path, opts });
      return { ok: true, status: 202, json: { fileName: 'x.zip' } };
    },
    async get(path) {
      polls += 1;
      return polls < 2 ? { state: 'RUNNING', startTime: Date.now() } : { state: 'FINISHED', errorCode: 'NONE', startTime: Date.now() };
    },
  };
  const api = new ContentApi(client, { pollMs: 1 });
  const res = await api.import(buildZip([{ path: 'a.txt', content: 'a' }]), { force: true, fileName: 'x.zip' });
  assert.equal(res.ok, true);
  assert.equal(calls[0].path, '/api/content/operations/import');
  assert.ok(calls[0].opts.form instanceof FormData);
  assert.ok(calls[0].opts.form.get('contentFile'));
  assert.equal(calls[0].opts.query.force, true);
});
