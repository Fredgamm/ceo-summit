"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import type { PaymentMethod } from "@prisma/client";
import { toast } from "sonner";

import { updateHiddenPaymentMethods } from "@/app/actions/admin-payment-methods";
import {
  MANUAL_PAYMENT_METHODS,
  PAYMENT_METHOD_OPTIONS,
  isEvoliaPaymentMethod,
} from "@/lib/payment-methods";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";

const HINTS: Record<PaymentMethod, string> = {
  CARTE_BANCAIRE: "Via Evolia",
  MOBILE_MONEY: "Via Evolia : MVola, Orange Money…",
  VIREMENT: "Preuve validée par l'équipe",
  CHEQUE: "Preuve validée par l'équipe",
};

/**
 * 4 déc. 2026 — modes de paiement affichés aux entreprises. Voir
 * lib/payment-methods.ts (HIDDEN_PAYMENT_METHODS_SETTING_KEY).
 */
export function PaymentMethodsSettings({
  hidden,
  evoliaLive,
}: {
  hidden: PaymentMethod[];
  evoliaLive: boolean;
}) {
  const router = useRouter();
  const [saving, setSaving] = React.useState(false);

  async function toggle(method: PaymentMethod, show: boolean) {
    const next = show ? hidden.filter((m) => m !== method) : [...hidden, method];
    setSaving(true);
    try {
      const result = await updateHiddenPaymentMethods(next);
      if (!result.success) {
        toast.error(result.error);
        return;
      }
      const label = PAYMENT_METHOD_OPTIONS.find((o) => o.value === method)?.label ?? method;
      toast.success(show ? `${label} : affiché.` : `${label} : masqué.`);
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="rounded-lg border border-border bg-white p-5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-bold text-navy">Modes de paiement affichés</h3>
        <Badge variant={hidden.length > 0 ? "draft" : "active"}>
          {hidden.length > 0 ? `${hidden.length} masqué(s)` : "Tous affichés"}
        </Badge>
      </div>
      <p className="mb-4 mt-1 text-xs text-text-muted">
        Un mode décoché n&apos;est plus proposé aux entreprises : paiement de l&apos;adhésion,
        supplément de places et inscription à un événement. Les paiements déjà en cours ne changent
        pas. Le virement ou le chèque doit rester affiché.
      </p>
      <ul className="flex flex-col gap-2.5">
        {PAYMENT_METHOD_OPTIONS.map(({ value, label }) => {
          const shown = !hidden.includes(value);
          const id = `payment-method-${value}`;
          // Décocher le dernier mode manuel restant est refusé : on le bloque ici aussi.
          const lastManual =
            shown &&
            MANUAL_PAYMENT_METHODS.includes(value) &&
            MANUAL_PAYMENT_METHODS.filter((m) => !hidden.includes(m)).length === 1;
          return (
            <li key={value} className="flex items-start gap-2.5">
              <input
                id={id}
                type="checkbox"
                className="mt-0.5 h-4 w-4 accent-navy"
                checked={shown}
                disabled={saving || lastManual}
                onChange={(e) => toggle(value, e.target.checked)}
              />
              <Label htmlFor={id} className="cursor-pointer">
                <span className="block">{label}</span>
                <span className="block text-xs font-normal text-text-muted">
                  {HINTS[value]}
                  {isEvoliaPaymentMethod(value) &&
                    !evoliaLive &&
                    " — pas proposé tant qu'Evolia n'est pas activé"}
                </span>
              </Label>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
