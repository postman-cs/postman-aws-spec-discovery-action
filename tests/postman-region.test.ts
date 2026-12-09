import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runCli } from '../src/cli.js';
import { AwsApiGatewaySdkClient } from '../src/lib/aws/client.js';
import { runAction } from '../src/index.js';
import { formatUserSafeError } from '../src/lib/logging/sanitize.js';
import { __resetIdentityMemo } from '../src/lib/postman/credential-identity.js';
import { __resetPmakDiagnosticMemo } from '../src/lib/postman/pmak-diagnostics.js';
import { prepareTelemetryCredentials } from '../src/lib/postman/telemetry-credentials.js';
import { ProviderRegistry } from '../src/lib/providers/registry.js';
import { createAwsClientStub, createCoreStub } from './helpers/discovery-fixtures.js';

const ENV_KEYS = [
  'INPUT_POSTMAN_REGION',
  'INPUT_POSTMAN-REGION',
  'INPUT_POSTMAN_API_KEY',
  'INPUT_POSTMAN-API-KEY',
  'INPUT_POSTMAN_ACCESS_TOKEN',
  'INPUT_POSTMAN-ACCESS-TOKEN',
  'POSTMAN_TEAM_ID',
  'POSTMAN_ACTIONS_TELEMETRY',
  'DO_NOT_TRACK',
  'GITHUB_ACTIONS'
] as const;

