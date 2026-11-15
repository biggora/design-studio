import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ListingChanges } from "./listing-changes";

const { revalidate, config, designs, sections } = vi.hoisted(() => ({
  revalidate: vi.fn(), config: vi.fn(), designs: vi.fn(), sections: vi.fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath: revalidate }));
vi.mock("@/utils/database", () => ({ getSiteConfig: config, fetchDesigns: designs, fetchGiftPageSections: sections }));
import { revalidateListingPages } from "./listing-revalidation";

const row = { id: "id-1", slug: "space-cat", title: "Space cat", keywords: "cat", collection: "Pets", active: true, cdnImage: null };
const listing = { id: "listing-1", url: "https://store/old" };
const gift = (slug: string, topic: string) => ({
  slug, topic, title: slug, description: "Description", intro: "Intro",
  sections: [{ collection: "Pets", heading: "Pets" }],
});
const snapshot = (): ListingChanges => ({
  before: { ...row }, after: { ...row }, listingBefore: { ...listing }, listingAfter: { ...listing },
  collectionsBefore: ["Pets"], collectionsAfter: ["Pets"],
});
const paths = () => revalidate.mock.calls.map(([path]) => path);

beforeEach(() => {
  vi.resetAllMocks();
  config.mockResolvedValue({
    collectionPages: [{ collection: "Pets", title: "Pets", description: "Description", intro: "Intro" }],
    giftPages: [gift("gifts-for-pet-lovers", "pet-lovers"), gift("christmas-gift-ideas", "christmas")],
  });
  designs.mockResolvedValue({ designs: [], total: 0 });
  sections.mockResolvedValue([]);
});

describe("listing cache invalidation", () => {
  it("does no database reads or invalidation for a retry, including changed bookkeeping timestamps", async () => {
    const changes = snapshot();
    changes.before!.updatedAt = "old";
    changes.after.updatedAt = "new";
    await revalidateListingPages(changes);
    expect(revalidate).not.toHaveBeenCalled();
    expect(config).not.toHaveBeenCalled();
    expect(designs).not.toHaveBeenCalled();
  });
  it("limits a listing-only update to that print's canonical and legacy pages", async () => {
    const changes = snapshot();
    changes.listingAfter.url = "https://store/new";
    await revalidateListingPages(changes);
    expect(paths()).toEqual(["/designs/id-1", "/p/id-1", "/designs/space-cat", "/p/space-cat"]);
    expect(config).not.toHaveBeenCalled();
  });
  it("refreshes matching gift detail pages for older artwork without rewriting unrelated indexes", async () => {
    const changes = snapshot();
    changes.after.cdnImage = [{ version: 2 }];
    await revalidateListingPages(changes);
    expect(paths()).toContain("/designs");
    expect(paths()).toContain("/gifts/gifts-for-pet-lovers");
    for (const path of ["/", "/collections", "/gifts", "/sitemap.xml", "/gifts/christmas-gift-ideas"]) {
      expect(paths()).not.toContain(path);
    }
    expect(revalidate.mock.calls.every(call => call.length === 1 && !String(call[0]).includes("["))).toBe(true);
  });
  it("refreshes home and index thumbnails when they show the changed print", async () => {
    const changes = snapshot();
    changes.after.cdnImage = [{ version: 2 }];
    designs.mockResolvedValue({ designs: [row], total: 1 });
    sections.mockResolvedValue([{ designs: [row] }]);
    await revalidateListingPages(changes);
    expect(paths()).toEqual(expect.arrayContaining(["/", "/collections", "/gifts"]));
    expect(paths()).not.toContain("/sitemap.xml");
  });
  it("refreshes discovery and only matching gifts on a new print", async () => {
    const changes = snapshot();
    changes.before = null;
    changes.listingBefore = null;
    changes.collectionsBefore = [];
    await revalidateListingPages(changes);
    expect(paths()).toEqual(expect.arrayContaining(["/", "/collections", "/gifts", "/sitemap.xml", "/gifts/gifts-for-pet-lovers"]));
    expect(paths()).not.toContain("/gifts/christmas-gift-ideas");
  });
  it("handles membership-only updates and refreshes old and new gift matches", async () => {
    const changes = snapshot();
    changes.collectionsAfter.push("Programming");
    await revalidateListingPages(changes);
    expect(paths()).toContain("/collections");
    expect(paths()).toContain("/sitemap.xml");
    changes.after.title = "Christmas tree";
    changes.after.keywords = "christmas";
    revalidate.mockClear();
    await revalidateListingPages(changes);
    expect(paths()).toEqual(expect.arrayContaining(["/gifts/gifts-for-pet-lovers", "/gifts/christmas-gift-ideas"]));
  });
  it("does not invalidate public pages when an inactive print is updated", async () => {
    const changes = snapshot();
    changes.before!.active = false;
    changes.after.active = false;
    changes.listingAfter.url = "https://store/new";
    await revalidateListingPages(changes);
    expect(revalidate).not.toHaveBeenCalled();
  });
});
