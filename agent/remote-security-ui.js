"use strict";

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderSecurityPage({ handle, totpEnabled }) {
  const safeHandle = escapeHtml(handle || "cluster");
  const statusBadge = totpEnabled ? "2FA Enabled (Authenticator App)" : "2FA Not Configured";
  const badgeClass = totpEnabled ? "badge ok" : "badge warn";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Pocket Cloud — Remote Security</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    background: #0a0f18;
    color: #e6edf7;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    padding: 24px 16px 48px;
  }
  .wrap { max-width: 640px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }
  .topbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  h1 { margin: 0; font-size: 1.4rem; letter-spacing: -0.01em; }
  h2 { margin: 0 0 8px; font-size: 1.05rem; }
  p { margin: 0 0 14px; color: #9cb0cc; font-size: 0.92rem; line-height: 1.45; }
  .card {
    background: #121a29;
    border: 1px solid #24324a;
    border-radius: 14px;
    padding: 22px;
  }
  .badge {
    display: inline-block;
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 0.78rem;
    font-weight: 600;
    margin-bottom: 12px;
  }
  .badge.ok { background: rgba(34, 197, 94, 0.16); color: #86efac; border: 1px solid rgba(34, 197, 94, 0.35); }
  .badge.warn { background: rgba(245, 158, 11, 0.14); color: #fcd34d; border: 1px solid rgba(245, 158, 11, 0.35); }
  .field { margin-bottom: 14px; }
  label { display: block; margin-bottom: 6px; font-size: 0.84rem; font-weight: 600; color: #c2d1e5; }
  input {
    width: 100%;
    padding: 10px 12px;
    border-radius: 9px;
    border: 1px solid #2b3c58;
    background: #0c1320;
    color: #f4f7fc;
    font-size: 0.96rem;
  }
  .row { display: flex; gap: 10px; flex-wrap: wrap; }
  button, a.btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 10px 16px;
    border: 0;
    border-radius: 9px;
    font-size: 0.92rem;
    font-weight: 600;
    cursor: pointer;
    text-decoration: none;
  }
  .btn-primary { background: #2f7df6; color: #fff; }
  .btn-primary:hover { background: #468dfb; }
  .btn-secondary { background: #1d2a40; color: #dbe7f8; border: 1px solid #2e4261; }
  .btn-danger { background: #b91c1c; color: #fff; }
  .qr-stage { display: none; margin-top: 16px; flex-direction: column; align-items: flex-start; gap: 12px; }
  .qr-stage.show { display: flex; }
  .qr-frame {
    background: #ffffff;
    padding: 16px;
    border-radius: 12px;
    display: inline-flex;
  }
  .qr-frame img { display: block; width: 260px; height: 260px; }
  code.secret {
    display: block;
    width: 100%;
    padding: 10px 12px;
    border-radius: 8px;
    background: #090e17;
    border: 1px solid #233046;
    color: #9dd1ff;
    font-size: 0.86rem;
    word-break: break-all;
  }
  .msg {
    margin-top: 12px;
    padding: 10px 12px;
    border-radius: 8px;
    font-size: 0.88rem;
    display: none;
  }
  .msg.show { display: block; }
  .msg.err { background: rgba(239, 68, 68, 0.14); border: 1px solid rgba(239, 68, 68, 0.4); color: #fca5a5; }
  .msg.ok { background: rgba(34, 197, 94, 0.14); border: 1px solid rgba(34, 197, 94, 0.4); color: #86efac; }
  .hidden { display: none; }
</style>
</head>
<body>
  <main class="wrap">
    <div class="topbar">
      <h1>Remote Security (${safeHandle})</h1>
      <div class="row">
        <a class="btn btn-secondary" href="/">Back to Cluster UI</a>
        <button id="logout-btn" class="btn-secondary" type="button">Sign Out</button>
      </div>
    </div>

    <section class="card">
      <div id="totp-badge" class="${badgeClass}">${statusBadge}</div>
      <h2>Authenticator App 2FA (QR Code)</h2>
      <p>Scan with Apple Passwords, 1Password, Google Authenticator, or any TOTP app to require a 6-digit code alongside your passphrase.</p>

      <div id="totp-setup-panel" class="${totpEnabled ? "hidden" : ""}">
        <button id="gen-qr-btn" class="btn-primary" type="button">Generate Authenticator QR Code</button>
        <div id="qr-stage" class="qr-stage">
          <div class="qr-frame">
            <img id="qr-img" width="260" height="260" alt="Authenticator 2FA QR Code" />
          </div>
          <label for="manual-secret">Manual Setup Key (if not scanning camera QR)</label>
          <code id="manual-secret" class="secret"></code>
          <form id="verify-totp-form">
            <div class="field">
              <label for="verify-code">Enter 6-digit code from your app to activate</label>
              <input id="verify-code" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" required />
            </div>
            <button class="btn-primary" type="submit">Verify &amp; Enable 2FA</button>
          </form>
        </div>
      </div>

      <div id="totp-disable-panel" class="${totpEnabled ? "" : "hidden"}">
        <form id="disable-totp-form">
          <div class="field">
            <label for="disable-passphrase">Confirm Current Passphrase to Disable 2FA</label>
            <input id="disable-passphrase" type="password" autocomplete="current-password" minlength="16" required />
          </div>
          <button class="btn-danger" type="submit">Disable Authenticator 2FA</button>
        </form>
      </div>
      <div id="totp-msg" class="msg" role="status"></div>
    </section>

    <section class="card">
      <h2>Change Remote Passphrase</h2>
      <p>Updating your passphrase keeps this browser signed in and revokes all other remote sessions immediately.</p>
      <form id="passphrase-form">
        <div class="field">
          <label for="cur-pass">Current Passphrase</label>
          <input id="cur-pass" type="password" autocomplete="current-password" minlength="16" required />
        </div>
        <div class="field">
          <label for="new-pass">New Passphrase (minimum 16 characters)</label>
          <input id="new-pass" type="password" autocomplete="new-password" minlength="16" required />
        </div>
        <div class="field">
          <label for="conf-pass">Confirm New Passphrase</label>
          <input id="conf-pass" type="password" autocomplete="new-password" minlength="16" required />
        </div>
        <button class="btn-primary" type="submit">Update Passphrase</button>
      </form>
      <div id="pass-msg" class="msg" role="status"></div>
    </section>

    <section class="card">
      <h2>Active Remote Sessions</h2>
      <p>Sign out every browser and phone logged in via *.pocket-cloud.dev right away.</p>
      <button id="revoke-btn" class="btn-danger" type="button">Revoke All Remote Sessions</button>
      <div id="revoke-msg" class="msg" role="status"></div>
    </section>
  </main>
  <script>
  (function () {
    function showMsg(el, text, ok) {
      el.textContent = text;
      el.className = "msg show " + (ok ? "ok" : "err");
    }
    const totpMsg = document.getElementById("totp-msg");
    const passMsg = document.getElementById("pass-msg");
    const revokeMsg = document.getElementById("revoke-msg");
    const qrStage = document.getElementById("qr-stage");
    const qrImg = document.getElementById("qr-img");
    const manualSecret = document.getElementById("manual-secret");

    document.getElementById("gen-qr-btn").addEventListener("click", async () => {
      totpMsg.className = "msg";
      const res = await fetch("/_remote/api/totp/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        return showMsg(totpMsg, data.error || "Failed to generate QR code", false);
      }
      qrImg.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(data.qrSvg);
      manualSecret.textContent = data.secretBase32;
      qrStage.classList.add("show");
    });

    document.getElementById("verify-totp-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const code = document.getElementById("verify-code").value.trim();
      const res = await fetch("/_remote/api/totp/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        return showMsg(totpMsg, data.error || "Verification failed", false);
      }
      document.getElementById("totp-badge").textContent = "2FA Enabled (Authenticator App)";
      document.getElementById("totp-badge").className = "badge ok";
      document.getElementById("totp-setup-panel").classList.add("hidden");
      document.getElementById("totp-disable-panel").classList.remove("hidden");
      showMsg(totpMsg, "Authenticator 2FA verified and enabled.", true);
    });

    document.getElementById("disable-totp-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const passphrase = document.getElementById("disable-passphrase").value;
      const res = await fetch("/_remote/api/totp/disable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passphrase }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        return showMsg(totpMsg, data.error || "Failed to disable 2FA", false);
      }
      document.getElementById("totp-badge").textContent = "2FA Not Configured";
      document.getElementById("totp-badge").className = "badge warn";
      document.getElementById("totp-disable-panel").classList.add("hidden");
      document.getElementById("totp-setup-panel").classList.remove("hidden");
      qrStage.classList.remove("show");
      showMsg(totpMsg, "Authenticator 2FA disabled.", true);
    });

    document.getElementById("passphrase-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const currentPassphrase = document.getElementById("cur-pass").value;
      const newPassphrase = document.getElementById("new-pass").value;
      const confirmPassphrase = document.getElementById("conf-pass").value;
      if (newPassphrase !== confirmPassphrase) {
        return showMsg(passMsg, "New passphrases do not match.", false);
      }
      const res = await fetch("/_remote/api/passphrase", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassphrase, newPassphrase }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        return showMsg(passMsg, data.error || "Failed to update passphrase", false);
      }
      document.getElementById("passphrase-form").reset();
      showMsg(passMsg, "Passphrase updated; all other sessions revoked.", true);
    });

    document.getElementById("revoke-btn").addEventListener("click", async () => {
      const res = await fetch("/_remote/api/revoke-all", { method: "POST" });
      if (res.ok) {
        window.location.assign("/_remote/login");
      } else {
        showMsg(revokeMsg, "Failed to revoke sessions.", false);
      }
    });

    document.getElementById("logout-btn").addEventListener("click", async () => {
      await fetch("/_remote/api/logout", { method: "POST" });
      window.location.assign("/_remote/login");
    });
  })();
  </script>
</body>
</html>`;
}

module.exports = {
  renderSecurityPage,
};
