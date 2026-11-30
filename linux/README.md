# Linux feeder simulator

The Linux service uses a simulated motor and weight sensor. Both demonstrations run without
physical hardware. Use Node.js 24, a development backend with PostgreSQL, and the Android app.
The commands below use Bash and assume the backend and simulator run on the same host.

## Prepare the backend and Android access

Use a dedicated demo device and database. If the backend and credentials are already set up,
reuse them instead of provisioning another device. For a fresh local setup, configure
`backend/.env` using [backend/.env.example](../backend/.env.example) and choose a test database
password before starting PostgreSQL. From `backend/`, run:

```bash
npm ci
docker compose up -d --wait postgres
npm run db:migrate
npm run device:provision -- --name 'Simulator demo'
npm run user:provision-owner -- --device-id '<device_id from provisioning>'
HOST=127.0.0.1 npm run dev
```

Replace the placeholder with the UUID returned as `device_id`. The first provisioning command
returns `device_token` (`dvc_...`) for Linux. The second returns `user_token` (`usr_...`) for the
Android owner of the same device. Neither token can substitute for the other. Do not commit
tokens or include them in logs or recordings. See [device provisioning](../docs/device-provisioning.md)
and [Android access](../docs/android-identity.md) for details.

Check `http://127.0.0.1:3000/ready` before starting the simulator. In the Android Connection
screen, enter the backend address, the same device UUID, and the `usr_` owner token. For the
Android Studio emulator on this host, the debug app can use `http://10.0.2.2:3000`. If either
client connects remotely, use a reachable HTTPS origin without an API path. Linux permits plain
HTTP only on loopback outside production.

## Start the simulator

From `linux/`, install, build, and export the demo settings. [.env.example](.env.example) lists
the supported defaults; the Linux launcher does not load a `.env` file automatically.

```bash
npm ci
npm run build

export NODE_ENV=development
export BACKEND_URL=http://127.0.0.1:3000
export DEVICE_ID='<device_id from provisioning>'
export SQLITE_PATH="$PWD/data/demo.sqlite"
export HARDWARE_ADAPTER=simulator
export SIMULATOR_SCENARIO=normal
export SIMULATOR_AUTO_ADVANCE=true
export COMMAND_POLL_INTERVAL_MS=1000
export SCHEDULE_SYNC_INTERVAL_MS=5000
```

Set exactly one credential source. To pass `DEVICE_TOKEN` directly without putting the value
in shell history, enter the provisioned `dvc_` token at the prompt:

```bash
unset DEVICE_TOKEN_FILE
read -r -s -p 'Device token (dvc_...): ' DEVICE_TOKEN
printf '\n'
export DEVICE_TOKEN
```

Alternatively, use a private file outside the repository (permissions `0600`) containing only
the token. Set `DEVICE_TOKEN_FILE` to its path and unset `DEVICE_TOKEN`.

Start the service with `npm start` and wait for `device_state_reported`. In another terminal
from `linux/`, run `npm run simctl -- status` to inspect `world.motorState`, `world.bowlGrams`,
and `world.dispensedThisRunGrams`. The command uses the same `SIMULATOR_SOCKET_PATH` as the
service; on Linux the default is `/tmp/smart-cat-feeder-simulator.sock`.

| Simulator setting | Use |
| --- | --- |
| `HARDWARE_ADAPTER=simulator` | Use the simulator instead of physical hardware. |
| `SIMULATOR_SCENARIO=normal` | Use normal dispensing for both demonstrations. Other presets: `underfeed`, `overfeed`, `motor-jam`, `sensor-timeout`, `sensor-disconnect`. |
| `SIMULATOR_SEED` | Controls reproducible simulated readings and generated IDs. Keep the same settings and SQLite file across a restart. |
| `SIMULATOR_AUTO_ADVANCE=true` | Let motor and sensor waits advance the simulator clock automatically. |

The scheduler uses the host clock and the schedule's IANA time zone. `simctl advance` only
moves the simulator clock; it does not make a schedule due sooner. Use synchronized host clocks.

## Demo 1: manual feeding from Android

1. Refresh the Feeder screen and confirm the device is online. Use a time when no scheduled
   feeding is due.
2. Open the manual feeding action, enter a 10 g portion, and confirm it once. The accepted
   command is queued, not yet completed. Wait for the result and refresh History.
3. Confirm that the simulated motor ran once, the bowl mass increased, and History shows one
   completed manual feeding. The original `feeding_id` from the command is also used for the
   result. `actual_grams` is the measured amount and can differ from the requested 10 g.

## Demo 2: scheduled feeding with a temporary connection loss

1. In the Android Schedules screen, create an active 10 g schedule for a few minutes ahead.
   Select the matching weekday and IANA time zone. Wait for Linux to log
   `schedule_snapshot_synchronized` with the new revision before disconnecting.
2. On this local setup, stop only the backend HTTP process with `Ctrl+C` in its terminal. Leave
   PostgreSQL, its data volume, and the Linux simulator running. Android also cannot refresh
   while this HTTP process is down.
3. At the scheduled time, check that the motor runs once without a backend connection. Note
   `feedingId` and `scheduledFor` in `telemetry.schedule_occurrence_claimed`. After the motor
   stops, `outbox_delivery_retry_scheduled` confirms that the event is waiting for delivery
   in SQLite.
4. To demonstrate restart recovery, stop Linux with `Ctrl+C` after the feeding finishes and
   start it again with `npm start`, using the same `SQLITE_PATH` and settings while still offline.
   Restart within the schedule's lateness window (five minutes by default) to verify that the
   saved occurrence prevents another motor start. Do not remove or replace the SQLite file.
5. Restart the backend HTTP process with `HOST=127.0.0.1 npm run dev` from `backend/`, using the
   same database. Check `/ready`, wait for the next outbox retry, then refresh Android History.

**Expected:** History contains exactly one completed `scheduled` feeding for the observed
`feeding_id`. Its `schedule_id`, measured `actual_grams`, and timestamps come from the offline
feeding: `created_at` is the scheduled instant and `started_at`/`finished_at` describe the
execution. They are not replaced by the reconnect time. Delivery does not run the motor again.

For exact IDs and timestamps, inspect `GET /api/v1/devices/{device_id}/feedings?limit=10` or
`GET /api/v1/devices/{device_id}/feedings/{feeding_id}` with the `usr_` owner token as a Bearer
credential. See the [REST API contract](../docs/api.md).

## Verify locally

Run `npm test` from `linux/`. The tests in `tests/integration/` exercise both scenarios with
the real backend routes, an embedded PostgreSQL database (PGlite), and temporary SQLite files.
Install the backend dev dependencies to run those tests; they do not use the demo database.
