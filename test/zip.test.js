import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { isZip, readZipEntries } from '../src/zip.js';

// Builds a one-entry ZIP the way MPB 9.1.1 does: deflate, data-descriptor flag,
// sizes 0 in the local header and the real sizes only in the central directory.
function buildZip(name, content) {
  const nameBuf = Buffer.from(name, 'utf8');
  const data = deflateRawSync(Buffer.from(content, 'utf8'));
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x08, 6);
  local.writeUInt16LE(8, 8); local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x08, 8); central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20); central.writeUInt32LE(Buffer.byteLength(content), 24);
  central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(0, 42);
  const cdOffset = local.length + nameBuf.length + data.length;
  const cdSize = central.length + nameBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12); eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([local, nameBuf, data, central, nameBuf, eocd]);
}

test('reads the design JSON from an MPB 9.1.1 style export ZIP', () => {
  const json = JSON.stringify({ design: { name: 'VCF Orchestrator' }, pad: 'x'.repeat(5000) });
  const zip = buildZip('VCF Orchestrator.json', json);
  assert.equal(isZip(zip), true);
  const entries = readZipEntries(zip);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'VCF Orchestrator.json');
  assert.deepEqual(JSON.parse(entries[0].data.toString('utf8')).design, { name: 'VCF Orchestrator' });
});

test('plain JSON is not mistaken for a ZIP', () => {
  assert.equal(isZip(Buffer.from('{"design":{}}')), false);
});
