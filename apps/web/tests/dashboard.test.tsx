import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Dashboard from '../app/dashboard';
import type { EventDetail, EventMetrics, EventPage, EventSummary } from '../lib/types';

const pendingEvent: EventSummary = {
  eventId: 'evt-pending-1',
  type: 'order.created',
  status: 'PENDING',
  receivedAt: '2026-12-06T10:00:00.000Z',
  processedAt: null,
  totalAttempts: 1,
  attemptsInCurrentCycle: 1,
  maxAttempts: 5,
  lastError: 'temporary issue',
  nextAttemptAt: null,
};

const failedEvent: EventSummary = {
  ...pendingEvent,
  eventId: 'evt-failed-1',
  status: 'PERMANENTLY_FAILED',
  totalAttempts: 5,
  attemptsInCurrentCycle: 5,
  lastError: 'retry budget exhausted',
};

const metrics: EventMetrics = {
  totalEvents: 2,
  counts: { PENDING: 1, PROCESSING: 0, RETRY_WAIT: 0, SUCCEEDED: 0, PERMANENTLY_FAILED: 1 },
};

const detail: EventDetail = {
  ...failedEvent,
  payload: { eventId: failedEvent.eventId, type: failedEvent.type, data: { orderId: 'ORD-1' } },
  retryGeneration: 2,
  leaseOwner: null,
  leaseExpiresAt: null,
  attempts: [{
    attemptNumber: 5,
    retryGeneration: 2,
    workerId: 'worker-two',
    startedAt: '2026-12-06T10:02:00.000Z',
    finishedAt: '2026-12-06T10:02:01.000Z',
    result: 'PERMANENTLY_FAILED',
    errorMessage: 'retry budget exhausted',
  }],
  processedOrder: null,
};

function page(items: EventSummary[] = [pendingEvent], total = items.length, pageNumber = 1): EventPage {
  return { items, page: pageNumber, pageSize: 25, total };
}

function respond(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function mockDashboardFetch(options: {
  list?: (url: URL) => EventPage;
  detail?: EventDetail;
  summary?: EventMetrics;
  retryStatus?: number;
  failList?: boolean;
}) {
  const mockedFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), window.location.origin);
    if (url.pathname === '/api/events/summary') return respond(options.summary ?? metrics);
    if (url.pathname === '/api/events' && init?.method !== 'POST') {
      if (options.failList) throw new Error('network offline');
      return respond(options.list?.(url) ?? page());
    }
    if (url.pathname.endsWith('/retry')) {
      return respond({ accepted: true }, options.retryStatus ?? 202);
    }
    if (url.pathname.startsWith('/api/events/')) return respond(options.detail ?? detail);
    return respond({ message: 'not found' }, 404);
  });
  vi.stubGlobal('fetch', mockedFetch);
  return mockedFetch;
}

afterEach(() => vi.unstubAllGlobals());

