-- A serial number belongs to the file that was uploaded to Peruri for it.
-- upload_fingerprint says which document that was, so a later try carries
-- on from the serial number only for that same document, and never puts
-- an e-Meterai made for one document on another.

alter table public.envelope_emeterai
  add column if not exists upload_fingerprint text;
