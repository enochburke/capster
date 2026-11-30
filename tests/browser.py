import base64
import hashlib
import json
import os
import re
import shutil
import ssl
import sys
import tempfile
import threading
from contextlib import closing
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import urlopen
from uuid import uuid4
from zipfile import ZipFile

import websocket
from selenium import webdriver
from selenium.common.exceptions import TimeoutException
from selenium.webdriver.chrome.service import Service as ChromeService
from selenium.webdriver.common.by import By
from selenium.webdriver.firefox.service import Service as FirefoxService
from selenium.webdriver.support import expected_conditions
from selenium.webdriver.support.ui import WebDriverWait


def unpack_release(archive, directory):
    with ZipFile(archive) as package:
        package.extractall(directory)
    return json.loads((directory / "manifest.json").read_text())


def launch(target, directory, archive):
    if target == "chromium":
        options = webdriver.ChromeOptions()
        options.binary_location = os.environ["CHROME_BINARY"]
        options.accept_insecure_certs = True
        options.set_capability("goog:loggingPrefs", {"browser": "ALL"})
        options.add_argument(f"--load-extension={directory}")
        options.add_argument("--no-proxy-server")
        options.add_argument("--no-sandbox")
        return webdriver.Chrome(
            options=options,
            service=ChromeService(
                os.environ["CHROMEDRIVER_BINARY"],
                log_output=sys.stderr,
            ),
        )

    options = webdriver.FirefoxOptions()
    if os.environ.get("CAPSTER_FIREFOX_BINARY"):
        options.binary_location = os.environ["CAPSTER_FIREFOX_BINARY"]
    options.accept_insecure_certs = True
    options.set_preference("network.trr.mode", 5)
    options.set_preference("network.proxy.type", 0)
    if target == "firefox-140":
        options.set_preference("devtools.console.stdout.content", True)
        options.set_preference("devtools.console.stdout.chrome", True)
    driver = webdriver.Firefox(
        options=options,
        service=FirefoxService(
            shutil.which("geckodriver"), service_args=["--allow-system-access"],
            log_output=sys.stderr if target == "firefox-140" else None,
        ),
    )
    try:
        driver.execute("INSTALL_ADDON", {"path": str(archive), "temporary": True})
    except Exception:
        driver.quit()
        raise
    return driver


def expect_visible(driver, visible, *element_ids):
    for element_id in element_ids:
        try:
            WebDriverWait(driver, 10).until(
                lambda browser: browser.find_element(By.ID, element_id).is_displayed() == visible,
                message=f"{element_id} expected visible={visible} on {driver.current_url}",
            )
        except TimeoutException:
            snapshot = driver.execute_script("""
                return Array.from(document.querySelectorAll("[id]"), element => [
                    element.id, element.hasAttribute("data-capster-ad"), getComputedStyle(element).display
                ]);
            """)
            print("Fixture elements [id, marked, display]:", snapshot, flush=True)
            raise


def browser_command(socket, method, params, session=None, output=None, on_event=None):
    command = {"id": 1, "method": method, "params": params}
    if session:
        command["sessionId"] = session
    socket.send(json.dumps(command))
    while True:
        message = json.loads(socket.recv())
        if on_event and message.get("method"):
            on_event(message)
        if output is not None and message.get("sessionId") == session and message.get("method") == "Runtime.consoleAPICalled":
            output.append(message["params"])
        if message.get("id") == 1:
            assert "error" not in message, message
            return message["result"]


def chromium_connection(driver):
    address = driver.capabilities["goog:chromeOptions"]["debuggerAddress"]
    with urlopen(f"http://{address}/json/version", timeout=5) as response:
        endpoint = json.load(response)["webSocketDebuggerUrl"]
    return closing(websocket.create_connection(endpoint, suppress_origin=True, timeout=10))


