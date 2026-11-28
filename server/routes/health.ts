import { Router } from 'express';
import { checkDatabaseHealth } from '../db/pool.ts';

export const healthRouter = Router();

healthRouter.get('/health', async (_req, res) => {
  const dbHealth = await checkDatabaseHealth();
  res.status(dbHealth.connected ? 200 : 503).json({
    service: 'baust-cse-fest-lost-found-api',
    status: dbHealth.connected ? 'ok' : 'database_not_connected',
    timestamp: new Date().toISOString(),
    database: dbHealth,
  });
});
