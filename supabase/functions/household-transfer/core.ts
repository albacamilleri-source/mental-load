export const ZONE = 'Europe/Malta';
export const MCP_URL = 'https://tasksmcp.googleapis.com/mcp/v1';
export const PROTOCOL = '2026-07-28';
export type Draft = { title: string; notes: string; scheduledDate: string; scheduledTime: string };
export type Json = Record<string, any>;

export class SafeError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}
export class GoogleError extends SafeError {
  constructor(message: string, public definite: boolean, status = 502) { super(message, status); }
}
export class ApprovalRequired extends Error {
  constructor(public pending: Json) { super('Google approval required'); }
}

export function validateDraft(input: Json): Draft {
  const title = String(input.title || '').trim();
  const notes = String(input.notes || '').trim();
  const scheduledDate = String(input.scheduledDate || '');
  const scheduledTime = String(input.scheduledTime || '');
  if (!title || title.length > 1024) throw new SafeError('Enter a title of 1–1024 characters.');
  if (notes.length > 8050) throw new SafeError('Notes must be 8050 characters or fewer.');
  const parsedDate = new Date(`${scheduledDate}T12:00:00Z`);
  if (scheduledDate && (!/^\d{4}-\d{2}-\d{2}$/.test(scheduledDate) || !Number.isFinite(parsedDate.getTime()) ||
    parsedDate.toISOString().slice(0, 10) !== scheduledDate)) {
    throw new SafeError('Choose a valid scheduled date.');
  }
  if (scheduledTime && (!scheduledDate || !/^([01]\d|2[0-3]):[0-5]\d$/.test(scheduledTime))) {
    throw new SafeError('A reminder time needs a date and a valid time.');
  }
  if (scheduledTime) {
    // Reject nonexistent and repeated wall times at the DST transition rather than
    // guessing which instant should trigger the tablet announcement.
    const target = `${scheduledDate}T${scheduledTime}`;
    const approximate = Date.parse(`${target}:00Z`);
    const formatter = new Intl.DateTimeFormat('sv-SE', {
      timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    let matches = 0;
    for (const offset of [60, 120]) {
      if (formatter.format(new Date(approximate - offset * 60000)).replace(' ', 'T') === target) matches++;
    }
    if (matches !== 1) throw new SafeError('That time is skipped or repeated when Malta changes its clocks. Choose another time.');
  }
  return { title, notes, scheduledDate, scheduledTime };
}

export const marker = (id: string) => `[Mental Load transfer: ${id}]`;
export function taskArguments(draft: Draft, listId: string, transferId: string): Json {
  return {
    taskListId: listId, title: draft.title,
    description: [draft.notes, marker(transferId)].filter(Boolean).join('\n\n'),
    ...(draft.scheduledDate ? { scheduledDate: draft.scheduledDate, timeZone: ZONE } : {}),
    ...(draft.scheduledTime ? { scheduledTime: `${draft.scheduledTime}:00` } : {}),
  };
}

export function approvalCards(pending: Json) {
  return Object.entries(pending.result.inputRequests || {}).map(([key, request]: [string, any]) => {
    if (request.method !== 'elicitation/create' || request.params?.mode !== 'form') {
      throw new SafeError('Google requested an unsupported approval form. Nothing has been moved.');
    }
    const fields = Object.entries(request.params.requestedSchema?.properties || {});
    if (fields.length !== 1) throw new SafeError('Google requested an unsupported approval form.');
    const [field, schema] = fields[0] as [string, any];
    const options = schema.enum?.map((value: string, i: number) => ({ value, label: schema.enumNames?.[i] || value })) ||
      schema.oneOf?.map((item: Json) => ({ value: item.const, label: item.title || item.const }));
    if (!options?.length) throw new SafeError('Google did not provide approval choices.');
    return { key, field, message: request.params.message, question: schema.title, options };
  });
}

export function approvalResponses(pending: Json, choices: Json) {
  const responses: Json = { ...pending.responses };
  for (const card of approvalCards(pending)) {
    const value = choices[card.key];
    if (value === null) responses[card.key] = { action: 'cancel' };
    else {
      if (!card.options.some((option: Json) => option.value === value)) throw new SafeError('Choose one of Google’s approval options.');
      responses[card.key] = { action: 'accept', content: { [card.field]: value } };
    }
  }
  return responses;
}

export function decodeRpc(text: string, contentType: string, id: string): Json {
  const messages = contentType.includes('text/event-stream')
    ? text.replace(/\r\n/g, '\n').split('\n\n').map(event => event.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')).filter(Boolean).map(data => JSON.parse(data))
    : [JSON.parse(text)];
  const response = messages.find(message => message.id === id);
  if (!response) throw new GoogleError('Google returned an incomplete response. Check the transfer again.', false);
  return response;
}

export function toolData(result: Json): Json {
  if (result.structuredContent) return result.structuredContent;
  const texts = (result.content || []).filter((item: Json) => item.type === 'text');
  for (const item of texts) {
    try { return JSON.parse(item.text); } catch { /* Not a structured result. */ }
  }
  throw new GoogleError('Google returned an unreadable result. Check the transfer again.', false);
}

export async function callGoogle(accessToken: string, name: string, args: Json, pending?: Json, choices?: Json, fetcher = fetch): Promise<Json> {
  const id = crypto.randomUUID();
  const responses = pending && choices ? approvalResponses(pending, choices) : undefined;
  const params: Json = {
    name, arguments: args,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': PROTOCOL,
      'io.modelcontextprotocol/clientInfo': { name: 'Mental Load', version: '1.0.0' },
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
    },
    ...(responses ? { requestState: pending?.result.requestState, inputResponses: responses } : {}),
  };
  let response: Response;
  try {
    response = await fetcher(MCP_URL, {
      method: 'POST', signal: AbortSignal.timeout(25000),
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': PROTOCOL,
        'Mcp-Method': 'tools/call', 'Mcp-Name': name, 'Accept-Language': 'en-GB' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params }),
    });
  } catch { throw new GoogleError('Google did not confirm the result. Check the transfer again; it will not be sent twice.', false); }
  if (!response.ok) {
    // Keep diagnostics free of Google tokens, task contents, and raw response bodies.
    const failure = await response.json().catch(() => ({}));
    const detail = failure.error || {};
    const message = String(detail.message || '');
    const knownFields = ['pageSize', 'page_size', 'protocolVersion', 'MCP-Protocol-Version', 'clientCapabilities', 'clientInfo', '_meta', 'arguments', 'jsonrpc'];
    console.error('Household Google HTTP error', JSON.stringify({
      status: response.status,
      rpcCode: Number.isInteger(detail.code) ? detail.code : undefined,
      code: /^[A-Z_]{1,60}$/.test(detail.status || '') ? detail.status : undefined,
      fields: knownFields.filter(field => message.includes(field) || JSON.stringify(detail.details || []).includes(field)),
    }));
    const definite = [400, 401, 403, 404, 429].includes(response.status);
    throw new GoogleError(response.status === 401 ? 'Google access expired. Reconnect Household and retry.' :
      response.status === 403 ? 'Google blocked access. Check Tasks MCP permissions and reconnect Household.' :
      response.status === 429 ? 'Google is busy. Wait a moment and retry.' : 'Google could not finish this request. Check the transfer again.', definite, response.status);
  }
  let rpc: Json;
  try { rpc = decodeRpc(await response.text(), response.headers.get('content-type') || '', id); }
  catch (error) { if (error instanceof GoogleError) throw error; throw new GoogleError('Google returned an incomplete response. Check the transfer again.', false); }
  if (rpc.error) throw new GoogleError('Google rejected the request. Check the integration configuration.', [-32601, -32602, -32021].includes(rpc.error.code));
  const result = rpc.result;
  if (result?.resultType === 'input_required') throw new ApprovalRequired({ name, args, result, responses });
  if (result?.isError) {
    const reasons = (result._meta?.['google.com/error']?.details || []).map((detail: Json) => detail.reason);
    const message = (result.content || []).map((item: Json) => item.text || '').join(' ');
    const denied = reasons.some((reason: string) => ['UserDeniedAction', 'AdminPolicyBlock'].includes(reason)) || /user declined|administrator has blocked|Action canceled/i.test(message);
    throw new GoogleError(denied ? 'Google approval was declined or blocked. The original task remains in Mental Load.' : 'Google reported an error. Check the transfer again.', denied);
  }
  return toolData(result || {});
}

