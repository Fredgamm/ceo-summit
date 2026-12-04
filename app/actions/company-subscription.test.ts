import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/currency-conversion", () => ({ getEurToArRate: vi.fn().mockResolvedValue(5000) }));
vi.mock("@/lib/require-viewer", () => ({ requireViewer: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    company: { findUnique: vi.fn() },
    plan: { findUnique: vi.fn() },
    companySubscription: {
      upsert: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    auditLog: { create: vi.fn() },
    companyPayment: {
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
    },
    $transaction: vi.fn(),
    emailTemplateOverride: { findUnique: vi.fn().mockResolvedValue(null) },
  },
}));

vi.mock("@/lib/resend", () => ({ sendTransactionalEmail: vi.fn().mockResolvedValue({}) }));
// Evolia activé par défaut : carte et Mobile Money disponibles.
vi.mock("@/lib/evolia-config", () => ({ isEvoliaLive: vi.fn(async () => true) }));
vi.mock("@/lib/payment-visibility", () => ({ getHiddenPaymentMethods: vi.fn(async () => []) }));
vi.mock("@/lib/evolia", () => ({
  pushRegistrationToEvolia: vi.fn().mockResolvedValue(true),
  evoliaPaymentUrl: (ref: string) => `https://evolia.test/pay/${ref}`,
}));

import { requireViewer } from "@/lib/require-viewer";
import { sendTransactionalEmail } from "@/lib/resend";
import { prisma } from "@/lib/prisma";
import { pushRegistrationToEvolia } from "@/lib/evolia";
import { isEvoliaLive } from "@/lib/evolia-config";
import { getHiddenPaymentMethods } from "@/lib/payment-visibility";
import {
  selectPlan,
  submitPaymentProof,
  purchaseUpsellSeats,
  cancelPendingEvoliaPayment,
  retryEvoliaPayment,
} from "./company-subscription";
import { FAILED_AT_EVOLIA_REASON } from "@/lib/payment-methods";

const SESSION = {
  success: true,
  viewer: { id: "admin_user_1", emailVerifiedAt: new Date("2026-10-01") },
} as never;

