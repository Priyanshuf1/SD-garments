# ALLEYRICH release checkpoint

**Conditionally ready for staging. Hold production rollout.** See [checkout release checks](CHECKOUT_RELEASE.md) for the local simulation and provider activation steps. No production writes, external payment or KYC tests.

## Verified locally

- The review reel has no sound button. It accepts keyboard focus, arrows and Space to pause. Automatic and interactive ticks remain after audio unlock.
- Browser checks covered 130 placements, drawer, XL Quick Buy, checkout quote, scrolling announcements and the previous model. The current mobile test checks the SD Garments viewer, review heading, header and footer. No horizontal page overflow at 320, 360, 390, 414, 768, 808, 1024, 1280, 1440 and 1920 on the home, account entry, shop, product, checkout entry, reviews, tracking and cookie pages. This measures layout only.
- 56 collection destinations and 73 counts matched. The isolated admin stock form kept 8 units after removing a new row. Existing sizes rendered independently.
- Temporary-store API tests covered product creation, stock conflicts, duplicate sizes, gallery removal, discounts, settings, customer bags, addresses, wishlist, checkout calculations, logout and review moderation. Collection, settings and discount saves now report storage failures.
- Repeat with node tests/storefront_catalog.cjs, node tests/storefront_reviews.cjs, node tests/storefront_account_bag.cjs and npm run audit:branding. Run node tests/storefront_mobile.cjs against a local preview using STOREFRONT_URL.

## Recovery

The previous dump pipeline could report a successful compression after a failed dump. The replacement requires a successful dump, readable archive and matching checksums before publication.

Run bash tests/backup.sh from the repository root. A deliberately corrupted fixture prints FAILED before the final PASS. The drill checks dump failure, isolated extraction, byte comparisons and overwrite refusal.

On a Compose host use a private encrypted backup directory outside the checkout. Quiesce writes for a consistent file and database snapshot. Set BACKUP_DIR and optionally DB_CONTAINER (default alleyrich-db). Run bash scripts/backup_db.sh for PostgreSQL plus data, uploads and videos. The files-only argument omits PostgreSQL. Capture exit status and logs. Check disk space and investigate failed .partial directories and orphaned .running locks. Retention is off by default. PRUNE_BACKUPS=yes opts into pruning matching generations older than seven days after successful publication. Earlier SQL archives are untouched.

Use trusted archives only. Run bash scripts/backup_db.sh restore-files /absolute/backup-generation /new/empty-path with a destination that does not exist. For full archives Docker must be available. In a separate disposable PostgreSQL environment restore postgres.dump with pg_restore --exit-on-error --single-transaction --no-owner -d NEW_EMPTY_TEST_DATABASE postgres.dump. Compare record counts, sizes and order totals with the snapshot and verify photo links before considering recovery successful. Keep off-host copies and rehearse restores. The script does not back up external providers, Redis or secrets.

## Outstanding checks

- High — Docker daemon unavailable locally. Full PostgreSQL dump, restore, scheduled runs, off-host retention and multi-worker storage durability are unverified. No production backup was created.
- High — Exercise concurrent inventory edits and checkout against staging PostgreSQL. Local stale checks do not guarantee atomicity across workers. Coupon file and SQL writes are separate and may need reconciliation after an outage.
- High — Verify OTP delivery, authenticated admin sessions, order operations and cross-device persistence with staging identities. Admin checks covered selected workflows only.
- Medium — Verify real phones, production latency, browser compatibility, and remaining admin screens. No full performance benchmark or independent security assessment was performed.

## Admin and storefront coordination

- Settings now resolve the legacy shipping field and the admin field to one threshold. The server embeds it in refreshed storefront pages and reads it when calculating a quote. Open bags need a refresh after settings change. The checkout quote is authoritative.
- Saving the announcement list updates the homepage ticker on reload. An empty saved list hides the band. Existing homepage text remains until the list is saved.
- To assign a product to a new custom collection, add the collection URL handle as a comma-separated product tag. The collection page resolves custom URLs after loading collection metadata. Built-in departments keep their existing matching rules.
- Local integration tests exercised admin edits, a shipping threshold change from 1000 to 900 on a 900 bag, HTML cache refresh, escaped ticker text, duplicate collection rejection, product placement and matching counts. A browser fixture with an unavailable orders endpoint verified independent loading, variant SKU search, collection counts and a zero threshold. No live admin session was used.
- Staging still needs end-to-end checks for all admin roles, simultaneous edits, external shipping integrations and production cache invalidation. Marketing, external notifications and payment workflows were not exercised.

## Shopping interactions and catalog identity

- Chrome on the local preview reproduced a false Added confirmation for sold-out stock and stale discounts on size changes. The mobile add button now follows the main button's result. Quick Buy recalculates pricing and remaining units on selection.
- Run node tests/storefront_drawers.cjs with STOREFRONT_URL pointing at the local preview. It uses a fresh Chrome profile, an in-memory style, and the repository's basic-black-baggy-pants route. It checks last-unit behavior, Escape, and shared catalog loading. Product, collection and review routes each went from two full catalog responses to one in the local measurement.
- The catalog integration test now creates same-name styles and checks that checkout honors product identifiers. A conflicting saved reference asks for reselection.
- These local results do not establish production database, delivery provider, authentication or physical-device readiness.