export function verifyTask(task: Json, args: Json, transferId: string) {
  if (!task.id || task.taskListId !== args.taskListId || task.title !== args.title ||
      task.description !== args.description || !task.description.includes(marker(transferId)) ||
      (task.scheduledDate || '') !== (args.scheduledDate || '') ||
      (task.scheduledTime || '') !== (args.scheduledTime || '') ||
      (args.scheduledDate && task.timeZone !== ZONE) || task.deleted) {
    throw new SafeError('The Google task could not be verified against your choices. The original remains here; no duplicate will be created.', 409);
  }
}

export type Transfer = Json & { id: string; source_id: string; state: string; args: Json; remote_id?: string; pending?: Json };
export interface TransferStore {
  checkpoint(id: string, patch: Json): Promise<Transfer>;
  finish(id: string, remoteId: string): Promise<void>;
}

// Postgres JSONB reorders object keys. Approval bindings compare values, not the
// serialization order, including nested filters on paginated recovery requests.
function canonical(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

// Every caller must hold the durable database lease before entering this function.
// An uncertain creation is NEVER automatically retried, even after an empty search.
export async function runTransfer(initial: Transfer, store: TransferStore,
  call: (name: string, args: Json, pending?: Json, choices?: Json) => Promise<Json>, choices?: Json) {
  let transfer = initial;
  let creating = false;
  const checkpoint = async (patch: Json) => { transfer = await store.checkpoint(transfer.id, patch); };
  const invoke = async (name: string, args: Json) => {
    const saved = transfer.pending;
    if (saved && saved.name === name && canonical(saved.args) === canonical(args)) {
      if (!choices) throw new ApprovalRequired(saved);
      return await call(name, args, saved, choices);
    }
    return await call(name, args);
  };
  try {
    if (transfer.state === 'transferred') return { state: 'transferred', id: transfer.id };
    if (transfer.state === 'ready' || (transfer.state === 'approval' && transfer.pending?.name === 'create_task')) {
      if (transfer.pending && !choices) throw new ApprovalRequired(transfer.pending);
      await checkpoint({ state: 'sending' }); // Commit before any external write.
      creating = true;
      const task = await invoke('create_task', transfer.args);
      if (!task.id) throw new GoogleError('Google did not return a task identifier. Check the transfer again.', false);
      await checkpoint({ state: 'created', remote_id: task.id, pending: null });
      creating = false;
    }
    if (!transfer.remote_id) {
      const matches: Json[] = transfer.scan?.matches || [];
      let pageToken = transfer.scan?.pageToken || '';
      const seen = new Set<string>();
      do {
        const args: Json = { filter: { taskListId: transfer.args.taskListId, state: 'ALL', includeDeleted: true }, pageSize: 100, ...(pageToken ? { pageToken } : {}) };
        const page = await invoke('list_tasks', args);
        matches.push(...(page.tasks || []).filter((task: Json) => String(task.description || '').includes(marker(transfer.id))));
        pageToken = page.nextPageToken || '';
        if (pageToken && seen.has(pageToken)) throw new SafeError('Google repeated a result page. Check this transfer again.', 502);
        seen.add(pageToken);
        if (seen.size > 200) throw new SafeError('Too many task pages to verify safely. Contact support with the transfer ID.', 409);
        await checkpoint({ scan: pageToken ? { pageToken, matches } : null, pending: null });
      } while (pageToken);
      if (matches.length !== 1) throw new SafeError(matches.length ? 'More than one Google task matches this transfer. Review it before continuing.' :
        'The earlier request has no confirmed result yet. Check again later. The original is safe here and will not be sent again automatically.', 409);
      await checkpoint({ state: 'created', remote_id: matches[0].id, pending: null, scan: null });
    }
    const task = await invoke('get_task', { taskId: transfer.remote_id });
    verifyTask(task, transfer.args, transfer.id);
    await store.finish(transfer.id, task.id);
    return { state: 'transferred', id: transfer.id };
  } catch (error) {
    if (error instanceof ApprovalRequired) {
      await checkpoint({ state: 'approval', pending: error.pending, error: null });
      return { state: 'approval', id: transfer.id, approvals: approvalCards(error.pending) };
    }
    const message = error instanceof SafeError ? error.message : 'The transfer could not be saved. Check it again; your original task has been retained.';
    // Only a definitive rejection can make a create safe to try again.
    const state = creating ? (error instanceof GoogleError && error.definite ? 'ready' : 'uncertain') :
      transfer.remote_id ? 'created' : transfer.state === 'ready' ? 'ready' : 'uncertain';
    await checkpoint({ state, error: message, pending: null });
    return { state, id: transfer.id, error: message };
  }
}
