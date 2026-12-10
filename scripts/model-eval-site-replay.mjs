// Replay recorded websites to an evaluated Agent (SeoGeoAgent site audits).
//
// An evaluation-only HTTP proxy. CONNECT requests for a recorded HTTPS origin
// are answered with a leaf certificate from a per-run test CA and the
// recorded status, headers and body (each redirect hop as recorded); plain
// HTTP requests for a recorded origin are answered the same way. A path the
// snapshot does not hold on a recorded origin is fetched live and logged, so
// the harness never invents a 404. Every other host is tunneled to the
// original upstream proxy, or connected directly without one.
//
// The evaluated Electron process trusts the CA through NODE_EXTRA_CA_CERTS;
// bundled-Python Skills (seo-crawl) through a wrapper named by the existing
// ORKAS_BUNDLED_PYTHON override that sets SSL_CERT_FILE to the system roots
// plus the CA. No product code changes.

import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const SYSTEM_CA_FILES = ["/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt"];

/** SeoGeoAgent site cases audit recorded websites: start the replay proxy
 * when the selection can include them and the private snapshots exist. */
export function selectionNeedsSiteReplay(args) {
  if (args.includes("--validate")) return false;
  const option = (name) => {
    const index = args.indexOf(name);
    if (index >= 0) return args[index + 1] ?? "";
    return args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
  };
  // A custom product-runtime spec selects its own single journey, not the
  // full catalog. It does not declare a recorded-site replay contract.
  if (option("--product-runtime-spec") !== undefined) return false;
  const scenarios = (option("--scenario") ?? "").split(",").filter(Boolean);
  const agents = (option("--agent") ?? "").split(",").filter(Boolean);
  if (!scenarios.length && !agents.length) return true;
  return scenarios.some((id) => id.startsWith("seo-site-")) || agents.includes("seo-geo");
}

/** Site ids that have a recorded snapshot. */
export function availableReplaySites(snapshotRoot) {
  try {
    return fs.readdirSync(snapshotRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(snapshotRoot, entry.name, "snapshot.json")))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** origin -> path -> { entry, bodyFile } for the selected sites. */
export function loadReplayRecords(snapshotRoot, siteIds) {
  const records = new Map();
  for (const siteId of siteIds) {
    const siteDir = path.join(snapshotRoot, siteId);
    const snapshot = JSON.parse(fs.readFileSync(path.join(siteDir, "snapshot.json"), "utf8"));
    for (const [origin, paths] of Object.entries(snapshot.origins ?? {})) {
      const byPath = records.get(origin) ?? new Map();
      for (const [key, entry] of Object.entries(paths)) {
        byPath.set(key, { entry, bodyFile: entry.body ? path.join(siteDir, entry.body) : null });
      }
      records.set(origin, byPath);
    }
  }
  return records;
}

function openssl(args) {
  execFileSync("openssl", args, { stdio: ["ignore", "ignore", "pipe"] });
}

function createAuthority(workDir) {
  const key = path.join(workDir, "replay-ca.key");
  const cert = path.join(workDir, "replay-ca.crt");
  openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2",
    "-subj", "/CN=Orkas model-eval site replay CA"]);
  return { key, cert };
}

function leafContext(workDir, authority, host, cache) {
  if (cache.has(host)) return cache.get(host);
  const safe = host.replace(/[^a-z0-9.-]/gi, "_");
  const key = path.join(workDir, `${safe}.key`);
  const csr = path.join(workDir, `${safe}.csr`);
  const cert = path.join(workDir, `${safe}.crt`);
  const ext = path.join(workDir, `${safe}.ext`);
  fs.writeFileSync(ext, `subjectAltName=DNS:${host}\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n`);
  openssl(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", csr, "-subj", `/CN=${host}`]);
  openssl(["x509", "-req", "-in", csr, "-CA", authority.cert, "-CAkey", authority.key, "-CAcreateserial",
    "-out", cert, "-days", "2", "-extfile", ext]);
  const context = tls.createSecureContext({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) });
  cache.set(host, context);
  return context;
}

function bundledPython(pcRoot, env) {
  const configured = env.ORKAS_BUNDLED_PYTHON || env.ORKAS_PYTHON;
  if (configured && fs.existsSync(configured)) return configured;
  const candidate = path.join(pcRoot, "resources", "runtime", "python", `${process.platform}-${process.arch}`, "python", "bin", "python3");
  return fs.existsSync(candidate) ? candidate : undefined;
}

/** Start the replay proxy. Returns the env overrides for the evaluated
 * process and a stop function that removes the per-run files. */
