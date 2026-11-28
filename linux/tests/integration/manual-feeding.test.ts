import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { HttpBackendGateway } from '../../src/adapters/backend-http/index.js';
import { SqliteLocalStore } from '../../src/adapters/storage-sqlite/index.js';
import { commandIdSchema, feedingIdSchema, type CommandId, type FeedingId } from '../../src/domain/index.js';
import { bootstrapRuntime, type RunningRuntime } from '../../src/runtime/index.js';
import type { SimulatorScenarioName } from '../../src/simulator/index.js';
import {
  androidHeaders, backendSkipReason, backendUrl, createBackend, deviceId, devicePath, deviceToken, fetchFromBackend,
  type BackendApp, type BackendExchange,
} from '../support/backend.js';

const portionGrams = 10;

test('manual feeding runs from Android REST through the Linux simulator to PostgreSQL history', {
  skip: backendSkipReason(), timeout: 30_000,
}, async (t) => {
  const { app } = await createBackend(t);
  await t.test('successful feeding exposes the original feeding ID and measured grams', async (t) => {
    const { outcome, world, motorStarts } = await executeManualFeeding(t, app, 'normal');
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.errorCode, null);
    assert.ok(outcome.actualGrams !== null && outcome.actualGrams >= portionGrams);
    assert.ok(Math.abs(outcome.actualGrams - world.dispensedThisRunGrams) < 0.2);
    assert.equal(motorStarts, 1);
  });

  await t.test('a motor jam reports failure with the measured partial portion', async (t) => {
    const { outcome, world, motorStarts } = await executeManualFeeding(t, app, 'motor-jam');
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.errorCode, 'MOTOR_ERROR');
    assert.ok(outcome.actualGrams !== null && outcome.actualGrams > 0 && outcome.actualGrams < portionGrams);
    assert.ok(Math.abs(outcome.actualGrams - world.dispensedThisRunGrams) < 0.2);
    assert.equal(motorStarts, 1);
  });

  await t.test('a disconnected sensor reports unknown grams without starting the motor', async (t) => {
    const { outcome, world, motorStarts } = await executeManualFeeding(t, app, 'sensor-disconnect');
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.errorCode, 'WEIGHT_SENSOR_ERROR');
    assert.equal(outcome.actualGrams, null);
    assert.equal(world.bowlGrams, 0);
    assert.equal(motorStarts, 0);
  });

  await t.test('a command that expires in SQLite stays unacknowledged and appears as expired', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 1_000 });
    const command = await issueCommand(app);
    const { runtime, wire, pollOnce } = openSimulator(t, app, 'normal');
    await runtime.deviceStateReporter.reportNow();
    assert.equal(runtime.localStore.getLastHeartbeat()?.clockOffsetMs, 0);
    await pollOnce();
    assert.deepEqual(runtime.localStore.getManualCommand(command.commandId), command);

    const nowExpired = Date.parse(command.expiresAt) + 1;
    t.mock.timers.setTime(nowExpired);
    assert.equal(await runtime.manualFeedingWorker.tick(t.signal), null);
    assert.equal(runtime.localStore.getFeeding(command.feedingId), null);
    assert.deepEqual(runtime.localStore.listPendingOutbox(10, new Date().toISOString()), []);
    await runtime.outboxDeliveryService.tick(t.signal);
    assert.deepEqual(runtime.digitalTwin.gpio.transitions(), []);
    assert.equal(runtime.digitalTwin.world.snapshot().bowlGrams, 0);

    await pollOnce();
    assert.deepEqual(wire.map(({ method, url, statusCode }) => [method, url, statusCode]), [
      ['PUT', `${devicePath}/state`, 200],
      ['GET', `${devicePath}/commands/pending?limit=10`, 200],
      ['GET', `${devicePath}/commands/pending?limit=10`, 200],
    ]);
    assert.deepEqual(JSON.parse(wire.at(-1)?.responsePayload ?? 'null'), {
      items: [], server_time: new Date(nowExpired).toISOString(),
    });
    await assertAndroidFeeding(app, command, {
      status: 'expired', actual_grams: null, started_at: null, finished_at: new Date(nowExpired).toISOString(),
      error_code: null, error_message: null,
    });
  });
});

interface IssuedCommand {
  commandId: CommandId;
  feedingId: FeedingId;
  portionGrams: number;
  createdAt: string;
  expiresAt: string;
}

