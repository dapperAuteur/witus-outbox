import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ocoyaAdapter as OcoyaAdapter } from "./ocoya";

const ENV_SNAPSHOT = { ...process.env };

async function loadAdapter(envOverrides: Record<string, string | undefined>) {
  vi.resetModules();
  process.env = { ...ENV_SNAPSHOT };
  delete process.env.OCOYA_API_KEY;
  delete process.env.OCOYA_WORKSPACE_IDS;
  delete process.env.VERCEL_ENV;
  process.env.STORAGE_DATABASE_URL =
    process.env.STORAGE_DATABASE_URL ??
    "postgres://placeholder:placeholder@localhost:5432/placeholder";
  process.env.ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? "tools@awews.com";
  process.env.NEXTAUTH_SECRET =
    process.env.NEXTAUTH_SECRET ?? "test-secret-at-least-16-chars-long";
  process.env.EMAIL_SERVER =
    process.env.EMAIL_SERVER ?? "smtp://placeholder@localhost:25";
  process.env.EMAIL_FROM =
    process.env.EMAIL_FROM ?? "Test <test@example.com>";
  process.env.PUBLISHER_BACKEND = "ocoya";
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const mod = await import("./ocoya");
  return mod.ocoyaAdapter as typeof OcoyaAdapter;
}

afterEach(() => {
  process.env = { ...ENV_SNAPSHOT };
  vi.restoreAllMocks();
});

describe("ocoyaAdapter — dev-log path", () => {
  it("isLive is false when OCOYA_API_KEY is unset", async () => {
    const adapter = await loadAdapter({});
    expect(adapter.isLive).toBe(false);
  });

  it("createPost dev-logs and returns ok=true with a synthetic id", async () => {
    const adapter = await loadAdapter({});
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() => {
        throw new Error("fetch should not be called in dev-log mode");
      });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await adapter.createPost({
      caption: "secret-caption-string",
      mediaUrls: [],
      socialProfileIds: [],
      scheduledAt: new Date("2026-12-01T10:00:00Z"),
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.externalId).toMatch(/^dev-log-[0-9a-f]{12}$/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    const logged = logSpy.mock.calls
      .flat()
      .map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg)))
      .join(" ");
    expect(logged).not.toContain("secret-caption-string");
  });

  it("refuses to send in production with creds missing", async () => {
    const adapter = await loadAdapter({ VERCEL_ENV: "production" });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() => {
        throw new Error("fetch should not be called when guarded");
      });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await adapter.createPost({
      caption: "guarded",
      mediaUrls: [],
      socialProfileIds: [],
      scheduledAt: new Date("2026-12-01T10:00:00Z"),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.detail).toContain("missing in production");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalled();
  });
});

