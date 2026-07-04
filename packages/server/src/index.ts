import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST, PORT } from './config.js';
import { getStore } from './db/index.js';
import { registerRoutes } from './routes/index.js';
import { startScheduler, runMaintenance } from './scheduler/index.js';
import { seedDefaultRules } from './alerts/evaluator.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

async function main(): Promise<void> {
  if (HOST !== '127.0.0.1' && HOST !== 'localhost') {
    console.warn(
      `[pulsedba] WARNING: binding to ${HOST} exposes the app beyond this machine. ` +
        'PulseDBA is designed to be local-only; there is no authentication layer.',
    );
  }

  const db = await getStore();
  await seedDefaultRules(db);
  await runMaintenance(db);

  const app = Fastify({ logger: false, bodyLimit: 50 * 1024 * 1024 });

  // Strict security headers; everything is served from this origin, no CDN.
  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'",
    );
  });

  registerRoutes(app, db);

  // Serve the built web UI when present (production mode)
  const webDist = join(__dirname, '..', '..', 'web', 'dist');
  if (existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) {
        void reply.code(404).send({ error: 'not found' });
      } else {
        void reply.sendFile('index.html'); // SPA fallback
      }
    });
  }

  startScheduler(db);
  await app.listen({ host: HOST, port: PORT });
  console.log(`\n  PulseDBA running at http://${HOST}:${PORT}`);
  console.log('  Local-first: all data stays on this machine.\n');
}

main().catch((e) => {
  console.error('[pulsedba] fatal:', e);
  process.exit(1);
});
