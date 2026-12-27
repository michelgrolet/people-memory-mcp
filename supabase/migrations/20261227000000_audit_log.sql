-- An audit log: who wrote what, and when.
--
-- Several writers share this graph (the MCP server, imports, the dashboard, a psql session), and a
-- wrong value says nothing about which one put it there. One trigger per table records every insert,
-- update, delete and truncate with the row before and after. The log starts when this migration runs.
--
-- The source of a write is, in order: `set local pmm.source = '...'`; an application_name of the form
-- `pmm:<source>`; the MCP server's own application_name; a PostgREST connection, reported as
-- `dashboard`; otherwise `unknown`, with the role and address kept beside it.

create table if not exists audit_log (
  id               bigint generated always as identity primary key,
  at               timestamptz not null default now(),
  table_name       text        not null,
  op               text        not null check (op in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')),
  row_key          text,
  person_ids       bigint[]    not null default '{}',
  subject          text,
  source           text        not null,
  actor            text,
  db_role          text        not null default session_user,
  app_name         text,
  client_addr      text,
  txid             bigint      not null default txid_current(),
  old_data         jsonb,
  new_data         jsonb,
  changed          jsonb
);

create index if not exists audit_log_at_idx on audit_log (at desc, id desc);
create index if not exists audit_log_source_idx on audit_log (source, at desc);
create index if not exists audit_log_table_idx on audit_log (table_name, at desc);
create index if not exists audit_log_persons_idx on audit_log using gin (person_ids);

create or replace function pmm_audit_source() returns text
language plpgsql stable
as $$
declare
  tag text := nullif(btrim(coalesce(current_setting('pmm.source', true), '')), '');
  app text := coalesce(current_setting('application_name', true), '');
begin
  if tag is not null then return left(tag, 80); end if;
  if app like 'pmm:%' and length(app) > 4 then return left(substr(app, 5), 80); end if;
  if app = 'people-memory' then return 'mcp'; end if;
  if session_user = 'authenticator' then return 'dashboard'; end if;
  return 'unknown';
end;
$$;

-- Row trigger. Argument 0: the primary key columns, comma separated. An update that changes nothing
-- but `updated_at` leaves no line.
create or replace function pmm_audit_row() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  o jsonb := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end;
  n jsonb := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) end;
  r jsonb := coalesce(n, o);
  diff jsonb;
  pids bigint[] := '{}';
  subj text;
  pk text;
  claims jsonb := auth.jwt();
begin
  if tg_op = 'UPDATE' then
    select coalesce(jsonb_object_agg(k, jsonb_build_array(o -> k, n -> k)), '{}'::jsonb) into diff
      from jsonb_object_keys(n) as k
     where k <> 'updated_at' and (o -> k) is distinct from (n -> k);
    if diff = '{}'::jsonb then return null; end if;
  end if;

  select string_agg(r ->> btrim(c), ',' order by ord) into pk
    from unnest(string_to_array(tg_argv[0], ',')) with ordinality as t(c, ord);

  if tg_table_name = 'people' then
    pids := array[(r ->> 'id')::bigint];
    subj := r ->> 'full_name';
  elsif r ? 'person_id' then
    pids := array[(r ->> 'person_id')::bigint];
    subj := (select full_name from people where id = pids[1]);
  elsif tg_table_name = 'edges' then
    pids := array[(r ->> 'a_id')::bigint, (r ->> 'b_id')::bigint];
    subj := (select string_agg(full_name, ' ↔ ' order by id) from people where id = any (pids));
  end if;
  if tg_table_name = 'orgs' then subj := r ->> 'name'; end if;
  if tg_table_name in ('affiliations', 'org_aliases') then
    subj := concat_ws(' @ ', subj, (select name from orgs where id = (r ->> 'org_id')::bigint));
  end if;

  insert into audit_log (table_name, op, row_key, person_ids, subject, source, actor, app_name, client_addr,
                         old_data, new_data, changed)
  values (tg_table_name, tg_op, pk, pids, subj, pmm_audit_source(), claims ->> 'email',
          nullif(current_setting('application_name', true), ''), host(inet_client_addr()),
          o, n, diff);
  return null;
end;
$$;

create or replace function pmm_audit_truncate() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into audit_log (table_name, op, source, actor, app_name, client_addr)
  values (tg_table_name, 'TRUNCATE', pmm_audit_source(), auth.jwt() ->> 'email',
          nullif(current_setting('application_name', true), ''), host(inet_client_addr()));
  return null;
end;
$$;

do $$
declare
  t record;
begin
  for t in
    select * from (values
      ('people', 'id'), ('facts', 'id'), ('interactions', 'id'), ('orgs', 'id'), ('deleted_records', 'id'),
      ('identifiers', 'kind,value'), ('edges', 'a_id,b_id,kind'), ('affiliations', 'person_id,org_id,role'),
      ('org_aliases', 'alias'), ('app_settings', 'key')
    ) as v(tbl, pk)
  loop
    execute format('drop trigger if exists pmm_audit on %I', t.tbl);
    execute format('create trigger pmm_audit after insert or update or delete on %I for each row execute function pmm_audit_row(%L)', t.tbl, t.pk);
    execute format('drop trigger if exists pmm_audit_truncate on %I', t.tbl);
    execute format('create trigger pmm_audit_truncate after truncate on %I for each statement execute function pmm_audit_truncate()', t.tbl);
  end loop;
end;
$$;

-- Owner only, and read only: the policy matches the other tables, and
-- the grants below leave `select` alone, so nobody rewrites the log from the dashboard.
alter table audit_log enable row level security;
alter table audit_log force row level security;
drop policy if exists owner_only on audit_log;
create policy owner_only on audit_log for all to authenticated
  using (is_people_memory_owner()) with check (is_people_memory_owner());

revoke all on audit_log from anon, authenticated;
grant select on audit_log to authenticated;
revoke all on function pmm_audit_row() from public;
revoke all on function pmm_audit_truncate() from public;
revoke all on function pmm_audit_source() from public;

create or replace view audit_sources with (security_invoker = true) as
  select source, count(*) as n, max(at) as last_at from audit_log group by source;
revoke all on audit_sources from anon;
grant select on audit_sources to authenticated;
