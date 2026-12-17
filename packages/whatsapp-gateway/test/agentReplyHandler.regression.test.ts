import { describe, it, expect } from 'vitest';
import { createAgentReplyHandler } from '../src/agentReplyHandler';
import { InMemoryAgentResolver } from '../src/agentResolver';
import { InMemoryConversationStore, conversationKey } from '../src/conversationStore';
import { CircuitBreaker } from '../src/circuitBreaker';
import { hashSender } from '../src/senderHash';
import type { AgentRuntime, RuntimeMessage } from '../src/agentRuntime';
import type { InboundMessage } from '../src/types';

// Regression: when the agent's reply is empty, the handler must keep the user's message in the
// thread but must not store a blank assistant message, which every later turn (and seeding)
// would replay to the model. Guarded in src/agentReplyHandler.ts by `if (reply.text)`.

const FROM = '15551230000';

const msg = (text: string, waMessageId: string): InboundMessage => ({
  waMessageId,
  from: FROM,
  phoneNumberId: 'PN1',
  type: 'text',
  text,
  timestamp: 1,
});

/** Answers with each scripted reply in turn and records the messages it was given. */
function scriptedRuntime(replies: string[]) {
  const calls: RuntimeMessage[][] = [];
  const runtime: AgentRuntime = {
    async complete({ messages }) {
      calls.push(messages);
      return { text: replies[calls.length - 1] ?? '', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' };
    },
  };
  return { runtime, calls };
}

function setup(replies: string[]) {
  const conversations = new InMemoryConversationStore();
  const { runtime, calls } = scriptedRuntime(replies);
  const handler = createAgentReplyHandler({
    resolver: new InMemoryAgentResolver({ PN1: { agentId: 'agent_1', tenantId: 'tenant_a' } }),
    runtime,
    conversations,
    breaker: new CircuitBreaker({ perSenderPerMinute: 5, maxInboundChars: 1000, tenantDailyTokenBudget: 1000 }),
    hashSalt: 'salt',
  });
  const key = conversationKey('agent_1', hashSender(FROM, 'salt'));
  return { handler, conversations, calls, key };
}

describe('createAgentReplyHandler: empty agent reply (regression)', () => {
  it('keeps the user turn but stores no blank assistant turn', async () => {
    const { handler, conversations, key } = setup(['']);
    expect(await handler(msg('hi', 'm1'))).toBeNull();
    expect(await conversations.history(key)).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('replays no blank assistant message to the model on the next turn', async () => {
    const { handler, calls } = setup(['', 'second reply']);
    expect(await handler(msg('first', 'm1'))).toBeNull();
    expect(await handler(msg('second', 'm2'))).toEqual({ to: FROM, text: 'second reply' });
    expect(calls[1]).toEqual([
      { role: 'user', content: 'first' },
      { role: 'user', content: 'second' },
    ]);
  });
});
