import assert from "node:assert/strict";
import { test } from "node:test";

import {
  describeSignupPolicy,
  evaluateSignup,
  formatSignupAllowList,
  getEmailDomain,
  isSignupAvailable,
  normalizeAllowedEmail,
  normalizeEmailDomain,
  parseSignupAllowList,
  suggestSignupPolicy,
} from "./signup-policy.ts";

test("a domain is tidied up, and anything else is turned away", () => {
  assert.equal(normalizeEmailDomain(" @Acme.com "), "acme.com");
  assert.equal(normalizeEmailDomain("mail.acme.co.uk"), "mail.acme.co.uk");
  assert.equal(normalizeEmailDomain("acme"), null);
  assert.equal(normalizeEmailDomain("jane@acme.com"), null);
  assert.equal(normalizeEmailDomain("-acme.com"), null);
  assert.equal(normalizeEmailDomain("*.acme.com"), null);
  assert.equal(normalizeEmailDomain(""), null);
});

test("the domain of an address is whatever follows the last @", () => {
  assert.equal(getEmailDomain("Jane@Acme.com"), "acme.com");
  assert.equal(getEmailDomain('"odd@name"@acme.com'), "acme.com");
  assert.equal(getEmailDomain("@acme.com"), null);
  assert.equal(getEmailDomain("jane"), null);
});

test("one person's address is tidied up, and anything else is turned away", () => {
  assert.equal(
    normalizeAllowedEmail(" Jane.Doe@Gmail.com "),
    "jane.doe@gmail.com",
  );
  assert.equal(
    normalizeAllowedEmail("jane+work@acme.co.uk"),
    "jane+work@acme.co.uk",
  );
  assert.equal(normalizeAllowedEmail("@acme.com"), null);
  assert.equal(normalizeAllowedEmail("jane@acme"), null);
  assert.equal(normalizeAllowedEmail("jane@@acme.com"), null);
  assert.equal(normalizeAllowedEmail("ja*ne@acme.com"), null);
  assert.equal(normalizeAllowedEmail("jane"), null);
});

test("a typed list is split into whole domains and single addresses", () => {
  assert.deepEqual(
    parseSignupAllowList(
      "*@acme.com, *@Acme.co.uk,\nJane.Doe@gmail.com; sam@partner.example",
    ),
    {
      domains: ["acme.co.uk", "acme.com"],
      emails: ["jane.doe@gmail.com", "sam@partner.example"],
      invalid: [],
      publicDomains: [],
    },
  );
  assert.deepEqual(parseSignupAllowList(""), {
    domains: [],
    emails: [],
    invalid: [],
    publicDomains: [],
  });
});

test("a whole domain can be written three ways, and is cleaned and de-duplicated", () => {
  assert.deepEqual(
    parseSignupAllowList("acme.com, @Acme.com;\n *@acme.co.uk  *@ACME.com"),
    {
      domains: ["acme.co.uk", "acme.com"],
      emails: [],
      invalid: [],
      publicDomains: [],
    },
  );
});

test("entries that are neither a domain nor an address are pointed at", () => {
  assert.deepEqual(
    parseSignupAllowList(
      "acme.com, acme, *@*.acme.com, *jane@acme.com, jane@acme, *@, jane@acme.com",
    ),
    {
      domains: ["acme.com"],
      emails: ["jane@acme.com"],
      invalid: ["acme", "*@*.acme.com", "*jane@acme.com", "jane@acme", "*@"],
      publicDomains: [],
    },
  );
});

test("a public mailbox provider is refused as a whole domain, but not one address at it", () => {
  assert.deepEqual(
    parseSignupAllowList(
      "*@gmail.com, yahoo.co.id, @Outlook.com, *@acme.com, jane.doe@gmail.com",
    ),
    {
      domains: ["acme.com"],
      emails: ["jane.doe@gmail.com"],
      invalid: [],
      publicDomains: ["gmail.com", "outlook.com", "yahoo.co.id"],
    },
  );
});

