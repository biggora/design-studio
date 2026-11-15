import { isDeepStrictEqual } from "node:util";

/** Transaction snapshots, used only on the server and never returned by the API. */
export type ListingChanges = {
  before: Record<string, unknown> | null;
  after: Record<string, unknown>;
  listingBefore: Record<string, unknown> | null;
  listingAfter: Record<string, unknown>;
  collectionsBefore: string[];
  collectionsAfter: string[];
};

export function storedListingRow(row: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!row) return null;
  const value = { ...row };
  delete value.updatedAt;
  for (const key of ["props", "cdnImage", "giftTopics", "tags", "extra"]) {
    if (typeof value[key] === "string") value[key] = JSON.parse(value[key] as string);
  }
  return value;
}

export function listingChanges(changes: ListingChanges) {
  const collectionsChanged = !isDeepStrictEqual(
    [...changes.collectionsBefore].sort(), [...changes.collectionsAfter].sort(),
  );
  return {
    designChanged: !isDeepStrictEqual(storedListingRow(changes.before), storedListingRow(changes.after)),
    listingChanged: !isDeepStrictEqual(storedListingRow(changes.listingBefore), storedListingRow(changes.listingAfter)),
    collectionsChanged,
  };
}
