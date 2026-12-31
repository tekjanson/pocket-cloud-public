"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createVaultClient } = require("../../shared/vault");

const DEFAULT_LEDGER_PATH = path.join(os.homedir(), ".cluster", "blog-promotions.json");
const TIER1_PLATFORMS = ["bluesky", "devto", "hashnode"];
const HASHNODE_GQL_URL = "https://gql-beta.hashnode.com/";

const VAULT_SERVICE_IDS = {
  bluesky: { api: "blog-bluesky-api", account: "blog-bluesky-account" },
  devto: { api: "blog-devto-api", account: "blog-devto-account" },
  hashnode: { api: "blog-hashnode-api", account: "blog-hashnode-account" },
};

function extractDriveIdFromUri(uri) {
  const s = String(uri || "").trim();
  if (!s) return null;
  const qMatch = s.match(/[?&]id=([a-zA-Z0-9_-]{10,64})/);
  if (qMatch) return qMatch[1];
  const pathMatch = s.match(/\/d\/([a-zA-Z0-9_-]{10,64})/);
  if (pathMatch) return pathMatch[1];
  return null;
}

function formatRunMarkdown(el) {
  const tr = el.textRun;
  if (!tr || !tr.content) return "";
  let raw = tr.content.replace(/\n+$/g, "");
  if (!raw) return "";

  const leadMatch = raw.match(/^\s*/);
  const trailMatch = raw.match(/\s*$/);
  const lead = leadMatch ? leadMatch[0] : "";
  const trail = trailMatch ? trailMatch[0] : "";
  const core = raw.trim();
  if (!core) return raw;

  const style = tr.textStyle || {};
  const font = String(style.weightedFontFamily?.fontFamily || "");
  const isMono = /mono|courier|consolas/i.test(font);
  const linkUrl = style.link?.url || "";

  let formatted = core;
  if (isMono && !formatted.includes("`")) {
    formatted = `\`${formatted}\``;
  } else {
    if (style.bold && style.italic) formatted = `***${formatted}***`;
    else if (style.bold) formatted = `**${formatted}**`;
    else if (style.italic) formatted = `*${formatted}*`;
  }
  if (linkUrl) {
    formatted = `[${formatted}](${linkUrl})`;
  }
  return `${lead}${formatted}${trail}`;
}

