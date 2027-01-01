export interface AnalyticsEngineLike {
  writeDataPoint(point: {
    blobs?: string[];
    doubles?: number[];
    indexes?: string[];
  }): void;
}

export interface Env {
  TELEMETRY?: AnalyticsEngineLike;
}

type Namespace = "ds" | "ui";
type ClientType = "shadcn-cli" | "satisium-cli" | "mcp" | "browser" | "other";
type CacheStatus = "HIT" | "MISS" | "BYPASS";

const DS_ORIGIN = "https://r-ds-origin.pages.dev/ds";
const UI_ORIGIN = "https://ui.satisium.com/r";
const REDIRECT_HOME = "https://satisium.com/";
const UPSTREAM_TIMEOUT_MS = 5000;
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._/-]+$/;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

function jsonError(
  status: number,
  error: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify({ error, status }), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

export function sanitizeItemPath(raw: string): string | null {
  if (!raw || raw.startsWith("/")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (
    decoded.includes("..") ||
    decoded.includes("\\") ||
    decoded.includes("//") ||
    decoded.includes("\0") ||
    !SAFE_SEGMENT_RE.test(decoded)
  ) {
    return null;
  }
  return decoded;
}

export function classifyClient(userAgent: string | null): ClientType {
  if (!userAgent) return "other";
  const ua = userAgent.toLowerCase();
  if (ua.includes("shadcn")) return "shadcn-cli";
  if (ua.includes("satisium-cli")) return "satisium-cli";
  if (
    ua.includes("mcp") ||
    ua.includes("modelcontextprotocol") ||
    ua.includes("claude") ||
    ua.includes("cursor")
  ) {
    return "mcp";
  }
  if (ua.includes("mozilla")) return "browser";
  return "other";
}

function getCacheControl(itemPath: string): string {
  const swr = itemPath === "registry.json" ? 3600 : 86400;
  return `public, max-age=300, s-maxage=300, stale-while-revalidate=${swr}`;
}

function getEdgeCache(): Cache | undefined {
  if (typeof caches !== "undefined" && "default" in caches) {
    return (caches as CacheStorage & { default: Cache }).default;
  }
  return undefined;
}

function recordTelemetry(
  env: Env,
  ctx: ExecutionContext,
  namespace: Namespace,
  itemPath: string,
  status: number,
  clientType: ClientType,
  cacheStatus: CacheStatus,
): void {
  const binding = env.TELEMETRY;
  if (!binding) return;
  const itemName = itemPath.endsWith(".json")
    ? itemPath.slice(0, -5)
    : itemPath;
  ctx.waitUntil(
    Promise.resolve().then(() => {
      try {
        binding.writeDataPoint({
          blobs: [namespace, itemName, clientType, cacheStatus, String(status)],
          doubles: [1],
          indexes: [namespace],
        });
      } catch {
        // Telemetry must never break registry delivery.
      }
    }),
  );
}

function resolveRoute(pathname: string): {
  namespace: Namespace;
  itemPath: string;
  upstreamUrl: string;
} | "invalid" | null {
  if (pathname.startsWith("/ds/")) {
    const itemPath = sanitizeItemPath(pathname.slice(4));
    if (!itemPath) return "invalid";
    return { namespace: "ds", itemPath, upstreamUrl: `${DS_ORIGIN}/${itemPath}` };
  }
  if (pathname.startsWith("/ui/")) {
    const itemPath = sanitizeItemPath(pathname.slice(4));
    if (!itemPath) return "invalid";
    return { namespace: "ui", itemPath, upstreamUrl: `${UI_ORIGIN}/${itemPath}` };
  }
  return null;
}

export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  fetchImpl: typeof fetch = fetch,
  edgeCache: Cache | undefined = getEdgeCache(),
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (method !== "GET" && method !== "HEAD") {
    return jsonError(405, "method_not_allowed", {
      Allow: "GET, HEAD, OPTIONS",
    });
  }

  const url = new URL(request.url);
  const { pathname } = url;

  if (pathname === "/") {
    return new Response(null, {
      status: 302,
      headers: {
        ...CORS_HEADERS,
        Location: REDIRECT_HOME,
        "X-Robots-Tag": "noindex, nofollow",
        "Cache-Control": "public, max-age=300",
      },
    });
  }

  if (pathname === "/robots.txt") {
    return new Response(method === "HEAD" ? null : "User-agent: *\nDisallow: /\n", {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=86400",
      },
    });
  }

  const route = resolveRoute(pathname);
  if (route === "invalid") {
    return jsonError(400, "invalid_path");
  }
  if (route === null) {
    return jsonError(404, "not_found");
  }

  const clientType = classifyClient(request.headers.get("User-Agent"));
  const cacheKey = new Request(`https://cache.r.satisium.com/${route.namespace}/${route.itemPath}`, {
    method: "GET",
  });

  if (edgeCache) {
    const cached = await edgeCache.match(cacheKey);
    if (cached) {
      const headers = new Headers(cached.headers);
      headers.set("X-Registry-Cache", "HIT");
      recordTelemetry(env, ctx, route.namespace, route.itemPath, cached.status, clientType, "HIT");
      return new Response(method === "HEAD" ? null : cached.body, {
        status: cached.status,
        headers,
      });
    }
  }

  let upstream: Response;
  try {
    upstream = await fetchImpl(route.upstreamUrl, {
      method: "GET",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      headers: { Accept: "application/json" },
    });
  } catch {
    recordTelemetry(env, ctx, route.namespace, route.itemPath, 502, clientType, "BYPASS");
    return jsonError(502, "upstream_unreachable");
  }

  if (upstream.status !== 200) {
    const status = upstream.status === 404 ? 404 : 502;
    const err = status === 404 ? "not_found" : "upstream_error";
    recordTelemetry(env, ctx, route.namespace, route.itemPath, status, clientType, "BYPASS");
    return jsonError(status, err);
  }

  const headers = new Headers();
  const isJson = route.itemPath.endsWith(".json");
  headers.set(
    "Content-Type",
    isJson
      ? "application/json; charset=utf-8"
      : upstream.headers.get("Content-Type") ?? "application/octet-stream",
  );
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Cache-Control", getCacheControl(route.itemPath));
  headers.set("X-Robots-Tag", "noindex, nofollow");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Registry-Cache", "MISS");

  const body = await upstream.arrayBuffer();
  const responseToCache = new Response(body, { status: 200, headers });

  if (edgeCache) {
    ctx.waitUntil(edgeCache.put(cacheKey, responseToCache.clone()));
  }
  recordTelemetry(env, ctx, route.namespace, route.itemPath, 200, clientType, "MISS");

  return new Response(method === "HEAD" ? null : body, {
    status: 200,
    headers,
  });
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
};
