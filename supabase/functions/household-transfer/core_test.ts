import assert from 'node:assert/strict';
import { ApprovalRequired, approvalCards, approvalResponses, callGoogle, decodeRpc, GoogleError, Json, marker, runTransfer, taskArguments, Transfer, validateDraft, verifyTask } from './core.ts';

const draft = { title: 'Water the plants', notes: 'Kitchen windowsill', scheduledDate: '', scheduledTime: '' };
const approval = (name = 'create_task', args: Json = {}) => ({ name, args, result: {
  resultType: 'input_required', requestState: 'opaque-bound-state', inputRequests: { approval_choice: {
    method: 'elicitation/create', params: { mode: 'form', message: '**Water the plants**', requestedSchema: {
      properties: { approval_choice: { title: 'Allow Mental Load?', enum: ['ALLOW_ONCE', 'DENY_ONCE'], enumNames: ['Allow once', 'Do not allow'] } },
    } },
  } },
} });
function fixture() {
  let record: Transfer = { id: 'receipt-1', source_id: 'source-1', state: 'ready', args: taskArguments(draft, 'household-list', 'receipt-1') };
  let original = true;
  const remote: Json[] = [];
  let creates = 0;
  const store = {
    checkpoint: async (_id: string, patch: Json) => { record = { ...record, ...patch }; return record; },
    finish: async (_id: string, remoteId: string) => { assert.equal(remoteId, remote[0].id); original = false; record.state = 'transferred'; },
  };
  const call = async (name: string, args: Json) => {
    if (name === 'create_task') { creates++; const task = { ...args, id: 'google-1' }; remote.push(task); return task; }
    if (name === 'list_tasks') return { tasks: remote };
    if (name === 'get_task') return remote.find(t => t.id === args.taskId)!;
    throw new Error('Unexpected tool');
  };
  return { store, call, remote, get record() { return record; }, get original() { return original; }, get creates() { return creates; } };
}

Deno.test('unscheduled, date-only and exact-time drafts preserve user intent and Malta timezone', () => {
  assert.deepEqual(validateDraft(draft), draft);
  assert.equal(taskArguments(draft, 'list', 'id').scheduledDate, undefined);
  for (const date of ['2027-01-15', '2027-07-15']) {
    const timed = validateDraft({ ...draft, scheduledDate: date, scheduledTime: '09:30' });
    assert.deepEqual(taskArguments(timed, 'list', 'id'), { taskListId: 'list', title: draft.title,
      description: `${draft.notes}\n\n${marker('id')}`, scheduledDate: date, scheduledTime: '09:30:00', timeZone: 'Europe/Malta' });
  }
  const dated = taskArguments(validateDraft({ ...draft, scheduledDate: '2027-01-15' }), 'list', 'id');
  assert.equal(dated.scheduledTime, undefined);
  assert.throws(() => validateDraft({ ...draft, scheduledTime: '10:00' }), /needs a date/);
  assert.throws(() => validateDraft({ ...draft, scheduledDate: '2027-02-31' }), /valid scheduled date/);
  assert.throws(() => validateDraft({ ...draft, scheduledDate: '2027-99-31' }), /valid scheduled date/);
  for (const date of ['2027-03-28', '2027-10-31']) assert.throws(() => validateDraft({ ...draft, scheduledDate: date, scheduledTime: '02:30' }), /clocks/);
});

Deno.test('successful transfer verifies the correct list and exact schedule before removing original', async () => {
  for (const schedule of [{}, { scheduledDate: '2027-01-15' }, { scheduledDate: '2027-07-15', scheduledTime: '09:30' }]) {
    const f = fixture(); f.record.args = taskArguments(validateDraft({ ...draft, ...schedule }), 'household-list', 'receipt-1');
    assert.equal((await runTransfer(f.record, f.store, f.call)).state, 'transferred');
    assert.equal(f.original, false); assert.equal(f.creates, 1);
  }
});

Deno.test('wrong list or lost exact reminder time leaves original intact', async () => {
  for (const patch of [{ taskListId: 'other' }, { scheduledTime: '' }, { timeZone: 'UTC' }]) {
    const f = fixture(); f.record.args = taskArguments({ ...draft, scheduledDate: '2027-01-15', scheduledTime: '09:30' }, 'household-list', 'receipt-1');
    const result = await runTransfer(f.record, f.store, async (name, args) => ({ ...await f.call(name, args), ...(name === 'get_task' ? patch : {}) }));
    assert.equal(result.state, 'created'); assert.equal(f.original, true); assert.equal(f.creates, 1);
  }
});

