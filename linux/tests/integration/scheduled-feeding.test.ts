import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { HttpBackendGateway } from '../../src/adapters/backend-http/index.js';
import { SqliteLocalStore } from '../../src/adapters/storage-sqlite/index.js';
import { scheduledFeedingEventRequestSchema } from '../../src/contracts/index.js';
import { bootstrapRuntime, type RunningRuntime } from '../../src/runtime/index.js';
import {
  androidHeaders, backendSkipReason, backendUrl, createBackend, deviceId, devicePath, deviceToken, fetchFromBackend,
  type BackendApp, type BackendExchange,
} from '../support/backend.js';

test('a synced schedule executes offline and is delivered once from SQLite after a restart', {
  skip: backendSkipReason(), timeout: 30_000,
}, async (t) => {
  const scheduledFor = '2026-11-23T08:30:00.000Z';
  const executedAt = '2026-11-23T08:30:12.000Z';
  const restartedAt = '2026-11-23T08:30:45.000Z';
  const reconnectedAt = '2026-11-23T08:31:00.000Z';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-23T08:29:00.000Z') });

  const { app } = await createBackend(t);
  const directory = mkdtempSync(join(tmpdir(), 'smart-cat-feeder-schedule-e2e-'));
  const databasePath = join(directory, 'device.sqlite');
  const wire: BackendExchange[] = [];
  const offlineAttempts: Array<{ method: string | undefined; url: string; payload: unknown }> = [];
  const backendFetch = fetchFromBackend(app, (exchange) => wire.push(exchange));
  let online = true;
  let runtime: RunningRuntime | undefined;
  t.after(() => {
    try { runtime?.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  const boot = () => bootstrapRuntime({
    environment: {
      NODE_ENV: 'test', BACKEND_URL: backendUrl, DEVICE_ID: deviceId, DEVICE_TOKEN: deviceToken,
      SQLITE_PATH: databasePath, SIMULATOR_SCENARIO: 'normal', SIMULATOR_AUTO_ADVANCE: 'true',
      BACKOFF_INITIAL_MS: '1000', BACKOFF_MAX_MS: '1000',
      SCHEDULE_MAX_LATENESS_MS: '120000',
    },
    logSink() {},
    dependencies: {
      openStore: (path) => SqliteLocalStore.open({ databasePath: path }),
      openNetwork: (config, logger) => new HttpBackendGateway({
        ...config, logger, maxAttempts: 1,
        async fetchImplementation(input, init) {
          if (online) return backendFetch(input, init);
          const url = new URL(String(input));
          offlineAttempts.push({ method: init?.method, url: `${url.pathname}${url.search}`, payload: init?.body });
          throw new TypeError('Simulated device connection is offline');
        },
      }),
    },
  });

  const first = runtime = boot();
  const initial = await first.scheduleSyncService.syncNow();
  assert.equal(initial.itemCount, 0);
  const created = await app.inject({
    method: 'POST', url: `${devicePath}/schedules`, headers: androidHeaders,
    payload: JSON.stringify({
      time_local: '08:30:00', days_of_week: ['mon'], timezone: 'UTC', portion_grams: 10, active: true,
    }),
  });
  assert.equal(created.statusCode, 201, created.payload);
  const { schedule_id: scheduleId, schedule_revision: revision } = created.json<{
    schedule_id: string; schedule_revision: number;
  }>();
  const synchronized = await first.scheduleSyncService.syncNow();
  assert.ok(revision > initial.revision);
  assert.equal(synchronized.previousRevision, initial.revision);
  assert.equal(synchronized.revision, revision);
  assert.equal(synchronized.changed, true);
  const snapshot = first.localStore.getScheduleSnapshot();
  assert.equal(snapshot?.revision, revision);
  assert.deepEqual(snapshot.items.map(({ scheduleId }) => scheduleId), [scheduleId]);

  online = false;
  t.mock.timers.setTime(Date.parse(executedAt));
  const tick = await first.localScheduler.tick(t.signal);
  assert.equal(tick.executedFeedings, 1);
  assert.equal(tick.queuedEvents, 1);
  assert.deepEqual(offlineAttempts, []);
  assert.equal(first.digitalTwin.gpio.transitions().filter(({ line, value }) => line === 'motor_enable' && value).length, 1);

  const occurrenceKey = `${scheduleId}:2026-11-23T08:30:00[UTC]`;
  const claim = first.localStore.getScheduleOccurrence(occurrenceKey);
  assert.ok(claim);
  assert.equal(claim.scheduledFor, scheduledFor);
  const [queued] = first.localStore.listPendingOutbox(10, executedAt, ['scheduled_event']);
  assert.ok(queued);
  assert.equal(queued.aggregateId, claim.feedingId);
  const event = scheduledFeedingEventRequestSchema.parse(JSON.parse(queued.payload));
  assert.equal(event.feeding_id, claim.feedingId);
  assert.equal(event.schedule_id, scheduleId);
  assert.equal(event.status, 'completed');
  assert.ok(event.actual_grams >= 10);
  assert.equal(event.created_at, scheduledFor);
  assert.equal(event.started_at, executedAt);
  assert.equal(event.finished_at, executedAt);
  assert.equal(first.localStore.getFeeding(claim.feedingId)?.terminalPayload, queued.payload);

  const expectedRequest = { method: 'POST', url: `${devicePath}/feeding-events`, payload: queued.payload };
  await first.outboxDeliveryService.tick(t.signal);
  assert.deepEqual(offlineAttempts, [expectedRequest]);
  const retry = first.localStore.getOutboxMessage(queued.id);
  assert.equal(retry?.attemptCount, 1);
  assert.equal(retry.deliveredAt, null);
  assert.equal(retry.failedAt, null);
  assert.deepEqual(await readHistory(app), { items: [], next_cursor: null });

  first.close();
  t.mock.timers.setTime(Date.parse(restartedAt));
  const restarted = runtime = boot();
  assert.deepEqual(restarted.localStore.getScheduleSnapshot(), snapshot);
  assert.deepEqual(restarted.localStore.getScheduleOccurrence(occurrenceKey), claim);
  assert.deepEqual(restarted.localStore.getOutboxMessage(queued.id), retry);
  const restartedTick = await restarted.localScheduler.tick(t.signal);
  assert.equal(restartedTick.duplicateOccurrences, 1);
  assert.equal(restartedTick.executedFeedings, 0);
  assert.deepEqual(restarted.digitalTwin.gpio.transitions(), []);

  t.mock.timers.setTime(Date.parse(reconnectedAt));
  online = true;
  await restarted.outboxDeliveryService.tick(t.signal);
  await restarted.outboxDeliveryService.tick(t.signal);
  assert.deepEqual(wire.filter(({ method }) => method === 'POST').map(({ method, url, payload, statusCode }) => (
    { method, url, payload, statusCode }
  )), [{ ...expectedRequest, statusCode: 201 }]);
  assert.deepEqual(restarted.localStore.getOutboxMessage(queued.id), { ...retry, deliveredAt: reconnectedAt, lastError: null });
  assert.deepEqual(restarted.localStore.listPendingOutbox(10, reconnectedAt, ['scheduled_event']), []);
  const { error_message: _message, ...historyItem } = event;
  assert.deepEqual(await readHistory(app), {
    items: [{ ...historyItem, device_id: deviceId, command_id: null }], next_cursor: null,
  });
});

async function readHistory(app: BackendApp): Promise<unknown> {
  const response = await app.inject({ method: 'GET', url: `${devicePath}/feedings?limit=10`, headers: androidHeaders });
  assert.equal(response.statusCode, 200, response.payload);
  return response.json();
}
