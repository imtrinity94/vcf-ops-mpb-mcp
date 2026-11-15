// vcf-ops-mpb-mcp: MCP server for the VCF Operations Management Pack Builder.

import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { loadConfig } from './config.js';
import { VcfOpsClient } from './client.js';
import { MpbApi } from './mpb.js';
import { registerTools } from './tools.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const guide = readFileSync(new URL('./guide.md', import.meta.url), 'utf8');

export function createServer(config = loadConfig(), { fetchImpl, sleep } = {}) {
  const client = new VcfOpsClient(config, { fetchImpl });
  const api = new MpbApi(client, { sleep });

  const server = new McpServer(
    { name: 'vcf-ops-mpb-mcp', version: pkg.version },
    {
      instructions: [
        'Builds VCF Operations management packs through Management Pack Builder (MPB).',
        'Read the mpb://guide resource before authoring a design.',
        'Pipeline: create/import design -> set source -> add requests/objects/relationships/events -> test source -> collection preview -> verify -> install -> export to JSON.',
        config.readOnly ? 'Read-only mode is on: tools that change VCF Operations are not available.' : '',
      ].filter(Boolean).join(' '),
    },
  );

  server.registerResource('mpb-guide', 'mpb://guide', {
    title: 'MPB agent guide',
    description: 'Pipeline, rules and known quirks of the Management Pack Builder API',
    mimeType: 'text/markdown',
  }, async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: guide }] }));

  registerTools(server, { api, config });
  return server;
}
