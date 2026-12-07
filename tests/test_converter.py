"""The converter only hands a tool what the extension says it is."""
import importlib.util
from pathlib import Path

import pytest

spec = importlib.util.spec_from_file_location("converter_server", Path(__file__).parent.parent / "converter/server.py")
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)

ZIP, OLE = b"PK\x03\x04rest", b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1rest"


@pytest.mark.parametrize("ext,data", [
    ("pdf", b"%PDF-1.7\n"), ("docx", ZIP), ("odp", ZIP), ("doc", OLE), ("doc", br"{\rtf1 x}"),
    ("rtf", br"{\rtf1 x}"), ("xls", OLE), ("txt", b"Hello\nworld"), ("txt", "﻿Grüße".encode()),
])
def test_real_files_pass(ext, data):
    assert server.is_what_it_says(ext, data)


@pytest.mark.parametrize("ext,data", [
    ("pdf", b"%!PS-Adobe-3.0\n(x) run"), ("pdf", b"\n%!PS\n"), ("pdf", ZIP), ("pdf", b""),
    ("docx", b"<html></html>"), ("rtf", b"plain"), ("xls", b"a,b"), ("txt", b"%!PS-Adobe-3.0"),
    ("txt", b"  <html>"), ("txt", b"\xef\xbb\xbf<?xml"), ("txt", b"a\0b"), ("txt", ZIP), ("exe", b"MZ"),
])
def test_disguised_files_are_refused(ext, data):
    assert not server.is_what_it_says(ext, data)


def test_every_extension_has_a_rule():
    assert {e for _, exts in server.OPS.values() for e in exts} == set(server.STARTS) | {"txt"}
