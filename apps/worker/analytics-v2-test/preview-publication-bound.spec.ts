import { describe, expect, it } from "vitest";
import { PREVIEW_CACHE_JSON_LIMIT_BYTES } from "../src/admin-community-allowance";
import { writeAnalyticsV2Preview } from "../src/analytics-v2/store-publication";

describe("bounded PostgreSQL preview publication", () => {
  it("publishes at the UTF-8 limit and clears oversized previews", async () => {
    const writes: unknown[][] = [];
    const client = { query: async (_sql: string, values: unknown[]) => { writes.push(values); } };
    const stamp = { kernel: { kernelId: 28 }, manifestVersion: 3 };
    const atLimit = "é".repeat((PREVIEW_CACHE_JSON_LIMIT_BYTES - 2) / 2);
    await writeAnalyticsV2Preview(client as never, "test", atLimit, "2026-12-21T00:00:00.000Z", "run", stamp as never);
    await writeAnalyticsV2Preview(client as never, "test", `${atLimit}é`, "2026-12-21T00:00:00.000Z", "run", stamp as never);
    expect(new TextEncoder().encode(writes[0]![1] as string).byteLength).toBe(PREVIEW_CACHE_JSON_LIMIT_BYTES);
    expect(writes[0]!.slice(4)).toEqual([28, 3]);
    expect(writes[1]![1]).toBeNull();
  });
});
