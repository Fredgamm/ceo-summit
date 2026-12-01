import type { Metadata } from "next";
import type { EvoliaPushStatus } from "@prisma/client";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { prisma } from "@/lib/prisma";
import { requireAdmin, AdminAccessError } from "@/lib/admin-auth";
import { getSignedDownloadUrl } from "@/lib/r2";
import { Badge } from "@/components/ui/badge";
import { CompanyPaymentActions } from "@/components/admin/entreprises/company-payment-actions";
import { PaymentProofViewer } from "@/components/admin/entreprises/payment-proof-viewer";
import { ReassignAdminForm } from "@/components/admin/entreprises/reassign-admin-form";
import { formatAriary, formatDateFr, pluralize } from "@/lib/utils";
import { groupOrderSummary } from "@/lib/company-payment-amount";
import { getEurToArRate } from "@/lib/currency-conversion";
import { isPartnerOffer } from "@/lib/partner-offers";
import { PartnerSettingsForm } from "@/components/admin/partners/partner-settings-form";
import { EvoliaPushResendButton } from "@/components/admin/entreprises/evolia-push-resend-button";
import { isEvoliaPaymentMethod } from "@/lib/payment-methods";
import { COMPANY_PAYMENT_REMINDER_ACTION } from "@/lib/company-payment-reminder";
import { PaymentReminderButton } from "@/components/admin/entreprises/payment-reminder-button";
import { EmailLink, ExternalLink, PhoneLinks } from "@/components/admin/entreprises/contact-links";

export const metadata: Metadata = { title: "Admin — Entreprise" };

const SOCIAL_LABEL: Record<string, string> = {
  linkedin: "LinkedIn",
  facebook: "Facebook",
  instagram: "Instagram",
};

function ContactRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3">
      <dt className="w-24 shrink-0 text-text-muted">{label}</dt>
      <dd className="min-w-0 break-words text-text-mid">{children}</dd>
    </div>
  );
}

const METHOD_LABEL: Record<string, string> = {
  VIREMENT: "Virement bancaire",
  CHEQUE: "Chèque",
  CARTE_BANCAIRE: "Carte bancaire",
  MOBILE_MONEY: "Mobile Money",
};

const EVOLIA_EVENT_LABEL: Record<string, string> = {
  "company.registration.pushed": "Inscription / paiement",
  "company.participants.confirmed": "Liste des participants",
  "payment.confirmed": "Confirmation du paiement (virement, chèque)",
};

const EVOLIA_STATUS: Record<
  EvoliaPushStatus,
  { label: string; variant: "pending" | "active" | "refused" | "draft" }
> = {
  PENDING: { label: "En cours", variant: "pending" },
  SENT: { label: "Reçu", variant: "active" },
  FAILED: { label: "Échec", variant: "refused" },
  // 23 oct. 2026 — Evolia pas encore activé (Paramètres › Intégrations).
  HELD: { label: "Retenu jusqu'à l'activation d'Evolia", variant: "pending" },
  SKIPPED: { label: "Non transmis", variant: "draft" },
};