describe("extractCreatePostId", () => {
  // Slice 37 — BAM 2026-05-06: production hit "ocoya-no-id-in-response" on
  // a 201 Created. Probe order must cover the common shapes a vendor uses
  // for creation responses.

  it("extracts top-level body.postGroupId (slice 38 — Ocoya's actual shape)", async () => {
    const { extractCreatePostId } = await import("./ocoya");
    expect(
      extractCreatePostId({ postGroupId: "group-abc" }, null)
    ).toBe("group-abc");
  });

  it("extracts top-level body.post_group_id (snake_case variant)", async () => {
    const { extractCreatePostId } = await import("./ocoya");
    expect(
      extractCreatePostId({ post_group_id: "group-snk" }, null)
    ).toBe("group-snk");
  });

  it("prefers body.postGroupId over body.id when both are present", async () => {
    const { extractCreatePostId } = await import("./ocoya");
    expect(
      extractCreatePostId({ id: "fallback-id", postGroupId: "group-wins" }, null)
    ).toBe("group-wins");
  });

  it("extracts top-level body.id (original assumption)", async () => {
    const { extractCreatePostId } = await import("./ocoya");
    expect(extractCreatePostId({ id: "abc123" }, null)).toBe("abc123");
  });

  it("coerces numeric body.id to string", async () => {
    const { extractCreatePostId } = await import("./ocoya");
    expect(extractCreatePostId({ id: 42 }, null)).toBe("42");
  });

  it("extracts top-level body.postId (camelCase variant)", async () => {
    const { extractCreatePostId } = await import("./ocoya");
    expect(extractCreatePostId({ postId: "xyz" }, null)).toBe("xyz");
  });

  it("extracts top-level body.post_id (snake_case variant)", async () => {
    const { extractCreatePostId } = await import("./ocoya");
    expect(extractCreatePostId({ post_id: "snk" }, null)).toBe("snk");
  });

  it("extracts body.data.id (data-wrapped response)", async () => {
    const { extractCreatePostId } = await import("./ocoya");
    expect(
      extractCreatePostId({ data: { id: "wrapped-1" } }, null)
    ).toBe("wrapped-1");
  });

  it("extracts body.data.postId (data + camelCase)", async () => {
    const { extractCreatePostId } = await import("./ocoya");
    expect(
      extractCreatePostId({ data: { postId: "wrapped-2" } }, null)
    ).toBe("wrapped-2");
  });

  it("extracts body.post.id (post-wrapped response)", async () => {
    const { extractCreatePostId } = await import("./ocoya");
    expect(
      extractCreatePostId({ post: { id: "post-wrapped" } }, null)
    ).toBe("post-wrapped");
  });

  it("extracts the last path segment from a Location header", async () => {
    const { extractCreatePostId } = await import("./ocoya");
    expect(
      extractCreatePostId({}, "/post/from-header-id")
    ).toBe("from-header-id");
  });

  it("extracts from a full-URL Location header", async () => {
    const { extractCreatePostId } = await import("./ocoya");
    expect(
      extractCreatePostId({}, "https://app.ocoya.com/api/_public/v1/post/abc")
    ).toBe("abc");
  });

  it("strips query string from Location header before extracting", async () => {
    const { extractCreatePostId } = await import("./ocoya");
    expect(
      extractCreatePostId({}, "/post/with-query?foo=bar")
    ).toBe("with-query");
  });

  it("prefers body.id over body.data.id when both are present", async () => {
    const { extractCreatePostId } = await import("./ocoya");
    expect(
      extractCreatePostId(
        { id: "top", data: { id: "nested" } },
        null
      )
    ).toBe("top");
  });

  it("returns null when no id and no Location header", async () => {
    const { extractCreatePostId } = await import("./ocoya");
    expect(extractCreatePostId({}, null)).toBeNull();
    expect(extractCreatePostId({ unrelated: "thing" }, null)).toBeNull();
    expect(extractCreatePostId({ data: {} }, null)).toBeNull();
  });

  it("returns null for empty / non-string / non-number id values", async () => {
    const { extractCreatePostId } = await import("./ocoya");
    expect(extractCreatePostId({ id: "" }, null)).toBeNull();
    expect(extractCreatePostId({ id: null }, null)).toBeNull();
    expect(extractCreatePostId({ id: undefined }, null)).toBeNull();
    expect(extractCreatePostId({ id: {} }, null)).toBeNull();
  });

  it("falls through to Location header when body has no usable id", async () => {
    const { extractCreatePostId } = await import("./ocoya");
    expect(
      extractCreatePostId(
        { unrelated: "thing" },
        "/post/fallback-id"
      )
    ).toBe("fallback-id");
  });
});

describe("mapOcoyaPost", () => {
  // Slice 39 — Ocoya's getPost / getPostsByStatus responses likely use the
  // same `postGroupId` key createPost uses. mapOcoyaPost must accept either
  // shape so the reconciler can poll rows submitted via postGroupId.

  it("returns null when no id is present in any form", async () => {
    const { mapOcoyaPost } = await import("./ocoya");
    expect(mapOcoyaPost({ status: "POSTED" })).toBeNull();
  });

  it("uses body.postGroupId when present (slice 38/39 — Ocoya's actual key)", async () => {
    const { mapOcoyaPost } = await import("./ocoya");
    const result = mapOcoyaPost({
      postGroupId: "group-123",
      status: "POSTED",
    });
    expect(result).not.toBeNull();
    expect(result?.externalId).toBe("group-123");
    expect(result?.status).toBe("posted");
  });

  it("uses body.post_group_id when present (snake_case variant)", async () => {
    const { mapOcoyaPost } = await import("./ocoya");
    expect(
      mapOcoyaPost({ post_group_id: "snk-456", status: "SCHEDULED" })?.externalId
    ).toBe("snk-456");
  });

  it("falls back to body.id when postGroupId is absent", async () => {
    const { mapOcoyaPost } = await import("./ocoya");
    expect(
      mapOcoyaPost({ id: "legacy-id", status: "POSTED" })?.externalId
    ).toBe("legacy-id");
  });

  it("prefers postGroupId over id when both present", async () => {
    const { mapOcoyaPost } = await import("./ocoya");
    expect(
      mapOcoyaPost({
        id: "ignore",
        postGroupId: "win",
        status: "POSTED",
      })?.externalId
    ).toBe("win");
  });

  it("coerces numeric postGroupId to string", async () => {
    const { mapOcoyaPost } = await import("./ocoya");
    expect(
      mapOcoyaPost({ postGroupId: 9999, status: "POSTED" })?.externalId
    ).toBe("9999");
  });

  it("maps Ocoya status enums correctly", async () => {
    const { mapOcoyaPost } = await import("./ocoya");
    const cases: Array<[string, string]> = [
      ["POSTED", "posted"],
      ["ERROR", "error"],
      ["SCHEDULED", "scheduled"],
      ["DRAFT", "draft"],
      ["PENDING_APPROVAL", "pending_approval"],
      ["PENDING_USER_APPROVAL", "pending_approval"],
      ["PENDING_PROFILE_APPROVAL", "pending_approval"],
    ];
    for (const [ocoya, canonical] of cases) {
      expect(
        mapOcoyaPost({ postGroupId: "x", status: ocoya })?.status
      ).toBe(canonical);
    }
  });

  it("defaults unmapped status to 'scheduled' (safe fallback)", async () => {
    const { mapOcoyaPost } = await import("./ocoya");
    expect(
      mapOcoyaPost({ postGroupId: "x", status: "WHO_KNOWS" })?.status
    ).toBe("scheduled");
  });

  it("preserves errorDetail and postedAt when present", async () => {
    const { mapOcoyaPost } = await import("./ocoya");
    const result = mapOcoyaPost({
      postGroupId: "x",
      status: "ERROR",
      error: "rate_limited",
      postedAt: "2026-05-06T19:00:00Z",
    });
    expect(result?.errorDetail).toBe("rate_limited");
    expect(result?.postedAt).toEqual(new Date("2026-05-06T19:00:00Z"));
  });
});

