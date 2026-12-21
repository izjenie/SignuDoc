-- Affixing the e-Meterai through Peruri.
--
-- * envelope_emeterai.mode: when this envelope's e-Meterai is affixed,
--   fixed when the envelope is sent, so a later change of the setting does
--   not change the rules an envelope went out under. Null in a draft.
-- * peruri_file_id, qr_filename: what Peruri gave back when the serial
--   number was made. Making a serial number uses one e-Meterai from the
--   quota, so a try that failed after it carries on with the same serial
--   number instead of making (and paying for) another.
-- * attempt_started_at: a try is under way. Cleared when it ends; a try
--   that died without clearing it is taken over after a while.
-- * attempts, last_error, last_error_code: how the last try went, for the
--   sender to read.
-- * unstamped_pdf_sha256: the signed PDF's SHA-256 before the e-Meterai
--   went on it.
-- * skipped_at: the sender finished the envelope without the e-Meterai,
--   after it could not be affixed.
-- * audit_events: new event kinds for the e-Meterai going on, and for the
--   sender finishing without it.

alter table public.envelope_emeterai
  add column if not exists mode text
    check (mode in ('before', 'after', 'placeholder')),
  add column if not exists peruri_file_id text,
  add column if not exists qr_filename text,
  add column if not exists attempt_started_at bigint,
  add column if not exists attempts integer not null default 0,
  add column if not exists last_error text,
  add column if not exists last_error_code text,
  add column if not exists unstamped_pdf_sha256 text,
  add column if not exists skipped_at bigint;

-- The Verify page looks a file up by this hash.
create index if not exists envelope_emeterai_unstamped_pdf_sha256_idx
  on public.envelope_emeterai (unstamped_pdf_sha256)
  where unstamped_pdf_sha256 is not null;

alter table public.audit_events
  drop constraint if exists audit_events_event_check;

alter table public.audit_events
  add constraint audit_events_event_check
    check (event in (
      'created',
      'sent',
      'viewed',
      'consented',
      'verified',
      'verification_failed',
      'signed',
      'declined',
      'reminded_manual',
      'email_sent',
      'completed',
      'voided',
      'deadline_changed',
      'expired',
      'reminded_auto',
      'reauthentication_failed',
      'copied',
      'signer_corrected',
      'approved',
      'rejected',
      'emeterai_affixed',
      'emeterai_skipped'
    ));
