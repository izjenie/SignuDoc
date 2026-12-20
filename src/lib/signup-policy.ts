// Who may create an account on this install. Signers never need an account,
// so none of this affects people who are only sent a document to sign.

export const SIGNUP_MODES = ["closed", "domains", "open"] as const;

export type SignupMode = (typeof SIGNUP_MODES)[number];

export type SignupPolicy = {
  /** Domains everyone at which may create an account. */
  allowedEmailDomains: readonly string[];
  /** Single addresses that may create an account, lowercased. */
  allowedEmails: readonly string[];
  signupMode: SignupMode;
};

export type SignupDecision =
  | { allowed: true }
  | {
      allowed: false;
      code: "signup_closed" | "signup_domain_not_allowed";
      message: string;
    };

const DOMAIN_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// Mailbox providers anyone can get an address at. An administrator who signs
// up with one of these does not get "everyone at my domain may join" as the
// starting rule, because that would mean everyone on the internet. For the
// same reason none of them can be allowed as a whole domain in Settings:
// people there are let in one address at a time.
const PUBLIC_MAILBOX_DOMAINS = new Set([
  "126.com",
  "163.com",
  "aim.com",
  "aol.com",
  "duck.com",
  "fastmail.com",
  "gmail.com",
  "gmx.com",
  "gmx.de",
  "gmx.net",
  "googlemail.com",
  "hey.com",
  "hotmail.co.uk",
  "hotmail.com",
  "hotmail.fr",
  "icloud.com",
  "inbox.com",
  "live.co.uk",
  "live.com",
  "mac.com",
  "mail.com",
  "mail.ru",
  "me.com",
  "msn.com",
  "naver.com",
  "outlook.co.id",
  "outlook.com",
  "plasa.com",
  "pm.me",
  "proton.me",
  "protonmail.ch",
  "protonmail.com",
  "qq.com",
  "rocketmail.com",
  "telkom.net",
  "tuta.com",
  "tutamail.com",
  "tutanota.com",
  "web.de",
  "yahoo.co.id",
  "yahoo.co.jp",
  "yahoo.co.uk",
  "yahoo.com",
  "yahoo.com.sg",
  "yahoo.de",
  "yahoo.fr",
  "yandex.com",
  "yandex.ru",
  "ymail.com",
  "zoho.com",
]);