function paragraphPlainText(paragraph) {
  return (paragraph?.elements || [])
    .map((el) => el.textRun?.content || "")
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function isCaptionParagraph(paragraph) {
  if (!paragraph || paragraph.bullet) return false;
  const named = paragraph.paragraphStyle?.namedStyleType || "";
  if (named && named !== "NORMAL_TEXT") return false;
  const elements = paragraph.elements || [];
  const hasInlineImage = elements.some((el) => el.inlineObjectElement);
  if (hasInlineImage) return false;
  const text = paragraphPlainText(paragraph);
  if (!text) return false;
  const centered = paragraph.paragraphStyle?.alignment === "CENTER";
  const textRuns = elements.filter((el) => el.textRun && el.textRun.content && el.textRun.content.trim());
  const allItalic = textRuns.length > 0 && textRuns.every((el) => Boolean(el.textRun?.textStyle?.italic));
  return centered || allItalic;
}

/**
 * Convert a Google Docs v1 JSON document into clean Markdown with permanent Drive image URLs
 * and a canonical attribution footer.
 * @param {Object} docJson
 * @param {{ canonicalUrl?: string, rssUrl?: string }} [opts]
 * @returns {string}
 */
function docJsonToMarkdown(docJson, { canonicalUrl = "", rssUrl = "" } = {}) {
  const content = docJson?.body?.content || [];
  const inlineObjects = docJson?.inlineObjects || {};
  const blocks = [];

  for (let i = 0; i < content.length; i++) {
    const p = content[i]?.paragraph;
    if (!p) continue;
    const namedStyle = p.paragraphStyle?.namedStyleType || "";
    if (namedStyle === "HEADING_1") continue;

    const elements = p.elements || [];
    const imageEls = elements.filter((el) => el.inlineObjectElement);
    if (imageEls.length > 0) {
      let caption = "";
      const nextP = content[i + 1]?.paragraph;
      if (isCaptionParagraph(nextP)) {
        caption = paragraphPlainText(nextP);
        i += 1;
      }
      for (const imgEl of imageEls) {
        const objId = imgEl.inlineObjectElement.inlineObjectId;
        const imgProps = inlineObjects[objId]?.inlineObjectProperties?.embeddedObject?.imageProperties || {};
        const rawUri = imgProps.sourceUri || imgProps.contentUri || "";
        const driveId = extractDriveIdFromUri(rawUri);
        const permanentUrl = driveId
          ? `https://drive.google.com/thumbnail?id=${driveId}&sz=w1600`
          : rawUri;
        if (!permanentUrl) continue;
        const alt = caption ? caption.replace(/[\[\]]/g, "") : "Blog illustration";
        blocks.push(caption ? `![${alt}](${permanentUrl})\n*${caption}*` : `![${alt}](${permanentUrl})`);
      }
      continue;
    }

    const line = elements.map(formatRunMarkdown).join("").trim();
    if (!line) continue;

    if (namedStyle === "HEADING_2") {
      blocks.push(`## ${paragraphPlainText(p)}`);
    } else if (namedStyle === "HEADING_3") {
      blocks.push(`### ${paragraphPlainText(p)}`);
    } else if (p.bullet) {
      const prevBullet = Boolean(content[i - 1]?.paragraph?.bullet);
      if (prevBullet && blocks.length > 0) {
        blocks[blocks.length - 1] += `\n- ${line}`;
      } else {
        blocks.push(`- ${line}`);
      }
    } else {
      blocks.push(line);
    }
  }

  if (canonicalUrl) {
    const rssPart = rssUrl ? ` Subscribe via [RSS](${rssUrl}).` : "";
    blocks.push(`---\n\n*Originally published on the [Waymark Blog](${canonicalUrl}).${rssPart}*`);
  }

  return blocks.join("\n\n").trim() + "\n";
}

async function fetchDocMarkdown(docId, token, { canonicalUrl = "", rssUrl = "", fetchFn = globalThis.fetch } = {}) {
  const res = await fetchFn(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(docId)}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
  });
  if (!res.ok) {
    throw new Error(`Docs API ${res.status} fetching markdown for ${docId}`);
  }
  const docJson = await res.json();
  return docJsonToMarkdown(docJson, { canonicalUrl, rssUrl });
}

function inferDevtoTags(post) {
  const hay = `${post?.title || ""} ${post?.category || ""}`.toLowerCase();
  const tags = [];
  const add = (t) => {
    const clean = String(t).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 20);
    if (clean && tags.length < 4 && !tags.includes(clean)) tags.push(clean);
  };
  if (/game|roguelite|indie|blink|canvas/.test(hay)) add("gamedev");
  if (/knowledge.?graph|loop.?graph|roguelite/.test(hay)) {
    add(/knowledge.?graph|loop.?graph/.test(hay) ? "knowledgegraph" : "indiegames");
  }
  if (/\bai\b|llm|agent|agentic|voice|whisper|kokoro/.test(hay)) add("ai");
  if (/architecture|copy-not-cut|production|loop|pipeline/.test(hay)) add("architecture");
  if (/self.?host|cluster|pocket.?cloud|homelab|home/.test(hay)) add("selfhosted");
  if (/e-?ink|boox|diary|open.?source/.test(hay)) add("opensource");
  if (/voice|call|creative|productivity|workflow/.test(hay)) add("productivity");
  add("pocketcloud");
  add("opensource");
  add("programming");
  return tags.slice(0, 4);
}

function inferHashnodeTags(post) {
  return inferDevtoTags(post).map((slug) => ({ slug, name: slug }));
}

/**
 * Build a Bluesky post <= 290 graphemes with UTF-8 byte-offset hashtag facets.
 * @param {Object} post
 * @param {string} [excerpt]
 * @returns {{ text: string, facets: Array<Object> }}
 */
