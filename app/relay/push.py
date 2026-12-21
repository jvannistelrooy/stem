"""Minimal APNs sender (token-based auth, HTTP/2). Disabled when APNS_* env vars are missing."""
from __future__ import annotations

import logging
import os
import time
from typing import Iterable, Optional

log = logging.getLogger("stem-relay")


class Push:
    def __init__(self, key_pem: Optional[str] = None, key_id: str = "", team_id: str = "", topic: str = ""):
        self.key_pem, self.key_id, self.team_id, self.topic = key_pem, key_id, team_id, topic
        self._jwt: Optional[str] = None
        self._jwt_at = 0.0

    @classmethod
    def from_env(cls) -> "Push":
        path = os.environ.get("APNS_KEY_PATH")
        if not path or not os.path.exists(path):
            return cls()
        with open(path) as f:
            pem = f.read()
        return cls(pem, os.environ.get("APNS_KEY_ID", ""), os.environ.get("APNS_TEAM_ID", ""),
                   os.environ.get("APNS_TOPIC", ""))

    @property
    def configured(self) -> bool:
        return bool(self.key_pem and self.key_id and self.team_id and self.topic)

    def _token(self) -> str:
        import jwt  # PyJWT[crypto]

        if not self._jwt or time.time() - self._jwt_at > 40 * 60:  # Apple: refresh every 20-60 min
            self._jwt_at = time.time()
            self._jwt = jwt.encode({"iss": self.team_id, "iat": int(self._jwt_at)}, self.key_pem,
                                   algorithm="ES256", headers={"kid": self.key_id})
        return self._jwt

    def send_all(self, tokens: Iterable[tuple[str, bool]], title: str, body: str, data: dict) -> list[str]:
        """Send to every registered phone. Returns tokens APNs reported as dead (to delete)."""
        if not self.configured:
            log.info("push (APNs not configured): %s - %s", title, body)
            return []
        import httpx

        payload = {"aps": {"alert": {"title": title, "body": body}, "sound": "default",
                           "thread-id": data.get("device_id", "stem")}, **data}
        headers = {"authorization": f"bearer {self._token()}", "apns-topic": self.topic,
                   "apns-push-type": "alert", "apns-priority": "10"}
        dead = []
        with httpx.Client(http2=True, timeout=10) as c:
            for tok, sandbox in tokens:
                host = "api.sandbox.push.apple.com" if sandbox else "api.push.apple.com"
                try:
                    r = c.post(f"https://{host}/3/device/{tok}", json=payload, headers=headers)
                except httpx.HTTPError as e:
                    log.warning("APNs error: %s", e)
                    continue
                if r.status_code == 410 or (r.status_code == 400 and "BadDeviceToken" in r.text):
                    dead.append(tok)
                elif r.status_code != 200:
                    log.warning("APNs %s: %s", r.status_code, r.text)
        return dead
