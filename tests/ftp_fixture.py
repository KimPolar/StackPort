"""Loopback FTP/FTPS fixture for ftp-smoke.cjs. Requires pyftpdlib and pyOpenSSL."""

import argparse
import datetime
import ipaddress
import json
import logging
import random
import select
import socket
from socketserver import StreamRequestHandler, ThreadingTCPServer
from pathlib import Path
from threading import Thread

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


def start_proxy(root, auth):
    class Handler(StreamRequestHandler):
        def handle(self):
            self.connection.settimeout(5)
            header = self.rfile.read(2)
            if len(header) != 2 or header[0] != 5:
                return
            methods = self.rfile.read(header[1])
            method = 2 if auth == "authenticated" else 0
            if method not in methods:
                self.wfile.write(b"\x05\xff")
                return
            self.wfile.write(bytes((5, method)))
            if method == 2:
                version, length = self.rfile.read(2)
                username = self.rfile.read(length)
                length = self.rfile.read(1)[0]
                password = self.rfile.read(length)
                authorized = version == 1 and username == b"proxy-fixture" and password == b"proxy-fixture-secret"
                self.wfile.write(bytes((1, 0 if authorized else 1)))
                if not authorized:
                    return

            # Keep this fixture loopback-only. It exists to assert which FTP sockets were proxied.
            request = self.rfile.read(10)
            if len(request) != 10 or request[:8] != b"\x05\x01\x00\x01\x7f\x00\x00\x01":
                self.wfile.write(b"\x05\x02\x00\x01\x00\x00\x00\x00\x00\x00")
                return
            port = int.from_bytes(request[8:], "big")
            with socket.create_connection(("127.0.0.1", port), timeout=5) as target:
                self.wfile.write(b"\x05\x00\x00\x01\x7f\x00\x00\x01\x00\x00")
                with (root / "proxy-ports.txt").open("a", encoding="ascii") as log:
                    log.write(f"{port}\n")
                peers = {self.connection: target, target: self.connection}
                while peers:
                    readable, _, _ = select.select(list(peers), [], [], 10)
                    if not readable:
                        break
                    for sender in readable:
                        receiver = peers[sender]
                        data = sender.recv(64 * 1024)
                        if data:
                            receiver.sendall(data)
                        else:
                            del peers[sender]
                            receiver.shutdown(socket.SHUT_WR)

    server = ThreadingTCPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    Thread(target=server.serve_forever, daemon=True).start()
    return server


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["ftp", "active", "explicit_tls", "implicit_tls", "queue", "queue_tls", "resume_tls"])
    parser.add_argument("root", type=Path)
    parser.add_argument("--proxy", choices=["anonymous", "authenticated"])
    args = parser.parse_args()
    remote = args.root / "remote"
    remote.mkdir()
    folder = remote / "자료"
    folder.mkdir()
    (folder / "다운로드.bin").write_bytes(bytes(range(256)) * 1024)
    (folder / "upload.bin").write_bytes(b"original")
    if args.mode == "ftp":
        (folder / "slow.bin").write_bytes(bytes(range(256)) * 8192)
    if args.mode in {"queue", "queue_tls"}:
        (folder / "01-slow.bin").write_bytes(bytes(range(256)) * 2048)
        (folder / "01-before.bin").write_bytes(b"completed before reconnect")
        (folder / "02-disconnect.bin").write_bytes(b"completed after reconnect")
        (folder / "03-after.bin").write_bytes(b"pending during reconnect")
        (folder / "04-collision.bin").write_bytes(b"source for retry")
    if args.mode == "resume_tls":
        for name in ["resume.bin", "resume-time.bin", "resume-overlap.bin", "resume-local.bin", "resume-unsupported.bin", "resume-close.bin"]:
            (folder / name).write_bytes(random.Random(name).randbytes(640 * 1024))
    logging.getLogger("pyftpdlib").setLevel(logging.CRITICAL)
    authorizer = DummyAuthorizer()
    authorizer.add_user("fixture", "fixture-secret", str(remote), perm="elrwmdf")

    class ThrottledDownload(ThrottledDTPHandler):
        write_limit = 128 * 1024

    class QueueFaults:
        drop_transfer_receipt = False

        def ftp_CWD(self, path):
            if Path(path) == folder and (args.root / "deny-folder").exists():
                self.respond("550 Fixture temporarily denies the old folder.")
            else:
                super().ftp_CWD(path)

        def ftp_RETR(self, file):
            name = Path(file).name
            if args.mode == "resume_tls" and name.startswith("resume"):
                with (args.root / "download-offsets.txt").open("a", encoding="ascii") as log:
                    log.write(f"{name}:{self._restart_position}\n")
                cut = args.root / f"{name}.interrupted"
                if not cut.exists():
                    cut.touch()
                    self.drop_transfer_receipt = True
                    with open(file, "rb") as source:
                        self.push_dtp_data(source.read(256 * 1024), cmd="RETR")
                    return
            interruption = args.root / "download-interrupted"
            if name == "02-disconnect.bin" and not interruption.exists():
                interruption.touch()
                self.respond("421 Fixture closes the control connection.")
                self.close_when_done()
                return
            super().ftp_RETR(file)

        def ftp_REST(self, line):
            if (args.root / "deny-rest").exists():
                self.respond("502 Restart unavailable for fixture.")
                return
            super().ftp_REST(line)

        def ftp_STOU(self, line):
            self.drop_transfer_receipt = Path(line).name == "02-upload-unknown.bin"
            super().ftp_STOU(line)

        def respond(self, reply, *params, **options):
            if self.drop_transfer_receipt and reply.startswith("226 "):
                self.drop_transfer_receipt = False
                self.close_when_done()
                return
            super().respond(reply, *params, **options)

    class Plain(QueueFaults, FTPHandler):
        dtp_handler = ThrottledDownload

        def ftp_MLSD(self, path):
            if args.mode == "active":
                self.respond("502 MLSD unavailable for fixture.")
            else:
                super().ftp_MLSD(path)

        def ftp_MLST(self, path):
            if args.mode == "active":
                self.respond("502 MLST unavailable for fixture.")
            else:
                super().ftp_MLST(path)

    class Secure(QueueFaults, TLS_FTPHandler):
        tls_control_required = True
        tls_data_required = True

        def handle(self):
            if args.mode == "implicit_tls":
                self.secure_connection(self.ssl_context)
            super().handle()

    handler = Plain if args.mode in {"ftp", "active", "queue"} else Secure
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
    proxy = start_proxy(args.root, args.proxy) if args.proxy else None
    print(json.dumps({"port": server.socket.getsockname()[1], "proxy": proxy.server_address[1] if proxy else None}), flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
