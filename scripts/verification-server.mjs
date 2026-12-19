import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The harness owns the IPC channel. Losing it (even during startup) should use
// the real server's shutdown handler without exposing a test-only HTTP route.
if (typeof process.send !== 'function') throw new Error('Verification server requires parent IPC');
await import(pathToFileURL(resolve('dist/server/index.js')).href);
const shutdown = () => process.emit('SIGTERM');
if (process.connected) process.once('disconnect', shutdown);
else shutdown();