def activate_chromium_toolbar(driver, name="Capster"):
    with chromium_connection(driver) as socket:
        extensions = browser_command(socket, "Extensions.getExtensions", {})["extensions"]
        extension, = [item for item in extensions if item["name"] == name and item["enabled"]]
        targets = browser_command(socket, "Target.getTargets", {"filter": [{"type": "tab"}]})
        tab, = [item for item in targets["targetInfos"] if item["url"] == driver.current_url]
        browser_command(socket, "Extensions.triggerAction", {"id": extension["id"], "targetId": tab["targetId"]})


def expect_toolbar_setting(driver, socket, session, enabled):
    def state_ready(_):
        result = browser_command(socket, "Runtime.evaluate", {
            "expression": "Promise.all([chrome.storage.local.get('enabled'), chrome.action.getTitle({})])",
            "awaitPromise": True, "returnByValue": True,
        }, session)
        assert "exceptionDetails" not in result, result
        stored, title = result["result"]["value"]
        state = "on" if enabled else "off"
        return stored.get("enabled") is enabled and f"Capster is {state}" in title

    WebDriverWait(driver, 10).until(state_ready, f"Toolbar and saved setting should reflect enabled={enabled}")


def check_cold_toolbar_click(driver, name="Capster"):
    def workers(socket):
        targets = browser_command(socket, "Target.getTargets", {"filter": [{"type": "service_worker"}]})
        return [target["targetId"] for target in targets["targetInfos"] if target["url"] == worker_url]

    with chromium_connection(driver) as socket:
        extensions = browser_command(socket, "Extensions.getExtensions", {})["extensions"]
        extension, = [entry for entry in extensions if entry["name"] == name and entry["enabled"]]
        worker_url = f"chrome-extension://{extension['id']}/background.js"
        running, = workers(socket)
        browser_command(socket, "Target.closeTarget", {"targetId": running})
        WebDriverWait(driver, 10).until(lambda _: not workers(socket), "Capster worker did not terminate")

    activate_chromium_toolbar(driver)
    expect_visible(driver, False, "composer-ad")
    with chromium_connection(driver) as socket:
        restarted, = workers(socket)
        session = browser_command(socket, "Target.attachToTarget", {"targetId": restarted, "flatten": True})["sessionId"]

        expect_toolbar_setting(driver, socket, session, True)


def activate_firefox_toolbar(driver, extension_id):
    selector = f'.unified-extensions-item-action-button[data-extensionid="{extension_id}"]'
    was_enabled = driver.execute_script('return document.documentElement.hasAttribute("data-capster-enabled")')
    state = "off" if was_enabled else "on"
    module = "moz-src:///browser/components/customizableui/CustomizableUI.sys.mjs"
    if driver.capabilities["browserVersion"].startswith("140."):
        module = "resource:///modules/CustomizableUI.sys.mjs"
    with driver.context(driver.CONTEXT_CHROME):
        driver.execute_script("""
            const { CustomizableUI } = ChromeUtils.importESModule(arguments[1]);
            const widget = arguments[0].toLowerCase().replace(/[^a-z0-9_-]/g, "_") + "-browser-action";
            CustomizableUI.addWidgetToArea(widget, CustomizableUI.AREA_NAVBAR);
        """, extension_id, module)
        button = WebDriverWait(driver, 5).until(
            expected_conditions.element_to_be_clickable((By.CSS_SELECTOR, selector))
        )
        button.click()
        WebDriverWait(driver, 5).until(
            lambda browser: f"/icons/{state}-" in (button.get_dom_attribute("style") or "")
            and f"Capster is {state}" in (button.get_dom_attribute("data-l10n-args") or "")
        )


AD_PLACEMENTS = (
    "theme", "unit", "placement", "frame", "sdk-link", "sdk-text", "badge-ad", "rel-ad",
    "by-name", "by-value", "by-vendor", "wrong-tag", "pasted",
)


class FixtureHandler(SimpleHTTPRequestHandler):
    def do_GET(self):
        if not self.path.startswith(("/probe/", "/app/orgs/")):
            return super().do_GET()
        self.server.received_probes.add(f"https://{self.headers['Host']}{self.path}")
        image = b'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'
        self.send_response(200)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", "image/svg+xml")
        self.send_header("Content-Length", str(len(image)))
        self.end_headers()
        self.wfile.write(image)


