/**
 * Signed catalog-manifest envelopes this release ships with (K-MANIFEST KC-2).
 *
 * The feed re-verifies every entry under the production pins at each load
 * and treats the newest as the bundled baseline: it is staged like a fetched
 * manifest and never changes reads before a cache commit (or an equal cache
 * identity). The list starts empty. Adopting an owner-signed manifest into a
 * release is a reviewed one-line edit: a static JSON import of
 * `config/catalog/published/manifest-NNNN.envelope.json` with
 * `{ type: "json" }`, appended in ascending version order.
 * test/catalog-bundled-envelopes.test.js holds each entry to the exact bytes
 * of its published file, the production pins and this binary's compiled
 * catalog.
 */
export const BUNDLED_CATALOG_ENVELOPES = Object.freeze([]);
