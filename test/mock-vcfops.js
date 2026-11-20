import { gzipSync } from 'node:zlib';

// In-memory VCF Operations stand-in that mimics the documented MPB API behaviour,
// including its quirks (unsupported header required, query-param delete, persist-to-validate).

const json = (status, body) => new Response(body === undefined ? '' : JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});

export function createMockVcfOps() {
  const state = { designs: new Map(), actions: new Map(), deployments: new Map(), previews: new Map(), seq: 0, calls: [] };
  const uuid = () => `00000000-0000-4000-8000-${String(++state.seq).padStart(12, '0')}`;
  // 9.1.1 encoding: gzip bytes, read as Latin-1, re-encoded as UTF-8, then base64; wrapped in HTTP_REQUEST_RESPONSE.
  const b64 = (o) => {
    const gz = gzipSync(Buffer.from(JSON.stringify({ type: 'HTTP_REQUEST_RESPONSE', status: 'SUCCEEDED', result: o })));
    return Buffer.from(gz.toString('latin1'), 'utf8').toString('base64');
  };

  const newDesign = (info) => ({
    info: { id: uuid(), name: info.name, description: info.description || '', type: 'HTTP', version: info.version || '1.0.0', installed: false },
    source: null, requests: [], objects: [], relationships: [], events: [],
    tested: false, verified: false, installStatus: 'DRAFT',
  });

  const statusOf = (d) => {
    const sourceErrors = [];
    if (!d.source) sourceErrors.push({ refId: null, error: 'Design must contain configured source' });
    else if (!d.source.testRequest?.response?.result && d.source.testRequest?.response?.responseCode === undefined) sourceErrors.push({ refId: d.source.id, error: 'Source requires environment test response after import.' });
    const objectErrors = d.objects.length ? [] : [{ refId: null, error: 'Design must contain at least one object' }];
    const valid = !sourceErrors.length && !objectErrors.length;
    // Same shape as VCF Operations 9.1.1: sections[] keyed DESIGN_INFO, SOURCE, HTTP_REQUESTS, ...
    return {
      status: valid ? (d.verified ? 'VERIFIED' : 'VALID') : 'INVALID',
      installStatus: d.installStatus,
      sections: [
        { key: 'DESIGN_INFO', errors: [], itemCount: 1 },
        { key: 'SOURCE', errors: sourceErrors, itemCount: d.source ? 1 : 0 },
        { key: 'HTTP_REQUESTS', errors: [], itemCount: d.requests.length },
        { key: 'OBJECTS', errors: objectErrors, itemCount: d.objects.length },
        { key: 'EVENTS', errors: [], itemCount: d.events.length },
        { key: 'RELATIONSHIPS', errors: [], itemCount: d.relationships.length },
        { key: 'CONFIGURATION', errors: [], itemCount: 0 },
      ],
    };
  };

  async function fetchImpl(url, init = {}) {
    const u = new URL(url);
    const method = init.method || 'GET';
    const path = u.pathname.replace(/^\/suite-api/, '');
    const headers = init.headers || {};
    const body = init.body ? JSON.parse(init.body) : undefined;
    state.calls.push(`${method} ${path}${u.search}`);

    if (path === '/api/auth/token/acquire') {
      return body?.password === 'VMware1!' ? json(200, { token: 'tok-1', validity: Date.now() + 3600000 }) : json(401, { message: 'bad creds' });
    }
    if (headers.Authorization !== 'vRealizeOpsToken tok-1') return json(401, { message: 'unauthorized' });
    if (path.startsWith('/internal/') && headers['X-Ops-API-use-unsupported'] !== 'true') return json(404, { message: 'not found' });

    if (path === '/api/collectors') return json(200, { collector: [{ id: '1', uuId: 'col-uuid-1', name: 'cp01', state: 'UP' }] });
    const action = path.match(/^\/api\/actions\/([^/]+)\/status$/);
    if (action) {
      const a = state.actions.get(action[1]);
      if (!a) return json(404, { message: 'no action' });
      a.polls += 1;
      return json(200, a.polls < 2 ? { id: action[1], status: 'IN_PROGRESS' } : { id: action[1], status: 'COMPLETED_SUCCESSFULLY', actionResult: b64(a.result) });
    }

    const m = path.match(/^\/internal\/mpbuilder\/(.*)$/);
    if (!m) return json(404, { message: 'unknown' });
    const rest = m[1];

    if (rest === 'testregex') {
      try { const r = new RegExp(body.regex); return json(200, { valid: true, output: (body.sample.match(r) || [])[1] ?? '', duration_ms: 1 }); }
      catch (e) { return json(200, { valid: false, error: e.message }); }
    }
    if (rest === 'existingobjecttypes') return json(200, [{ adapterKindKey: 'VMWARE', resourceKindKey: 'VirtualMachine' }, { adapterKindKey: 'VMWARE', resourceKindKey: 'HostSystem' }]);
    if (rest === 'existingobjecttypes/details') return json(200, { adapterType: u.searchParams.get('adapterKindKey'), objectType: u.searchParams.get('resourceKindKey'), metricSet: [] });

    if (rest === 'designs') {
      if (method === 'GET') return json(200, { designSummaries: [...state.designs.values()].map((d) => ({ ...d.info, designStatus: statusOf(d) })) });
      if (method === 'POST') {
        if (/[^A-Za-z0-9 .,()]/.test(body.description || '')) return json(400, { message: 'Invalid input format.', moreInformation: [{ name: 'errorMessage', value: 'The design description exceeds the limit of 5000 characters or contains illegal characters.' }] });
        const d = newDesign(body); state.designs.set(d.info.id, d); return json(201, { id: d.info.id });
      }
      if (method === 'DELETE') { u.searchParams.getAll('id').forEach((i) => state.designs.delete(i)); return json(200); }
    }
    if (rest === 'designs/import' && method === 'POST') {
      if (!Array.isArray(body?.events) || body.events.some((e) => !e.event)) return json(400, { message: 'Invalid input format.' });
      const dd = body.design.design || body.design;
      const d = newDesign(dd);
      d.source = { ...body.source.source, authentication: { ...body.source.source.authentication, credentials: body.source.source.authentication?.creds || [] }, testRequest: { ...body.source.source.testRequest, response: undefined } };
      for (const s of ['requests', 'objects', 'relationships', 'events']) d[s] = body[s].map((w) => Object.values(w)[0]);
      state.designs.set(d.info.id, d);
      return json(201, { id: d.info.id });
    }
    if (rest === 'designs/export') {
      const d = state.designs.get(u.searchParams.get('id'));
      if (!d) return json(404, { message: 'no design' });
      if (u.searchParams.get('userWillVerifySensitiveInfo') !== 'true') return json(400, { message: 'flag required' });
      if (!/VALID|VERIFIED/.test(statusOf(d).status)) return json(403, { message: 'This operation cannot be run on a design that is not valid.', apiErrorCode: 1518 });
      return json(200, {
        type: 'HTTP', design: { design: { name: d.info.name, type: 'HTTP', description: d.info.description, version: d.info.version } },
        source: { source: d.source, configuration: [] },
        requests: d.requests.map((request) => ({ request })), objects: d.objects.map((object) => ({ object })),
        relationships: d.relationships.map((relationship) => ({ relationship })), events: d.events.map((event) => ({ event })),
      });
    }

    const dm = rest.match(/^designs\/([^/]+)(?:\/(.*))?$/);
    if (!dm) return json(404, { message: 'unknown' });
    const d = state.designs.get(dm[1]);
    if (!d) return json(404, { message: 'no design' });
    const sub = dm[2] || '';

    if (sub === '') {
      if (method === 'GET') return json(200, { ...d.info, designStatus: statusOf(d) });
      if (method === 'PUT') { Object.assign(d.info, { name: body.name, description: body.description, version: body.version }); return json(200, d.info); }
      if (method === 'DELETE') return json(500, { message: 'NullPointerException' });
    }
    if (sub === 'status') return json(200, statusOf(d));
    if (sub === 'source') {
      if (method === 'GET') return d.source ? json(200, d.source) : json(422, { message: 'no source' });
      if (method === 'POST') {
        if (d.source) return json(400, { message: 'Source already exists' });
        if (body.type !== 'HTTP' || body.configuration?.type !== 'HTTP' || body.authentication?.type !== 'HTTP') return json(400, { message: 'Invalid input format.', moreInformation: [{ name: 'errorMessage', value: 'Unknown error when executing request' }] });
        d.source = { ...body, id: uuid() }; return json(201, { id: d.source.id });
      }
      if (method === 'PUT') { d.source = body; return json(200, { id: body.id }); }
    }
    if (sub === 'source/summary') return json(200, { hostname: 'target', path: d.source?.configuration?.baseApiPath });
    const sec = sub.match(/^(requests|objects|relationships|events)(?:\/(.+))?$/);
    if (sec) {
      const list = d[sec[1]];
      if (sec[2] === 'default') return json(200, { [sec[1].slice(0, -1)]: { id: null, name: '' } });
      if (sec[2]) return json(200, list.find((i) => (i.id || i.relationship?.id || i.event?.id) === sec[2]) || {});
      if (method === 'GET') return json(200, { summaries: list });
      if (method === 'POST') { const item = { ...body, id: uuid() }; list.push(item); return json(201, { id: item.id }); }
      if (method === 'PUT') { const i = list.findIndex((x) => x.id === body.id); if (i < 0) return json(404, { message: 'no item' }); list[i] = body; return json(200, { id: body.id }); }
      if (method === 'DELETE') { const ids = u.searchParams.getAll('id'); d[sec[1]] = list.filter((x) => !ids.includes(x.id)); return json(200); }
    }
    if (sub === 'jobs' && method === 'POST') {
      if (body.jobType === 'TEST_SOURCE') {
        if (body.source?.configuration?.collectorId !== 'col-uuid-1') return json(400, { message: 'No collector found with UUID null' });
        const pw = (body.source.authentication?.credentials || body.source.authentication?.creds || []).find((c) => c.label === 'password')?.value;
        if (pw !== 'target-secret') return json(200, { status: 'COMPLETED_SUCCESSFULLY', actionResult: b64({ responseCode: 401, errorMessage: 'Unauthorized' }) });
        const id = uuid();
        state.actions.set(id, { polls: 0, result: { responseCode: 200, body: '{"ok":true}', dataModelLists: [{ attributes: [{ key: 'ok' }] }] } });
        return json(202, { id, status: 'IN_PROGRESS' });
      }
      if (body.jobType === 'COLLECTION_PREVIEW') {
        if (!body.logLevel) return json(202, { id: uuid(), status: 'FAILED', errorMessage: "Unexpected value for 'logLevel' (was null)" });
        const id = uuid();
        state.previews.set(d.info.id, id);
        state.actions.set(id, { polls: 0, result: { objects: 1, metrics: 3 } });
        return json(202, { id, status: 'IN_PROGRESS', type: 'COLLECTION_PREVIEW' });
      }
      if (body.jobType === 'REQUEST') return json(201, { status: 'COMPLETED_SUCCESSFULLY', actionResult: b64({ responseCode: 200, body: '[]' }) });
    }
    if (sub === 'jobs/collectionpreview/latest') return json(200, { jobId: state.previews.get(d.info.id) });
    const vf = sub.match(/^verifyDesign\/(.+)$/);
    if (vf && method === 'PUT') {
      if (vf[1] !== state.previews.get(d.info.id)) return json(200, { verified: false, reason: 'unknown job' });
      if (statusOf(d).status === 'INVALID') return json(200, { verified: false, reason: 'design invalid' });
      d.verified = true;
      return json(200, { verified: true });
    }
    if (sub === 'install' && method === 'POST') {
      const id = uuid();
      state.deployments.set(id, { polls: 0, valid: /VALID|VERIFIED/.test(statusOf(d).status), d });
      return json(201, { type: 'DEPLOYMENT_STATUS', id, status: 'IN_PROGRESS', startTime: Date.now(), endTime: 0, result: {} });
    }
    const inst = sub.match(/^install\/(.+)$/);
    if (inst) {
      const dep = state.deployments.get(inst[1]);
      dep.polls += 1;
      if (dep.polls < 2) return json(200, { id: inst[1], status: 'IN_PROGRESS' });
      if (dep.valid) { dep.d.installStatus = 'INSTALLED'; dep.d.info.installed = true; }
      return json(200, { id: inst[1], status: 'COMPLETED' });
    }
    return json(404, { message: `unhandled ${method} ${path}` });
  }

  return { fetchImpl, state };
}

