-- NoxCode profiles for newly registered Auth users and database hardening.

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  display_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles enable row level security;
grant select, update on public.profiles to authenticated;
revoke all on public.profiles from anon;

drop policy if exists "NoxCode users read own profile" on public.profiles;
create policy "NoxCode users read own profile"
  on public.profiles for select to authenticated
  using ((select auth.uid()) = id);

drop policy if exists "NoxCode users update own profile" on public.profiles;
create policy "NoxCode users update own profile"
  on public.profiles for update to authenticated
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);

create or replace function public.handle_noxcode_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, email, display_name)
  values (
    new.id,
    new.email,
    coalesce(
      nullif(new.raw_user_meta_data ->> 'display_name', ''),
      nullif(split_part(coalesce(new.email, ''), '@', 1), '')
    )
  )
  on conflict (id) do update
    set email = excluded.email,
        updated_at = now();
  return new;
end;
$$;

revoke all on function public.handle_noxcode_new_user() from public, anon, authenticated;

drop trigger if exists noxcode_on_auth_user_created on auth.users;
create trigger noxcode_on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_noxcode_new_user();

drop trigger if exists noxcode_on_auth_email_updated on auth.users;
create trigger noxcode_on_auth_email_updated
  after update of email on auth.users
  for each row execute function public.handle_noxcode_new_user();

insert into public.profiles (id, email, display_name)
select
  u.id,
  u.email,
  coalesce(
    nullif(u.raw_user_meta_data ->> 'display_name', ''),
    nullif(split_part(coalesce(u.email, ''), '@', 1), '')
  )
from auth.users u
on conflict (id) do update
  set email = excluded.email,
      updated_at = now();

alter function public.noxcode_set_updated_at() set search_path = '';

create index if not exists project_files_user_id_idx on public.project_files(user_id);
create index if not exists conversations_user_id_idx on public.conversations(user_id);
create index if not exists messages_user_id_idx on public.messages(user_id);

grant select, insert, update, delete on public.projects to authenticated;
grant select, insert, update, delete on public.project_files to authenticated;
grant select, insert, update, delete on public.ai_providers to authenticated;
grant select, insert, update, delete on public.conversations to authenticated;
grant select, insert, update, delete on public.messages to authenticated;
revoke all on public.projects, public.project_files, public.ai_providers, public.conversations, public.messages from anon;
