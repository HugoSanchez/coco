begin;

-- Master toggle allowing practitioners to enable/disable external AI assistant (MCP) access
alter table public.profiles
  add column if not exists mcp_enabled boolean not null default true;

-- Append-only audit log of every MCP tool invocation
create table if not exists public.mcp_audit_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  tool_name text not null,
  client_id text,
  dry_run boolean not null default false,
  target_ids text[] not null default '{}',
  status text not null check (status in ('success', 'error', 'blocked')),
  error_code text,
  summary text,
  duration_ms integer,
  created_at timestamptz not null default now()
);

create index if not exists mcp_audit_logs_user_created_idx
  on public.mcp_audit_logs (user_id, created_at desc);

alter table public.mcp_audit_logs enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'mcp_audit_logs' and policyname = 'Users can read own MCP audit logs'
  ) then
    create policy "Users can read own MCP audit logs"
      on public.mcp_audit_logs for select
      using (user_id = auth.uid());
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'mcp_audit_logs' and policyname = 'Users can insert own MCP audit logs'
  ) then
    create policy "Users can insert own MCP audit logs"
      on public.mcp_audit_logs for insert
      with check (user_id = auth.uid());
  end if;
end$$;

commit;