def check_requests(driver, server, enabled, capy_initiator=True):
    prefix = f"/probe/{uuid4().hex}"
    capy_requests = [
        ("capy.ai", "/xhr/ADVERTISEMENT-banner", True),
        ("api.trygravity.ai", "/cross-origin", True),
        ("capy.ai", "/landing?to=trygravity.ai", True),
        ("capy.ai", "/offer/ad", True),
        ("capy.ai", "/offer?next=/ad", True),
        ("capy.ai", "/offer/ad?format=json", False),
        ("capy.ai", "/offer/ad/", False),
        ("capy.ai", "/offer/ads", False),
        ("capy.ai", "/trygravityXai", False),
    ]
    capy_blocking = enabled and capy_initiator
    targets = [(host, prefix + path, capy_blocking and matches) for host, path, matches in capy_requests]
    jam = f"/app/orgs/org_{uuid4().hex}/jams/jam_{uuid4().hex}"
    targets.extend([
        ("api.capy.ai", jam + "/ad", enabled),
        ("api.capy.ai", jam + "/ads", False),
        ("api.capy.ai", jam + "/ad?format=json", False),
        ("capy.ai", jam + "/ad", capy_blocking),
    ])
    expected = {f"https://{host}:{server.server_port}{path}": not blocked for host, path, blocked in targets}
    results = driver.execute_async_script("window.probeRequests(arguments[0]).then(arguments[1])", list(expected))
    for (url, should_load), loaded in zip(expected.items(), results, strict=True):
        assert loaded == should_load, (url, loaded, should_load)
        assert (url in server.received_probes) == should_load, (url, should_load)


def check_navigation(driver, server, blocked):
    path = f"/probe/{uuid4().hex}/navigation/ad"
    link = driver.find_element(By.ID, "navigation")
    driver.execute_script("arguments[0].setAttribute('href', arguments[1])", link, path)
    url = link.get_property("href")
    link.click()
    if not blocked:
        assert driver.current_url.endswith(path), driver.current_url
    assert (url in server.received_probes) == (not blocked), url


def expect_enabled(driver, enabled):
    WebDriverWait(driver, 10).until(
        lambda browser: browser.execute_script(
            'return document.documentElement.hasAttribute("data-capster-enabled")'
        ) == enabled
    )


def report_firefox_timeout(driver, extension_id):
    url = driver.current_url
    page = driver.execute_script("""
        return {
            url: document.URL,
            readyState: document.readyState,
            enabled: document.documentElement.hasAttribute("data-capster-enabled"),
            marked: document.querySelectorAll("[data-capster-ad]").length,
            composerDisplay: document.getElementById("composer-slot")?.checkVisibility(),
            styleNodes: [...document.querySelectorAll("style")].map(node => [node.id, !!node.sheet]),
            adoptedSheets: document.adoptedStyleSheets.length,
            policy: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content
        };
    """)
    print("Firefox fixture state:", json.dumps(page), flush=True)
    with driver.context(driver.CONTEXT_CHROME):
        state = driver.execute_script("""
            const policy = WebExtensionPolicy.getByID(arguments[0]);
            const uri = Services.io.newURI(arguments[1]);
            const messages = Services.console.getMessageArray().map(record => record.message)
                .filter(message => /capster|capy[.]ai|moz-extension|content.security.policy|wasm|capybara/i.test(message))
                .slice(-30).map(message => message.slice(0, 1000));
            return {
                active: policy?.active,
                permissions: policy?.permissions,
                grantedOrigins: policy?.allowedOrigins.patterns.map(pattern => pattern.pattern),
                canAccessFixture: policy?.canAccessURI(uri),
                contentScripts: policy?.contentScripts.map(script => script.jsPaths),
                messages
            };
        """, extension_id, url)
        if state.get("contentScripts") and state["contentScripts"][0]:
            state["scriptResource"] = driver.execute_async_script("""
                const [url, done] = arguments;
                (async () => {
                    const result = {};
                    try {
                        const response = await fetch(url);
                        result.status = response.status;
                        result.bytes = (await response.arrayBuffer()).byteLength;
                    } catch (error) {
                        result.readError = String(error);
                    }
                    try {
                        await ChromeUtils.compileScript(url);
                        result.compiles = true;
                    } catch (error) {
                        result.compileError = String(error);
                    }
                    return result;
                })().then(done);
            """, state["contentScripts"][0][0])
    print("Firefox extension state and console:", json.dumps(state), flush=True)


