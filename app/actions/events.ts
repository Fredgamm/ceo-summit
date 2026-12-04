"use server";

import { z } from "zod";

import { prisma } from "@/lib/prisma";
import {
  withEventRegistrationLock,
  RegistrationLockBusyError,
} from "@/lib/event-registration-lock";
import { sendTransactionalEmail } from "@/lib/resend";
import { resolveEmail } from "@/lib/email-template-resolver";
import { getViewerTierFromCompany } from "@/lib/plan-access";
import { requireViewer } from "@/lib/require-viewer";
import { getActivePlans } from "@/lib/plans-query";
import { formatDateFr, meetsMinTier } from "@/lib/utils";
import { getEurToArRate } from "@/lib/currency-conversion";
import {
  HIDDEN_PAYMENT_METHOD_MESSAGE,
  eventPaymentChoices,
  type EventPaymentChoice,
} from "@/lib/payment-methods";
import { getHiddenPaymentMethods } from "@/lib/payment-visibility";

type ActionResult<T = undefined> = { success: true; data: T } | { success: false; error: string };

class EventFullError extends Error {}

const registerSchema = z.object({
  eventId: z.string().min(1),
  paymentMethod: z.enum(["VIREMENT", "MOBILE_MONEY"]).optional(),
});

/**
 * E3-T03 — inscription à un événement + choix du mode de paiement.
 * Ref: BACKLOG_DEV.md E3-T03 + phase3 wireframes (inscription-evenement.html,
 * simplifié au périmètre backlog : pas de formules/options additionnelles,
 * pas d'accompagnants — ces éléments du wireframe ne sont pas dans le
 * schéma ni dans les critères d'acceptation actuels).
 */
