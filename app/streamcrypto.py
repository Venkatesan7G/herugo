"""The worker's half of the encryption format. The browser's half is site/crypto.js;
the two must agree byte for byte (tests/test_interop.py checks that).

Format "spdf1"
  file key K        32 random bytes (jobs) or HKDF of the link secret (shares)
  stream            plaintext padded with zeros to padme(size), cut into 1 MiB chunks
  chunk i           AES-256-GCM(K, nonce = prefix(8) || uint32_be(i), aad = [1 if last else 0])
  meta              AES-256-GCM(K, random 12-byte iv, aad = "spdf1-meta"), stored as iv || ct
  wrapped key       ECDH P-256 (browser's one-time key × worker key) → HKDF-SHA256
                    (info "spdf1-wrap:" + kid) → AES-256-GCM(iv, K, aad "spdf1-job:" + file id)

The counter in the nonce stops parts being reordered; the "last" flag stops the
stream being cut short; binding the wrapped key to the file id stops it being
replayed against a different upload.
"""
import base64
import json
import os
import struct

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

CHUNK = 1024 * 1024
META_AAD = b"spdf1-meta"


def b64d(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def b64e(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def padme(n: int) -> int:
    """Padmé padding: hides the exact size, costs at most ~12% (less for big files)."""
    if n < 2:
        return max(n, 1)
    e = n.bit_length() - 1
    s = e.bit_length()
    mask = (1 << (e - s)) - 1
    return (n + mask) & ~mask


def _nonce(prefix: bytes, i: int) -> bytes:
    return prefix + struct.pack(">I", i)


def encrypt_stream(key: bytes, data: bytes) -> tuple[bytes, list[bytes]]:
    prefix = os.urandom(8)
    padded = data + bytes(padme(len(data)) - len(data))
    aes = AESGCM(key)
    count = max(1, -(-len(padded) // CHUNK))
    parts = []
    for i in range(count):
        chunk = padded[i * CHUNK:(i + 1) * CHUNK]
        parts.append(aes.encrypt(_nonce(prefix, i), chunk, bytes([1 if i == count - 1 else 0])))
    return prefix, parts


def decrypt_stream(key: bytes, prefix: bytes, parts: list[bytes], size: int) -> bytearray:
    aes = AESGCM(key)
    out = bytearray()
    for i, part in enumerate(parts):
        out += aes.decrypt(_nonce(prefix, i), part, bytes([1 if i == len(parts) - 1 else 0]))
    if size > len(out):
        raise ValueError("stream shorter than its stated size")
    del out[size:]
    return out


def encrypt_meta(key: bytes, meta: dict) -> str:
    iv = os.urandom(12)
    return b64e(iv + AESGCM(key).encrypt(iv, json.dumps(meta).encode(), META_AAD))


def decrypt_meta(key: bytes, blob: str) -> dict:
    raw = b64d(blob)
    return json.loads(AESGCM(key).decrypt(raw[:12], raw[12:], META_AAD))


# ---- the worker's key pair ------------------------------------------------------
def new_worker_key() -> ec.EllipticCurvePrivateKey:
    return ec.generate_private_key(ec.SECP256R1())


def public_raw(priv: ec.EllipticCurvePrivateKey) -> bytes:
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    return priv.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)


def unwrap_key(priv: ec.EllipticCurvePrivateKey, kid: str, file_id: str, wrapped: dict) -> bytes:
    epk = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), b64d(wrapped["epk"]))
    shared = priv.exchange(ec.ECDH(), epk)
    kek = HKDF(algorithm=hashes.SHA256(), length=32, salt=None,
               info=b"spdf1-wrap:" + kid.encode()).derive(shared)
    key = AESGCM(kek).decrypt(b64d(wrapped["iv"]), b64d(wrapped["ct"]), b"spdf1-job:" + file_id.encode())
    if len(key) != 32:
        raise ValueError("wrapped key has the wrong length")
    return key
