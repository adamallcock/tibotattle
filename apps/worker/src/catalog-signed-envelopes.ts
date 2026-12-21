/**
 * The owner-signed catalog envelopes this image carries, by key channel and
 * manifest version: the `--source=bundled` load source of the operator CLI.
 *
 * Deliberately empty. Routine updates load a signed versioned URL. A
 * separately reviewed image may bundle exact compact envelope bytes for
 * offline use. Registration here never grants trust. Each load still
 * verifies the envelope against the channel's pinned keys.
 */

import type { CatalogKeyChannel } from "./catalog-manifest-keys";

export const CATALOG_SIGNED_ENVELOPES: Readonly<Record<CatalogKeyChannel, Readonly<Record<number, string>>>> =
  Object.freeze({
    production: Object.freeze({}),
    staging: Object.freeze({}),
  });
