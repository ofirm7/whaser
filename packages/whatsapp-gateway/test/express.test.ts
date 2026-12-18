import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createWebhookRouter } from '../src/express';
import { InMemoryJobStore } from '../src/inboundQueue';

// Exercises the Express wiring in src/express.ts over real HTTP on an ephemeral port on
// 127.0.0.1: query parsing for the GET handshake, the raw-body parser and the signature
// header for the HMAC-verified POST, and the status codes the router sends.

const PATH = '/api/whatsapp/webhook';
const verifyToken = 'test-verify-token';
const appSecret = 'test-app-secret';
const sign = (body: string) => 'sha256=' + createHmac('sha256', appSecret).update(body).digest('hex');

const inboundPayload = (id: string, text = 'hello') => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: 'WABA',
      changes: [
        {
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { display_phone_number: '15550001111', phone_number_id: 'PN1' },
            messages: [{ from: '15551230000', id, timestamp: '1700000000', type: 'text', text: { body: text } }],
          },
        },
      ],
    },
  ],
});
const inbound = (id: string, text = 'hello') => JSON.stringify(inboundPayload(id, text));

let server: Server;
let base: string;
let store: InMemoryJobStore;

beforeEach(async () => {
  store = new InMemoryJobStore();
  const app = express();
  app.use(PATH, createWebhookRouter({ verifyToken, appSecret, store }));
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}${PATH}`;
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
    server.closeAllConnections();
  });
});

const handshake = (params: Record<string, string>) => fetch(`${base}?${new URLSearchParams(params).toString()}`);

const post = (body: string, headers: Record<string, string>) =>
  fetch(base, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });

describe('createWebhookRouter GET (verify-token handshake)', () => {
  it('echoes hub.challenge as text/plain with 200 when mode and token match', async () => {
    const res = await handshake({ 'hub.mode': 'subscribe', 'hub.verify_token': verifyToken, 'hub.challenge': '1158201444' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(await res.text()).toBe('1158201444');
  });

  it('sends 403 on a wrong verify token', async () => {
    const res = await handshake({ 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong-token', 'hub.challenge': '1158201444' });
    expect(res.status).toBe(403);
  });

  it('sends 403 when hub.mode is not subscribe', async () => {
    const res = await handshake({ 'hub.mode': 'unsubscribe', 'hub.verify_token': verifyToken, 'hub.challenge': '1158201444' });
    expect(res.status).toBe(403);
  });

  it('sends 403 when hub.challenge is missing', async () => {
    const res = await handshake({ 'hub.mode': 'subscribe', 'hub.verify_token': verifyToken });
    expect(res.status).toBe(403);
  });
});

describe('createWebhookRouter POST (HMAC-verified inbound)', () => {
  it('acks 200 and enqueues a correctly signed delivery', async () => {
    const body = inbound('wamid.e1');
    const res = await post(body, { 'x-hub-signature-256': sign(body) });
    expect(res.status).toBe(200);
    expect(await store.size()).toBe(1);
    expect(await store.get('wamid.e1')).toMatchObject({
      status: 'queued',
      message: { from: '15551230000', phoneNumberId: 'PN1', type: 'text', text: 'hello' },
    });
  });

  it('verifies the HMAC over the exact raw bytes it received', async () => {
    const pretty = JSON.stringify(inboundPayload('wamid.raw'), null, 2);
    const res = await post(pretty, { 'x-hub-signature-256': sign(pretty) });
    expect(res.status).toBe(200);
    expect(await store.size()).toBe(1);
  });

  it('sends 401 when the signature is over another serialisation of the same JSON', async () => {
    const pretty = JSON.stringify(inboundPayload('wamid.raw2'), null, 2);
    const res = await post(pretty, { 'x-hub-signature-256': sign(inbound('wamid.raw2')) });
    expect(res.status).toBe(401);
    expect(await store.size()).toBe(0);
  });

  it('sends 401 and enqueues nothing on a wrong signature', async () => {
    const res = await post(inbound('wamid.bad'), { 'x-hub-signature-256': 'sha256=deadbeef' });
    expect(res.status).toBe(401);
    expect(await store.size()).toBe(0);
  });

  it('sends 401 and enqueues nothing when the signature header is missing', async () => {
    const res = await post(inbound('wamid.nosig'), {});
    expect(res.status).toBe(401);
    expect(await store.size()).toBe(0);
  });

  it('accepts a signed body whatever its content type', async () => {
    const body = inbound('wamid.text');
    const res = await post(body, { 'content-type': 'text/plain', 'x-hub-signature-256': sign(body) });
    expect(res.status).toBe(200);
    expect(await store.size()).toBe(1);
  });

  it('sends 400 on a correctly signed body that is not JSON', async () => {
    const body = 'not json';
    const res = await post(body, { 'x-hub-signature-256': sign(body) });
    expect(res.status).toBe(400);
    expect(await store.size()).toBe(0);
  });

  it('acks a duplicate delivery with 200 and keeps one job', async () => {
    const body = inbound('wamid.dup');
    const first = await post(body, { 'x-hub-signature-256': sign(body) });
    const second = await post(body, { 'x-hub-signature-256': sign(body) });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await store.size()).toBe(1);
  });

  it('rejects a body over the 1mb raw-body limit with 413 and enqueues nothing', async () => {
    const body = 'x'.repeat(1024 * 1024 + 1);
    const res = await post(body, { 'x-hub-signature-256': sign(body) });
    expect(res.status).toBe(413);
    expect(await store.size()).toBe(0);
  });
});
