"""Start KIE AI:  python -m server"""
import datetime
import ipaddress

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


def main():
    token = ensure_token()
    https = env("HTTPS", "1") != "0"
    port = int(env("PORT") or (8443 if https else 8000))
    host = env("HOST") or "0.0.0.0"
    ip = lan_ip()
    ssl = {}
    if https:
        certfile, keyfile = ensure_cert(ip)
        ssl = {"ssl_certfile": certfile, "ssl_keyfile": keyfile}
    scheme = "https" if https else "http"
    print("\n  KIE AI is running\n")
    print(f"  On this PC:     {scheme}://localhost:{port}/#token={token}")
    print(f"  On your phone:  {scheme}://{ip}:{port}/#token={token}")
    print("                  (same Wi-Fi; on the security warning tap Advanced -> Proceed)")
    print("\n  Press Ctrl+C to stop.\n")
    uvicorn.run("server.app:app", host=host, port=port, log_level="warning", **ssl)


if __name__ == "__main__":
    main()
