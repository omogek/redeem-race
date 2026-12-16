-- Run this once in your Supabase SQL Editor.
create table if not exists public.rounds (
  id bigserial primary key,
  game_name text not null,
  round_name text not null,
  code text not null,
  status text not null default 'closed' check (status in ('open','closed','claimed')),
  winner_username text,
  winner_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists rounds_created_at_idx on public.rounds (created_at desc);
alter table public.rounds enable row level security;
-- The app connects with the server-side DATABASE_URL. Never expose it in browser code.
-- Do not create public anon policies for this table.