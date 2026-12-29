(function () {
  "use strict";

  const { el, showToast, copyTextToClipboard } = window.PocketUI;
  const params = new URLSearchParams(window.location.search);
  const sessionToken = params.get("token") || "";
  let currentEmail = "blog@example.com";

  async function apiFetch(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: {
        "Content-Type": "application/json",
        "X-Onboard-Token": sessionToken,
        ...(opts.headers || {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function renderState(data) {
    currentEmail = data.email || currentEmail;
    const emailEl = document.getElementById("signupEmailCode");
    if (emailEl) emailEl.textContent = currentEmail;

    const progEl = document.getElementById("checklistProgressPill");
    if (progEl && data.checklistProgress) {
      const done = Number(data.checklistProgress.done || 0);
      const total = Number(data.checklistProgress.total || 10);
      progEl.textContent = `Setup: ${done}/${total} done`;
      progEl.className = done >= total ? "ob-pill ok" : "ob-pill";
    }

    const clLink = document.getElementById("checklistSheetLink");
    if (clLink) {
      if (data.checklistUrl) {
        clLink.href = data.checklistUrl;
        clLink.classList.remove("hidden");
      } else {
        clLink.classList.add("hidden");
      }
    }

    const wbLink = document.getElementById("workbenchSheetLink");
    if (wbLink) {
      if (data.workbenchUrl) {
        wbLink.href = data.workbenchUrl;
        wbLink.classList.remove("hidden");
      } else {
        wbLink.classList.add("hidden");
      }
    }

    const vaultLink = document.getElementById("vaultSheetLink");
    if (vaultLink && data.vaultUrl) {
      vaultLink.href = data.vaultUrl;
    }

    const inPill = document.getElementById("status-indexnow");
    const inMsg = document.getElementById("indexNowStatusMsg");
    if (inPill && data.indexNow) {
      if (data.indexNow.verified) {
        inPill.textContent = `Verified (${data.indexNow.keyMasked})`;
        inPill.className = "ob-pill ok";
        if (inMsg) inMsg.textContent = `Live endpoint: ${data.indexNow.keyUrl}`;
      } else if (data.indexNow.configured) {
        inPill.textContent = `Key Saved (${data.indexNow.keyMasked})`;
        inPill.className = "ob-pill";
        if (inMsg) inMsg.textContent = `Set INDEXNOW_KEY in Waymark env and re-verify ${data.indexNow.keyUrl}`;
      } else {
        inPill.textContent = "Not Configured";
        inPill.className = "ob-pill";
        if (inMsg) inMsg.textContent = "";
      }
    }

    for (const platform of ["bluesky", "devto", "hashnode"]) {
      const info = data.platforms?.[platform] || {};
      const pill = document.getElementById(`status-${platform}`);
      if (!pill) continue;
      if (info.connected) {
        pill.textContent = info.identity ? `Connected (${info.identity})` : "Connected";
        pill.className = "ob-pill ok";
      } else {
        pill.textContent = "Needs API Key";
        pill.className = "ob-pill";
      }
    }

    const resWrap = document.getElementById("crossPostResults");
    if (resWrap && Array.isArray(data.ledgerEntries) && data.ledgerEntries.length > 0 && resWrap.childElementCount === 0) {
      for (const entry of data.ledgerEntries.slice(-6)) {
        resWrap.appendChild(
          el("div", { className: "ob-result-row" }, [
            el("strong", { textContent: `[${entry.platform}] ` }),
            el("span", { textContent: `${entry.title} — ` }),
            el("a", { href: entry.remoteUrl, target: "_blank", rel: "noopener", textContent: entry.remoteUrl }),
          ])
        );
      }
    }
  }

  async function refreshState() {
    try {
      const data = await apiFetch("./api/state");
      renderState(data);
    } catch (err) {
      showToast(`Failed to load state: ${err.message}`, "error");
    }
  }

  document.getElementById("copyEmailBtn").addEventListener("click", async () => {
    await copyTextToClipboard(currentEmail);
    showToast(`Copied ${currentEmail}`);
  });

  document.querySelectorAll("[data-copy-pass]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const platform = btn.dataset.copyPass;
      try {
        const data = await apiFetch("./api/account-password", {
          method: "POST",
          body: JSON.stringify({ platform }),
        });
        await copyTextToClipboard(data.password);
        showToast(`Copied ${platform} Vault password`);
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });

  async function bindForm(platform, getPayload) {
    const form = document.getElementById(`form-${platform}`);
    if (!form) return;
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const submitBtn = form.querySelector("button[type='submit']");
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Verifying…";
      }
      try {
        const payload = getPayload();
        const res = await apiFetch("./api/connect", {
          method: "POST",
          body: JSON.stringify({ platform, ...payload }),
        });
        showToast(`${platform} verified & encrypted in Waymark Vault`);
        if (res.state) renderState(res.state);
        else await refreshState();
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "Save to Vault & Verify";
        }
      }
    });
  }

  bindForm("bluesky", () => ({
    handle: document.getElementById("bluesky-handle").value.trim(),
    token: document.getElementById("bluesky-token").value.trim(),
  }));

  bindForm("devto", () => ({
    token: document.getElementById("devto-token").value.trim(),
  }));

  bindForm("hashnode", () => ({
    token: document.getElementById("hashnode-token").value.trim(),
    publicationId: document.getElementById("hashnode-pubid").value.trim(),
  }));

  const indexNowBtn = document.getElementById("setupIndexNowBtn");
  if (indexNowBtn) {
    indexNowBtn.addEventListener("click", async () => {
      indexNowBtn.disabled = true;
      indexNowBtn.textContent = "Verifying…";
      try {
        const res = await apiFetch("./api/indexnow/setup", {
          method: "POST",
          body: JSON.stringify({}),
        });
        if (res.state) renderState(res.state);
        if (res.verified) {
          showToast("IndexNow key verified and synced to Waymark checklist");
        } else {
          showToast(`IndexNow key saved (${res.key}). Restart Waymark with INDEXNOW_KEY=${res.key} then click Verify again.`);
        }
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        indexNowBtn.disabled = false;
        indexNowBtn.textContent = "Setup / Verify IndexNow Key";
      }
    });
  }

  document.getElementById("crossPostLatestBtn").addEventListener("click", async () => {
    const btn = document.getElementById("crossPostLatestBtn");
    btn.disabled = true;
    btn.textContent = "Cross-Posting…";
    try {
      const res = await apiFetch("./api/crosspost-latest", {
        method: "POST",
        body: JSON.stringify({ latest: 2 }),
      });
      const resWrap = document.getElementById("crossPostResults");
      resWrap.innerHTML = "";
      const cp = res.result?.crossPost || {};
      for (const item of cp.posted || []) {
        resWrap.appendChild(
          el("div", { className: "ob-result-row" }, [
            el("strong", { textContent: `[POSTED · ${item.platform}] ` }),
            el("span", { textContent: `${item.title} — ` }),
            el("a", { href: item.remoteUrl, target: "_blank", rel: "noopener", textContent: item.remoteUrl }),
          ])
        );
      }
      for (const item of cp.skipped || []) {
        resWrap.appendChild(
          el("div", { className: "ob-result-row" }, [
            el("strong", { textContent: `[ALREADY POSTED · ${item.platform}] ` }),
            el("a", { href: item.remoteUrl, target: "_blank", rel: "noopener", textContent: item.remoteUrl }),
          ])
        );
      }
      for (const errItem of cp.errors || []) {
        resWrap.appendChild(
          el("div", { className: "ob-result-row" }, [
            el("strong", { textContent: `[ERROR · ${errItem.platform}] ` }),
            el("span", { textContent: errItem.error }),
          ])
        );
      }
      showToast(`Cross-post complete (posted=${(cp.posted || []).length}, skipped=${(cp.skipped || []).length})`);
      await refreshState();
    } catch (err) {
      showToast(`Cross-post failed: ${err.message}`, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "Cross-Post Latest 2 Articles Now";
    }
  });

  refreshState();
})();
