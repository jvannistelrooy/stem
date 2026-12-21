# Stem relay

Receives sensor reports (`POST /api/stem`, unchanged firmware protocol), stores them in SQLite, serves the iOS app
(`/api/v1/...`, `Authorization: Bearer <app key>`), sends Apple push notifications. See ../README.md section 3.

| Endpoint | Used by |
|---|---|
| `POST /api/stem` | sensors (`X-Device-Token`) |
| `GET /api/v1/sensors`, `GET/PATCH/DELETE /api/v1/sensors/{id}`, `GET /api/v1/sensors/{id}/history?hours=168` | app |
| `POST /api/v1/device-tokens`, `GET /api/v1/device-tokens/{token}` | app setup flow |
| `POST/DELETE /api/v1/push` | app (APNs device token) |
| `GET /api/v1/info`, `GET /healthz` | app / monitoring |
