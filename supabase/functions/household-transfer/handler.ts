import { ApprovalRequired, approvalCards, callGoogle, Json, marker, runTransfer, SafeError, validateDraft } from './core.ts';

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, '0')).join('');
const hash = async (value: string) => hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
const random = () => [...crypto.getRandomValues(new Uint8Array(32))].map(x => x.toString(16).padStart(2, '0')).join('');
const base64url = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function createHandler(env: (key: string) => string | undefined, fetcher = fetch) {
  const origin = env('HOUSEHOLD_APP_ORIGIN') || 'https://mental-load.app';
  const redirect = `${origin}/?household_oauth=1`;
  const clientId = env('HOUSEHOLD_GOOGLE_CLIENT_ID');
  const clientSecret = env('HOUSEHOLD_GOOGLE_CLIENT_SECRET');
  const allowedEmail = env('HOUSEHOLD_GOOGLE_EMAIL')?.trim().toLowerCase();
  const keyText = env('HOUSEHOLD_TOKEN_KEY');
  const configured = !!(clientId && clientSecret && allowedEmail && keyText);
  const headers = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Cache-Control': 'no-store', Vary: 'Origin' };
  const json = (body: Json, status = 200) => Response.json(body, { status, headers });

  async function cipher(value: string, decrypt = false) {
    const bytes = Uint8Array.from(atob(keyText || ''), c => c.charCodeAt(0));
    if (bytes.length !== 32) throw new SafeError('Household encryption is not configured correctly.', 503);
    const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
    if (decrypt) {
      const packed = Uint8Array.from(atob(value), c => c.charCodeAt(0));
      return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: packed.slice(0, 12) }, key, packed.slice(12)));
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(value)));
    return btoa(String.fromCharCode(...iv, ...encrypted));
  }
  async function db(op: string, data: Json = {}): Promise<any> {
    const service = env('SUPABASE_SERVICE_ROLE_KEY') || env('SB_SERVICE_KEY');
    if (!service || !env('SUPABASE_URL')) throw new SafeError('Household server storage is not configured.', 503);
    const response = await fetcher(`${env('SUPABASE_URL')}/rest/v1/rpc/household_store`, {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { apikey: service, Authorization: `Bearer ${service}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_op: op, p_data: data }),
    });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      // Only deliberate migration messages are safe to show; SQL/token details are not.
      if (result.code === 'P0001') throw new SafeError(result.message, 409);
      throw new SafeError('Household storage is unavailable. Check the transfer again to confirm its status.', 503);
    }
    return await response.json();
  }
  async function tokenRequest(parameters: Json) {
    const response = await fetcher('https://oauth2.googleapis.com/token', {
      method: 'POST', signal: AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId!, client_secret: clientSecret!, ...parameters }),
    });
    const data = await response.json();
    if (!response.ok || !data.access_token) throw new SafeError('Google permission expired or was revoked. Connect Household again.', 401);
    if (!(String(data.scope || '').split(' ').includes('https://www.googleapis.com/auth/tasks'))) {
      throw new SafeError('Google Tasks permission was not granted. Connect Household again and allow task access.', 403);
    }
    return data;
  }
  async function destination(connection: Json, accessToken: string, choices?: Json) {
    if (connection.list_id) return { connected: true, email: connection.email, destination: 'Household' };
    try {
      if (connection.pending && !choices) return { connected: false, email: connection.email, approvals: approvalCards(connection.pending) };
      const lists = await callGoogle(accessToken, 'list_task_lists', { pageSize: 1000 }, connection.pending, choices, fetcher);
      const matches = (lists.taskLists || []).filter((list: Json) => list.title === 'Household');
      if (lists.hasMoreItems || matches.length !== 1 || !matches[0].id) {
        throw new SafeError(matches.length > 1 ? 'More than one Household list exists. Rename the extra list in Google Tasks, then retry.' :
          'The existing Household list could not be identified. Check the connected Google account and list name. No list was created.', 409);
      }
      await db('destination', { subject: connection.subject, list_id: matches[0].id, pending: null });
      return { connected: true, email: connection.email, destination: 'Household' };
    } catch (error) {
      if (!(error instanceof ApprovalRequired)) throw error;
      await db('destination', { subject: connection.subject, pending: error.pending });
      return { connected: false, email: connection.email, approvals: approvalCards(error.pending) };
    }
  }

  return async (request: Request): Promise<Response> => {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'POST') return json({ error: 'POST required.' }, 405);
    if (request.headers.get('origin') !== origin) return json({ error: 'Request origin is not allowed.' }, 403);
    try {
      const raw = await request.text();
      if (raw.length > 65536) return json({ error: 'Request is too large.' }, 413);
      let body: Json;
      try { body = JSON.parse(raw); } catch { return json({ error: 'Invalid request.' }, 400); }
      if (!configured) return json({ configured: false, error: 'Household needs its Google connection configured. See the setup instructions.' }, 503);
      if (body.action === 'start') {
        if (!/^[a-f0-9]{64}$/.test(body.challenge || '')) throw new SafeError('Invalid browser connection challenge.');
        const state = random(), verifier = random();
        await db('oauth_start', { state_hash: await hash(state), challenge: body.challenge, verifier_cipher: await cipher(verifier) });
        const params = new URLSearchParams({ client_id: clientId!, redirect_uri: redirect, response_type: 'code',
          scope: 'openid email https://www.googleapis.com/auth/tasks', access_type: 'offline', prompt: 'consent',
          state, code_challenge_method: 'S256', code_challenge: base64url(await crypto.subtle.digest('SHA-256', encoder.encode(verifier))),
          login_hint: allowedEmail! });
        return json({ url: `https://accounts.google.com/o/oauth2/v2/auth?${params}` });
      }
      if (body.action === 'complete') {
        if (!/^[a-f0-9]{64}$/.test(body.proof || '') || !/^[a-f0-9]{64}$/.test(body.state || '') || typeof body.code !== 'string') {
          throw new SafeError('Connection belongs to another browser or has expired. Connect Household again.');
        }
        const flow = await db('oauth_consume', { state_hash: await hash(body.state), challenge: await hash(body.proof) });
        const tokens = await tokenRequest({ code: body.code, grant_type: 'authorization_code', redirect_uri: redirect, code_verifier: await cipher(flow.verifier_cipher, true) });
        const profileResponse = await fetcher('https://openidconnect.googleapis.com/v1/userinfo', {
          headers: { Authorization: `Bearer ${tokens.access_token}` }, signal: AbortSignal.timeout(15000),
        });
        if (!profileResponse.ok) throw new SafeError('Google account identity could not be verified.', 401);
        const profile = await profileResponse.json();
        if (!profile.email_verified || !profile.sub || profile.email?.toLowerCase() !== allowedEmail) {
          throw new SafeError('This is not the Google account configured for Household. Connect with the correct account.', 403);
        }
        if (!tokens.refresh_token) throw new SafeError('Google did not grant offline access. Reconnect Household and approve access.', 401);
        const session = random();
        await db('connect', { subject: profile.sub, email: profile.email, refresh_cipher: await cipher(tokens.refresh_token), token_hash: await hash(session) });
        // Return our revocable app session only. Google tokens never enter the browser.
        return json({ session, email: profile.email });
      }
      const session = request.headers.get('authorization')?.replace(/^Bearer /, '') || '';
      if (!/^[a-f0-9]{64}$/.test(session)) return json({ configured: true, connected: false, error: 'Connect Household to continue.' }, 401);
      const token_hash = await hash(session);
      const connection = await db('session', { token_hash });
      if (!connection || connection.email.toLowerCase() !== allowedEmail) return json({ connected: false, error: 'Household connection expired. Connect again.' }, 401);
      if (body.action === 'logout') { await db('logout', { token_hash }); return json({ connected: false }); }
      if (body.action === 'status') {
        const transfers = (await db('list', { subject: connection.subject })).map((record: Json) => ({
          id: record.id, source_id: record.source_id, state: record.state, error: record.error,
          draft: { title: record.args.title, notes: record.args.description.slice(0, -marker(record.id).length).trimEnd(),
            scheduledDate: record.args.scheduledDate || '', scheduledTime: record.args.scheduledTime?.slice(0, 5) || '' },
          approvals: record.pending ? approvalCards(record.pending) : undefined,
        }));
        return json({ configured: true, connected: !!connection.list_id, email: connection.email,
          approvals: connection.pending ? approvalCards(connection.pending) : undefined, transfers });
      }
      // Refresh per operation; no browser storage or shared access-token cache.
      const tokens = await tokenRequest({ grant_type: 'refresh_token', refresh_token: await cipher(connection.refresh_cipher, true) });
      if (body.action === 'destination') return json(await destination(connection, tokens.access_token, body.choices));
      if (!['transfer', 'retry'].includes(body.action)) throw new SafeError('Unknown Household action.');
      if (!connection.list_id) throw new SafeError('Connect the existing Household list first.');
      let id = body.id;
      let expectedArgs;
      if (body.action === 'transfer') {
        if (typeof body.sourceId !== 'string' || body.sourceId.length > 500) throw new SafeError('Invalid task identifier.');
        const draft = validateDraft(body.draft || {});
        const prepared = await db('prepare', { subject: connection.subject, source_id: body.sourceId, ...draft });
        id = prepared.id;
        expectedArgs = prepared.args;
      }
      if (!/^[a-f0-9-]{36}$/.test(id || '')) throw new SafeError('Invalid transfer identifier.');
      const lease = crypto.randomUUID();
      const record = await db('claim', { id, subject: connection.subject, lease, expected_args: expectedArgs });
      if (record.busy) return json({ state: 'busy', id, error: 'This transfer is already running. Check again shortly.' }, 409);
      if (record.state === 'transferred') return json({ state: 'transferred', id });
      try {
        return json(await runTransfer(record, {
          checkpoint: (transferId, patch) => db('checkpoint', { id: transferId, subject: connection.subject, lease, patch }),
          finish: (transferId, remoteId) => db('finish', { id: transferId, remote_id: remoteId, subject: connection.subject, lease }),
        }, (name, args, pending, choices) => callGoogle(tokens.access_token, name, args, pending, choices, fetcher), body.choices));
      } finally { await db('release', { id, lease }); }
    } catch (error) {
      return json({ error: error instanceof SafeError ? error.message : 'Household is temporarily unavailable. Check any pending transfers to confirm their status before retrying.' },
        error instanceof SafeError ? error.status : 503);
    }
  };
}
