import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { HttpBackendGateway } from '../../src/adapters/backend-http/index.js';
import { loadRuntimeConfig, RuntimeConfigurationError } from '../../src/config/index.js';
import { commandIdSchema, feedingIdSchema, scheduleIdSchema } from '../../src/domain/index.js';
import {
  androidHeaders, androidToken, backendSkipReason, backendUrl, createBackend,
  deviceId, devicePath, deviceToken, fetchFromBackend,
  type BackendApp, type BackendExchange, type BackendRequest,
} from '../support/backend.js';

const otherDeviceId = '76b0bed8-f162-486f-94b2-c5f2d1d97d4f';
const reportedAt = '2026-11-21T06:00:00.125Z';
const environment = {
  NODE_ENV: 'test', BACKEND_URL: backendUrl, DEVICE_ID: deviceId,
  DEVICE_TOKEN: deviceToken, ANDROID_TOKEN: androidToken, SQLITE_PATH: './data/contract.sqlite',
};

test('Linux credentials do not fall back to or accept an Android token', () => {
  assert.equal(loadRuntimeConfig(environment).deviceToken, deviceToken);
  for (const token of [undefined, androidToken]) {
    assert.throws(() => loadRuntimeConfig({ ...environment, DEVICE_TOKEN: token }), (error) => (
      error instanceof RuntimeConfigurationError && !String(error).includes(androidToken)
    ));
  }
});

