"use client";

import { useState } from "react";

import { ShellButton } from "@/components/shared/form-shell";
import type { EmeteraiEnvelopeStatus } from "@/lib/emeterai-placement";

// How an envelope's e-Meterai stands, on the envelope's page. When it could
// not be affixed, the sender tries again here, or finishes without it.

const GENERIC_ERROR_MESSAGE =
  "Something went wrong. Check your connection and try again.";

const stampedDateFormatter = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
  year: "numeric",
});

type EmeteraiStatusProps = {
  /** Only the envelope's sender may try again or finish without it. */
  canAct: boolean;
  envelopeId: string;
  status: EmeteraiEnvelopeStatus;
};

export function EmeteraiStatus({
  canAct,
  envelopeId,
  status,
}: EmeteraiStatusProps) {
  const [pending, setPending] = useState<"affix" | "skip" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmingSkip, setConfirmingSkip] = useState(false);

  async function act(action: "affix" | "skip") {
    setPending(action);
    setError(null);

    try {
      const response = await fetch(
        `/api/envelopes/${encodeURIComponent(envelopeId)}/emeterai/${action}`,
        { method: "POST" },
      );
      const payload = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;

      if (!response.ok) {
        setError(payload?.error ?? GENERIC_ERROR_MESSAGE);
        setPending(null);
        return;
      }

      window.location.reload();
    } catch {
      setError(GENERIC_ERROR_MESSAGE);
      setPending(null);
    }
  }

  if (status.state === "affixed") {
    return (
      <div
        className="notice notice-success mt-4"
        data-testid="emeterai-status"
        role="status"
      >
        <p className="font-semibold">e-Meterai affixed</p>
        <p>
          Serial number{" "}
          <span className="font-mono break-all">{status.serialNumber}</span>
          {status.stampedAt
            ? `, ${stampedDateFormatter.format(new Date(status.stampedAt * 1000))}`
            : ""}
          . {status.documentTypeName}, page {status.page}.
        </p>
      </div>
    );
  }

  if (status.state === "waiting") {
    return (
      <div className="well mt-4 px-5 py-3.5" data-testid="emeterai-status">
        <p className="text-sm leading-6 text-(--secondary)">
          <span className="font-semibold text-(--fg)">e-Meterai:</span> goes on
          page {status.page} once everyone has signed.
          {status.mode === "placeholder"
            ? " Until then signers see a marked box where it will be."
            : ""}
        </p>
      </div>
    );
  }

  if (status.state === "skipped") {
    return (
      <div className="well mt-4 px-5 py-3.5" data-testid="emeterai-status">
        <p className="text-sm leading-6 text-(--secondary)">
          <span className="font-semibold text-(--fg)">e-Meterai:</span> this
          envelope was finished without it.
        </p>
      </div>
    );
  }

  if (status.state === "affixing") {
    return (
      <div
        className="notice notice-accent mt-4"
        data-testid="emeterai-status"
        role="status"
      >
        <p className="font-semibold">The e-Meterai is being affixed</p>
        <p>
          This takes a moment. The signed document is sent to everyone when it
          is on.
        </p>
        <button
          className="mt-2 underline underline-offset-4"
          onClick={() => {
            window.location.reload();
          }}
          type="button"
        >
          Check again
        </button>
      </div>
    );
  }

  return (
    <div
      className="notice notice-warning mt-4"
      data-testid="emeterai-status"
      role="alert"
    >
      <p className="font-semibold">The e-Meterai is not on this document yet</p>
      <p>{status.error}</p>
      <p>
        Everyone has signed, and their signatures are kept. The signed document
        is sent to them once the e-Meterai is on
        {canAct ? ", or when you finish without it" : ""}.
        {status.serialReserved
          ? " An e-Meterai is already taken from the quota for this document; trying again uses that one."
          : ""}
      </p>
      {canAct ? (
        confirmingSkip ? (
          <div className="mt-3 flex flex-col gap-2">
            <p>
              Finish without the e-Meterai? The signed document goes out as it
              is, and no e-Meterai can be added to this envelope later.
            </p>
            <div className="flex flex-wrap gap-2">
              <ShellButton
                disabled={pending !== null}
                onClick={() => {
                  void act("skip");
                }}
                variant="secondary"
              >
                {pending === "skip" ? "Finishing…" : "Finish without it"}
              </ShellButton>
              <ShellButton
                disabled={pending !== null}
                onClick={() => {
                  setConfirmingSkip(false);
                }}
                variant="secondary"
              >
                Keep waiting
              </ShellButton>
            </div>
          </div>
        ) : (
          <div className="mt-3 flex flex-wrap gap-2">
            <ShellButton
              disabled={pending !== null}
              onClick={() => {
                void act("affix");
              }}
            >
              {pending === "affix" ? "Affixing…" : "Try again"}
            </ShellButton>
            <ShellButton
              disabled={pending !== null}
              onClick={() => {
                setError(null);
                setConfirmingSkip(true);
              }}
              variant="secondary"
            >
              Finish without e-Meterai
            </ShellButton>
          </div>
        )
      ) : null}
      {error ? (
        <p className="mt-2 font-semibold" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
