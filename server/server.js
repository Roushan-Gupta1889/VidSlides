/**
 * VidSlides Server — Entry Point (CLI) and embeddable starter (desktop app)
 */

const app = require('./app');
const { scheduleCleanup } = require('./utils/cleanup');
const { scheduleYtdlpSelfUpdate } = require('./utils/ytdlp');

const DEFAULT_PORT = Number(process.env.PORT) || 3001;
const DEFAULT_HOST = process.env.HOST || '0.0.0.0';

/**
 * Start listening. Resolves with { server, port, stop } once bound; rejects on bind errors
 * (e.g. EADDRINUSE) so an embedding host can pick another port.
 */
function startServer({ port = DEFAULT_PORT, host = DEFAULT_HOST } = {}) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host);
    server.once('error', reject);
    server.once('listening', () => {
      server.off('error', reject);
      const boundPort = server.address().port;
      console.log(`[server] VidSlides API listening on http://${host === '0.0.0.0' ? 'localhost' : host}:${boundPort}`);
      const cleanupTimer = scheduleCleanup();
      const updateTimer = scheduleYtdlpSelfUpdate();
      const stop = () => new Promise((done) => {
        clearInterval(cleanupTimer);
        if (updateTimer) clearInterval(updateTimer);
        server.close(() => done());
        server.closeAllConnections?.();
      });
      resolve({ server, port: boundPort, stop });
    });
  });
}

if (require.main === module) {
  startServer()
    .then(({ stop }) => {
      const shutdown = (signal) => {
        console.log(`[server] Received ${signal}, shutting down gracefully...`);
        stop().then(() => process.exit(0));
        setTimeout(() => process.exit(0), 5000).unref();
      };
      process.on('SIGTERM', () => shutdown('SIGTERM'));
      process.on('SIGINT', () => shutdown('SIGINT'));
    })
    .catch((err) => {
      console.error(`[server] Failed to start: ${err.message}`);
      process.exit(1);
    });
}

module.exports = { startServer };
