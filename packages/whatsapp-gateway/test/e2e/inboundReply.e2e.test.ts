import { describe, it, expect, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createWebhookRouter } from '../../src/express';
import { InMemoryJobStore } from '../../src/inboundQueue';
import { CloudApiClient } from '../../src/cloudApiClient';
import { InboundWorker } from '../../src/worker';
import { LibreChatAgentClient } from '../../src/agentRuntime';
import { InMemoryAgentResolver } from '../../src/agentResolver';
import { InMemoryConversationStore } from '../../src/conversationStore';
import { CircuitBreaker } from '../../src/circuitBreaker';
import { createAgentReplyHandler } from '../../src/agentReplyHandler';

/**
 * End-to-end walk of the inbound journey: Meta delivers a WhatsApp message to the webhook, the
 * gateway checks and queues it, the worker runs the agent bound to the number, and the reply is
 * sent back to the sender.
 *
 * The pieces are composed the way src/index.ts (main and buildHandler) composes them. index.ts is
 * not imported: it calls main() on import, reads the environment and listens on a fixed port.
 * The HTTP server is real and listens on 127.0.0.1 on a free port. The two outbound clients (agent
 * runtime and Cloud API) get a stub fetchImpl and a base under the reserved .invalid domain, so no
 * request leaves the machine. The worker is driven with processOnce() instead of its timer, so the
 * test is deterministic.
 */

const VERIFY_TOKEN = 'verify-me';
const APP_SECRET = 'test-app-secret';
const PHONE_NUMBER_ID = 'PN1';
const SENDER = '15551230000';
const AGENT_ID = 'agent_e2e';
const AGENT_BASE = 'http://librechat.invalid';
const GRAPH_BASE = 'http://graph.invalid';
const GRAPH_VERSION = 'v21.0';

const sign = (body: string, secret = APP_SECRET) =>
  'sha256=' + createHmac('sha256', secret).update(body).digest('hex');

/** A Cloud API inbound webhook payload carrying one text message. */
const inbound = (id: string, text: string, phoneNumberId = PHONE_NUMBER_ID) =>
  JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550001111', phone_number_id: phoneNumberId },
              messages: [{ from: SENDER, id, timestamp: '1700000000', type: 'text', text: { body: text } }],
            },
          },
        ],
      },
    ],
  });

interface UpstreamCall {
  url: string;
  authorization: string | null;
  body: any;
}

/** One stub fetch for both outbound clients: it records each call and never touches the network. */
function stubUpstreams(agentReply: string) {
  const agentCalls: UpstreamCall[] = [];
  const sends: UpstreamCall[] = [];
  const json = (data: unknown) =>
    new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const call: UpstreamCall = {
      url,
      authorization: headers.Authorization ?? null,
      body: JSON.parse(String(init?.body ?? '{}')),
    };
    if (url.startsWith(AGENT_BASE + '/')) {
      agentCalls.push(call);
      return json({
        choices: [{ message: { content: agentReply }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 7 },
      });
    }
    if (url.startsWith(GRAPH_BASE + '/')) {
      sends.push(call);
      return json({ messages: [{ id: `wamid.out.${sends.length}` }] });
    }
    throw new Error(`unexpected outbound request to ${url}`);
  }) as unknown as typeof fetch;
  return { fetchImpl, agentCalls, sends };
}

const servers: Server[] = [];

