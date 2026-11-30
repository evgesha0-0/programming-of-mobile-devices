import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { TestContext } from 'node:test';

const backendDirectory = new URL('../../../backend/', import.meta.url);
const backendRequire = createRequire(new URL('package.json', backendDirectory));

export const backendUrl = 'https://backend.example.test';
export const deviceId = 'd6d174f4-e79f-49d1-9476-78bc99483752';
export const devicePath = `/api/v1/devices/${deviceId}`;
export const deviceToken = `dvc_${Buffer.alloc(32, 1).toString('base64url')}`;
export const androidToken = `usr_${Buffer.alloc(32, 2).toString('base64url')}`;
export const androidHeaders = { authorization: `Bearer ${androidToken}`, 'content-type': 'application/json' };

export interface BackendRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  payload?: string | undefined;
}

export type BackendExchange = BackendRequest & { statusCode: number; responsePayload: string };

export interface BackendApp {
  inject(request: BackendRequest): Promise<{
    statusCode: number;
    headers: Record<string, string | string[] | number | undefined>;
    payload: string;
    json<T>(): T;
  }>;
  close(): Promise<void>;
}

interface Database {
  query<T = unknown>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<unknown>;
  close(): Promise<void>;
}

export function backendSkipReason(): false | string {
  if (!existsSync(new URL('src/app.ts', backendDirectory))) return 'The backend workspace is not present';
  try {
    backendRequire.resolve('fastify');
    backendRequire.resolve('@electric-sql/pglite');
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error;
    return 'Install backend dev dependencies to run the backend integration tests';
  }
}

export function fetchFromBackend(app: BackendApp, observe: (exchange: BackendExchange) => void): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    const request = {
      method: init?.method ?? 'GET',
      url: `${url.pathname}${url.search}`,
      headers: Object.fromEntries(new Headers(init?.headers)),
      payload: typeof init?.body === 'string' ? init.body : undefined,
    };
    const reply = await app.inject(request);
    observe({ ...request, statusCode: reply.statusCode, responsePayload: reply.payload });
    const headers = new Headers();
    for (const [name, value] of Object.entries(reply.headers)) {
      if (value !== undefined) headers.set(name, String(value));
    }
    return new Response(reply.payload, { status: reply.statusCode, headers });
  };
}

export async function createBackend(t: TestContext): Promise<{ app: BackendApp; db: Database }> {
  // Load the sibling workspace only for tests, without adding it to the Linux build.
  const load = (module: string) => import(new URL(`src/${module}.ts`, backendDirectory).href);
  const [
    { buildApp }, { runMigrations }, { createDeviceRepository }, { createScheduleRepository },
    { createCommandRepository }, { createFeedingRepository },
    { createDeviceAuthenticator }, { createDeviceAuthenticationRepository },
    { createUserAuthenticator }, { createUserAuthenticationRepository },
  ] = await Promise.all([
    load('app'), load('db/migrations'), load('devices/device.repository'), load('schedules/schedule.repository'),
    load('commands/command.repository'), load('feedings/feeding.repository'),
    load('authentication/device-authentication.service'), load('authentication/device-authentication.repository'),
    load('authentication/user-authentication.service'), load('authentication/user-authentication.repository'),
  ]);
  const { PGlite } = backendRequire('@electric-sql/pglite') as { PGlite: new () => Database };
  const db = new PGlite();
  let app: BackendApp | undefined;
  t.after(async () => {
    try { await app?.close(); } finally { await db.close(); }
  });
  await runMigrations({
    async query(sql: string, values?: unknown[]) {
      if (values || sql.trimStart().startsWith('SELECT')) return db.query(sql, values);
      await db.exec(sql);
      return { rows: [] };
    },
  });
  const connection = { query: db.query.bind(db), release() {} };
  const pool = { ...connection, async connect() { return connection; } };
  const userId = randomUUID();
  const hash = (token: string) => createHash('sha256').update(token).digest('hex');
  await db.query('INSERT INTO devices(device_id, name) VALUES ($1, $2)', [deviceId, 'Test feeder']);
  await db.query('INSERT INTO users(user_id) VALUES ($1)', [userId]);
  await db.query('INSERT INTO user_devices(user_device_id, user_id, device_id, role) VALUES ($1, $2, $3, $4)',
    [randomUUID(), userId, deviceId, 'owner']);
  await db.query(`INSERT INTO device_credentials(credential_id, device_id, token_hash, token_hint)
    VALUES ($1, $2, decode($3, 'hex'), left($3, 12))`, [randomUUID(), deviceId, hash(deviceToken)]);
  await db.query(`INSERT INTO user_credentials(credential_id, user_id, token_hash, token_hint)
    VALUES ($1, $2, decode($3, 'hex'), left($3, 12))`, [randomUUID(), userId, hash(androidToken)]);

  const backend: BackendApp = await buildApp({
    checkDatabase: async () => undefined,
    commandRepository: createCommandRepository(pool),
    deviceRepository: createDeviceRepository(pool),
    feedingRepository: createFeedingRepository(pool),
    scheduleRepository: createScheduleRepository(pool),
    deviceAuthenticator: createDeviceAuthenticator(createDeviceAuthenticationRepository(pool)),
    userAuthenticator: createUserAuthenticator(createUserAuthenticationRepository(pool)),
  });
  app = backend;
  return { app, db };
}
