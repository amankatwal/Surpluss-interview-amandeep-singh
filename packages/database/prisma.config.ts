import path from 'node:path';
import process from 'node:process';
import { existsSync } from 'node:fs';

const rootEnvPath = path.resolve(__dirname, '../../.env');
if (existsSync(rootEnvPath)) {
  process.loadEnvFile(rootEnvPath);
}

export default {
  schema: path.resolve(__dirname, 'prisma/schema.prisma'),
  migrations: {
    path: path.resolve(__dirname, 'prisma/migrations'),
  },
};
