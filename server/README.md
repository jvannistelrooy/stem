# Stem server

Receives the reports of Stem soil sensors, keeps them, serves the iPhone app and sends its notifications. It runs on
Cloudflare Workers and keeps its data in Cloudflare.

```
sensor --HTTPS POST /api/stem (own token)--> Worker --> Durable Object (SQLite) <--HTTPS /api/v1 (app key)-- iPhone app
                                                             +--Apple push--> "Monstera needs water"
```

It speaks the same protocol as the Python relay in `../app/relay` (version 1.2), so sensors with firmware 1.0 to 1.9 and
the app work with it unchanged.

## Deploy

You need a Cloudflare account and Node 24 or newer on your computer. In this folder:

```bash
npm ci
cp .env.example .env
openssl rand -hex 32                  # put the result in .env after STEM_APP_KEY=
npx wrangler login                    # opens the browser
npm run deploy                        # prints the address: https://stem-server.<your name>.workers.dev
npm run pair -- https://stem-server.<your name>.workers.dev     # QR code for the app
```

Run `npm run deploy` again after every change to the code or to `.env`. The data stays. To take a setting away, use
`npx wrangler secret delete <name>`.

For your own domain, add it in the Cloudflare dashboard (Workers > stem-server > Settings > Domains) **before** you set
up sensors: a sensor keeps the address it was given.

## Storage

All data is in one [Durable Object](https://developers.cloudflare.com/durable-objects/) with SQLite. D1, Cloudflare's
other SQL database, would work too, but a report has to be checked, stored and turned into alerts as one step, which a
Durable Object can do and D1 only partly.

- **Free plan:** 100,000 requests and 100,000 written rows per day, and 5 GB. Ten sensors use well under 5 % of that. When
  a daily limit is reached the server stops until 00:00 UTC; sensors keep their last 24 hours and send them later.
- **Backup:** Cloudflare can take a Durable Object back to any moment in the
  [past 30 days](https://developers.cloudflare.com/durable-objects/api/storage-api/). For a copy on your own computer, use
  [`cf durable-objects export`](https://developers.cloudflare.com/durable-objects/observability/export-database/) with
  `--worker stem-server --class StemServer --name main`. Neither has been tried for this server yet.

## Develop and test

```bash
npm run dev         # the server on http://localhost:8787, with its own local data
npm run simulate    # a pretend sensor that reports to it
npm run check       # formatter + linter, type checker and all tests
npm run format      # fixes the layout
```

| File                                            | What                                                               |
| ----------------------------------------------- | ------------------------------------------------------------------ |
| `src/worker.ts`                                 | start on Cloudflare, and the work of every 10 minutes              |
| `src/app.ts`                                    | HTTP: access, checking input, JSON for sensors and app             |
| `src/report.ts`                                 | reading a sensor report, and when to alert                         |
| `src/store.ts`                                  | the database                                                       |
| `src/jobs.ts`, `src/push.ts`, `src/firmware.ts` | offline alerts and deleting old data, Apple push, firmware updates |

Most tests use Node's SQLite, so that they are quick. `test/cloudflare.test.ts` runs the whole flow in workerd, the program
that Cloudflare itself runs Workers with.

## API

| Endpoint                                                                    | Used by                                                           |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `POST /api/stem`                                                            | sensors (`X-Device-Token`); the reply can offer a firmware update |
| `GET /api/stem/firmware/{board}/{version}`                                  | sensors, to download it                                           |
| `GET /api/v1/sensors`, `GET/PATCH/DELETE /api/v1/sensors/{id}`              | app (`Authorization: Bearer <app key>`)                           |
| `GET /api/v1/sensors/{id}/history?hours=168`, `.../debug?limit=50`          | app                                                               |
| `POST /api/v1/device-tokens`, `GET /api/v1/device-tokens/{token}`           | app, while setting up a sensor                                    |
| `POST /api/v1/push`, `DELETE /api/v1/push/{token}`                          | app, to get notifications                                         |
| `GET /api/v1/info`                                                          | app                                                               |
| `PUT /api/v1/firmware/{board}/{version}`, `DELETE /api/v1/firmware/{board}` | `npm run firmware`                                                |
| `GET /healthz`                                                              | anyone; says only whether the server works                        |

**A sensor that you set up over USB** instead of with the app needs a token of its own:

```bash
curl -X POST https://<server>/api/v1/device-tokens -H "Authorization: Bearer <app key>" -d '{"label":"kitchen"}'
```

Then in the sensor's console: `set url https://<server>/api/stem` and `set token <token>`. A token that isn't used within
7 days stops working.

## Firmware updates

`npm run firmware -- https://<server> <folder>/xiao_c6-1.9.2.json` sends an update made by the firmware's
`sign_firmware.py`. Sensors get it offered in the reply to their next report. The sensor checks the signature, so this
server can't install anything you didn't sign. `npm run firmware -- https://<server> --withdraw xiao_c6` stops offering it.

## Security

- Everything needs a key, also addresses that don't exist. Only `/healthz` is public.
- Each sensor has its own token, tied to the first sensor that uses it. Removing a sensor in the app revokes it, and so
  does setting the sensor up again. The database only has a hash of each token.
- One app key per household gives access to all sensors. To replace it: change it in `.env`, deploy, and pair the phones
  again.
- The log has no keys, tokens, names or addresses. Cloudflare's own request log is off, because it has full addresses.
- Limits: 16 kB per message (2 MB for firmware), 120 requests per minute per caller, readings are deleted after 400 days.

## Differences from the Python relay

- No shared token for all sensors: it couldn't be revoked for one of them.
- Reports with impossible values are refused with an error instead of stored.
- A resent reading is recognised by the sensor's own clock, also when that clock drifts.
- After the server was down, sensors get time to report before they are called offline.
- The sensor gets its answer before the notification is sent, which saves battery. Failed notifications are tried again
  for about a minute.
- It starts with an empty database. Data from a Python relay is not taken over: set the sensors up again.
