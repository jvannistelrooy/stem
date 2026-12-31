# Stem server

Receives the reports of Stem soil sensors, keeps them, serves the iPhone app and sends its notifications. It is one
Node process with one SQLite file. No build step, no separate database.

```
sensor --HTTPS POST /api/stem (own token)--> server (SQLite) <--HTTPS /api/v1 (app key)-- iPhone app
                                               +--Apple push--> "Monstera needs water"
```

It speaks the same protocol as the Python relay in `../app/relay` (version 1.2), so sensors with firmware 1.0 to 1.9 and
the app work with it unchanged. Differences are listed at the end.

## Run it

You need **one place that is always on, with a disk that survives restarts**. Sensors and the app only accept HTTPS.

**A. Your own machine or VPS with a domain name.** Needs Docker, and ports 80 and 443 open.

```bash
cp .env.example .env        # fill in STEM_PUBLIC_URL=https://<your domain>
docker compose up -d        # Caddy gets the certificate by itself
docker compose exec server npm run pair    # QR code for the app
```

**B. A hosting platform that runs a Dockerfile** (Fly.io, Railway, Render and similar). The platform handles HTTPS.

1. Point it at the `server` folder; it finds the `Dockerfile`. The server listens on `PORT` (8080 when not set).
2. Attach a persistent volume at `/data`. Without one, every deploy erases all readings and tokens.
3. Set `STEM_PUBLIC_URL` to the https address the platform gives you. Health check: `/healthz`.
4. Run exactly one instance, and don't let it sleep: SQLite is one file, and the offline alert needs a running server.
5. Pair: run `npm run pair` in the platform's shell.

Platforms without a lasting disk or process (Vercel, Netlify, Cloudflare Workers) don't fit.

**C. At home without a domain name** (Raspberry Pi, NAS). Needs Node 24 or newer. The server makes its own certificate;
the pairing code tells the app to trust it, and the app gives it to each sensor.

```bash
npm ci --omit=dev
cp .env.example .env        # STEM_PUBLIC_URL=https://<fixed ip>:8443 and STEM_TLS=own
npm start
npm run pair                # in a second terminal
```

Give the machine a fixed address in your router: with another address you have to set up the app and all sensors again.

All settings are in [`.env.example`](.env.example). The server checks them at the start and stops with a message when
something is wrong.

## Develop and test

```bash
npm ci
npm run check       # formatter + linter, type checker and all tests
npm run format      # fixes the layout
npm run simulate -- --server http://localhost:8080 --key <app key>    # a pretend sensor
```

| File                                           | What                                                   |
| ---------------------------------------------- | ------------------------------------------------------ |
| `src/app.ts`                                   | HTTP: access, checking input, JSON for sensors and app |
| `src/report.ts`                                | reading a sensor report, and when to alert             |
| `src/store.ts`                                 | the database                                           |
| `src/jobs.ts`                                  | offline alerts, deleting old data, backups             |
| `src/push.ts`, `src/firmware.ts`, `src/tls.ts` | Apple push, firmware updates, own certificate          |
| `src/main.ts`, `src/container.ts`              | start, and start inside Docker                         |

## API

| Endpoint                                                           | Used by                                                           |
| ------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `POST /api/stem`                                                   | sensors (`X-Device-Token`); the reply can offer a firmware update |
| `GET /api/stem/firmware/{board}/{version}`                         | sensors, to download it                                           |
| `GET /api/v1/sensors`, `GET/PATCH/DELETE /api/v1/sensors/{id}`     | app (`Authorization: Bearer <app key>`)                           |
| `GET /api/v1/sensors/{id}/history?hours=168`, `.../debug?limit=50` | app                                                               |
| `POST /api/v1/device-tokens`, `GET /api/v1/device-tokens/{token}`  | app, while setting up a sensor                                    |
| `POST /api/v1/push`, `DELETE /api/v1/push/{token}`                 | app, to get notifications                                         |
| `GET /api/v1/info`                                                 | app                                                               |
| `GET /healthz`                                                     | anyone; says only whether the server works                        |

**A sensor that you set up over USB** instead of with the app needs a token of its own:

```bash
curl -X POST https://<server>/api/v1/device-tokens -H "Authorization: Bearer <app key>" \
     -H "Content-Type: application/json" -d '{"label":"kitchen"}'
```

Then in the sensor's console: `set url https://<server>/api/stem` and `set token <token>`. A token that isn't used within
7 days stops working.

## Firmware updates

Put the `.bin` and `.json` made by the firmware's `sign_firmware.py` in `<data>/firmware`. Sensors get the update offered
in the reply to their next report. The sensor checks the signature, so this server can't install anything you didn't sign.

## Backups

Every day the server writes a complete copy to `<data>/backups` and keeps the last 7. They are on the same disk, so copy
that folder somewhere else now and then, together with `app_key`, `tls_cert.pem` and `tls_key.pem` if they exist.

To restore: stop the server, delete `server.db-wal` and `server.db-shm`, copy the backup over `server.db`, start.

## Security

- Every route needs a key unless it is marked public in the code; only `/healthz` is.
- Each sensor has its own token, tied to the first sensor that uses it. Removing a sensor in the app revokes it, and so
  does setting the sensor up again. The database only has a hash of each token.
- One app key per household gives access to all sensors. To replace it: change `STEM_APP_KEY`, or delete `<data>/app_key`,
  restart, and pair the phones again.
- The log has no keys, tokens, names or addresses. The pairing code is only shown by `npm run pair`.
- In Docker the server doesn't run as root.
- Limits: 16 kB per message, 120 requests per minute per caller, readings are deleted after 400 days.

## Differences from the Python relay

- No `STEM_SHARED_TOKEN`: one token for all sensors can't be revoked for one of them.
- The pairing link is no longer printed in the log.
- Reports with impossible values are refused with an error instead of stored.
- A resent reading is recognised by the sensor's own clock, also when that clock drifts.
- After the server was down, sensors get time to report before they are called offline.
- The sensor gets its answer before the notification is sent, which saves battery. Failed notifications are tried again
  for about a minute; they are lost when the server stops in that time.
- It starts with an empty database. Data from a Python relay is not taken over: set the sensors up again.