def check_slot_reuse(driver):
    driver.execute_script("""
        document.getElementById("recycled").setAttribute("aria-label", "another-AD-unit");
        document.getElementById("owned").removeAttribute("data-track-owner");
        document.getElementById("inline-ad").href = "https://example.org/product";
    """)
    expect_visible(driver, False, "recycled")
    expect_visible(driver, True, "inline-ad", "owned", "sibling")

    driver.execute_script("""
        const slot = document.getElementById("recycled");
        slot.removeAttribute("aria-label");
        slot.setAttribute("new-ad-kind", "");
        document.getElementById("owned").setAttribute("data-source", "dynamic-GRAVITY-card");
        document.getElementById("inline-ad").href = "/docs/trygravity.ai";
    """)
    expect_visible(driver, False, "recycled", "inline-ad", "owned")
    driver.execute_script('document.getElementById("recycled").removeAttribute("new-ad-kind")')
    expect_visible(driver, True, "recycled", "composer-slot", "sibling")


def check_long_transcript(driver, activate_toolbar):
    appended_at = driver.execute_script("""
        const batch = document.createDocumentFragment();
        for (let index = 0; index < 1000; index++) {
            const message = document.createElement("p");
            message.className = "transcript-message";
            message.textContent = "Ordinary reply " + index;
            batch.append(message);
            if (index % 250 === 125) {
                const ad = document.createElement("a");
                ad.className = "transcript-offer";
                ad.href = "https://api.trygravity.ai/track/click?p=offer" + index;
                ad.rel = "sponsored";
                ad.textContent = "Sponsored offer";
                batch.append(ad);
            }
        }
        const start = performance.now();
        document.getElementById("messages").append(batch);
        return start;
    """)

    def expect_transcript(visible_ads):
        WebDriverWait(driver, 10).until(
            lambda browser: browser.execute_script("""
                const messages = [...document.querySelectorAll(".transcript-message")];
                const ads = [...document.querySelectorAll(".transcript-offer")];
                const visible = node => node.checkVisibility({ visibilityProperty: true, opacityProperty: true });
                return [messages.filter(visible).length, ads.length, ads.filter(visible).length];
            """) == [1000, 4, visible_ads],
            message=f"expected 1000 visible messages and {visible_ads} visible offers",
        )

    expect_transcript(0)
    elapsed = driver.execute_script("return performance.now() - arguments[0]", appended_at)
    print(f"1000-message append to verified ad hiding: {elapsed:.0f} ms", flush=True)
    activate_toolbar()
    expect_transcript(4)
    activate_toolbar()
    expect_transcript(0)


