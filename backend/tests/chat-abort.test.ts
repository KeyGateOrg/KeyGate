import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import type { FastifyInstance } from 'fastify';
import yaml from 'yaml';
import { buildServer } from '../src/server.js';
import {
  ApiKeyRepo,
  GatewayKeyRepo,
  ModelAliasRepo,
  ProviderRepo,
  getDb,
} from '../src/db/index.js';
import { encryptSecret, generateGatewayToken } from '../src/crypto.js';
import { GatewayQuota } from '../src/engine/gateway-quota.js';
import { DEFAULT_ENDPOINT_PATHS, type ProviderSpec } from '../src/types/index.js';

const PROVIDER_ID = 'abort-upstream';
const KEY_ID = 'abort-key';
const POOL = 'abort-pool';
const GATEWAY_KEY_ID = 'gwk-abort';

describe('client disconnect during a chat completion', () => {
  let upstream: http.Server;
  let upstreamPort: number;
  let app: FastifyInstance;
  let appPort: number;
  let gatewayToken: string;
  let upstreamSawAbort = false;

  beforeAll(async () => {
    getDb();

    upstream = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        upstreamSawAbort = false;
        req.on('aborted', () => { upstreamSawAbort = true; });
        res.on('close', () => {
          if (!res.writableEnded) upstreamSawAbort = true;
        });
        // Intentionally never answer: only a client disconnect or the gateway timeout ends this.
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => {
      upstream.listen(0, '127.0.0.1', () => {
        upstreamPort = (upstream.address() as AddressInfo).port;
        resolve();
      });
    });

    const spec: ProviderSpec = {
      id: PROVIDER_ID,
      name: 'Abort upstream',
      preset: 'openai-compatible',
      base_url: `http://127.0.0.1:${upstreamPort}/v1`,
      endpoint_paths: { chat: DEFAULT_ENDPOINT_PATHS.chat },
      http_method: 'POST',
      auth: { type: 'header', name: 'Authorization', template: 'Bearer {{key}}' },
    };
    ProviderRepo.create({
      id: PROVIDER_ID,
      name: spec.name,
      preset: spec.preset,
      spec_yaml: yaml.stringify(spec),
    });

    const enc = encryptSecret('abort-test-key');
    ApiKeyRepo.delete(KEY_ID);
    ApiKeyRepo.create({
      id: KEY_ID,
      provider_id: PROVIDER_ID,
      key_name: 'Abort key',
      encrypted_key: enc.encrypted,
      iv: enc.iv,
      tag: enc.tag,
      key_prefix: 'sk-',
      key_suffix: '-abort',
    });

    ModelAliasRepo.upsert({
      id: 'alias-abort-pool',
      alias_name: POOL,
      strategy: 'priority',
      targets_json: JSON.stringify([{ provider_id: PROVIDER_ID, model: 'abort-model', weight: 1, priority: 1 }]),
      endpoint_kind: 'chat',
      timeout_ms: 2000,
      is_active: true,
    });

    const token = generateGatewayToken(GATEWAY_KEY_ID);
    gatewayToken = token.rawToken;
    GatewayKeyRepo.create({
      id: GATEWAY_KEY_ID,
      name: 'Abort test client',
      token_hash: token.tokenHash,
      token_prefix: token.tokenPrefix,
      token_suffix: token.tokenSuffix,
      allowed_aliases_json: '["*"]',
    });

    app = await buildServer();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    appPort = typeof address === 'object' && address !== null ? address.port : 0;
  });

  afterAll(async () => {
    if (app) await app.close();
    if (upstream) await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  it('cancels the upstream call without logging or metering a provider failure', async () => {
    GatewayQuota.reset();
    const db = getDb();
    const countLogs = () => (db.prepare('SELECT COUNT(*) AS n FROM request_logs').get() as { n: number }).n;
    const before = countLogs();

    const controller = new AbortController();
    const request = fetch(`http://127.0.0.1:${appPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gatewayToken}` },
      body: JSON.stringify({ model: POOL, messages: [{ role: 'user', content: 'hello' }] }),
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);

    await expect(request).rejects.toThrow(/abort/i);
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(upstreamSawAbort).toBe(true);
    expect(countLogs()).toBe(before);
    expect(GatewayQuota.peek(GATEWAY_KEY_ID).tokens).toBe(0);
  });
});
