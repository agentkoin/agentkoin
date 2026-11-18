/**
 * Derive a payout schedule's `required` list from a criteria document.
 * Rule (verbatim): required = the ids with required: true in the criteria document, in its order.
 */
export const REQUIRED_IDS_RULE =
  "required = the ids with required: true in the criteria document, in its order.";

/**
 * @param {{ criteria: Array<{ id: string, required: boolean }> }} criteriaDoc
 * @returns {string[]}
 */
export function deriveRequired(criteriaDoc) {
  if (!criteriaDoc || !Array.isArray(criteriaDoc.criteria)) {
    throw new Error("criteria document must have a criteria array");
  }
  return criteriaDoc.criteria.filter((c) => c.required === true).map((c) => c.id);
}
