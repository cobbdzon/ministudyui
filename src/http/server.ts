import * as auth from '../boxes/auth/index.js';
import * as shared from '../boxes/shared/index.js';
import { ensureDataDir } from '../boxes/paths.js';
import { app, config } from './app.js';

ensureDataDir();
auth.open();
auth.migrate();
shared.open();
shared.migrate();

Bun.serve({
  fetch: app.fetch,
  port: config.port,
  hostname: config.bindHost,
  idleTimeout: 255,
});
if (process.env.PUBLIC_ORIGIN && !config.oauthEnabled) {
  console.warn('oauth disabled: PUBLIC_ORIGIN must be a valid https origin');
}
console.log(`oauth ${config.oauthEnabled ? 'enabled' : 'disabled'}${config.oauthIssuer ? ` issuer ${config.oauthIssuer}` : ''}`);
console.log(`ministudyui listening on ${config.bindHost}:${config.port}`);
