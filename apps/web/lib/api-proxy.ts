const fallbackApiBaseUrl = 'http://localhost:3001';

function apiBaseUrl(): string {
  return process.env.API_INTERNAL_BASE_URL || process.env.API_BASE_URL || fallbackApiBaseUrl;
}

export async function proxyApiRequest(
  path: string,
  request: Request,
  method: 'GET' | 'POST' = 'GET',
): Promise<Response> {
  const upstreamUrl = new URL(path, apiBaseUrl());
  upstreamUrl.search = new URL(request.url).search;

  try {
    const upstream = await fetch(upstreamUrl, {
      method,
      headers: { accept: 'application/json' },
      cache: 'no-store',
    });
    const body = await upstream.text();
    return new Response(body, {
      status: upstream.status,
      headers: {
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
        'cache-control': 'no-store',
      },
    });
  } catch {
    return Response.json(
      { statusCode: 503, message: 'Operations API is unavailable' },
      { status: 503, headers: { 'cache-control': 'no-store' } },
    );
  }
}