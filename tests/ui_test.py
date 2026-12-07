"""Browser test through Caddy (real CSP, Trusted Types, hash-pinned scripts):
convert, reorder, sign, share → receive → manage → delete, tampered files refused.
Run by tests/run_e2e.sh with UI=1."""
import os
import re
import sys

from playwright.sync_api import sync_playwright

base, scan = sys.argv[1], sys.argv[2]
problems = []
# AUTH=user:password when the site is behind the invite gate.
AUTH = ({"http_credentials": dict(zip(("username", "password"), os.environ["AUTH"].split(":", 1)))}
        if os.environ.get("AUTH") else {})

with sync_playwright() as p:
    browser = p.chromium.launch()
    ctx = browser.new_context(ignore_https_errors=True, **AUTH, accept_downloads=True)
    ctx.grant_permissions(["clipboard-read", "clipboard-write"])

    def watch(page, who):
        page.on("console", lambda m: m.type in ("error", "warning") and problems.append(f"{who} {m.type}: {m.text}"))
        page.on("pageerror", lambda e: problems.append(f"{who} pageerror: {e}"))

    a = ctx.new_page(); watch(a, "sender")
    a.goto(base + "/")
    a.set_input_files("#file", scan)
    a.wait_for_selector("#editor:not([hidden])")
    a.screenshot(path="/tmp/ui-1-editor.png")

    # Inspect is badges + dialog now, not a tool in the rail
    assert a.locator("#rail-inspect").count() == 0
    a.wait_for_selector(".badge[data-kind]")
    a.locator(".badge[data-kind]").first.click()
    a.wait_for_selector("#inspectDialog[open] .finding")
    a.screenshot(path="/tmp/ui-0-inspect.png")
    a.click("#inspectClose")
    # dropdowns follow the theme, so their lists aren't white-on-white in dark mode
    a.select_option("#theme", "dark")
    assert a.evaluate("getComputedStyle(document.documentElement).colorScheme") == "dark"
    a.select_option("#theme", "light")
    print("ok - badges open the inspect dialog; dark theme sets color-scheme")

    # Account is a placeholder that says so; the legal pages load under the same CSP
    a.click("#accountBtn")
    a.wait_for_selector("#accountDialog[open]")
    a.click("#accountOk")
    for page_name in ("imprint.html", "privacy.html"):
        lp = ctx.new_page(); watch(lp, page_name)
        lp.goto(base + "/" + page_name)
        assert lp.locator("h1").count() == 1 and lp.evaluate("getComputedStyle(document.querySelector('.doc')).maxWidth") == "760px"
        lp.close()
    print("ok - account placeholder dialog; imprint and privacy pages styled, no CSP errors")

    # Convert → searchable PDF (the converter behind the worker)
    a.click("#rail-convert")
    a.click("#convertGo")
    a.wait_for_selector("#toastText:has-text('Text added')", timeout=120_000)
    a.click("#rail-export")
    with a.expect_download() as dl:
        a.click("#toText")
    text = open(dl.value.path(), encoding="utf-8").read()
    assert "Invoice number 4711" in text, text[:200]
    print("ok - Convert → searchable PDF: text layer present")

    # Convert → Word downloads a real .docx; then open that .docx again (Office → PDF)
    a.click("#rail-convert")
    a.check("input[name=convertOp][value=to-word]")
    with a.expect_download(timeout=180_000) as dl:
        a.click("#convertGo")
    docx = dl.value.path()
    assert open(docx, "rb").read(2) == b"PK" and dl.value.suggested_filename.endswith(".docx"), dl.value.suggested_filename
    print("ok - Convert → Word:", dl.value.suggested_filename)
    import shutil; shutil.copy(docx, "/tmp/roundtrip.docx")
    a.set_input_files("#file", "/tmp/roundtrip.docx")
    a.click("#uploadOk")                           # nothing is uploaded without a yes
    a.wait_for_selector(".thumb >> nth=1", timeout=180_000)
    print("ok - a .docx opened in the editor (converted to PDF on the server)")

    # Scripts are pinned: every module preloaded with its hash
    pinned = a.evaluate("document.querySelectorAll('link[rel=modulepreload][integrity]').length")
    assert pinned >= 10, pinned
    print(f"ok - {pinned} modules pinned by integrity; pdf.js worker started after its hash check")

    # Drag the first page thumbnail below the second (our reorder.js, not SortableJS)
    names = lambda: a.eval_on_selector_all("#thumbList .thumb .label span:nth-child(2)", "els => els.map(e => e.textContent)")
    before = names()
    t0, t1 = a.locator("#thumbList .thumb").nth(0).bounding_box(), a.locator("#thumbList .thumb").nth(1).bounding_box()
    a.mouse.move(t0["x"] + t0["width"] / 2, t0["y"] + t0["height"] / 2)
    a.mouse.down()
    for i in range(1, 11):
        a.mouse.move(t0["x"] + t0["width"] / 2, t0["y"] + t0["height"] / 2 + (t1["y"] + t1["height"] * 0.8 - t0["y"] - t0["height"] / 2) * i / 10)
    a.mouse.up()
    after = names()
    assert after == [before[1], before[0]] + before[2:], (before, after)
    print("ok - pages reordered by dragging:", after)

    # Draw a signature (our draw.js, not signature_pad)
    a.click("#rail-sign")
    a.click("#drawSig")
    box = a.locator("#sigCanvas").bounding_box()
    a.mouse.move(box["x"] + 30, box["y"] + 120); a.mouse.down()
    for i in range(30):
        a.mouse.move(box["x"] + 30 + i * 12, box["y"] + 120 - 40 * ((i % 6) / 5))
    a.mouse.up()
    a.click("#sigOk")
    a.wait_for_selector("#sigList .sigCard img")
    print("ok - signature drawn and added")

    # Share with a passphrase and split key
    a.click("#rail-share")
    a.select_option("#shareMax", "3")
    a.select_option("#shareExpiry", "7d")
    assert a.locator("#shareExpiry option[value='30d']").count() == 0
    a.fill("#sharePass", "tree house")
    a.check("#shareSplit")
    a.click("#shareGo")
    a.wait_for_selector("#shareResult:not([hidden])", timeout=30_000)
    link, key = a.input_value("#shareLink"), a.input_value("#shareKey")
    assert "#s=" in link and "." not in link.split("#s=")[1] and len(key) == 43, (link, key)
    a.screenshot(path="/tmp/ui-2-shared.png")
    a.wait_for_selector("#sealed.done")
    a.wait_for_selector("#savedList .savedItem")
    assert "days left" in a.text_content("#savedList")
    manage = a.input_value("#shareManage")
    assert "#m=" in manage, manage
    print("ok - encrypted link created (link and key separate), kept in this browser:", a.text_content("#savedList .savedMain"))

    b = ctx.new_page(); watch(b, "receiver")
    b.goto(link)
    b.wait_for_selector("#rxOpen:not([hidden])")
    assert b.is_visible("#rxKeyRow") and b.is_visible("#rxPass")
    b.fill("#rxKey", key); b.fill("#rxPass", "wrong")
    b.click("#rxOpen")
    b.wait_for_selector("#rxError:not([hidden])")
    print("ok - wrong passphrase:", b.text_content("#rxError"))
    b.fill("#rxPass", "tree house")
    b.click("#rxOpen")
    b.wait_for_selector("#rxName:has-text('.pdf')")
    print("ok - unlocked:", b.text_content("#rxName"))
    b.click("#rxOpen")
    b.wait_for_selector("#rxDone:not([hidden])", timeout=30_000)
    assert "#" not in b.url, "key should leave the address bar"
    b.screenshot(path="/tmp/ui-3-received.png")
    with b.expect_download() as dl:
        b.click("#rxSave")
    assert open(dl.value.path(), "rb").read(5) == b"%PDF-"
    b.click("#rxEdit")
    b.wait_for_selector("#editor:not([hidden])")
    print("ok - received, saved, opened in editor; key removed from URL:", b.url)

    # The sender's manage link: status, then delete from there
    m = ctx.new_page(); watch(m, "manage")
    m.goto(manage)
    m.wait_for_selector("#mgFacts:has-text('Downloaded 1 of 3')")
    assert "#" not in m.url, "manage token should leave the address bar"
    print("ok - manage page:", m.text_content("#mgName"), "|", m.text_content("#mgFacts"))
    m.screenshot(path="/tmp/ui-4-manage.png")
    m.click("#mgDelete")
    m.wait_for_selector("#mgFacts:has-text('Deleted at')")
    c = ctx.new_page(); watch(c, "late")
    c.goto(link)
    c.wait_for_selector("#rxError:not([hidden])")
    print("ok - after delete:", c.text_content("#rxError"))

    # A file changed after the build is refused (checked in a separate, unwatched page)
    assert a.locator("#tiles .tile").count() > 0, "control: an unchanged app builds its tiles"
    for target, what in [("**/core.js", "a module"), ("**/pdf.worker.mjs", "the pdf.js worker")]:
        t = browser.new_context(ignore_https_errors=True, **AUTH).new_page()
        errors = []
        t.on("pageerror", lambda e: errors.append(str(e)))
        t.on("console", lambda msg: msg.type == "error" and errors.append(msg.text))
        def tamper(route):
            r = route.fetch()
            route.fulfill(response=r, body=r.body() + b"\n// changed")
        t.route(target, tamper)
        t.goto(base + "/")
        t.wait_for_timeout(1500)
        if what == "a module":
            assert t.locator("#tiles .tile").count() == 0, "the app ran with a changed module"
        else:
            t.set_input_files("#file", scan)
            t.wait_for_timeout(2500)
            assert t.locator(".thumb").count() == 0, "a PDF opened with a changed worker"
            errors.append(t.text_content("#toastText") or "")
            assert "doesn't match" in errors[-1], errors[-1]
            errors.reverse()
        assert errors, f"no error for a changed {what}"
        print(f"ok - changed {what} refused:", errors[0][:110])
        t.context.close()

    # Three layouts: laptop, tablet, phone — home and editor
    for label, vp in [("laptop", (1440, 900)), ("tablet", (820, 1180)), ("phone", (390, 844))]:
        m = browser.new_page(viewport={"width": vp[0], "height": vp[1]}, ignore_https_errors=True, **AUTH)
        watch(m, label)
        m.goto(base + "/"); m.screenshot(path=f"/tmp/ui-home-{label}.png")
        m.set_input_files("#file", scan)
        m.wait_for_selector("#editor:not([hidden])"); m.wait_for_timeout(600)
        m.click("#rail-share"); m.wait_for_timeout(400)
        m.screenshot(path=f"/tmp/ui-editor-{label}.png")
        if label != "laptop":
            assert m.evaluate("document.body.classList.contains('sheet-open')"), "tool opens a bottom sheet"
        m.close()
    print("ok - laptop, tablet and phone layouts rendered")
    browser.close()

real = [x for x in problems if not re.search(r"favicon|downloads? .*blocked|^late error: Failed to load resource: the server responded with a status of 404", x, re.I)]
print("console problems:", real or "none")
assert not real
print("UI PASSED")
