import type { PaymentMethod } from "@prisma/client";

export const PAYMENT_METHOD_OPTIONS: { value: PaymentMethod; label: string }[] = [
  { value: "VIREMENT", label: "Virement bancaire" },
  { value: "CHEQUE", label: "Chèque" },
  { value: "CARTE_BANCAIRE", label: "Carte bancaire" },
  { value: "MOBILE_MONEY", label: "Mobile Money" },
];

/**
 * 3 septembre 2026 — carte bancaire et mobile money passeront par Evolia
 * (redirection, pas de preuve à uploader), mais ce pont n'est pas encore
 * construit côté Evolia (conception/11 §3, en attente de leur réponse) :
 * en attendant, ces deux méthodes restent sélectionnables mais ne mènent
 * à aucun parcours de paiement fonctionnel — seuls virement et chèque
 * (validation manuelle par preuve) sont opérationnels aujourd'hui. Même
 * règle partout où un mode de paiement se choisit (paiement initial,
 * supplément de places).
 */
export const EVOLIA_PAYMENT_METHODS: PaymentMethod[] = ["CARTE_BANCAIRE", "MOBILE_MONEY"];

export function isEvoliaPaymentMethod(method: PaymentMethod): boolean {
  return EVOLIA_PAYMENT_METHODS.includes(method);
}

/**
 * 4 déc. 2026 — l'admin peut masquer un mode de paiement (Admin › Paramètres,
 * onglet Tarifs & Règles), par exemple le Mobile Money tant qu'Orange Money
 * n'est pas prêt chez Evolia. Valeur du réglage : les modes masqués, séparés
 * par des virgules. Lecture côté serveur : lib/payment-visibility.ts.
 */
export const HIDDEN_PAYMENT_METHODS_SETTING_KEY = "payments.hidden_methods";

/** Modes « hors Evolia » : il en faut toujours au moins un d'affiché. */
export const MANUAL_PAYMENT_METHODS: PaymentMethod[] = ["VIREMENT", "CHEQUE"];

export function parseHiddenPaymentMethods(value: string | null | undefined): PaymentMethod[] {
  if (!value) return [];
  const known = PAYMENT_METHOD_OPTIONS.map((o) => o.value);
  return value
    .split(",")
    .map((v) => v.trim())
    .filter((v): v is PaymentMethod => known.includes(v as PaymentMethod));
}

/**
 * Le mode est-il proposé à l'entreprise ? Il faut qu'il ne soit pas masqué
 * par l'admin et, pour la carte et le Mobile Money, qu'Evolia soit activé.
 */
export function isPaymentMethodOffered(
  method: PaymentMethod,
  { evoliaLive, hidden }: { evoliaLive: boolean; hidden: PaymentMethod[] }
): boolean {
  if (hidden.includes(method)) return false;
  return evoliaLive || !isEvoliaPaymentMethod(method);
}

export type EventPaymentChoice = "VIREMENT" | "MOBILE_MONEY";

/**
 * Modes proposés à l'inscription à un événement payant (virement ou Mobile
 * Money, sans Evolia). Si l'admin a masqué les deux, le virement reste
 * proposé : l'inscription ne doit jamais se retrouver sans mode.
 */
export function eventPaymentChoices(hidden: PaymentMethod[]): EventPaymentChoice[] {
  const choices = (["MOBILE_MONEY", "VIREMENT"] as const).filter((m) => !hidden.includes(m));
  return choices.length > 0 ? [...choices] : ["VIREMENT"];
}

export const HIDDEN_PAYMENT_METHOD_MESSAGE =
  "Ce mode de paiement n'est pas proposé pour le moment. Choisissez-en un autre.";

/**
 * Motif réservé d'un paiement annulé par l'entreprise (et non refusé par
 * l'admin) : une confirmation tardive d'Evolia reste acceptée pour lui
 * (voir `reviveCancelledEvoliaPayment`), le membre ayant bien payé.
 */
export const CANCELLED_BY_COMPANY_REASON =
  "Annulé par l'entreprise — changement de mode de paiement.";

/**
 * 21 oct. 2026 — motif réservé d'un paiement qu'Evolia signale annulé ou
 * refusé (`payment.failed`). Même traitement qu'une annulation par
 * l'entreprise : une confirmation tardive reste honorée.
 */
export const FAILED_AT_EVOLIA_REASON = "Paiement annulé ou refusé chez Evolia.";

/**
 * Paiement annulé parce qu'Evolia n'a pas répondu à l'envoi de l'inscription
 * (startEvoliaCollection). Evolia a pu l'enregistrer malgré tout : si le
 * client paie, sa confirmation reste acceptée (23 oct. 2026).
 */
export const EVOLIA_PUSH_FAILED_REASON = "Transmission à Evolia impossible — paiement non lancé.";

/** Motifs de refus après lesquels une confirmation d'Evolia reste acceptée. */
export const REVIVABLE_EVOLIA_REASONS = [
  CANCELLED_BY_COMPANY_REASON,
  FAILED_AT_EVOLIA_REASON,
  EVOLIA_PUSH_FAILED_REASON,
];