// Ocoya's REST contract as its official docs state it, read 2026-12-14:
//   - https://docs.ocoya.com/openapi.json (API 1.4.0): GET /post takes
//     `brandId` (required), `statuses` as a repeated query parameter
//     (style form, explode true), zero-based `page`, `perPage`, and answers a
//     top-level JSON array, newest scheduled first. Each item's `id` is the
//     same id POST /post returns as `postGroupId`.
//   - https://docs.ocoya.com/changelog.md, 1 September 2026 (Breaking): the
//     `workspaceId` query parameter is now `brandId` on every endpoint; the
//     old name was removed, so requests using it fail. Same value.
// Before this block the reconciler sent `workspaceId` and a comma-joined
// `statuses`, and read `body.data`, so every tick saw zero posts and never
// flipped a row (0 rows flipped across 17,808 ticks).
describe("ocoyaAdapter: documented REST contract", () => {
  const LIVE_ENV = {
    OCOYA_API_KEY: "test-key-not-real",
    OCOYA_WORKSPACE_IDS: JSON.stringify([{ name: "main", id: "brand-abc" }]),
  };

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  /** One GET /post item in the documented shape (required fields only). */
  function listedPost(id: string, status: string) {
    return {
      id,
      status,
      createdAt: "2026-05-06T18:00:00Z",
      scheduledAt: "2026-05-07T15:00:00Z",
      campaignId: null,
      campaign: null,
      workflowId: null,
      workflow: null,
      posts: [],
      channels: [],
    };
  }

  it("getPostsByStatus reads the top-level array Ocoya returns", async () => {
    const adapter = await loadAdapter(LIVE_ENV);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse([
        listedPost("group-posted", "POSTED"),
        listedPost("group-error", "ERROR"),
      ])
    );

    const result = await adapter.getPostsByStatus(["posted", "error"], 0, "brand-abc");

    expect(result.posts.map((p) => [p.externalId, p.status])).toEqual([
      ["group-posted", "posted"],
      ["group-error", "error"],
    ]);
    // Fewer items than perPage means this was the last page.
    expect(result.hasMore).toBe(false);
  });

  it("getPostsByStatus asks for the next page when a page comes back full", async () => {
    const adapter = await loadAdapter(LIVE_ENV);
    const full = Array.from({ length: 50 }, (_, i) => listedPost(`g-${i}`, "POSTED"));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse(full));

    const result = await adapter.getPostsByStatus(["posted", "error"], 0, "brand-abc");

    expect(result.posts).toHaveLength(50);
    expect(result.hasMore).toBe(true);
  });

  it("getPostsByStatus sends brandId and one statuses parameter per status", async () => {
    const adapter = await loadAdapter(LIVE_ENV);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse([]));

    await adapter.getPostsByStatus(["posted", "error"], 2, "brand-abc");

    const url = new URL(String(fetchSpy.mock.calls[0][0]));
    expect(url.origin + url.pathname).toBe("https://www.app.ocoya.com/api/_public/v1/post");
    expect(url.searchParams.get("brandId")).toBe("brand-abc");
    expect(url.searchParams.has("workspaceId")).toBe(false);
    expect(url.searchParams.getAll("statuses")).toEqual(["POSTED", "ERROR"]);
    expect(url.searchParams.get("page")).toBe("2");
  });

  it("createPost and listProfiles send brandId, not the removed workspaceId", async () => {
    const adapter = await loadAdapter(LIVE_ENV);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ postGroupId: "new-group" }, 201))
      .mockResolvedValueOnce(jsonResponse([]));

    const created = await adapter.createPost({
      caption: "hello",
      mediaUrls: [],
      socialProfileIds: ["profile-1"],
      workspaceId: "brand-abc",
      scheduledAt: new Date("2026-12-20T15:00:00Z"),
    });
    await adapter.listProfiles("brand-abc");

    expect(created).toEqual({ ok: true, externalId: "new-group" });
    for (const call of fetchSpy.mock.calls) {
      const url = new URL(String(call[0]));
      expect(url.searchParams.get("brandId")).toBe("brand-abc");
      expect(url.searchParams.has("workspaceId")).toBe(false);
    }
  });
});