export async function registerForEvent(
  eventId: string,
  paymentMethod?: "VIREMENT" | "MOBILE_MONEY"
): Promise<ActionResult<{ registrationId: string }>> {
  const parsed = registerSchema.safeParse({ eventId, paymentMethod });
  if (!parsed.success) {
    return { success: false, error: "Requête invalide." };
  }

  const viewerResult = await requireViewer();
  if (!viewerResult.success) return viewerResult;
  const { viewer } = viewerResult;

  const [event, existing] = await Promise.all([
    prisma.event.findUnique({ where: { id: eventId } }),
    prisma.eventRegistration.findUnique({
      where: { eventId_userId: { eventId, userId: viewer.id } },
    }),
  ]);

  if (!event || event.status !== "PUBLISHED") {
    return { success: false, error: "Cet événement n'est pas disponible à l'inscription." };
  }
  if (event.date < new Date()) {
    return { success: false, error: "Cet événement est déjà passé." };
  }
  /**
   * Phase 2quater — un évènement avec des offres configurées (`Plan.eventId`)
   * remplace ce mécanisme d'inscription à prix unique (voir la même note sur
   * `/evenements/[id]`) : sans ce garde-fou, ce chemin restait joignable
   * directement (URL, favori posé avant la création des offres) et
   * contournait entièrement le système multi-paliers, au prix figé de
   * `Event.price` — exactement le double mécanisme que ce commentaire
   * ailleurs dit vouloir éviter.
   */
  const eventOffers = await getActivePlans({ selfServiceOnly: true, eventId: event.id });
  if (eventOffers.length > 0) {
    return {
      success: false,
      error: "Cet évènement se réserve via une offre — voir les options sur sa fiche.",
    };
  }
  if (!meetsMinTier(getViewerTierFromCompany(viewer.company), event.minTier)) {
    return {
      success: false,
      error: "Votre niveau de membership ne donne pas accès à cet événement.",
    };
  }
  if (existing && existing.status !== "CANCELLED") {
    return { success: false, error: "Vous êtes déjà inscrit(e) à cet événement." };
  }

  const isFree = event.price === 0;
  const method = isFree ? ("INCLUS" as const) : parsed.data.paymentMethod;
  if (!isFree && !method) {
    return { success: false, error: "Choisissez un mode de paiement." };
  }
  // 4 déc. 2026 — mode masqué par l'admin (page restée ouverte avant le changement).
  if (
    !isFree &&
    method &&
    !eventPaymentChoices(await getHiddenPaymentMethods()).includes(method as EventPaymentChoice)
  ) {
    return { success: false, error: HIDDEN_PAYMENT_METHOD_MESSAGE };
  }

  // Rapport QA du 7 oct. 2026 (§4.2) — taux du jour, pour l'export en euros.
  const eurToArRate = isFree ? null : await getEurToArRate();
  let registration: { id: string };
  try {
    registration = await withEventRegistrationLock(eventId, async () => {
      const takenSpots = await prisma.eventRegistration.count({
        where: { eventId, status: { in: ["CONFIRMED", "PENDING_PAYMENT"] } },
      });
      if (takenSpots >= event.capacity) {
        throw new EventFullError();
      }

      const registrationData = {
        status: isFree ? ("CONFIRMED" as const) : ("PENDING_PAYMENT" as const),
        paymentStatus: isFree ? ("PAID" as const) : ("PENDING" as const),
        paymentMethod: method,
        eurToArRate,
      };
      // Une inscription annulée garde sa ligne (unicité eventId + userId) :
      // se réinscrire la réactive au lieu d'en créer une seconde.
      if (existing) {
        return prisma.eventRegistration.update({
          where: { id: existing.id },
          data: registrationData,
        });
      }
      return prisma.eventRegistration.create({
        data: { eventId, userId: viewer.id, ...registrationData },
      });
    });
  } catch (err) {
    if (err instanceof EventFullError)
      return { success: false, error: "Cet événement est complet." };
    if (err instanceof RegistrationLockBusyError) return { success: false, error: err.message };
    throw err;
  }

  try {
    const registrationKey =
      method === "VIREMENT" ? "event-registration-pending-payment" : "event-registration";
    const resolvedEmail = await resolveEmail(registrationKey, {
      memberName: viewer.name,
      eventTitle: event.title,
      eventDateLabel: formatDateFr(event.date, event.timezone),
      eventLocation: event.isOnline ? "En ligne" : event.location,
    });
    if (resolvedEmail) await sendTransactionalEmail({ to: viewer.email, ...resolvedEmail });
  } catch (err) {
    // L'inscription est déjà enregistrée à ce stade — un échec d'envoi ne
    // doit pas faire échouer l'action (même bug de classe que celui
    // corrigé sur signup() le 1er août 2026).
    console.error("[registerForEvent] failed to send confirmation email", err);
  }

  if (method === "VIREMENT" && process.env.ADMIN_ALERT_EMAIL) {
    try {
      const resolvedAdminEmail = await resolveEmail("admin-event-payment-alert", {
        memberName: viewer.name,
        memberEmail: viewer.email,
        eventTitle: event.title,
        amount: `${new Intl.NumberFormat("fr-FR").format(event.price)} Ar`,
      });
      if (resolvedAdminEmail)
        await sendTransactionalEmail({ to: process.env.ADMIN_ALERT_EMAIL, ...resolvedAdminEmail });
    } catch (err) {
      console.error("[registerForEvent] failed to send admin alert email", err);
    }
  }

  return { success: true, data: { registrationId: registration.id } };
}

/**
 * Sprint de correction (5 août 2026, EX-T01) — un membre inscrit n'avait
 * auparavant aucun moyen de se désinscrire lui-même. `RegistrationStatus.
 * CANCELLED` existait déjà dans le schéma mais n'était jamais posé nulle
 * part. Ne rembourse pas automatiquement un paiement déjà effectué (virement/
 * mobile money hors plateforme, sans passerelle de paiement en ligne) — un
 * remboursement reste, comme le paiement lui-même, une démarche manuelle
 * avec l'équipe CEO Summit.
 */
export async function cancelEventRegistration(eventId: string): Promise<ActionResult> {
  // Audit sécurité (25 septembre 2026) — même relecture du statut en base que
  // registerForEvent (voir lib/require-viewer.ts).
  const viewerResult = await requireViewer();
  if (!viewerResult.success) return viewerResult;
  const { viewer } = viewerResult;

  const event = await prisma.event.findUnique({ where: { id: eventId } });
  if (!event) return { success: false, error: "Événement introuvable." };
  if (event.date < new Date()) {
    return { success: false, error: "Impossible d'annuler une inscription à un évènement passé." };
  }

  const registration = await prisma.eventRegistration.findUnique({
    where: { eventId_userId: { eventId, userId: viewer.id } },
  });
  if (!registration)
    return { success: false, error: "Vous n'êtes pas inscrit(e) à cet évènement." };
  if (registration.status === "CANCELLED") {
    return { success: false, error: "Cette inscription est déjà annulée." };
  }

  await prisma.eventRegistration.update({
    where: { id: registration.id },
    data: { status: "CANCELLED" },
  });

  return { success: true, data: undefined };
}
