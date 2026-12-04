"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/admin-auth";
import { HIDDEN_PAYMENT_METHODS_SETTING_KEY, MANUAL_PAYMENT_METHODS } from "@/lib/payment-methods";

type ActionResult = { success: true } | { success: false; error: string };

const schema = z.array(z.enum(["VIREMENT", "CHEQUE", "CARTE_BANCAIRE", "MOBILE_MONEY"]));

/**
 * 4 déc. 2026 — masque ou réaffiche des modes de paiement sur les pages de
 * paiement (adhésion, supplément de places, inscription à un événement).
 * Virement ou chèque doit rester affiché : sans Evolia activé, ce sont les
 * seuls modes qui fonctionnent.
 */
export async function updateHiddenPaymentMethods(hidden: string[]): Promise<ActionResult> {
  const { userId } = await requireAdmin("parametres");
  const parsed = schema.safeParse(hidden);
  if (!parsed.success) {
    return { success: false, error: "Mode de paiement inconnu." };
  }
  const methods = [...new Set(parsed.data)];
  if (MANUAL_PAYMENT_METHODS.every((m) => methods.includes(m))) {
    return {
      success: false,
      error: "Gardez au moins le virement ou le chèque affiché.",
    };
  }

  const key = HIDDEN_PAYMENT_METHODS_SETTING_KEY;
  const value = methods.join(",");

  await prisma.$transaction([
    prisma.platformSetting.upsert({ where: { key }, create: { key, value }, update: { value } }),
    prisma.auditLog.create({
      data: {
        actorId: userId,
        action: "settings.payment_methods.update",
        targetType: "PlatformSetting",
        targetId: key,
        metadata: { hidden: methods },
      },
    }),
  ]);

  revalidatePath("/admin/parametres");
  revalidatePath("/entreprise/paiement");
  revalidatePath("/entreprises/[id]", "page");
  revalidatePath("/evenements/[id]/inscrire", "page");
  return { success: true };
}