function buildBlueskyPost(post, excerpt = "") {
  const hay = `${post?.title || ""} ${post?.category || ""}`.toLowerCase();
  const hashtags = [];
  if (/game|roguelite|indie|blink|canvas/.test(hay)) {
    hashtags.push("#GameDev", "#IndieGame");
  }
  if (!hashtags.includes("#PocketCloud")) hashtags.push("#PocketCloud");
  if (/\bai\b|llm|agent|voice/.test(hay) && hashtags.length < 3) hashtags.push("#AI");
  if (/self.?host|cluster|homelab|architecture|waymark/.test(hay) && hashtags.length < 3) hashtags.push("#SelfHosted");
  if (hashtags.length < 3) hashtags.push("#OpenSource");
  const tagLine = hashtags.slice(0, 3).join(" ");

  const cleanTitle = String(post?.title || "").trim();
  const cleanExcerpt = String(excerpt || "").replace(/\s+/g, " ").trim();
  const maxTotal = 290;

  let body = `${cleanTitle}\n\n${tagLine}`;
  if (cleanExcerpt) {
    const reserve = cleanTitle.length + tagLine.length + 6;
    const budget = maxTotal - reserve;
    if (budget > 40) {
      const clipped = cleanExcerpt.length <= budget
        ? cleanExcerpt
        : cleanExcerpt.slice(0, budget - 1).replace(/\s+\S*$/, "") + "…";
      const candidate = `${cleanTitle}\n\n${clipped}\n\n${tagLine}`;
      if ([...candidate].length <= maxTotal) body = candidate;
    }
  }
  if ([...body].length > maxTotal) {
    const allowTitle = Math.max(40, maxTotal - tagLine.length - 4);
    const shortTitle = cleanTitle.slice(0, allowTitle - 1) + "…";
    body = `${shortTitle}\n\n${tagLine}`;
  }

  const facets = [];
  const tagRe = /#[A-Za-z0-9_]+/g;
  let m;
  while ((m = tagRe.exec(body)) !== null) {
    const byteStart = Buffer.byteLength(body.slice(0, m.index), "utf8");
    const byteEnd = byteStart + Buffer.byteLength(m[0], "utf8");
    facets.push({
      index: { byteStart, byteEnd },
      features: [{ $type: "app.bsky.richtext.facet#tag", tag: m[0].slice(1) }],
    });
  }

  return { text: body, facets };
}

function loadPromotionLedger(ledgerPath = DEFAULT_LEDGER_PATH) {
  try {
    if (!fs.existsSync(ledgerPath)) return { version: 1, entries: {} };
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
    return {
      version: 1,
      entries: parsed && typeof parsed.entries === "object" && !Array.isArray(parsed.entries) ? parsed.entries : {},
    };
  } catch {
    return { version: 1, entries: {} };
  }
}

function savePromotionLedger(ledger, ledgerPath = DEFAULT_LEDGER_PATH) {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + "\n", { mode: 0o600 });
  try { fs.chmodSync(ledgerPath, 0o600); } catch { /* ignore */ }
}

