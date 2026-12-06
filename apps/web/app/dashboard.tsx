'use client';

import {
  FormEvent,
  KeyboardEvent,
  useEffect,
  useRef,
  useState,
} from 'react';
import type {
  EventDetail,
  EventMetrics,
  EventPage,
  EventStatus,
} from '@/lib/types';

const pageSize = 25;
const statuses: Array<{ value: EventStatus; label: string }> = [
  { value: 'PENDING', label: 'Pending' },
  { value: 'PROCESSING', label: 'Processing' },
  { value: 'RETRY_WAIT', label: 'Retry waiting' },
  { value: 'SUCCEEDED', label: 'Succeeded' },
  { value: 'PERMANENTLY_FAILED', label: 'Permanently failed' },
];

interface DashboardProps {
  pollingIntervalMs: number;
}

interface ToastMessage {
  kind: 'success' | 'error';
  text: string;
}

async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const body = await response.json() as { message?: string | string[] };
      if (Array.isArray(body.message)) message = body.message.join(', ');
      else if (body.message) message = body.message;
    } catch {
      // Retain the HTTP status when the proxy returns a non-JSON response.
    }
    throw new Error(message);
  }
  return response.json() as Promise<T>;
}

function formatDate(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'medium',
  }).format(date);
}

function statusLabel(status: EventStatus): string {
  return statuses.find((item) => item.value === status)?.label ?? status;
}

const attemptResultLabels: Record<string, string> = {
  PROCESSING: 'Processing',
  SUCCEEDED: 'Succeeded',
  RETRY_SCHEDULED: 'Retry scheduled',
  PERMANENTLY_FAILED: 'Permanently failed',
  LEASE_EXPIRED: 'Lease expired',
  LOST_LEASE: 'Lost lease',
};

function attemptResultLabel(result: string): string {
  return attemptResultLabels[result] ?? result;
}

function SummarySkeleton() {
  return (
    <div className="summary-grid" aria-label="Loading summary metrics" aria-busy="true">
      {Array.from({ length: 6 }, (_, index) => (
        <div className="summary-card skeleton-card" key={index}>
          <span className="skeleton-line skeleton-label" />
          <span className="skeleton-line skeleton-number" />
        </div>
      ))}
    </div>
  );
}

function EventRowsSkeleton() {
  return (
    <div className="skeleton-rows" aria-label="Loading webhook events" aria-busy="true">
      {Array.from({ length: 5 }, (_, index) => (
        <div className="skeleton-row" key={index}>
          <span className="skeleton-line skeleton-event" />
          <span className="skeleton-line skeleton-type" />
          <span className="skeleton-line skeleton-status" />
          <span className="skeleton-line skeleton-time" />
          <span className="skeleton-line skeleton-count" />
          <span className="skeleton-line skeleton-error" />
        </div>
      ))}
    </div>
  );
}

