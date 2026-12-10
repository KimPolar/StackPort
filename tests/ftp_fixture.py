"""Loopback FTP/FTPS fixture for ftp-smoke.cjs. Requires pyftpdlib and pyOpenSSL."""

import argparse
import datetime
import ipaddress
import logging
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID
from pyftpdlib.authorizers import DummyAuthorizer
from pyftpdlib.handlers import FTPHandler, ThrottledDTPHandler, TLS_FTPHandler
from pyftpdlib.servers import FTPServer


def write_certificates(root):
    now = datetime.datetime.now(datetime.timezone.utc)

    def certificate(name, key, issuer):
        return (
            x509.CertificateBuilder()
            .subject_name(name)
            .issuer_name(issuer)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(minutes=1))
            .not_valid_after(now + datetime.timedelta(hours=1))
        )

    ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "StackPort FTP fixture CA")])
    ca_key = ec.generate_private_key(ec.SECP256R1())
    ca_identity = x509.SubjectKeyIdentifier.from_public_key(ca_key.public_key())
    ca = (
        certificate(ca_name, ca_key, ca_name)
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(x509.KeyUsage(False, False, False, False, False, True, True, False, False), critical=True)
        .add_extension(ca_identity, critical=False)
        .sign(ca_key, hashes.SHA256())
    )
    leaf_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "StackPort FTP fixture")])
    leaf_key = ec.generate_private_key(ec.SECP256R1())
    leaf = (
        certificate(leaf_name, leaf_key, ca_name)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(x509.AuthorityKeyIdentifier.from_issuer_subject_key_identifier(ca_identity), critical=False)
        .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), critical=False)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .sign(ca_key, hashes.SHA256())
    )
    (root / "ca.pem").write_bytes(ca.public_bytes(Encoding.PEM))
    (root / "server.pem").write_bytes(leaf.public_bytes(Encoding.PEM))
    (root / "server-key.pem").write_bytes(leaf_key.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["ftp", "active", "explicit_tls", "implicit_tls"])
    parser.add_argument("root", type=Path)
    args = parser.parse_args()
    remote = args.root / "remote"
    remote.mkdir()
    folder = remote / "자료"
    folder.mkdir()
    (folder / "다운로드.bin").write_bytes(bytes(range(256)) * 1024)
    (folder / "upload.bin").write_bytes(b"original")
    if args.mode == "ftp":
        (folder / "slow.bin").write_bytes(bytes(range(256)) * 8192)
    logging.getLogger("pyftpdlib").setLevel(logging.CRITICAL)
    authorizer = DummyAuthorizer()
    authorizer.add_user("fixture", "fixture-secret", str(remote), perm="elrw")

    class ThrottledDownload(ThrottledDTPHandler):
        write_limit = 128 * 1024

    class Plain(FTPHandler):
        dtp_handler = ThrottledDownload

        def ftp_MLSD(self, path):
            if args.mode == "active":
                self.respond("502 MLSD unavailable for fixture.")
            else:
                super().ftp_MLSD(path)

    class Secure(TLS_FTPHandler):
        tls_control_required = True
        tls_data_required = True

        def handle(self):
            if args.mode == "implicit_tls":
                self.secure_connection(self.ssl_context)
            super().handle()

    handler = Plain if args.mode in {"ftp", "active"} else Secure
    handler.authorizer = authorizer
    if args.mode == "active":
        handler.encoding = "cp949"
    if handler is Secure:
        write_certificates(args.root)
        handler.certfile = str(args.root / "server.pem")
        handler.keyfile = str(args.root / "server-key.pem")
    if args.mode == "ftp":
        handler.masquerade_address = "192.0.2.10"
    server = FTPServer(("127.0.0.1", 0), handler)
    print(server.socket.getsockname()[1], flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
