-- v39: ℹ️ Werking & info (info.js). Al uitgevoerd op project B op 3-12-2026.
-- De notities zelf staan in de database, niet in deze (openbare) repo.
create table if not exists public.werkplek_info (
  sleutel text primary key,
  titel text not null default '',
  tekst text not null default '',
  updated_at timestamptz not null default now()
);
create table if not exists public.werkplek_info_versies (
  id bigint generated always as identity primary key,
  sleutel text not null,
  tekst text not null,
  bewaard_op timestamptz not null default now()
);
alter table public.werkplek_info enable row level security;
alter table public.werkplek_info_versies enable row level security;
create policy eigenaar_only on public.werkplek_info for all to authenticated
  using (auth.uid() = '4bad6ad7-741a-4d54-abfd-60e102df10a3'::uuid)
  with check (auth.uid() = '4bad6ad7-741a-4d54-abfd-60e102df10a3'::uuid);
create policy eigenaar_only on public.werkplek_info_versies for all to authenticated
  using (auth.uid() = '4bad6ad7-741a-4d54-abfd-60e102df10a3'::uuid)
  with check (auth.uid() = '4bad6ad7-741a-4d54-abfd-60e102df10a3'::uuid);