describe("selectPlan", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireViewer).mockResolvedValue(SESSION);
    vi.mocked(prisma.company.findUnique).mockResolvedValue({
      id: "company_1",
      companyAdminId: "admin_user_1",
      subscription: null,
    } as never);
    vi.mocked(prisma.plan.findUnique).mockResolvedValue({
      id: "plan_1",
      isActive: true,
      isSelfService: true,
      isUpsell: false,
    } as never);
  });

  it("resets extraSeats when switching or renewing (fresh subscription)", async () => {
    await selectPlan("company_1", "plan_1");
    expect(prisma.companySubscription.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ planId: "plan_1", extraSeats: 0 }),
      })
    );
  });

  it.each([
    ["a sponsoring (non self-service) plan", { isSelfService: false, isUpsell: false }],
    ["an upsell-only plan", { isSelfService: true, isUpsell: true }],
  ])("rejects %s", async (_label, flags) => {
    vi.mocked(prisma.plan.findUnique).mockResolvedValue({
      id: "plan_1",
      isActive: true,
      ...flags,
    } as never);

    const result = await selectPlan("company_1", "plan_1");
    expect(result).toEqual({ success: false, error: "Offre invalide." });
    expect(prisma.companySubscription.upsert).not.toHaveBeenCalled();
  });

  it("upserts a PENDING_PAYMENT subscription", async () => {
    const result = await selectPlan("company_1", "plan_1");
    expect(result.success).toBe(true);
    expect(prisma.companySubscription.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { companyId: "company_1" },
        create: expect.objectContaining({ planId: "plan_1", status: "PENDING_PAYMENT" }),
      })
    );
  });

  it("rejects an inactive plan", async () => {
    vi.mocked(prisma.plan.findUnique).mockResolvedValue({
      id: "plan_1",
      isActive: false,
    } as never);

    const result = await selectPlan("company_1", "plan_1");
    expect(result.success).toBe(false);
    expect(prisma.companySubscription.upsert).not.toHaveBeenCalled();
  });

  it("rejects when a subscription is already ACTIVE", async () => {
    vi.mocked(prisma.company.findUnique).mockResolvedValue({
      id: "company_1",
      companyAdminId: "admin_user_1",
      subscription: { id: "sub_1", status: "ACTIVE", plan: { event: null } },
    } as never);

    const result = await selectPlan("company_1", "plan_1");
    expect(result.success).toBe(false);
  });

  it("rejects a caller who isn't the company admin", async () => {
    vi.mocked(prisma.company.findUnique).mockResolvedValue({
      id: "company_1",
      companyAdminId: "someone_else",
      subscription: null,
    } as never);

    const result = await selectPlan("company_1", "plan_1");
    expect(result.success).toBe(false);
  });

  it("allows re-selecting once an event-tied ACTIVE subscription's edition has passed (RG-12), persisting EXPIRED", async () => {
    vi.mocked(prisma.company.findUnique).mockResolvedValue({
      id: "company_1",
      companyAdminId: "admin_user_1",
      subscription: {
        id: "sub_1",
        status: "ACTIVE",
        plan: { event: { date: new Date("2020-01-01") } },
      },
    } as never);

    const result = await selectPlan("company_1", "plan_2");

    expect(result.success).toBe(true);
    expect(prisma.companySubscription.update).toHaveBeenCalledWith({
      where: { id: "sub_1" },
      data: { status: "EXPIRED" },
    });
  });

  it("rejects switching while PENDING_REVIEW (RG-11 révisée) — must wait for the admin's decision", async () => {
    vi.mocked(prisma.company.findUnique).mockResolvedValue({
      id: "company_1",
      companyAdminId: "admin_user_1",
      subscription: { id: "sub_1", status: "PENDING_REVIEW", plan: { event: null } },
    } as never);

    const result = await selectPlan("company_1", "plan_2");

    expect(result.success).toBe(false);
    expect(prisma.companyPayment.updateMany).not.toHaveBeenCalled();
    expect(prisma.companySubscription.upsert).not.toHaveBeenCalled();
  });

  it("does not touch payments when switching from PENDING_PAYMENT (no proof submitted yet)", async () => {
    vi.mocked(prisma.company.findUnique).mockResolvedValue({
      id: "company_1",
      companyAdminId: "admin_user_1",
      subscription: { id: "sub_1", status: "PENDING_PAYMENT", plan: { event: null } },
    } as never);

    await selectPlan("company_1", "plan_2");
    expect(prisma.companyPayment.updateMany).not.toHaveBeenCalled();
  });
});