test("the list is shown back the way it is typed", () => {
  const shown = formatSignupAllowList({
    allowedEmailDomains: ["acme.co.uk", "acme.com"],
    allowedEmails: ["jane.doe@gmail.com"],
  });

  assert.equal(shown, "*@acme.co.uk, *@acme.com, jane.doe@gmail.com");
  // What is shown reads back as what was stored.
  assert.deepEqual(parseSignupAllowList(shown), {
    domains: ["acme.co.uk", "acme.com"],
    emails: ["jane.doe@gmail.com"],
    invalid: [],
    publicDomains: [],
  });
  assert.equal(
    formatSignupAllowList({ allowedEmailDomains: [], allowedEmails: [] }),
    "",
  );
});

test("a new install starts with the administrator's own domain", () => {
  assert.deepEqual(suggestSignupPolicy("jane@acme.com"), {
    allowedEmailDomains: ["acme.com"],
    allowedEmails: [],
    signupMode: "domains",
  });
});

test("a public mailbox domain does not open the install to everyone at it", () => {
  for (const email of ["jane@gmail.com", "jane@Outlook.com", "j@proton.me"]) {
    assert.deepEqual(suggestSignupPolicy(email), {
      allowedEmailDomains: [],
      allowedEmails: [],
      signupMode: "closed",
    });
  }
});

test("open sign-up takes anyone", () => {
  assert.deepEqual(
    evaluateSignup("anyone@anywhere.example", {
      allowedEmailDomains: [],
      allowedEmails: [],
      signupMode: "open",
    }),
    { allowed: true },
  );
});

test("domain sign-up takes addresses at the listed domains and no others", () => {
  const policy = {
    allowedEmailDomains: ["acme.com", "acme.co.uk"],
    allowedEmails: [],
    signupMode: "domains" as const,
  };

  assert.deepEqual(evaluateSignup("Jane@ACME.com", policy), { allowed: true });
  assert.deepEqual(evaluateSignup("sam@acme.co.uk", policy), { allowed: true });

  // A subdomain, a look-alike and a domain hidden in the local part are
  // all somewhere else.
  for (const email of [
    "jane@mail.acme.com",
    "jane@notacme.com",
    "jane@acme.com.evil.example",
    "acme.com@evil.example",
    "not an address",
  ]) {
    assert.deepEqual(evaluateSignup(email, policy), {
      allowed: false,
      code: "signup_domain_not_allowed",
      message:
        "Accounts can be created with an email address at @acme.com or @acme.co.uk.",
    });
  }
});

test("a listed address gets in, and nobody else at its domain does", () => {
  const policy = {
    allowedEmailDomains: ["acme.com"],
    allowedEmails: ["jane.doe@gmail.com"],
    signupMode: "domains" as const,
  };

  assert.deepEqual(evaluateSignup("jane.doe@gmail.com", policy), {
    allowed: true,
  });
  assert.deepEqual(evaluateSignup(" Jane.Doe@GMAIL.com ", policy), {
    allowed: true,
  });
  assert.deepEqual(evaluateSignup("anyone@acme.com", policy), {
    allowed: true,
  });

  // The same mailbox written another way is still another address, and the
  // listed address does not let in the rest of its domain.
  for (const email of [
    "janedoe@gmail.com",
    "jane.doe+work@gmail.com",
    "someone.else@gmail.com",
    "jane.doe@gmail.com.evil.example",
    "jane.doe@gmail.com@evil.example",
  ]) {
    assert.deepEqual(evaluateSignup(email, policy), {
      allowed: false,
      code: "signup_domain_not_allowed",
      message:
        "Accounts can be created with an email address at @acme.com, or with an address an administrator has added.",
    });
  }
});

