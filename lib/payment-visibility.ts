import type { PaymentMethod } from "@prisma/client";

import { prisma } from "@/lib/prisma";
import {
  HIDDEN_PAYMENT_METHODS_SETTING_KEY,
  parseHiddenPaymentMethods,
} from "@/lib/payment-methods";

/**
 * 4 déc. 2026 — modes de paiement masqués par l'admin (voir
 * lib/payment-methods.ts). Aucun réglage enregistré : tout est affiché.
 */
export async function getHiddenPaymentMethods(): Promise<PaymentMethod[]> {
  const row = await prisma.platformSetting.findUnique({
    where: { key: HIDDEN_PAYMENT_METHODS_SETTING_KEY },
  });
  return parseHiddenPaymentMethods(row?.value);
}
