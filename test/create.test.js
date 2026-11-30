import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareCreate, decodeEntities } from '../src/mpb.js';

test('requests get a client-side id on create', () => {
  const p = prepareCreate('requests', { name: 'Jobs' });
  assert.match(p.id, /^[0-9a-f-]{36}$/);
  assert.equal(prepareCreate('requests', { id: 'keep' }).id, 'keep');
});

test('objects, relationships and events are created without a top-level id', () => {
  assert.equal('id' in prepareCreate('objects', { id: 'x', metricSets: [{ id: 'ms' }] }), false);
  assert.equal(prepareCreate('objects', { id: 'x', metricSets: [{ id: 'ms' }] }).metricSets[0].id, 'ms');
  assert.equal('id' in prepareCreate('relationships', { relationship: { id: 'r', name: 'a' } }).relationship, false);
  assert.equal('id' in prepareCreate('events', { event: { id: 'e', label: 'l' } }).event, false);
});

test('decodeEntities undoes MPB storage escaping in nested source text', () => {
  const src = { authentication: { sessionSettings: { getSession: { body: 'grant_type=password&amp;username=${u}&amp;password=${p}' } } }, n: 1, list: ['a &lt; b'] };
  const out = decodeEntities(src);
  assert.equal(out.authentication.sessionSettings.getSession.body, 'grant_type=password&username=${u}&password=${p}');
  assert.deepEqual(out.list, ['a < b']);
  assert.equal(out.n, 1);
  assert.equal(decodeEntities('&amp;amp;'), '&amp;');
});