describe("submitPaymentProof", () => {
  const VALID_INPUT = {
    method: "VIREMENT" as const,
    proofFileKey: "company-payments/admin_user_1/proof.pdf",
    comment: "",
    declaredParticipants: 10,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireViewer).mockResolvedValue(SESSION);
    vi.mocked(prisma.companySubscription.findUnique).mockResolvedValue({
      id: "sub_1",
      companyId: "company_1",
      status: "PENDING_PAYMENT",
      company: { companyAdminId: "admin_user_1", name: "Rakoto Holding" },
      plan: { priceAr: 2_250_000, minParticipants: 10, pricingMode: "PER_PARTICIPANT" },
    } as never);
    // Transaction interactive : l'abonnement ne passe en revue qu'une fois.
    vi.mocked(prisma.$transaction).mockImplementation((async (fn: (tx: unknown) => unknown) =>
      fn(prisma)) as never);
    vi.mocked(prisma.companySubscription.updateMany).mockResolvedValue({ count: 1 } as never);
    vi.mocked(prisma.companyPayment.create).mockResolvedValue({ id: "payment_1" } as never);
    // Aucun paiement antérieur engagé (date limite des offres).
    vi.mocked(prisma.companyPayment.findFirst).mockResolvedValue(null);
  });

  it("refuses any payment while the manager's address is unconfirmed (14 oct. 2026)", async () => {
    vi.mocked(requireViewer).mockResolvedValue({
      success: true,
      viewer: { id: "admin_user_1", emailVerifiedAt: null },
    } as never);

    const result = await submitPaymentProof("sub_1", VALID_INPUT);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/Confirmez d'abord votre adresse/);
    expect(prisma.companySubscription.findUnique).not.toHaveBeenCalled();
  });

  it("refuses a card payment while Evolia is not activated (nothing reaches Evolia)", async () => {
    vi.mocked(isEvoliaLive).mockResolvedValueOnce(false);

    const result = await submitPaymentProof("sub_1", { ...VALID_INPUT, method: "CARTE_BANCAIRE" });

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/réglez par virement ou par chèque/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(pushRegistrationToEvolia).not.toHaveBeenCalled();
  });

  it("refuses a payment method the admin has hidden (nothing reaches Evolia)", async () => {
    vi.mocked(getHiddenPaymentMethods).mockResolvedValueOnce(["MOBILE_MONEY"]);

    const result = await submitPaymentProof("sub_1", { ...VALID_INPUT, method: "MOBILE_MONEY" });

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/pas proposé pour le moment/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(pushRegistrationToEvolia).not.toHaveBeenCalled();
  });

  it("still accepts a bank transfer while Evolia is not activated", async () => {
    vi.mocked(isEvoliaLive).mockResolvedValue(false);

    const result = await submitPaymentProof("sub_1", VALID_INPUT);

    expect(result.success).toBe(true);
    vi.mocked(isEvoliaLive).mockResolvedValue(true);
  });

  it("creates only one payment when the same offer is submitted twice at once", async () => {
    vi.mocked(prisma.companySubscription.updateMany).mockResolvedValueOnce({ count: 0 } as never);

    const result = await submitPaymentProof("sub_1", VALID_INPUT);

    expect(result.success).toBe(false);
    expect(prisma.companyPayment.create).not.toHaveBeenCalled();
  });

  it("keeps an expired offer payable when a payment was started before its deadline", async () => {
    vi.mocked(prisma.companySubscription.findUnique).mockResolvedValueOnce({
      id: "sub_1",
      companyId: "company_1",
      status: "PENDING_PAYMENT",
      company: { companyAdminId: "admin_user_1", name: "Rakoto Holding" },
      plan: {
        name: "Early Bird",
        priceAr: 2_250_000,
        minParticipants: 1,
        pricingMode: "PER_PARTICIPANT",
        availableUntil: new Date("2026-10-01T20:59:59Z"),
      },
    } as never);
    vi.mocked(prisma.companyPayment.findFirst).mockResolvedValueOnce({
      id: "rejected_proof",
    } as never);

    const result = await submitPaymentProof("sub_1", VALID_INPUT);

    expect(result.success).toBe(true);
  });

  it("refuses to pay an offer whose availability date has passed", async () => {
    vi.mocked(prisma.companySubscription.findUnique).mockResolvedValueOnce({
      id: "sub_1",
      companyId: "company_1",
      status: "PENDING_PAYMENT",
      company: { companyAdminId: "admin_user_1", name: "Rakoto Holding" },
      plan: {
        name: "Early Bird",
        priceAr: 2_250_000,
        minParticipants: 1,
        pricingMode: "PER_PARTICIPANT",
        availableUntil: new Date("2026-10-01T20:59:59Z"),
      },
    } as never);

    const result = await submitPaymentProof("sub_1", VALID_INPUT);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/n'est plus disponible depuis le/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("creates the payment (amount computed from the declared count × unit price) and flips the subscription to PENDING_REVIEW", async () => {
    const result = await submitPaymentProof("sub_1", VALID_INPUT);
    expect(result.success).toBe(true);
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(prisma.companyPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 22_500_000 }) })
    );
    expect(prisma.companySubscription.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "sub_1", status: "PENDING_PAYMENT" },
        data: expect.objectContaining({ status: "PENDING_REVIEW", declaredParticipants: 10 }),
      })
    );
  });

  it("rejects when the declared count is below the plan's minParticipants threshold", async () => {
    const result = await submitPaymentProof("sub_1", { ...VALID_INPUT, declaredParticipants: 3 });
    expect(result.success).toBe(false);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("rejects a missing declared count for a PER_PARTICIPANT plan", async () => {
    const withoutCount = {
      method: VALID_INPUT.method,
      proofFileKey: VALID_INPUT.proofFileKey,
      comment: VALID_INPUT.comment,
    };
    const result = await submitPaymentProof("sub_1", withoutCount);
    expect(result.success).toBe(false);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("bills a plan with no explicit pricing mode as a flat bundle, never per participant", async () => {
    vi.mocked(prisma.companySubscription.findUnique).mockResolvedValue({
      id: "sub_1",
      companyId: "company_1",
      status: "PENDING_PAYMENT",
      company: { companyAdminId: "admin_user_1", name: "Rakoto Holding" },
      plan: { priceAr: 2_250_000, minParticipants: 10, pricingMode: null },
    } as never);

    const result = await submitPaymentProof("sub_1", VALID_INPUT);

    expect(result.success).toBe(true);
    expect(prisma.companyPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 2_250_000 }) })
    );
  });

  it("bills an offer quoted in euros at the day's rate", async () => {
    vi.mocked(prisma.companySubscription.findUnique).mockResolvedValue({
      id: "sub_1",
      companyId: "company_1",
      status: "PENDING_PAYMENT",
      company: { companyAdminId: "admin_user_1", name: "Rakoto Holding" },
      plan: {
        priceAr: 4_600_000,
        priceEur: 950,
        minParticipants: null,
        pricingMode: "FIXED_BUNDLE",
      },
    } as never);

    await submitPaymentProof("sub_1", {
      method: VALID_INPUT.method,
      proofFileKey: VALID_INPUT.proofFileKey,
      comment: "",
    });

    // getEurToArRate est simulé à 5 000 Ar pour 1 €.
    expect(prisma.companyPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ amount: 950 * 5000, eurToArRate: 5000 }),
      })
    );
  });

  it("computes a flat amount for a FIXED_BUNDLE plan, no declared count required", async () => {
    vi.mocked(prisma.companySubscription.findUnique).mockResolvedValue({
      id: "sub_1",
      companyId: "company_1",
      status: "PENDING_PAYMENT",
      company: { companyAdminId: "admin_user_1", name: "Rakoto Holding" },
      plan: {
        priceAr: 20_000_000,
        minParticipants: null,
        pricingMode: "FIXED_BUNDLE",
        maxTeamMembers: 10,
      },
    } as never);

    const withoutCount = {
      method: VALID_INPUT.method,
      proofFileKey: VALID_INPUT.proofFileKey,
      comment: VALID_INPUT.comment,
    };
    const result = await submitPaymentProof("sub_1", withoutCount);

    expect(result.success).toBe(true);
    expect(prisma.companyPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 20_000_000 }) })
    );
    expect(prisma.companySubscription.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ declaredParticipants: null }),
      })
    );
  });

  it("rejects when the subscription isn't PENDING_PAYMENT", async () => {
    vi.mocked(prisma.companySubscription.findUnique).mockResolvedValue({
      id: "sub_1",
      status: "PENDING_REVIEW",
      company: { companyAdminId: "admin_user_1", name: "Rakoto Holding" },
      plan: { priceAr: 2_250_000, minParticipants: 10 },
    } as never);

    const result = await submitPaymentProof("sub_1", VALID_INPUT);
    expect(result.success).toBe(false);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("rejects a caller who isn't the company admin", async () => {
    vi.mocked(prisma.companySubscription.findUnique).mockResolvedValue({
      id: "sub_1",
      status: "PENDING_PAYMENT",
      company: { companyAdminId: "someone_else", name: "Rakoto Holding" },
      plan: { priceAr: 2_250_000, minParticipants: 10 },
    } as never);

    const result = await submitPaymentProof("sub_1", VALID_INPUT);
    expect(result.success).toBe(false);
  });

  it("rejects invalid input", async () => {
    const result = await submitPaymentProof("sub_1", { ...VALID_INPUT, method: "INVALID" });
    expect(result.success).toBe(false);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("tells the manager the payment is received and being checked", async () => {
    vi.mocked(requireViewer).mockResolvedValue({
      success: true,
      viewer: {
        id: "admin_user_1",
        name: "Marie",
        email: "marie@test.local",
        emailVerifiedAt: new Date("2026-10-01"),
      },
    } as never);

    await submitPaymentProof("sub_1", VALID_INPUT);

    expect(sendTransactionalEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "marie@test.local",
        subject: "Paiement reçu — en cours de vérification",
      })
    );
  });

  it("requires a proof for a bank transfer", async () => {
    const result = await submitPaymentProof("sub_1", { ...VALID_INPUT, proofFileKey: "" });
    expect(result.success).toBe(false);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("pushes a card payment to Evolia, without proof, and returns its payment page", async () => {
    const result = await submitPaymentProof("sub_1", {
      ...VALID_INPUT,
      method: "CARTE_BANCAIRE",
      proofFileKey: "",
    });

    expect(result).toEqual({
      success: true,
      data: { redirectUrl: "https://evolia.test/pay/payment_1" },
    });
    expect(prisma.companyPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ method: "CARTE_BANCAIRE", proofFileKey: "" }),
      })
    );
    expect(pushRegistrationToEvolia).toHaveBeenCalledWith("payment_1");
  });

  it("cancels the payment and reopens the subscription when Evolia refuses the push", async () => {
    vi.mocked(pushRegistrationToEvolia).mockResolvedValueOnce(false);
    vi.mocked(prisma.companyPayment.update).mockResolvedValue({
      companySubscriptionId: "sub_1",
    } as never);

    const result = await submitPaymentProof("sub_1", {
      ...VALID_INPUT,
      method: "MOBILE_MONEY",
      proofFileKey: "",
    });

    expect(result.success).toBe(false);
    expect(prisma.companyPayment.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "REJECTED" }) })
    );
    expect(prisma.companySubscription.update).toHaveBeenLastCalledWith({
      where: { id: "sub_1" },
      data: { status: "PENDING_PAYMENT" },
    });
  });

  /**
   * Correctif (7 août 2026, audit) — `proofFileKey` n'était jamais vérifié
   * comme appartenant à l'appelant avant résolution en URL signée côté admin.
   */
  it("rejects a proofFileKey that doesn't belong to the calling admin", async () => {
    const result = await submitPaymentProof("sub_1", {
      ...VALID_INPUT,
      proofFileKey: "company-payments/someone_else/proof.pdf",
    });
    expect(result.success).toBe(false);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe("purchaseUpsellSeats", () => {
  const VALID_INPUT = {
    upsellPlanId: "plan_upsell",
    quantity: 3,
    method: "VIREMENT" as const,
    proofFileKey: "company-payments/admin_user_1/proof.pdf",
    comment: "",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireViewer).mockResolvedValue(SESSION);
    vi.mocked(prisma.companySubscription.findUnique).mockResolvedValue({
      id: "sub_1",
      companyId: "company_1",
      status: "ACTIVE",
      company: { companyAdminId: "admin_user_1", name: "Rakoto Holding" },
      plan: { event: null },
    } as never);
    vi.mocked(prisma.plan.findUnique).mockResolvedValue({
      id: "plan_upsell",
      isActive: true,
      isUpsell: true,
      priceAr: 4_715_800,
    } as never);
    vi.mocked(prisma.companyPayment.findFirst).mockResolvedValue(null);
  });

  it("creates a payment for quantity × unit price without touching the subscription status", async () => {
    const result = await purchaseUpsellSeats("sub_1", VALID_INPUT);

    expect(result.success).toBe(true);
    expect(prisma.companyPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          amount: 3 * 4_715_800,
          upsellPlanId: "plan_upsell",
          upsellQuantity: 3,
        }),
      })
    );
    expect(prisma.companySubscription.update).not.toHaveBeenCalled();
  });

  it("rejects an EXPIRED subscription (past edition) — upsell is ACTIVE-only", async () => {
    vi.mocked(prisma.companySubscription.findUnique).mockResolvedValue({
      id: "sub_1",
      companyId: "company_1",
      status: "EXPIRED",
      company: { companyAdminId: "admin_user_1", name: "Rakoto Holding" },
      plan: { event: null },
    } as never);

    const result = await purchaseUpsellSeats("sub_1", VALID_INPUT);
    expect(result.success).toBe(false);
    expect(prisma.companyPayment.create).not.toHaveBeenCalled();
  });

  it("blocks a new purchase while another upsell payment is still PENDING", async () => {
    vi.mocked(prisma.companyPayment.findFirst).mockResolvedValue({
      id: "payment_pending",
      upsellQuantity: 2,
    } as never);

    const result = await purchaseUpsellSeats("sub_1", VALID_INPUT);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain("2 place(s)");
    expect(prisma.companyPayment.findFirst).toHaveBeenCalledWith({
      where: { companySubscriptionId: "sub_1", status: "PENDING", upsellQuantity: { not: null } },
    });
    expect(prisma.companyPayment.create).not.toHaveBeenCalled();
  });

  it("rejects a quantity above the upper bound", async () => {
    const result = await purchaseUpsellSeats("sub_1", { ...VALID_INPUT, quantity: 501 });
    expect(result.success).toBe(false);
    expect(prisma.companyPayment.create).not.toHaveBeenCalled();
  });

  it("returns a clean error instead of a 500 when the amount overflows the Int column", async () => {
    vi.mocked(prisma.plan.findUnique).mockResolvedValue({
      id: "plan_upsell",
      isActive: true,
      isUpsell: true,
      priceAr: 10_000_000,
    } as never);

    const result = await purchaseUpsellSeats("sub_1", { ...VALID_INPUT, quantity: 500 });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain("Montant trop élevé");
    expect(prisma.companyPayment.create).not.toHaveBeenCalled();
  });

  it("rejects when the subscription isn't ACTIVE", async () => {
    vi.mocked(prisma.companySubscription.findUnique).mockResolvedValue({
      id: "sub_1",
      companyId: "company_1",
      status: "PENDING_PAYMENT",
      company: { companyAdminId: "admin_user_1", name: "Rakoto Holding" },
      plan: { event: null },
    } as never);

    const result = await purchaseUpsellSeats("sub_1", VALID_INPUT);
    expect(result.success).toBe(false);
    expect(prisma.companyPayment.create).not.toHaveBeenCalled();
  });

  it("rejects a caller who isn't the company admin", async () => {
    vi.mocked(prisma.companySubscription.findUnique).mockResolvedValue({
      id: "sub_1",
      companyId: "company_1",
      status: "ACTIVE",
      company: { companyAdminId: "someone_else", name: "Rakoto Holding" },
      plan: { event: null },
    } as never);

    const result = await purchaseUpsellSeats("sub_1", VALID_INPUT);
    expect(result.success).toBe(false);
  });

  it("rejects a plan that isn't marked isUpsell", async () => {
    vi.mocked(prisma.plan.findUnique).mockResolvedValue({
      id: "plan_upsell",
      isActive: true,
      isUpsell: false,
      priceAr: 4_715_800,
    } as never);

    const result = await purchaseUpsellSeats("sub_1", VALID_INPUT);
    expect(result.success).toBe(false);
    expect(prisma.companyPayment.create).not.toHaveBeenCalled();
  });

  it("rejects a proofFileKey that doesn't belong to the calling admin", async () => {
    const result = await purchaseUpsellSeats("sub_1", {
      ...VALID_INPUT,
      proofFileKey: "company-payments/someone_else/proof.pdf",
    });
    expect(result.success).toBe(false);
    expect(prisma.companyPayment.create).not.toHaveBeenCalled();
  });

  it("accepts a Groupement plan as a supplement even when isUpsell isn't set", async () => {
    vi.mocked(prisma.plan.findUnique).mockResolvedValue({
      id: "plan_groupement",
      isActive: true,
      isUpsell: false,
      pricingMode: "PER_PARTICIPANT",
      minParticipants: 10,
      priceAr: 650_000,
    } as never);

    const result = await purchaseUpsellSeats("sub_1", {
      ...VALID_INPUT,
      upsellPlanId: "plan_groupement",
      quantity: 10,
    });
    expect(result.success).toBe(true);
    expect(prisma.companyPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ amount: 10 * 650_000 }),
      })
    );
  });

  it("keeps a Groupement upsell's minimum headcount even bought as a supplement", async () => {
    vi.mocked(prisma.plan.findUnique).mockResolvedValue({
      id: "plan_upsell",
      isActive: true,
      isUpsell: true,
      pricingMode: "PER_PARTICIPANT",
      minParticipants: 10,
      priceAr: 650_000,
    } as never);

    const result = await purchaseUpsellSeats("sub_1", { ...VALID_INPUT, quantity: 3 });
    expect(result.success).toBe(false);
    expect(prisma.companyPayment.create).not.toHaveBeenCalled();
  });

  it("pays a supplement through Evolia without touching the subscription", async () => {
    vi.mocked(prisma.companyPayment.create).mockResolvedValue({ id: "payment_up" } as never);

    const result = await purchaseUpsellSeats("sub_1", {
      ...VALID_INPUT,
      method: "MOBILE_MONEY",
      proofFileKey: "",
    });

    expect(result).toEqual({
      success: true,
      data: { redirectUrl: "https://evolia.test/pay/payment_up" },
    });
    expect(prisma.companySubscription.update).not.toHaveBeenCalled();
  });
});

