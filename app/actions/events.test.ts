import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/currency-conversion", () => ({ getEurToArRate: vi.fn().mockResolvedValue(5000) }));
vi.mock("@/auth", () => ({ auth: vi.fn() }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    event: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    eventRegistration: {
      findUnique: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    emailTemplateOverride: { findUnique: vi.fn().mockResolvedValue(null) },
  },
}));

vi.mock("@/lib/event-registration-lock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/event-registration-lock")>();
  return {
    ...actual,
    withEventRegistrationLock: vi.fn((_eventId: string, fn: () => Promise<unknown>) => fn()),
  };
});

vi.mock("@/lib/resend", () => ({ sendTransactionalEmail: vi.fn().mockResolvedValue({}) }));
vi.mock("qrcode", () => ({
  default: { toDataURL: vi.fn().mockResolvedValue("data:image/png;base64,xxx") },
}));
vi.mock("@/lib/plans-query", () => ({ getActivePlans: vi.fn().mockResolvedValue([]) }));
vi.mock("@/lib/payment-visibility", () => ({ getHiddenPaymentMethods: vi.fn(async () => []) }));

import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import {
  withEventRegistrationLock,
  RegistrationLockBusyError,
} from "@/lib/event-registration-lock";
import { sendTransactionalEmail } from "@/lib/resend";
import { getActivePlans } from "@/lib/plans-query";
import { getHiddenPaymentMethods } from "@/lib/payment-visibility";
import { registerForEvent, cancelEventRegistration } from "./events";

const AUTHED_SESSION = { user: { id: "user_1" } } as never;
const FUTURE_DATE = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

function makeEvent(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "event_1",
    title: "CEO Summit 2026",
    status: "PUBLISHED",
    date: FUTURE_DATE,
    capacity: 300,
    minTier: "MEMBER",
    price: 150000,
    isOnline: false,
    location: "Saint-Denis",
    ...overrides,
  } as never;
}

function makeViewer(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "user_1",
    name: "Jean-Pierre Rakoto",
    email: "jp@techocean.mg",
    status: "ACTIVE",
    company: { subscription: { status: "ACTIVE", plan: { rank: 2 } } },
    ...overrides,
  } as never;
}

