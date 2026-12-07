"""Browser crypto (site/crypto.js, run in Node's WebCrypto) ⇄ worker crypto (Python)."""
import json
import os
import subprocess
from pathlib import Path

from app import streamcrypto as sc

ROOT = Path(__file__).resolve().parent.parent


def test_js_to_python_and_back(tmp_path):
    priv = sc.new_worker_key()
    worker = {"kid": "k1", "pub": sc.b64e(sc.public_raw(priv))}
    f = tmp_path / "js.json"
    (tmp_path / "js.json.worker.json").write_text(json.dumps(worker))
    subprocess.run(["node", ROOT / "tests/interop.mjs", "make", f], check=True)
    for size, case in json.loads(f.read_text()).items():
        size = int(size)
        key = sc.b64d(case["key"])
        assert sc.unwrap_key(priv, "k1", f"FILE{size}", case["wrapped"]) == key
        plain = sc.decrypt_stream(key, sc.b64d(case["header"]), [sc.b64d(p) for p in case["parts"]], size)
        assert bytes(plain) == sc.b64d(case["data"])
        assert sc.decrypt_meta(key, case["meta"]) == {"name": "ä.pdf", "size": size, "type": "application/pdf"}
        # a wrapped key replayed against another upload must fail
        try:
            sc.unwrap_key(priv, "k1", "OTHER", case["wrapped"])
            raise AssertionError("replay accepted")
        except Exception as e:
            assert "replay" not in str(e)

    cases = []
    for size in [0, 1, 5, 1048576, 1048577, 2 * 1048576 + 7, 100_000_000 // 37]:
        key, data = os.urandom(32), os.urandom(size)
        prefix, parts = sc.encrypt_stream(key, data)
        cases.append({"key": sc.b64e(key), "header": sc.b64e(prefix), "parts": [sc.b64e(p) for p in parts],
                      "size": size, "data": sc.b64e(data), "padme": sc.padme(size),
                      "meta": sc.encrypt_meta(key, {"name": "x", "size": size, "type": "t"})})
    g = tmp_path / "py.json"
    g.write_text(json.dumps(cases))
    subprocess.run(["node", ROOT / "tests/interop.mjs", "check", g], check=True)