test('six Khadas operations match the real backend routes and credential boundaries', {
  skip: backendSkipReason(), timeout: 30_000,
}, async (t) => {
  const { app, db } = await createBackend(t);
  const schedule = {
    time_local: '08:30:00', days_of_week: ['mon', 'fri'], timezone: 'Asia/Yekaterinburg',
    portion_grams: 40, active: true,
  };
  const createdSchedule = await app.inject({
    method: 'POST', url: `${devicePath}/schedules`, headers: androidHeaders, payload: JSON.stringify(schedule),
  });
  assert.equal(createdSchedule.statusCode, 201, createdSchedule.payload);
  const savedSchedule = createdSchedule.json<{ schedule_id: string; schedule_revision: number; updated_at: string }>();
  const scheduleId = scheduleIdSchema.parse(savedSchedule.schedule_id);

  const commandId = commandIdSchema.parse(randomUUID());
  const expiresAt = new Date(Date.now() + 300_000).toISOString();
  const createdCommand = await app.inject({
    method: 'POST', url: `${devicePath}/feeding-commands`, headers: androidHeaders,
    payload: JSON.stringify({ command_id: commandId, portion_grams: 40, expires_at: expiresAt }),
  });
  assert.equal(createdCommand.statusCode, 202, createdCommand.payload);
  const savedCommand = createdCommand.json<{ feeding_id: string; created_at: string }>();
  const feedingId = feedingIdSchema.parse(savedCommand.feeding_id);

  const wire: BackendExchange[] = [];
  const config = loadRuntimeConfig({ ...environment, DEVICE_ID: deviceId.toUpperCase() });
  const gateway = new HttpBackendGateway({
    ...config, backoffInitialMs: config.backoff.initialMs, backoffMaxMs: config.backoff.maxMs,
    maxAttempts: 1,
    fetchImplementation: fetchFromBackend(app, (exchange) => wire.push(exchange)),
  });
  t.after(() => gateway.close());

  const heartbeat = {
    status: 'online', reported_at: reportedAt, firmware_version: '0.1.0', error_code: null, error_message: null,
  } as const;
  const sentAt = Date.now();
  const { data: { server_time: serverTime, ...state } } = await gateway.reportState(heartbeat);
  assert.deepEqual(state, {
    device_id: deviceId, status: 'online', last_seen_at: reportedAt,
  });
  assert.equal(new Date(serverTime).toISOString(), serverTime);
  assert.ok(Date.parse(serverTime) >= sentAt && Date.parse(serverTime) <= Date.now());
  const { data: snapshot } = await gateway.syncSchedules(0);
  assert.equal(snapshot.device_id, deviceId);
  assert.equal(snapshot.schedule_revision, savedSchedule.schedule_revision);
  assert.equal(new Date(snapshot.generated_at).toISOString(), snapshot.generated_at);
  assert.deepEqual(snapshot.items, [{
    ...schedule, schedule_id: scheduleId, updated_at: savedSchedule.updated_at, deleted_at: null,
  }]);
  const { data: pending } = await gateway.getPendingCommands(2);
  assert.deepEqual(pending.items, [{
    command_id: commandId, feeding_id: feedingId, device_id: deviceId, portion_grams: 40,
    status: 'pending', created_at: savedCommand.created_at, expires_at: expiresAt,
  }]);
  assert.equal(new Date(pending.server_time).toISOString(), pending.server_time);
  assert.ok(Date.parse(savedCommand.created_at) <= Date.parse(pending.server_time));
  assert.ok(Date.parse(pending.server_time) < Date.parse(expiresAt));

  const ack = { feeding_id: feedingId, status: 'running', started_at: savedCommand.created_at } as const;
  assert.deepEqual((await gateway.acknowledgeCommand(commandId, ack)).data, { command_id: commandId, ...ack });
  const manualResult = {
    command_id: commandId, source: 'manual', portion_grams: 40, actual_grams: 39.5, status: 'completed',
    started_at: ack.started_at, finished_at: new Date(Date.parse(ack.started_at) + 2_125).toISOString(),
    error_code: null, error_message: null,
  } as const;
  assert.deepEqual((await gateway.reportManualFeedingResult(feedingId, manualResult)).data, {
    feeding_id: feedingId, command_id: commandId, status: 'completed', actual_grams: 39.5,
    finished_at: manualResult.finished_at,
  });
  const scheduledEvent = {
    feeding_id: feedingIdSchema.parse(randomUUID()), schedule_id: scheduleId, source: 'scheduled',
    portion_grams: 40, actual_grams: 40.25, status: 'completed',
    created_at: new Date(Date.parse(ack.started_at) - 1_000).toISOString(),
    started_at: ack.started_at, finished_at: manualResult.finished_at, error_code: null, error_message: null,
  } as const;
  const { data: acceptedEvent } = await gateway.reportScheduledFeedingEvent(scheduledEvent);
  assert.equal(new Date(acceptedEvent.received_at).toISOString(), acceptedEvent.received_at);
  assert.deepEqual(acceptedEvent, {
    feeding_id: scheduledEvent.feeding_id, device_id: deviceId, schedule_id: scheduleId, source: 'scheduled',
    status: 'completed', actual_grams: 40.25, received_at: acceptedEvent.received_at,
  });
  assert.deepEqual((await gateway.reportScheduledFeedingEvent(scheduledEvent)).data, acceptedEvent);

  assert.deepEqual(wire.map(({ method, url, statusCode, payload }) => (
    [method, url, statusCode, payload === undefined ? undefined : JSON.parse(payload)]
  )), [
    ['PUT', `${devicePath}/state`, 200, heartbeat],
    ['GET', `${devicePath}/sync/schedules?known_revision=0`, 200, undefined],
    ['GET', `${devicePath}/commands/pending?limit=2`, 200, undefined],
    ['POST', `${devicePath}/commands/${commandId}/ack`, 200, ack],
    ['POST', `${devicePath}/feedings/${feedingId}/result`, 200, manualResult],
    ['POST', `${devicePath}/feeding-events`, 201, scheduledEvent],
    ['POST', `${devicePath}/feeding-events`, 200, scheduledEvent],
  ]);
  for (const { method, url, headers, payload } of wire.slice(0, 6)) {
    assert.equal(headers.authorization, `Bearer ${deviceToken}`);
    assert.equal(headers.accept, 'application/json');
    if (payload) assert.equal(headers['content-type']?.split(';', 1)[0], 'application/json');
    await assertBackendError(app, {
      method, url, payload, headers: { ...headers, authorization: `Bearer ${androidToken}` },
    }, 401, 'UNAUTHORIZED');
  }
  await assertBackendError(app, {
    method: 'GET', url: `${devicePath}/state`, headers: { authorization: `Bearer ${deviceToken}` },
  }, 401, 'UNAUTHORIZED');
  await assertBackendError(app, {
    method: 'GET', url: `/api/v1/devices/${otherDeviceId}/commands/pending?limit=2`,
    headers: { authorization: `Bearer ${deviceToken}` },
  }, 403, 'FORBIDDEN');
  await assertBackendError(app, {
    method: 'POST', url: `${devicePath}/commands/${commandId}/ack`,
    headers: { authorization: `Bearer ${deviceToken}`, 'content-type': 'application/json' },
    payload: JSON.stringify({ ...ack, started_at: 'not-a-timestamp' }),
  }, 400, 'VALIDATION_ERROR');
  await assert.rejects(gateway.acknowledgeCommand(commandIdSchema.parse(randomUUID()), ack), {
    name: 'BackendHttpError', statusCode: 404, backendCode: 'NOT_FOUND', requestId: /.+/,
  });
  await assert.rejects(gateway.reportManualFeedingResult(feedingId, { ...manualResult, command_id: commandIdSchema.parse(randomUUID()) }), {
    name: 'BackendConflictError', statusCode: 409, backendCode: 'CONFLICT', requestId: /.+/,
  });
  await assert.rejects(gateway.reportScheduledFeedingEvent({ ...scheduledEvent, actual_grams: 41 }), {
    name: 'BackendConflictError', statusCode: 409, backendCode: 'CONFLICT', requestId: /.+/,
  });
  const { rows } = await db.query<{ count: number }>('SELECT count(*)::int AS count FROM feedings WHERE device_id = $1', [deviceId]);
  assert.deepEqual(rows, [{ count: 2 }]);
});

async function assertBackendError(app: BackendApp, request: BackendRequest, status: 400 | 401 | 403, code: string): Promise<void> {
  const response = await app.inject(request);
  assert.equal(response.statusCode, status, `${request.method} ${request.url}`);
  assert.equal(response.headers['www-authenticate'], status === 401 ? 'Bearer' : undefined);
  const { error } = response.json<{ error: { code: string; request_id: string } }>();
  assert.equal(error.code, code);
  assert.ok(error.request_id);
}