describe("registerForEvent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue(AUTHED_SESSION);
    vi.mocked(prisma.eventRegistration.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.eventRegistration.count).mockResolvedValue(0);
    vi.mocked(prisma.eventRegistration.create).mockResolvedValue({
      id: "reg_1",
      badgeQrCode: "qr_token_1",
    } as never);
    vi.mocked(getActivePlans).mockResolvedValue([]);
  });

  it("confirms a free event immediately with method INCLUS and sends no admin alert", async () => {
    vi.mocked(prisma.event.findUnique).mockResolvedValue(makeEvent({ price: 0 }));
    vi.mocked(prisma.user.findUnique).mockResolvedValue(makeViewer());

    const result = await registerForEvent("event_1");

    expect(result.success).toBe(true);
    expect(prisma.eventRegistration.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        status: "CONFIRMED",
        paymentStatus: "PAID",
        paymentMethod: "INCLUS",
      }),
    });
    expect(sendTransactionalEmail).toHaveBeenCalledTimes(1); // member email only, no admin alert
  });

  it("rejects the flat-price path once the event has dedicated offers configured", async () => {
    vi.mocked(prisma.event.findUnique).mockResolvedValue(makeEvent());
    vi.mocked(prisma.user.findUnique).mockResolvedValue(makeViewer());
    vi.mocked(getActivePlans).mockResolvedValue([{ id: "plan_1" }] as never);

    const result = await registerForEvent("event_1", "VIREMENT");

    expect(result.success).toBe(false);
    expect(prisma.eventRegistration.create).not.toHaveBeenCalled();
  });

  it("creates a pending registration for mobile money without alerting admin", async () => {
    vi.mocked(prisma.event.findUnique).mockResolvedValue(makeEvent());
    vi.mocked(prisma.user.findUnique).mockResolvedValue(makeViewer());

    const result = await registerForEvent("event_1", "MOBILE_MONEY");

    expect(result.success).toBe(true);
    expect(prisma.eventRegistration.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ status: "PENDING_PAYMENT", paymentMethod: "MOBILE_MONEY" }),
    });
    expect(sendTransactionalEmail).toHaveBeenCalledTimes(1);
  });

  it("refuses mobile money once the admin has hidden it", async () => {
    vi.mocked(prisma.event.findUnique).mockResolvedValue(makeEvent());
    vi.mocked(prisma.user.findUnique).mockResolvedValue(makeViewer());
    vi.mocked(getHiddenPaymentMethods).mockResolvedValueOnce(["MOBILE_MONEY"]);

    const result = await registerForEvent("event_1", "MOBILE_MONEY");

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/pas proposé pour le moment/);
    expect(prisma.eventRegistration.create).not.toHaveBeenCalled();
  });

  it("alerts the admin when the payment method is virement", async () => {
    process.env.ADMIN_ALERT_EMAIL = "admin@ceo-summit.mg";
    vi.mocked(prisma.event.findUnique).mockResolvedValue(makeEvent());
    vi.mocked(prisma.user.findUnique).mockResolvedValue(makeViewer());

    const result = await registerForEvent("event_1", "VIREMENT");

    expect(result.success).toBe(true);
    expect(sendTransactionalEmail).toHaveBeenCalledTimes(2); // member + admin
  });

  it("rejects when no payment method is chosen for a paid event", async () => {
    vi.mocked(prisma.event.findUnique).mockResolvedValue(makeEvent());
    vi.mocked(prisma.user.findUnique).mockResolvedValue(makeViewer());

    const result = await registerForEvent("event_1");

    expect(result.success).toBe(false);
    expect(prisma.eventRegistration.create).not.toHaveBeenCalled();
  });

  it("rejects when the event isn't published", async () => {
    vi.mocked(prisma.event.findUnique).mockResolvedValue(makeEvent({ status: "DRAFT" }));
    vi.mocked(prisma.user.findUnique).mockResolvedValue(makeViewer());

    const result = await registerForEvent("event_1", "MOBILE_MONEY");
    expect(result.success).toBe(false);
  });

  it("rejects when the event date has already passed", async () => {
    vi.mocked(prisma.event.findUnique).mockResolvedValue(
      makeEvent({ date: new Date(Date.now() - 86400000) })
    );
    vi.mocked(prisma.user.findUnique).mockResolvedValue(makeViewer());

    const result = await registerForEvent("event_1", "MOBILE_MONEY");
    expect(result.success).toBe(false);
  });

  /**
   * Décision d'architecture (sept. 2026, conception/09) — accès égal pour
   * tout membre dont l'entreprise a une offre active/validée : `minTier`
   * n'est plus comparé, seule la présence d'un tier compte.
   */
  it("allows registration regardless of tier vs. the event's minTier", async () => {
    vi.mocked(prisma.event.findUnique).mockResolvedValue(makeEvent({ minTier: "CHAIRMAN" }));
    vi.mocked(prisma.user.findUnique).mockResolvedValue(makeViewer());

    const result = await registerForEvent("event_1", "MOBILE_MONEY");
    expect(result.success).toBe(true);
  });

  /**
   * Correctif (7 août 2026, audit) — `suspendMember`/`excludeMember` ne
   * mettaient à jour que `User.status` en base ; une session déjà ouverte
   * (JWT, 24h) gardait un accès complet à cette action tant que le compte
   * ne se reconnectait pas. `requireViewer()` relit désormais le statut à
   * chaque appel.
   */
  it("rejects a viewer whose account was suspended after their session was issued", async () => {
    vi.mocked(prisma.event.findUnique).mockResolvedValue(makeEvent());
    vi.mocked(prisma.user.findUnique).mockResolvedValue(makeViewer({ status: "SUSPENDED" }));

    const result = await registerForEvent("event_1", "MOBILE_MONEY");

    expect(result.success).toBe(false);
    expect(prisma.eventRegistration.create).not.toHaveBeenCalled();
  });

  it("rejects when already registered", async () => {
    vi.mocked(prisma.event.findUnique).mockResolvedValue(makeEvent());
    vi.mocked(prisma.user.findUnique).mockResolvedValue(makeViewer());
    vi.mocked(prisma.eventRegistration.findUnique).mockResolvedValue({ id: "existing" } as never);

    const result = await registerForEvent("event_1", "MOBILE_MONEY");
    expect(result.success).toBe(false);
    expect(prisma.eventRegistration.create).not.toHaveBeenCalled();
  });

  it("reactivates a cancelled registration instead of rejecting it as a duplicate", async () => {
    vi.mocked(prisma.event.findUnique).mockResolvedValue(makeEvent());
    vi.mocked(prisma.user.findUnique).mockResolvedValue(makeViewer());
    vi.mocked(prisma.eventRegistration.findUnique).mockResolvedValue({
      id: "reg_cancelled",
      status: "CANCELLED",
    } as never);
    vi.mocked(prisma.eventRegistration.update).mockResolvedValue({ id: "reg_cancelled" } as never);

    const result = await registerForEvent("event_1", "VIREMENT");

    expect(result.success).toBe(true);
    expect(prisma.eventRegistration.create).not.toHaveBeenCalled();
    expect(prisma.eventRegistration.update).toHaveBeenCalledWith({
      where: { id: "reg_cancelled" },
      data: expect.objectContaining({ status: "PENDING_PAYMENT", paymentStatus: "PENDING" }),
    });
  });

  it("returns a friendly error when the event is full", async () => {
    vi.mocked(prisma.event.findUnique).mockResolvedValue(makeEvent({ capacity: 10 }));
    vi.mocked(prisma.user.findUnique).mockResolvedValue(makeViewer());
    vi.mocked(prisma.eventRegistration.count).mockResolvedValue(10);

    const result = await registerForEvent("event_1", "MOBILE_MONEY");

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/complet/i);
    expect(prisma.eventRegistration.create).not.toHaveBeenCalled();
  });

  it("surfaces a friendly error when the registration lock is busy", async () => {
    vi.mocked(prisma.event.findUnique).mockResolvedValue(makeEvent());
    vi.mocked(prisma.user.findUnique).mockResolvedValue(makeViewer());
    vi.mocked(withEventRegistrationLock).mockRejectedValueOnce(new RegistrationLockBusyError());

    const result = await registerForEvent("event_1", "MOBILE_MONEY");

    expect(result.success).toBe(false);
    expect(prisma.eventRegistration.create).not.toHaveBeenCalled();
  });
});

