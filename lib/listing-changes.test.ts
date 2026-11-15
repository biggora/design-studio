import { describe, expect, it } from "vitest";
import { listingChanges, type ListingChanges } from "./listing-changes";

const snapshot = (): ListingChanges => ({
  before: { id: "design", props: { a: 1, b: 2 }, updatedAt: "old" },
  after: { id: "design", props: { b: 2, a: 1 }, updatedAt: "new" },
  listingBefore: { id: "listing", url: "https://store/old", updatedAt: "old" },
  listingAfter: { id: "listing", url: "https://store/old", updatedAt: "new" },
  collectionsBefore: ["Pets", "Space"], collectionsAfter: ["Space", "Pets"],
});

describe("listing transaction changes", () => {
  it("ignores timestamps, JSON object key order and membership order", () => {
    expect(listingChanges(snapshot())).toEqual({ designChanged: false, listingChanged: false, collectionsChanged: false });
  });
  it("compares MySQL JSON strings by value", () => {
    const change = snapshot();
    change.before!.props = '{"a":1,"b":2}';
    expect(listingChanges(change).designChanged).toBe(false);
  });
  it("distinguishes a changed link from changed artwork and collection membership", () => {
    const change = snapshot();
    change.listingAfter.url = "https://store/new";
    expect(listingChanges(change)).toEqual({ designChanged: false, listingChanged: true, collectionsChanged: false });
    change.after.cdnImage = [{ version: 2 }];
    change.collectionsAfter.push("Programming");
    expect(listingChanges(change)).toEqual({ designChanged: true, listingChanged: true, collectionsChanged: true });
  });
});
