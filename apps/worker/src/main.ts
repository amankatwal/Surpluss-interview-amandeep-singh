import { disconnectDatabase, prisma } from '@rwp/database';
import { readWorkerConfig } from './config.js';
import { WorkerService } from './worker.service.js';

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL must be configured');
  }

  await prisma.$queryRaw`SELECT 1`;
  console.log(JSON.stringify({
    workerId: process.env.WORKER_ID ?? `worker-${process.pid}`,
    outcome: 'database_connected',
  }));

  const service = new WorkerService(readWorkerConfig());
  const stop = (): void => service.stop();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  try {
    await service.run();
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await disconnectDatabase();
  }
}

void main().catch(() => {
  console.error(JSON.stringify({ level: 'error', outcome: 'startup_error' }));
  process.exitCode = 1;
});
