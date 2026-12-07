"""The promises the interface makes about privacy, checked in a real browser through Caddy:
covered or removed content is really gone, a password applies to every way of saving,
nothing is uploaded without a yes, and nothing a sender chose is trusted.

  python tests/privacy_test.py https://127.0.0.1:8080

Creates one share link, so it counts against the daily limit of the test stack.
"""
import base64
import os
import sys

from playwright.sync_api import sync_playwright

base = sys.argv[1]
problems = []
# AUTH=user:password when the site is behind the invite gate.
AUTH = ({"http_credentials": dict(zip(("username", "password"), os.environ["AUTH"].split(":", 1)))}
        if os.environ.get("AUTH") else {})

# Runs inside the page: the app's own modules (same URL, so the same instances).
HELPERS = """async () => {
  const lib = await import('/vendor/pdf-lib.esm.min.js');
  const b64 = (u) => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
  const picture = async (doc) => {
    const c = document.createElement('canvas'); c.width = 600; c.height = 800;
    const x = c.getContext('2d');
    for (let i = 0; i < 4000; i++) { x.fillStyle = `hsl(${i % 360} 70% 50%)`; x.fillRect((i * 37) % 600, (i * 91) % 800, 9, 9); }
    return doc.embedPng(c.toDataURL('image/png'));
  };
  window.t = {
    // Three pages: page 1 links to page 3, which holds the secret; page 2 is a picture.
    async canary() {
      const d = await lib.PDFDocument.create();
      const font = await d.embedFont(lib.StandardFonts.Helvetica);
      const [a, b, c] = [d.addPage(), d.addPage(), d.addPage()];
      a.drawText('KEEP-ONE', { x: 50, y: 700, font });
      const img = await picture(d);
      b.drawImage(img, { x: 0, y: 0, width: b.getWidth(), height: b.getHeight() });
      c.drawText('CANARY-SECRET', { x: 50, y: 700, font });
      const link = d.context.register(d.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [40, 690, 200, 720], Dest: [c.ref, 'Fit'] }));
      a.node.set(lib.PDFName.of('Annots'), d.context.obj([link]));
      return b64(await d.save());
    },
    async ownerOnly() {
      const d = await lib.PDFDocument.create();
      d.addPage().drawText('restricted', { x: 50, y: 700 });
      d.encrypt({ userPassword: '', ownerPassword: 'owner-secret' });
      return b64(await d.save());
    },
    async locked() {
      const d = await lib.PDFDocument.create();
      d.addPage().drawText('locked', { x: 50, y: 700 });
      d.encrypt({ userPassword: 'open-sesame', ownerPassword: 'o' });
      return b64(await d.save());
    },
    async hostile() {
      const d = await lib.PDFDocument.create();
      d.addPage();
      d.addJavaScript('x', 'app.alert(1)');
      await d.attach(new Uint8Array(2048), 'pay load.exe', { mimeType: 'application/octet-stream' });
      return b64(await d.save());
    },
    // Is `needle` anywhere in the file, including inside compressed streams?
    async holds(bytes, needle, password) {
      const hex = [...needle].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
      const found = (s) => s.includes(needle) || s.toLowerCase().includes(hex);
      const d = await lib.PDFDocument.load(bytes, { password: password ?? '', updateMetadata: false });
      for (const [, obj] of d.context.enumerateIndirectObjects()) {
        if (obj instanceof lib.PDFRawStream) {
          let data; try { data = lib.decodePDFRawStream(obj).decode(); } catch { data = obj.contents; }
          if (found(new TextDecoder('latin1').decode(data))) return true;
        }
        if (found(String(obj))) return true;
      }
      return false;
    },
    async encrypted(bytes) {
      try { await lib.PDFDocument.load(bytes); return false; } catch (e) { return /encrypted/i.test(e.message); }
    },
    // Every way the app turns pages into a PDF file.
    async everyExport(pages) {
      const [{ buildPdf }, c, tools] = await Promise.all([import('/build.js'), import('/compress.js'), import('/tools.js')]);
      return {
        download: await buildPdf(pages),
        'compress to a size': (await c.compressToTarget(pages, 30000)).bytes,
        'compress, no target': (await c.compressToTarget(pages, 0)).bytes,
        'drop EXIF': await c.withoutPictureExif(pages),
        flatten: await tools.flattenPdf(pages),
      };
    },
  };
}"""


def ok(msg):
    print("ok -", msg)


