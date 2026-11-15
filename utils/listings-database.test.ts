import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import mysql from "mysql2/promise";
import { CdnImageItem, CdnImageResult, IngestInput, IngestMutationResult, parseIngestInput } from "@/lib/listings";
import { listingChanges } from "@/lib/listing-changes";
import { designSlugBase } from "@/lib/slug";
import { ingestListingMySQL } from "@/utils/listings-database";
import { getDesignCdnImageMySQL, setDesignCdnImageMySQL } from "@/utils/cdn-image-database";

vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
const exec = promisify(execFile);
const pgContainer = "design-studio-listings-postgres";
const runDbTests = process.env.LISTINGS_TEST_DATABASES === "1";

function input(overrides: Partial<IngestInput> = {}): IngestInput {
  return parseIngestInput({
    design: { sourceImageId: 299, sha256: "a".repeat(64), title: "Space cat", tags: ["space", "cat"], backgroundColor: "#000000" },
    listing: { platform: "redbubble", account: "redbubble:main", externalId: "184507566", url: "https://www.redbubble.com/shop/ap/184507566" },
    ...overrides,
  });
}
const cdnKey = `designs/${"a".repeat(16)}`;
const cdnImage = (["flat-full", "hanger-full", "flat-close", "hanger-close"] as const).map((kind, i) => (
  { key: `${cdnKey}/mockups/${String(i + 1).repeat(16)}`, kind, version: 1, width: 1024, height: 1536 }
));
const bumpedImage = cdnImage.map(mockup => ({ ...mockup, version: 2 }));
function sqlString(value: string): string { return `'${value.replace(/'/g, "''")}'`; }
async function pgSql(sql: string): Promise<string> {
  const { stdout } = await exec("docker", ["exec", pgContainer, "psql", "-X", "-qAt", "-U", "postgres", "-d", "listings_test", "-v", "ON_ERROR_STOP=1", "-c", sql]);
  return stdout.trim();
}