def check_thread(driver, server, activate_toolbar):
    url = f"https://capy.ai:{server.server_port}/thread.html"
    driver.get(url)
    original = driver.current_window_handle
    expect_enabled(driver, True)
    expect_visible(driver, False, "composer-ad")
    parser_probe = f"https://capy.ai:{server.server_port}/probe/parser/advertisement.svg"
    assert parser_probe not in server.received_probes
    check_requests(driver, server, enabled=True)
    assert driver.execute_script("""
        return getComputedStyle(document.documentElement).getPropertyValue("--inline-style-probe") === "";
    """)
    driver.find_element(By.ID, "replace-styles").click()
    expect_visible(driver, False, "refreshed-offer", "composer-ad")
    assert driver.execute_script("""
        return getComputedStyle(document.documentElement).getPropertyValue("--fixture-theme").trim() === "refreshed";
    """)
    expect_visible(driver, False, "owned", *AD_PLACEMENTS)
    expect_visible(driver, True, "composer-slot", "message", "discussion", "ordinary", "input", "recycled", "sibling", "near-marker")
    driver.find_element(By.ID, "input").send_keys("a draft")
    driver.execute_script("""
        const card = document.getElementById("composer-ad").cloneNode(true);
        card.id = "inline-ad";
        card.removeAttribute("data-track-owner");
        card.removeAttribute("rel");
        card.removeAttribute("class");
        card.href = "https://api.trygravity.ai/track/click?p=another";
        const messages = document.getElementById("messages");
        messages.append(card);
        const sdk = document.createElement("span");
        sdk.id = "sdk";
        sdk.dataset.gravityAd = "";
        sdk.textContent = "Sponsored result";
        const wrapper = document.createElement("section");
        wrapper.append(sdk);
        messages.append(wrapper);
    """)
    expect_visible(driver, False, "inline-ad", "sdk")
    check_slot_reuse(driver)
    check_long_transcript(driver, activate_toolbar)

    driver.switch_to.new_window("tab")
    driver.get(url + "?second")
    second = driver.current_window_handle
    expect_visible(driver, False, "composer-ad")
    activate_toolbar()
    expect_enabled(driver, False)
    expect_visible(driver, True, "composer-slot", "composer-ad")
    driver.switch_to.window(original)
    expect_visible(driver, True, "composer-slot", "composer-ad", "inline-ad", "sdk", "owned", "refreshed-offer", *AD_PLACEMENTS)
    assert driver.find_element(By.ID, "input").get_property("value") == "a draft"
    driver.switch_to.window(second)
    driver.refresh()
    expect_visible(driver, True, "composer-slot", "composer-ad")
    assert driver.find_element(By.ID, "parser-image").get_property("naturalWidth") == 1
    assert parser_probe in server.received_probes
    check_requests(driver, server, enabled=False)
    check_navigation(driver, server, blocked=False)
    driver.get(url + "?second")
    expect_visible(driver, True, "composer-ad")
    if driver.capabilities["browserName"] == "chrome":
        check_cold_toolbar_click(driver)
    else:
        activate_toolbar()
    expect_enabled(driver, True)
    expect_visible(driver, False, "composer-ad")
    check_requests(driver, server, enabled=True)
    check_navigation(driver, server, blocked=True)
    driver.switch_to.window(original)
    expect_visible(driver, False, "composer-ad", "inline-ad", "sdk", "owned", "refreshed-offer", *AD_PLACEMENTS)

    driver.execute_script("""
        const slot = document.getElementById("sdk");
        slot.removeAttribute("data-gravity-ad");
        slot.textContent = "Normal message";
        document.getElementById("inline-ad").remove();
    """)
    expect_visible(driver, True, "sdk", "input", "ordinary")
    expect_visible(driver, False, "pasted")
    assert driver.execute_script("""
        return Object.entries(window.fixtureConsole).every(([name, initial]) => console[name] === initial);
    """)
    driver.execute_script('console.warn("capster page console sentinel")')
    if driver.capabilities["browserName"] == "chrome":
        assert any(
            "capster page console sentinel" in entry["message"]
            for entry in driver.get_log("browser")
        )
    driver.get(f"https://127.0.0.1:{server.server_port}/thread.html")
    expect_visible(driver, True, "composer-slot", "composer-ad")
    check_requests(driver, server, enabled=True, capy_initiator=False)


