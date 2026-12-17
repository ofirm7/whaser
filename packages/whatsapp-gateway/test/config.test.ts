import { describe, it, expect, afterEach, vi } from 'vitest';
import { loadConfig } from '../src/config';

const required: NodeJS.ProcessEnv = {
  WHATSAPP_VERIFY_TOKEN: 'vt',
  WHATSAPP_APP_SECRET: 'as',
  WHATSAPP_ACCESS_TOKEN: 'at',
  WHATSAPP_PHONE_NUMBER_ID: 'pn',
};

const libreChatEnv: NodeJS.ProcessEnv = {
  LIBRECHAT_BASE_URL: 'lc-base',
  LIBRECHAT_AGENT_API_KEY: 'lc-key',
  WHASER_AGENT_ID: 'agent-1',
  WHASER_TENANT_ID: 'tenant-1',
};

describe('loadConfig', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('names every missing required variable', () => {
    expect(() => loadConfig({})).toThrow(
      /^Missing required env: WHATSAPP_VERIFY_TOKEN, WHATSAPP_APP_SECRET, WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID$/,
    );
  });

  it('names only the required variable that is missing', () => {
    expect(() => loadConfig({ ...required, WHATSAPP_APP_SECRET: undefined })).toThrow(
      /^Missing required env: WHATSAPP_APP_SECRET$/,
    );
  });

  it('treats an empty value as missing', () => {
    expect(() => loadConfig({ ...required, WHATSAPP_ACCESS_TOKEN: '' })).toThrow(
      /^Missing required env: WHATSAPP_ACCESS_TOKEN$/,
    );
  });

  it('applies the defaults in echo mode', () => {
    const cfg = loadConfig({ ...required });
    expect(cfg).toEqual({
      graphVersion: 'v21.0',
      verifyToken: 'vt',
      appSecret: 'as',
      accessToken: 'at',
      phoneNumberId: 'pn',
      port: 3091,
      runtimeMode: 'echo',
      senderHashSalt: 'dev-salt-change-me',
      breaker: { perSenderPerMinute: 20, maxInboundChars: 4000, tenantDailyTokenBudget: 2_000_000 },
    });
    expect(cfg.libreChat).toBeUndefined();
  });

  it('parses the numeric overrides as numbers', () => {
    const cfg = loadConfig({
      ...required,
      WHATSAPP_GRAPH_VERSION: 'v22.0',
      GATEWAY_PORT: '8080',
      WHASER_SENDER_HASH_SALT: 'pepper',
      WHASER_RATE_LIMIT_PER_MIN: '5',
      WHASER_MAX_INBOUND_CHARS: '1000',
      WHASER_TENANT_DAILY_TOKEN_BUDGET: '50000',
    });
    expect(cfg.graphVersion).toBe('v22.0');
    expect(cfg.port).toBe(8080);
    expect(cfg.senderHashSalt).toBe('pepper');
    expect(cfg.breaker).toEqual({ perSenderPerMinute: 5, maxInboundChars: 1000, tenantDailyTokenBudget: 50000 });
  });

  it('stays in echo mode for any runtime value other than librechat', () => {
    for (const value of ['echo', 'LibreChat', 'libre', '']) {
      const cfg = loadConfig({ ...required, WHASER_RUNTIME: value });
      expect(cfg.runtimeMode).toBe('echo');
      expect(cfg.libreChat).toBeUndefined();
    }
  });

  it('checks the base variables before the LibreChat ones', () => {
    expect(() => loadConfig({ WHASER_RUNTIME: 'librechat' })).toThrow(/^Missing required env: /);
  });

  it('names every missing LibreChat variable in librechat mode', () => {
    expect(() => loadConfig({ ...required, WHASER_RUNTIME: 'librechat' })).toThrow(
      /^Missing env for librechat runtime: LIBRECHAT_BASE_URL, LIBRECHAT_AGENT_API_KEY, WHASER_AGENT_ID, WHASER_TENANT_ID$/,
    );
  });

  it('names only the LibreChat variable that is missing', () => {
    expect(() =>
      loadConfig({ ...required, ...libreChatEnv, WHASER_RUNTIME: 'librechat', WHASER_TENANT_ID: '' }),
    ).toThrow(/^Missing env for librechat runtime: WHASER_TENANT_ID$/);
  });

  it('builds the LibreChat block in librechat mode', () => {
    const cfg = loadConfig({ ...required, ...libreChatEnv, WHASER_RUNTIME: 'librechat' });
    expect(cfg.runtimeMode).toBe('librechat');
    expect(cfg.libreChat).toEqual({
      baseUrl: 'lc-base',
      agentApiKey: 'lc-key',
      agentId: 'agent-1',
      tenantId: 'tenant-1',
    });
  });

  it('reads process.env when called with no argument', () => {
    vi.stubEnv('WHATSAPP_VERIFY_TOKEN', 'p-vt');
    vi.stubEnv('WHATSAPP_APP_SECRET', 'p-as');
    vi.stubEnv('WHATSAPP_ACCESS_TOKEN', 'p-at');
    vi.stubEnv('WHATSAPP_PHONE_NUMBER_ID', 'p-pn');
    vi.stubEnv('WHASER_RUNTIME', 'echo');
    const cfg = loadConfig();
    expect(cfg.verifyToken).toBe('p-vt');
    expect(cfg.appSecret).toBe('p-as');
    expect(cfg.accessToken).toBe('p-at');
    expect(cfg.phoneNumberId).toBe('p-pn');
    expect(cfg.runtimeMode).toBe('echo');
  });
});
