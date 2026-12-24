import path from 'node:path';
import { freeSpace } from '@/shared/storage-status.js';
import express from 'express';

import type { createSystemUpdateService } from './system.service.js';

/** Creates thin system routes that delegate update execution to the service. */
export function createSystemRouter(
  systemUpdateService: ReturnType<typeof createSystemUpdateService>,
): express.Router {
  const router = express.Router();

  router.get('/storage', async (_request, response, next) => {
    try {
      const data = process.env.DATABASE_PATH ? path.dirname(process.env.DATABASE_PATH) : process.cwd();
      const directories = new Set([data, process.env.CLOUDCLI_LIVE_RUNS_DIR || data]);
      const sizes = await Promise.all([...directories].map((dir) => freeSpace(dir).catch((error) => {
        if (error.code === 'ENOENT' && dir !== data) return freeSpace(path.dirname(dir));
        throw error;
      })));
      response.set('Cache-Control', 'no-store').json({ availableBytes: Math.min(...sizes) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/update', async (_request, response, next) => {
    try {
      const result = await systemUpdateService.updateSystem();
      response.status(result.success ? 200 : 500).json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
