import { describe, expect, it } from "vitest";

import {
  computeDueAmount,
  groupOrderSummary,
  meetsMinParticipants,
  unitPriceAr,
} from "./company-payment-amount";

describe("computeDueAmount", () => {
  it("multiplies the per-participant price by the declared count for a group plan", () => {
    expect(
      computeDueAmount(
        { priceAr: 2_250_000, minParticipants: 10, pricingMode: "PER_PARTICIPANT" },
        12
      )
    ).toBe(27_000_000);
  });

  it("returns the flat bundle price, ignoring the declared count", () => {
    expect(
      computeDueAmount(
        { priceAr: 20_000_000, minParticipants: null, pricingMode: "FIXED_BUNDLE" },
        3
      )
    ).toBe(20_000_000);
  });

  it("bills a plan with no explicit pricing mode as a flat bundle, never per participant", () => {
    expect(computeDueAmount({ priceAr: 2_500_000, minParticipants: null }, 4)).toBe(2_500_000);
  });
});

describe("meetsMinParticipants", () => {
  it("rejects a headcount below the group threshold", () => {
    expect(
      meetsMinParticipants(
        { priceAr: 2_250_000, minParticipants: 10, pricingMode: "PER_PARTICIPANT" },
        9
      )
    ).toBe(false);
  });

  it("accepts a headcount at or above the group threshold", () => {
    const plan = {
      priceAr: 2_250_000,
      minParticipants: 10,
      pricingMode: "PER_PARTICIPANT" as const,
    };
    expect(meetsMinParticipants(plan, 10)).toBe(true);
    expect(meetsMinParticipants(plan, 11)).toBe(true);
  });

  it("treats a null threshold as 1 for a group plan", () => {
    expect(
      meetsMinParticipants(
        { priceAr: 2_500_000, minParticipants: null, pricingMode: "PER_PARTICIPANT" },
        1
      )
    ).toBe(true);
  });

  it("always passes for a fixed bundle, whatever the threshold column says", () => {
    expect(
      meetsMinParticipants(
        { priceAr: 20_000_000, minParticipants: 10, pricingMode: "FIXED_BUNDLE" },
        1
      )
    ).toBe(true);
  });

  it("always passes when no pricing mode is set (treated as a fixed bundle)", () => {
    expect(meetsMinParticipants({ priceAr: 2_250_000, minParticipants: 10 }, 1)).toBe(true);
  });
});

describe("cours du jour (12 oct. 2026)", () => {
  const eurPlan = {
    priceAr: 4_600_000,
    priceEur: 950,
    minParticipants: null,
    pricingMode: "FIXED_BUNDLE" as const,
  };

  it("prices an offer quoted in euros at the day's rate, not the frozen Ariary price", () => {
    expect(unitPriceAr(eurPlan, 5062.93)).toBe(Math.round(950 * 5062.93));
    expect(computeDueAmount(eurPlan, 1, 5062.93)).toBe(Math.round(950 * 5062.93));
  });

  it("multiplies the day's unit price by the head count for a per-participant offer", () => {
    const group = { ...eurPlan, pricingMode: "PER_PARTICIPANT" as const, minParticipants: 10 };
    expect(computeDueAmount(group, 12, 5000)).toBe(950 * 5000 * 12);
  });

  it("keeps the Ariary price of an offer quoted in Ariary", () => {
    const arPlan = { priceAr: 2_000_000, priceEur: null, minParticipants: null };
    expect(computeDueAmount(arPlan, 1, 5062.93)).toBe(2_000_000);
  });

  it("falls back to the stored Ariary price without a rate", () => {
    expect(computeDueAmount(eurPlan, 1)).toBe(4_600_000);
  });
});

describe("groupOrderSummary (1er déc. 2026)", () => {
  const acces30 = {
    priceAr: 2_719_321,
    priceEur: 550,
    minParticipants: 30,
    pricingMode: "PER_PARTICIPANT" as const,
  };

  it("counts the offer's minimum until the head count is declared", () => {
    expect(groupOrderSummary(acces30, null, 5000)).toEqual({
      participants: 30,
      isMinimum: true,
      unitAr: 550 * 5000,
      totalAr: 550 * 5000 * 30,
    });
  });

  it("uses the declared head count once the manager has entered it", () => {
    const s = groupOrderSummary(acces30, 32, 5000);
    expect(s?.participants).toBe(32);
    expect(s?.isMinimum).toBe(false);
    expect(s?.totalAr).toBe(550 * 5000 * 32);
  });

  it("never goes below the offer's minimum", () => {
    expect(groupOrderSummary(acces30, 1, 5000)?.participants).toBe(30);
  });

  it("returns null for a fixed bundle", () => {
    expect(groupOrderSummary({ ...acces30, pricingMode: "FIXED_BUNDLE" }, null, 5000)).toBeNull();
  });
});