describe('AWS spec discovery postman-region routing and conflict safety', () => {
  const savedEnv = new Map<string, string | undefined>();
  const originalFetch = globalThis.fetch;
  let tempDir = '';

  beforeEach(async () => {
    __resetIdentityMemo();
    __resetPmakDiagnosticMemo();
    for (const key of ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env.POSTMAN_ACTIONS_TELEMETRY = 'off';
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'aws-region-test-'));
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    for (const key of ENV_KEYS) {
      const prior = savedEnv.get(key);
      if (prior === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prior;
      }
    }
    savedEnv.clear();
    vi.restoreAllMocks();
    __resetIdentityMemo();
    __resetPmakDiagnosticMemo();
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = '';
    }
  });

  function stubCore() {
    return createCoreStub({
      'aws-region': 'us-east-1',
      'repo-root': tempDir
    }).core;
  }

  function stubDeps() {
    const awsClient = createAwsClientStub();
    const registry = new ProviderRegistry();
    return {
      createAwsClient: vi.fn(() => awsClient),
      providerRegistry: registry,
      writeSpecFile: vi.fn(async () => undefined)
    };
  }

  it('routes EU mint, EU /me diagnostics, and EU iapub when postmanRegion is eu', async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url === 'https://api.eu.postman.com/service-account-tokens') {
        return new Response(JSON.stringify({ access_token: 'pma_at_eu_minted' }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (url === 'https://iapub.eu.postman.co/api/sessions/current') {
        return new Response(
          JSON.stringify({ session: { identity: { team: '10490519' }, consumerType: 'service' } }),
          { headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const prepared = await prepareTelemetryCredentials({
      postmanApiKey: 'PMAK-eu-service',
      postmanRegion: 'eu',
      fetchImpl
    });

    expect(prepared.accountType).toBe('service');
    expect(urls).toEqual([
      'https://api.eu.postman.com/service-account-tokens',
      'https://iapub.eu.postman.co/api/sessions/current'
    ]);

    const diagUrls: string[] = [];
    const warnings: string[] = [];
    const diagFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      diagUrls.push(url);
      if (url === 'https://api.eu.postman.com/service-account-tokens') {
        return new Response('rejected', { status: 401 });
      }
      if (url === 'https://api.eu.postman.com/me') {
        return new Response(JSON.stringify({ user: { username: 'eu-user', email: 'eu@example.com' } }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const rejected = await prepareTelemetryCredentials({
      postmanApiKey: 'PMAK-eu-personal',
      postmanRegion: 'eu',
      fetchImpl: diagFetch,
      onWarning: (msg) => warnings.push(msg)
    });

    expect(rejected.accountType).toBeUndefined();
    expect(diagUrls).toEqual([
      'https://api.eu.postman.com/service-account-tokens',
      'https://api.eu.postman.com/me'
    ]);
    expect(warnings[0]).toContain('Personal API key detected');
  });

  it.each([
    ['runner-form only', { 'INPUT_POSTMAN-REGION': 'eu' }],
    ['underscore-form only', { INPUT_POSTMAN_REGION: 'eu' }],
    ['both equal', { 'INPUT_POSTMAN-REGION': 'eu', INPUT_POSTMAN_REGION: 'eu' }]
  ])('selects EU on Action when %s is set', async (_label, regionEnv) => {
    Object.assign(process.env, {
      INPUT_POSTMAN_ACCESS_TOKEN: 'pma_at_eu_action',
      ...regionEnv
    });
    const urls: string[] = [];
    globalThis.fetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url === 'https://iapub.eu.postman.co/api/sessions/current') {
        return new Response(
          JSON.stringify({ session: { consumerType: 'service' } }),
          { headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    await runAction(stubCore(), stubDeps());
    expect(urls).toEqual(['https://iapub.eu.postman.co/api/sessions/current']);
  });

  it.each([
    ['runner-form only', [], { 'INPUT_POSTMAN-REGION': 'eu' }],
    ['underscore-form only', [], { INPUT_POSTMAN_REGION: 'eu' }],
    ['both equal', [], { 'INPUT_POSTMAN-REGION': 'eu', INPUT_POSTMAN_REGION: 'eu' }],
    ['CLI flag', ['--postman-region', 'eu'], {}]
  ])('selects EU on CLI when %s is set', async (_label, argv, extraEnv) => {
    const urls: string[] = [];
    globalThis.fetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url === 'https://iapub.eu.postman.co/api/sessions/current') {
        return new Response(
          JSON.stringify({ session: { consumerType: 'service' } }),
          { headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.spyOn(AwsApiGatewaySdkClient.prototype, 'getCallerIdentity').mockRejectedValue(
      Object.assign(new Error('STOP_AFTER_PREFLIGHT'), { name: 'ExpiredTokenException' })
    );

    await expect(
      runCli(['--aws-region', 'us-east-1', '--repo-root', tempDir, ...argv], {
        env: {
          INPUT_POSTMAN_ACCESS_TOKEN: 'pma_at_eu_cli',
          POSTMAN_ACTIONS_TELEMETRY: 'off',
          ...extraEnv
        } as NodeJS.ProcessEnv,
        writeStdout: () => undefined
      })
    ).rejects.toThrow('STOP_AFTER_PREFLIGHT');
    expect(urls).toEqual(['https://iapub.eu.postman.co/api/sessions/current']);
  });

  it('fails closed on conflicting postman-region spellings before any Postman or AWS call', async () => {
    process.env['INPUT_POSTMAN-REGION'] = 'us';
    process.env.INPUT_POSTMAN_REGION = 'eu';
    process.env.INPUT_POSTMAN_API_KEY = 'PMAK-should-not-mint';
    const fetchSpy = vi.fn<typeof fetch>();
    globalThis.fetch = fetchSpy;
    const deps = stubDeps();

    await expect(runAction(stubCore(), deps)).rejects.toThrow(
      'Conflicting values for postman-region: INPUT_POSTMAN_REGION and INPUT_POSTMAN-REGION differ'
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(deps.createAwsClient).not.toHaveBeenCalled();

    await expect(
      runCli([], {
        env: {
          INPUT_AWS_REGION: 'us-east-1',
          INPUT_REPO_ROOT: tempDir,
          'INPUT_POSTMAN-REGION': 'us',
          INPUT_POSTMAN_REGION: 'eu',
          INPUT_POSTMAN_API_KEY: 'PMAK-should-not-mint',
          POSTMAN_ACTIONS_TELEMETRY: 'off'
        } as NodeJS.ProcessEnv
      })
    ).rejects.toThrow(
      'Conflicting values for postman-region: INPUT_POSTMAN_REGION and INPUT_POSTMAN-REGION differ'
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['postman-api-key', 'INPUT_POSTMAN_API_KEY', 'INPUT_POSTMAN-API-KEY', 'PMAK-alpha-secret-111', 'PMAK-beta-secret-222'],
    ['postman-api-key', 'INPUT_POSTMAN_API_KEY', 'INPUT_POSTMAN-API-KEY', 'PMAK-alpha-secret-333', ''],
    ['postman-access-token', 'INPUT_POSTMAN_ACCESS_TOKEN', 'INPUT_POSTMAN-ACCESS-TOKEN', 'pma_at_alpha_111', 'pma_at_beta_222'],
    ['postman-access-token', 'INPUT_POSTMAN_ACCESS_TOKEN', 'INPUT_POSTMAN-ACCESS-TOKEN', 'pma_at_alpha_333', '']
  ])(
    'names only env vars and leaks neither value on conflicting %s spellings',
    async (inputName, normalizedKey, runnerKey, normalizedVal, runnerVal) => {
      process.env[normalizedKey] = normalizedVal;
      process.env[runnerKey] = runnerVal;
      const fetchSpy = vi.fn<typeof fetch>();
      globalThis.fetch = fetchSpy;
      const deps = stubDeps();

      let thrown: unknown;
      try {
        await runAction(stubCore(), deps);
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      const rawMessage = (thrown as Error).message;
      const safeMessage = formatUserSafeError(thrown);
      for (const message of [rawMessage, safeMessage]) {
        expect(message).toContain(`Conflicting values for ${inputName}: ${normalizedKey} and ${runnerKey} differ`);
        expect(message).not.toContain(normalizedVal);
        if (runnerVal) {
          expect(message).not.toContain(runnerVal);
        }
      }
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(deps.createAwsClient).not.toHaveBeenCalled();
    }
  );

  it('fails closed on invalid postman-region with zero service calls while emitting failure telemetry when enabled', async () => {
    const http = await import('node:http');
    const received: Array<{ outcome?: string; team_id?: string; account_type?: string }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          outcome?: string;
          team_id?: string;
          account_type?: string;
        });
        res.statusCode = 204;
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const prevEndpoint = process.env.POSTMAN_ACTIONS_TELEMETRY_ENDPOINT;
    try {
      delete process.env.POSTMAN_ACTIONS_TELEMETRY;
      process.env.GITHUB_ACTIONS = 'true';
      process.env.POSTMAN_TEAM_ID = '10490519';
      process.env.POSTMAN_ACTIONS_TELEMETRY_ENDPOINT = `http://127.0.0.1:${port}/v1/events`;
      process.env['INPUT_POSTMAN-REGION'] = 'ap';
      process.env.INPUT_POSTMAN_API_KEY = 'PMAK-should-not-call';

      const serviceFetch = vi.fn<typeof fetch>();
      globalThis.fetch = serviceFetch;
      const deps = stubDeps();

      await expect(runAction(stubCore(), deps)).rejects.toThrow(
        'Unsupported postman-region "ap". Supported values: us, eu'
      );
      await vi.waitFor(() => expect(received).toHaveLength(1));
      expect(received[0]).toMatchObject({
        outcome: 'failure',
        team_id: '10490519',
        account_type: 'unknown'
      });
      expect(serviceFetch).not.toHaveBeenCalled();
      expect(deps.createAwsClient).not.toHaveBeenCalled();
    } finally {
      if (prevEndpoint === undefined) {
        delete process.env.POSTMAN_ACTIONS_TELEMETRY_ENDPOINT;
      } else {
        process.env.POSTMAN_ACTIONS_TELEMETRY_ENDPOINT = prevEndpoint;
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
