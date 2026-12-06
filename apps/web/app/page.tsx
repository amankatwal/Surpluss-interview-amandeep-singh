import Dashboard from './dashboard';

const DEFAULT_POLL_INTERVAL_MS = 5_000;

function readPollInterval(): number {
  const configured = Number(process.env.DASHBOARD_POLL_INTERVAL_MS);
  if (!Number.isFinite(configured) || configured < 1_000) {
    return DEFAULT_POLL_INTERVAL_MS;
  }
  return Math.min(configured, 60_000);
}

export default function HomePage() {
  return <Dashboard pollingIntervalMs={readPollInterval()} />;
}