async function verifyDevtoCredentials({ apiKey, fetchFn = globalThis.fetch } = {}) {
  const key = String(apiKey || "").trim();
  if (!key) throw new Error("Dev.to API key is required");
  const res = await fetchFn("https://dev.to/api/users/me", {
    headers: { "api-key": key, Accept: "application/json" },
    signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Dev.to auth failed (HTTP ${res.status}): ${data.error || "invalid API key"}`);
  }
  return { ok: true, username: data.username || "", name: data.name || "" };
}

async function publishToDevto(post, { markdown, apiKey, fetchFn = globalThis.fetch } = {}) {
  const key = String(apiKey || "").trim();
  if (!key) throw new Error("Dev.to API key is required");
  const article = {
    title: post.title,
    published: true,
    body_markdown: markdown,
    canonical_url: post.canonicalUrl,
    tags: inferDevtoTags(post),
  };
  if (post.photo) article.main_image = post.photo;

  const res = await fetchFn("https://dev.to/api/articles", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "api-key": key,
      Accept: "application/json",
    },
    body: JSON.stringify({ article }),
    signal: AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const retryAfter = res.headers?.get?.("retry-after") || "";
    const msg = res.status === 429
      ? `Dev.to rate limited (HTTP 429${retryAfter ? `, retry-after ${retryAfter}s` : ""})`
      : `Dev.to publish failed (HTTP ${res.status}): ${data.error || JSON.stringify(data)}`;
    throw Object.assign(new Error(msg), { statusCode: res.status, rateLimited: res.status === 429 });
  }
  return {
    ok: true,
    platform: "devto",
    remoteId: String(data.id || ""),
    remoteUrl: data.url || "",
  };
}

function extractNonJsonDetail(rawText) {
  const s = String(rawText || "");
  if (!s.trim()) return "";
  const titleMatch = s.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (titleMatch && titleMatch[1].trim()) {
    return titleMatch[1].replace(/\s+/g, " ").trim().slice(0, 160);
  }
  return s
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

async function postHashnodeGraphql({
  query,
  variables,
  token,
  endpoint = process.env.HASHNODE_GQL_URL || HASHNODE_GQL_URL,
  timeoutMs = 10000,
  action = "request",
  fetchFn = globalThis.fetch,
}) {
  const payload = variables ? { query, variables } : { query };
  const res = await fetchFn(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
  });

  const contentType = String(res.headers?.get?.("content-type") || "").trim();
  const location = String(res.headers?.get?.("location") || "").trim();
  const finalUrl = String(res.url || "").trim();
  const redirected = Boolean(res.redirected);

  if (res.status >= 300 && res.status < 400) {
    throw Object.assign(
      new Error(`Hashnode ${action} failed: endpoint redirected (HTTP ${res.status}${location ? ` -> ${location}` : ""})`),
      { statusCode: res.status }
    );
  }

  let data;
  let rawText = "";
  let parseFailed = false;
  try {
    if (typeof res.text === "function") {
      rawText = await res.text();
      data = JSON.parse(rawText);
    } else if (typeof res.json === "function") {
      data = await res.json();
    } else {
      parseFailed = true;
    }
  } catch {
    parseFailed = true;
  }

  if (parseFailed || !data || typeof data !== "object" || Array.isArray(data)) {
    const detail = extractNonJsonDetail(rawText);
    const meta = [
      `HTTP ${res.status}`,
      contentType,
      redirected && finalUrl ? `redirected to ${finalUrl}` : "",
    ].filter(Boolean).join(", ");
    const msg = `Hashnode ${action} failed: non-JSON response (${meta})${detail ? ` — ${detail}` : ""}`;
    throw Object.assign(new Error(msg), {
      statusCode: res.status,
      nonJson: true,
      ...(finalUrl ? { finalUrl } : {}),
    });
  }

  return { res, data };
}

async function verifyHashnodeCredentials({ token, publicationId = "", endpoint, fetchFn = globalThis.fetch } = {}) {
  const pat = String(token || "").trim();
  if (!pat) throw new Error("Hashnode Personal Access Token is required");
  const query = `query { me { id username name publications(first: 10) { edges { node { id title url } } } } }`;
  const { res, data } = await postHashnodeGraphql({
    query,
    token: pat,
    endpoint,
    timeoutMs: 10000,
    action: "auth",
    fetchFn,
  });
  if (!res.ok || data.errors?.length || !data.data?.me) {
    const gqlErr = data.errors?.[0];
    const code = gqlErr?.extensions?.code || "";
    const msg = gqlErr?.message
      ? `${gqlErr.message}${code ? ` (${code})` : ""}`
      : !res.ok
        ? `HTTP ${res.status}`
        : `unexpected response missing data.me (HTTP ${res.status})`;
    throw Object.assign(
      new Error(`Hashnode auth failed: ${msg}`),
      { statusCode: res.status, ...(code ? { code } : {}) }
    );
  }
  const pubs = (data.data.me.publications?.edges || []).map((e) => e.node).filter(Boolean);
  const chosen = (publicationId && pubs.find((p) => p.id === publicationId)) || pubs[0] || null;
  if (!chosen && !publicationId) {
    throw new Error("Hashnode account has no publication yet — create a Hashnode blog first.");
  }
  return {
    ok: true,
    username: data.data.me.username || "",
    publicationId: publicationId || chosen.id,
    publicationTitle: chosen ? chosen.title : "",
    publicationUrl: chosen ? chosen.url : "",
  };
}

async function publishToHashnode(post, { markdown, token, publicationId = "", endpoint, fetchFn = globalThis.fetch } = {}) {
  const pat = String(token || "").trim();
  if (!pat) throw new Error("Hashnode Personal Access Token is required");
  let pubId = String(publicationId || "").trim();
  if (!pubId) {
    const info = await verifyHashnodeCredentials({ token: pat, endpoint, fetchFn });
    pubId = info.publicationId;
  }

  const mutation = `
    mutation PublishPost($input: PublishPostInput!) {
      publishPost(input: $input) {
        post { id url title }
      }
    }
  `;
  const input = {
    title: post.title,
    publicationId: pubId,
    contentMarkdown: markdown,
    originalArticleURL: post.canonicalUrl,
    tags: inferHashnodeTags(post),
  };
  if (post.photo) {
    input.coverImage = post.photo;
  }

  const { res, data } = await postHashnodeGraphql({
    query: mutation,
    variables: { input },
    token: pat,
    endpoint,
    timeoutMs: 12000,
    action: "publish",
    fetchFn,
  });
  const published = data.data?.publishPost?.post;
  if (!res.ok || data.errors?.length || !published) {
    const retryAfter = res.headers?.get?.("retry-after") || "";
    const gqlErr = data.errors?.[0];
    const code = gqlErr?.extensions?.code || "";
    const proRequired = code === "FORBIDDEN" && /pro plan/i.test(gqlErr?.message || "");
    const msg = res.status === 429
      ? `Hashnode rate limited (HTTP 429${retryAfter ? `, retry-after ${retryAfter}s` : ""})`
      : gqlErr?.message
        ? `Hashnode publish failed: ${gqlErr.message}${code ? ` (${code})` : ""}`
        : !res.ok
          ? `Hashnode publish failed: HTTP ${res.status}`
          : `Hashnode publish failed: unexpected response missing data.publishPost.post (HTTP ${res.status})`;
    throw Object.assign(new Error(msg), {
      statusCode: res.status,
      rateLimited: res.status === 429,
      ...(code ? { code } : {}),
      ...(proRequired ? { proRequired: true } : {}),
    });
  }
  return {
    ok: true,
    platform: "hashnode",
    remoteId: published.id || "",
    remoteUrl: published.url || "",
  };
}

async function verifyBlueskyCredentials({ handle, appPassword, fetchFn = globalThis.fetch } = {}) {
  const id = String(handle || "").trim().replace(/^@/, "");
  const pwd = String(appPassword || "").trim();
  if (!id || !pwd) throw new Error("Bluesky handle and App Password are required");

  const res = await fetchFn("https://bsky.social/xrpc/com.atproto.server.createSession", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ identifier: id, password: pwd }),
    signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.accessJwt || !data.did) {
    throw new Error(`Bluesky auth failed (HTTP ${res.status}): ${data.message || data.error || "invalid credentials"}`);
  }
  return { ok: true, did: data.did, handle: data.handle || id, accessJwt: data.accessJwt };
}

async function publishToBluesky(post, { excerpt = "", handle, appPassword, fetchFn = globalThis.fetch } = {}) {
  const session = await verifyBlueskyCredentials({ handle, appPassword, fetchFn });
  const { text, facets } = buildBlueskyPost(post, excerpt);

  let thumbBlob = null;
  let thumbSkippedReason = "";
  if (post.photo) {
    try {
      const imgRes = await fetchFn(post.photo, {
        redirect: "follow",
        signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      });
      if (imgRes.ok) {
        const arrBuf = await imgRes.arrayBuffer();
        const buf = Buffer.from(arrBuf);
        if (buf.length > 950_000) {
          thumbSkippedReason = "exceeds_950kb_limit";
        } else if (buf.length > 0) {
          const mime = imgRes.headers?.get?.("content-type") || "image/jpeg";
          const upRes = await fetchFn("https://bsky.social/xrpc/com.atproto.repo.uploadBlob", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${session.accessJwt}`,
              "Content-Type": mime,
            },
            body: buf,
            signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
          });
          if (upRes.ok) {
            const upData = await upRes.json().catch(() => ({}));
            if (upData.blob) thumbBlob = upData.blob;
          }
        }
      }
    } catch { /* post link card without thumb on transient fetch issue */ }
  }

  const record = {
    $type: "app.bsky.feed.post",
    text,
    facets,
    createdAt: new Date().toISOString(),
    embed: {
      $type: "app.bsky.embed.external",
      external: {
        uri: post.canonicalUrl,
        title: post.title,
        description: excerpt || post.title,
        ...(thumbBlob ? { thumb: thumbBlob } : {}),
      },
    },
  };

  const res = await fetchFn("https://bsky.social/xrpc/com.atproto.repo.createRecord", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.accessJwt}`,
    },
    body: JSON.stringify({
      repo: session.did,
      collection: "app.bsky.feed.post",
      record,
    }),
    signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.uri) {
    const retryAfter = res.headers?.get?.("retry-after") || res.headers?.get?.("ratelimit-reset") || "";
    const msg = res.status === 429
      ? `Bluesky rate limited (HTTP 429${retryAfter ? `, retry ${retryAfter}` : ""})`
      : `Bluesky post failed (HTTP ${res.status}): ${data.message || data.error || "createRecord failed"}`;
    throw Object.assign(new Error(msg), { statusCode: res.status, rateLimited: res.status === 429 });
  }
  const rkey = String(data.uri).split("/").pop() || "";
  return {
    ok: true,
    platform: "bluesky",
    remoteId: rkey,
    atUri: data.uri,
    remoteUrl: `https://bsky.app/profile/${session.handle}/post/${rkey}`,
    ...(thumbSkippedReason ? { thumbSkippedReason } : {}),
  };
}

