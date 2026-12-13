import * as auth from '../boxes/auth/index.js';
import * as shared from '../boxes/shared/index.js';
import { ensureDataDir } from '../boxes/paths.js';
import { app, config } from './app.js';

ensureDataDir();
auth.open();
auth.migrate();
shared.open();
shared.migrate();
// Re-apply any lifecycle events recorded after the auth.db snapshot this
// process booted from (e.g. a manually restored older backup).
const replayed = auth.replayLifecycle();
if (replayed > 0) console.log(`lifecycle journal: replayed ${replayed} event(s)`);

Bun.serve({
  fetch: app.fetch,
  port: config.port,
  hostname: config.bindHost,
  idleTimeout: 255,
  // Socket-level backstop slightly above the application cap, so clients
  // normally see the app's JSON 413 shape.
  maxRequestBodySize: 4 * 1024 * 1024,
});
if (process.env.PUBLIC_ORIGIN && !config.oauthEnabled) {
  console.warn('oauth disabled: PUBLIC_ORIGIN must be a valid https origin');
}
console.log(`oauth ${config.oauthEnabled ? 'enabled' : 'disabled'}${config.oauthIssuer ? ` issuer ${config.oauthIssuer}` : ''}`);
console.log(`ministudyui listening on ${config.bindHost}:${config.port}`);