describe("cancelPendingEvoliaPayment", () => {
  const OLD = new Date(Date.now() - 20 * 60 * 1000);

  function pending(overrides: Record<string, unknown> = {}) {
    return {
      id: "payment_1",
      status: "PENDING",
      method: "CARTE_BANCAIRE",
      upsellQuantity: null,
      createdAt: OLD,
      companySubscriptionId: "sub_1",
      companySubscription: {
        id: "sub_1",
        companyId: "company_1",
        company: { companyAdminId: "admin_user_1" },
      },
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireViewer).mockResolvedValue(SESSION);
    vi.mocked(prisma.$transaction).mockImplementation((async (fn: (tx: unknown) => unknown) =>
      fn(prisma)) as never);
    vi.mocked(prisma.companyPayment.updateMany).mockResolvedValue({ count: 1 } as never);
  });

  it("cancels an abandoned card payment and reopens the payment form", async () => {
    vi.mocked(prisma.companyPayment.findUnique).mockResolvedValue(pending() as never);

    const result = await cancelPendingEvoliaPayment("payment_1");

    expect(result.success).toBe(true);
    expect(prisma.companyPayment.updateMany).toHaveBeenCalledWith({
      where: { id: "payment_1", status: "PENDING" },
      data: expect.objectContaining({ status: "REJECTED" }),
    });
    expect(prisma.companySubscription.updateMany).toHaveBeenCalledWith({
      where: { id: "sub_1", status: "PENDING_REVIEW" },
      data: { status: "PENDING_PAYMENT" },
    });
  });

  it("keeps the subscription untouched for an upsell", async () => {
    vi.mocked(prisma.companyPayment.findUnique).mockResolvedValue(
      pending({ upsellQuantity: 2 }) as never
    );

    await cancelPendingEvoliaPayment("payment_1");

    expect(prisma.companySubscription.updateMany).not.toHaveBeenCalled();
  });

  it("lets the manager cancel right away (back from a cancellation at Evolia)", async () => {
    vi.mocked(prisma.companyPayment.findUnique).mockResolvedValue(
      pending({ createdAt: new Date() }) as never
    );

    const result = await cancelPendingEvoliaPayment("payment_1");

    expect(result.success).toBe(true);
    expect(prisma.companyPayment.updateMany).toHaveBeenCalled();
  });

  it("refuses a bank transfer (reviewed by the admin)", async () => {
    vi.mocked(prisma.companyPayment.findUnique).mockResolvedValue(
      pending({ method: "VIREMENT" }) as never
    );

    expect((await cancelPendingEvoliaPayment("payment_1")).success).toBe(false);
  });

  it("refuses a caller other than the manager", async () => {
    vi.mocked(prisma.companyPayment.findUnique).mockResolvedValue(
      pending({
        companySubscription: {
          id: "sub_1",
          companyId: "company_1",
          company: { companyAdminId: "someone_else" },
        },
      }) as never
    );

    expect((await cancelPendingEvoliaPayment("payment_1")).success).toBe(false);
  });
});

