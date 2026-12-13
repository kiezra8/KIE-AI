"""Start KIE AI:  python -m server"""
import asyncio
import contextlib
import datetime
import ipaddress
import webbrowser

import uvicorn

from .config import DATA_DIR, ensure_token, env, lan_ip


def ensure_cert(ip: str):
    """Self-signed HTTPS certificate so phones allow microphone access over Wi-Fi."""
    cert, key, marker = DATA_DIR / "cert.pem", DATA_DIR / "key.pem", DATA_DIR / "cert_ip.txt"
    if cert.exists() and key.exists() and marker.exists() and marker.read_text() == ip:
        return str(cert), str(key)
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    pk = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "KIE AI local")])
    now = datetime.datetime.now(datetime.timezone.utc)
    alt = [x509.DNSName("localhost"), x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]
    if ip != "127.0.0.1":
        alt.append(x509.IPAddress(ipaddress.ip_address(ip)))
    c = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(pk.public_key())
         .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(days=1))
         .not_valid_after(now + datetime.timedelta(days=800))
         .add_extension(x509.SubjectAlternativeName(alt), critical=False)
         .sign(pk, hashes.SHA256()))
    cert.write_bytes(c.public_bytes(serialization.Encoding.PEM))
    key.write_bytes(pk.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL,
                                     serialization.NoEncryption()))
    marker.write_text(ip)
    return str(cert), str(key)


class _Server(uvicorn.Server):
    """Two servers share one event loop, so let Ctrl+C stop the whole program instead."""
    def install_signal_handlers(self):  # older uvicorn
        pass

    @contextlib.contextmanager
    def capture_signals(self):  # newer uvicorn
        yield


async def _serve(servers, open_url):
    async def opener():
        while not all(s.started for s in servers):
            await asyncio.sleep(0.2)
        if open_url:
            webbrowser.open(open_url)
    await asyncio.gather(*(s.serve() for s in servers), opener())


def main():
    token = ensure_token()
    https = env("HTTPS", "1") != "0"
    port = int(env("PORT") or (8443 if https else 8000))
    local_port = int(env("LOCAL_PORT") or 8000)
    host = env("HOST") or "0.0.0.0"
    ip = lan_ip()

    from .app import app
    servers = []
    if https:
        certfile, keyfile = ensure_cert(ip)
        servers.append(_Server(uvicorn.Config(app, host=host, port=port, log_level="warning",
                                              ssl_certfile=certfile, ssl_keyfile=keyfile)))
        # Plain http, reachable ONLY from this PC. Browsers treat localhost as secure, so the app
        # can be installed, use the mic and work offline here with no certificate warning.
        if local_port != port:
            servers.append(_Server(uvicorn.Config(app, host="127.0.0.1", port=local_port, log_level="warning")))
        pc_url = f"http://localhost:{local_port}/#token={token}"
        phone_url = f"https://{ip}:{port}/#token={token}"
    else:
        servers.append(_Server(uvicorn.Config(app, host=host, port=port, log_level="warning")))
        pc_url = f"http://localhost:{port}/#token={token}"
        phone_url = f"http://{ip}:{port}/#token={token}  (no HTTPS: phone microphone won't work)"

    print("\n  KIE AI is running\n")
    print(f"  On this PC:     {pc_url}")
    print("                  (opens automatically; install it from the address bar's install icon)")
    print(f"  On your phone:  {phone_url}")
    print("                  (same Wi-Fi; on the security warning tap Advanced -> Proceed)")
    print("\n  Close this window or press Ctrl+C to stop.\n")
    try:
        asyncio.run(_serve(servers, pc_url if env("OPEN_BROWSER", "1") != "0" else None))
    except KeyboardInterrupt:
        print("  Stopped.")


if __name__ == "__main__":
    main()
