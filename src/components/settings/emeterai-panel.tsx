"use client";

import { useState } from "react";

import type {
  EmeteraiBalance,
  EmeteraiSettingsView,
} from "@/lib/emeterai-settings";
import type { EmeteraiMode } from "@/lib/services/emeterai/config";

// e-Meterai: Indonesia's electronic stamp duty, affixed through the
// install's Peruri account. Administrators only.

const GENERIC_ERROR_MESSAGE = "Something went wrong. Please try again.";

const modeOptions: Array<{
  description: string;
  label: string;
  value: EmeteraiMode;
}> = [
  {
    description:
      "The finished document gets its e-Meterai once the last person has signed. Signers do not see it while they sign.",
    label: "After everyone has signed",
    value: "after",
  },
  {
    description:
      "The document gets its e-Meterai when it is sent, so every signer sees the real one before signing. An e-Meterai is used even if the envelope is later declined or voided.",
    label: "Before anyone signs",
    value: "before",
  },
  {
    description:
      "Signers see a box marked as the place for the e-Meterai, which is not an e-Meterai. The real one is affixed once the last person has signed.",
    label: "A marked placeholder while signing, the real one after",
    value: "placeholder",
  },
];

export function EmeteraiPanel({ initial }: { initial: EmeteraiSettingsView }) {
  const [mode, setMode] = useState(initial.mode);
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isSaved, setIsSaved] = useState(false);
  const [balance, setBalance] = useState<EmeteraiBalance | null>(null);
  const [balanceError, setBalanceError] = useState<string | null>(null);
  const [isCheckingBalance, setIsCheckingBalance] = useState(false);
  const { account } = initial;

  async function changeMode(next: EmeteraiMode) {
    const previous = mode;

    setMode(next);
    setIsSaving(true);
    setIsSaved(false);
    setError(null);

    try {
      const response = await fetch("/api/admin/emeterai", {
        body: JSON.stringify({ mode: next }),
        headers: { "content-type": "application/json" },
        method: "PUT",
      });
      const payload = (await response.json().catch(() => null)) as {
        emeterai?: EmeteraiSettingsView;
        error?: string;
      } | null;

      if (!response.ok || !payload?.emeterai) {
        setMode(previous);
        setError(payload?.error ?? GENERIC_ERROR_MESSAGE);
        return;
      }

      setMode(payload.emeterai.mode);
      setIsSaved(true);
    } catch {
      setMode(previous);
      setError(GENERIC_ERROR_MESSAGE);
    } finally {
      setIsSaving(false);
    }
  }

  async function checkBalance() {
    setIsCheckingBalance(true);
    setBalanceError(null);

    try {
      const response = await fetch("/api/admin/emeterai/balance", {
        method: "POST",
      });
      const payload = (await response.json().catch(() => null)) as {
        balance?: EmeteraiBalance;
        error?: string;
      } | null;

      if (!response.ok || !payload?.balance) {
        setBalance(null);
        setBalanceError(payload?.error ?? GENERIC_ERROR_MESSAGE);
        return;
      }

      setBalance(payload.balance);
    } catch {
      setBalance(null);
      setBalanceError(GENERIC_ERROR_MESSAGE);
    } finally {
      setIsCheckingBalance(false);
    }
  }

  return (
    <div className="space-y-5 border-t border-(--border) pt-8" id="emeterai">
      <div className="space-y-2">
        <h3 className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)">
          e-Meterai
        </h3>
        <p className="max-w-2xl text-sm leading-6 text-(--secondary)">
          Indonesia&apos;s electronic stamp duty, issued by Peruri. A sender
          places one e-Meterai on a document in Place fields, and it is affixed
          to the PDF through your organization&apos;s Peruri account. Each one
          uses one e-Meterai from that account&apos;s quota.
        </p>
      </div>

      {account ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className="pill pill-success">On</span>
            <span className="text-sm text-(--secondary)">
              Peruri account{" "}
              <span className="font-semibold text-(--fg)">{account.user}</span>
            </span>
            {account.environment === "staging" ? (
              <span className="pill pill-warning">Staging</span>
            ) : null}
          </div>
          {account.environment === "staging" ? (
            <p className="max-w-2xl text-sm leading-6 text-(--secondary)">
              This is Peruri&apos;s test service: an e-Meterai made here is not
              a valid one. Set EMETERAI_ENV to production to use the real
              service.
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-3">
            <button
              className="btn-quiet"
              disabled={isCheckingBalance}
              onClick={() => void checkBalance()}
              type="button"
            >
              {isCheckingBalance ? "Checking..." : "Check quota"}
            </button>
            {/* Announced when it arrives: the button itself does not change. */}
            <p aria-live="polite" className="text-sm text-(--secondary)">
              {balance
                ? `${String(balance.remaining)} e-Meterai left${
                    balance.notStamped > 0
                      ? `, and ${String(balance.notStamped)} made but not affixed yet`
                      : ""
                  }.`
                : null}
            </p>
          </div>
          {balanceError ? (
            <div className="notice notice-danger" role="alert">
              {balanceError}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="space-y-3">
          <span className="pill pill-neutral">Off</span>
          <p className="max-w-2xl text-sm leading-6 text-(--secondary)">
            To turn it on, set EMETERAI_USER and EMETERAI_PASSWORD to your
            Peruri account in this site&apos;s environment, and EMETERAI_ENV to
            production. Senders see the e-Meterai tool once that is done.
          </p>
        </div>
      )}

      {error ? (
        <div className="notice notice-danger" role="alert">
          {error}
        </div>
      ) : null}

      <fieldset className="space-y-3">
        <legend className="mb-3 text-sm font-bold text-(--fg)">
          When the e-Meterai is affixed
        </legend>
        {modeOptions.map((option) => (
          <label
            className="flex cursor-pointer items-start gap-3 rounded-2xl bg-(--surface) px-4 py-3.5 ring-2 ring-transparent transition has-[:checked]:bg-(--accent-softer) has-[:checked]:ring-(--accent)"
            key={option.value}
          >
            <input
              checked={mode === option.value}
              className="mt-1 size-4 accent-(--accent)"
              disabled={isSaving}
              name="emeterai-mode"
              onChange={() => void changeMode(option.value)}
              type="radio"
              value={option.value}
            />
            <span className="space-y-1">
              <span className="block text-sm font-bold text-(--fg)">
                {option.label}
              </span>
              <span className="block text-sm leading-6 text-(--secondary)">
                {option.description}
              </span>
            </span>
          </label>
        ))}
        <p aria-live="polite" className="text-sm text-(--secondary)">
          {isSaving
            ? "Saving..."
            : isSaved
              ? "Saved. Envelopes already sent keep the choice they were sent with."
              : null}
        </p>
      </fieldset>
    </div>
  );
}