describe("cancelEventRegistration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue(AUTHED_SESSION);
    vi.mocked(prisma.user.findUnique).mockResolvedValue(makeViewer());
    vi.mocked(prisma.event.findUnique).mockResolvedValue(makeEvent());
    vi.mocked(prisma.eventRegistration.findUnique).mockResolvedValue({
      id: "reg_1",
      status: "CONFIRMED",
    } as never);
  });

  it("cancels a confirmed registration for an upcoming event", async () => {
    const result = await cancelEventRegistration("event_1");

    expect(result.success).toBe(true);
    expect(prisma.eventRegistration.update).toHaveBeenCalledWith({
      where: { id: "reg_1" },
      data: { status: "CANCELLED" },
    });
  });

  /** Audit sécurité (25 septembre 2026) — statut relu en base, pas seulement la session. */
  it("rejects a suspended member whose session is still open", async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue(makeViewer({ status: "SUSPENDED" }));

    const result = await cancelEventRegistration("event_1");

    expect(result.success).toBe(false);
    expect(prisma.eventRegistration.update).not.toHaveBeenCalled();
  });

  it("rejects when there is no registration to cancel", async () => {
    vi.mocked(prisma.eventRegistration.findUnique).mockResolvedValue(null);

    const result = await cancelEventRegistration("event_1");

    expect(result.success).toBe(false);
    expect(prisma.eventRegistration.update).not.toHaveBeenCalled();
  });

  it("rejects an already-cancelled registration", async () => {
    vi.mocked(prisma.eventRegistration.findUnique).mockResolvedValue({
      id: "reg_1",
      status: "CANCELLED",
    } as never);

    const result = await cancelEventRegistration("event_1");
    expect(result.success).toBe(false);
  });

  it("rejects cancelling a past event", async () => {
    vi.mocked(prisma.event.findUnique).mockResolvedValue(
      makeEvent({ date: new Date("2020-01-01") })
    );

    const result = await cancelEventRegistration("event_1");
    expect(result.success).toBe(false);
    expect(prisma.eventRegistration.update).not.toHaveBeenCalled();
  });

  it("requires authentication", async () => {
    vi.mocked(auth).mockResolvedValue(null as never);
    const result = await cancelEventRegistration("event_1");
    expect(result.success).toBe(false);
  });
});
