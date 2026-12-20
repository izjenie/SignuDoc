-- Where an envelope's e-Meterai (Indonesian digital stamp duty) is affixed,
-- and the serial number once it has been. One row per envelope, kept out of
-- the envelopes row and the signer-field table: an e-meterai has no signer
-- and nobody fills it in. Dropped with its envelope.

create table if not exists public.envelope_emeterai (
  envelope_id text primary key
    references public.envelopes(id) on delete cascade,
  page integer not null check (page > 0),
  x real not null check (x >= 0 and x <= 1),
  y real not null check (y >= 0 and y <= 1),
  width real not null check (width > 0 and width <= 1),
  height real not null check (height > 0 and height <= 1),
  -- Peruri document-type tax code (namadoc), e.g. '4b', and the type's name
  -- as the sender chose it (several names share one code).
  doc_type text not null check (length(doc_type) between 1 and 8),
  doc_type_name text not null check (length(doc_type_name) between 1 and 120),
  -- The serial number Peruri assigned, once the document has been stamped.
  serial_number text,
  stamped_at bigint,
  created_at bigint not null default (extract(epoch from now())::bigint),
  updated_at bigint not null default (extract(epoch from now())::bigint)
);
