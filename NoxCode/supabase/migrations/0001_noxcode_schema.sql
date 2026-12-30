create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 64),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.project_files (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  path text not null check (char_length(path) between 1 and 240),
  kind text not null default 'file' check (kind in ('file', 'directory')),
  content text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(project_id, path)
);

create table if not exists public.ai_providers (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  label text not null check (char_length(label) between 1 and 48),
  provider_key text not null check (provider_key in ('openrouter','gateway','openai','deepseek','groq','together','fireworks','siliconflow','mistral')),
  base_url text not null,
  model_id text not null check (char_length(model_id) between 1 and 160),
  api_key_encrypted text not null,
  is_default boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.conversations (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null default 'New conversation',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('user','assistant')),
  content text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists projects_user_updated_idx on public.projects(user_id, updated_at desc);
create index if not exists project_files_project_path_idx on public.project_files(project_id, path);
create index if not exists ai_providers_user_idx on public.ai_providers(user_id, created_at);
create index if not exists conversations_project_updated_idx on public.conversations(project_id, updated_at desc);
create index if not exists messages_conversation_created_idx on public.messages(conversation_id, created_at);

create or replace function public.noxcode_set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists noxcode_projects_updated_at on public.projects;
create trigger noxcode_projects_updated_at before update on public.projects for each row execute function public.noxcode_set_updated_at();
drop trigger if exists noxcode_files_updated_at on public.project_files;
create trigger noxcode_files_updated_at before update on public.project_files for each row execute function public.noxcode_set_updated_at();
drop trigger if exists noxcode_conversations_updated_at on public.conversations;
create trigger noxcode_conversations_updated_at before update on public.conversations for each row execute function public.noxcode_set_updated_at();

alter table public.projects enable row level security;
alter table public.project_files enable row level security;
alter table public.ai_providers enable row level security;
alter table public.conversations enable row level security;
alter table public.messages enable row level security;

drop policy if exists "NoxCode users manage own projects" on public.projects;
create policy "NoxCode users manage own projects" on public.projects for all to authenticated using ((select auth.uid()) = projects.user_id) with check ((select auth.uid()) = projects.user_id);

drop policy if exists "NoxCode users manage own files" on public.project_files;
create policy "NoxCode users manage own files" on public.project_files for all to authenticated using ((select auth.uid()) = project_files.user_id and exists (select 1 from public.projects p where p.id = project_files.project_id and p.user_id = (select auth.uid()))) with check ((select auth.uid()) = project_files.user_id and exists (select 1 from public.projects p where p.id = project_files.project_id and p.user_id = (select auth.uid())));

drop policy if exists "NoxCode users manage own conversations" on public.conversations;
create policy "NoxCode users manage own conversations" on public.conversations for all to authenticated using ((select auth.uid()) = conversations.user_id and exists (select 1 from public.projects p where p.id = conversations.project_id and p.user_id = (select auth.uid()))) with check ((select auth.uid()) = conversations.user_id and exists (select 1 from public.projects p where p.id = conversations.project_id and p.user_id = (select auth.uid())));

drop policy if exists "NoxCode users manage own messages" on public.messages;
create policy "NoxCode users manage own messages" on public.messages for all to authenticated using ((select auth.uid()) = messages.user_id and exists (select 1 from public.conversations c where c.id = messages.conversation_id and c.user_id = (select auth.uid()))) with check ((select auth.uid()) = messages.user_id and exists (select 1 from public.conversations c where c.id = messages.conversation_id and c.user_id = (select auth.uid())));

-- ai_providers intentionally has RLS enabled and no client policies.
-- Provider credentials are accessed only by authenticated server routes using the server-only service role key.