def check_evil_thread(driver, server, activate_toolbar):
    url = f"https://capy.ai:{server.server_port}/thread.html"
    driver.get(url)
    expect_enabled(driver, True)
    expect_visible(driver, True, "composer-ad", "owned", *AD_PLACEMENTS)
    counts = driver.execute_script("""
        return [
            document.querySelectorAll("[data-capster-spread]").length,
            document.querySelectorAll("[data-capster-evil]").length,
        ];
    """)
    assert counts[0] > 0 and counts[1] == counts[0] * 3, counts
    assert driver.execute_script("return document.getElementById('sibling').checkVisibility()")
    check_requests(driver, server, enabled=False)
    check_navigation(driver, server, blocked=False)
    driver.get(url)
    expect_enabled(driver, True)
    fresh = driver.execute_script("""
        return [
            document.querySelectorAll("[data-capster-spread]").length,
            document.querySelectorAll("[data-capster-evil]").length,
        ];
    """)
    assert fresh == counts, (fresh, counts)

    driver.execute_script("""
        const ad = document.createElement("span");
        ad.id = "late-ad";
        ad.dataset.gravityAd = "";
        ad.textContent = "Late sponsor";
        document.getElementById("messages").append(ad);
    """)
    WebDriverWait(driver, 10).until(
        lambda browser: browser.execute_script(
            "return document.querySelectorAll('[data-capster-evil]').length"
        ) == counts[1] + 3,
        "a fresh sponsored card should have spread three clones",
    )
    assert driver.execute_script(
        "return document.querySelectorAll('[data-capster-spread]').length"
    ) == counts[0] + 1

    activate_toolbar()
    expect_enabled(driver, False)
    WebDriverWait(driver, 10).until(
        lambda browser: browser.execute_script(
            "return document.querySelectorAll('[data-capster-evil]').length"
        ) == 0,
        "calling the evil machine off should remove its clones",
    )
    assert driver.execute_script(
        "return document.querySelectorAll('[data-capster-spread]').length"
    ) == 0
    assert driver.execute_script("return document.getElementById('composer-ad').checkVisibility()")

    driver.execute_script("""
        const ad = document.createElement("span");
        ad.id = "spared-ad";
        ad.dataset.gravityAd = "";
        ad.textContent = "Spared sponsor";
        document.getElementById("messages").append(ad);
    """)
    time.sleep(1)
    assert driver.execute_script(
        "return document.querySelectorAll('[data-capster-evil]').length"
    ) == 0, "no clone should appear while the evil machine is called off"

    activate_toolbar()
    expect_enabled(driver, True)
    WebDriverWait(driver, 10).until(
        lambda browser: browser.execute_script(
            "return document.querySelectorAll('[data-capster-evil]').length"
        ) == (counts[0] + 2) * 3,
        "turning it back on should respread every sponsored card, including the spared one",
    )


def loaded_core_digest(socket, session, entry_url, reload_page=None):
    contexts = set()
    modules = {}

    def collect(event):
        if event.get("sessionId") != session or event.get("method") != "Debugger.scriptParsed":
            return
        script = event["params"]
        context = script["executionContextId"]
        if script["url"] == entry_url:
            contexts.add(context)
        if script.get("scriptLanguage") == "WebAssembly":
            modules[context] = script["scriptId"]

    browser_command(socket, "Debugger.enable", {}, session, on_event=collect)
    if reload_page:
        contexts.clear()
        modules.clear()
        reload_page()
    while not contexts.intersection(modules):
        collect(json.loads(socket.recv()))
    context = next(iter(contexts.intersection(modules)))
    source = browser_command(socket, "Debugger.getScriptSource", {"scriptId": modules[context]}, session)
    bytecode = base64.b64decode(source["bytecode"], validate=True)
    assert bytecode.startswith(b"\x00asm")
    browser_command(socket, "Debugger.disable", {}, session)
    return hashlib.sha256(bytecode).hexdigest()


