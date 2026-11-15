import { revalidatePath } from "next/cache";
import { fetchDesigns, fetchGiftPageSections, getSiteConfig } from "@/utils/database";
import { getCollectionPages } from "@/lib/collections";
import { getGiftPages } from "@/lib/gifts";
import { designGiftTopics, matchesGiftPage, normalizeGiftTopics } from "@/lib/gift-selection";
import { listingChanges, type ListingChanges } from "@/lib/listing-changes";

function candidate(row: Record<string, unknown>) {
  return {
    title: String(row.title ?? ""), keywords: String(row.keywords ?? ""),
    active: row.active !== false && row.active !== 0, giftTopics: normalizeGiftTopics(row.giftTopics),
  };
}

/** Listing writes have transaction snapshots; other bulk catalog operations keep their own policy. */
export async function revalidateListingPages(changes: ListingChanges): Promise<void> {
  const changed = listingChanges(changes);
  if (!changed.designChanged && !changed.listingChanged && !changed.collectionsChanged) return;
  const after = candidate(changes.after);
  const before = changes.before ? candidate(changes.before) : null;
  if (!after.active && !before?.active) return;

  const paths = new Set<string>();
  // Both the canonical URL and the supported legacy UUID URL can have cached responses.
  for (const row of [changes.before, changes.after]) {
    if (!row) continue;
    for (const key of new Set([row.id, row.slug].filter(Boolean))) {
      paths.add(`/designs/${encodeURIComponent(String(key))}`);
      paths.add(`/p/${encodeURIComponent(String(key))}`);
    }
  }

  if (changed.designChanged || changed.collectionsChanged) {
    const config = await getSiteConfig();
    const gifts = getGiftPages(config.giftPages).filter(page =>
      matchesGiftPage(after, page) || (before && matchesGiftPage(before, page)),
    );
    const collections = new Set([...changes.collectionsBefore, ...changes.collectionsAfter,
      changes.before?.collection, changes.after.collection].filter((value): value is string =>
      typeof value === "string" && !!value && value !== "no_collection"));
    const featuredCollections = getCollectionPages(config.collectionPages)
      .filter(page => collections.has(page.collection));
    const newDesign = !before;
    const topicsChanged = JSON.stringify(before ? designGiftTopics(before) : []) !== JSON.stringify(designGiftTopics(after));
    const discoveryChanged = newDesign || topicsChanged || changed.collectionsChanged;
    paths.add("/designs");
    for (const page of gifts) paths.add(`/gifts/${page.slug}`);

    // The home hero/featured band uses the newest eight prints. Older artwork
    // changes do not need to rewrite home unless discovery links can change.
    if (discoveryChanged || (await fetchDesigns(1, "", "", 8)).designs.some(design => design.id === changes.after.id)) {
      paths.add("/");
    }
    if (featuredCollections.length && (discoveryChanged || (await Promise.all(featuredCollections.map(page =>
      fetchDesigns(1, "", page.collection, 3),
    ))).some(result => result.designs.some(design => design.id === changes.after.id)))) {
      paths.add("/collections");
    }
    if (gifts.length && (discoveryChanged || (await Promise.all(gifts.map(page =>
      fetchGiftPageSections(page, 3),
    ))).some(sections => sections.flatMap(section => section.designs).slice(0, 3)
      .some(design => design.id === changes.after.id)))) {
      paths.add("/gifts");
    }
    // Sitemap lastmod uses createdAt, not updatedAt; links change on discovery changes.
    if (discoveryChanged) paths.add("/sitemap.xml");
  }
  for (const path of paths) revalidatePath(path);
}
