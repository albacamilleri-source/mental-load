import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';

const migration = await readFile(new URL('../migrations/20261213073113_move_to_household.sql', import.meta.url), 'utf8');
async function setup() {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create table public.next_actions (id text primary key, text text not null, assigned text not null default 'alba',
      done boolean default false, overdue boolean default false, due_date text, sort_order integer default 0,
      created_at timestamptz default now(), context text default 'phone', notes text not null default '');
    alter table public.next_actions enable row level security;
    create policy "allow all" on public.next_actions for all using(true) with check(true);
    grant all on public.next_actions to anon,authenticated,service_role;
    create table public.history_items (text text);
  `);
  await db.exec(migration);
  const rpc = async (op, data = {}) => (await db.query('select public.household_store($1,$2::jsonb) as result', [op, JSON.stringify(data)])).rows[0].result;
  await rpc('connect', { subject: 'google-sub', email: 'owner@example.test', refresh_cipher: 'encrypted-only', token_hash: 'session' });
  await rpc('destination', { subject: 'google-sub', list_id: 'existing-household', pending: null });
  const insert = async (id = 'a', text = 'Water plants', due = '15/01/2027') => db.query('insert into public.next_actions(id,text,due_date,notes) values($1,$2,$3,$4)', [id, text, due, 'Kitchen']);
  const prepare = async (source_id = 'a') => rpc('prepare', { subject: 'google-sub', source_id, title: 'Water plants', notes: 'Kitchen', scheduledDate: '2027-01-15', scheduledTime: '09:30' });
  return { db, rpc, insert, prepare };
}

test('migration secures credentials, receipts, and RPC from browser roles', async () => {
  const { db } = await setup();
  try {
    for (const role of ['anon', 'authenticated']) {
      await db.exec(`set role ${role}`);
      await assert.rejects(db.query('select public.household_store($1,$2)', ['session', '{}']), /permission denied/);
      await assert.rejects(db.query('select * from household_private.connections'), /permission denied/);
      await assert.rejects(db.query('select * from household_private.transfers'), /permission denied/);
      await db.exec('reset role');
    }
    const rls = await db.query("select relrowsecurity from pg_class where relnamespace='household_private'::regnamespace and relkind='r'");
    assert.equal(rls.rows.length, 4); assert.ok(rls.rows.every(row => row.relrowsecurity));
    const definer = await db.query("select prosecdef from pg_proc where oid='public.household_store(text,jsonb)'::regprocedure");
    assert.equal(definer.rows[0].prosecdef, false);
  } finally { await db.close(); }
});

test('verified archive atomically removes active task without marking it completed and prevents recreation', async () => {
  const { db, rpc, insert, prepare } = await setup();
  try {
    await insert(); const t = await prepare(); const lease = randomUUID();
    assert.equal(t.args.scheduledTime, '09:30:00'); assert.equal(t.args.timeZone, 'Europe/Malta');
    await rpc('claim', { id: t.id, subject: 'google-sub', lease });
    await assert.rejects(rpc('finish', { id: t.id, subject: 'google-sub', lease, remote_id: 'remote' }), /not been verified/);
    assert.equal((await db.query('select done from public.next_actions')).rows[0].done, false);
    await rpc('checkpoint', { id: t.id, subject: 'google-sub', lease, patch: { state: 'created', remote_id: 'remote' } });
    await rpc('finish', { id: t.id, subject: 'google-sub', lease, remote_id: 'remote' });
    assert.equal((await db.query('select * from public.next_actions where done=false')).rows.length, 0);
    assert.equal((await db.query('select * from public.history_items')).rows.length, 0);
    const receipt = (await db.query('select * from household_private.transfers')).rows[0];
    assert.equal(receipt.state, 'transferred'); assert.equal(receipt.args, null); assert.equal(receipt.pending, null);
    assert.ok(receipt.payload_digest); assert.ok(receipt.transferred_at);
    await assert.rejects(insert('a', 'Changed source text', '2027-02-01'), /moved to Household/);
    await assert.rejects(insert('new-id', '  WATER   plants ', '2027-01-15'), /moved to Household/);
    await insert('different-day', 'Water plants', '2027-01-16');
    assert.equal((await prepare()).state, 'transferred');
    const active = await rpc('list', { subject: 'google-sub' }); assert.equal(active.length, 0);
  } finally { await db.close(); }
});

test('concurrent submissions receive one lease; uncertain retries cannot claim a fresh creation', async () => {
  const { db, rpc, insert, prepare } = await setup();
  try {
    await insert(); const first = await prepare(); const second = await prepare(); assert.equal(first.id, second.id);
    const lease = randomUUID(), nextLease = randomUUID();
    await rpc('claim', { id: first.id, subject: 'google-sub', lease });
    assert.deepEqual(await rpc('claim', { id: first.id, subject: 'google-sub', lease: nextLease }), { busy: true });
    await assert.rejects(db.query("update public.next_actions set done=true where id='a'"), /transfer in progress/);
    await assert.rejects(db.query("delete from public.next_actions where id='a'"), /transfer in progress/);
    await assert.rejects(insert('automation-retry', 'Water plants', '2027-01-15'), /transfer in progress/);
    await rpc('checkpoint', { id: first.id, subject: 'google-sub', lease, patch: { state: 'sending' } });
    await db.exec("update household_private.transfers set lease_until=now()-interval '1 second'");
    const retry = await rpc('claim', { id: first.id, subject: 'google-sub', lease: nextLease });
    assert.equal(retry.state, 'uncertain');
    await assert.rejects(rpc('checkpoint', { id: first.id, subject: 'google-sub', lease, patch: { state: 'ready' } }), /lease expired/);
    assert.equal((await db.query('select count(*)::int as n from public.next_actions')).rows[0].n, 1);
  } finally { await db.close(); }
});

test('source edits before claim must be reviewed again', async () => {
  const { db, rpc, insert, prepare } = await setup();
  try {
    await insert(); const t = await prepare();
    await db.exec("update public.next_actions set notes='Changed by another device' where id='a'");
    await assert.rejects(rpc('claim', { id: t.id, subject: 'google-sub', lease: randomUUID() }), /task changed/);
    await prepare();
    assert.equal((await rpc('claim', { id: t.id, subject: 'google-sub', lease: randomUUID() })).state, 'ready');
  } finally { await db.close(); }
});

test('a concurrent review cannot replace the payload between prepare and claim', async () => {
  const { db, rpc, insert, prepare } = await setup();
  try {
    await insert(); const first = await prepare();
    const changed = await rpc('prepare', { subject: 'google-sub', source_id: 'a', title: 'Edited on the tablet', notes: '', scheduledDate: '', scheduledTime: '' });
    await assert.rejects(rpc('claim', { id: first.id, subject: 'google-sub', lease: randomUUID(), expected_args: first.args }), /review changed/);
    assert.equal((await rpc('claim', { id: first.id, subject: 'google-sub', lease: randomUUID(), expected_args: changed.args })).state, 'ready');
  } finally { await db.close(); }
});

test('final database failure rolls back archive and keeps original for recovery', async () => {
  const { db, rpc, insert, prepare } = await setup();
  try {
    await insert(); const t = await prepare(), lease = randomUUID();
    await rpc('claim', { id: t.id, subject: 'google-sub', lease });
    await rpc('checkpoint', { id: t.id, subject: 'google-sub', lease, patch: { state: 'created', remote_id: 'remote' } });
    await db.exec("create function public.fail_delete() returns trigger language plpgsql as $$begin raise exception 'test storage failure'; end$$; create trigger fail_delete before delete on public.next_actions for each row execute function public.fail_delete()");
    await assert.rejects(rpc('finish', { id: t.id, subject: 'google-sub', lease, remote_id: 'remote' }), /test storage failure/);
    assert.equal((await db.query('select state from household_private.transfers')).rows[0].state, 'created');
    assert.equal((await db.query('select done from public.next_actions')).rows[0].done, false);
    await db.exec('drop trigger fail_delete on public.next_actions');
    await rpc('finish', { id: t.id, subject: 'google-sub', lease, remote_id: 'remote' });
    assert.equal((await db.query('select * from public.next_actions')).rows.length, 0);
  } finally { await db.close(); }
});

test('OAuth state is browser-bound and single-use; account subject cannot silently change', async () => {
  const { db, rpc } = await setup();
  try {
    await rpc('oauth_start', { state_hash: 'state', challenge: 'browser-hash', verifier_cipher: 'cipher' });
    await assert.rejects(rpc('oauth_consume', { state_hash: 'state', challenge: 'wrong-browser' }), /another browser/);
    assert.equal((await rpc('oauth_consume', { state_hash: 'state', challenge: 'browser-hash' })).verifier_cipher, 'cipher');
    await assert.rejects(rpc('oauth_consume', { state_hash: 'state', challenge: 'browser-hash' }), /expired/);
    await assert.rejects(rpc('connect', { subject: 'someone-else', email: 'owner@example.test', refresh_cipher: 'cipher', token_hash: 'other' }), /different Google account/);
    await rpc('logout', { token_hash: 'session' }); assert.equal(await rpc('session', { token_hash: 'session' }), null);
  } finally { await db.close(); }
});
