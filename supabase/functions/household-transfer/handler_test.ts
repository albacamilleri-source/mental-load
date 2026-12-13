import assert from 'node:assert/strict';
import { createHandler } from './handler.ts';
import { taskArguments, validateDraft, Json } from './core.ts';

const origin = 'https://mental-load.app';
const digest = async (value: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))].map(x => x.toString(16).padStart(2, '0')).join('');
function fixture(profile: Json = { sub: 'account-1', email: 'owner@example.test', email_verified: true }) {
  const environment: Json = { HOUSEHOLD_GOOGLE_CLIENT_ID: 'client', HOUSEHOLD_GOOGLE_CLIENT_SECRET: 'client-secret', HOUSEHOLD_GOOGLE_EMAIL: 'owner@example.test',
    HOUSEHOLD_TOKEN_KEY: btoa('k'.repeat(32)), SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'service-secret' };
  let flow: Json, connection: Json, tokenHash: string, record: Json, remote: Json;
  const operations: Json[] = [], tools: Json[] = [];
  let archived = false, revoked = false, interruptCreate = false;
  const fetcher = async (url: any, init: any) => {
    if (url.endsWith('/rpc/household_store')) {
      const { p_op: op, p_data: data } = JSON.parse(init.body); operations.push({ op, data });
      let result: any = {};
      if (op === 'oauth_start') flow = data;
      if (op === 'oauth_consume') { assert.equal(data.challenge, flow.challenge); assert.equal(data.state_hash, flow.state_hash); result = flow; }
      if (op === 'connect') { connection = data; tokenHash = data.token_hash; }
      if (op === 'session') result = data.token_hash === tokenHash ? connection : null;
      if (op === 'destination') { connection = { ...connection, ...data }; result = connection; }
      if (op === 'list') result = record && !archived ? [record] : [];
      if (op === 'prepare') { const id = crypto.randomUUID(); record = { id, source_id: data.source_id, subject: data.subject, state: 'ready', args: taskArguments(validateDraft(data), connection.list_id, id) }; result = record; }
      if (op === 'claim') result = record;
      if (op === 'checkpoint') { record = { ...record, ...data.patch }; result = record; }
      if (op === 'finish') archived = true;
      return Response.json(result);
    }
    if (url === 'https://oauth2.googleapis.com/token') {
      const body = new URLSearchParams(init.body);
      assert.equal(body.get('client_secret'), 'client-secret');
      if (body.get('grant_type') === 'authorization_code') assert.ok(body.get('code_verifier'));
      if (revoked) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({ access_token: 'google-access-secret', refresh_token: 'google-refresh-secret', scope: 'openid email https://www.googleapis.com/auth/tasks' });
    }
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') return Response.json(profile);
    if (url === 'https://tasksmcp.googleapis.com/mcp/v1') {
      const body = JSON.parse(init.body); tools.push(body.params);
      let data: Json = {};
      if (body.params.name === 'list_task_lists') data = { taskLists: [{ id: 'existing-household', title: 'Household' }, { id: 'personal', title: 'Personal' }] };
      if (body.params.name === 'create_task') {
        remote = { ...body.params.arguments, id: 'google-task' }; data = remote;
        if (interruptCreate) throw new Error('Simulated lost Google response');
      }
      if (body.params.name === 'list_tasks') data = { tasks: remote ? [remote] : [] };
      if (body.params.name === 'get_task') data = remote;
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { resultType: 'complete', structuredContent: data } });
    }
    throw new Error('Unexpected external request');
  };
  const handler = createHandler(key => environment[key], fetcher);
  const request = (body: Json, session = '', requestOrigin = origin) => handler(new Request('https://example.supabase.co/functions/v1/household-transfer', {
    method: 'POST', headers: { origin: requestOrigin, 'Content-Type': 'application/json', ...(session ? { Authorization: `Bearer ${session}` } : {}) }, body: JSON.stringify(body),
  }));
  async function connect() {
    const proof = 'a'.repeat(64);
    const start = await (await request({ action: 'start', challenge: await digest(proof) })).json();
    const auth = new URL(start.url);
    const result = await request({ action: 'complete', proof, state: auth.searchParams.get('state'), code: 'code' });
    return { result, auth };
  }
  return { request, connect, operations, tools, get archived() { return archived; }, revoke() { revoked = true; }, interrupt() { interruptCreate = true; } };
}

