import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import QRCode from "qrcode";

import { prisma } from "@/lib/prisma";
import { requireAdmin, AdminAccessError } from "@/lib/admin-auth";
import { getPlanShareUrl } from "@/lib/plan-share";
import { PlanForm } from "@/components/admin/plans/plan-form";
import { availableUntilToDay } from "@/lib/plan-availability";
import { PlanShareButton } from "@/components/admin/plans/plan-share-button";
import { Button } from "@/components/ui/button";

export const metadata: Metadata = { title: "Admin — Éditer une offre" };

export default async function EditPlanPage(props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  try {
    await requireAdmin("plans");
  } catch (err) {
    if (err instanceof AdminAccessError) redirect("/admin");
    throw err;
  }

  const plan = await prisma.plan.findUnique({
    where: { id: params.id },
    include: { event: { select: { timezone: true } } },
  });
  if (!plan) notFound();

  const shareUrl = plan.isActive && plan.isSelfService ? getPlanShareUrl(plan.slug) : null;
  const qrCodeDataUrl = shareUrl
    ? await QRCode.toDataURL(shareUrl, { width: 180, margin: 1 })
    : null;

  const events = await prisma.event.findMany({
    where: { status: { not: "CANCELLED" } },
    orderBy: { date: "desc" },
    select: { id: true, title: true },
  });

  return (
    <div>
      <div className="mb-4 flex items-center justify-between">
        <h1 className="text-xl font-bold text-navy">Éditer {plan.name}</h1>
        <div className="flex items-center gap-2">
          <Button asChild variant="outline" size="sm">
            <Link href={`/admin/plans/nouveau?depuis=${plan.id}`}>Dupliquer</Link>
          </Button>
          {shareUrl && qrCodeDataUrl && (
            <PlanShareButton url={shareUrl} qrCodeDataUrl={qrCodeDataUrl} />
          )}
        </div>
      </div>
      <PlanForm
        mode="edit"
        events={events}
        planId={plan.id}
        initialValues={{
          name: plan.name,
          slug: plan.slug,
          description: plan.description ?? "",
          pricingMode: plan.pricingMode ?? "FIXED_BUNDLE",
          priceAr: plan.priceAr,
          priceEur: plan.priceEur,
          minParticipants: plan.minParticipants,
          maxTeamMembers: plan.maxTeamMembers,
          eligibilityNote: plan.eligibilityNote ?? "",
          isActive: plan.isActive,
          isSelfService: plan.isSelfService,
          isUpsell: plan.isUpsell,
          displayOrder: plan.displayOrder,
          eventId: plan.eventId ?? "",
          availableUntil: availableUntilToDay(plan.availableUntil, plan.event?.timezone),
        }}
      />
    </div>
  );
}