describe('Dashboard', () => {
  it('renders live event rows and global summary metrics', async () => {
    mockDashboardFetch({ list: () => page([pendingEvent], 1) });
    render(<Dashboard pollingIntervalMs={0} />);

    expect(await screen.findByText('evt-pending-1')).toBeInTheDocument();
    expect(screen.getByText('Total Events')).toBeInTheDocument();
    expect(screen.getByText('2', { selector: '.summary-value' })).toBeInTheDocument();
    expect(screen.getByText('temporary issue')).toBeInTheDocument();
  });

  it('applies event search and status filter then returns to page one', async () => {
    const mockedFetch = mockDashboardFetch({
      list: (url) => page(!url.searchParams.get('status') || url.searchParams.get('status') === 'PENDING' ? [pendingEvent] : [], 1),
    });
    const user = userEvent.setup();
    render(<Dashboard pollingIntervalMs={0} />);
    await screen.findByText('evt-pending-1');

    await user.type(screen.getByLabelText('Search event ID or order ID'), 'evt-pending');
    await user.selectOptions(screen.getByLabelText('Filter by status'), 'PENDING');
    await user.click(screen.getByRole('button', { name: /^Search$/ }));

    await waitFor(() => {
      const eventCalls = mockedFetch.mock.calls.filter(([input]) => new URL(String(input), window.location.origin).pathname === '/api/events');
      const lastUrl = new URL(String(eventCalls.at(-1)?.[0]), window.location.origin);
      expect(lastUrl.searchParams.get('search')).toBe('evt-pending');
      expect(lastUrl.searchParams.get('status')).toBe('PENDING');
      expect(lastUrl.searchParams.get('page')).toBe('1');
    });
  });

  it('paginates using server page and total values', async () => {
    const mockedFetch = mockDashboardFetch({
      list: (url) => page([pendingEvent], 26, Number(url.searchParams.get('page'))),
    });
    const user = userEvent.setup();
    render(<Dashboard pollingIntervalMs={0} />);
    await screen.findByText('evt-pending-1');
    await user.click(screen.getByRole('button', { name: 'Next' }));

    await waitFor(() => expect(screen.getByText('Page 2 of 2')).toBeInTheDocument());
    expect(mockedFetch.mock.calls.some(([input]) => {
      const url = new URL(String(input), window.location.origin);
      return url.pathname === '/api/events' && url.searchParams.get('page') === '2';
    })).toBe(true);
  });

  it('opens and closes event details with payload and ordered attempt history', async () => {
    mockDashboardFetch({ list: () => page([failedEvent]), detail });
    const user = userEvent.setup();
    render(<Dashboard pollingIntervalMs={0} />);
    await user.click(await screen.findByRole('button', { name: 'evt-failed-1' }));

    expect(await screen.findByRole('dialog', { name: 'evt-failed-1' })).toBeInTheDocument();
    expect(screen.getByText('Stored payload')).toBeInTheDocument();
    expect(screen.getByText(/ORD-1/)).toBeInTheDocument();
    expect(screen.getByText('Attempt 5')).toBeInTheDocument();
    expect(screen.getByText('worker-two')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'evt-failed-1' })).not.toBeInTheDocument());
  });

  it('shows retry confirmation and refreshes after a successful retry', async () => {
    const mockedFetch = mockDashboardFetch({ list: () => page([failedEvent]), detail });
    const user = userEvent.setup();
    render(<Dashboard pollingIntervalMs={0} />);
    await user.click(await screen.findByRole('button', { name: 'evt-failed-1' }));
    await user.click(await screen.findByRole('button', { name: 'Retry' }));

    const modal = screen.getByRole('alertdialog', { name: 'Retry this event?' });
    expect(modal).toBeInTheDocument();
    await user.click(within(modal).getByRole('button', { name: 'Confirm retry' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Retry queued');
    expect(mockedFetch.mock.calls.some(([input, init]) => String(input).includes('/retry') && init?.method === 'POST')).toBe(true);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });

  it('handles retry conflicts without optimistically changing status', async () => {
    mockDashboardFetch({ list: () => page([failedEvent]), detail, retryStatus: 409 });
    const user = userEvent.setup();
    render(<Dashboard pollingIntervalMs={0} />);
    await user.click(await screen.findByRole('button', { name: 'evt-failed-1' }));
    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    const modal = screen.getByRole('alertdialog');
    await user.click(within(modal).getByRole('button', { name: 'Confirm retry' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('no longer eligible');
    expect(screen.getByRole('dialog').querySelector('.drawer-header .status-badge'))
      .toHaveTextContent('Permanently failed');
  });

  it('shows a loading state while the list request is pending', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)));
    render(<Dashboard pollingIntervalMs={0} />);
    expect(screen.getByLabelText('Loading summary metrics')).toBeInTheDocument();
    expect(screen.getByLabelText('Loading webhook events')).toBeInTheDocument();
  });

  it('shows drawer loading and detail error states', async () => {
    let rejectDetail: ((reason: Error) => void) | undefined;
    const mockedFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(String(input), window.location.origin);
      if (url.pathname === '/api/events/summary') return respond(metrics);
      if (url.pathname === '/api/events') return respond(page([pendingEvent]));
      if (url.pathname === '/api/events/evt-pending-1') {
        return new Promise<Response>((_resolve, reject) => { rejectDetail = reject; });
      }
      return respond({ message: 'not found' }, 404);
    });
    vi.stubGlobal('fetch', mockedFetch);
    const user = userEvent.setup();
    render(<Dashboard pollingIntervalMs={0} />);
    await user.click(await screen.findByRole('button', { name: 'evt-pending-1' }));
    expect(screen.getByLabelText('Loading event details')).toBeInTheDocument();
    rejectDetail?.(new Error('detail service unavailable'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load event details');
  });

  it('shows a retry request error without changing the displayed event status', async () => {
    const mockedFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input), window.location.origin);
      if (url.pathname === '/api/events/summary') return respond(metrics);
      if (url.pathname === '/api/events') return respond(page([failedEvent]));
      if (url.pathname === `/api/events/${failedEvent.eventId}/retry`) {
        expect(init?.method).toBe('POST');
        return respond({ message: 'Operations API is unavailable' }, 503);
      }
      if (url.pathname === `/api/events/${failedEvent.eventId}`) return respond(detail);
      return respond({ message: 'not found' }, 404);
    });
    vi.stubGlobal('fetch', mockedFetch);
    const user = userEvent.setup();
    render(<Dashboard pollingIntervalMs={0} />);
    await user.click(await screen.findByRole('button', { name: 'evt-failed-1' }));
    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    const modal = screen.getByRole('alertdialog');
    await user.click(within(modal).getByRole('button', { name: 'Confirm retry' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Operations API is unavailable');
    expect(screen.getByRole('dialog').querySelector('.drawer-header .status-badge')).toHaveTextContent('Permanently failed');
    expect(mockedFetch.mock.calls.some(([input, init]) => String(input).includes('/retry') && init?.method === 'POST')).toBe(true);
  });

  it('shows distinct empty and filtered-empty states with a clear action', async () => {
    mockDashboardFetch({ list: () => page([], 0) });
    const user = userEvent.setup();
    render(<Dashboard pollingIntervalMs={0} />);
    expect(await screen.findByText('No webhook events yet')).toBeInTheDocument();

    await user.type(screen.getByLabelText('Search event ID or order ID'), 'does-not-exist');
    await user.click(screen.getByRole('button', { name: /^Search$/ }));
    expect(await screen.findByText('No events match these filters')).toBeInTheDocument();
    await user.click(within(screen.getByText('No events match these filters').closest('.state-panel')!)
      .getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByLabelText('Search event ID or order ID')).toHaveValue('');
  });

  it('shows a recoverable list error when the API is unavailable', async () => {
    mockDashboardFetch({ failList: true });
    render(<Dashboard pollingIntervalMs={0} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load webhook events');
    expect(screen.getByRole('button', { name: 'Reload events' })).toBeInTheDocument();
  });

  it('renders human-readable attempt result badges and copies stored payload JSON', async () => {
    const detailWithMultipleAttempts: EventDetail = {
      ...detail,
      attempts: [
        {
          attemptNumber: 1,
          retryGeneration: 0,
          workerId: 'worker-one',
          startedAt: '2026-12-06T10:00:00.000Z',
          finishedAt: '2026-12-06T10:00:01.000Z',
          result: 'RETRY_SCHEDULED',
          errorMessage: 'temporary timeout',
        },
        {
          attemptNumber: 2,
          retryGeneration: 0,
          workerId: 'worker-two',
          startedAt: '2026-12-06T10:01:00.000Z',
          finishedAt: '2026-12-06T10:01:30.000Z',
          result: 'LEASE_EXPIRED',
          errorMessage: 'lease expired',
        },
      ],
    };
    mockDashboardFetch({ list: () => page([failedEvent]), detail: detailWithMultipleAttempts });
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    render(<Dashboard pollingIntervalMs={0} />);

    await user.click(await screen.findByRole('button', { name: 'evt-failed-1' }));
    expect(await screen.findByText('Retry scheduled')).toBeInTheDocument();
    expect(screen.getByText('Lease expired')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Copy JSON' }));
    expect(writeText).toHaveBeenCalledWith(JSON.stringify(detailWithMultipleAttempts.payload, null, 2));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
  });

  it('polls for updates when visible and pauses polling when tab is hidden', async () => {
    vi.useFakeTimers();
    const originalVisibility = document.visibilityState;
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });

    const mockedFetch = mockDashboardFetch({ list: () => page([pendingEvent], 1) });
    try {
      render(<Dashboard pollingIntervalMs={5000} />);
      await vi.waitFor(() => {
        expect(mockedFetch.mock.calls.filter(([input]) => String(input).startsWith('/api/events?')).length).toBe(1);
      });

      await vi.advanceTimersByTimeAsync(5000);
      expect(mockedFetch.mock.calls.filter(([input]) => String(input).startsWith('/api/events?')).length).toBe(2);

      visibility = 'hidden';
      await vi.advanceTimersByTimeAsync(10000);
      expect(mockedFetch.mock.calls.filter(([input]) => String(input).startsWith('/api/events?')).length).toBe(2);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => originalVisibility,
      });
    }
  });
});