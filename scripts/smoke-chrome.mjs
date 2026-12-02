// Pass the .app bundle on macOS or the installed TabMemory directory on Windows/Linux.
// PLAYWRIGHT_CORE_PATH and CHROME_BINARY can point to existing local installations.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const app = process.argv[2];
if (!app) throw new Error("Pass the installed app directory to smoke-chrome.mjs.");
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || "playwright-core");
const mac = process.platform === "darwin";
const windows = process.platform === "win32";
const resources = await realpath(mac ? path.resolve(app, "Contents/Resources") : path.resolve(app));
const suffix = windows ? ".exe" : "";
const bridgePath = path.join(resources, "bin", "tabmemory-bridge" + suffix);
const collectorPath = path.join(resources, "bin", "tabmemory-collector" + suffix);
const macSupport = path.join(os.homedir(), "Library/Application Support/TabMemory");
const support = mac ? macSupport : process.env.TABMEMORY_SUPPORT_DIR || path.join(
  windows ? process.env.LOCALAPPDATA : process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local/share"), "TabMemory");
const extensionPath = path.join(support, "extension");
await Promise.all([access(bridgePath), access(collectorPath)]);
const extensionId = "ehjpjmfjjeoecmchjbaejilbngiefcif";
const socketPath = path.join(macSupport, "monitor.sock");
const run = promisify(execFile);

async function registeredManifest() {
  let file;
  if (windows) {
    const key = "HKCU:\\Software\\Google\\Chrome\\NativeMessagingHosts\\local.tabmemory.monitor";
    const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); (Get-Item '" + key + "').GetValue('')"]);
    file = stdout.trim();
  } else {
    const config = process.env.CHROME_CONFIG_HOME || process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
    const chrome = mac ? path.join(os.homedir(), "Library/Application Support/Google/Chrome") :
      process.env.CHROME_USER_DATA_DIR || path.join(config, "google-chrome");
    file = path.join(chrome, "NativeMessagingHosts", "local.tabmemory.monitor.json");
  }
  const bytes = await readFile(file);
  const registered = await realpath(JSON.parse(bytes).path);
  const samePath = windows ? path.toNamespacedPath(registered).toLowerCase() === path.toNamespacedPath(bridgePath).toLowerCase() :
    registered === bridgePath;
  assert.ok(samePath, "The Chrome host belongs to a different TabMemory installation.");
  return bytes;
}