Deno.test('lost create response reconciles an already completed task without a second create', async () => {
  const f = fixture();
  const result = await runTransfer(f.record, f.store, async (name, args) => {
    const value = await f.call(name, args);
    if (name === 'create_task') throw new GoogleError('Connection lost', false);
    return value;
  });
  assert.equal(result.state, 'uncertain'); assert.equal(f.original, true);
  f.remote[0].completed = true;
  const recovered = await runTransfer(f.record, f.store, f.call);
  assert.equal(recovered.state, 'transferred'); assert.equal(f.creates, 1); assert.equal(f.original, false);
});

Deno.test('ambiguous no-match result does not authorize another creation', async () => {
  const f = fixture();
  await runTransfer(f.record, f.store, async () => { throw new GoogleError('Timeout', false); });
  for (let i = 0; i < 3; i++) {
    assert.equal((await runTransfer(f.record, f.store, f.call)).state, 'uncertain');
    assert.equal(f.creates, 0); assert.equal(f.original, true);
  }
});

Deno.test('external success followed by receipt or final database failure is recoverable', async () => {
  for (const operation of ['checkpoint', 'finish']) {
    const f = fixture(); let fail = true;
    const store = { ...f.store,
      checkpoint: async (id: string, patch: Json) => {
        if (operation === 'checkpoint' && patch.state === 'created' && fail) { fail = false; throw new Error('DB offline'); }
        return f.store.checkpoint(id, patch);
      },
      finish: async (id: string, remoteId: string) => {
        if (operation === 'finish' && fail) { fail = false; throw new Error('DB offline'); }
        return f.store.finish(id, remoteId);
      },
    };
    await runTransfer(f.record, store, f.call);
    assert.equal(f.original, true);
    assert.equal((await runTransfer(f.record, store, f.call)).state, 'transferred');
    assert.equal(f.creates, 1);
  }
});

Deno.test('bulk-independent failures leave only failed originals and preserve successes', async () => {
  const fixtures = [fixture(), fixture(), fixture()];
  for (const [i, f] of fixtures.entries()) await runTransfer(f.record, f.store, i === 1 ? async () => { throw new GoogleError('Permission revoked', true); } : f.call);
  assert.deepEqual(fixtures.map(f => f.original), [false, true, false]);
  assert.deepEqual(fixtures.map(f => f.creates), [1, 0, 1]);
});

Deno.test('approval pauses durably and never assumes user consent', async () => {
  const f = fixture();
  const pending = approval('create_task', f.record.args);
  let calls = 0;
  const call = async (name: string, args: Json, saved?: Json, choices?: Json) => {
    calls++;
    if (name === 'create_task' && !choices) throw new ApprovalRequired(pending);
    if (choices) { assert.deepEqual(saved, pending); assert.equal(choices.approval_choice, 'ALLOW_ONCE'); }
    return f.call(name, args);
  };
  const result = await runTransfer(f.record, f.store, call);
  assert.equal(result.state, 'approval'); assert.equal(f.creates, 0); assert.equal(f.original, true);
  await runTransfer(f.record, f.store, call); assert.equal(calls, 1);
  assert.equal((await runTransfer(f.record, f.store, call, { approval_choice: 'ALLOW_ONCE' })).state, 'transferred');
});

