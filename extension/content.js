(function () {
  const SCRIPT_ID = "cors-proxy-inject";

  if (document.documentElement.hasAttribute(SCRIPT_ID)) return;
  document.documentElement.setAttribute(SCRIPT_ID, "1");

  function isCrossOrigin(requestUrl) {
    try {
      const u = new URL(requestUrl, location.href);
      return u.origin !== location.origin;
    } catch (_) {
      return false;
    }
  }

  function shouldIntercept(requestUrl) {
    if (!requestUrl) return false;
    try {
      const u = new URL(requestUrl, location.href);
      if (u.protocol === "chrome-extension:") return false;
      if (u.protocol === "blob:") return false;
      if (u.protocol === "data:") return false;
    } catch (_) {
      return false;
    }
    return isCrossOrigin(requestUrl);
  }

  function sendToBackground(payload) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: "PROXY_REQUEST", payload }, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (!response) {
          reject(new Error("No response from background"));
          return;
        }
        if (response.success) {
          resolve(response.data);
        } else {
          reject(new Error(response.error || "Proxy request failed"));
        }
      });
    });
  }

  function replayToBackground(payload) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: "REPLAY_REQUEST", payload }, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (!response) {
          reject(new Error("No response from background"));
          return;
        }
        if (response.success) {
          resolve(response.data);
        } else {
          reject(new Error(response.error || "Replay request failed"));
        }
      });
    });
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

  function readBlobAsArrayBuffer(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(blob);
    });
  }

  async function serializeBody(body, headers) {
    if (body == null) return { body: null, contentType: null, isBinary: false };

    if (typeof body === "string") {
      return { body, contentType: headers["Content-Type"] || headers["content-type"] || null, isBinary: false };
    }

    if (body instanceof ArrayBuffer) {
      return {
        body: arrayBufferToBase64(body),
        contentType: headers["Content-Type"] || headers["content-type"] || "application/octet-stream",
        isBinary: true,
      };
    }

    if (body instanceof Uint8Array) {
      return {
        body: arrayBufferToBase64(body.buffer),
        contentType: headers["Content-Type"] || headers["content-type"] || "application/octet-stream",
        isBinary: true,
      };
    }

    if (body instanceof Blob || body instanceof File) {
      const buffer = await readBlobAsArrayBuffer(body);
      return {
        body: arrayBufferToBase64(buffer),
        contentType: body.type || headers["Content-Type"] || headers["content-type"] || "application/octet-stream",
        isBinary: true,
      };
    }

    if (body instanceof FormData) {
      const boundary = "----FormBoundary" + Math.random().toString(36).substr(2, 10);
      const contentType = `multipart/form-data; boundary=${boundary}`;
      const parts = [];
      const dashBoundary = `--${boundary}`;
      const ending = `--${boundary}--\r\n`;

      for (const [name, value] of body.entries()) {
        const partHeaders = [`${dashBoundary}\r\n`, `Content-Disposition: form-data; name="${name}"`];
        if (value instanceof File) {
          partHeaders.push(`; filename="${encodeURIComponent(value.name)}"`);
          partHeaders.push(`\r\nContent-Type: ${value.type || "application/octet-stream"}`);
        }
        partHeaders.push("\r\n\r\n");
        parts.push(new Blob(partHeaders));

        if (value instanceof File) {
          parts.push(value);
        } else {
          parts.push(new Blob([String(value)]));
        }
        parts.push(new Blob(["\r\n"]));
      }
      parts.push(new Blob([ending]));

      const combined = new Blob(parts);
      const buffer = await readBlobAsArrayBuffer(combined);

      return {
        body: arrayBufferToBase64(buffer),
        contentType: contentType,
        isBinary: true,
      };
    }

    if (body instanceof URLSearchParams) {
      return {
        body: body.toString(),
        contentType: headers["Content-Type"] || headers["content-type"] || "application/x-www-form-urlencoded;charset=UTF-8",
        isBinary: false,
      };
    }

    try {
      const json = JSON.stringify(body);
      return {
        body: json,
        contentType: headers["Content-Type"] || headers["content-type"] || "application/json",
        isBinary: false,
      };
    } catch (_) {
      return { body: null, contentType: null, isBinary: false };
    }
  }
  const originalFetch = window.fetch;
  window.fetch = async function (input, init) {
    const requestUrl = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);

    if (shouldIntercept(requestUrl)) {
      const method = (init && init.method) || (input instanceof Request ? input.method : "GET");
      const headers = {};
      if (init && init.headers) {
        if (init.headers instanceof Headers) {
          init.headers.forEach((v, k) => { headers[k] = v; });
        } else if (typeof init.headers === "object") {
          Object.assign(headers, init.headers);
        }
      }

      let bodyData = { body: null, contentType: null, isBinary: false };
      if (init && init.body && method !== "GET" && method !== "HEAD") {
        bodyData = await serializeBody(init.body, headers);
      }

      const payload = {
        url: requestUrl,
        method: method,
        headers: headers,
        body: bodyData.body,
        isBinary: bodyData.isBinary,
      };
      if (bodyData.contentType) {
        payload.contentType = bodyData.contentType;
      }

      return sendToBackground(payload).then((result) => {
        const isBinaryResponse = result.isBinary && result.body;
        let responseBody;
        if (isBinaryResponse) {
          const binaryString = atob(result.body);
          const bytes = new Uint8Array(binaryString.length);
          for (let i = 0; i < binaryString.length; i++) {
            bytes[i] = binaryString.charCodeAt(i);
          }
          responseBody = bytes.buffer;
        } else {
          responseBody = typeof result.body === "string" ? result.body : JSON.stringify(result.body);
        }
        return new Response(responseBody, {
          status: result.status,
          statusText: result.statusText,
          headers: new Headers(result.headers),
        });
      });
    }

    return originalFetch.apply(this, arguments);
  };

  const OriginalXHR = window.XMLHttpRequest;
  const origOpen = OriginalXHR.prototype.open;
  const origSend = OriginalXHR.prototype.send;
  const origSetRequestHeader = OriginalXHR.prototype.setRequestHeader;

  OriginalXHR.prototype.open = function (method, url, async, user, password) {
    this._corsProxyData = {
      method: method,
      url: url,
      isAsync: async !== false,
      headers: {},
      intercepted: shouldIntercept(url),
    };
    return origOpen.apply(this, arguments);
  };

  OriginalXHR.prototype.setRequestHeader = function (name, value) {
    if (this._corsProxyData) {
      this._corsProxyData.headers[name] = value;
    }
    return origSetRequestHeader.apply(this, arguments);
  };

  OriginalXHR.prototype.send = async function (body) {
    if (this._corsProxyData && this._corsProxyData.intercepted) {
      const data = this._corsProxyData;
      const xhr = this;

      let bodyData = { body: null, contentType: null, isBinary: false };
      if (body && data.method !== "GET" && data.method !== "HEAD") {
        bodyData = await serializeBody(body, data.headers);
      }

      const payload = {
        url: data.url,
        method: data.method,
        headers: data.headers,
        body: bodyData.body,
        isBinary: bodyData.isBinary,
      };
      if (bodyData.contentType) {
        payload.contentType = bodyData.contentType;
      }

      sendToBackground(payload)
        .then((result) => {
          Object.defineProperty(xhr, "status", { value: result.status, writable: false });
          Object.defineProperty(xhr, "statusText", { value: result.statusText, writable: false });

          let responseText;
          if (result.isBinary && result.body) {
            const binaryString = atob(result.body);
            const bytes = new Uint8Array(binaryString.length);
            for (let i = 0; i < binaryString.length; i++) {
              bytes[i] = binaryString.charCodeAt(i);
            }
            Object.defineProperty(xhr, "response", { value: bytes.buffer, writable: false });
            responseText = "";
          } else {
            responseText = typeof result.body === "string" ? result.body : JSON.stringify(result.body);
            Object.defineProperty(xhr, "response", { value: responseText, writable: false });
          }
          Object.defineProperty(xhr, "responseText", { value: responseText, writable: false });

          const headerLines = [];
          for (const [k, v] of Object.entries(result.headers)) {
            headerLines.push(`${k}: ${v}`);
          }
          Object.defineProperty(xhr, "getAllResponseHeaders", {
            value: () => headerLines.join("\r\n"),
            writable: false,
          });
          Object.defineProperty(xhr, "getResponseHeader", {
            value: (name) => result.headers[name.toLowerCase()] || result.headers[name] || null,
            writable: false,
          });
          Object.defineProperty(xhr, "readyState", { value: 4, writable: false });

          if (xhr.onreadystatechange) xhr.onreadystatechange(new Event("readystatechange"));
          if (xhr.onload) xhr.onload(new Event("load"));
          if (xhr.onloadend) xhr.onloadend(new Event("loadend"));
          xhr.dispatchEvent(new Event("load"));
          xhr.dispatchEvent(new Event("loadend"));
        })
        .catch((err) => {
          Object.defineProperty(xhr, "status", { value: 0, writable: false });
          Object.defineProperty(xhr, "readyState", { value: 4, writable: false });

          if (xhr.onerror) xhr.onerror(new Event("error"));
          xhr.dispatchEvent(new Event("error"));
          if (xhr.onloadend) xhr.onloadend(new Event("loadend"));
        });

      return;
    }

    return origSend.apply(this, arguments);
  };

  window.__corsProxy = {
    replay: function (payload) {
      return replayToBackground(payload);
    },
    isCrossOrigin: isCrossOrigin,
  };

  console.log("[CORS Proxy Helper] Content script loaded - intercepting cross-origin requests");
})();
