-- When the e-Meterai is affixed, chosen by an administrator in Settings:
-- before anyone signs, after everyone has signed, or a marked placeholder
-- while signing and the real one after. Null means nobody has chosen, and
-- EMETERAI_MODE (or "after") applies.

alter table public.app_settings
  add column if not exists emeterai_mode text
    check (emeterai_mode in ('before', 'after', 'placeholder'));