Deno.test('stateless JSON/SSE transport preserves approval binding and dynamic options', async () => {
  const requests: Json[] = [];
  const fetcher = async (_url: any, init: any) => {
    const request = JSON.parse(init.body); requests.push(request);
    assert.equal(init.headers['MCP-Protocol-Version'], '2026-07-28');
    assert.equal(init.headers['Mcp-Method'], request.method);
    assert.equal(init.headers['Mcp-Name'], request.params.name);
    const result = requests.length === 1 ? approval('create_task', draft).result : { resultType: 'complete', structuredContent: { id: 'new-id' } };
    return new Response(`event: message\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\r\n\r\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  };
  let pending: Json;
  try { await callGoogle('secret', 'create_task', draft, undefined, undefined, fetcher); assert.fail(); }
  catch (error) { assert.ok(error instanceof ApprovalRequired); pending = error.pending; }
  const result = await callGoogle('secret', 'create_task', draft, pending!, { approval_choice: 'ALLOW_ONCE' }, fetcher);
  assert.equal(result.id, 'new-id');
  assert.deepEqual(requests[0].params.arguments, requests[1].params.arguments);
  assert.equal(requests[1].params.requestState, 'opaque-bound-state');
  assert.equal(requests[1].params.inputResponses.approval_choice.content.approval_choice, 'ALLOW_ONCE');
  assert.equal(approvalCards(pending!)[0].options[1].label, 'Do not allow');
  assert.throws(() => approvalResponses(pending!, { approval_choice: 'ALLOW_TOOL_ALWAYS' }), /approval options/);
  assert.deepEqual(approvalResponses(pending!, { approval_choice: null }).approval_choice, { action: 'cancel' });
  assert.deepEqual(decodeRpc('{"id":"a","result":{}}', 'application/json', 'a').result, {});
});

Deno.test('HTTP diagnostics identify rejected fields without logging credentials or task content', async () => {
  const logged: unknown[][] = [];
  const original = console.error;
  console.error = (...values: unknown[]) => { logged.push(values); };
  try {
    await assert.rejects(() => callGoogle('secret-access-token', 'list_task_lists', {}, undefined, undefined,
      async () => Response.json({ error: { status: 'INVALID_ARGUMENT', message: 'pageSize exceeds limit; secret-access-token; private task title', details: [] } }, { status: 400 })),
      (error: unknown) => error instanceof GoogleError && error.status === 400 && error.definite);
    assert.deepEqual(JSON.parse(String(logged[0][1])), { status: 400, code: 'INVALID_ARGUMENT', fields: ['pageSize'] });
    assert.ok(!JSON.stringify(logged).includes('secret-access-token'));
    assert.ok(!JSON.stringify(logged).includes('private task title'));
  } finally { console.error = original; }
});

Deno.test('reconciliation follows all pages, includes deleted/completed, and rejects duplicate markers', async () => {
  const f = fixture(); f.record.state = 'uncertain';
  const task = { ...f.record.args, id: 'google-1' }; f.remote.push(task);
  const calls: Json[] = [];
  const result = await runTransfer(f.record, f.store, async (name, args) => {
    if (name !== 'list_tasks') return f.call(name, args);
    calls.push(args);
    return args.pageToken ? { tasks: [task] } : { tasks: [], nextPageToken: 'next' };
  });
  assert.equal(result.state, 'transferred'); assert.equal(f.creates, 0);
  assert.equal(calls[0].filter.state, 'ALL'); assert.equal(calls[0].filter.includeDeleted, true); assert.equal(calls[1].pageToken, 'next');
  assert.throws(() => verifyTask({ ...task, deleted: true }, f.record.args, f.record.id), /could not be verified/);
});

Deno.test('a later recovery page resumes its approval after JSONB reorders arguments', async () => {
  const f = fixture(); f.record.state = 'uncertain';
  const task = { ...f.record.args, id: 'google-1' }; f.remote.push(task);
  let firstPageCalls = 0;
  const call = async (name: string, args: Json, saved?: Json, choices?: Json) => {
    if (name !== 'list_tasks') return f.call(name, args);
    if (!args.pageToken) { firstPageCalls++; return { tasks: [task], nextPageToken: 'next' }; }
    if (!choices) throw new ApprovalRequired(approval(name, { pageToken: 'next', pageSize: 100,
      filter: { includeDeleted: true, state: 'ALL', taskListId: 'household-list' } }));
    assert.ok(saved); assert.equal(choices.approval_choice, 'ALLOW_ONCE');
    return { tasks: [] };
  };
  assert.equal((await runTransfer(f.record, f.store, call)).state, 'approval');
  assert.equal(f.record.scan.pageToken, 'next');
  assert.equal((await runTransfer(f.record, f.store, call, { approval_choice: 'ALLOW_ONCE' })).state, 'transferred');
  assert.equal(firstPageCalls, 1); assert.equal(f.creates, 0); assert.equal(f.original, false);
});

Deno.test('a localized Google denial is definitive and does not leave a task locked as uncertain', async () => {
  const f = fixture();
  const fetcher = async (_url: any, init: any) => Response.json({ jsonrpc: '2.0', id: JSON.parse(init.body).id,
    result: { resultType: 'complete', isError: true, content: [{ type: 'text', text: 'Richiesta rifiutata.' }],
      _meta: { 'google.com/error': { details: [{ reason: 'UserDeniedAction' }] } } } });
  const result = await runTransfer(f.record, f.store, (name, args) => callGoogle('secret', name, args, undefined, undefined, fetcher));
  assert.equal(result.state, 'ready'); assert.equal(f.original, true); assert.equal(f.creates, 0);
});
