# Listing cache invalidation

Purpose: preserve fast catalog discovery and fresh SEO pages while avoiding ISR
regeneration after unchanged listing retries.

## Contract

- Compare committed design, listing and collection values inside the ingest transaction.
  Request bodies alone are insufficient: omitted fields are preserved, several incoming
  design fields only fill NULL, and collection assignments are additive.
- Ignore bookkeeping `updatedAt` in comparisons. Preserve both timestamps on an unchanged
  retry so legacy image version URLs also stay stable.
- Keep POST status codes and its public JSON response unchanged. Transaction snapshots
  are server-only and are stripped before serialization.
- No invalidation or discovery queries for unchanged retries or inactive prints.
- A listing-only change refreshes the affected design and Pinterest landing URLs,
  including the supported legacy UUID aliases. No wildcard page or layout invalidation.
- A design/membership change refreshes the catalog and exact matching gift pages.
  Home and collection/gift indexes refresh when discovery can change or their rendered
  hero/cards/thumbnails contain the affected print. Sitemap refreshes on discovery changes.
- Related design pages currently render dynamically; this change does not introduce
  a new persistent cache for them. CDN-only RSS/image/public API responses retain their
  existing TTL policies; this change does not promise an immediate CDN purge.

## Implementation choice

The PostgreSQL service-role-only wrapper `ingest_design_listing_with_changes` captures
snapshots under the existing table lock and calls the established mutation function.
This avoids duplicating its marketplace and collection merge rules. MySQL captures the
same snapshots in its existing serializable transaction. Neither provider uses separate
before/after HTTP reads that could race with another ingest.

The wrapper preserves timestamps after a semantically unchanged mutation; it does not
claim to eliminate underlying SQL UPDATE operations. This task targets cache invalidation.

## Rollout

Apply PostgreSQL migration `019_listing_changes_postgres.sql` using the existing migration
runner **before deploying** the application. Fresh PostgreSQL init contains the same wrapper.
An unavailable wrapper produces retryable 503 NOT_CONFIGURED without calling the old mutation.
The original RPC remains compatible with older deployments. MySQL needs no schema migration.
For rollback, deploy the earlier application first; the additional wrapper may remain
installed, or be removed with `DROP FUNCTION public.ingest_design_listing_with_changes(JSONB, TEXT)`.

The owner authorized production migration and deployment to main on 2026-11-15.
Migration 019 was applied at 10:51 UTC with the existing runner; its recorded SHA-256 is
`5af51597fa522bcf3bd835c91702a804dfef2bbf33f715093c908f407baca05f`.
The original ingest function remained unchanged, and wrapper execution is limited to service_role.
Deployment and live verification receipts are retained in `.cache/listing-rollout-2026-11-15/`.

## Verification

API regression: unchanged POST previously called revalidatePath eight times; it must call
it zero times and return the same public JSON. Route-policy cases cover changed listing
links, old artwork outside index previews, visible previews, new prints, collection-only
changes, old/new gift matches and inactive prints. Real PostgreSQL/MySQL tests cover
concurrent retries, stable timestamps, discarded incoming fields, JSON key ordering,
changed URLs/CDN mockups, additive memberships and rollback. PostgreSQL migration replay
and anonymous/authenticated permission denial are checked as well.