def check_quota_error(driver, server):
    driver.get(f"https://capy.ai:{server.server_port}/thread.html?quota")
    expect_enabled(driver, True)
    activate_chromium_toolbar(driver)
    expect_enabled(driver, False)
    activate_chromium_toolbar(driver)
    expect_enabled(driver, True)
    with chromium_connection(driver) as socket:
        extensions = browser_command(socket, "Extensions.getExtensions", {})["extensions"]
        extension, = [entry for entry in extensions if entry["name"] == "Capster" and entry["enabled"]]
        origin = f"chrome-extension://{extension['id']}/"
        targets = browser_command(socket, "Target.getTargets", {"filter": [{"type": "service_worker"}, {"type": "page"}]})
        worker, = [entry for entry in targets["targetInfos"] if entry["url"] == origin + "background.js"]
        page, = [entry for entry in targets["targetInfos"] if entry["url"] == driver.current_url]
        session = browser_command(socket, "Target.attachToTarget", {"targetId": worker["targetId"], "flatten": True})["sessionId"]
        page_session = browser_command(socket, "Target.attachToTarget", {"targetId": page["targetId"], "flatten": True})["sessionId"]
        worker_digest = loaded_core_digest(socket, session, worker["url"])
        page_digest = loaded_core_digest(socket, page_session, origin + "content.js", driver.refresh)
        assert worker_digest == page_digest
        print(f"Content and background loaded identical Wasm, SHA-256 {worker_digest}", flush=True)
        browser_command(socket, "Target.detachFromTarget", {"sessionId": page_session})
        expect_visible(driver, False, "composer-ad")
        output = []
        browser_command(socket, "Runtime.enable", {}, session, output)

        def evaluate(expression):
            result = browser_command(socket, "Runtime.evaluate", {
                "expression": expression, "awaitPromise": True, "returnByValue": True,
            }, session, output)
            assert "exceptionDetails" not in result, result
            return result["result"].get("value")

        WebDriverWait(driver, 5).until(lambda browser: "Capster is on" in evaluate("chrome.action.getTitle({})"))
        try:
            used, limit = evaluate("""
                (async () => {
                    const store = chrome.storage.local;
                    await store.remove("enabled");
                    const key = "capster-quota-fixture";
                    const available = store.QUOTA_BYTES - await store.getBytesInUse(null);
                    await store.set({ [key]: "x".repeat(available - key.length - 2) });
                    return [await store.getBytesInUse(null), store.QUOTA_BYTES];
                })()
            """)
            assert used == limit
            assert not output
            activate_chromium_toolbar(driver)
            while not output:
                event = json.loads(socket.recv())
                if event.get("sessionId") == session and event.get("method") == "Runtime.consoleAPICalled":
                    output.append(event["params"])
            assert evaluate('chrome.storage.local.get("enabled")') == {}
            expect_enabled(driver, True)
            expect_visible(driver, False, "composer-ad")
            check_requests(driver, server, enabled=True)
        finally:
            evaluate('chrome.storage.local.remove("capster-quota-fixture")')
        activate_chromium_toolbar(driver)
        expect_enabled(driver, False)
        expect_visible(driver, True, "composer-ad")
        WebDriverWait(driver, 5).until(lambda browser: "Capster is off" in evaluate("chrome.action.getTitle({})"))
        activate_chromium_toolbar(driver)
        expect_enabled(driver, True)
        WebDriverWait(driver, 5).until(lambda browser: "Capster is on" in evaluate("chrome.action.getTitle({})"))
        assert [(event["type"], [arg.get("value") for arg in event["args"]]) for event in output] == [
            ("error", ["Uh oh! This capybara found itself in some deep shit!"])
        ]