async function chromeBinary() {
  if (process.env.CHROME_BINARY) return process.env.CHROME_BINARY;
  const preferred = chromium.executablePath();
  try { await access(preferred); return preferred; } catch {}
  if (!mac) throw new Error("Install Playwright's full Chromium build or set CHROME_BINARY.");
  const cache = path.join(os.homedir(), "Library/Caches/ms-playwright");
  for (const name of (await readdir(cache)).filter(name => /^chromium-\d+$/.test(name)).sort().reverse()) {
    const candidate = path.join(cache, name,
      "chrome-mac-" + (process.arch === "arm64" ? "arm64" : "x64"),
      "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
    try { await access(candidate); return candidate; } catch {}
  }
  throw new Error("Set CHROME_BINARY to the Google Chrome for Testing executable.");
}

async function readSnapshot() {
  if (!mac) {
    const result = await run(collectorPath, ["--read"], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
    return JSON.parse(result.stdout);
  }
  return new Promise((resolve, reject) => {
    const sock = net.connect(socketPath);
    let text = "";
    sock.setEncoding("utf8");
    sock.setTimeout(3500, () => sock.destroy(new Error("Collector timed out")));
    sock.on("connect", () => sock.write('{"type":"read"}\n'));
    sock.on("error", reject);
    sock.on("end", () => {
      try { resolve(JSON.parse(text)); } catch (err) { reject(err); }
    });
    sock.on("data", part => { text += part; });
  });
}

async function until(description, check, milliseconds = 25000) {
  const end = Date.now() + milliseconds;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await delay(300);
  }
  throw new Error("Timed out waiting for " + description);
}

const binary = await chromeBinary();
if (mac) assert.match(path.basename(binary), /Google Chrome for Testing|Chromium/, "Use a dedicated test browser.");
const profile = await mkdtemp(path.join(os.tmpdir(), "tabmemory-chrome-"));
const marker = "TabMemory-smoke-" + randomUUID().slice(0, 8) + "-";
const title = name => marker + name;
const server = http.createServer((request, response) => {
  const name = request.url.split("?")[0].slice(1);
  if (!["solo", "opener", "child", "combined", "frame", "navigated"].includes(name)) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  const popup = name === "opener" ? '<button onclick="window.open(\'/child\')">Open child</button>' : "";
  const frame = name === "combined" ? '<iframe src="http://127.0.0.1:' + server.address().port + '/frame"></iframe>' : "";
  response.end("<!doctype html><title>" + title(name) + "</title>" + popup + frame);
});

let context;
try {
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const baseURL = "http://localhost:" + server.address().port;
  if (mac) {
    try { await readSnapshot(); } catch {
      execFileSync("/usr/bin/open", ["-g", path.resolve(app)]);
    }
    await until("collector socket", () => readSnapshot().catch(() => null));
    const listeners = execFileSync("/usr/sbin/lsof", ["-t", socketPath], { encoding: "utf8" }).trim().split(/\s+/);
    const executables = execFileSync("/bin/ps", ["-ww", "-p", listeners.join(","), "-o", "comm="],
      { encoding: "utf8" }).trim().split("\n");
    assert.ok(executables.includes(collectorPath), "A different app owns the collector socket. Open the bundle you want to test.");
  } else {
    await until("installed TabMemory collector (launch the app first)", () => readSnapshot().catch(() => null));
  }
  await access(path.join(extensionPath, "manifest.json"));
  const manifest = await registeredManifest();
  if (!windows) {
    // Chrome looks for user-level native hosts inside its temporary data directory.
    const hostDirectory = path.join(profile, "NativeMessagingHosts");
    await mkdir(hostDirectory);
    await writeFile(path.join(hostDirectory, "local.tabmemory.monitor.json"), manifest);
  }
  context = await chromium.launchPersistentContext(profile, {
    executablePath: binary, headless: true, ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--disable-extensions-except=" + extensionPath, "--load-extension=" + extensionPath,
      "--disable-background-networking", "--site-per-process"],
  });
  const worker = await until("extension service worker", () => context.serviceWorkers()
    .find(worker => worker.url().startsWith("chrome-extension://" + extensionId + "/")));

  // Use the same API the installed extension uses to establish whether the test browser
  // actually assigned processes to both tabs or frames on this specific run.
  async function rendererIds(name) {
    return worker.evaluate(async expected => {
      const tab = (await chrome.tabs.query({})).find(tab => tab.title === expected);
      if (!tab) return [];
      const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
      return [...new Set(frames.filter(f => f.documentLifecycle === "active").map(f => f.processId))];
    }, title(name));
  }
  const pageRow = async name => (await readSnapshot()).rows.find(row => row.title === title(name));
  const page = context.pages()[0] || await context.newPage();
  await page.goto(baseURL + "/solo");
  const solo = await until("independent tab footprint", async () => {
    const row = await pageRow("solo");
    return row?.kind === "page" && row.bytes > 0 && row;
  });
  await until("extension delivery acknowledgement", () => worker.evaluate(async () =>
    (await chrome.action.getTitle({})).includes("已发送")));
  console.log("PASS  independent tab has a measured footprint");

  await page.goto(baseURL + "/opener");
  const popupEvent = page.waitForEvent("popup");
  await page.getByRole("button").click();
  const popup = await popupEvent;
  await popup.waitForLoadState("load");
  const [openerIds, childIds] = await until("same-site popup renderer IDs", async () => {
    const ids = await Promise.all([rendererIds("opener"), rendererIds("child")]);
    return ids.every(values => values.length) && ids;
  });
  if (openerIds.some(id => childIds.includes(id))) {
    await until("a single shared process group", async () => {
      const { rows } = await readSnapshot();
      const group = rows.filter(row => row.kind === "shared" && row.members.includes(title("opener")) &&
        row.members.includes(title("child")));
      const pair = rows.filter(row => [title("opener"), title("child")].includes(row.title));
      return group.length === 1 && group[0].bytes > 0 && pair.length === 2 &&
        pair.every(row => row.kind === "page" && row.bytes == null && row.members.length > 0);
    });
    console.log("PASS  same-site opener and popup share one counted footprint");
  } else {
    console.log("SKIP  browser allocated separate processes to the same-site popup on this run");
  }
  await popup.close();
  await until("closed popup and its shared group to disappear", async () => {
    const { rows } = await readSnapshot();
    return !rows.some(row => row.title === title("child") || row.members.includes(title("child")));
  });
  console.log("PASS  closing the popup removes its row and shared membership");

  await page.goto(baseURL + "/combined");
  const combinedIds = await until("cross-site iframe isolation", async () => {
    const ids = await rendererIds("combined");
    return ids.length >= 2 && ids;
  });
  const combined = await until("cross-site parent and iframe footprint", async () => {
    const row = await pageRow("combined");
    return row?.id === solo.id && row.kind === "page" && row.bytes > 0 && row;
  });
  // Touch real pages in the cross-site frame only. Its renderer's allocation must
  // appear in the main tab row, which catches counting only the top-level renderer.
  const iframe = page.frames().find(frame => frame.url().endsWith("/frame"));
  assert.ok(iframe);
  await iframe.evaluate(() => {
    const memory = new Uint8Array(64 * 1024 * 1024);
    for (let offset = 0; offset < memory.length; offset += 65_536) {
      crypto.getRandomValues(memory.subarray(offset, offset + 65_536));
    }
    window.retainedForSmokeTest = memory;
  });
  const increase = await until("the child renderer's allocation in the tab footprint", async () => {
    const row = await pageRow("combined");
    const increase = (row?.bytes ?? 0) - combined.bytes;
    return increase > 32 * 1024 * 1024 && increase;
  });
  console.log("PASS  cross-site document with " + combinedIds.length + " renderers reflected +" +
    Math.round(increase / 1024 / 1024) + " MiB after a 64 MiB iframe-only allocation");

  await page.goto(baseURL + "/navigated");
  await until("fresh navigation and removal of old document", async () => {
    const { rows } = await readSnapshot();
    const next = rows.find(row => row.title === title("navigated"));
    return next?.id === solo.id && next.kind === "page" && next.bytes > 0 && next.delta == null &&
      !rows.some(row => row.title === title("combined") || row.title === title("solo"));
  });
  // Leave an unrelated blank tab in the temporary profile so closing the fixture
  // exercises incremental removal while its Chrome process and extension stay alive.
  await context.newPage();
  await page.close();
  await until("all fixture rows to disappear", async () => {
    const { rows } = await readSnapshot();
    return !rows.some(row => row.title.startsWith(marker) || row.members.some(name => name.startsWith(marker)));
  });
  console.log("PASS  navigation retains tab identity; closing the last fixture removes it");
} finally {
  try { await context?.close(); } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}
