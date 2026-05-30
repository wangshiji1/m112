const DEFAULT_PROXY_URL = "http://localhost:9900";

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get("proxyUrl", (data) => {
    if (!data.proxyUrl) {
      chrome.storage.local.set({ proxyUrl: DEFAULT_PROXY_URL, enabled: true });
    }
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "PROXY_REQUEST") {
    handleProxyRequest(message.payload)
      .then((result) => sendResponse({ success: true, data: result }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "REPLAY_REQUEST") {
    handleReplayRequest(message.payload)
      .then((result) => sendResponse({ success: true, data: result }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "GET_FAILED") {
    handleGetFailed()
      .then((result) => sendResponse({ success: true, data: result }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "GET_SCRIPTS") {
    handleGetScripts()
      .then((result) => sendResponse({ success: true, data: result }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "SET_SCRIPTS") {
    handleSetScripts(message.payload)
      .then((result) => sendResponse({ success: true, data: result }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "GET_RATELIMIT") {
    handleGetRateLimit()
      .then((result) => sendResponse({ success: true, data: result }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "SET_RATELIMIT") {
    handleSetRateLimit(message.payload)
      .then((result) => sendResponse({ success: true, data: result }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }
});

async function getProxyUrl() {
  return new Promise((resolve) => {
    chrome.storage.local.get("proxyUrl", (data) => {
      resolve(data.proxyUrl || DEFAULT_PROXY_URL);
    });
  });
}

function base64ToArrayBuffer(base64) {
  const binaryString = atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes.buffer;
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const len = bytes.length;
  const chunks = [];
  const chunkSize = 8192;
  for (let i = 0; i < len; i += chunkSize) {
    chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize)));
  }
  return btoa(chunks.join(""));
}

async function handleProxyRequest(payload) {
  const proxyUrl = await getProxyUrl();
  const { url: targetUrl, method, headers, body, isBinary, contentType } = payload;
  const proxyTarget = `${proxyUrl}/proxy?url=${encodeURIComponent(targetUrl)}`;

  const fetchOptions = {
    method: method || "GET",
    headers: { ...headers },
  };

  if (contentType) {
    fetchOptions.headers["Content-Type"] = contentType;
    delete fetchOptions.headers["content-type"];
  } else if (!fetchOptions.headers["Content-Type"] && !fetchOptions.headers["content-type"] && !isBinary) {
    fetchOptions.headers["Content-Type"] = "application/json";
  }

  if (body && method !== "GET" && method !== "HEAD") {
    if (isBinary) {
      fetchOptions.body = base64ToArrayBuffer(body);
    } else {
      fetchOptions.body = typeof body === "string" ? body : JSON.stringify(body);
    }
  }

  const response = await fetch(proxyTarget, fetchOptions);
  const responseContentType = response.headers.get("content-type") || "";
  const isBinaryResponse = !responseContentType.includes("text") &&
                          !responseContentType.includes("json") &&
                          !responseContentType.includes("javascript") &&
                          !responseContentType.includes("xml") &&
                          !responseContentType.includes("html") &&
                          responseContentType !== "";

  let responseBody;
  if (isBinaryResponse) {
    const buffer = await response.arrayBuffer();
    responseBody = arrayBufferToBase64(buffer);
  } else if (responseContentType.includes("application/json")) {
    responseBody = await response.json();
  } else {
    responseBody = await response.text();
  }

  const responseHeaders = {};
  response.headers.forEach((v, k) => {
    responseHeaders[k] = v;
  });

  return {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
    body: responseBody,
    isBinary: isBinaryResponse,
  };
}

async function handleReplayRequest(payload) {
  const proxyUrl = await getProxyUrl();
  const replayUrl = `${proxyUrl}/replay`;

  const response = await fetch(replayUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  return await response.json();
}

async function handleGetFailed() {
  const proxyUrl = await getProxyUrl();
  const failedUrl = `${proxyUrl}/failed`;

  const response = await fetch(failedUrl);
  return await response.json();
}

async function handleGetScripts() {
  const proxyUrl = await getProxyUrl();
  const scriptsUrl = `${proxyUrl}/scripts`;

  const response = await fetch(scriptsUrl);
  return await response.json();
}

async function handleSetScripts(payload) {
  const proxyUrl = await getProxyUrl();
  const scriptsUrl = `${proxyUrl}/scripts`;

  const response = await fetch(scriptsUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return await response.json();
}

async function handleGetRateLimit() {
  const proxyUrl = await getProxyUrl();
  const rateUrl = `${proxyUrl}/ratelimit`;

  const response = await fetch(rateUrl);
  return await response.json();
}

async function handleSetRateLimit(payload) {
  const proxyUrl = await getProxyUrl();
  const rateUrl = `${proxyUrl}/ratelimit`;

  const response = await fetch(rateUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return await response.json();
}
