-- Active tasks remain in next_actions until a verified remote creation is archived.
-- The private receipt, not done=true, is the permanent transferred state.
create schema if not exists household_private;
revoke all on schema household_private from public, anon, authenticated;
grant usage on schema household_private to service_role;

create table household_private.connections (
  subject text primary key, email text not null, refresh_cipher text not null,
  list_id text, pending jsonb, updated_at timestamptz not null default now()
);
create table household_private.oauth_flows (
  state_hash text primary key, challenge text not null, verifier_cipher text not null,
  expires_at timestamptz not null default now() + interval '10 minutes'
);
create table household_private.sessions (
  token_hash text primary key, subject text not null references household_private.connections(subject),
  expires_at timestamptz not null default now() + interval '30 days'
);
create table household_private.transfers (
  id uuid primary key default gen_random_uuid(), source_id text not null unique,
  subject text not null references household_private.connections(subject),
  source_fingerprint text not null, source_signature text not null,
  state text not null check (state in ('ready','sending','uncertain','approval','created','transferred')),
  args jsonb, payload_digest text, remote_id text, pending jsonb, scan jsonb,
  lease uuid, lease_until timestamptz, error text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  transferred_at timestamptz,
  check (state <> 'transferred' or (remote_id is not null and args is null and transferred_at is not null))
);
create index household_transfer_fingerprint on household_private.transfers(source_fingerprint);
create unique index household_remote_identity on household_private.transfers(subject,remote_id) where remote_id is not null;
create index household_transfer_subject on household_private.transfers(subject, created_at);
create index household_session_expiry on household_private.sessions(expires_at);
alter table household_private.connections enable row level security;
alter table household_private.oauth_flows enable row level security;
alter table household_private.sessions enable row level security;
alter table household_private.transfers enable row level security;
revoke all on all tables in schema household_private from public, anon, authenticated;
grant all on all tables in schema household_private to service_role;

create function household_private.fingerprint(task_text text, due text) returns text
language sql immutable set search_path='' as $$
  select encode(sha256(convert_to(lower(regexp_replace(btrim(task_text), '\s+', ' ', 'g')) || E'\n' ||
    case when due ~ '^\d{2}/\d{2}/\d{4}$' then substr(due,7,4)||'-'||substr(due,4,2)||'-'||substr(due,1,2)
    else coalesce(due,'') end, 'UTF8')), 'hex');
$$;
revoke all on function household_private.fingerprint(text,text) from public;
grant execute on function household_private.fingerprint(text,text) to service_role;

-- A definer is necessary only here: legacy writers must see the private tombstone
-- without receiving any access to credentials or transfer payloads.
create function household_private.guard_next_action() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_op='INSERT' and exists (
    select 1 from household_private.transfers t where t.source_fingerprint=household_private.fingerprint(new.text,new.due_date)
      and (t.state in ('sending','uncertain','approval','created') or (t.state='ready' and t.lease_until>now()))
  ) then raise exception 'This task has a Household transfer in progress. Resolve that transfer first.' using errcode='P0001'; end if;
  if tg_op in ('UPDATE','DELETE') and exists (
    select 1 from household_private.transfers t where t.source_id=old.id
      and (t.state in ('sending','uncertain','approval','created') or (t.state='ready' and t.lease_until>now()))
  ) then raise exception 'This task has a Household transfer in progress. Resolve that transfer first.' using errcode='P0001'; end if;
  if tg_op in ('INSERT','UPDATE') and exists (
    select 1 from household_private.transfers t where t.state='transferred' and
      (t.source_id=new.id or t.source_fingerprint=household_private.fingerprint(new.text,new.due_date))
  ) then raise exception 'This task was moved to Household and cannot be recreated in Mental Load.' using errcode='P0001'; end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function household_private.guard_next_action() from public, anon, authenticated;
create trigger household_transfer_guard before insert or update or delete on public.next_actions
for each row execute function household_private.guard_next_action();

-- Only the server service role can call this RPC; no browser-shared password.
-- SECURITY INVOKER deliberately retains the caller's permissions.
create function public.household_store(p_op text, p_data jsonb default '{}'::jsonb) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare
  t household_private.transfers; c household_private.connections; f household_private.oauth_flows;
  a public.next_actions; v_subject text; v_id uuid; v_args jsonb; v_hash text;
