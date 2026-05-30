const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const url = require("url");
const vm = require("vm");

const PORT = process.env.PROXY_PORT || 9900;
const REJECT_UNAUTHORIZED = process.env.REJECT_UNAUTHORIZED !== "false";
const LOGS_DIR = path.join(__dirname, "logs");
const SCRIPTS_FILE = path.join(__dirname, "scripts.json");
const RATE_LIMIT_FILE = path.join(__dirname, "rate-limit.json");

if (!fs.existsSync(LOGS_DIR)) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
}

function getTimestamp() {
  return new Date().toISOString();
}

function getLogFilePath() {
  const d = new Date();
  const name = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}.log`;
  return path.join(LOGS_DIR, name);
}

function appendLog(entry) {
  const line = JSON.stringify(entry) + "\n";
  fs.appendFile(getLogFilePath(), line, (err) => {
    if (err) console.error(`[${getTimestamp()}] Log write error:`, err.message);
  });
}

function readFailedLogs() {
  const files = fs.readdirSync(LOGS_DIR).filter((f) => f.endsWith(".log")).sort();
  const failed = [];
  for (const file of files) {
    const content = fs.readFileSync(path.join(LOGS_DIR, file), "utf-8");
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry.status === "failed") failed.push(entry);
      } catch (_) {}
    }
  }
  return failed;
}

function buildCORSHeaders(req) {
  const origin = req.headers["origin"] || "*";
  const requestHeaders = req.headers["access-control-request-headers"] || "";
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD",
    "Access-Control-Allow-Headers": `${requestHeaders || ""}, Content-Type, Authorization, X-Requested-With`,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Max-Age": "86400",
  };
}

function sendJSON(res, statusCode, data) {
  const headers = { "Content-Type": "application/json; charset=utf-8", ...buildCORSHeaders(res.req) };
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(data));
}

let scriptsConfig = { onRequest: "", onResponse: "", enabled: false };
try {
  if (fs.existsSync(SCRIPTS_FILE)) {
    scriptsConfig = JSON.parse(fs.readFileSync(SCRIPTS_FILE, "utf-8"));
  }
} catch (e) {
  console.warn(`[${getTimestamp()}] Failed to load scripts config:`, e.message);
}

function saveScriptsConfig(config) {
  scriptsConfig = config;
  fs.writeFileSync(SCRIPTS_FILE, JSON.stringify(config, null, 2), "utf-8");
}

function runScript(scriptCode, contextObj) {
  if (!scriptCode || !scriptCode.trim()) return { modified: false, error: null };
  try {
    const context = vm.createContext({ ...contextObj, console, Buffer: Buffer, atob, btoa });
    const wrapped = `(function() { ${scriptCode} })()`;
    vm.runInContext(wrapped, context, { timeout: 3000 });
    return { modified: true, error: null, context };
  } catch (e) {
    return { modified: false, error: e.message };
  }
}

function runOnRequestScript(requestInfo) {
  if (!scriptsConfig.enabled || !scriptsConfig.onRequest) return { requestInfo, error: null };
  const ctx = {
    request: {
      url: requestInfo.targetUrl,
      method: requestInfo.method,
      headers: { ...requestInfo.headers },
      body: requestInfo.body,
    },
    setHeader: (k, v) => { ctx.request.headers[k] = v; },
    removeHeader: (k) => { delete ctx.request.headers[k]; },
    setBody: (b) => { ctx.request.body = b; },
  };
  const result = runScript(scriptsConfig.onRequest, ctx);
  if (result.error) {
    console.error(`[${getTimestamp()}] onRequest script error:`, result.error);
    return { requestInfo, error: result.error };
  }
  const modified = result.modified ? result.context : ctx;
  return {
    requestInfo: {
      ...requestInfo,
      headers: modified.request.headers,
      body: modified.request.body,
    },
    error: null,
  };
}

function runOnResponseScript(requestInfo, responseInfo) {
  if (!scriptsConfig.enabled || !scriptsConfig.onResponse) return { responseInfo, error: null };
  const ctx = {
    request: {
      url: requestInfo.targetUrl,
      method: requestInfo.method,
      headers: requestInfo.headers,
    },
    response: {
      statusCode: responseInfo.statusCode,
      headers: { ...responseInfo.headers },
      body: responseInfo.body,
    },
    setStatusCode: (c) => { ctx.response.statusCode = c; },
    setResponseHeader: (k, v) => { ctx.response.headers[k] = v; },
    removeResponseHeader: (k) => { delete ctx.response.headers[k]; },
    setResponseBody: (b) => { ctx.response.body = b; },
  };
  const result = runScript(scriptsConfig.onResponse, ctx);
  if (result.error) {
    console.error(`[${getTimestamp()}] onResponse script error:`, result.error);
    return { responseInfo, error: result.error };
  }
  const modified = result.modified ? result.context : ctx;
  return {
    responseInfo: {
      ...responseInfo,
      statusCode: modified.response.statusCode,
      headers: modified.response.headers,
      body: modified.response.body,
    },
    error: null,
  };
}

let rateLimitConfig = {
  enabled: true,
  maxRequestsPerMinute: 100,
  maxBurst: 20,
  whitelist: ["127.0.0.1", "::1", "::ffff:127.0.0.1"],
};
try {
  if (fs.existsSync(RATE_LIMIT_FILE)) {
    rateLimitConfig = JSON.parse(fs.readFileSync(RATE_LIMIT_FILE, "utf-8"));
  }
} catch (e) {
  console.warn(`[${getTimestamp()}] Failed to load rate limit config:`, e.message);
}

function saveRateLimitConfig(config) {
  rateLimitConfig = config;
  fs.writeFileSync(RATE_LIMIT_FILE, JSON.stringify(config, null, 2), "utf-8");
}

const rateBuckets = new Map();

function getClientIP(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) {
    const first = String(forwarded).split(",")[0].trim();
    if (first) return first;
  }
  return req.connection.remoteAddress || req.socket.remoteAddress || "unknown";
}

function checkRateLimit(req) {
  if (!rateLimitConfig.enabled) return { allowed: true, remaining: -1 };

  const ip = getClientIP(req);
  if (rateLimitConfig.whitelist && rateLimitConfig.whitelist.includes(ip)) {
    return { allowed: true, remaining: -1 };
  }

  const now = Date.now();
  const windowMs = 60 * 1000;
  const windowStart = now - (now % windowMs);

  let bucket = rateBuckets.get(ip);
  if (!bucket || bucket.windowStart !== windowStart) {
    bucket = { windowStart, count: 0, tokens: rateLimitConfig.maxBurst };
    rateBuckets.set(ip, bucket);
  }

  bucket.count++;
  if (bucket.count > rateLimitConfig.maxRequestsPerMinute) {
    return {
      allowed: false,
      remaining: 0,
      limit: rateLimitConfig.maxRequestsPerMinute,
      retryAfter: Math.ceil((windowStart + windowMs - now) / 1000),
    };
  }

  if (bucket.tokens > 0) {
    bucket.tokens--;
  } else {
    const elapsed = now - bucket.windowStart;
    const expected = (elapsed / windowMs) * rateLimitConfig.maxRequestsPerMinute;
    if (bucket.count > expected + rateLimitConfig.maxBurst) {
      return {
        allowed: false,
        remaining: 0,
        limit: rateLimitConfig.maxRequestsPerMinute,
        retryAfter: Math.ceil(1000 / (rateLimitConfig.maxRequestsPerMinute / windowMs)),
      };
    }
  }

  return {
    allowed: true,
    remaining: rateLimitConfig.maxRequestsPerMinute - bucket.count,
    limit: rateLimitConfig.maxRequestsPerMinute,
  };
}

function cleanupRateBuckets() {
  const now = Date.now();
  const windowMs = 60 * 1000;
  for (const [ip, bucket] of rateBuckets.entries()) {
    if (now - bucket.windowStart > windowMs * 2) {
      rateBuckets.delete(ip);
    }
  }
}
setInterval(cleanupRateBuckets, 5 * 60 * 1000);

function forwardRequest(targetUrl, method, headers, body) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const transport = parsed.protocol === "https:" ? https : http;
    const options = {
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: method,
      headers: { ...headers },
    };
    if (parsed.protocol === "https:") {
      options.rejectUnauthorized = REJECT_UNAUTHORIZED;
    }
    delete options.headers["host"];
    delete options.headers["origin"];
    delete options.headers["referer"];
    delete options.headers["content-length"];

    const req = transport.request(options, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on("error", reject);
    if (body && body.length > 0) req.write(body);
    req.end();
  });
}

function parseBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

function isScriptContentType(contentType) {
  if (!contentType) return false;
  return contentType.includes("application/javascript") ||
         contentType.includes("text/javascript") ||
         contentType.includes("text/html") ||
         contentType.includes("application/json") ||
         contentType.includes("text/plain") ||
         contentType.includes("text/css");
}

async function handleProxy(req, res) {
  if (req.method === "OPTIONS") {
    res.writeHead(204, buildCORSHeaders(req));
    res.end();
    return;
  }

  const rateResult = checkRateLimit(req);
  const rateHeaders = {};
  if (rateResult.limit !== undefined) {
    rateHeaders["X-RateLimit-Limit"] = String(rateResult.limit);
    rateHeaders["X-RateLimit-Remaining"] = String(rateResult.remaining);
  }
  if (!rateResult.allowed) {
    rateHeaders["Retry-After"] = String(rateResult.retryAfter || 60);
    const headers = { ...buildCORSHeaders(req), ...rateHeaders, "Content-Type": "application/json; charset=utf-8" };
    res.writeHead(429, headers);
    res.end(JSON.stringify({ error: "Too Many Requests", retryAfter: rateResult.retryAfter || 60 }));
    return;
  }

  const query = url.parse(req.url, true).query;
  const targetUrl = query.url;
  if (!targetUrl) {
    sendJSON(res, 400, { error: "Missing 'url' query parameter" });
    return;
  }

  let targetParsed;
  try {
    targetParsed = new URL(targetUrl);
  } catch (_) {
    sendJSON(res, 400, { error: "Invalid target URL" });
    return;
  }

  const logEntry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: getTimestamp(),
    method: req.method,
    targetUrl,
    status: "pending",
  };

  try {
    const rawBody = await parseBody(req);
    let forwardHeaders = { ...req.headers };
    delete forwardHeaders["host"];
    delete forwardHeaders["origin"];
    delete forwardHeaders["referer"];
    forwardHeaders["host"] = targetParsed.host;

    const requestInfo = {
      targetUrl,
      method: req.method,
      headers: forwardHeaders,
      body: rawBody,
      clientIP: getClientIP(req),
    };

    const scriptReqResult = runOnRequestScript(requestInfo);
    if (scriptReqResult.error) {
      logEntry.scriptError = scriptReqResult.error;
    }
    const modifiedReq = scriptReqResult.requestInfo;

    const result = await forwardRequest(
      modifiedReq.targetUrl,
      modifiedReq.method,
      modifiedReq.headers,
      modifiedReq.body
    );

    const responseInfo = {
      statusCode: result.statusCode,
      headers: result.headers,
      body: result.body,
      contentType: result.headers["content-type"] || "",
    };

    const scriptRespResult = runOnResponseScript(modifiedReq, responseInfo);
    if (scriptRespResult.error) {
      logEntry.responseScriptError = scriptRespResult.error;
    }
    const modifiedResp = scriptRespResult.responseInfo;

    logEntry.status = modifiedResp.statusCode < 400 ? "success" : "failed";
    logEntry.statusCode = modifiedResp.statusCode;

    const responseHeaders = {
      ...buildCORSHeaders(req),
      ...rateHeaders,
      "x-proxy-status": "ok",
    };
    for (const [k, v] of Object.entries(modifiedResp.headers)) {
      if (k.toLowerCase().startsWith("access-control-")) continue;
      responseHeaders[k] = v;
    }

    res.writeHead(modifiedResp.statusCode, responseHeaders);
    res.end(modifiedResp.body);
  } catch (err) {
    logEntry.status = "failed";
    logEntry.error = err.message;
    sendJSON(res, 502, { error: "Proxy request failed", detail: err.message });
  }

  appendLog(logEntry);
}

async function handleReplay(req, res) {
  if (req.method !== "POST") {
    sendJSON(res, 405, { error: "Method not allowed, use POST" });
    return;
  }

  const body = await parseBody(req);
  let payload;
  try {
    payload = JSON.parse(body.toString("utf-8"));
  } catch (_) {
    sendJSON(res, 400, { error: "Invalid JSON body" });
    return;
  }

  const { id, method, targetUrl, headers: customHeaders, body: reqBody } = payload;
  if (!targetUrl) {
    sendJSON(res, 400, { error: "Missing targetUrl in replay payload" });
    return;
  }

  const logEntry = {
    id: id || `replay-${Date.now()}`,
    timestamp: getTimestamp(),
    method: method || "GET",
    targetUrl,
    status: "replaying",
  };

  try {
    let parsedBody = null;
    if (reqBody) {
      parsedBody = typeof reqBody === "string" ? Buffer.from(reqBody) : Buffer.from(JSON.stringify(reqBody));
    }

    const fwdHeaders = { ...customHeaders };
    try {
      const parsed = new URL(targetUrl);
      fwdHeaders["host"] = parsed.host;
    } catch (_) {}

    const result = await forwardRequest(targetUrl, method || "GET", fwdHeaders, parsedBody || Buffer.alloc(0));

    logEntry.status = result.statusCode < 400 ? "replay-success" : "replay-failed";
    logEntry.statusCode = result.statusCode;

    const responseHeaders = { ...buildCORSHeaders(req), "Content-Type": "application/json; charset=utf-8" };
    res.writeHead(200, responseHeaders);
    res.end(
      JSON.stringify({
        replayed: true,
        statusCode: result.statusCode,
        body: result.body.toString("utf-8"),
      })
    );
  } catch (err) {
    logEntry.status = "replay-failed";
    logEntry.error = err.message;
    sendJSON(res, 502, { error: "Replay failed", detail: err.message });
  }

  appendLog(logEntry);
}

function handleFailedList(req, res) {
  const failed = readFailedLogs();
  sendJSON(res, 200, { count: failed.length, requests: failed });
}

function handleHealth(req, res) {
  sendJSON(res, 200, { status: "ok", timestamp: getTimestamp(), scriptsEnabled: scriptsConfig.enabled });
}

async function handleScriptsGet(req, res) {
  sendJSON(res, 200, scriptsConfig);
}

async function handleScriptsSet(req, res) {
  if (req.method !== "POST") {
    sendJSON(res, 405, { error: "Method not allowed, use POST" });
    return;
  }
  const body = await parseBody(req);
  let payload;
  try {
    payload = JSON.parse(body.toString("utf-8"));
  } catch (_) {
    sendJSON(res, 400, { error: "Invalid JSON body" });
    return;
  }

  const newConfig = {
    onRequest: String(payload.onRequest || ""),
    onResponse: String(payload.onResponse || ""),
    enabled: payload.enabled === true,
  };

  try {
    if (newConfig.onRequest) {
      const testCtx = {
        request: { url: "https://example.com", method: "GET", headers: {}, body: Buffer.alloc(0) },
        setHeader: () => {},
        removeHeader: () => {},
        setBody: () => {},
      };
      const testResult = runScript(newConfig.onRequest, testCtx);
      if (testResult.error) throw new Error(`onRequest script error: ${testResult.error}`);
    }
    if (newConfig.onResponse) {
      const testCtx = {
        request: {},
        response: { statusCode: 200, headers: {}, body: Buffer.alloc(0) },
        setStatusCode: () => {},
        setResponseHeader: () => {},
        removeResponseHeader: () => {},
        setResponseBody: () => {},
      };
      const testResult = runScript(newConfig.onResponse, testCtx);
      if (testResult.error) throw new Error(`onResponse script error: ${testResult.error}`);
    }
  } catch (e) {
    sendJSON(res, 400, { error: "Script validation failed", detail: e.message });
    return;
  }

  saveScriptsConfig(newConfig);
  sendJSON(res, 200, { success: true, config: newConfig });
}

async function handleRateLimitGet(req, res) {
  const stats = [];
  for (const [ip, bucket] of rateBuckets.entries()) {
    stats.push({ ip, count: bucket.count, tokens: bucket.tokens });
  }
  sendJSON(res, 200, {
    ...rateLimitConfig,
    stats: stats.slice(0, 100),
    activeClients: rateBuckets.size,
  });
}

async function handleRateLimitSet(req, res) {
  if (req.method !== "POST") {
    sendJSON(res, 405, { error: "Method not allowed, use POST" });
    return;
  }
  const body = await parseBody(req);
  let payload;
  try {
    payload = JSON.parse(body.toString("utf-8"));
  } catch (_) {
    sendJSON(res, 400, { error: "Invalid JSON body" });
    return;
  }

  const newConfig = {
    enabled: payload.enabled !== false,
    maxRequestsPerMinute: Math.max(1, parseInt(payload.maxRequestsPerMinute) || 100),
    maxBurst: Math.max(1, parseInt(payload.maxBurst) || 20),
    whitelist: Array.isArray(payload.whitelist) ? payload.whitelist : ["127.0.0.1", "::1"],
  };

  saveRateLimitConfig(newConfig);
  sendJSON(res, 200, { success: true, config: newConfig });
}

const server = http.createServer(async (req, res) => {
  const pathname = url.parse(req.url).pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, buildCORSHeaders(req));
    res.end();
    return;
  }

  if (pathname === "/proxy" || pathname === "/proxy/") {
    await handleProxy(req, res);
  } else if (pathname === "/replay" || pathname === "/replay/") {
    await handleReplay(req, res);
  } else if (pathname === "/failed" || pathname === "/failed/") {
    handleFailedList(req, res);
  } else if (pathname === "/health" || pathname === "/") {
    handleHealth(req, res);
  } else if (pathname === "/scripts" || pathname === "/scripts/") {
    if (req.method === "GET") await handleScriptsGet(req, res);
    else if (req.method === "POST") await handleScriptsSet(req, res);
    else sendJSON(res, 405, { error: "Method not allowed" });
  } else if (pathname === "/ratelimit" || pathname === "/ratelimit/") {
    if (req.method === "GET") await handleRateLimitGet(req, res);
    else if (req.method === "POST") await handleRateLimitSet(req, res);
    else sendJSON(res, 405, { error: "Method not allowed" });
  } else {
    sendJSON(res, 404, { error: "Not found", endpoints: ["/proxy?url=...", "/replay", "/failed", "/health", "/scripts", "/ratelimit"] });
  }
});

server.listen(PORT, () => {
  console.log(`[${getTimestamp()}] CORS Proxy Server running on http://localhost:${PORT}`);
  console.log(`  POST/GET /proxy?url=<target>  - Forward request with CORS headers`);
  console.log(`  POST     /replay               - Replay a failed request`);
  console.log(`  GET      /failed               - List all failed requests`);
  console.log(`  GET/POST /scripts              - Get/set onRequest/onResponse scripts`);
  console.log(`  GET/POST /ratelimit            - Get/set rate limit configuration`);
  console.log(`  GET      /health               - Health check`);
});
