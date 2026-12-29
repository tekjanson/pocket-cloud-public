(function () {
  "use strict";

  const match = window.location.pathname.match(/\/drop\/([A-Za-z0-9_-]+)/);
  const token = match ? match[1] : "";

  const targetBadge = document.getElementById("target-badge");
  const expiryBadge = document.getElementById("expiry-badge");
  const reasonText = document.getElementById("reason-text");
  const statusBanner = document.getElementById("status-banner");
  const form = document.getElementById("drop-form");
  const usernameInput = document.getElementById("username-input");
  const passwordInput = document.getElementById("password-input");
  const toggleBtn = document.getElementById("toggle-vis-btn");
  const submitBtn = document.getElementById("submit-btn");

  function showStatus(kind, message) {
    statusBanner.className = "status-banner " + (kind === "ok" ? "status-ok" : "status-error");
    statusBanner.textContent = message;
  }

  function disableForm(label) {
    usernameInput.disabled = true;
    passwordInput.disabled = true;
    toggleBtn.disabled = true;
    submitBtn.disabled = true;
    if (label) submitBtn.textContent = label;
  }

  function formatRemaining(expiresAt) {
    const ms = Number(expiresAt || 0) - Date.now();
    if (!Number.isFinite(ms) || ms <= 0) return "Expired";
    const mins = Math.ceil(ms / 60000);
    return `Expires in ~${mins} min`;
  }

  toggleBtn.addEventListener("click", () => {
    const showing = passwordInput.type === "text";
    passwordInput.type = showing ? "password" : "text";
    toggleBtn.textContent = showing ? "Show" : "Hide";
    toggleBtn.setAttribute("aria-pressed", showing ? "false" : "true");
    passwordInput.focus();
  });

  async function loadMetadata() {
    if (!token) {
      showStatus("error", "Invalid secret drop URL (missing token).");
      disableForm("Invalid Link");
      return;
    }
    try {
      const res = await fetch(`../api/drop/${encodeURIComponent(token)}/meta`, {
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Unable to load secret drop metadata");
      }

      const svc = data.serviceId ? ` (${data.serviceId})` : "";
      targetBadge.textContent = `${data.site || "Secret"}${svc}`;
      expiryBadge.textContent = formatRemaining(data.expiresAt);

      if (data.reason) {
        reasonText.textContent = data.reason;
      }
      if (data.username && !usernameInput.value) {
        usernameInput.value = data.username;
      }
      if (data.status && data.status !== "pending") {
        showStatus("error", `This one-time link is ${data.status} and can no longer be used.`);
        disableForm("Link Closed");
      }
    } catch (err) {
      showStatus("error", err && err.message ? err.message : "Failed to load metadata.");
      disableForm("Unavailable");
    }
  }

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (!token) return;

    const password = passwordInput.value;
    const username = usernameInput.value.trim();
    if (!password || !password.trim()) {
      showStatus("error", "Please enter a non-empty password or secret.");
      passwordInput.focus();
      return;
    }

    passwordInput.value = "";
    passwordInput.type = "password";
    toggleBtn.textContent = "Show";
    toggleBtn.setAttribute("aria-pressed", "false");
    submitBtn.disabled = true;
    submitBtn.textContent = "Encrypting & Saving...";

    try {
      const res = await fetch(`../api/drop/${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        cache: "no-store",
        body: JSON.stringify({ username, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `Save failed (HTTP ${res.status})`);
      }

      showStatus(
        "ok",
        `Encrypted with AES-256-GCM and saved to Pocket Cloud Vault (row ${data.rowNumber}: ${data.site}). You can close this tab now.`
      );
      expiryBadge.textContent = "Saved & Locked";
      disableForm("Saved to Vault");
    } catch (err) {
      showStatus("error", err && err.message ? err.message : "Failed to save secret.");
      submitBtn.disabled = false;
      submitBtn.textContent = "Encrypt & Save to Vault";
      passwordInput.focus();
    }
  });

  loadMetadata();
})();