function parsePubIdFromNotes(notes) {
  const m = String(notes || "").match(/pubId=([a-zA-Z0-9_-]+)/);
  return m ? m[1] : "";
}

async function resolveTier1Credentials({ vaultClient, env = process.env, platforms = TIER1_PLATFORMS } = {}) {
  const client = vaultClient || createVaultClient();
  const configured = {};
  const unconfigured = [];

  for (const platform of platforms) {
    const svc = VAULT_SERVICE_IDS[platform];
    if (!svc) continue;
    let secret = null;
    try {
      secret = await client.resolveSecret(svc.api, { source: "waymark" });
    } catch {
      secret = null;
    }

    if (platform === "bluesky") {
      const handle = secret?.username || env.BLUESKY_HANDLE || "";
      const appPassword = secret?.password || env.BLUESKY_APP_PASSWORD || "";
      if (handle && appPassword) configured.bluesky = { handle, appPassword, source: secret ? "vault" : "env" };
      else unconfigured.push("bluesky");
    } else if (platform === "devto") {
      const apiKey = secret?.password || env.DEVTO_API_KEY || "";
      const username = secret?.username || "";
      if (apiKey) configured.devto = { apiKey, username, source: secret ? "vault" : "env" };
      else unconfigured.push("devto");
    } else if (platform === "hashnode") {
      const token = secret?.password || env.HASHNODE_TOKEN || "";
      const publicationId =
        parsePubIdFromNotes(secret?.notes) ||
        (/^[a-f0-9]{24}$/i.test(String(secret?.username || "")) ? secret.username : "") ||
        env.HASHNODE_PUBLICATION_ID ||
        "";
      if (token) configured.hashnode = { token, publicationId, username: secret?.username || "", source: secret ? "vault" : "env" };
      else unconfigured.push("hashnode");
    }
  }

  return { configured, unconfigured };
}

