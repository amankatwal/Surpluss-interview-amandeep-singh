import { proxyApiRequest } from '@/lib/api-proxy';

export const dynamic = 'force-dynamic';

export function GET(request: Request): Promise<Response> {
  return proxyApiRequest('/events/summary', request);
}