Deno.test('OAuth pins the authorized account, encrypts refresh tokens, and returns only a revocable app session', async () => {
  const f = fixture(); const { result, auth } = await f.connect();
  assert.equal(result.status, 200);
  const data = await result.json(); assert.match(data.session, /^[a-f0-9]{64}$/);
  assert.equal(auth.searchParams.get('redirect_uri'), `${origin}/?household_oauth=1`);
  assert.equal(auth.searchParams.get('access_type'), 'offline'); assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(auth.searchParams.get('scope'), 'openid email https://www.googleapis.com/auth/tasks');
  assert.equal(JSON.stringify(data).includes('google-'), false);
  const stored = f.operations.find(op => op.op === 'connect')!.data;
  assert.notEqual(stored.refresh_cipher, 'google-refresh-secret'); assert.ok(!JSON.stringify(stored).includes('google-refresh-secret'));
  assert.equal(stored.token_hash, await digest(data.session));
  const destination = await (await f.request({ action: 'destination' }, data.session)).json();
  assert.equal(destination.connected, true);
  const moved = await (await f.request({ action: 'transfer', sourceId: 'original', draft: { title: 'Water plants', notes: '', scheduledDate: '2027-07-15', scheduledTime: '10:15' } }, data.session)).json();
  assert.equal(moved.state, 'transferred'); assert.equal(f.archived, true);
  const created = f.tools.find(tool => tool.name === 'create_task')!.arguments;
  assert.equal(created.taskListId, 'existing-household'); assert.equal(created.scheduledTime, '10:15:00'); assert.equal(created.timeZone, 'Europe/Malta');
});

Deno.test('wrong Google account and unverified email never receive a session', async () => {
  for (const profile of [{ sub: 'wrong', email: 'other@example.test', email_verified: true }, { sub: 'account-1', email: 'owner@example.test', email_verified: false }]) {
    const f = fixture(profile); assert.equal((await f.connect()).result.status, 403);
    assert.ok(!f.operations.some(op => op.op === 'connect'));
  }
});

Deno.test('anonymous, cross-origin and revoked access cannot transfer tasks', async () => {
  const f = fixture();
  assert.equal((await f.request({ action: 'transfer' })).status, 401);
  assert.equal((await f.request({ action: 'start' }, '', 'https://other.example')).status, 403);
  const { session } = await (await f.connect()).result.json();
  f.revoke();
  const denied = await f.request({ action: 'destination' }, session);
  assert.equal(denied.status, 401); assert.equal(f.tools.length, 0); assert.equal(f.archived, false);
});

Deno.test('status restores edited review fields and an interrupted request reconciles without a duplicate', async () => {
  const f = fixture(); const { session } = await (await f.connect()).result.json();
  await f.request({ action: 'destination' }, session); f.interrupt();
  const draft = { title: 'Edited title', notes: 'Edited notes', scheduledDate: '2027-01-15', scheduledTime: '08:45' };
  const interrupted = await (await f.request({ action: 'transfer', sourceId: 'original', draft }, session)).json();
  assert.equal(interrupted.state, 'uncertain'); assert.equal(f.archived, false);
  const status = await (await f.request({ action: 'status' }, session)).json();
  assert.deepEqual(status.transfers[0].draft, draft);
  assert.equal(status.transfers[0].args, undefined); assert.equal(status.transfers[0].pending, undefined);
  const recovered = await (await f.request({ action: 'retry', id: interrupted.id }, session)).json();
  assert.equal(recovered.state, 'transferred'); assert.equal(f.archived, true);
  assert.equal(f.tools.filter(tool => tool.name === 'create_task').length, 1);
});