// The part of an address before the @, as far as the list in Settings
// goes: no spaces, no second @, and no "*", which would read as a pattern
// this list does not have.
const EMAIL_LOCAL_PART_PATTERN = /^[^\s@*,;<>()"]{1,64}$/;

/** "@Acme.com " becomes "acme.com". Returns null for anything that is not a domain. */
export function normalizeEmailDomain(value: string): string | null {
  const domain = value.trim().toLowerCase().replace(/^@/, "");

  return DOMAIN_PATTERN.test(domain) ? domain : null;
}

export function getEmailDomain(email: string): string | null {
  const separatorIndex = email.lastIndexOf("@");

  if (separatorIndex <= 0) {
    return null;
  }

  return normalizeEmailDomain(email.slice(separatorIndex + 1));
}

export function isPublicMailboxDomain(domain: string): boolean {
  return PUBLIC_MAILBOX_DOMAINS.has(domain.trim().toLowerCase());
}

/** " Jane@Acme.com " becomes "jane@acme.com". Returns null for anything that is not one address. */
export function normalizeAllowedEmail(value: string): string | null {
  const email = value.trim().toLowerCase();
  const separatorIndex = email.lastIndexOf("@");

  if (separatorIndex <= 0 || email.length > 320) {
    return null;
  }

  const localPart = email.slice(0, separatorIndex);
  const domain = normalizeEmailDomain(email.slice(separatorIndex + 1));

  return domain && EMAIL_LOCAL_PART_PATTERN.test(localPart)
    ? `${localPart}@${domain}`
    : null;
}

export type SignupAllowList = {
  /** Whole domains: "*@acme.com", "@acme.com" or "acme.com" as typed. */
  domains: string[];
  /** Single addresses, lowercased. */
  emails: string[];
  /** Entries that are neither, as typed. */
  invalid: string[];
  /**
   * Public mailbox providers asked for as a whole domain ("*@gmail.com").
   * These are refused, and are not in `domains`.
   */
  publicDomains: string[];
};

/**
 * Splits what an administrator typed ("*@acme.com, jane@gmail.com") into the
 * domains and the single addresses that may sign up. An entry is a whole
 * domain when it has nobody before the @: "*@acme.com", "@acme.com" or
 * just "acme.com". Anything else with an @ is one person's address.
 *
 * Entries that are neither are returned separately so the form can point at
 * them, and so are whole domains at a public mailbox provider.
 */
export function parseSignupAllowList(
  value: string | readonly string[],
): SignupAllowList {
  const entries = (typeof value === "string" ? value.split(/[\s,;]+/) : value)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const domains = new Set<string>();
  const emails = new Set<string>();
  const publicDomains = new Set<string>();
  const invalid: string[] = [];

  for (const entry of entries) {
    const wholeDomain = entry.startsWith("*@") ? entry.slice(1) : entry;

    if (wholeDomain.startsWith("@") || !wholeDomain.includes("@")) {
      const domain = normalizeEmailDomain(wholeDomain);

      if (!domain) {
        invalid.push(entry);
      } else if (isPublicMailboxDomain(domain)) {
        publicDomains.add(domain);
      } else {
        domains.add(domain);
      }

      continue;
    }

    const email = normalizeAllowedEmail(entry);

    if (email) {
      emails.add(email);
    } else {
      invalid.push(entry);
    }
  }

  return {
    domains: Array.from(domains).sort(),
    emails: Array.from(emails).sort(),
    invalid,
    publicDomains: Array.from(publicDomains).sort(),
  };
}

/** The list as the form shows it: "*@acme.com, jane@gmail.com". */
export function formatSignupAllowList(
  policy: Pick<SignupPolicy, "allowedEmailDomains" | "allowedEmails">,
): string {
  return [
    ...policy.allowedEmailDomains.map((domain) => `*@${domain}`),
    ...policy.allowedEmails,
  ].join(", ");
}

/** The rule a new install starts with, taken from the administrator's own address. */
export function suggestSignupPolicy(adminEmail: string): SignupPolicy {
  const domain = getEmailDomain(adminEmail);

  if (!domain || isPublicMailboxDomain(domain)) {
    return { allowedEmailDomains: [], allowedEmails: [], signupMode: "closed" };
  }

  return {
    allowedEmailDomains: [domain],
    allowedEmails: [],
    signupMode: "domains",
  };
}

export function describeSignupPolicy(policy: SignupPolicy): string {
  if (policy.signupMode === "open") {
    return "Anyone can create an account.";
  }

  if (policy.signupMode !== "domains") {
    return "New accounts are not being accepted.";
  }

  // This sentence is shown on the sign-up page to anyone who visits, so it
  // names the domains and never the single addresses that were let in.
  const hasEmails = policy.allowedEmails.length > 0;

  if (policy.allowedEmailDomains.length > 0) {
    return `Accounts can be created with an email address at ${formatDomainList(policy.allowedEmailDomains)}${
      hasEmails ? ", or with an address an administrator has added" : ""
    }.`;
  }

  if (hasEmails) {
    return "Accounts can be created only with an email address an administrator has added.";
  }

  return "New accounts are not being accepted.";
}

/** Whether the rule lets anybody at all create an account. */
export function isSignupAvailable(policy: SignupPolicy): boolean {
  return (
    policy.signupMode === "open" ||
    (policy.signupMode === "domains" &&
      (policy.allowedEmailDomains.length > 0 ||
        policy.allowedEmails.length > 0))
  );
}

function formatDomainList(domains: readonly string[]): string {
  const labels = domains.map((domain) => `@${domain}`);

  if (labels.length <= 1) {
    return labels[0] ?? "";
  }

  return `${labels.slice(0, -1).join(", ")} or ${labels[labels.length - 1]}`;
}

export function evaluateSignup(
  email: string,
  policy: SignupPolicy,
): SignupDecision {
  if (policy.signupMode === "open") {
    return { allowed: true };
  }

  if (policy.signupMode === "domains") {
    const domain = getEmailDomain(email);

    if (domain && policy.allowedEmailDomains.includes(domain)) {
      return { allowed: true };
    }

    // One person's address is taken exactly as it was listed: letter case
    // aside, "jane+work@gmail.com" is not "jane@gmail.com".
    if (policy.allowedEmails.includes(email.trim().toLowerCase())) {
      return { allowed: true };
    }

    if (isSignupAvailable(policy)) {
      return {
        allowed: false,
        code: "signup_domain_not_allowed",
        message: describeSignupPolicy(policy),
      };
    }
  }

  return {
    allowed: false,
    code: "signup_closed",
    message: "New accounts are not being accepted.",
  };
}