/** Phase 2 offres/paiement (30 juillet 2026) — détail entreprise + revue paiement. */
export default async function AdminCompanyDetailPage(props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  try {
    await requireAdmin("entreprises");
  } catch (err) {
    if (err instanceof AdminAccessError) redirect("/admin");
    throw err;
  }

  const company = await prisma.company.findUnique({
    where: { id: params.id },
    include: {
      companyAdmin: {
        select: {
          id: true,
          name: true,
          email: true,
          title: true,
          phone: true,
          country: true,
          linkedinUrl: true,
        },
      },
      users: {
        select: { id: true, name: true, email: true, title: true, phone: true, status: true },
      },
      subscription: {
        include: {
          plan: true,
          payments: { orderBy: { createdAt: "desc" }, include: { upsellPlan: true } },
        },
      },
    },
  });
  if (!company) notFound();

  const [evoliaPushes, lastReminder] = await Promise.all([
    prisma.evoliaPush.findMany({
      where: { companyId: company.id },
      orderBy: { createdAt: "desc" },
      take: 20,
    }),
    prisma.auditLog.findFirst({
      where: {
        action: COMPANY_PAYMENT_REMINDER_ACTION,
        targetType: "Company",
        targetId: company.id,
      },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    }),
  ]);
  const awaitingPayment = company.subscription?.status === "PENDING_PAYMENT";
  const groupOrder = company.subscription
    ? groupOrderSummary(
        company.subscription.plan,
        company.subscription.declaredParticipants,
        await getEurToArRate()
      )
    : null;
  const socialLinks = Object.fromEntries(
    Object.entries((company.socialLinks as Record<string, unknown> | null) ?? {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== ""
    )
  );

  // Audit (25 septembre 2026) — tous les paiements en attente, pas seulement
  // le plus récent : un paiement initial et un supplément (ou deux
  // soumissions successives) pouvaient coexister, l'un restant invisible —
  // donc impossible à confirmer ou refuser depuis ce back-office.
  const pendingPayments = (company.subscription?.payments ?? []).filter(
    (p) => p.status === "PENDING"
  );
  // R2 credentials absent (dev sans compte réel) ou tout autre échec de
  // résolution ne doit pas empêcher l'admin de confirmer/refuser le
  // paiement lui-même — seul le lien "voir la preuve" est indisponible.
  const pendingWithProof = await Promise.all(
    pendingPayments.map(async (payment) => {
      let proofUrl: string | null = null;
      // Carte / Mobile Money : pas de preuve, Evolia confirme par webhook.
      if (isEvoliaPaymentMethod(payment.method)) return { payment, proofUrl };
      try {
        proofUrl = await getSignedDownloadUrl(
          process.env.R2_BUCKET_DOCUMENTS ?? "ceo-summit-documents",
          payment.proofFileKey
        );
      } catch (err) {
        console.error("[admin/entreprises] failed to resolve payment proof signed URL", err);
      }
      return { payment, proofUrl };
    })
  );

  return (
    <div className="flex flex-col gap-4">
      <Link href="/admin/entreprises" className="text-sm text-text-muted">
        ← Entreprises
      </Link>

      <div className="rounded-lg border border-border bg-white p-6">
        <h1 className="text-xl font-bold text-navy">{company.name}</h1>
        <p className="text-sm text-text-muted">
          {company.sector} · {company.country} · inscrite le {formatDateFr(company.createdAt)}
        </p>

        {/* 23 nov. 2026 — coordonnées complètes saisies, pour relancer et
            contacter l'entreprise en dehors de la plateforme. */}
        <div className="mt-4 grid gap-6 border-t border-border pt-4 sm:grid-cols-2">
          <div>
            <h2 className="mb-2 text-xs font-bold uppercase text-text-muted">
              Contact (admin entreprise)
            </h2>
            {company.companyAdmin ? (
              <dl className="flex flex-col gap-1.5 text-sm">
                <ContactRow label="Nom">
                  {company.companyAdmin.name}
                  {company.companyAdmin.title && (
                    <span className="text-text-muted"> · {company.companyAdmin.title}</span>
                  )}
                </ContactRow>
                <ContactRow label="E-mail">
                  <EmailLink email={company.companyAdmin.email} />
                </ContactRow>
                <ContactRow label="Téléphone">
                  <PhoneLinks phone={company.companyAdmin.phone} />
                </ContactRow>
                {company.companyAdmin.country && (
                  <ContactRow label="Pays">{company.companyAdmin.country}</ContactRow>
                )}
                {company.companyAdmin.linkedinUrl && (
                  <ContactRow label="LinkedIn">
                    <ExternalLink url={company.companyAdmin.linkedinUrl} />
                  </ContactRow>
                )}
              </dl>
            ) : (
              <p className="text-sm text-text-muted">Aucun admin entreprise.</p>
            )}
          </div>
          <div>
            <h2 className="mb-2 text-xs font-bold uppercase text-text-muted">Entreprise</h2>
            <dl className="flex flex-col gap-1.5 text-sm">
              <ContactRow label="Téléphone">
                <PhoneLinks phone={company.phone} />
              </ContactRow>
              <ContactRow label="Adresse">
                {company.address ? (
                  <span className="whitespace-pre-line">{company.address}</span>
                ) : (
                  <span className="text-text-muted">—</span>
                )}
              </ContactRow>
              <ContactRow label="Site web">
                {company.website ? (
                  <ExternalLink url={company.website} />
                ) : (
                  <span className="text-text-muted">—</span>
                )}
              </ContactRow>
              {Object.entries(socialLinks).map(([network, url]) => (
                <ContactRow key={network} label={SOCIAL_LABEL[network] ?? network}>
                  <ExternalLink url={url} />
                </ContactRow>
              ))}
            </dl>
          </div>
        </div>
        {company.additionalInfo && (
          <div className="mt-4 border-t border-border pt-4 text-sm">
            <h2 className="mb-1 text-xs font-bold uppercase text-text-muted">
              Informations complémentaires
            </h2>
            <p className="whitespace-pre-line text-text-mid">{company.additionalInfo}</p>
          </div>
        )}
      </div>

      <div className="rounded-lg border border-border bg-white p-6">
        <h2 className="mb-3 text-base font-bold text-navy">Réassigner l&apos;admin entreprise</h2>
        <ReassignAdminForm
          companyId={company.id}
          members={company.users}
          currentAdminId={company.companyAdmin?.id ?? null}
        />
      </div>

      <div className="rounded-lg border border-border bg-white p-6">
        <h2 className="mb-3 text-base font-bold text-navy">Abonnement</h2>
        {!company.subscription ? (
          <p className="text-sm text-text-muted">Aucune offre choisie.</p>
        ) : (
          <>
            <p className="text-sm text-text-mid">
              {company.subscription.plan.name} —{" "}
              {groupOrder
                ? `${formatAriary(groupOrder.unitAr)} par participant`
                : formatAriary(company.subscription.plan.priceAr)}
            </p>
            {groupOrder && (
              <p className="text-sm text-text-mid">
                {groupOrder.isMinimum ? "Minimum de l'offre : " : "Effectif déclaré : "}
                {pluralize(groupOrder.participants, "participant")}, soit{" "}
                <strong className="font-semibold text-navy">
                  {formatAriary(groupOrder.totalAr)}
                </strong>
                {company.subscription.plan.priceEur != null && " au cours du jour"}
              </p>
            )}
            <Badge variant={company.subscription.status === "ACTIVE" ? "active" : "pending"}>
              {company.subscription.status}
            </Badge>
            {awaitingPayment && company.companyAdmin && (
              <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-border pt-4">
                <PaymentReminderButton
                  companyId={company.id}
                  companyName={company.name}
                  adminName={company.companyAdmin.name}
                  adminEmail={company.companyAdmin.email}
                />
                <span className="text-xs text-text-muted">
                  {lastReminder
                    ? `Dernière relance : ${formatDateFr(lastReminder.createdAt)}`
                    : "Aucune relance envoyée"}
                </span>
              </div>
            )}
            {isPartnerOffer(company.subscription.plan) && (
              <div className="mt-4 border-t border-border pt-4">
                <h3 className="mb-3 text-sm font-bold text-navy">Partenariat</h3>
                <PartnerSettingsForm
                  companyId={company.id}
                  memberLimit={
                    company.subscription.memberLimit ??
                    company.subscription.plan.maxTeamMembers ??
                    2
                  }
                  counterpart={company.subscription.counterpart ?? ""}
                />
              </div>
            )}
          </>
        )}
      </div>

      {pendingWithProof.map(({ payment, proofUrl }) => (
        <div key={payment.id} className="rounded-lg border border-border bg-white p-6">
          <h2 className="mb-3 text-base font-bold text-navy">
            {payment.upsellQuantity != null
              ? "Supplément de participants à valider"
              : "Paiement à valider"}
          </h2>
          {payment.upsellQuantity == null && company.subscription?.status === "ACTIVE" && (
            <p className="mb-3 rounded-md bg-red-50 p-3 text-sm text-red-800">
              Double paiement possible : l&apos;abonnement est déjà actif (par exemple un paiement
              par carte confirmé par Evolia après que l&apos;entreprise est passée au virement).
              Vérifiez avant de confirmer, et remboursez l&apos;un des deux paiements.
            </p>
          )}
          {payment.upsellQuantity != null && payment.upsellPlan && (
            <p className="mb-3 text-sm text-text-mid">
              {payment.upsellQuantity} × {payment.upsellPlan.name} — n&apos;active pas
              l&apos;abonnement (déjà actif), ajoute {payment.upsellQuantity} place(s) à la
              confirmation.
            </p>
          )}
          <dl className="grid grid-cols-2 gap-3 text-sm">
            <div>
              <dt className="text-xs uppercase text-text-muted">Montant déclaré</dt>
              <dd className="font-semibold text-navy">{formatAriary(payment.amount)}</dd>
            </div>
            <div>
              <dt className="text-xs uppercase text-text-muted">Mode</dt>
              <dd>{METHOD_LABEL[payment.method] ?? payment.method}</dd>
            </div>
            <div>
              <dt className="text-xs uppercase text-text-muted">Soumis le</dt>
              <dd>{formatDateFr(payment.createdAt)}</dd>
            </div>
            {payment.comment && (
              <div className="col-span-2">
                <dt className="text-xs uppercase text-text-muted">Commentaire</dt>
                <dd>{payment.comment}</dd>
              </div>
            )}
          </dl>
          {isEvoliaPaymentMethod(payment.method) ? (
            <p className="mt-3 text-xs text-text-muted">
              Paiement en cours chez Evolia : il sera confirmé automatiquement à réception de leur
              notification. Ne le confirmez à la main que si Evolia vous a confirmé
              l&apos;encaissement par un autre canal.
            </p>
          ) : proofUrl ? (
            <div className="mt-3">
              <PaymentProofViewer url={proofUrl} fileName={payment.proofFileKey} />
            </div>
          ) : (
            <p className="mt-3 text-xs text-text-muted">
              Aperçu de la preuve indisponible (stockage R2 non configuré dans cet environnement).
            </p>
          )}
          <div className="mt-4">
            <CompanyPaymentActions paymentId={payment.id} companyName={company.name} />
          </div>
        </div>
      ))}

      {evoliaPushes.length > 0 && (
        <div className="rounded-lg border border-border bg-white p-6">
          <h2 className="mb-3 text-base font-bold text-navy">Envois à Evolia</h2>
          <ul className="flex flex-col divide-y divide-border text-sm">
            {evoliaPushes.map((push) => {
              const status = EVOLIA_STATUS[push.status];
              return (
                <li key={push.id} className="flex flex-wrap items-center gap-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold text-navy">
                      {EVOLIA_EVENT_LABEL[push.event] ?? push.event}
                    </p>
                    <p className="text-xs text-text-muted">
                      {formatDateFr(push.createdAt)} · {push.attempts} tentative(s)
                      {push.httpStatus != null && ` · HTTP ${push.httpStatus}`}
                    </p>
                    {(push.status === "FAILED" || push.status === "SKIPPED") && push.lastError && (
                      <p className="mt-1 break-words text-xs text-red-700">{push.lastError}</p>
                    )}
                  </div>
                  <Badge variant={status.variant}>{status.label}</Badge>
                  {(push.status === "FAILED" || push.status === "PENDING") && (
                    <EvoliaPushResendButton pushId={push.id} />
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <div className="rounded-lg border border-border bg-white p-6">
        <h2 className="mb-3 text-base font-bold text-navy">Membres ({company.users.length})</h2>
        <div className="flex flex-col gap-2">
          {company.users.map((u) => (
            <div key={u.id} className="flex items-center justify-between gap-3 text-sm">
              <div className="min-w-0">
                <p>
                  {u.name}
                  {u.title && <span className="text-text-muted"> · {u.title}</span>}
                </p>
                <p className="flex flex-wrap gap-x-3 text-xs">
                  <EmailLink email={u.email} />
                  {u.phone && <PhoneLinks phone={u.phone} />}
                </p>
              </div>
              <Badge variant={u.status === "ACTIVE" ? "active" : "pending"}>{u.status}</Badge>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
