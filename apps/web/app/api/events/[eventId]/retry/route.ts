import { proxyApiRequest } from '@/lib/api-proxy';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ eventId: string }>;
}

export async function POST(request: Request, context: RouteContext): Promise<Response> {
  const { eventId } = await context.params;
  return proxyApiRequest(`/events/${encodeURIComponent(eventId)}/retry`, request, 'POST');
}