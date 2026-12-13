"use client";

import { useEffect, useRef, useState } from "react";
import { AUTO_PURCHASE_POLICY as policy } from "@/lib/services/auto-purchase-policy";

const endpoint = "/api/billing/credits/auto-purchase";
const terms = {
  policyVersion: policy.version, packKey: policy.packKey, credits: policy.credits,
  amountMinor: policy.amountMinor, currency: policy.currency, threshold: policy.threshold,
};

async function update(body: object) {
  const response = await fetch(endpoint, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? "Auto-purchase could not be updated.");
  return result as { consentId?: string; url?: string };
}

export default function AutoPurchaseSettings({ setupSessionId }: { setupSessionId?: string }) {
  const [consentId, setConsentId] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  const finalized = useRef(false);

  useEffect(() => {
    if (finalized.current) return;
    finalized.current = true;
    async function load() {
      try {
        if (setupSessionId) {
          const result = await update({ action: "finish", sessionId: setupSessionId });
          setConsentId(result.consentId ?? null);
          const current = new URL(window.location.href);
          current.searchParams.delete("autoPurchaseSetup");
          window.history.replaceState(null, "", current);
          return;
        }
        const response = await fetch(endpoint, { cache: "no-store" });
        if (!response.ok) throw new Error("Auto-purchase settings are unavailable for this account.");
        const result = await response.json() as { consentId: string | null };
        setConsentId(result.consentId);
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : "Auto-purchase settings could not be loaded.");
      } finally { setPending(false); }
    }
    void load();
  }, [setupSessionId]);

  async function submit() {
    setPending(true);
    setError("");
    try {
      if (consentId) {
        await update({ action: "revoke", consentId });
        setConsentId(null);
        setAccepted(false);
      } else {
        const result = await update({ action: "begin", accept: accepted, terms });
        if (result.url) window.location.assign(result.url);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Auto-purchase could not be updated.");
    } finally { setPending(false); }
  }

  const price = new Intl.NumberFormat("en-US", { style: "currency", currency: policy.currency }).format(policy.amountMinor / 100);
  return (
    <section className="mx-auto my-8 max-w-7xl px-6 lg:px-8" aria-labelledby="auto-purchase-label">
      <h2 id="auto-purchase-label" className="text-xl font-semibold">Automatic credit purchases</h2>
      <p className="mt-2 text-sm text-slate-300">
        Starter adds {policy.credits} credits for {price} when available credits reach {policy.threshold} or fewer.
      </p>
      {!consentId && (
        <label className="mt-4 flex items-center gap-2 text-sm">
          <input type="checkbox" checked={accepted} onChange={(event) => setAccepted(event.target.checked)} />
          I authorize these purchases using the card I select in Stripe.
        </label>
      )}
      <button className="mt-4 rounded-lg border border-teal-400 px-4 py-2 text-sm text-teal-100 disabled:opacity-50"
        type="button" disabled={pending || (!consentId && !accepted)} onClick={() => void submit()}>
        {consentId ? "Revoke auto-purchase authorization" : "Continue to Stripe setup"}
      </button>
      {error && <p role="alert" className="mt-3 text-sm text-rose-300">{error}</p>}
    </section>
  );
}
