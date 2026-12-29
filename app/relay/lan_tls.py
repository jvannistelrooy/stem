"""HTTPS for a relay on a home network, without a domain name.

The relay makes its own certificate once (DATA_DIR/lan_cert.pem) for the address in STEM_PUBLIC_URL. Nobody has to
accept a browser warning: the pairing QR code carries the certificate's fingerprint for the app, and the app hands
the certificate to each sensor during setup. Both then trust this certificate and no other.
"""
from __future__ import annotations

import datetime
import hashlib
import ipaddress
import os
from pathlib import Path
from typing import Optional
from urllib.parse import urlparse

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec


def _san(host: str) -> x509.GeneralName:
    try:
        return x509.IPAddress(ipaddress.ip_address(host))
    except ValueError:
        return x509.DNSName(host)


def port(public_url: str) -> int:
    return urlparse(public_url).port or 443


def ensure(data_dir: Path, public_url: str) -> tuple[Path, Path]:
    u = urlparse(public_url)
    if u.scheme != "https" or not u.hostname or u.hostname == "localhost":
        raise SystemExit("Set STEM_PUBLIC_URL to the address sensors and phones use, e.g. https://192.168.1.10:8443")
    cert_file, key_file = data_dir / "lan_cert.pem", data_dir / "lan_key.pem"
    if cert_file.exists() and key_file.exists():
        names = x509.load_pem_x509_certificate(cert_file.read_bytes()).extensions.get_extension_for_class(
            x509.SubjectAlternativeName).value
        if _san(u.hostname) not in list(names):
            raise SystemExit(f"{cert_file} was made for another address than {u.hostname}. Go back to the old address, or "
                             "delete lan_cert.pem and lan_key.pem; then pair the app and set up every sensor again.")
        return cert_file, key_file
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "Stem relay")])
    start = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=1)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(start)
            .not_valid_after(start + datetime.timedelta(days=20 * 365))
            .add_extension(x509.SubjectAlternativeName([_san(u.hostname)]), critical=False)
            .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
            .sign(key, hashes.SHA256()))
    data_dir.mkdir(parents=True, exist_ok=True)
    with os.fdopen(os.open(key_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as f:
        f.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                  serialization.NoEncryption()))
    cert_file.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    return cert_file, key_file


def current(data_dir: Path) -> Optional[str]:
    """Our own certificate if this relay serves HTTPS with it, else None (Caddy with a public certificate)."""
    f = data_dir / "lan_cert.pem"
    return f.read_text() if os.environ.get("STEM_LAN_TLS") == "1" and f.exists() else None


def fingerprint(pem: str) -> str:
    return hashlib.sha256(x509.load_pem_x509_certificate(pem.encode()).public_bytes(serialization.Encoding.DER)).hexdigest()
