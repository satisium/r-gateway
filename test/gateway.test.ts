import { describe, expect, it, vi } from "vitest";
import { classifyClient, handleRequest, sanitizeItemPath, type Env } from "../src/index";

function createCtx() {
  const tasks: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      tasks.push(promise);
    },
    passThroughOnException() {},
    props: {},
  } as ExecutionContext;
  return { ctx, flush: () => Promise.all(tasks) };
}

function createMemoryCache(): Cache {
  const store = new Map<string, Response>();
  return {
    match: async (req: RequestInfo | URL) => {
      const key = typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url;
      return store.get(key)?.clone();
    },
    put: async (req: RequestInfo | URL, res: Response) => {
      const key = typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url;
      store.set(key, res.clone());
    },
  } as unknown as Cache;
}

describe("r-gateway Stage 2A", () => {
  it("handles root redirect, robots.txt, OPTIONS, and 405", async () => {
    const { ctx } = createCtx();
    const root = await handleRequest(new Request("https://r.satisium.com/"), {}, ctx);
    expect(root.status).toBe(302);
    expect(root.headers.get("Location")).toBe("https://satisium.com/");
    expect(root.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");

    const robots = await handleRequest(new Request("https://r.satisium.com/robots.txt"), {}, ctx);
    expect(robots.status).toBe(200);
    expect(await robots.text()).toBe("User-agent: *\nDisallow: /\n");

    const preflight = await handleRequest(
      new Request("https://r.satisium.com/ui/registry.json", { method: "OPTIONS" }),
      {},
      ctx,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");

    const post = await handleRequest(
      new Request("https://r.satisium.com/ui/registry.json", { method: "POST" }),
      {},
      ctx,
    );
    expect(post.status).toBe(405);
    expect(post.headers.get("Cache-Control")).toBe("no-store");
  });

  it("proxies /ds/* and /ui/*, caches HITs, and logs anonymous telemetry only", async () => {
    const writeDataPoint = vi.fn();
    const env: Env = { TELEMETRY: { writeDataPoint } };
    const cache = createMemoryCache();
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const target = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      if (target === "https://r-ds-origin.pages.dev/ds/registry.json") {
        return new Response(JSON.stringify({ name: "@satisium" }), { status: 200 });
      }
      if (target === "https://ui.satisium.com/r/velocity-strips.json") {
        return new Response(JSON.stringify({ name: "velocity-strips" }), { status: 200 });
      }
      return new Response("missing", { status: 404 });
    });

    const first = createCtx();
    const res1 = await handleRequest(
      new Request("https://r.satisium.com/ds/registry.json", {
        headers: {
          "User-Agent": "shadcn/3.0.0",
          "CF-Connecting-IP": "203.0.113.99",
          Authorization: "Bearer super-secret-key",
        },
      }),
      env,
      first.ctx,
      fetchMock,
      cache,
    );
    await first.flush();

    expect(res1.status).toBe(200);
    expect(res1.headers.get("Cache-Control")).toBe(
      "public, max-age=300, s-maxage=300, stale-while-revalidate=3600",
    );
    expect(res1.headers.get("X-Registry-Cache")).toBe("MISS");

    const second = createCtx();
    const res2 = await handleRequest(
      new Request("https://r.satisium.com/ds/registry.json"),
      env,
      second.ctx,
      fetchMock,
      cache,
    );
    await second.flush();

    expect(res2.status).toBe(200);
    expect(res2.headers.get("X-Registry-Cache")).toBe("HIT");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const third = createCtx();
    const res3 = await handleRequest(
      new Request("https://r.satisium.com/ui/velocity-strips.json", {
        headers: { "User-Agent": "satisium-cli/1.0.0" },
      }),
      env,
      third.ctx,
      fetchMock,
      cache,
    );
    await third.flush();
    expect(res3.status).toBe(200);
    expect(res3.headers.get("Cache-Control")).toBe(
      "public, max-age=300, s-maxage=300, stale-while-revalidate=86400",
    );

    const serialized = JSON.stringify(writeDataPoint.mock.calls);
    expect(serialized).not.toContain("203.0.113.99");
    expect(serialized).not.toContain("super-secret-key");
    expect(writeDataPoint.mock.calls[0][0].indexes).toEqual(["ds"]);
    expect(writeDataPoint.mock.calls[0][0].blobs).toEqual([
      "ds",
      "registry",
      "shadcn-cli",
      "MISS",
      "200",
    ]);
    expect(writeDataPoint.mock.calls[2][0].blobs[2]).toBe("satisium-cli");
  });

  it("returns 404 JSON no-store for unlaunched namespaces and 400 on traversal", async () => {
    const { ctx } = createCtx();
    for (const p of ["/pro/registry.json", "/s/abc.json", "/m/registry.json", "/unknown"]) {
      const res = await handleRequest(new Request(`https://r.satisium.com${p}`), {}, ctx);
      expect(res.status).toBe(404);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(sanitizeItemPath("../secret.json")).toBeNull();
    expect(sanitizeItemPath("%2e%2e/secret.json")).toBeNull();
    expect(sanitizeItemPath("a//b.json")).toBeNull();
    const normalizedTraversal = await handleRequest(new Request("https://r.satisium.com/ui/%2e%2e/secret.json"), {}, ctx);
    expect(normalizedTraversal.status).toBe(404);
    const doubleSlash = await handleRequest(new Request("https://r.satisium.com/ui/a//b.json"), {}, ctx);
    expect(doubleSlash.status).toBe(400);
    const doubleEncoded = await handleRequest(new Request("https://r.satisium.com/ui/%252e%252e/secret.json"), {}, ctx);
    expect(doubleEncoded.status).toBe(400);
    expect(classifyClient("claude-mcp/1.0")).toBe("mcp");
    expect(classifyClient("Mozilla/5.0")).toBe("browser");
  });
});
