import { describe, expect, it } from "vitest";

import {
  eventPaymentChoices,
  isPaymentMethodOffered,
  parseHiddenPaymentMethods,
} from "./payment-methods";

describe("parseHiddenPaymentMethods", () => {
  it("returns nothing when no setting is saved", () => {
    expect(parseHiddenPaymentMethods(null)).toEqual([]);
    expect(parseHiddenPaymentMethods("")).toEqual([]);
  });

  it("keeps only known methods", () => {
    expect(parseHiddenPaymentMethods("MOBILE_MONEY, ORANGE,CHEQUE")).toEqual([
      "MOBILE_MONEY",
      "CHEQUE",
    ]);
  });
});

describe("isPaymentMethodOffered", () => {
  it("hides a method the admin has hidden, even with Evolia live", () => {
    const hidden = ["MOBILE_MONEY" as const];
    expect(isPaymentMethodOffered("MOBILE_MONEY", { evoliaLive: true, hidden })).toBe(false);
    expect(isPaymentMethodOffered("CARTE_BANCAIRE", { evoliaLive: true, hidden })).toBe(true);
  });

  it("still requires Evolia for card and mobile money", () => {
    expect(isPaymentMethodOffered("CARTE_BANCAIRE", { evoliaLive: false, hidden: [] })).toBe(false);
    expect(isPaymentMethodOffered("VIREMENT", { evoliaLive: false, hidden: [] })).toBe(true);
  });
});

describe("eventPaymentChoices", () => {
  it("drops a hidden method", () => {
    expect(eventPaymentChoices(["MOBILE_MONEY"])).toEqual(["VIREMENT"]);
  });

  it("keeps the bank transfer when both are hidden", () => {
    expect(eventPaymentChoices(["MOBILE_MONEY", "VIREMENT"])).toEqual(["VIREMENT"]);
  });
});
