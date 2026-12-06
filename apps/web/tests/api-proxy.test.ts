import { afterEach, describe, expect, it, vi } from 'vitest';
import { proxyApiRequest } from '../lib/api-proxy';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('server API proxy', () => {
  it('forwards path and query to the internal API and preserves upstream status/body', async () => {
    vi.stubEnv('API_INTERNAL_BASE_URL', 'http://api:3001');
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: 'conflict' }), {
      status: 409,
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const request = new Request('http://localhost:3000/api/events?page=3&status=PENDING');

    const response = await proxyApiRequest('/events', request);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ message: 'conflict' });
    expect(fetchMock).toHaveBeenCalledWith(
      new URL('http://api:3001/events?page=3&status=PENDING'),
      expect.objectContaining({ method: 'GET', cache: 'no-store' }),
    );
  });

  it('forwards POST retry requests and preserves 202 response', async () => {
    vi.stubEnv('API_INTERNAL_BASE_URL', 'http://api:3001');
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ accepted: true }), {
      status: 202,
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const request = new Request('http://localhost:3000/api/events/evt-1/retry', { method: 'POST' });

    const response = await proxyApiRequest('/events/evt-1/retry', request, 'POST');

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: true });
    expect(fetchMock).toHaveBeenCalledWith(
      new URL('http://api:3001/events/evt-1/retry'),
      expect.objectContaining({ method: 'POST', cache: 'no-store' }),
    );
  });

  it('returns a clean 503 response when the upstream API cannot be reached', async () => {
    vi.stubEnv('API_INTERNAL_BASE_URL', 'http://api:3001');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('private upstream details')));

    const response = await proxyApiRequest('/events', new Request('http://localhost:3000/api/events'));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ statusCode: 503, message: 'Operations API is unavailable' });
  });
});