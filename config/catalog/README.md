# Catalog releases on the serving edge

Prepare and review changes in the main application checkout, using its
`config/catalog/README.md` and `docs/runbooks/2026-12-20-catalog-publication.md`.
The generator, signing interface and promotion commands live there. This
serving branch verifies the source, identity ledger, signatures, history
and promotions. It retains the previously qualified installer projection.

Carry only the reviewed files for each stage into this checkout. Follow the
[signed catalog release procedure](../../docs/runbooks/2026-08-17-web-only-release.md#signed-catalog-changes)
to stage the immutable files and separately promote the new latest version.
Before promotion, confirm the same digest has passed the API's private
comparison, explicit pin and historical replay checks. Keep all prior signed
files. A correction requires a new signed successor created on main.
