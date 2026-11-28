import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { getAppPort } from './server/config/env.ts';
import { authRouter } from './server/routes/auth.ts';
import { claimsRouter } from './server/routes/claims.ts';
import { dashboardRouter } from './server/routes/dashboard.ts';
import { handoversRouter } from './server/routes/handovers.ts';
import { healthRouter } from './server/routes/health.ts';
import { itemsRouter } from './server/routes/items.ts';
import { matchingRouter } from './server/routes/matching.ts';
import { searchRouter } from './server/routes/search.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function createServer() {
  const app = express();
  app.set('trust proxy', true);
  app.disable('x-powered-by');

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(express.json({ limit: '1mb' }));

  app.use('/api', healthRouter);
  app.use('/api/auth', authRouter);
  app.use('/api', itemsRouter);
  app.use('/api', matchingRouter);
  app.use('/api', claimsRouter);
  app.use('/api', handoversRouter);
  app.use('/api', dashboardRouter);
  app.use('/api', searchRouter);

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const port = getAppPort();
  app.listen(port, '0.0.0.0', async () => {
    try {
      const { applyApprovedMigrations } = await import('./server/db/migrate.ts');
      await applyApprovedMigrations();
      console.log('Migration 004 applied/verified successfully.');
    } catch (err) {
      console.error('Startup migration check failed:', err);
    }
    console.log(`BAUST CSE Fest Smart Lost & Found server listening on http://0.0.0.0:${port}`);
  });
}

createServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