export default function Dashboard({ pollingIntervalMs }: DashboardProps) {
  const [eventPage, setEventPage] = useState<EventPage | null>(null);
  const [metrics, setMetrics] = useState<EventMetrics | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<EventStatus | ''>('');
  const [searchDraft, setSearchDraft] = useState('');
  const [search, setSearch] = useState('');
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [detail, setDetail] = useState<EventDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [retryTarget, setRetryTarget] = useState<EventDetail | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [copiedPayload, setCopiedPayload] = useState(false);
  const retryConfirmRef = useRef<HTMLButtonElement>(null);
  const closeDrawerRef = useRef<HTMLButtonElement>(null);
  const retryTriggerRef = useRef<HTMLButtonElement>(null);
  const eventTriggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let disposed = false;
    let inFlight = false;
    let controller: AbortController | null = null;

    const refresh = async (showSkeleton: boolean): Promise<void> => {
      if (inFlight || (document.visibilityState !== 'visible' && !showSkeleton)) return;
      inFlight = true;
      controller?.abort();
      controller = new AbortController();
      if (showSkeleton) setLoading(true);

      const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
      if (status) params.set('status', status);
      if (search) params.set('search', search);

      try {
        const [eventsResponse, metricsResponse] = await Promise.all([
          fetch(`/api/events?${params.toString()}`, { cache: 'no-store', signal: controller.signal }),
          fetch('/api/events/summary', { cache: 'no-store', signal: controller.signal }),
        ]);
        const [nextPage, nextMetrics] = await Promise.all([
          readJson<EventPage>(eventsResponse),
          readJson<EventMetrics>(metricsResponse),
        ]);
        if (disposed) return;
        setEventPage(nextPage);
        setMetrics(nextMetrics);
        setLoadError(null);
      } catch (error) {
        if (disposed || (error instanceof Error && error.name === 'AbortError')) return;
        setLoadError(error instanceof Error ? error.message : 'Could not load webhook events');
      } finally {
        if (!disposed) setLoading(false);
        inFlight = false;
      }
    };

    void refresh(true);
    const timer = pollingIntervalMs > 0
      ? window.setInterval(() => void refresh(false), pollingIntervalMs)
      : undefined;
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') void refresh(false);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      disposed = true;
      controller?.abort();
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [page, status, search, refreshVersion, pollingIntervalMs]);

  useEffect(() => {
    if (!selectedEventId) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }

    let disposed = false;
    let inFlight = false;
    let controller: AbortController | null = null;
    const refreshDetail = async (showSkeleton: boolean): Promise<void> => {
      if (inFlight || (document.visibilityState !== 'visible' && !showSkeleton)) return;
      inFlight = true;
      controller?.abort();
      controller = new AbortController();
      if (showSkeleton) setDetailLoading(true);
      try {
        const response = await fetch(`/api/events/${encodeURIComponent(selectedEventId)}`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        const nextDetail = await readJson<EventDetail>(response);
        if (disposed) return;
        setDetail(nextDetail);
        setDetailError(null);
      } catch (error) {
        if (disposed || (error instanceof Error && error.name === 'AbortError')) return;
        setDetailError(error instanceof Error ? error.message : 'Could not load event details');
      } finally {
        if (!disposed) setDetailLoading(false);
        inFlight = false;
      }
    };

    void refreshDetail(true);
    const timer = pollingIntervalMs > 0
      ? window.setInterval(() => void refreshDetail(false), pollingIntervalMs)
      : undefined;
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') void refreshDetail(false);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    closeDrawerRef.current?.focus();

    return () => {
      disposed = true;
      controller?.abort();
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [selectedEventId, refreshVersion, pollingIntervalMs]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 5_000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!copiedPayload) return;
    const timer = window.setTimeout(() => setCopiedPayload(false), 2_000);
    return () => window.clearTimeout(timer);
  }, [copiedPayload]);

  useEffect(() => {
    if (!retryTarget) return;
    retryConfirmRef.current?.focus();
    const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape' && !retrying) {
        setRetryTarget(null);
        window.requestAnimationFrame(() => retryTriggerRef.current?.focus());
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [retryTarget, retrying]);

  const submitSearch = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    setPage(1);
    setSearch(searchDraft.trim());
  };

  const changeStatus = (nextStatus: string): void => {
    setPage(1);
    setStatus(nextStatus as EventStatus | '');
  };

  const clearFilters = (): void => {
    setSearchDraft('');
    setSearch('');
    setStatus('');
    setPage(1);
  };

  const closeDrawer = (): void => {
    setSelectedEventId(null);
    setRetryTarget(null);
    window.requestAnimationFrame(() => eventTriggerRef.current?.focus());
  };

  const closeRetryConfirmation = (): void => {
    if (retrying) return;
    setRetryTarget(null);
    window.requestAnimationFrame(() => retryTriggerRef.current?.focus());
  };

  const confirmRetry = async (): Promise<void> => {
    if (!retryTarget || retrying) return;
    setRetrying(true);
    try {
      const response = await fetch(`/api/events/${encodeURIComponent(retryTarget.eventId)}/retry`, {
        method: 'POST',
      });
      if (response.status === 409) {
        setToast({ kind: 'error', text: 'This event is no longer eligible for retry. The event data was refreshed.' });
        setRetryTarget(null);
        setRefreshVersion((version) => version + 1);
        return;
      }
      await readJson(response);
      setToast({ kind: 'success', text: 'Retry queued. A worker will claim the event shortly.' });
      setRetryTarget(null);
      setRefreshVersion((version) => version + 1);
    } catch (error) {
      setToast({
        kind: 'error',
        text: error instanceof Error ? error.message : 'Retry request failed',
      });
    } finally {
      setRetrying(false);
    }
  };

  const copyPayload = async (): Promise<void> => {
    if (!detail) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(detail.payload, null, 2));
      setCopiedPayload(true);
    } catch {
      setToast({ kind: 'error', text: 'Could not copy payload to clipboard' });
    }
  };

  const totalPages = eventPage ? Math.max(1, Math.ceil(eventPage.total / pageSize)) : 1;
  const hasFilters = Boolean(search || status);
  const isApiConnected = !loadError && !loading;
  const summaryCards: Array<{ label: string; value: number; status?: EventStatus }> = metrics ? [
    { label: 'Total Events', value: metrics.totalEvents },
    { label: 'Pending', value: metrics.counts.PENDING, status: 'PENDING' },
    { label: 'Processing', value: metrics.counts.PROCESSING, status: 'PROCESSING' },
    { label: 'Retry Waiting', value: metrics.counts.RETRY_WAIT, status: 'RETRY_WAIT' },
    { label: 'Succeeded', value: metrics.counts.SUCCEEDED, status: 'SUCCEEDED' },
    { label: 'Permanently Failed', value: metrics.counts.PERMANENTLY_FAILED, status: 'PERMANENTLY_FAILED' },
  ] : [];

  return (
    <div className="operations-shell">
      <header className="mobile-brand">
        <Brand />
        <button className="mobile-nav-link" type="button" onClick={() => document.getElementById('events-table')?.scrollIntoView()}>
          Events
        </button>
      </header>

      <aside className="sidebar">
        <div>
          <div className="sidebar-brand"><Brand /></div>
          <nav className="primary-nav" aria-label="Primary navigation">
            <a className="nav-item nav-item-active" href="#overview" aria-current="page"><GridIcon /> Overview</a>
            <a className="nav-item" href="#events-table"><ListIcon /> Events</a>
          </nav>
        </div>
        <div className="system-info">
          <div className="eyebrow">System information</div>
          <div className="connection-state">
            <span className={`connection-dot ${isApiConnected ? 'is-healthy' : loadError ? 'is-failed' : 'is-loading'}`} />
            <span>{loading ? 'Connecting to API…' : loadError ? 'NestJS API · Unreachable' : 'NestJS API · Healthy'}</span>
          </div>
          <div className="sidebar-version">Operations endpoint · /events</div>
        </div>
      </aside>

      <main className="dashboard-main" id="overview">
        <header className="page-header">
          <div>
            <span className="eyebrow primary-eyebrow">System overview</span>
            <h1>Webhook Operations</h1>
            <p>Monitor incoming webhook events, processing activity and failures.</p>
          </div>
          <button className="button button-secondary refresh-button" type="button" onClick={() => setRefreshVersion((version) => version + 1)}>
            <RefreshIcon /> Refresh
          </button>
        </header>

        {loading && !metrics ? <SummarySkeleton /> : metrics ? (
          <section className="summary-grid" aria-label="Event summary statistics">
            {summaryCards.map((card) => (
              <button
                className={`summary-card ${card.status && status === card.status ? 'summary-card-selected' : ''}`}
                key={card.label}
                type="button"
                onClick={() => changeStatus(card.status && status !== card.status ? card.status : '')}
                aria-pressed={card.status ? status === card.status : !status}
              >
                <span className="summary-label">{card.label}</span>
                <span className="summary-value">{card.value.toLocaleString()}</span>
              </button>
            ))}
          </section>
        ) : null}

        {loadError && eventPage && (
          <div className="inline-error" role="alert">
            <span>{loadError}</span>
            <button type="button" className="text-button" onClick={() => setRefreshVersion((version) => version + 1)}>Reload</button>
          </div>
        )}

        <section className="events-section" id="events-table" aria-labelledby="events-heading">
          <div className="events-heading-row">
            <div>
              <h2 id="events-heading">Recent Webhook Events</h2>
              <p>{eventPage ? `${eventPage.total.toLocaleString()} matching events` : 'Live event activity'}</p>
            </div>
          </div>

          <form className="filters" onSubmit={submitSearch}>
            <label className="search-control">
              <SearchIcon />
              <span className="sr-only">Search event ID or order ID</span>
              <input value={searchDraft} onChange={(event) => setSearchDraft(event.target.value)} placeholder="Search event ID or order ID" maxLength={200} />
              {searchDraft && <button className="clear-search" type="button" aria-label="Clear search text" onClick={() => setSearchDraft('')}>×</button>}
            </label>
            <label className="filter-control">
              <span className="sr-only">Filter by status</span>
              <select value={status} onChange={(event) => changeStatus(event.target.value)}>
                <option value="">All statuses</option>
                {statuses.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
              </select>
            </label>
            <button className="button button-primary" type="submit">Search</button>
            {hasFilters && <button className="button button-quiet" type="button" onClick={clearFilters}>Clear filters</button>}
          </form>

          {loading && !eventPage ? <EventRowsSkeleton /> : loadError && !eventPage ? (
            <div className="state-panel" role="alert">
              <div className="state-icon state-icon-error"><WarningIcon /></div>
              <h3>Could not load webhook events</h3>
              <p>{loadError}</p>
              <button className="button button-primary" type="button" onClick={() => setRefreshVersion((version) => version + 1)}>Reload events</button>
            </div>
          ) : eventPage?.items.length === 0 ? (
            <div className="state-panel">
              <div className="state-icon"><InboxIcon /></div>
              <h3>{hasFilters ? 'No events match these filters' : 'No webhook events yet'}</h3>
              <p>{hasFilters ? 'Try another search or clear the active filters.' : 'Accepted webhook events will appear here.'}</p>
              {hasFilters && <button className="button button-secondary" type="button" onClick={clearFilters}>Clear filters</button>}
            </div>
          ) : eventPage ? (
            <div className="table-frame">
              <div className="table-scroll">
                <table className="event-table">
                  <thead><tr>
                    <th scope="col">Event ID</th><th scope="col">Event type</th><th scope="col">Status</th>
                    <th scope="col">Received at</th><th scope="col">Attempts</th><th scope="col">Next retry</th><th scope="col">Latest error</th>
                  </tr></thead>
                  <tbody>
                    {eventPage.items.map((event) => (
                      <tr key={event.eventId}>
                        <td><button className="event-id-button" type="button" onClick={(clickEvent) => { eventTriggerRef.current = clickEvent.currentTarget; setSelectedEventId(event.eventId); }}>{event.eventId}</button></td>
                        <td className="type-cell">{event.type}</td>
                        <td><StatusBadge status={event.status} /></td>
                        <td className="timestamp-cell" title={event.receivedAt}>{formatDate(event.receivedAt)}</td>
                        <td className="attempt-cell">{event.totalAttempts} / {event.maxAttempts}</td>
                        <td className="timestamp-cell">{formatDate(event.nextAttemptAt)}</td>
                        <td className="error-cell" title={event.lastError ?? undefined}>{event.lastError ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="pagination-bar">
                <span>Page {eventPage.page} of {totalPages}</span>
                <div className="pagination-actions">
                  <button className="button button-secondary" type="button" disabled={page <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>Previous</button>
                  <button className="button button-secondary" type="button" disabled={page >= totalPages} onClick={() => setPage((value) => Math.min(totalPages, value + 1))}>Next</button>
                </div>
              </div>
            </div>
          ) : null}
        </section>
      </main>

      {selectedEventId && (
        <>
          <button className="drawer-backdrop" type="button" aria-label="Close event details" onClick={closeDrawer} />
          <aside className="event-drawer" role="dialog" aria-modal="true" aria-labelledby="drawer-title" onKeyDown={(event) => handleDialogKeyDown(event, closeDrawer)}>
            <header className="drawer-header">
              <div className="drawer-heading">
                <code id="drawer-title">{selectedEventId}</code>
                {detail && <StatusBadge status={detail.status} />}
              </div>
              <button ref={closeDrawerRef} className="icon-button" type="button" aria-label="Close event details" onClick={closeDrawer}>×</button>
            </header>
            {detailLoading && !detail ? (
              <div className="drawer-loading" aria-label="Loading event details" aria-busy="true">
                <span className="skeleton-line skeleton-label" /><span className="skeleton-line skeleton-detail" />
                <span className="skeleton-line skeleton-detail" /><span className="skeleton-line skeleton-payload" />
              </div>
            ) : detailError ? (
              <div className="drawer-state" role="alert"><h3>Could not load event details</h3><p>{detailError}</p>
                <button className="button button-secondary" type="button" onClick={() => setRefreshVersion((version) => version + 1)}>Reload details</button>
              </div>
            ) : detail ? (
              <div className="drawer-content">
                <div className="drawer-title-line">
                  <div><div className="eyebrow">Event details</div><h2>{detail.type}</h2></div>
                  {detail.status === 'PERMANENTLY_FAILED' && <button ref={retryTriggerRef} className="button button-primary" type="button" onClick={() => setRetryTarget(detail)}>Retry</button>}
                </div>
                <section className="detail-section" aria-labelledby="event-metadata-heading">
                  <h3 id="event-metadata-heading">Event metadata</h3>
                  <dl className="detail-grid">
                    <DetailField label="Received" value={formatDate(detail.receivedAt)} />
                    <DetailField label="Processed" value={formatDate(detail.processedAt)} />
                    <DetailField label="Total attempts" value={String(detail.totalAttempts)} />
                    <DetailField label="Retry generation" value={String(detail.retryGeneration)} />
                    {detail.leaseOwner && <DetailField label="Lease owner" value={detail.leaseOwner} mono />}
                    {detail.leaseExpiresAt && <DetailField label="Lease expires" value={formatDate(detail.leaseExpiresAt)} />}
                  </dl>
                  {detail.lastError && <div className="last-error"><strong>Latest error</strong><p>{detail.lastError}</p></div>}
                </section>
                <section className="detail-section" aria-labelledby="payload-heading">
                  <div className="detail-section-header">
                    <h3 id="payload-heading">Stored payload</h3>
                    <button className="button button-secondary button-xs" type="button" onClick={() => void copyPayload()}>
                      {copiedPayload ? 'Copied' : 'Copy JSON'}
                    </button>
                  </div>
                  <pre className="payload-block"><code>{JSON.stringify(detail.payload, null, 2)}</code></pre>
                </section>
                <section className="detail-section" aria-labelledby="attempts-heading">
                  <h3 id="attempts-heading">Processing attempts <span className="section-count">{detail.attempts.length}</span></h3>
                  {detail.attempts.length === 0 ? <p className="muted-copy">No attempts have been recorded.</p> : (
                    <ol className="attempt-list">
                      {detail.attempts.map((attempt) => (
                        <li className="attempt-item" key={`${attempt.retryGeneration}-${attempt.attemptNumber}`}>
                          <div className="attempt-topline"><strong>Attempt {attempt.attemptNumber}</strong><AttemptResultBadge result={attempt.result} /></div>
                          <dl className="attempt-meta">
                            <DetailField label="Worker" value={attempt.workerId} mono />
                            <DetailField label="Retry generation" value={String(attempt.retryGeneration)} />
                            <DetailField label="Started" value={formatDate(attempt.startedAt)} />
                            <DetailField label="Finished" value={formatDate(attempt.finishedAt)} />
                          </dl>
                          {attempt.errorMessage && <p className="attempt-error">{attempt.errorMessage}</p>}
                        </li>
                      ))}
                    </ol>
                  )}
                </section>
                {detail.processedOrder && (
                  <section className="detail-section" aria-labelledby="processed-order-heading">
                    <h3 id="processed-order-heading">Processed order</h3>
                    <dl className="detail-grid">
                      <DetailField label="Order ID" value={detail.processedOrder.orderId} mono />
                      <DetailField label="Processed at" value={formatDate(detail.processedOrder.processedAt)} />
                    </dl>
                  </section>
                )}
              </div>
            ) : null}
          </aside>
        </>
      )}

      {retryTarget && (
        <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) closeRetryConfirmation(); }}>
          <section className="retry-modal" role="alertdialog" aria-modal="true" aria-labelledby="retry-modal-title" aria-describedby="retry-modal-description" onKeyDown={(event) => handleDialogKeyDown(event, () => !retrying && setRetryTarget(null))}>
            <div className="modal-icon"><RetryIcon /></div>
            <h2 id="retry-modal-title">Retry this event?</h2>
            <p id="retry-modal-description">A fresh retry generation will be queued for <code>{retryTarget.eventId}</code>. Existing attempt history and lifetime attempt numbering will be preserved.</p>
            <div className="modal-actions">
              <button className="button button-secondary" type="button" disabled={retrying} onClick={closeRetryConfirmation}>Cancel</button>
              <button ref={retryConfirmRef} className="button button-primary" type="button" disabled={retrying} onClick={() => void confirmRetry()}>
                {retrying ? <><span className="button-spinner" /> Queueing…</> : 'Confirm retry'}
              </button>
            </div>
          </section>
        </div>
      )}

      {toast && <div className={`toast toast-${toast.kind}`} role={toast.kind === 'error' ? 'alert' : 'status'}>{toast.text}</div>}
    </div>
  );
}

function Brand() {
  return <div className="brand-lockup"><span className="brand-mark" aria-hidden="true"><BrandIcon /></span><span>Reliable Webhook Processor</span></div>;
}

function StatusBadge({ status, compact = false }: { status: EventStatus; compact?: boolean }) {
  return <span className={`status-badge status-${status.toLowerCase()} ${compact ? 'status-compact' : ''}`}><span className="status-dot" />{statusLabel(status)}</span>;
}

function AttemptResultBadge({ result }: { result: string }) {
  return <span className={`status-badge status-${result.toLowerCase()} status-compact`}><span className="status-dot" />{attemptResultLabel(result)}</span>;
}

function DetailField({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return <div className="detail-field"><dt>{label}</dt><dd className={mono ? 'mono-text' : ''}>{value}</dd></div>;
}

function handleDialogKeyDown(event: KeyboardEvent<HTMLElement>, close: () => void): void {
  if (event.key === 'Escape') { close(); return; }
  if (event.key !== 'Tab') return;
  const focusable = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
    'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
  ));
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!first || !last) return;
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}

function GridIcon() {
  return <svg className="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="3" y="3" width="7" height="8" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="11" width="7" height="10" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>;
}

function ListIcon() {
  return <svg className="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h13"/><path d="M3 6h.01M3 12h.01M3 18h.01" strokeWidth="3"/></svg>;
}

function SearchIcon() {
  return <svg className="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>;
}

function RefreshIcon() {
  return <svg className="button-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.5 9A7 7 0 0 1 18 6l2 2M4 16l2 2a7 7 0 0 0 12.5-3"/></svg>;
}

function WarningIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5m0 3h.01"/></svg>;
}

function InboxIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M4 4h16l1 11h-5l-2 3h-4l-2-3H3L4 4Z"/><path d="M3.5 14h5l2 3h3l2-3h5"/></svg>;
}

function RetryIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14-5L4 8"/><path d="M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14 5l2-2"/><path d="M20 20v-4h-4"/></svg>;
}

function BrandIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M18 16.8h-5.3c-1 0-1.8.8-2.4 1.7A4 4 0 1 1 4 13l3-5.5a4 4 0 1 1 7-4l3 5.5a4 4 0 1 1 1 7.8Z"/></svg>;
}