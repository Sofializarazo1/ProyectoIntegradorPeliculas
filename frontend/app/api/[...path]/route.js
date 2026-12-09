const gatewayUrl = process.env.API_GATEWAY_URL || "http://backend-api:3000";

async function proxy(request, context) {
  const { path = [] } = await context.params;
  const target = new URL(`${gatewayUrl}/${path.map(encodeURIComponent).join("/")}`);
  target.search = new URL(request.url).search;
  const headers = new Headers();
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  const init = {
    method: request.method,
    headers,
    cache: "no-store",
    signal: AbortSignal.timeout(path[0] === "chat" ? 45000 : 10000)
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = await request.arrayBuffer();
  }
  try {
    const upstream = await fetch(target, init);
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        "content-type": upstream.headers.get("content-type") || "application/json",
        "cache-control": "no-store",
        ...(upstream.headers.get("server-timing")
          ? { "server-timing": upstream.headers.get("server-timing") }
          : {})
      }
    });
  } catch (error) {
    console.error("API Gateway proxy failed", error);
    return Response.json({ error: "API Gateway unavailable" }, { status: 502 });
  }
}

export const GET = proxy;
export const POST = proxy;