// Explicit opt-in, fixed disposable local targets, and no .env loading. These tests
// must never use the deployment's Supabase URL or MYSQL_* settings.
describe.skipIf(!runDbTests).each(["postgres", "mysql"] as const)("listings transaction (%s)", provider => {
  let pool: mysql.Pool;
  const query = async (sql: string): Promise<Record<string, unknown>[]> => {
    if (provider === "postgres") {
      const result = await pgSql(`SELECT coalesce(json_agg(t), '[]'::json) FROM (${sql}) t`);
      return JSON.parse(result);
    }
    const [rows] = await pool.query<mysql.RowDataPacket[]>(sql);
    return rows;
  };
  const execute = async (sql: string) => {
    if (provider === "postgres") await pgSql(sql); else await pool.query(sql);
  };
  const ingest = async (body: IngestInput): Promise<IngestMutationResult> => {
    if (provider === "mysql") return ingestListingMySQL(pool, body);
    return JSON.parse(await pgSql(`SET ROLE service_role; SELECT public.ingest_design_listing_with_changes(${sqlString(JSON.stringify(body))}::jsonb, ${sqlString(designSlugBase(body.design.title, body.design.sourceImageId))})`));
  };
  const designs = () => query("SELECT * FROM designs");
  const listings = () => query("SELECT * FROM design_listings");
  beforeAll(async () => {
    if (provider === "postgres") {
      await pgSql("DO $$ BEGIN CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END $$; DROP SCHEMA public CASCADE; CREATE SCHEMA public; GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;");
      // Upgrade a pre-ingest install, then rerun the idempotent PG migrations.
      const schema = readFileSync("init/postgres_tables.sql", "utf8").split("CREATE TABLE IF NOT EXISTS public.design_listings")[0]
        .replace('"externalId" bigint null,', '"externalId" bigint not null,')
        .replace(/^.*(?:"sourceImageId" bigint|sha256 text|source text).*\r?\n/gm, "");
      await pgSql(schema);
      await pgSql(readFileSync("init/migrations/003_design_listings_postgres.sql", "utf8"));
      await pgSql(readFileSync("init/migrations/003_design_listings_postgres.sql", "utf8"));
      await pgSql(readFileSync("init/migrations/005_design_cdn_image_postgres.sql", "utf8"));
      await pgSql(readFileSync("init/migrations/005_design_cdn_image_postgres.sql", "utf8"));
      await pgSql(readFileSync("init/migrations/006_listing_extra_mockups_postgres.sql", "utf8"));
      await pgSql(readFileSync("init/migrations/008_design_cdn_image_api_postgres.sql", "utf8"));
      await pgSql(readFileSync("init/migrations/006_listing_extra_mockups_postgres.sql", "utf8"));
      await pgSql(readFileSync("init/migrations/008_design_cdn_image_api_postgres.sql", "utf8"));
      await pgSql(readFileSync("init/migrations/018_ingest_collections_postgres.sql", "utf8"));
      await pgSql(readFileSync("init/migrations/018_ingest_collections_postgres.sql", "utf8"));
      await pgSql(readFileSync("init/migrations/019_listing_changes_postgres.sql", "utf8"));
      await pgSql(readFileSync("init/migrations/019_listing_changes_postgres.sql", "utf8"));
      await pgSql("GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;");
    } else {
      pool = mysql.createPool({ host: "127.0.0.1", port: Number(process.env.LISTINGS_MYSQL_PORT || 33316), user: "root", password: "listings-test", database: "listings_test", dateStrings: true, multipleStatements: true });
      await pool.query("DROP TABLE IF EXISTS design_listings, design_collections, collections, designs, studio");
      const schema = readFileSync("init/mysql_tables.sql", "utf8").split("CREATE TABLE design_listings")[0]
        .replace('`externalId` BIGINT NULL,', '`externalId` BIGINT NOT NULL,')
        .replace('title VARCHAR(500) NOT NULL,', 'title VARCHAR(255) NOT NULL,')
        .replace(/^.*(?:`sourceImageId` BIGINT|sha256 VARCHAR|source TEXT).*\r?\n/gm, "");
      await pool.query(schema);
      await pool.query(readFileSync("init/migrations/003_design_listings_mysql.sql", "utf8"));
      await pool.query(readFileSync("init/migrations/005_design_cdn_image_mysql.sql", "utf8"));
    }
  }, 30000);
  beforeEach(async () => { await execute("DELETE FROM designs"); await execute("DELETE FROM collections"); });
  afterAll(async () => { if (pool) await pool.end(); });

  it("creates a design and listing and mirrors canonical Redbubble fields", async () => {
    const result = await ingest(input());
    expect(result.created).toEqual({ design: true, listing: true });
    expect(result.design).toMatchObject({ title: "Space cat", externalId: 184507566, sha256: "a".repeat(64), sourceImageId: 299, cdnImage: null });
    const [saved] = await designs();
    expect(saved).toMatchObject({ source: "pod-studio", keywords: "space,cat", backgroundColor: "#000000", externalLink: input().listing.url });
    expect(await listings()).toHaveLength(1);
    expect(listingChanges(result.changes)).toEqual({ designChanged: true, listingChanged: true, collectionsChanged: false });
  });
  it("reports a retry as unchanged and preserves both timestamps, including concurrent retries", async () => {
    const body = input();
    await ingest(body);
    const column = provider === "postgres" ? '"updatedAt"' : '`updatedAt`';
    await execute(`UPDATE designs SET ${column} = '2026-01-01 00:00:00';`);
    await execute(`UPDATE design_listings SET ${column} = '2026-01-01 00:00:00';`);
    const designBefore = (await designs())[0];
    const listingBefore = (await listings())[0];
    for (const result of await Promise.all([ingest(body), ingest(body)])) {
      expect(listingChanges(result.changes)).toEqual({ designChanged: false, listingChanged: false, collectionsChanged: false });
    }
    expect((await designs())[0].updatedAt).toEqual(designBefore.updatedAt);
    expect((await listings())[0].updatedAt).toEqual(listingBefore.updatedAt);
  });
  it("distinguishes marketplace changes from changed mockups", async () => {
    const body = input();
    await ingest(body);
    body.listing.url += "?ref=changed";
    expect(listingChanges((await ingest(body)).changes)).toEqual({ designChanged: false, listingChanged: true, collectionsChanged: false });
    body.design.cdnImage = cdnImage;
    expect(listingChanges((await ingest(body)).changes)).toEqual({ designChanged: true, listingChanged: false, collectionsChanged: false });
    expect(listingChanges((await ingest(body)).changes)).toEqual({ designChanged: false, listingChanged: false, collectionsChanged: false });
  });
  it("does not report discarded design fields or reordered JSON as storefront changes", async () => {
    const body = input();
    body.listing.extra = { a: 1, b: { c: 2, d: 3 } };
    await ingest(body);
    body.design.title = "Ignored replacement title";
    body.design.tags = ["ignored replacement tags"];
    body.design.backgroundColor = "#FFFFFF";
    body.listing.extra = { b: { d: 3, c: 2 }, a: 1 };
    expect(listingChanges((await ingest(body)).changes)).toEqual({ designChanged: false, listingChanged: false, collectionsChanged: false });
  });
  it("adds collections and curated props alongside platform links, with idempotent repeats", async () => {
    await execute(`INSERT INTO collections (id, ${provider === "postgres" ? '"externalId"' : '`externalId`'}, title) VALUES ('10000000-0000-4000-8000-000000000001', '1', 'Pets'), ('10000000-0000-4000-8000-000000000002', '2', 'Programming')`);
    const body = input();
    body.design.collections = ["Pets"];
    const result = await ingest(body);
    const tp = input();
    tp.design.collections = ["Programming"];
    tp.listing = {platform: "teepublic", account: "teepublic:main", externalId: "123", url: "https://www.teepublic.com/t-shirt/123-space-cat"};
    const added = await ingest(tp);
    expect(added.changes.collectionsBefore).toEqual(["Pets"]);
    expect(added.changes.collectionsAfter).toEqual(["Pets", "Programming"]);
    expect(listingChanges(added.changes)).toEqual({ designChanged: true, listingChanged: true, collectionsChanged: true });
    expect(listingChanges((await ingest(tp)).changes)).toEqual({ designChanged: false, listingChanged: false, collectionsChanged: false });
    const [saved] = await designs();
    const props = typeof saved.props === "string" ? JSON.parse(saved.props) : saved.props;
    expect(saved.collection).toBe("Pets");
    expect(props).toMatchObject({curatedCollections: ["Pets", "Programming"], teepublicId: "123", teepublicLink: tp.listing.url});
    expect(await query(`SELECT * FROM design_collections WHERE ${provider === "postgres" ? '"designId"' : 'designId'} = ${sqlString(result.design.id)}`)).toHaveLength(2);
    await ingest(input()); // absent and empty fields never clear assignments
    body.design.collections = [];
    await ingest(body);
    expect((await designs())[0].collection).toBe("Pets");
    expect(await query("SELECT * FROM design_collections")).toHaveLength(2);
  });
  it("rolls back the listing and design if a requested collection does not exist", async () => {
    const body = input();
    body.design.collections = ["Unknown collection"];
    await expect(ingest(body)).rejects.toThrow();
    expect(await designs()).toEqual([]);
    expect(await listings()).toEqual([]);
    expect(await query("SELECT * FROM design_collections")).toEqual([]);
  });
  it("links all existing collections sharing a title, as native curation does", async () => {
    await execute(`INSERT INTO collections (id, ${provider === "postgres" ? '"externalId"' : '`externalId`'}, title) VALUES ('10000000-0000-4000-8000-000000000001', '1', 'Pets'), ('10000000-0000-4000-8000-000000000002', '2', 'Pets')`);
    const body = input();
    body.design.collections = ["Pets"];
    await ingest(body);
    expect((await designs())[0].collection).toBe("Pets");
    expect(await query("SELECT * FROM design_collections")).toHaveLength(2);
  });
  it("rolls back partial collection additions and a new platform link together", async () => {
    await execute(`INSERT INTO collections (id, ${provider === "postgres" ? '"externalId"' : '`externalId`'}, title) VALUES ('10000000-0000-4000-8000-000000000001', '1', 'Pets')`);
    await ingest(input());
    const before = await designs();
    const tp = input();
    tp.design.collections = ["Pets", "Unknown collection"];
    tp.listing = {platform: "teepublic", account: "teepublic:main", externalId: "123", url: "https://www.teepublic.com/t-shirt/123-space-cat"};
    await expect(ingest(tp)).rejects.toThrow();
    expect(await designs()).toEqual(before);
    expect(await listings()).toHaveLength(1);
    expect(await query("SELECT * FROM design_collections")).toEqual([]);
  });
  it("stores cdnImage on create and returns it in the design response", async () => {
    const body = input();
    body.design.cdnImage = cdnImage;
    const result = await ingest(body);
    expect(result.design.cdnImage).toEqual(cdnImage);
    const raw = (await designs())[0].cdnImage;
    expect(typeof raw === "string" ? JSON.parse(raw) : raw).toEqual(cdnImage);
  });
  it("overwrites a changed cdnImage, keeps it when absent, and treats an identical repeat as a no-op", async () => {
    const body = input();
    body.design.cdnImage = cdnImage;
    await ingest(body);
    const stored = async (): Promise<unknown> => {
      const raw = (await designs())[0].cdnImage;
      return typeof raw === "string" ? JSON.parse(raw) : raw;
    };
    const bumped = input();
    bumped.design.cdnImage = bumpedImage;
    const second = await ingest(bumped);
    expect(second.design.cdnImage).toEqual(bumpedImage);
    expect(await stored()).toEqual(bumpedImage);
    const absent = await ingest(input());
    expect(absent.design.cdnImage).toEqual(bumpedImage);
    expect(await stored()).toEqual(bumpedImage);
    const identical = await ingest(bumped);
    expect(identical.design.cdnImage).toEqual(bumpedImage);
    expect(await stored()).toEqual(bumpedImage);
    const fewer = input();
    fewer.design.cdnImage = [cdnImage[1]];
    expect((await ingest(fewer)).design.cdnImage).toEqual([cdnImage[1]]);
    expect(await stored()).toEqual([cdnImage[1]]);
  });
  describe("set_design_cdn_image (PUT /api/v1/designs/cdn-image)", () => {
    const mockupsFor = (sha: string, count = 4): CdnImageItem["cdnImage"] =>
      (["flat-full", "hanger-full", "flat-close", "hanger-close"] as const).slice(0, count).map((kind, i) => (
        { key: `designs/${sha.slice(0, 16)}/mockups/${String(i + 1).repeat(16)}`, kind, version: 1, width: 1024, height: 1536 }
      ));
    const setImage = async (items: CdnImageItem[]): Promise<CdnImageResult[]> => {
      if (provider === "mysql") return setDesignCdnImageMySQL(pool, items);
      return JSON.parse(await pgSql(`SET ROLE service_role; SELECT public.set_design_cdn_image(${sqlString(JSON.stringify(items))}::jsonb)`));
    };
    const SHA_B = "b".repeat(64);
    const SHA_C = "c".repeat(64);
    const byId = async (title: string): Promise<Record<string, unknown> & { id: string; updatedAt: unknown }> => {
      const [row] = await query(`SELECT * FROM designs WHERE title = ${sqlString(title)}`);
      return { ...row, id: row.id as string, updatedAt: row.updatedAt, cdnImage: typeof row.cdnImage === "string" ? JSON.parse(row.cdnImage) : row.cdnImage };
    };
    // Design A (Space cat: sha a.., source 299, Redbubble 184507566) and design B (sha b.., source 300, Redbubble 184507567).
    const seedTwo = async () => {
      await ingest(input());
      const second = input();
      second.design.title = "Other cat"; second.design.sourceImageId = 300; second.design.sha256 = SHA_B;
      second.listing.externalId = "184507567"; second.listing.url = "https://www.redbubble.com/shop/ap/184507567";
      await ingest(second);
    };
    const A = "a".repeat(64);

    it("resolves by sha256, sourceImageId and redbubbleId, overwrites the array, bumps updatedAt, and touches nothing else", async () => {
      await seedTwo();
      const before = await byId("Space cat");
      await new Promise(resolve => setTimeout(resolve, 1100));
      for (const [i, identifier] of ([{ sha256: A }, { sourceImageId: 299 }, { redbubbleId: "184507566" }] as const).entries()) {
        const cdnImage = mockupsFor(A, 4 - i);
        const [result] = await setImage([{ ...identifier, cdnImage }]);
        expect(result).toMatchObject({ index: 0, status: "updated", designId: before.id, cdnImage });
        expect((await byId("Space cat")).cdnImage).toEqual(cdnImage);
      }
      const after = await byId("Space cat");
      const unchanged = (row: typeof before) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== "cdnImage" && key !== "updatedAt"));
      expect(unchanged(after)).toEqual(unchanged(before));
      expect(after.updatedAt).not.toEqual(before.updatedAt);
      expect((await byId("Other cat")).cdnImage).toBeNull();
    });

    it("reports not_found, and conflicts for identifiers of different designs, a different stored identity, or foreign keys", async () => {
      await seedTwo();
      const results = await setImage([
        { sha256: "d".repeat(64), cdnImage: mockupsFor("d".repeat(64)) },
        { sha256: A, sourceImageId: 300, cdnImage: mockupsFor(A) },
        { redbubbleId: "184507567", sourceImageId: 299, cdnImage: mockupsFor(SHA_B) },
        { sourceImageId: 299, sha256: SHA_C, cdnImage: mockupsFor(SHA_C) },
        { sourceImageId: 299, cdnImage: mockupsFor(SHA_B) },
        { redbubbleId: "1", sourceImageId: 999, cdnImage: mockupsFor(A) },
      ]);
      expect(results.map(r => r.status)).toEqual(["not_found", "conflict", "conflict", "conflict", "conflict", "not_found"]);
      expect(results[1].designId).toBeUndefined();
      expect(results[3]).toMatchObject({ designId: (await byId("Space cat")).id, message: expect.stringMatching(/sha256/) });
      expect(results[4].message).toMatch(/keys/);
      expect((await byId("Space cat")).cdnImage).toBeNull();
      expect((await byId("Other cat")).cdnImage).toBeNull();
    });

    it("fills a NULL sha256/sourceImageId from the item, and otherwise accepts any shared prefix for a design with no sha256", async () => {
      await execute(`INSERT INTO designs (${provider === "postgres" ? '"externalId"' : "externalId"}, title, description, keywords, props) VALUES (777, 'Scraped', 'd', 'k', '{}')`);
      const noSha = await setImage([{ redbubbleId: "777", cdnImage: mockupsFor(SHA_C, 2) }]);
      expect(noSha[0].status).toBe("updated");
      expect(await byId("Scraped")).toMatchObject({ sha256: null, sourceImageId: null, cdnImage: mockupsFor(SHA_C, 2) });
      const filled = await setImage([{ redbubbleId: "777", sha256: SHA_C, sourceImageId: 555, cdnImage: mockupsFor(SHA_C) }]);
      expect(filled[0].status).toBe("updated");
      expect(await byId("Scraped")).toMatchObject({ sha256: SHA_C, sourceImageId: 555, cdnImage: mockupsFor(SHA_C) });
      // Now that the design has a sha256, the keys must follow it.
      expect((await setImage([{ redbubbleId: "777", cdnImage: mockupsFor(A) }]))[0].status).toBe("conflict");
    });

    it("applies the good items of a mixed batch in order and leaves the others untouched", async () => {
      await seedTwo();
      const results = await setImage([
        { sha256: A, cdnImage: mockupsFor(A) },
        { sourceImageId: 12345, cdnImage: mockupsFor(A) },
        { sha256: A, sourceImageId: 300, cdnImage: mockupsFor(A) },
        { redbubbleId: "184507567", cdnImage: mockupsFor(SHA_B, 1) },
      ]);
      expect(results.map(r => [r.index, r.status])).toEqual([[0, "updated"], [1, "not_found"], [2, "conflict"], [3, "updated"]]);
      expect((await byId("Space cat")).cdnImage).toEqual(mockupsFor(A));
      expect((await byId("Other cat")).cdnImage).toEqual(mockupsFor(SHA_B, 1));
    });

    it.skipIf(provider !== "postgres")("is callable only by the service role", async () => {
      await expect(pgSql("SET ROLE anon; SELECT public.set_design_cdn_image('[]')")).rejects.toThrow(/permission denied/i);
      await expect(pgSql("SET ROLE authenticated; SELECT public.set_design_cdn_image('[]')")).rejects.toThrow(/permission denied/i);
      expect(await pgSql("SET ROLE service_role; SELECT public.set_design_cdn_image('[]')")).toBe("[]");
    });

    it.skipIf(provider !== "mysql")("reads the stored array back by sha256, sourceImageId and redbubbleId", async () => {
      await seedTwo();
      await setImage([{ sha256: A, cdnImage: mockupsFor(A) }]);
      const id = (await byId("Space cat")).id;
      for (const lookup of [{ sha256: A }, { sourceImageId: 299 }, { redbubbleId: "184507566" }]) {
        expect(await getDesignCdnImageMySQL(pool, lookup)).toEqual({ designId: id, cdnImage: mockupsFor(A) });
      }
      expect(await getDesignCdnImageMySQL(pool, { sourceImageId: 300 })).toMatchObject({ cdnImage: null });
      expect(await getDesignCdnImageMySQL(pool, { sourceImageId: 4040 })).toBeNull();
    });
  });
  it("repeat updates only supplied listing fields; preserves publish time and curated design", async () => {
    const body = input();
    body.listing.tags = ["original"];
    body.listing.title = "Listing title";
    body.listing.publishedAt = "2026-10-07T08:10:00.000Z";
    body.listing.extra = { backgroundColor: "#fff" };
    const first = await ingest(body);
    const repeated = input();
    repeated.design.title = "Changed title";
    repeated.design.tags = ["changed"];
    repeated.listing.description = "New listing description";
    const second = await ingest(repeated);
    expect(second.created).toEqual({ design: false, listing: false });
    expect(second.design).toEqual(first.design);
    expect(second.listing).toMatchObject({ id: first.listing.id, tags: ["original"], title: "Listing title", extra: { backgroundColor: "#fff" } });
    expect(new Date(second.listing.publishedAt!).toISOString()).toBe("2026-10-07T08:10:00.000Z");
    expect((await listings())[0].description).toBe("New listing description");
    expect((await designs())[0].keywords).toBe("space,cat");
  });
  it("adds a second platform to the same design by hash", async () => {
    const first = await ingest(input());
    const next = input();
    next.listing = { platform: "teepublic", account: "teepublic:main", externalId: "99914330", url: "https://www.teepublic.com/t-shirt/99914330-space-cat" };
    next.design.title = "Different platform title";
    const second = await ingest(next);
    expect(second.design.id).toBe(first.design.id);
    expect(second.created).toEqual({ design: false, listing: true });
    expect(await designs()).toHaveLength(1);
    expect(await listings()).toHaveLength(2);
    expect((await designs())[0].props).toMatchObject({ teepublicLink: next.listing.url, teepublicId: "99914330" });
  });
  it("supports multiple Redbubble accounts without rewriting the first legacy work ID", async () => {
    const first = await ingest(input());
    const next = input(); next.listing.account = "redbubble:second"; next.listing.externalId = "184507567"; next.listing.url = "https://www.redbubble.com/shop/ap/184507567";
    const second = await ingest(next);
    expect(second.design.id).toBe(first.design.id);
    expect(second.design.externalId).toBe(184507566);
    expect(second.created.listing).toBe(true);
    expect(await listings()).toHaveLength(2);
    expect((await designs())[0].externalLink).toBe(next.listing.url);
  });
  it.each(["redbubble", "teepublic"] as const)("adopts a scraper-created %s row and preserves curated fields", async platform => {
    const props = platform === "teepublic" ? '{"teepublicId":"99914330","custom":"curated"}' : '{"custom":"curated"}';
    await execute(`INSERT INTO designs (${provider === "postgres" ? '"externalId"' : 'externalId'}, title, description, keywords, props) VALUES (184507566, 'Curated title', 'Curated description', 'curated tags', ${sqlString(props)})`);
    const body = input();
    if (platform === "teepublic") body.listing = { platform, account: "teepublic:main", externalId: "99914330", url: "https://www.teepublic.com/t-shirt/99914330-space-cat" };
    else body.listing.extra = { mockupTshirt: "https://ih1.redbubble.net/image.1.7566/ssrco,classic_tee,flatlay,fafafa:ca443f4786,front.jpg" };
    const result = await ingest(body);
    expect(result.created).toEqual({ design: false, listing: true });
    expect(result.design.title).toBe("Curated title");
    const [saved] = await designs();
    expect(saved).toMatchObject({ description: "Curated description", keywords: "curated tags", source: "pod-studio", sha256: "a".repeat(64), sourceImageId: 299, props: { custom: "curated" } });
    if (platform === "redbubble") expect(saved.props).toMatchObject({ mockup_tshirt: body.listing.extra!.mockupTshirt });
  });
  it("fills empty hat/mug/mousepad mockup props from extra and never overwrites a stored value", async () => {
    const hat = "https://ih1.redbubble.net/image.2.7566/ssrco,dad_hat,product,101010:01c5ca27c6,front_three_quarter,wide_portrait,750x1000-bg,f8f8f8.webp";
    const mug = "https://ih1.redbubble.net/image.3.7566/ur,classic_mug_left,wide_portrait,750x1000.webp";
    const pad = "https://ih1.redbubble.net/image.4.7566/ur,mouse_pad_small_flatlay_prop,wide_portrait,750x1000.webp";
    await execute(`INSERT INTO designs (${provider === "postgres" ? '"externalId"' : "externalId"}, title, description, keywords, props) VALUES (184507566, 'Curated title', 'Curated description', 'curated tags', ${sqlString(JSON.stringify({ mockup_mug: "https://ih1.redbubble.net/curated-mug.webp", custom: "curated" }))})`);
    const body = input();
    body.listing.extra = { mockupHat: hat, mockupMug: mug, mockupMousepad: pad };
    await ingest(body);
    expect((await designs())[0].props).toEqual({ custom: "curated", mockup_mug: "https://ih1.redbubble.net/curated-mug.webp", mockup_hat: hat, mockup_mousepad: pad });
  });
  it("rejects a title clash and rolls back all writes", async () => {
    await ingest(input());
    const next = input();
    next.design.sourceImageId = 300; next.design.sha256 = "b".repeat(64);
    next.listing.externalId = "184507567";
    await expect(ingest(next)).rejects.toThrow(/conflict/i);
    expect(await designs()).toHaveLength(1);
    expect(await listings()).toHaveLength(1);
  });
  it("rejects a listing external ID owned by another design and rolls back creation", async () => {
    const first = input();
    first.listing = { platform: "spreadshirt", account: "spreadshirt:main", externalId: "abc", url: "https://spreadshirt.com/abc" };
    await ingest(first);
    const next = input(); next.design = { sourceImageId: 300, sha256: "b".repeat(64), title: "Other design" }; next.listing = first.listing;
    await expect(ingest(next)).rejects.toThrow(/another design/i);
    expect(await designs()).toHaveLength(1);
  });
  it("rejects inconsistent hash and sourceImageId with both design IDs", async () => {
    const first = await ingest(input());
    const next = input(); next.design = { sourceImageId: 300, sha256: "b".repeat(64), title: "Other design" }; next.listing = { platform: "spreadshirt", account: "spreadshirt:main", externalId: "abc", url: "https://spreadshirt.com/abc" };
    const second = await ingest(next);
    next.design.sha256 = first.design.sha256!;
    await expect(ingest(next)).rejects.toThrow(/different designs/i);
    expect(await listings()).toHaveLength(2);
    expect(second.design.id).not.toBe(first.design.id);
  });
  it("rejects a second listing for the same platform/account", async () => {
    const body = input(); body.listing = { platform: "teepublic", account: "teepublic:main", externalId: "123", url: "https://teepublic.com/t-shirt/123-cat" };
    await ingest(body); body.listing.externalId = "124";
    await expect(ingest(body)).rejects.toThrow(/Account already/i);
    expect(await listings()).toHaveLength(1);
    expect((await designs())[0].props).toMatchObject({ teepublicId: "123" });
  });
  it("keeps a non-Redbubble design visible in the normalized public DTO", async () => {
    const body = input(); body.listing = { platform: "teepublic", account: "teepublic:main", externalId: "123", url: "https://teepublic.com/t-shirt/123-cat" };
    const result = await ingest(body);
    expect(result.design.externalId).toBeNull();
    expect((await designs())[0].externalLink).toBeNull();
    const { mapRowToDesign } = await import("@/utils/database");
    const { toPublicPrint } = await import("@/lib/public-api");
    const design = mapRowToDesign((await designs())[0] as mysql.RowDataPacket);
    expect(toPublicPrint(design)).toMatchObject({ id: result.design.id, title: "Space cat", link: "", imageUrl: "", teepublicLink: body.listing.url });
  });
  it("allocates unique stable slugs including non-ASCII titles", async () => {
    const first = input(); first.design.title = "Cat!"; await ingest(first);
    const next = input(); next.design = { sourceImageId: 300, sha256: "b".repeat(64), title: "Cat" }; next.listing = { platform: "spreadshirt", account: "spreadshirt:main", externalId: "abc", url: "https://spreadshirt.com/abc" };
    expect((await ingest(next)).design.slug).toBe("cat-2");
    next.design = { sourceImageId: 301, sha256: "c".repeat(64), title: "猫" }; next.listing.externalId = "def";
    expect((await ingest(next)).design.slug).toBe("design-301");
  });
  it("supports the 500-character title limit", async () => {
    const body = input(); body.design.title = "a".repeat(500);
    expect((await ingest(body)).design.title).toHaveLength(500);
  });
  if (provider === "postgres") it("restricts anon to safe link columns and forbids the write RPC", async () => {
    await expect(pgSql("SET ROLE anon; SELECT * FROM design_listings")).rejects.toThrow(/permission denied/i);
    await expect(pgSql("SET ROLE anon; SELECT ingest_design_listing('{}', 'x')")).rejects.toThrow(/permission denied/i);
    await expect(pgSql("SET ROLE authenticated; SELECT ingest_design_listing('{}', 'x')")).rejects.toThrow(/permission denied/i);
    await expect(pgSql("SET ROLE anon; SELECT ingest_design_listing_with_changes('{}', 'x')")).rejects.toThrow(/permission denied/i);
    await expect(pgSql("SET ROLE authenticated; SELECT ingest_design_listing_with_changes('{}', 'x')")).rejects.toThrow(/permission denied/i);
    expect(await pgSql("SET ROLE anon; SELECT count(url) FROM design_listings")).toBe("0");
    await expect(pgSql("SET ROLE anon; INSERT INTO design_listings DEFAULT VALUES")).rejects.toThrow(/permission denied/i);
  });
});
