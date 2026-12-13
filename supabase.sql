-- KIE AI: cloud backup & sync for chats, profile and memories.
-- Run this once in Supabase: Dashboard -> SQL Editor -> New query -> paste everything -> Run.
-- Every table is protected by Row Level Security: a signed-in user can only see and change THEIR OWN rows.
-- Safe to run again (it won't delete data).

-- ---------- chats ----------
create table if not exists public.chats (
  user_id    uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  id         text        not null,
  title      text        not null default 'New chat',
  messages   jsonb       not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted    boolean     not null default false,   -- deleted chats are kept as a marker so other devices delete them too
  primary key (user_id, id)
);
create index if not exists chats_user_updated on public.chats (user_id, updated_at desc);

-- ---------- profile + memories (one row per user) ----------
create table if not exists public.profiles (
  user_id    uuid        primary key default auth.uid() references auth.users (id) on delete cascade,
  profile    jsonb       not null default '{}'::jsonb,  -- name, about you, response style, voice settings
  memories   jsonb       not null default '[]'::jsonb,  -- facts KIE remembers about you
  updated_at timestamptz not null default now()
);

-- ---------- security: only the owner can read/write ----------
alter table public.chats    enable row level security;
alter table public.profiles enable row level security;

drop policy if exists "own chats select" on public.chats;
drop policy if exists "own chats insert" on public.chats;
drop policy if exists "own chats update" on public.chats;
drop policy if exists "own chats delete" on public.chats;
create policy "own chats select" on public.chats for select to authenticated using ((select auth.uid()) = user_id);
create policy "own chats insert" on public.chats for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "own chats update" on public.chats for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "own chats delete" on public.chats for delete to authenticated using ((select auth.uid()) = user_id);

drop policy if exists "own profile select" on public.profiles;
drop policy if exists "own profile insert" on public.profiles;
drop policy if exists "own profile update" on public.profiles;
drop policy if exists "own profile delete" on public.profiles;
create policy "own profile select" on public.profiles for select to authenticated using ((select auth.uid()) = user_id);
create policy "own profile insert" on public.profiles for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "own profile update" on public.profiles for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "own profile delete" on public.profiles for delete to authenticated using ((select auth.uid()) = user_id);

-- Visitors who are not signed in get nothing.
revoke all on public.chats, public.profiles from anon;
grant select, insert, update, delete on public.chats, public.profiles to authenticated;