export async function startSiteReplay({ snapshotRoot, siteIds, upstreamProxy, pcRoot, env = process.env }) {
  if (process.platform === "win32") throw new Error("site replay is not supported on Windows");
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "orkas-site-replay-"));
  const servedLog = path.join(workDir, "served.jsonl");
  const records = loadReplayRecords(snapshotRoot, siteIds);
  const authority = createAuthority(workDir);
  const systemCa = SYSTEM_CA_FILES.find((file) => fs.existsSync(file));
  if (!systemCa) throw new Error("no system CA bundle found for the site replay");
  const bundle = path.join(workDir, "replay-bundle.pem");
  fs.writeFileSync(bundle, `${fs.readFileSync(systemCa, "utf8")}\n${fs.readFileSync(authority.cert, "utf8")}`);
  const python = bundledPython(pcRoot, env);
  const wrapper = path.join(workDir, "python3");
  const { fetch, ProxyAgent } = require(path.join(pcRoot, "node_modules", "undici"));
  const liveDispatcher = upstreamProxy ? new ProxyAgent(upstreamProxy) : undefined;
  const contexts = new Map();
  const log = (record) => fs.appendFileSync(servedLog, `${JSON.stringify(record)}\n`);

  async function answer(origin, req, res) {
    const url = new URL(req.url, origin);
    const key = `${url.pathname}${url.search}`;
    const hit = records.get(origin)?.get(key);
    if (hit) {
      log({ origin, path: key, mode: "replay", status: hit.entry.status ?? null });
      if (!hit.entry.status) { req.socket.destroy(); return; }
      const body = hit.bodyFile ? zlib.gunzipSync(fs.readFileSync(hit.bodyFile)) : Buffer.alloc(0);
      res.writeHead(hit.entry.status, { ...hit.entry.headers, "content-length": String(body.length) });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }
    try {
      const live = await fetch(url, { method: req.method, redirect: "manual", dispatcher: liveDispatcher,
        headers: { "user-agent": req.headers["user-agent"] ?? "", accept: req.headers.accept ?? "*/*" },
        signal: AbortSignal.timeout(30_000) });
      const body = Buffer.from(await live.arrayBuffer());
      const headers = {};
      for (const [name, value] of live.headers) {
        if (!["content-encoding", "transfer-encoding", "content-length", "connection", "set-cookie"].includes(name)) headers[name] = value;
      }
      log({ origin, path: key, mode: "live", status: live.status });
      res.writeHead(live.status, { ...headers, "content-length": String(body.length) });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch (error) {
      log({ origin, path: key, mode: "live-error", error: String(error?.cause?.code || error?.message || error) });
      req.socket.destroy();
    }
  }

  const secureApps = new Map();
  const appFor = (origin) => {
    if (!secureApps.has(origin)) secureApps.set(origin, http.createServer((req, res) => { void answer(origin, req, res); }));
    return secureApps.get(origin);
  };
  const upstream = upstreamProxy ? new URL(upstreamProxy) : undefined;
  const proxy = http.createServer((req, res) => {
    // Absolute-form request through the proxy (plain HTTP).
    let url;
    try { url = new URL(req.url); } catch { res.writeHead(400); res.end(); return; }
    if (records.has(url.origin)) { void answer(url.origin, req, res); return; }
    const forward = upstream
      ? http.request({ host: upstream.hostname, port: upstream.port || 80, method: req.method, path: req.url, headers: req.headers })
      : http.request(url, { method: req.method, headers: req.headers });
    forward.on("response", (upstreamRes) => { res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers); upstreamRes.pipe(res); });
    forward.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(forward);
  });
  proxy.on("connect", (req, client, head) => {
    const [host, port = "443"] = req.url.split(":");
    const secureOrigin = port === "443" ? `https://${host}` : `https://${host}:${port}`;
    const plainOrigin = port === "80" ? `http://${host}` : `http://${host}:${port}`;
    if (records.has(secureOrigin)) {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      const secure = new tls.TLSSocket(client, { isServer: true, secureContext: leafContext(workDir, authority, host, contexts) });
      secure.on("error", () => secure.destroy());
      appFor(secureOrigin).emit("connection", secure);
      return;
    }
    // Some clients (undici) tunnel plain HTTP through CONNECT too.
    if (records.has(plainOrigin)) {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) client.unshift(head);
      appFor(plainOrigin).emit("connection", client);
      return;
    }
    const target = upstream
      ? net.connect(Number(upstream.port || 80), upstream.hostname, () => {
        target.write(`CONNECT ${req.url} HTTP/1.1\r\nHost: ${req.url}\r\n\r\n`);
        if (head?.length) target.write(head);
        target.pipe(client); client.pipe(target);
      })
      : net.connect(Number(port), host, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head?.length) target.write(head);
        target.pipe(client); client.pipe(target);
      });
    target.on("error", () => client.destroy());
    client.on("error", () => target.destroy());
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  // Skill subprocesses get no proxy variables from the sandbox, and seo-crawl
  // then falls back to the OS proxy settings; the wrapper names this proxy.
  if (python) {
    fs.writeFileSync(wrapper, [
      "#!/bin/sh",
      `SSL_CERT_FILE='${bundle}'`,
      `HTTPS_PROXY='${proxyUrl}'`,
      `HTTP_PROXY='${proxyUrl}'`,
      "NO_PROXY='localhost,127.0.0.1,::1'",
      "export SSL_CERT_FILE HTTPS_PROXY HTTP_PROXY NO_PROXY",
      `exec '${python}' "$@"`,
      "",
    ].join("\n"), { mode: 0o755 });
    // The runtime prepends the override's directory to the shell PATH. Keep
    // both shipped Python spellings on that same proxy-aware execution path.
    fs.symlinkSync(path.basename(wrapper), path.join(workDir, "python"));
  }
  return {
    proxyUrl,
    servedLog,
    origins: [...records.keys()],
    env: {
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      ORKAS_PROXY_MODE: "env",
      ORKAS_PROXY_HTTP_URL: proxyUrl,
      ORKAS_PROXY_HTTPS_URL: proxyUrl,
      NODE_EXTRA_CA_CERTS: authority.cert,
      ...(python ? { ORKAS_BUNDLED_PYTHON: wrapper } : {}),
      ORKAS_MODEL_EVAL_SITE_REPLAY_LOG: servedLog,
    },
    async stop() {
      proxy.closeAllConnections?.();
      await new Promise((resolve) => proxy.close(() => resolve()));
      for (const app of secureApps.values()) app.close();
      liveDispatcher?.close?.();
      fs.rmSync(workDir, { recursive: true, force: true });
    },
  };
}
