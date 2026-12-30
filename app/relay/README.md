# Stem relay

Receives sensor reports (`POST /api/stem`), stores them in SQLite, serves the iOS app
(`/api/v1/...`, `Authorization: Bearer <app key>`), sends Apple push notifications. See ../README.md section 3.

| Endpoint | Used by |
|---|---|
| `POST /api/stem` | sensors (`X-Device-Token`); the reply may offer a signed firmware update |
| `GET /api/stem/firmware/{board}/{version}` | sensors, to download that update |
| `GET /api/v1/sensors`, `GET/PATCH/DELETE /api/v1/sensors/{id}`, `GET /api/v1/sensors/{id}/history?hours=168` | app |
| `POST /api/v1/device-tokens`, `GET /api/v1/device-tokens/{token}` | app setup flow |
| `POST/DELETE /api/v1/push` | app (APNs device token) |
| `GET /api/v1/info`, `GET /healthz` | app / monitoring |
