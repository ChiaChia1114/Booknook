import { loadConfig } from './config';
import { buildApp } from './app';

// Everything the server writes (database, secret key, uploaded logs and firmware, caches) is for
// its own user only – also inside a data directory or volume created with looser permissions.
process.umask(0o077);

process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w.name !== 'ExperimentalWarning') console.warn(w);
});

const args = new Set(process.argv.slice(2));
const config = loadConfig(process.env, args.has('--demo') ? { demo: true } : {});
const { app, ctx } = await buildApp(config);

await app.listen({ host: config.host, port: config.port });
app.log.info(`Athena-sky listening on ${config.publicUrl} (data: ${config.dataDir})`);

let stopDemo: (() => Promise<void>) | null = null;
if (config.demo) {
  const { startDemo } = await import('./demo/demo');
  stopDemo = await startDemo(ctx, `ws://127.0.0.1:${config.port}/api/v2/link`);
}

/** What is under way when the server is told to stop is let finish – for this long at most. */
const SHUTDOWN_GRACE_MS = 20_000;

let closing = false;
const shutdown = async (signal: string) => {
  if (closing) return;
  closing = true;
  app.log.info(`${signal} received, shutting down`);
  // A request that does not end (a client that stopped sending) does not keep the server running.
  setTimeout(() => {
    app.log.warn(`Not shut down within ${SHUTDOWN_GRACE_MS / 1000} s – stopping now`);
    process.exit(1);
  }, SHUTDOWN_GRACE_MS).unref();
  await stopDemo?.();
  await app.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
