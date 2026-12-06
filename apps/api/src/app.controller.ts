import { Controller, Get } from '@nestjs/common';
import { prisma } from '@rwp/database';

@Controller()
export class AppController {
  @Get('health')
  async health(): Promise<{ status: 'ok' }> {
    await prisma.$queryRaw`SELECT 1`;
    return { status: 'ok' };
  }
}