describe("retryEvoliaPayment", () => {
  function payment(overrides: Record<string, unknown> = {}) {
    return {
      id: "payment_1",
      status: "PENDING",
      method: "CARTE_BANCAIRE",
      rejectionReason: null,
      upsellQuantity: null,
      upsellPlanId: null,
      createdAt: new Date(),
      companySubscriptionId: "sub_1",
      companySubscription: {
        id: "sub_1",
        companyId: "company_1",
        declaredParticipants: null,
        company: { companyAdminId: "admin_user_1" },
      },
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireViewer).mockResolvedValue(SESSION);
    vi.mocked(prisma.$transaction).mockImplementation((async (fn: (tx: unknown) => unknown) =>
      fn(prisma)) as never);
    vi.mocked(prisma.companyPayment.updateMany).mockResolvedValue({ count: 1 } as never);
    vi.mocked(prisma.companySubscription.updateMany).mockResolvedValue({ count: 1 } as never);
    // Relance de l'offre : l'abonnement est de nouveau en attente de paiement.
    vi.mocked(prisma.companySubscription.findUnique).mockResolvedValue({
      id: "sub_1",
      companyId: "company_1",
      status: "PENDING_PAYMENT",
      company: { companyAdminId: "admin_user_1", name: "Rakoto Holding" },
      plan: { priceAr: 2_250_000, minParticipants: null, pricingMode: "FIXED_BUNDLE" },
    } as never);
    vi.mocked(prisma.companyPayment.create).mockResolvedValue({ id: "payment_2" } as never);
    vi.mocked(prisma.companyPayment.findFirst).mockResolvedValue(null);
  });

  it("cancels the pending payment and restarts it under a new reference", async () => {
    vi.mocked(prisma.companyPayment.findUnique).mockResolvedValue(payment() as never);

    const result = await retryEvoliaPayment("payment_1");

    expect(prisma.companyPayment.updateMany).toHaveBeenCalledWith({
      where: { id: "payment_1", status: "PENDING" },
      data: expect.objectContaining({ status: "REJECTED" }),
    });
    expect(prisma.companyPayment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ method: "CARTE_BANCAIRE", companySubscriptionId: "sub_1" }),
    });
    expect(pushRegistrationToEvolia).toHaveBeenCalledWith("payment_2");
    expect(result).toEqual({
      success: true,
      data: { redirectUrl: "https://evolia.test/pay/payment_2" },
    });
  });

  it("restarts a payment already cancelled by Evolia (payment.failed) without cancelling again", async () => {
    vi.mocked(prisma.companyPayment.findUnique).mockResolvedValue(
      payment({ status: "REJECTED", rejectionReason: FAILED_AT_EVOLIA_REASON }) as never
    );

    const result = await retryEvoliaPayment("payment_1");

    expect(result.success).toBe(true);
    expect(prisma.companyPayment.updateMany).not.toHaveBeenCalled();
    expect(prisma.companyPayment.create).toHaveBeenCalled();
  });

  it("refuses a payment rejected by the admin", async () => {
    vi.mocked(prisma.companyPayment.findUnique).mockResolvedValue(
      payment({ status: "REJECTED", rejectionReason: "Montant incorrect" }) as never
    );

    expect((await retryEvoliaPayment("payment_1")).success).toBe(false);
    expect(prisma.companyPayment.create).not.toHaveBeenCalled();
  });

  it("refuses a confirmed payment", async () => {
    vi.mocked(prisma.companyPayment.findUnique).mockResolvedValue(
      payment({ status: "CONFIRMED" }) as never
    );

    expect((await retryEvoliaPayment("payment_1")).success).toBe(false);
  });

  it("refuses a bank transfer", async () => {
    vi.mocked(prisma.companyPayment.findUnique).mockResolvedValue(
      payment({ method: "VIREMENT" }) as never
    );

    expect((await retryEvoliaPayment("payment_1")).success).toBe(false);
    expect(prisma.companyPayment.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a caller other than the manager", async () => {
    vi.mocked(prisma.companyPayment.findUnique).mockResolvedValue(
      payment({
        companySubscription: {
          id: "sub_1",
          companyId: "company_1",
          declaredParticipants: null,
          company: { companyAdminId: "someone_else" },
        },
      }) as never
    );

    expect((await retryEvoliaPayment("payment_1")).success).toBe(false);
    expect(prisma.companyPayment.updateMany).not.toHaveBeenCalled();
  });
});
