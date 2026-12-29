# YouTube OAuth Auto-Flow, Promo Traffic Links & Publishing

## 1. Zero-Friction YouTube OAuth Auto-Flow

Video Studio (`apps/video-studio/lib/youtube-publisher.js`) handles Google OAuth without exposing client secrets:
- **Check connection & auto-discovered client:**
  `./scripts/clusterctl video youtube-status` (or `GET /api/youtube/status`).
  Automatically discovers local Google OAuth desktop/web credentials (`~/.config/gcloud/waymark-oauth-token.json`, env vars, or saved `~/.cluster/youtube-upload-oauth.json`).
- **Connect once (if `connected: false`):**
  `./scripts/clusterctl video youtube-connect` (or `POST /api/youtube/connect` / Video Studio **YouTube** modal).
  Opens a local callback listener (`http://localhost:3000/auth/callback` for discovered clients or `http://127.0.0.1:48731/oauth2callback`).
- **Authorizing from a phone or remote machine:**
  After clicking **Allow**, copy the redirected `http://localhost:3000/auth/callback?state=...&code=...` URL and submit it via:
  `./scripts/clusterctl video youtube-exchange "<callback-url>"`
  or `POST /api/youtube/exchange-code` with `{ "codeOrUrl": "..." }`.

## 2. Automatic Above-the-Fold Traffic Links, Hashtags & Closing Loop

`buildVideoDescription()` and `buildVideoTags()` automatically format the hook paragraph, **above-the-fold** `Links & Resources:` block (`Project Repository`, `Full Companion Article`, `Watch Next` / `relatedVideoUrl`, `meta.links`, and `defaultLinks`), YouTube Chapters (`chapters.txt`), the **`100% Agentic`** production transparency disclosure (`AGENTIC_DISCLOSURE_LINE`), and 3 focused `#hashtags` (`#Shorts` + 3 tags for `9:16`). Both `publishDraft()` and `updateVideoMetadata()` set `defaultLanguage: "en"`, `defaultAudioLanguage: "en"`, and `status.containsSyntheticMedia: true` (with automatic retry fallback if rejected).

Verify packaging before upload or update:
```bash
./scripts/clusterctl video packaging <projectId> --strict
./scripts/clusterctl video render-thumbnail <projectId>
```

The closing-loop branding (`~/.cluster/video-config.json` → `creatorBrand`: `githubHandle`, `defaultRepoUrl` defaulting to `https://github.com/tekjanson/pocket-cloud-video-studio`, `spokenHandle`, `siteUrl`, `tagline`) ensures every video both **says** and **shows** your GitHub handle or full repo URL on screen at the end to close the loop even before YouTube Advanced Features turns description links clickable.

Inspect or update global promo links & creator branding anytime:
```bash
curl -sf http://127.0.0.1:4700/video-studio/api/config/links
curl -sf http://127.0.0.1:4700/video-studio/api/config/brand
curl -sf -X PUT http://127.0.0.1:4700/video-studio/api/config/brand \
  -H 'Content-Type: application/json' \
  -d '{"githubHandle":"your-handle","defaultRepoUrl":"https://github.com/your-handle/repo","spokenHandle":"spoken pronunciation"}'
curl -sf -X PUT http://127.0.0.1:4700/video-studio/api/config/links \
  -H 'Content-Type: application/json' \
  -d '{"links":[{"label":"Blog","url":"https://example.com/blog"},{"label":"Repository","url":"https://github.com/example/repo"}]}'
```

## 3. Publishing & Live Post-Upload Metadata Updates

- **Pre-publish packaging hard gate:** `POST /api/projects/<projectId>/publish/youtube` automatically runs `auditYouTubePackaging` and rejects uploads with HTTP `400` if `packaging.failCount > 0` (e.g., repeated `"I <verb>..."` opener across the last 5 videos, unsafe local/preview links, or >180s Short), unless `force: true` / `--force` is passed.
- **Safety invariant:** Never upload or flip a video to `public` without explicit user consent. Default to `unlisted`:
  `./scripts/clusterctl video publish <projectId> --privacy unlisted`
  When explicitly approved for public release:
  `./scripts/clusterctl video publish <projectId> --privacy public --allow-public`
- **Update live metadata & thumbnail without re-uploading** (adds/updates `title`, `description`, `tags`, `hashtags`, `blogUrl`, `repoUrl`, `relatedVideoUrl`, `links`, and re-uploads `thumbnail.png` by default):
  `./scripts/clusterctl video update-youtube <projectId> --title "<title>" --blog-url "<url>" --repo-url "<url>" --rerender-thumbnail`
  or `PATCH /api/projects/<projectId>/publish/youtube` (returns `thumbnailUpdated: true, warnings: []`).
- **Clickable description links note:** New channels require YouTube Studio → *Settings → Channel → Feature eligibility → Advanced features* verification before YouTube turns external `https://...` links in video descriptions clickable (even after the API saves the full URL).

## 4. Waymark Workbench, Knowledge Graph & Public Repo Export

- **Sync Waymark Video Content Workbench:**
  `./scripts/clusterctl video workbench-sync`
- **Sync Knowledge Graph after shipping:**
  `./scripts/clusterctl graph sync`
- **Verify standalone public repo readiness (when showcasing an app):**
  `./scripts/export-public.sh --profile app:<app-name> --verify`