export const sampleEnvelope = () => ({
  design: { design: { name: 'Demo Backup', type: 'HTTP', description: 'Demo pack', version: '1.0.0' } },
  source: {
    source: {
      id: 'src-1',
      configuration: { baseApiPath: 'api', customConfigs: [] },
      authentication: {
        credentialType: 'CUSTOM',
        creds: [
          { id: 'c1', label: 'username', sensitive: false, editable: true, value: 'admin' },
          { id: 'c2', label: 'password', sensitive: true, editable: true, value: null },
        ],
      },
      globalHeaders: [{ key: 'Accept', value: 'application/json', type: 'REQUIRED' }],
      testRequest: { id: 't1', name: 'Test Connection', path: 'health', method: 'GET', body: '', headers: [], params: [] },
    },
    configuration: [],
  },
  requests: [{ request: { id: 'r1', name: 'jobs', path: 'jobs', method: 'GET', headers: [], params: [{ key: 'q', value: 'x', example: '' }] } }],
  objects: [{ object: { id: 'o1', isListObject: true, internalObjectInfo: { id: 'drop-me', label: 'Backup Job' }, metricSets: [{ objectBinding: null, metrics: [{ key: 'duration', timeseries: null }] }] } }],
  relationships: [],
  // Bare (unwrapped) event on purpose: the import sanitizer must wrap it.
  events: [{ id: 'e1', label: 'Job failed', regex: null, _renderer_note: 'x' }],
});