async function getTier1Status({ vaultClient, env = process.env, ledgerPath = DEFAULT_LEDGER_PATH } = {}) {
  const { configured, unconfigured } = await resolveTier1Credentials({ vaultClient, env });
  const ledger = loadPromotionLedger(ledgerPath);
  const entries = Object.values(ledger.entries || {});

  const platforms = {};
  for (const p of TIER1_PLATFORMS) {
    const isConf = Boolean(configured[p]);
    const label = p === "bluesky"
      ? configured.bluesky?.handle || ""
      : p === "devto"
        ? configured.devto?.username || ""
        : configured.hashnode?.publicationId || configured.hashnode?.username || "";
    const postCount = entries.filter((e) => e.platform === p).length;
    platforms[p] = {
      connected: isConf,
      source: isConf ? configured[p].source : null,
      identity: label,
      postedCount: postCount,
    };
  }
  return { platforms, unconfigured, ledgerEntries: entries };
}

/**
 * Cross-post articles to all configured Tier 1 platforms idempotently using the promotion ledger.
 * @param {Array<Object>} posts
 * @param {Object} [opts]
 */
async function crossPostArticles(posts, opts = {}) {
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const targetPlatforms = Array.isArray(opts.platforms) && opts.platforms.length > 0 ? opts.platforms : TIER1_PLATFORMS;
  const ledgerPath = opts.ledgerPath || DEFAULT_LEDGER_PATH;
  const siteOrigin = String(opts.siteOrigin || process.env.SITE_ORIGIN || "https://example.com").replace(/\/+$/, "");
  const sheetId = opts.sheetId || "10E2JZM0eBqKatngdUz8bPd0Tq586752ekesMk4bU0mg";
  const rssUrl = `${siteOrigin}/waymark/public/${encodeURIComponent(sheetId)}/rss.xml`;

  const { configured, unconfigured } = await resolveTier1Credentials({
    vaultClient: opts.vaultClient,
    env: opts.env,
    platforms: targetPlatforms,
  });

  const ledger = loadPromotionLedger(ledgerPath);
  const posted = [];
  const skipped = [];
  const errors = [];
  const rateLimitedPlatforms = new Set();

  for (const post of posts || []) {
    if (!post.docId || !post.canonicalUrl) continue;
    let cachedMarkdown = null;
    const ensureMarkdown = async () => {
      if (cachedMarkdown !== null) return cachedMarkdown;
      cachedMarkdown = opts.markdownByDocId?.[post.docId] || (await fetchDocMarkdown(post.docId, opts.token, {
        canonicalUrl: post.canonicalUrl,
        rssUrl,
        fetchFn,
      }));
      return cachedMarkdown;
    };

    for (const platform of targetPlatforms) {
      if (!configured[platform]) continue;
      if (rateLimitedPlatforms.has(platform)) continue;
      const ledgerKey = `${post.docId}:${platform}`;
      if (!opts.force && ledger.entries[ledgerKey]) {
        skipped.push({ docId: post.docId, platform, remoteUrl: ledger.entries[ledgerKey].remoteUrl });
        continue;
      }

      try {
        let res;
        if (platform === "devto") {
          const markdown = await ensureMarkdown();
          res = await publishToDevto(post, { markdown, apiKey: configured.devto.apiKey, fetchFn });
        } else if (platform === "hashnode") {
          const markdown = await ensureMarkdown();
          res = await publishToHashnode(post, {
            markdown,
            token: configured.hashnode.token,
            publicationId: configured.hashnode.publicationId,
            fetchFn,
          });
        } else if (platform === "bluesky") {
          const excerpt = opts.excerpts?.get(post.docId) || post.excerpt || "";
          res = await publishToBluesky(post, {
            excerpt,
            handle: configured.bluesky.handle,
            appPassword: configured.bluesky.appPassword,
            fetchFn,
          });
        }

        if (res && res.ok) {
          const entry = {
            docId: post.docId,
            platform,
            title: post.title,
            canonicalUrl: post.canonicalUrl,
            remoteId: res.remoteId,
            ...(res.atUri ? { atUri: res.atUri } : {}),
            remoteUrl: res.remoteUrl,
            postedAt: new Date().toISOString(),
          };
          ledger.entries[ledgerKey] = entry;
          savePromotionLedger(ledger, ledgerPath);
          posted.push(entry);
        }
      } catch (err) {
        if (err && err.rateLimited) {
          rateLimitedPlatforms.add(platform);
        }
        errors.push({
          docId: post.docId,
          platform,
          error: err.message,
          ...(err?.rateLimited ? { rateLimited: true } : {}),
        });
      }
    }
  }

  return { ok: true, posted, skipped, errors, unconfigured, ledgerPath };
}

module.exports = {
  DEFAULT_LEDGER_PATH,
  TIER1_PLATFORMS,
  HASHNODE_GQL_URL,
  VAULT_SERVICE_IDS,
  extractDriveIdFromUri,
  docJsonToMarkdown,
  fetchDocMarkdown,
  inferDevtoTags,
  inferHashnodeTags,
  buildBlueskyPost,
  loadPromotionLedger,
  savePromotionLedger,
  verifyDevtoCredentials,
  publishToDevto,
  verifyHashnodeCredentials,
  publishToHashnode,
  verifyBlueskyCredentials,
  publishToBluesky,
  resolveTier1Credentials,
  getTier1Status,
  crossPostArticles,
};
