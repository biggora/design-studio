import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({ rpc }) }));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
import { ingestListing } from "./database";
import type { IngestInput } from "@/lib/listings";

const body: IngestInput = {
  design: { sourceImageId: 1, sha256: "a".repeat(64), title: "Space cat" },
  listing: { platform: "teepublic", account: "main", externalId: "123", url: "https://www.teepublic.com/t-shirt/123-space-cat" },
};
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("DATABASE_PROVIDER", "supabase");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://example.test");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-only");
});
afterEach(() => vi.unstubAllEnvs());

describe("listing change-tracking RPC", () => {
  it("uses the transactional wrapper and preserves its internal snapshots", async () => {
    const result = { design: { id: "id" }, changes: { before: null, after: { id: "id" } } };
    rpc.mockResolvedValue({ data: result, error: null });
    expect(await ingestListing(body)).toBe(result);
    expect(rpc).toHaveBeenCalledExactlyOnceWith("ingest_design_listing_with_changes", {
      payload: body, slug_base: "space-cat",
    });
  });
  it("returns retryable 503 before mutation when migration 019 is unavailable", async () => {
    rpc.mockResolvedValue({ data: null, error: { code: "PGRST202" } });
    await expect(ingestListing(body)).rejects.toMatchObject({ status: 503, code: "NOT_CONFIGURED" });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls[0][0]).toBe("ingest_design_listing_with_changes");
  });
  it("keeps the existing conflict response", async () => {
    rpc.mockResolvedValue({ data: null, error: { code: "P0001", message: "Identity conflict", details: '{"designId":"other"}' } });
    await expect(ingestListing(body)).rejects.toMatchObject({ status: 409, code: "CONFLICT", details: { designId: "other" } });
  });
});