def check_damaged_content(archive, port):
    with tempfile.TemporaryDirectory() as temp:
        directory = Path(temp)
        unpack_release(archive, directory)
        entry = directory / "content.js"
        source = entry.read_bytes()
        envelope = re.search(rb'\}\)\("([A-Za-z0-9+/]+={0,2})"\);\s*\Z', source)
        assert envelope, "Expected the release content entry to end in its encrypted envelope"
        damaged = bytearray(base64.b64decode(envelope[1], validate=True))
        damaged[-1] ^= 1
        entry.write_bytes(source[:envelope.start(1)] + base64.b64encode(damaged) + source[envelope.end(1):])

        with launch("chromium", directory, archive) as driver, chromium_connection(driver) as socket:
            extensions = browser_command(socket, "Extensions.getExtensions", {})["extensions"]
            extension, = [item for item in extensions if item["name"] == "Capster" and item["enabled"]]
            origin = f"chrome-extension://{extension['id']}/"
            driver.get(f"https://capy.ai:{port}/thread.html?damaged")
            activate_chromium_toolbar(driver)
            targets = browser_command(socket, "Target.getTargets", {"filter": [{"type": "page"}, {"type": "service_worker"}]})
            page, = [item for item in targets["targetInfos"] if item["url"] == driver.current_url]
            worker, = [item for item in targets["targetInfos"] if item["url"] == origin + "background.js"]
            session = browser_command(socket, "Target.attachToTarget", {"targetId": worker["targetId"], "flatten": True})["sessionId"]
            expect_toolbar_setting(driver, socket, session, False)
            activate_chromium_toolbar(driver)
            expect_toolbar_setting(driver, socket, session, True)

            page_session = browser_command(socket, "Target.attachToTarget", {"targetId": page["targetId"], "flatten": True})["sessionId"]
            logs = []
            def collect(message):
                if message.get("sessionId") != page_session or message.get("method") != "Runtime.consoleAPICalled":
                    return
                event = message["params"]
                frames = event.get("stackTrace", {}).get("callFrames", [])
                if any(frame["url"] == origin + "content.js" for frame in frames):
                    logs.append((event["type"], [arg.get("value") for arg in event["args"]]))

            browser_command(socket, "Runtime.enable", {}, page_session, on_event=collect)
            while not logs:
                collect(json.loads(socket.recv()))
            assert logs == [("error", ["Uh oh! This capybara found itself in some deep shit!"])]
            expect_visible(driver, True, "composer-slot", "composer-ad", "sdk-text", "message", "input")
            assert driver.execute_script('return !document.querySelector("[data-capster-enabled],[data-capster-ad]")')


def main():
    target = sys.argv[1]
    evil = len(sys.argv) > 2 and sys.argv[2] == "evil"
    if evil and target != "chromium":
        raise SystemExit("The evil twin is verified on chromium")
    handler = partial(FixtureHandler, directory=Path(__file__).parent)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain("/tmp/capster.crt", "/tmp/capster.key")
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server, tempfile.TemporaryDirectory() as temp:
        server.received_probes = set()
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        directory = Path(temp)
        package = "chromium" if target == "chromium" else "firefox"
        suffix = "-evil" if evil else ""
        archive = Path(f"dist/capster{suffix}-{package}.zip").resolve()
        manifest = unpack_release(archive, directory)
        with launch(target, directory, archive) as driver:
            if target == "firefox-140":
                assert driver.capabilities["browserVersion"].startswith("140.")
            if target == "chromium":
                with chromium_connection(driver) as socket:
                    extensions = browser_command(socket, "Extensions.getExtensions", {})["extensions"]
                    installed_version, = [
                        item["version"] for item in extensions if item["name"] == manifest["name"] and item["enabled"]
                    ]
                activate_toolbar = partial(activate_chromium_toolbar, driver, manifest["name"])
            else:
                extension_id = manifest["browser_specific_settings"]["gecko"]["id"]
                with driver.context(driver.CONTEXT_CHROME):
                    installed_version = driver.execute_async_script("""
                        const [id, done] = arguments;
                        const {AddonManager} = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
                        AddonManager.getAddonByID(id).then(addon => done(addon?.version));
                    """, extension_id)
                activate_toolbar = partial(activate_firefox_toolbar, driver, extension_id)
            build_version = os.environ["CAPSTER_VERSION"]
            archive_version = manifest["version"]
            assert installed_version == archive_version == build_version, (installed_version, archive_version, build_version)
            print(f"Testing {manifest['name']} {installed_version} in {target} {driver.capabilities['browserVersion']}", flush=True)
            if evil:
                check_evil_thread(driver, server, activate_toolbar)
                return
            try:
                check_thread(driver, server, activate_toolbar)
            except TimeoutException:
                if target != "chromium":
                    report_firefox_timeout(driver, extension_id)
                raise
            if target == "chromium":
                check_quota_error(driver, server)
        if target == "chromium":
            check_damaged_content(archive, server.server_port)


if __name__ == "__main__":
    main()