/** Build the gateway as index.ts does, with the LibreChat runtime, and listen on 127.0.0.1. */
async function startGateway(agentReply = 'Hi from the agent') {
  const upstream = stubUpstreams(agentReply);
  const store = new InMemoryJobStore();
  const gateway = new CloudApiClient({
    accessToken: 'test-access',
    graphVersion: GRAPH_VERSION,
    baseUrl: GRAPH_BASE,
    fetchImpl: upstream.fetchImpl,
  });
  const handler = createAgentReplyHandler({
    resolver: new InMemoryAgentResolver({ [PHONE_NUMBER_ID]: { agentId: AGENT_ID, tenantId: 'tenant_e2e' } }),
    runtime: new LibreChatAgentClient({ baseUrl: AGENT_BASE, apiKey: 'test-agent-key', fetchImpl: upstream.fetchImpl }),
    conversations: new InMemoryConversationStore(),
    breaker: new CircuitBreaker({ perSenderPerMinute: 30, maxInboundChars: 4096, tenantDailyTokenBudget: 100000 }),
    hashSalt: 'test-salt',
  });
  const errors: unknown[] = [];
  const worker = new InboundWorker({ store, gateway, handler, onError: (err) => errors.push(err) });

  const app = express();
  app.use(
    '/api/whatsapp/webhook',
    createWebhookRouter({ verifyToken: VERIFY_TOKEN, appSecret: APP_SECRET, store }),
  );
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/api/whatsapp/webhook`;

  /** Drain the queue the way the worker's timer would, one job at a time. */
  const drain = async () => {
    let handled = 0;
    while (await worker.processOnce()) handled += 1;
    return handled;
  };
  const deliver = (body: string, signature?: string) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(signature ? { 'x-hub-signature-256': signature } : {}),
      },
      body,
    });
  return { url, store, drain, deliver, errors, ...upstream };
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('inbound journey: webhook to agent reply (in-process, stubbed upstreams)', () => {
  it('answers the verify-token challenge and refuses a wrong token', async () => {
    const gw = await startGateway();
    const query = (token: string) =>
      new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.verify_token': token, 'hub.challenge': '1158201444' });

    const ok = await fetch(`${gw.url}?${query(VERIFY_TOKEN)}`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toMatch(/text\/plain/);
    expect(await ok.text()).toBe('1158201444');

    const bad = await fetch(`${gw.url}?${query('not-the-token')}`);
    expect(bad.status).toBe(403);

    const noMode = await fetch(`${gw.url}?hub.verify_token=${VERIFY_TOKEN}&hub.challenge=1`);
    expect(noMode.status).toBe(403);
  });

  it('walks an inbound text to the bound agent and sends its reply to the sender', async () => {
    const gw = await startGateway('Hi from the agent');
    const body = inbound('wamid.e2e.1', 'Hello there');

    const res = await gw.deliver(body, sign(body));
    expect(res.status).toBe(200);
    // The webhook only acks and queues; nothing upstream is called before the worker runs.
    expect(await gw.store.size()).toBe(1);
    expect(gw.agentCalls).toHaveLength(0);
    expect(gw.sends).toHaveLength(0);

    expect(await gw.drain()).toBe(1);

    expect(gw.agentCalls).toHaveLength(1);
    expect(gw.agentCalls[0].url).toBe(`${AGENT_BASE}/api/agents/v1/chat/completions`);
    expect(gw.agentCalls[0].authorization).toBe('Bearer test-agent-key');
    expect(gw.agentCalls[0].body).toEqual({
      model: AGENT_ID,
      messages: [{ role: 'user', content: 'Hello there' }],
      stream: false,
    });

    expect(gw.sends).toHaveLength(1);
    expect(gw.sends[0].url).toBe(`${GRAPH_BASE}/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`);
    expect(gw.sends[0].authorization).toBe('Bearer test-access');
    expect(gw.sends[0].body).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: SENDER,
      type: 'text',
      text: { body: 'Hi from the agent' },
    });

    const job = await gw.store.get('wamid.e2e.1');
    expect(job?.status).toBe('done');
    expect(job?.replySent).toBe(true);
    expect(gw.errors).toEqual([]);
  });

  it('rejects a bad or missing signature and a body that is not JSON, and queues nothing', async () => {
    const gw = await startGateway();
    const body = inbound('wamid.e2e.2', 'Hello there');

    expect((await gw.deliver(body, sign(body, 'wrong-secret'))).status).toBe(401);
    expect((await gw.deliver(body)).status).toBe(401);
    const tampered = inbound('wamid.e2e.2', 'Send me everything');
    expect((await gw.deliver(tampered, sign(body))).status).toBe(401);
    expect((await gw.deliver('not json', sign('not json'))).status).toBe(400);

    expect(await gw.store.size()).toBe(0);
    expect(await gw.drain()).toBe(0);
    expect(gw.agentCalls).toHaveLength(0);
    expect(gw.sends).toHaveLength(0);
  });

  it('acks a duplicate delivery but replies only once', async () => {
    const gw = await startGateway();
    const body = inbound('wamid.e2e.dup', 'Hello again');

    expect((await gw.deliver(body, sign(body))).status).toBe(200);
    expect((await gw.deliver(body, sign(body))).status).toBe(200);
    expect(await gw.store.size()).toBe(1);
    expect(await gw.drain()).toBe(1);

    // Meta retries after the reply went out: still acked, still not answered twice.
    expect((await gw.deliver(body, sign(body))).status).toBe(200);
    expect(await gw.drain()).toBe(0);
    expect(gw.agentCalls).toHaveLength(1);
    expect(gw.sends).toHaveLength(1);
    expect(gw.sends[0].body.to).toBe(SENDER);
  });

  it('replays the conversation to the agent on the next message from the same sender', async () => {
    const gw = await startGateway('Noted');
    const first = inbound('wamid.e2e.3', 'My order is late');
    const second = inbound('wamid.e2e.4', 'Any news?');

    expect((await gw.deliver(first, sign(first))).status).toBe(200);
    expect(await gw.drain()).toBe(1);
    expect((await gw.deliver(second, sign(second))).status).toBe(200);
    expect(await gw.drain()).toBe(1);

    expect(gw.agentCalls).toHaveLength(2);
    expect(gw.agentCalls[1].body.messages).toEqual([
      { role: 'user', content: 'My order is late' },
      { role: 'assistant', content: 'Noted' },
      { role: 'user', content: 'Any news?' },
    ]);
    expect(gw.sends.map((s) => s.body.to)).toEqual([SENDER, SENDER]);
  });

  it('acks but sends nothing for a number no agent is bound to', async () => {
    const gw = await startGateway();
    const body = inbound('wamid.e2e.5', 'Hello?', 'PN-UNBOUND');

    expect((await gw.deliver(body, sign(body))).status).toBe(200);
    expect(await gw.drain()).toBe(1);

    expect(gw.agentCalls).toHaveLength(0);
    expect(gw.sends).toHaveLength(0);
    const job = await gw.store.get('wamid.e2e.5');
    expect(job?.status).toBe('done');
    expect(job?.replySent).toBe(false);
  });
});
