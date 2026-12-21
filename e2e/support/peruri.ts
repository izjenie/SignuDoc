import { e2ePeruriUrl } from "../../playwright.config";

// What the stand-in for Peruri's e-Meterai service does next, and what it
// was asked so far. See e2e/support/peruri-stand-in.ts.

type PeruriState = {
  calls: string[];
  quota: number;
  serialNumbers: string[];
};

/** Sets the e-Meterai left in the account. */
export async function setPeruriQuota(quota: number): Promise<void> {
  const response = await fetch(`${e2ePeruriUrl}/control`, {
    body: JSON.stringify({ quota }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });

  if (!response.ok) {
    throw new Error(`The Peruri stand-in refused: ${String(response.status)}`);
  }
}

export async function readPeruriState(): Promise<PeruriState> {
  const response = await fetch(`${e2ePeruriUrl}/control`);

  return ((await response.json()) as { state: PeruriState }).state;
}
