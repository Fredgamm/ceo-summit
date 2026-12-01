import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { requireAdmin, AdminAccessError } from "@/lib/admin-auth";
import { prisma } from "@/lib/prisma";
import { availableUntilToDay } from "@/lib/plan-availability";
import { duplicatePlanName, duplicatePlanSlug } from "@/lib/plan-duplicate";
import { PlanForm, type PlanFormValues } from "@/components/admin/plans/plan-form";

export const metadata: Metadata = { title: "Admin — Nouvelle offre" };

/**
 * `?depuis=<id>` (1er déc. 2026) : duplication d'une offre existante. Le
 * formulaire de création est prérempli avec ses valeurs ; la copie est
 * désactivée par défaut pour ne pas apparaître à l'inscription avant que
 * l'admin l'ait relue.
 */
export default async function NewPlanPage(props: { searchParams: Promise<{ depuis?: string }> }) {
  try {
    await requireAdmin("plans");
  } catch (err) {
    if (err instanceof AdminAccessError) redirect("/admin");
    throw err;
  }

  const { depuis } = await props.searchParams;

  const [events, source] = await Promise.all([
    prisma.event.findMany({
      where: { status: { not: "CANCELLED" } },
      orderBy: { date: "desc" },
      select: { id: true, title: true },
    }),
    depuis
      ? prisma.plan.findUnique({
          where: { id: depuis },
          include: { event: { select: { timezone: true } } },
        })
      : null,
  ]);

  let initialValues: Partial<PlanFormValues> | undefined;
  if (source) {
    const similarSlugs = await prisma.plan.findMany({
      where: { slug: { startsWith: `${source.slug.slice(0, 60)}` } },
      select: { slug: true },
    });
    initialValues = {
      name: duplicatePlanName(source.name),
      slug: duplicatePlanSlug(
        source.slug,
        similarSlugs.map((p) => p.slug)
      ),
      description: source.description ?? "",
      pricingMode: source.pricingMode ?? "FIXED_BUNDLE",
      priceAr: source.priceAr,
      priceEur: source.priceEur,
      minParticipants: source.minParticipants,
      maxTeamMembers: source.maxTeamMembers,
      eligibilityNote: source.eligibilityNote ?? "",
      isActive: false,
      isSelfService: source.isSelfService,
      isUpsell: source.isUpsell,
      displayOrder: source.displayOrder + 1,
      eventId: source.eventId ?? "",
      availableUntil: availableUntilToDay(source.availableUntil, source.event?.timezone),
    };
  }

  return (
    <div>
      <h1 className="mb-1 text-xl font-bold text-navy">
        {source ? `Dupliquer « ${source.name} »` : "Créer une offre"}
      </h1>
      {source && (
        <p className="mb-4 max-w-[560px] text-sm text-text-muted">
          Le formulaire reprend toutes les valeurs de l&apos;offre d&apos;origine. Ajustez le nom,
          le slug et le prix, puis créez l&apos;offre. Elle est enregistrée désactivée : activez-la
          quand elle est prête à être proposée.
        </p>
      )}
      {!source && <div className="mb-3" />}
      <PlanForm mode="create" events={events} initialValues={initialValues} />
    </div>
  );
}