def pdf(name, data):
    return {"name": name, "mimeType": "application/pdf", "buffer": base64.b64decode(data)}


with sync_playwright() as p:
    browser = p.chromium.launch()

    def fresh(**kw):
        ctx = browser.new_context(ignore_https_errors=True, accept_downloads=True, **AUTH, **kw)
        page = ctx.new_page()
        page.on("console", lambda m: m.type == "error" and problems.append(m.text))
        page.on("pageerror", lambda e: problems.append(str(e)))
        page.goto(base + "/")
        page.wait_for_selector("#tiles .tile")
        page.evaluate(HELPERS)
        return page

    a = fresh()
    canary = a.evaluate("t.canary()")
    a.set_input_files("#file", pdf("canary.pdf", canary))
    a.wait_for_selector(".thumb >> nth=2")

    # 0. the check itself finds the secret when it is there
    assert a.evaluate("async () => { const { buildPdf } = await import('/build.js'); const { state } = await import('/core.js');"
                      " return t.holds(await buildPdf(state.pages), 'CANARY-SECRET'); }")
    ok("the search finds the secret in an unredacted export")

    # 1. a page that was deleted (but is linked to) does not travel along
    gone = a.evaluate("""async () => { const { state } = await import('/core.js');
      const out = await t.everyExport(state.pages.slice(0, 2)); const bad = [];
      for (const [how, b] of Object.entries(out)) if (await t.holds(b, 'CANARY-SECRET')) bad.push(how);
      return bad; }""")
    assert gone == [], f"a left-out page survived in: {gone}"
    ok("a left-out page that another page links to is gone from every export")

    # 2. a redacted page leaves nothing behind, on any path
    leaks = a.evaluate("""async () => { const { state } = await import('/core.js');
      state.pages[2].redactions.push({ id: 9001, r: { x: 0, y: 0, w: 1, h: 0.3 } });
      const out = await t.everyExport(state.pages); out['ticked pages'] = await (await import('/build.js')).buildPdf(state.pages.slice(0, 1));
      const bad = [];
      for (const [how, b] of Object.entries(out)) for (const s of ['CANARY-SECRET', 'KEEP-ONE']) if (await t.holds(b, s)) bad.push(how + ':' + s);
      const tools = await import('/tools.js');
      const text = await (await tools.extractText(state.pages)).blob.text();
      if (text.includes('CANARY-SECRET')) bad.push('extract text');
      const pics = await tools.extractImages([state.pages[2]]);
      if (pics.blob || pics.skipped !== 1) bad.push('extract pictures');
      return bad; }""")
    assert leaks == [], f"redacted content survived in: {leaks}"
    ok("redacted content is gone from every export, text and picture extraction")

    # 3. the password applies to every way of saving
    a.click("#rail-protect")
    a.fill("#pwUser", "s3cret!")
    open_ones = a.evaluate("""async () => { const { state } = await import('/core.js'); state.pages[2].redactions = [];
      const out = await t.everyExport(state.pages); const bad = [];
      for (const [how, b] of Object.entries(out)) if (!(await t.encrypted(b))) bad.push(how);
      return bad; }""")
    assert open_ones == [], f"saved without the password: {open_ones}"
    ok("download, both compress modes, EXIF removal and flatten are all encrypted")

    # 3b. the real "Download" button with the EXIF box ticked
    a.click("#rail-clean")
    a.check("#stripExif")
    with a.expect_download(timeout=60_000) as dl:
        a.click("#download")
    data = base64.b64encode(open(dl.value.path(), "rb").read()).decode()
    assert a.evaluate("async (d) => t.encrypted(Uint8Array.from(atob(d), (c) => c.charCodeAt(0)))", data)
    ok("Download with 'drop EXIF' keeps the password")

    # 4. converting keeps the password and the metadata choice
    a.check("#stripMeta")
    a.click("#rail-convert")
    a.click("#convertGo")
    a.wait_for_selector("#toastText:has-text('Text added')", timeout=120_000)
    kept = a.evaluate("async () => { const { state } = await import('/core.js'); return [state.protect.password, state.stripMetadata,"
                      " document.getElementById('pwUser').value]; }")
    assert kept == ["s3cret!", True, "s3cret!"], kept
    ok("after Convert the password and 'remove metadata' still apply")

    # 5. only-restricted files export; a wrong password doesn't disturb open documents
    b = fresh()
    b.set_input_files("#file", pdf("restricted.pdf", b.evaluate("t.ownerOnly()")))
    b.wait_for_selector(".thumb")
    with b.expect_download() as dl:
        b.click("#download")
    assert open(dl.value.path(), "rb").read(5) == b"%PDF-"
    ok("a file that only restricts permissions opens and downloads")
    locked = b.evaluate("t.locked()")
    b.set_input_files("#file", pdf("locked.pdf", locked))
    b.wait_for_selector("#pwDialog[open]")
    b.keyboard.press("Escape")
    b.wait_for_selector("#toastText:has-text('skipped')")
    b.set_input_files("#file", pdf("locked.pdf", locked))
    for attempt in ("no", "still no", "open-sesame"):
        b.wait_for_selector("#pwDialog[open]")
        b.fill("#pwInput", attempt)
        b.click("#pwOk")
        b.wait_for_selector("#pwDialog:not([open])", state="attached")
    b.wait_for_selector(".thumb >> nth=1", timeout=15_000)
    assert b.input_value("#pwInput") == ""
    with b.expect_download() as dl:
        b.click("#download")
    assert open(dl.value.path(), "rb").read(5) == b"%PDF-"
    ok("Escape skips a locked file; the third try opens it; both documents still export")

    # 6. the inspector reports scripts and attachments
    c = fresh()
    c.set_input_files("#file", pdf("hostile.pdf", c.evaluate("t.hostile()")))
    c.wait_for_selector('.badge[data-kind="script"]', timeout=15_000)
    c.wait_for_selector('.badge[data-kind="attach"]')
    assert c.locator('.finding.flag[data-kind="attach"]').count() == 1, "an attached .exe is not flagged"
    ok("JavaScript and an attached program are reported and flagged")

    # 7. an Office file is not uploaded without a yes
    d = fresh()
    sent = []
    d.on("request", lambda r: "/api/" in r.url and sent.append(r.url))
    d.set_input_files("#file", {"name": "letter.docx", "mimeType": "application/octet-stream", "buffer": b"PK\x03\x04x"})
    d.wait_for_selector("#uploadDialog[open]")
    d.keyboard.press("Escape")
    d.wait_for_selector("#toastText:has-text('not uploaded')")
    assert sent == [], sent
    ok("saying no to the Office upload sends nothing")

    # 8. what a sender chose is not trusted
    names = d.evaluate("async () => { const { safePdfName } = await import('/core.js');"
                       " return ['invoice.exe', '../..\\\\x.html', 'a\\u202Efdp.exe', '', '.hidden.pdf', null].map(safePdfName); }")
    assert names == ["invoice.exe.pdf", "x.html.pdf", "afdp.exe.pdf", "document.pdf", "hidden.pdf", "document.pdf"], names
    link = d.evaluate("""async () => { const t_ = await import('/transfer.js');
      const bytes = new TextEncoder().encode('MZ this is a program, not a PDF');
      const s = await t_.createShare(bytes, { name: 'invoice.exe', size: bytes.length, type: 'application/pdf' }, { expires: '1h' });
      return t_.shareLink(location.origin, s.id, s.secret).link; }""")
    e = fresh()
    e.goto(link)
    e.wait_for_selector("#rxName:has-text('invoice.exe.pdf')", timeout=15_000)
    e.click("#rxOpen")
    e.wait_for_selector("#rxError:has-text('not a PDF')", timeout=15_000)
    assert not e.is_visible("#rxSave")
    ok("a shared program gets a .pdf name and is not offered for saving")

    # 9. redaction works with a finger
    f = fresh(has_touch=True, is_mobile=True, viewport={"width": 390, "height": 844})
    f.set_input_files("#file", pdf("canary.pdf", canary))
    f.wait_for_selector("#editor:not([hidden])")
    f.click("#rail-redact")
    f.click("#redact")
    f.wait_for_timeout(800)
    box = f.locator("#preview").bounding_box()
    cdp = f.context.new_cdp_session(f)
    x, y = box["x"] + 30, box["y"] + 30
    cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y}]})
    for i in range(1, 9):
        cdp.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [{"x": x + 20 * i, "y": y + 8 * i}]})
    cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
    f.wait_for_timeout(300)
    n = f.evaluate("async () => (await import('/core.js')).state.pages[0].redactions.length")
    assert n == 1, n
    ok("a redaction box can be drawn by touch")

    browser.close()

assert not problems, problems
print("PRIVACY PASSED")
