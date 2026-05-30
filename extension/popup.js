document.addEventListener("DOMContentLoaded", () => {
  const dot = document.getElementById("dot");
  const statusText = document.getElementById("statusText");
  const proxyUrlInput = document.getElementById("proxyUrl");
  const saveBtn = document.getElementById("saveBtn");
  const checkBtn = document.getElementById("checkBtn");
  const settingsBtn = document.getElementById("settingsBtn");
  const failedBtn = document.getElementById("failedBtn");
  const failedList = document.getElementById("failedList");
  const scriptsBadge = document.getElementById("scriptsBadge");
  const scriptsStatus = document.getElementById("scriptsStatus");
  const rateBadge = document.getElementById("rateBadge");
  const rateStatus = document.getElementById("rateStatus");
  const clientsCount = document.getElementById("clientsCount");

  chrome.storage.local.get(["proxyUrl", "enabled"], (data) => {
    proxyUrlInput.value = data.proxyUrl || "http://localhost:9900";
    updateStatus(data.proxyUrl || "http://localhost:9900");
    loadServiceStatus(data.proxyUrl || "http://localhost:9900");
  });

  saveBtn.addEventListener("click", () => {
    const url = proxyUrlInput.value.trim().replace(/\/+$/, "");
    chrome.storage.local.set({ proxyUrl: url }, () => {
      updateStatus(url);
      loadServiceStatus(url);
    });
  });

  checkBtn.addEventListener("click", () => {
    const url = proxyUrlInput.value.trim().replace(/\/+$/, "");
    updateStatus(url);
    loadServiceStatus(url);
  });

  settingsBtn.addEventListener("click", () => {
    chrome.runtime.openOptionsPage();
  });

  failedBtn.addEventListener("click", () => {
    if (failedList.style.display === "none") {
      failedList.style.display = "block";
      failedList.innerHTML = "<div style='font-size:11px;color:#aaa;padding:4px;'>Loading...</div>";

      chrome.runtime.sendMessage({ type: "GET_FAILED" }, (response) => {
        if (chrome.runtime.lastError || !response || !response.success) {
          failedList.innerHTML = "<div style='font-size:11px;color:#ff5252;padding:4px;'>Failed to load</div>";
          return;
        }
        const data = response.data;
        if (!data.requests || data.requests.length === 0) {
          failedList.innerHTML = "<div style='font-size:11px;color:#aaa;padding:4px;'>No failed requests</div>";
          return;
        }
        failedList.innerHTML = "";
        data.requests.forEach((req) => {
          const item = document.createElement("div");
          item.className = "failed-item";
          item.innerHTML = `
            <span class="method">${req.method}</span>
            <span class="url" title="${req.targetUrl}">${req.targetUrl}</span>
            <button class="replay-btn" data-id="${req.id}" data-url="${req.targetUrl}" data-method="${req.method}">Replay</button>
          `;
          failedList.appendChild(item);
        });

        failedList.querySelectorAll(".replay-btn").forEach((btn) => {
          btn.addEventListener("click", () => {
            const payload = {
              id: btn.dataset.id,
              targetUrl: btn.dataset.url,
              method: btn.dataset.method,
            };
            chrome.runtime.sendMessage({ type: "REPLAY_REQUEST", payload }, (res) => {
              if (res && res.success && res.data.replayed) {
                btn.textContent = "OK";
                btn.style.background = "#00e676";
                setTimeout(() => {
                  btn.textContent = "Replay";
                  btn.style.background = "#00d4ff";
                }, 2000);
              } else {
                btn.textContent = "ERR";
                btn.style.background = "#ff5252";
                setTimeout(() => {
                  btn.textContent = "Replay";
                  btn.style.background = "#00d4ff";
                }, 2000);
              }
            });
          });
        });
      });
    } else {
      failedList.style.display = "none";
    }
  });

  function updateStatus(proxyUrl) {
    fetch(`${proxyUrl}/health`)
      .then((r) => r.json())
      .then((data) => {
        dot.className = "dot on";
        statusText.textContent = "Connected";
        if (data.scriptsEnabled) {
          scriptsBadge.className = "status-badge on";
          scriptsStatus.textContent = "ON";
        } else {
          scriptsBadge.className = "status-badge off";
          scriptsStatus.textContent = "OFF";
        }
      })
      .catch(() => {
        dot.className = "dot off";
        statusText.textContent = "Disconnected";
        scriptsBadge.className = "status-badge off";
        scriptsStatus.textContent = "-";
        rateBadge.className = "status-badge off";
        rateStatus.textContent = "-";
        clientsCount.textContent = "-";
      });
  }

  function loadServiceStatus(proxyUrl) {
    chrome.runtime.sendMessage({ type: "GET_RATELIMIT" }, (response) => {
      if (response && response.success) {
        const data = response.data;
        if (data.enabled) {
          rateBadge.className = "status-badge on";
          rateStatus.textContent = data.maxRequestsPerMinute + "/min";
        } else {
          rateBadge.className = "status-badge off";
          rateStatus.textContent = "OFF";
        }
        clientsCount.textContent = data.activeClients || 0;
      }
    });

    chrome.runtime.sendMessage({ type: "GET_SCRIPTS" }, (response) => {
      if (response && response.success) {
        if (response.data.enabled) {
          scriptsBadge.className = "status-badge on";
          scriptsStatus.textContent = "ON";
        } else {
          scriptsBadge.className = "status-badge off";
          scriptsStatus.textContent = "OFF";
        }
      }
    });
  }
});
