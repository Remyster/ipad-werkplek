-- v30 (3 dec 2026, al uitgevoerd): 🕒 Mijn dag, één rij per dag met de klusjes als JSON.
create table if not exists public.werkplek_dag (
  datum date primary key,
  items jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.werkplek_dag enable row level security;
drop policy if exists eigenaar_only on public.werkplek_dag;
create policy eigenaar_only on public.werkplek_dag for all to authenticated
  using (auth.uid() = '4bad6ad7-741a-4d54-abfd-60e102df10a3'::uuid)
  with check (auth.uid() = '4bad6ad7-741a-4d54-abfd-60e102df10a3'::uuid);