begin
  if p_op='oauth_start' then
    delete from household_private.oauth_flows where expires_at < now();
    if (select count(*) from household_private.oauth_flows) >= 100 then raise exception 'Too many connection attempts. Try later.'; end if;
    insert into household_private.oauth_flows(state_hash,challenge,verifier_cipher)
      values(p_data->>'state_hash',p_data->>'challenge',p_data->>'verifier_cipher');
    return '{}'::jsonb;
  elsif p_op='oauth_consume' then
    delete from household_private.oauth_flows where state_hash=p_data->>'state_hash'
      and challenge=p_data->>'challenge' and expires_at>now() returning * into f;
    if not found then raise exception 'Connection expired or belongs to another browser. Connect Household again.'; end if;
    return to_jsonb(f);
  elsif p_op='connect' then
    -- One configured account only. Serialize first use to pin the immutable subject.
    perform pg_advisory_xact_lock(724731987);
    if exists(select 1 from household_private.connections where subject<>p_data->>'subject') then
      raise exception 'A different Google account is already connected.';
    end if;
    insert into household_private.connections(subject,email,refresh_cipher)
      values(p_data->>'subject',p_data->>'email',p_data->>'refresh_cipher')
      on conflict(subject) do update set refresh_cipher=excluded.refresh_cipher,email=excluded.email,updated_at=now();
    delete from household_private.sessions where expires_at<now();
    insert into household_private.sessions(token_hash,subject) values(p_data->>'token_hash',p_data->>'subject');
    return '{}'::jsonb;
  elsif p_op='session' then
    select subject into v_subject from household_private.sessions where token_hash=p_data->>'token_hash' and expires_at>now();
    if not found then return null; end if;
    select * into c from household_private.connections where subject=v_subject;
    return to_jsonb(c);
  elsif p_op='logout' then
    delete from household_private.sessions where token_hash=p_data->>'token_hash';
    return '{}'::jsonb;
  elsif p_op='destination' then
    update household_private.connections set list_id=coalesce(list_id,p_data->>'list_id'),pending=p_data->'pending',updated_at=now()
      where subject=p_data->>'subject' returning * into c;
    return to_jsonb(c);
  elsif p_op='list' then
    return coalesce((select jsonb_agg(to_jsonb(x)) from (
      select id,source_id,state,error,created_at,args,pending from household_private.transfers
      where subject=p_data->>'subject' and state<>'transferred' order by created_at
    ) x),'[]'::jsonb);
  elsif p_op='prepare' then
    -- Lock the source before the receipt so completion/edit and transfer serialize.
    select * into a from public.next_actions where id=p_data->>'source_id' for update;
    select * into t from household_private.transfers where source_id=p_data->>'source_id' for update;
    if t.id is not null and t.subject<>p_data->>'subject' then raise exception 'Wrong connected account.'; end if;
    if t.id is not null and t.state<>'ready' then return to_jsonb(t); end if;
    if a.id is null or a.done is true then raise exception 'Task is no longer active. Refresh Next Actions.'; end if;
    if t.lease_until>now() then raise exception 'This transfer is already running.'; end if;
    select * into c from household_private.connections where subject=p_data->>'subject';
    if c.list_id is null then raise exception 'Connect the existing Household list first.'; end if;
    v_id := coalesce(t.id,gen_random_uuid());
    v_args := jsonb_build_object('taskListId',c.list_id,'title',p_data->>'title','description',
      case when coalesce(p_data->>'notes','')='' then '' else (p_data->>'notes')||E'\n\n' end || '[Mental Load transfer: '||v_id||']');
    if coalesce(p_data->>'scheduledDate','')<>'' then
      v_args:=v_args||jsonb_build_object('scheduledDate',p_data->>'scheduledDate','timeZone','Europe/Malta');
    end if;
    if coalesce(p_data->>'scheduledTime','')<>'' then v_args:=v_args||jsonb_build_object('scheduledTime',(p_data->>'scheduledTime')||':00'); end if;
    v_hash:=encode(sha256(convert_to(to_jsonb(a)::text,'UTF8')),'hex');
    insert into household_private.transfers(id,source_id,subject,source_fingerprint,source_signature,state,args)
      values(v_id,a.id,c.subject,household_private.fingerprint(a.text,a.due_date),v_hash,'ready',v_args)
      on conflict(source_id) do update set args=excluded.args,source_signature=excluded.source_signature,
        source_fingerprint=excluded.source_fingerprint,error=null,pending=null,scan=null,updated_at=now()
      returning * into t;
    return to_jsonb(t);
  elsif p_op='claim' then
    select * into a from public.next_actions where id=(select source_id from household_private.transfers where id=(p_data->>'id')::uuid) for update;
    select * into t from household_private.transfers where id=(p_data->>'id')::uuid and subject=p_data->>'subject' for update;
    if not found then raise exception 'Transfer not found.'; end if;
    if t.state='transferred' then return to_jsonb(t); end if;
    if t.lease_until>now() then return jsonb_build_object('busy',true); end if;
    if t.state='ready' and p_data ? 'expected_args' and t.args is distinct from p_data->'expected_args' then
      raise exception 'The transfer review changed on another device. Close and review the task again.';
    end if;
    if t.state='ready' and (a.id is null or a.done is true or encode(sha256(convert_to(to_jsonb(a)::text,'UTF8')),'hex')<>t.source_signature) then
      raise exception 'The task changed. Close this review and open it again before moving.';
    end if;
    update household_private.transfers set lease=(p_data->>'lease')::uuid,lease_until=now()+interval '2 minutes',
      state=case when state='sending' then 'uncertain' else state end,updated_at=now()
      where id=t.id returning * into t;
    return to_jsonb(t);
  elsif p_op='checkpoint' then
    update household_private.transfers set
      state=coalesce(p_data->'patch'->>'state',state),
      remote_id=coalesce(p_data->'patch'->>'remote_id',remote_id),
      pending=case when p_data->'patch' ? 'pending' then nullif(p_data->'patch'->'pending','null'::jsonb) else pending end,
      scan=case when p_data->'patch' ? 'scan' then nullif(p_data->'patch'->'scan','null'::jsonb) else scan end,
      error=case when p_data->'patch' ? 'error' then p_data->'patch'->>'error' else error end,
      lease_until=now()+interval '2 minutes',updated_at=now()
      where id=(p_data->>'id')::uuid and lease=(p_data->>'lease')::uuid and subject=p_data->>'subject'
      returning * into t;
    if not found then raise exception 'Transfer lease expired. Check the transfer again.'; end if;
    return to_jsonb(t);
  elsif p_op='release' then
    update household_private.transfers set lease=null,lease_until=null
      where id=(p_data->>'id')::uuid and lease=(p_data->>'lease')::uuid;
    return '{}'::jsonb;
  elsif p_op='finish' then
    select * into t from household_private.transfers where id=(p_data->>'id')::uuid and subject=p_data->>'subject';
    if t.state='transferred' then return '{}'::jsonb; end if;
    -- Same lock order as prepare, including the final signature check.
    select * into a from public.next_actions where id=t.source_id for update;
    select * into t from household_private.transfers where id=t.id for update;
    if t.lease is distinct from (p_data->>'lease')::uuid or t.state<>'created' or t.remote_id<>p_data->>'remote_id' then
      raise exception 'Transfer has not been verified.';
    end if;
    if a.id is null or encode(sha256(convert_to(to_jsonb(a)::text,'UTF8')),'hex')<>t.source_signature then
      raise exception 'The source task changed. It remains in Mental Load for review.';
    end if;
    update household_private.transfers set state='transferred',payload_digest=encode(sha256(convert_to(args::text,'UTF8')),'hex'),
      args=null,pending=null,scan=null,error=null,lease=null,lease_until=null,transferred_at=now(),updated_at=now() where id=t.id;
    delete from public.next_actions where id=t.source_id;
    return '{}'::jsonb;
  end if;
  raise exception 'Unknown Household operation.';
end;
$$;
revoke all on function public.household_store(text,jsonb) from public, anon, authenticated;
grant execute on function public.household_store(text,jsonb) to service_role;
notify pgrst, 'reload schema';
