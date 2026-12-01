/**
 * 1er déc. 2026 — duplication d'une offre dans l'admin, pour ne pas tout
 * ressaisir sur une offre proche. La copie passe par le formulaire de
 * création, prérempli : l'admin relit et ajuste avant d'enregistrer.
 *
 * Fonctions pures, testables sans base de données.
 */

const NAME_MAX = 60;
const SLUG_MAX = 80;
const COPY_SUFFIX = " (copie)";

/** « Accès + 10 participants » → « Accès + 10 participants (copie) », dans la limite de 60 caractères. */
export function duplicatePlanName(name: string): string {
  const base = name
    .trim()
    .slice(0, NAME_MAX - COPY_SUFFIX.length)
    .trimEnd();
  return `${base}${COPY_SUFFIX}`;
}

/**
 * Premier slug libre : `groupement-10-pers-copie`, puis `-copie-2`, `-copie-3`…
 * Le slug sert aux liens publics (`?offre=`), il doit rester unique.
 */
export function duplicatePlanSlug(slug: string, takenSlugs: Iterable<string>): string {
  const taken = new Set(takenSlugs);
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? "-copie" : `-copie-${n}`;
    const candidate = `${slug.slice(0, SLUG_MAX - suffix.length).replace(/-+$/, "")}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}
