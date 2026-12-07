-- v79: tab 📎 Bijlagen (vervangt "Je week").
-- Werkdocumenten (WIK's, sondegidsen, testkits) staan hier afgeschermd: alleen Remy's account.
-- De Werkplek zet ze bij het openen van de tab één keer in de PDF-bibliotheek (map "Bijlagen",
-- privé-bucket werkplek-pdf), zodat ze lezen en offline werken als elke andere PDF.
-- Deze tabel is de bron; rijen worden niet gewist.
create table if not exists werkplek_bijlagen (
  id uuid primary key default gen_random_uuid(),
  naam text not null unique,
  groep text not null default 'overig',
  mime text not null default 'application/pdf',
  grootte integer,
  data text not null,               -- base64
  created_at timestamptz not null default now()
);
alter table werkplek_bijlagen enable row level security;
drop policy if exists eigenaar_only on werkplek_bijlagen;
create policy eigenaar_only on werkplek_bijlagen for all to authenticated
  using (auth.uid() = '4bad6ad7-741a-4d54-abfd-60e102df10a3'::uuid)
  with check (auth.uid() = '4bad6ad7-741a-4d54-abfd-60e102df10a3'::uuid);
