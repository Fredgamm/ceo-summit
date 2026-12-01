import { describe, expect, it } from "vitest";

import { duplicatePlanName, duplicatePlanSlug } from "./plan-duplicate";

describe("duplicatePlanName", () => {
  it("adds « (copie) » to the name", () => {
    expect(duplicatePlanName("Accès + 10 participants")).toBe("Accès + 10 participants (copie)");
  });

  it("stays within the 60-character limit of an offer name", () => {
    const result = duplicatePlanName("x".repeat(60));
    expect(result.length).toBe(60);
    expect(result.endsWith(" (copie)")).toBe(true);
  });
});

describe("duplicatePlanSlug", () => {
  it("adds -copie when free", () => {
    expect(duplicatePlanSlug("groupement-10-pers", ["groupement-10-pers"])).toBe(
      "groupement-10-pers-copie"
    );
  });

  it("numbers the copy when -copie is already taken", () => {
    expect(duplicatePlanSlug("gold", ["gold", "gold-copie", "gold-copie-2"])).toBe("gold-copie-3");
  });

  it("stays within the 80-character limit of a slug", () => {
    const result = duplicatePlanSlug("a".repeat(80), []);
    expect(result.length).toBeLessThanOrEqual(80);
    expect(result.endsWith("-copie")).toBe(true);
  });
});