test("a list of single addresses alone is a rule too", () => {
  const policy = {
    allowedEmailDomains: [],
    allowedEmails: ["jane.doe@gmail.com"],
    signupMode: "domains" as const,
  };

  assert.deepEqual(evaluateSignup("jane.doe@gmail.com", policy), {
    allowed: true,
  });
  assert.deepEqual(evaluateSignup("jane@acme.com", policy), {
    allowed: false,
    code: "signup_domain_not_allowed",
    message:
      "Accounts can be created only with an email address an administrator has added.",
  });
});

test("the list is not used when sign-up is closed", () => {
  assert.deepEqual(
    evaluateSignup("jane.doe@gmail.com", {
      allowedEmailDomains: [],
      allowedEmails: ["jane.doe@gmail.com"],
      signupMode: "closed",
    }),
    {
      allowed: false,
      code: "signup_closed",
      message: "New accounts are not being accepted.",
    },
  );
});

test("sign-up is on offer when the rule lets somebody in", () => {
  const available = (policy: {
    allowedEmailDomains?: string[];
    allowedEmails?: string[];
    signupMode: "closed" | "domains" | "open";
  }) =>
    isSignupAvailable({
      allowedEmailDomains: [],
      allowedEmails: [],
      ...policy,
    });

  assert.equal(available({ signupMode: "open" }), true);
  assert.equal(
    available({ allowedEmailDomains: ["acme.com"], signupMode: "domains" }),
    true,
  );
  assert.equal(
    available({ allowedEmails: ["jane@gmail.com"], signupMode: "domains" }),
    true,
  );
  assert.equal(available({ signupMode: "domains" }), false);
  assert.equal(
    available({
      allowedEmailDomains: ["acme.com"],
      allowedEmails: ["jane@gmail.com"],
      signupMode: "closed",
    }),
    false,
  );
});

test("closed sign-up takes nobody, and so does a domain rule with no domains", () => {
  for (const policy of [
    {
      allowedEmailDomains: ["acme.com"],
      allowedEmails: [],
      signupMode: "closed" as const,
    },
    {
      allowedEmailDomains: [],
      allowedEmails: [],
      signupMode: "domains" as const,
    },
  ]) {
    assert.deepEqual(evaluateSignup("jane@acme.com", policy), {
      allowed: false,
      code: "signup_closed",
      message: "New accounts are not being accepted.",
    });
  }
});

test("the rule is described in one sentence", () => {
  assert.equal(
    describeSignupPolicy({
      allowedEmailDomains: [],
      allowedEmails: [],
      signupMode: "open",
    }),
    "Anyone can create an account.",
  );
  assert.equal(
    describeSignupPolicy({
      allowedEmailDomains: ["a.com", "b.com", "c.com"],
      allowedEmails: [],
      signupMode: "domains",
    }),
    "Accounts can be created with an email address at @a.com, @b.com or @c.com.",
  );
  assert.equal(
    describeSignupPolicy({
      allowedEmailDomains: [],
      allowedEmails: [],
      signupMode: "closed",
    }),
    "New accounts are not being accepted.",
  );
});

test("the sentence on the sign-up page never names a single address", () => {
  const withBoth = describeSignupPolicy({
    allowedEmailDomains: ["a.com", "b.com"],
    allowedEmails: ["jane.doe@gmail.com"],
    signupMode: "domains",
  });
  const addressesOnly = describeSignupPolicy({
    allowedEmailDomains: [],
    allowedEmails: ["jane.doe@gmail.com"],
    signupMode: "domains",
  });

  assert.equal(
    withBoth,
    "Accounts can be created with an email address at @a.com or @b.com, or with an address an administrator has added.",
  );
  assert.equal(
    addressesOnly,
    "Accounts can be created only with an email address an administrator has added.",
  );

  for (const sentence of [withBoth, addressesOnly]) {
    assert.ok(!sentence.includes("jane"));
    assert.ok(!sentence.includes("gmail"));
  }
});
