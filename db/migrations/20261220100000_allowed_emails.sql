-- Sign-up for single addresses: an administrator can let in one person by
-- their email address, alongside everyone at the domains they list.
--
-- * app_settings.allowed_emails: the addresses, lowercased. Used under the
--   same rule as allowed_email_domains (signup_mode = 'domains'): an address
--   may create an account when its domain is listed there or the address
--   itself is listed here. Empty, as it is for every install before this
--   column, changes nothing. See signup-policy.ts.

alter table public.app_settings
  add column if not exists allowed_emails text[] not null default '{}';