async function executeManualFeeding(t: TestContext, app: BackendApp, scenario: SimulatorScenarioName) {
  const command = await issueCommand(app);
  const { runtime, wire, pollOnce } = openSimulator(t, app, scenario);
  await runtime.deviceStateReporter.reportNow();
  assert.equal(runtime.localStore.getLastHeartbeat()?.deliveryState, 'delivered');
  await pollOnce();
  assert.deepEqual(runtime.localStore.getManualCommand(command.commandId), command);

  const outcome = await runtime.manualFeedingWorker.tick(t.signal);
  assert.ok(outcome, 'The cached command should execute after the backend accepts ack');
  assert.equal(outcome.feedingId, command.feedingId);
  assert.equal(runtime.localStore.getFeeding(command.feedingId)?.terminalPayload, outcome.terminalPayload);
  assert.equal(runtime.localStore.getOutboxMessage(outcome.outboxId)?.deliveredAt, null);
  await runtime.outboxDeliveryService.tick(t.signal);
  const delivered = runtime.localStore.getOutboxMessage(outcome.outboxId);
  assert.ok(delivered?.deliveredAt, wire.at(-1)?.responsePayload ?? 'No delivery response');
  assert.deepEqual(wire.map(({ method, url, statusCode }) => [method, url, statusCode]), [
    ['PUT', `${devicePath}/state`, 200],
    ['GET', `${devicePath}/commands/pending?limit=10`, 200],
    ['POST', `${devicePath}/commands/${command.commandId}/ack`, 200],
    ['POST', `${devicePath}/feedings/${command.feedingId}/result`, 200],
  ]);
  assert.deepEqual(JSON.parse(wire[2]?.payload ?? 'null'), {
    feeding_id: command.feedingId, status: 'running', started_at: outcome.startedAt,
  });
  assert.equal(wire[3]?.payload, outcome.terminalPayload);

  await assertAndroidFeeding(app, command, {
    status: outcome.status,
    actual_grams: outcome.actualGrams,
    started_at: outcome.startedAt,
    finished_at: outcome.finishedAt,
    error_code: outcome.errorCode,
    error_message: outcome.errorMessage,
  });
  const world = runtime.digitalTwin.world.snapshot();
  assert.equal(world.motorState, 'stopped');
  const motorStarts = runtime.digitalTwin.gpio.transitions().filter(({ line, value }) => line === 'motor_enable' && value).length;
  return { outcome, world, motorStarts };
}

async function issueCommand(app: BackendApp): Promise<IssuedCommand> {
  const commandId = commandIdSchema.parse(randomUUID());
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const response = await app.inject({
    method: 'POST', url: `${devicePath}/feeding-commands`, headers: androidHeaders,
    payload: JSON.stringify({ command_id: commandId, portion_grams: portionGrams, expires_at: expiresAt }),
  });
  assert.equal(response.statusCode, 202, response.payload);
  const issued = response.json<{
    command_id: string; device_id: string; feeding_id: string; portion_grams: number;
    status: string; actual_grams: number | null; created_at: string; expires_at: string;
  }>();
  assert.equal(issued.command_id, commandId);
  assert.equal(issued.device_id, deviceId);
  assert.equal(issued.portion_grams, portionGrams);
  assert.equal(issued.status, 'pending');
  assert.equal(issued.actual_grams, null);
  assert.equal(issued.expires_at, expiresAt);
  return { commandId, feedingId: feedingIdSchema.parse(issued.feeding_id), portionGrams, createdAt: issued.created_at, expiresAt };
}

async function assertAndroidFeeding(app: BackendApp, command: IssuedCommand, terminal: {
  status: 'completed' | 'failed' | 'expired'; actual_grams: number | null;
  started_at: string | null; finished_at: string; error_code: string | null; error_message: string | null;
}): Promise<void> {
  const expected = {
    feeding_id: command.feedingId, device_id: deviceId, command_id: command.commandId,
    schedule_id: null, source: 'manual', portion_grams: command.portionGrams, created_at: command.createdAt, ...terminal,
  };
  const details = await app.inject({
    method: 'GET', url: `${devicePath}/feedings/${command.feedingId}`, headers: androidHeaders,
  });
  assert.equal(details.statusCode, 200, details.payload);
  assert.deepEqual(details.json(), expected);

  const history = await app.inject({ method: 'GET', url: `${devicePath}/feedings?limit=10`, headers: androidHeaders });
  assert.equal(history.statusCode, 200, history.payload);
  const { error_message: _message, ...summary } = expected;
  const { items } = history.json<{ items: Array<typeof summary> }>();
  assert.deepEqual(items.filter((item) => item.feeding_id === command.feedingId), [summary]);
}

function openSimulator(t: TestContext, app: BackendApp, scenario: SimulatorScenarioName) {
  const directory = mkdtempSync(join(tmpdir(), 'smart-cat-feeder-manual-e2e-'));
  const wire: BackendExchange[] = [];
  let endPoll: ((success: boolean) => void) | undefined;
  let device: RunningRuntime | undefined;
  t.after(() => {
    try { device?.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  const runtime = bootstrapRuntime({
    environment: {
      NODE_ENV: 'test', LOG_LEVEL: 'debug', BACKEND_URL: backendUrl, DEVICE_ID: deviceId, DEVICE_TOKEN: deviceToken,
      SQLITE_PATH: join(directory, 'device.sqlite'), SIMULATOR_SCENARIO: scenario, SIMULATOR_AUTO_ADVANCE: 'true',
    },
    dependencies: {
      openStore: (databasePath) => SqliteLocalStore.open({ databasePath }),
      openNetwork: (config, logger) => new HttpBackendGateway({
        ...config, logger, maxAttempts: 1, fetchImplementation: fetchFromBackend(app, (exchange) => wire.push(exchange)),
      }),
    },
    logSink(line) {
      const { event } = JSON.parse(line) as { event: string };
      if (event === 'pending_commands_polled') endPoll?.(true);
      if (event === 'command_poll_failed') endPoll?.(false);
    },
  });
  device = runtime;
  return {
    runtime,
    wire,
    async pollOnce() {
      const stop = new AbortController();
      let succeeded = false;
      endPoll = (success) => {
        succeeded = success;
        stop.abort();
      };
      try {
        await runtime.commandPoller.run(AbortSignal.any([stop.signal, t.signal]));
        assert.ok(succeeded, wire.at(-1)?.responsePayload ?? 'No command polling response');
      } finally {
        endPoll = undefined;
      }
    },
  };
}
