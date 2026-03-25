#!/usr/bin/env node
// OpenClaw Web Chat Server

const https      = require("https");
const path       = require("path");
const { execFile } = require("child_process");
const fs         = require("fs");
const crypto     = require("crypto");

// ── Constants ─────────────────────────────────────────────────────────────────

const OPENCLAW_SESSIONS_FILE = "/home/ubuntu/.openclaw/agents/main/sessions/sessions.json";
const WEB_SESSIONS_FILE      = "/home/ubuntu/.openclaw/web/sessions.json";
const CERTS_DIR              = "/home/ubuntu/.openclaw/web/certs";
const VAPID_FILE             = "/home/ubuntu/.openclaw/web/vapid.json";
const PUSH_SUBS_FILE         = "/home/ubuntu/.openclaw/web/push-subscriptions.json";
const ACCESS_TOKEN_FILE      = "/home/ubuntu/.openclaw/web/.access-token";

const OPENCLAW_CONFIG_FILE = "/home/ubuntu/.openclaw/openclaw.json";

function getDeepSeekApiKey() {
  try {
    const cfg = JSON.parse(fs.readFileSync(OPENCLAW_CONFIG_FILE, "utf8"));
    return cfg?.models?.providers?.["custom-api-deepseek-com"]?.apiKey || null;
  } catch { return null; }
}

function getFeishuDeliveryTarget() {
  try {
    const sessions = JSON.parse(fs.readFileSync(OPENCLAW_SESSIONS_FILE, "utf8"));
    for (const entry of Object.values(sessions)) {
      if (entry?.deliveryContext?.channel === "feishu" && entry?.deliveryContext?.to) {
        return { target: entry.deliveryContext.to, accountId: entry.deliveryContext.accountId || "default" };
      }
    }
  } catch {}
  return null;
}

function getAgentSessionEntry(sessionKey) {
  try {
    const sessions = JSON.parse(fs.readFileSync(OPENCLAW_SESSIONS_FILE, "utf8"));
    return sessions[sessionKey] || null;
  } catch {
    return null;
  }
}

function getMainAgentSessionEntry() {
  return getAgentSessionEntry(`agent:${AGENT}:main`);
}

const CONTEXT_WINDOWS = {
  "deepseek-chat":    16384,
  "gemini-2.5-flash": 1048576,
  "coder-model":      128000,
  "vision-model":     128000,
};

const PORT               = process.env.PORT              || 28790;
const OPENCLAW_BIN       = process.env.OPENCLAW_BIN      || "openclaw";
const AGENT              = process.env.OPENCLAW_AGENT    || "main";
const AUTO_SESSION_ID    = "auto-feed";
const AUTO_SESSION_NAME  = "自动通知";
const AUTO_STREAM_ENABLED   = process.env.WEB_AUTO_DISABLE     !== "1";
const DELIVERY_SESSION_KEY  = process.env.WEB_DELIVERY_SESSION_KEY || null;
const DELIVERY_CHANNEL      = process.env.WEB_DELIVERY_CHANNEL     || "feishu";
const DELIVERY_TO           = process.env.WEB_DELIVERY_TO          || null;
const DELIVERY_POLL_MS      = Number(process.env.WEB_DELIVERY_POLL_MS    || 5000);
const AUTO_HISTORY_LIMIT    = Number(process.env.WEB_AUTO_HISTORY_LIMIT  || 20);
const AUTO_PING_MS          = Number(process.env.WEB_AUTO_PING_MS        || 25000);
const VERBOSE_PUSH_LOGS     = process.env.WEB_VERBOSE_PUSH === "1";
const FEISHU_SYNC_POLL_MS   = Number(process.env.WEB_FEISHU_SYNC_POLL_MS || 500);
const FEISHU_SYNC_GRACE_MS  = Number(process.env.WEB_FEISHU_SYNC_GRACE_MS || 10000);

// ── Auth init ─────────────────────────────────────────────────────────────────

let ACCESS_TOKEN = process.env.WEB_ACCESS_TOKEN || null;
if (!ACCESS_TOKEN) {
  try { ACCESS_TOKEN = fs.readFileSync(ACCESS_TOKEN_FILE, "utf8").trim(); } catch {}
}
if (!ACCESS_TOKEN) {
  ACCESS_TOKEN = crypto.randomBytes(16).toString("hex");
  try {
    fs.writeFileSync(ACCESS_TOKEN_FILE, ACCESS_TOKEN, { encoding: "utf8", mode: 0o600 });
    console.log(`[auth] 已生成访问令牌 → ${ACCESS_TOKEN_FILE}`);
  } catch (e) {
    console.warn("[auth] 无法写入 access-token 文件:", e.message);
  }
}

// Cookie value is deterministic HMAC — no server-side session store needed
const COOKIE_VALUE = crypto.createHmac("sha256", ACCESS_TOKEN).update("oc_session").digest("hex");

// ── VAPID / web-push init ─────────────────────────────────────────────────────

let webpush = null;
let VAPID_PUBLIC_KEY = null;

try {
  webpush = require("web-push");
  let vapid;
  try { vapid = JSON.parse(fs.readFileSync(VAPID_FILE, "utf8")); } catch {}
  if (!vapid || !vapid.publicKey || !vapid.privateKey) {
    vapid = webpush.generateVAPIDKeys();
    fs.writeFileSync(VAPID_FILE, JSON.stringify(vapid, null, 2), "utf8");
    console.log("[push] 已生成新 VAPID 密钥对");
  }
  VAPID_PUBLIC_KEY = vapid.publicKey;
  webpush.setVapidDetails(`https://43.156.131.64:${PORT}`, vapid.publicKey, vapid.privateKey);
} catch (e) {
  console.warn("[push] web-push 不可用:", e.message);
}

// ── Session store ─────────────────────────────────────────────────────────────

function loadWebSessions() {
  try {
    const store = JSON.parse(fs.readFileSync(WEB_SESSIONS_FILE, "utf8"));
    return normalizeSessionStore(store);
  } catch {
    const id = crypto.randomUUID();
    const store = {
      current: id,
      sessions: {
        [id]: {
          id,
          name: "默认会话",
          createdAt: Date.now(),
          updatedAt: Date.now(),
          messages: [],
        },
      },
    };
    saveWebSessions(store);
    return store;
  }
}

function saveWebSessions(store) {
  fs.writeFileSync(WEB_SESSIONS_FILE, JSON.stringify(normalizeSessionStore(store), null, 2), "utf8");
}

function normalizeSessionStore(store) {
  if (!store || typeof store !== "object") return store;
  if (!store.sessions || typeof store.sessions !== "object") return store;
  for (const session of Object.values(store.sessions)) {
    normalizeSessionMessages(session);
  }
  return store;
}

function normalizeSessionMessages(session) {
  if (!session || !Array.isArray(session.messages)) return session;
  const decorated = session.messages.map((message, index) => ({ message, index }));
  decorated.sort((a, b) => {
    const aTs = Number.isFinite(a.message?.ts) ? a.message.ts : Number.MAX_SAFE_INTEGER;
    const bTs = Number.isFinite(b.message?.ts) ? b.message.ts : Number.MAX_SAFE_INTEGER;
    if (aTs !== bTs) return aTs - bTs;
    return a.index - b.index;
  });

  const autoIds = new Set();
  const deduped = [];
  for (const entry of decorated) {
    const msg = entry.message || {};
    const autoId = msg.autoId || msg.meta?.autoId || null;
    if (autoId) {
      if (autoIds.has(autoId)) continue;
      autoIds.add(autoId);
    }

    const prev = deduped[deduped.length - 1];
    if (prev) {
      const sameRole = (prev.role || "bot") === (msg.role || "bot");
      const sameText = (prev.text || "") === (msg.text || "");
      const sameSource = (prev.meta?.sourceSession || "") === (msg.meta?.sourceSession || "");
      const prevTs = Number.isFinite(prev.ts) ? prev.ts : null;
      const msgTs = Number.isFinite(msg.ts) ? msg.ts : null;
      if (sameRole && sameText) {
        if (prevTs != null && msgTs != null && prevTs === msgTs) continue;
        if (sameSource && prevTs != null && msgTs != null && Math.abs(msgTs - prevTs) <= 2000) continue;
      }
    }

    deduped.push(msg);
  }

  session.messages = deduped;
  if (deduped.length > 0) {
    const latest = deduped[deduped.length - 1];
    if (Number.isFinite(latest.ts)) {
      session.updatedAt = latest.ts;
    }
  }
  return session;
}

// ── Auth helpers ──────────────────────────────────────────────────────────────

function parseCookies(header) {
  const cookies = {};
  for (const part of header.split(";")) {
    const [k, ...vs] = part.trim().split("=");
    if (k) cookies[k.trim()] = decodeURIComponent(vs.join("=").trim());
  }
  return cookies;
}

function checkAuth(req) {
  const cookies = parseCookies(req.headers.cookie || "");
  return cookies.oc_session === COOKIE_VALUE;
}

// Rate limit login: 10 attempts per 5 minutes per IP
const loginAttempts = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of loginAttempts) {
    if (now > entry.resetAt) loginAttempts.delete(ip);
  }
}, 60000).unref();

function checkLoginRate(ip) {
  const now = Date.now();
  let entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + 5 * 60 * 1000 };
    loginAttempts.set(ip, entry);
  }
  entry.count++;
  return entry.count <= 10;
}

// ── Push helpers ──────────────────────────────────────────────────────────────

function loadPushSubs() {
  try { return JSON.parse(fs.readFileSync(PUSH_SUBS_FILE, "utf8")); } catch { return []; }
}

function savePushSubs(subs) {
  fs.writeFileSync(PUSH_SUBS_FILE, JSON.stringify(subs, null, 2), "utf8");
}

function removePushSub(endpoint) {
  const subs = loadPushSubs().filter(s => s.endpoint !== endpoint);
  savePushSubs(subs);
}

// ── Auto-delivery globals ─────────────────────────────────────────────────────

const autoSubscribers  = new Set();
const autoHistory      = [];
const deliveryMonitors = new Map();
const activeFeishuSyncs = new Map();
let deliveryPollTimer    = null;
let deliveryRefreshTimer = null;
let autoPingTimer        = null;
let feishuSyncPollTimer  = null;

// ── Static content ────────────────────────────────────────────────────────────

const SERVICE_WORKER_JS = `
self.addEventListener("push", function(e) {
  var data = { title: "OpenClaw", body: "新消息" };
  try { data = e.data.json(); } catch {}
  e.waitUntil(
    self.registration.showNotification(data.title || "OpenClaw", {
      body: data.body || "",
      icon: "/icon.svg",
      badge: "/icon.svg",
      data: { url: data.url || "/" }
    })
  );
});

self.addEventListener("notificationclick", function(e) {
  e.notification.close();
  var url = (e.notification.data && e.notification.data.url) || "/";
  e.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then(function(list) {
      for (var i = 0; i < list.length; i++) {
        if ("focus" in list[i]) { list[i].focus(); return; }
      }
      if (clients.openWindow) return clients.openWindow(url);
    })
  );
});
`.trim();

const LOGIN_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>OpenClaw 登录</title>
  <meta name="theme-color" content="#f97316">
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: #0d0d0f; color: #e4e4e7; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; }
    .card { background: #18181b; border: 1px solid rgba(255,255,255,0.08); border-radius: 16px; padding: 32px 28px; width: 100%; max-width: 320px; }
    .logo { font-size: 48px; text-align: center; margin-bottom: 12px; }
    h1 { font-size: 18px; font-weight: 700; text-align: center; margin-bottom: 24px; }
    label { font-size: 12px; color: #71717a; display: block; margin-bottom: 6px; }
    input[type=password] { width: 100%; background: #27272a; border: 1px solid rgba(255,255,255,0.08); border-radius: 8px; padding: 10px 12px; color: #e4e4e7; font-size: 14px; outline: none; }
    input[type=password]:focus { border-color: rgba(249,115,22,0.5); }
    button { width: 100%; margin-top: 16px; background: #f97316; border: none; border-radius: 8px; padding: 11px; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
    button:hover { opacity: 0.9; }
    .err { color: #fca5a5; font-size: 12px; margin-top: 10px; text-align: center; min-height: 18px; }
  </style>
</head>
<body>
<div class="card">
  <div class="logo">&#x1F99E;</div>
  <h1>OpenClaw Chat</h1>
  <label for="tok">访问密码</label>
  <input type="password" id="tok" autocomplete="current-password" autofocus placeholder="输入访问密码">
  <button id="btn">登录</button>
  <div class="err" id="err"></div>
</div>
<script>
var btn = document.getElementById("btn");
var tok = document.getElementById("tok");
var err = document.getElementById("err");
tok.addEventListener("keydown", function(e) { if (e.key === "Enter") btn.click(); });
btn.addEventListener("click", function() {
  btn.disabled = true;
  err.textContent = "";
  fetch("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: tok.value })
  }).then(function(r) {
    if (r.ok) { location.reload(); return; }
    return r.json().then(function(d) { err.textContent = d.error || "登录失败"; btn.disabled = false; });
  }).catch(function() { err.textContent = "网络错误"; btn.disabled = false; });
});
<\/script>
</body>
</html>`;

const MANIFEST_JSON = JSON.stringify({
  name: "OpenClaw Chat",
  short_name: "OpenClaw",
  start_url: "/",
  display: "standalone",
  background_color: "#0d0d0f",
  theme_color: "#f97316",
  icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }],
});

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
  <text x="50" y="78" font-size="80" text-anchor="middle">&#x1F431;</text>
</svg>`;

// ── HTML ──────────────────────────────────────────────────────────────────────

const HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, maximum-scale=1" />
  <title>OpenClaw Chat</title>
  <link rel="manifest" href="/manifest.json">
  <link rel="icon" href="/icon.svg" type="image/svg+xml">
  <script src="https://cdn.jsdelivr.net/npm/marked@9/marked.min.js"></script>
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
  <meta name="apple-mobile-web-app-title" content="OpenClaw">
  <meta name="theme-color" content="#f97316">
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    :root {
      --bg: #0d0d0f;
      --surface: #18181b;
      --surface2: #1e1e22;
      --surface3: #27272a;
      --border: rgba(255,255,255,0.08);
      --accent: #f97316;
      --text: #e4e4e7;
      --text-dim: #71717a;
      --text-muted: #52525b;
      --user-bg: #1d4ed8;
      --bot-bg: #1e1e22;
      --radius: 18px;
      --radius-sm: 10px;
      --sidebar-w: 200px;
    }
    html, body { height: 100%; background: var(--bg); color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 15px; line-height: 1.4; overscroll-behavior: none; }

    /* ── App shell ── */
    .app { display: flex; flex-direction: column; height: 100vh; height: 100dvh; }
    @supports (-webkit-touch-callout: none) {
      .app { height: -webkit-fill-available; }
    }
    .main { display: flex; flex: 1; overflow: hidden; }

    /* ── Header ── */
    .header {
      display: flex; align-items: center; gap: 10px;
      padding: 10px 16px; padding-top: calc(10px + env(safe-area-inset-top)); background: var(--surface);
      border-bottom: 1px solid var(--border); flex-shrink: 0;
    }
    .header-logo { font-size: 24px; line-height: 1; }
    .header-title { font-size: 16px; font-weight: 700; flex: 1; }
    .header-sub { font-size: 11.5px; color: var(--text-dim); }
    .status-dot { width: 8px; height: 8px; border-radius: 50%; background: #22c55e; box-shadow: 0 0 6px #22c55e; flex-shrink: 0; }
    .status-dot.offline { background: var(--text-dim); box-shadow: none; }
    .icon-btn {
      background: none; border: none; color: var(--text-dim); cursor: pointer;
      padding: 4px 6px; border-radius: 6px; font-size: 16px; line-height: 1;
    }
    .icon-btn:hover { background: var(--surface2); color: var(--text); }
    .notif-btn { font-size: 18px; }

    /* ── Sidebar ── */
    .sidebar {
      width: var(--sidebar-w); background: var(--surface); border-right: 1px solid var(--border);
      display: flex; flex-direction: column; flex-shrink: 0; overflow: hidden;
      transition: width 0.2s ease;
    }
    .sidebar.collapsed { width: 0; border-right: none; }
    .sidebar-inner { width: var(--sidebar-w); display: flex; flex-direction: column; height: 100%; overflow: hidden; }
    .sidebar-head {
      padding: 10px 10px 6px;
      font-size: 11px; color: var(--text-muted); text-transform: uppercase;
      letter-spacing: 0.8px; font-weight: 600; display: flex; align-items: center; justify-content: space-between;
    }
    .new-session-btn {
      background: none; border: 1px solid var(--border); color: var(--text-dim);
      border-radius: 6px; padding: 2px 8px; font-size: 18px; line-height: 1.2;
      cursor: pointer; transition: background 0.12s, color 0.12s;
    }
    .new-session-btn:hover { background: var(--accent); color: #fff; border-color: transparent; }
    .session-list { flex: 1; overflow-y: auto; padding: 4px 6px 8px; }
    .session-list::-webkit-scrollbar { width: 3px; }
    .session-list::-webkit-scrollbar-thumb { background: var(--border); border-radius: 2px; }
    .session-item {
      padding: 7px 8px; border-radius: 8px; cursor: pointer;
      transition: background 0.12s; margin-bottom: 2px; position: relative;
    }
    .session-item:hover { background: var(--surface2); }
    .session-item.active { background: var(--surface3); }
    .session-item.active::before {
      content: ""; position: absolute; left: 0; top: 20%; height: 60%;
      width: 3px; border-radius: 2px; background: var(--accent);
    }
    .session-name {
      font-size: 12.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .session-item.active .session-name { color: var(--text); }
    .session-meta { font-size: 10.5px; color: var(--text-muted); margin-top: 1px; }
    .session-del {
      position: absolute; right: 4px; top: 50%; transform: translateY(-50%);
      background: none; border: none; color: var(--text-muted); cursor: pointer;
      font-size: 13px; padding: 2px 4px; border-radius: 4px; opacity: 0; transition: opacity 0.1s;
    }
    .session-item:hover .session-del { opacity: 1; }
    .session-del:hover { color: #f87171; background: rgba(239,68,68,0.1); }
    .session-badge {
      position: absolute; right: 8px; top: 6px;
      background: var(--accent); color: #fff; font-size: 10px;
      line-height: 1.5; padding: 0 6px; border-radius: 999px;
      font-weight: 600; box-shadow: 0 0 8px rgba(249,115,22,0.5);
    }

    /* ── Chat pane ── */
    .chat-pane { flex: 1; display: flex; flex-direction: column; overflow: hidden; min-width: 0; }

    /* ── Stats bar ── */
    .stats-bar {
      background: var(--surface); border-bottom: 1px solid var(--border);
      padding: 6px 16px; display: flex; flex-wrap: wrap; gap: 12px; align-items: center;
      font-size: 11px; color: var(--text-dim);
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      flex-shrink: 0;
    }
    .stats-pill { display: flex; align-items: center; gap: 4px; }
    .stats-label { opacity: 0.6; }
    .stats-val { color: var(--text); font-weight: 500; }
    .stats-val.warn { color: #fb923c; }
    .stats-val.danger { color: #f87171; }
    .ctx-bar-wrap { display: flex; align-items: center; gap: 5px; }
    .ctx-bar { width: 70px; height: 4px; border-radius: 2px; background: rgba(255,255,255,0.08); overflow: hidden; }
    .ctx-bar-fill { height: 100%; border-radius: 2px; background: #22c55e; transition: width 0.4s ease, background 0.4s ease; }
    .ctx-bar-fill.warn { background: #fb923c; }
    .ctx-bar-fill.danger { background: #f87171; }
    .token-chips { display: flex; gap: 6px; align-items: center; }
    .chip { background: rgba(255,255,255,0.06); border: 1px solid var(--border); border-radius: 5px; padding: 1px 6px; font-size: 10.5px; color: var(--text-dim); }
    .chip.in  { border-color: rgba(96,165,250,0.3);  color: #93c5fd; }
    .chip.out { border-color: rgba(74,222,128,0.3);  color: #86efac; }
    .chip.cache { border-color: rgba(251,191,36,0.3); color: #fde68a; }

    /* ── Messages ── */
    .messages { flex: 1; overflow-y: auto; -webkit-overflow-scrolling: touch; padding: 16px 14px; padding-right: calc(14px + env(safe-area-inset-right)); padding-left: calc(14px + env(safe-area-inset-left)); display: flex; flex-direction: column; gap: 10px; scroll-behavior: smooth; }
    .messages::-webkit-scrollbar { width: 4px; }
    .messages::-webkit-scrollbar-thumb { background: var(--border); border-radius: 2px; }
    .msg { display: flex; gap: 8px; max-width: 100%; animation: fadeUp 0.15s ease; }
    @keyframes fadeUp { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
    .msg.user { flex-direction: row-reverse; }
    .avatar { width: 30px; height: 30px; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 16px; flex-shrink: 0; margin-top: 2px; background: var(--surface2); border: 1px solid var(--border); }
    .bubble { max-width: min(500px, 85%); padding: 9px 13px; border-radius: var(--radius); word-break: break-word; white-space: pre-wrap; font-size: 14px; line-height: 1.45; }
    .msg.user .bubble { background: var(--user-bg); color: #fff; border-bottom-right-radius: var(--radius-sm); }
    .msg.bot .bubble { background: var(--bot-bg); color: var(--text); border-bottom-left-radius: var(--radius-sm); border: 1px solid var(--border); }
    .bubble.error { background: rgba(239,68,68,0.12); border-color: rgba(239,68,68,0.25); color: #fca5a5; }
    .typing-dots { display: inline-flex; gap: 4px; padding: 4px 2px; }
    .typing-dots span { width: 6px; height: 6px; border-radius: 50%; background: var(--text-dim); animation: bounce 1.2s infinite; }
    .typing-dots span:nth-child(2) { animation-delay: 0.2s; }
    .typing-dots span:nth-child(3) { animation-delay: 0.4s; }
    @keyframes bounce { 0%,60%,100% { transform: translateY(0); } 30% { transform: translateY(-5px); } }
    .msg-meta { font-size: 10.5px; color: var(--text-muted); margin-top: 2px; padding-left: 38px; }

    /* ── Welcome ── */
    .welcome { display: flex; flex-direction: column; align-items: center; justify-content: center; flex: 1; gap: 10px; padding: 32px 20px; text-align: center; }
    .welcome-emoji { font-size: 48px; }
    .welcome h2 { font-size: 20px; font-weight: 700; }
    .welcome p { color: var(--text-dim); font-size: 13.5px; max-width: 300px; }

    /* ── Input area ── */
    .input-area { padding: 10px 14px; padding-bottom: calc(10px + env(safe-area-inset-bottom)); padding-right: calc(14px + env(safe-area-inset-right)); padding-left: calc(14px + env(safe-area-inset-left)); background: var(--surface); border-top: 1px solid var(--border); flex-shrink: 0; }
    .input-row { display: flex; gap: 8px; align-items: flex-end; background: var(--surface2); border: 1px solid var(--border); border-radius: 13px; padding: 8px 8px 8px 14px; transition: border-color 0.15s; }
    .input-row:focus-within { border-color: rgba(249,115,22,0.5); }
    textarea { flex: 1; background: none; border: none; outline: none; color: var(--text); font: inherit; resize: none; min-height: 22px; max-height: 140px; overflow-y: auto; line-height: 1.5; font-size: 16px; }
    textarea::placeholder { color: var(--text-muted); }
    .send-btn { width: 34px; height: 34px; border-radius: 9px; background: var(--accent); border: none; cursor: pointer; display: flex; align-items: center; justify-content: center; flex-shrink: 0; transition: opacity 0.15s, transform 0.1s; }
    .send-btn:hover { opacity: 0.9; }
    .send-btn:active { transform: scale(0.93); }
    .send-btn:disabled { opacity: 0.3; cursor: default; transform: none; }
    .send-btn svg { width: 16px; height: 16px; fill: #fff; }
    .input-hint { font-size: 11px; color: var(--text-muted); margin-top: 6px; text-align: center; }

    /* ── Session rename inline ── */
    .session-name-input {
      background: none; border: none; outline: none; color: var(--text);
      font: inherit; font-size: 12.5px; font-weight: 500; width: 100%;
      border-bottom: 1px solid var(--accent);
    }

    /* ── Markdown toggle btn ── */
    .md-btn { font-size: 11px; font-weight: 700; padding: 3px 7px; border-radius: 5px; letter-spacing: 0.3px; }
    .md-btn.active { background: var(--accent); color: #fff; border-color: transparent; }
    .sync-btn { font-size: 11px; font-weight: 700; padding: 3px 7px; border-radius: 5px; letter-spacing: 0.3px; }
    .sync-btn.active { background: #06b6d4; color: #fff; border-color: transparent; }

    /* ── Markdown content ── */
    .md-content { line-height: 1.6; white-space: normal; }
    .md-content p { margin: 0 0 8px; }
    .md-content p:last-child { margin-bottom: 0; }
    .md-content h1,.md-content h2,.md-content h3,.md-content h4 { font-weight: 700; margin: 12px 0 6px; line-height: 1.3; }
    .md-content h1 { font-size: 1.2em; }
    .md-content h2 { font-size: 1.1em; }
    .md-content h3 { font-size: 1em; }
    .md-content ul,.md-content ol { padding-left: 20px; margin: 6px 0; }
    .md-content li { margin: 3px 0; }
    .md-content code { background: rgba(255,255,255,0.1); border-radius: 4px; padding: 1px 5px; font-family: ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace; font-size: 0.88em; }
    .md-content pre { background: rgba(0,0,0,0.35); border: 1px solid rgba(255,255,255,0.08); border-radius: 8px; padding: 10px 12px; overflow-x: auto; margin: 8px 0; }
    .md-content pre code { background: none; padding: 0; font-size: 0.85em; }
    .md-content blockquote { border-left: 3px solid var(--accent); margin: 8px 0; padding: 4px 12px; color: var(--text-dim); }
    .md-content a { color: #60a5fa; text-decoration: underline; }
    .md-content hr { border: none; border-top: 1px solid var(--border); margin: 10px 0; }
    .md-content table { border-collapse: collapse; width: 100%; margin: 8px 0; font-size: 0.9em; }
    .md-content th,.md-content td { border: 1px solid rgba(255,255,255,0.12); padding: 5px 10px; text-align: left; }
    .md-content th { background: rgba(255,255,255,0.06); font-weight: 600; }
    .md-content strong { font-weight: 700; }
    .md-content em { font-style: italic; }
  </style>
</head>
<body>
<div class="app">
  <!-- Header -->
  <div class="header">
    <button class="icon-btn" id="sidebar-toggle" title="切换侧边栏">&#9776;</button>
    <div class="header-logo">&#x1F431;</div>
    <div style="flex:1">
      <div class="header-title">OpenClaw Chat</div>
      <div class="header-sub" id="header-sub">Mochi &#x1F431; &middot; agent: main</div>
    </div>
    <button class="icon-btn notif-btn" id="notif-btn" title="开启通知" style="display:none">&#x1F514;</button>
    <button class="icon-btn md-btn" id="md-btn" title="Markdown 渲染">MD</button>
    <button class="icon-btn sync-btn" id="sync-btn" title="同步到飞书">飞书</button>
    <div class="status-dot" id="status-dot"></div>
  </div>

  <div class="main">
    <!-- Sidebar -->
    <div class="sidebar" id="sidebar">
      <div class="sidebar-inner">
        <div class="sidebar-head">
          <span>会话</span>
          <button class="new-session-btn" id="new-session-btn" title="新建会话">&#xFF0B;</button>
        </div>
        <div class="session-list" id="session-list"></div>
      </div>
    </div>

    <!-- Chat pane -->
    <div class="chat-pane">
      <!-- Stats bar -->
      <div class="stats-bar" id="stats-bar">
        <div class="stats-pill">
          <span class="stats-label">会话</span>
          <span class="stats-val" id="s-session" title="">&#x2014;</span>
        </div>
        <div class="stats-pill">
          <span class="stats-label">模型</span>
          <span class="stats-val" id="s-model">&#x2014;</span>
        </div>
        <div class="stats-pill ctx-bar-wrap">
          <span class="stats-label">上下文</span>
          <div class="ctx-bar"><div class="ctx-bar-fill" id="s-ctx-fill" style="width:0%"></div></div>
          <span class="stats-val" id="s-ctx-text">&#x2014;</span>
        </div>
        <div class="stats-pill" id="s-compaction-pill" style="display:none">
          <span class="stats-label">压缩</span>
          <span class="stats-val" id="s-compaction">&#x2014;</span>
        </div>
        <div class="token-chips" id="s-token-chips" style="display:none">
          <span class="chip in"    id="s-tok-in">&#x2191; &#x2014;</span>
          <span class="chip out"   id="s-tok-out">&#x2193; &#x2014;</span>
          <span class="chip cache" id="s-tok-cache">cache &#x2014;</span>
        </div>
        <div class="stats-pill" id="s-balance-pill" style="display:none">
          <span class="stats-label">余额</span>
          <span class="stats-val" id="s-balance">&#x2014;</span>
        </div>
      </div>

      <!-- Messages -->
      <div class="messages" id="messages">
        <div class="welcome" id="welcome">
          <div class="welcome-emoji">&#x1F431;</div>
          <h2>Mochi 准备好了</h2>
          <p>有什么需要帮忙的吗？直接打字发消息吧！</p>
        </div>
      </div>

      <!-- Input -->
      <div class="input-area">
        <div class="input-row">
          <textarea id="input" placeholder="输入消息… (Enter 发送，Shift+Enter 换行)" rows="1" autocomplete="off"></textarea>
          <button class="send-btn" id="send-btn" disabled>
            <svg viewBox="0 0 24 24"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg>
          </button>
        </div>
        <div class="input-hint">OpenClaw 2026.2.26 &middot; <span id="session-label">默认会话</span></div>
      </div>
    </div>
  </div>
</div>

<script>
(() => {
  // ── DOM refs ──────────────────────────────────────────────
  const messagesEl   = document.getElementById("messages");
  const inputEl      = document.getElementById("input");
  const sendBtn      = document.getElementById("send-btn");
  const statusDot    = document.getElementById("status-dot");
  const sidebarEl    = document.getElementById("sidebar");
  const sessionList  = document.getElementById("session-list");
  const sessionLabel = document.getElementById("session-label");
  const sSession     = document.getElementById("s-session");
  const sModel       = document.getElementById("s-model");
  const sCtxFill     = document.getElementById("s-ctx-fill");
  const sCtxText     = document.getElementById("s-ctx-text");
  const sCompPill    = document.getElementById("s-compaction-pill");
  const sComp        = document.getElementById("s-compaction");
  const sChips       = document.getElementById("s-token-chips");
  const sTokIn       = document.getElementById("s-tok-in");
  const sTokOut      = document.getElementById("s-tok-out");
  const sTokCache    = document.getElementById("s-tok-cache");
  const notifBtn     = document.getElementById("notif-btn");
  const mdBtn        = document.getElementById("md-btn");
  const syncBtn      = document.getElementById("sync-btn");

  // ── Markdown toggle ────────────────────────────────────────
  let mdEnabled = localStorage.getItem("oc_md") !== "0";
  function applyMdBtn() {
    mdBtn.classList.toggle("active", mdEnabled);
    mdBtn.title = mdEnabled ? "关闭 Markdown 渲染" : "开启 Markdown 渲染";
  }
  applyMdBtn();
  mdBtn.addEventListener("click", () => {
    mdEnabled = !mdEnabled;
    localStorage.setItem("oc_md", mdEnabled ? "1" : "0");
    applyMdBtn();
    const cur = allSessions[currentSessionId];
    if (cur) renderMessages(cur);
  });

  // ── Feishu sync toggle ────────────────────────────────────
  let feishuSync = localStorage.getItem("oc_feishu_sync") !== "0";
  function applySyncBtn() {
    syncBtn.classList.toggle("active", feishuSync);
    syncBtn.title = feishuSync ? "关闭飞书同步" : "开启飞书同步";
  }
  applySyncBtn();
  syncBtn.addEventListener("click", () => {
    feishuSync = !feishuSync;
    localStorage.setItem("oc_feishu_sync", feishuSync ? "1" : "0");
    applySyncBtn();
  });

  const AUTO_SESSION_ID   = "auto-feed";
  const AUTO_SESSION_NAME = "自动通知";
  const autoUnseen = {};
  let autoSource = null;
  let autoReconnectTimer = null;

  let busy = false;
  let currentSessionId = null;
  let allSessions = {};

  // ── Utils ─────────────────────────────────────────────────
  function fmtK(n) { return n == null ? "—" : n >= 1000 ? (n/1000).toFixed(1)+"k" : String(n); }

  function relativeTime(ts) {
    const diff = (Date.now() - ts) / 1000;
    if (diff < 60)    return "刚刚";
    if (diff < 3600)  return Math.floor(diff/60) + "分钟前";
    if (diff < 86400) return Math.floor(diff/3600) + "小时前";
    const d = new Date(ts);
    return (d.getMonth()+1) + "/" + d.getDate();
  }

  // ── Stats bar ─────────────────────────────────────────────
  function updateStats(agentMeta, contextWindow) {
    if (!agentMeta) return;
    const model = agentMeta.model || "—";
    const sessionId = agentMeta.sessionId || "—";
    const usage = agentMeta.usage || {};
    const promptTokens = agentMeta.promptTokens;
    const compactionCount = agentMeta.compactionCount || 0;
    const ctxMax = contextWindow || 16384;
    sModel.textContent = model;
    sSession.textContent = sessionId.slice(-8);
    sSession.title = sessionId;
    if (promptTokens != null) {
      const pct = Math.min((promptTokens/ctxMax)*100, 100);
      sCtxFill.style.width = pct + "%";
      const cls = pct>=90 ? "danger" : pct>=70 ? "warn" : "";
      sCtxFill.className = "ctx-bar-fill" + (cls ? " "+cls : "");
      sCtxText.className = "stats-val"    + (cls ? " "+cls : "");
      sCtxText.textContent = fmtK(promptTokens) + " / " + fmtK(ctxMax);
    }
    if (compactionCount > 0) { sCompPill.style.display = ""; sComp.textContent = "×"+compactionCount; }
    if (usage.input != null || usage.output != null) {
      sChips.style.display = "";
      sTokIn.textContent    = "↑ " + fmtK(usage.input);
      sTokOut.textContent   = "↓ " + fmtK(usage.output);
      sTokCache.textContent = "cache " + fmtK(usage.cacheRead || 0);
    }
  }

  // ── Sidebar ───────────────────────────────────────────────
  let sidebarOpen = false;
  sidebarEl.classList.add("collapsed");
  document.getElementById("sidebar-toggle").onclick = () => {
    sidebarOpen = !sidebarOpen;
    sidebarEl.classList.toggle("collapsed", !sidebarOpen);
  };

  function renderSidebar() {
    sessionList.innerHTML = "";
    const sorted = Object.values(allSessions).sort((a,b) => b.updatedAt - a.updatedAt);
    for (const s of sorted) {
      const item = document.createElement("div");
      item.className = "session-item" + (s.id === currentSessionId ? " active" : "");
      item.dataset.id = s.id;
      const isAuto = s.id === AUTO_SESSION_ID;

      const nameEl = document.createElement("div");
      nameEl.className = "session-name";
      nameEl.textContent = s.name;

      const metaEl = document.createElement("div");
      metaEl.className = "session-meta";
      metaEl.textContent = (s.messages?.length || 0) + " 条 · " + relativeTime(s.updatedAt);

      const delBtn = document.createElement("button");
      delBtn.className = "session-del";
      delBtn.textContent = "×";
      delBtn.title = "删除会话";
      if (!isAuto) {
        delBtn.onclick = (e) => { e.stopPropagation(); deleteSession(s.id); };
      } else {
        delBtn.style.display = "none";
      }

      if (!isAuto) {
        nameEl.ondblclick = (e) => {
          e.stopPropagation();
          const inp = document.createElement("input");
          inp.className = "session-name-input";
          inp.value = s.name;
          nameEl.replaceWith(inp);
          inp.focus(); inp.select();
          const finish = () => {
            const newName = inp.value.trim() || s.name;
            renameSession(s.id, newName);
          };
          inp.onblur = finish;
          inp.onkeydown = (ev) => { if (ev.key === "Enter") inp.blur(); if (ev.key === "Escape") { inp.value = s.name; inp.blur(); } };
        };
      }

      item.appendChild(nameEl);
      item.appendChild(metaEl);
      item.appendChild(delBtn);
      const unseen = autoUnseen[s.id] || 0;
      if (unseen > 0) {
        const badge = document.createElement("span");
        badge.className = "session-badge";
        badge.textContent = unseen > 99 ? "99+" : String(unseen);
        item.appendChild(badge);
      }
      item.onclick = () => switchSession(s.id);
      sessionList.appendChild(item);
    }
  }

  // ── Message rendering ─────────────────────────────────────
  function clearMessages() {
    messagesEl.innerHTML = "";
    const welcome = document.createElement("div");
    welcome.className = "welcome";
    welcome.id = "welcome";
    welcome.innerHTML = "<div class='welcome-emoji'>🐱</div><h2>Mochi 准备好了</h2><p>有什么需要帮忙的吗？</p>";
    messagesEl.appendChild(welcome);
  }

  function removeWelcome() {
    const w = document.getElementById("welcome");
    if (w) w.remove();
  }

  function appendMsg(role, text, ts, isError) {
    removeWelcome();
    const wrap = document.createElement("div");
    wrap.className = "msg " + role;
    const avatar = document.createElement("div");
    avatar.className = "avatar";
    avatar.textContent = role === "user" ? "🧑" : "🐱";
    const bubble = document.createElement("div");
    bubble.className = "bubble" + (isError ? " error" : "");
    if (role === "bot" && mdEnabled && !isError && typeof marked !== "undefined") {
      const div = document.createElement("div");
      div.className = "md-content";
      div.innerHTML = marked.parse(text, { breaks: true });
      bubble.appendChild(div);
    } else {
      bubble.textContent = text;
    }
    wrap.appendChild(avatar);
    wrap.appendChild(bubble);
    messagesEl.appendChild(wrap);
    if (ts && role === "bot") {
      const meta = document.createElement("div");
      meta.className = "msg-meta";
      meta.textContent = new Date(ts).toLocaleTimeString("zh-CN", {hour:"2-digit",minute:"2-digit"});
      messagesEl.appendChild(meta);
    }
    return wrap;
  }

  function renderMessages(session) {
    clearMessages();
    if (!session || !session.messages || session.messages.length === 0) return;
    const ordered = [...session.messages].sort((a, b) => {
      const aTs = Number.isFinite(a?.ts) ? a.ts : Number.MAX_SAFE_INTEGER;
      const bTs = Number.isFinite(b?.ts) ? b.ts : Number.MAX_SAFE_INTEGER;
      if (aTs !== bTs) return aTs - bTs;
      return 0;
    });
    for (const m of ordered) {
      appendMsg(m.role, m.text, m.ts, false);
    }
    scrollBottom();
  }

  function addTyping() {
    removeWelcome();
    const wrap = document.createElement("div");
    wrap.className = "msg bot"; wrap.id = "typing-indicator";
    const avatar = document.createElement("div");
    avatar.className = "avatar"; avatar.textContent = "🐱";
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.innerHTML = '<div class="typing-dots"><span></span><span></span><span></span></div>';
    wrap.appendChild(avatar); wrap.appendChild(bubble);
    messagesEl.appendChild(wrap);
    scrollBottom();
  }
  function removeTyping() { const el = document.getElementById("typing-indicator"); if (el) el.remove(); }

  function scrollBottom() { messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: "smooth" }); }

  // ── Session operations ────────────────────────────────────
  const LS_KEY = "openclaw_session_cache";

  function normalizeClientMessages(messages) {
    if (!Array.isArray(messages)) return [];
    const ordered = [...messages].sort((a, b) => {
      const aTs = Number.isFinite(a?.ts) ? a.ts : Number.MAX_SAFE_INTEGER;
      const bTs = Number.isFinite(b?.ts) ? b.ts : Number.MAX_SAFE_INTEGER;
      if (aTs !== bTs) return aTs - bTs;
      return 0;
    });
    const autoIds = new Set();
    const deduped = [];
    for (const msg of ordered) {
      const autoId = msg?.autoId || msg?.meta?.autoId || null;
      if (autoId) {
        if (autoIds.has(autoId)) continue;
        autoIds.add(autoId);
      }
      const prev = deduped[deduped.length - 1];
      if (prev) {
        const sameRole = (prev.role || "bot") === (msg.role || "bot");
        const sameText = (prev.text || "") === (msg.text || "");
        const sameSource = (prev.meta?.sourceSession || "") === (msg.meta?.sourceSession || "");
        if (sameRole && sameText) {
          if (Number.isFinite(prev.ts) && Number.isFinite(msg.ts) && prev.ts === msg.ts) continue;
          if (sameSource && Number.isFinite(prev.ts) && Number.isFinite(msg.ts) && Math.abs(msg.ts - prev.ts) <= 2000) continue;
        }
      }
      deduped.push(msg);
    }
    return deduped;
  }

  function cacheSessions(payload) {
    try {
      const data = payload || { current: currentSessionId, sessions: allSessions };
      localStorage.setItem(LS_KEY, JSON.stringify(data));
    } catch {}
  }

  function applySessionStore(d) {
    allSessions = d.sessions || {};
    currentSessionId = d.current;
    for (const session of Object.values(allSessions)) {
      if (session && Array.isArray(session.messages)) {
        session.messages = normalizeClientMessages(session.messages);
      }
    }
    if (currentSessionId === AUTO_SESSION_ID) delete autoUnseen[AUTO_SESSION_ID];
    renderSidebar();
    const cur = allSessions[currentSessionId];
    if (cur) {
      sessionLabel.textContent = cur.name;
      renderMessages(cur);
    }
  }

  async function loadSessions() {
    try {
      const cached = JSON.parse(localStorage.getItem(LS_KEY));
      if (cached) applySessionStore(cached);
    } catch {}
    const r = await fetch("/api/sessions");
    const d = await r.json();
    applySessionStore(d);
    cacheSessions();
  }

  async function switchSession(id) {
    if (id === currentSessionId) return;
    const r = await fetch("/api/sessions/current", {
      method: "PUT",
      headers: {"Content-Type":"application/json"},
      body: JSON.stringify({id}),
    });
    const d = await r.json();
    if (d.ok) {
      currentSessionId = id;
      allSessions = d.sessions;
      if (id === AUTO_SESSION_ID) delete autoUnseen[AUTO_SESSION_ID];
      sidebarOpen = false;
      sidebarEl.classList.add("collapsed");
      renderSidebar();
      const cur = allSessions[id];
      sessionLabel.textContent = cur?.name || "—";
      renderMessages(cur);
      inputEl.focus();
      cacheSessions();
    }
  }

  async function createNewSession() {
    const r = await fetch("/api/sessions", {
      method: "POST",
      headers: {"Content-Type":"application/json"},
      body: JSON.stringify({}),
    });
    const d = await r.json();
    if (d.ok) {
      allSessions = d.sessions;
      currentSessionId = d.current;
      if (currentSessionId === AUTO_SESSION_ID) delete autoUnseen[AUTO_SESSION_ID];
      renderSidebar();
      const cur = allSessions[currentSessionId];
      sessionLabel.textContent = cur?.name || "—";
      renderMessages(cur);
      inputEl.focus();
      cacheSessions();
    }
  }

  async function deleteSession(id) {
    if (Object.keys(allSessions).length <= 1) { alert("不能删除最后一个会话"); return; }
    if (!confirm("确认删除这个会话吗？")) return;
    const r = await fetch("/api/sessions/" + id, { method: "DELETE" });
    const d = await r.json();
    if (d.ok) {
      allSessions = d.sessions;
      currentSessionId = d.current;
      if (currentSessionId === AUTO_SESSION_ID) delete autoUnseen[AUTO_SESSION_ID];
      renderSidebar();
      const cur = allSessions[currentSessionId];
      sessionLabel.textContent = cur?.name || "—";
      renderMessages(cur);
      cacheSessions();
    }
  }

  async function renameSession(id, name) {
    const r = await fetch("/api/sessions/" + id, {
      method: "PATCH",
      headers: {"Content-Type":"application/json"},
      body: JSON.stringify({name}),
    });
    const d = await r.json();
    if (d.ok) {
      allSessions = d.sessions;
      if (id === currentSessionId) sessionLabel.textContent = name;
      renderSidebar();
      cacheSessions();
    }
  }

  document.getElementById("new-session-btn").onclick = createNewSession;

  // ── Input ─────────────────────────────────────────────────
  inputEl.addEventListener("input", () => {
    inputEl.style.height = "auto";
    inputEl.style.height = Math.min(inputEl.scrollHeight, 140) + "px";
    sendBtn.disabled = !inputEl.value.trim() || busy;
  });
  inputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (!sendBtn.disabled) send(); }
  });
  sendBtn.addEventListener("click", send);

  // ── Send ──────────────────────────────────────────────────
  async function send() {
    const text = inputEl.value.trim();
    if (!text || busy) return;
    busy = true;
    sendBtn.disabled = true;
    inputEl.value = ""; inputEl.style.height = "auto";

    appendMsg("user", text, null, false);
    addTyping();

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: {"Content-Type":"application/json"},
        body: JSON.stringify({ message: text, sessionId: currentSessionId, feishuSync }),
      });
      const data = await res.json();
      removeTyping();

      if (!res.ok || data.error) {
        appendMsg("bot", "出错了：" + (data.error || res.statusText), null, true);
      } else {
        const texts = data.texts || (data.text ? [data.text] : ["(空响应)"]);
        texts.forEach((t, i) => appendMsg("bot", t, i === texts.length - 1 ? data.ts : null, false));
        if (data.agentMeta) updateStats(data.agentMeta, data.contextWindow);
        allSessions = data.sessions || allSessions;
        cacheSessions();
        renderSidebar();
      }
    } catch (err) {
      removeTyping();
      appendMsg("bot", "网络错误：" + err.message, null, true);
    }
    busy = false;
    sendBtn.disabled = !inputEl.value.trim();
    inputEl.focus();
    scrollBottom();
  }

  // ── Health ────────────────────────────────────────────────
  async function checkHealth() {
    try {
      const r = await fetch("/api/health");
      const d = await r.json();
      statusDot.classList.toggle("offline", !d.ok);
    } catch { statusDot.classList.add("offline"); }
  }

  async function loadAgentStats() {
    try {
      const r = await fetch("/api/session");
      if (!r.ok) return;
      const d = await r.json();
      if (d.agentMeta) updateStats(d.agentMeta, d.contextWindow);
    } catch {}
  }

  // ── DeepSeek balance ──────────────────────────────────────
  const sBalancePill = document.getElementById("s-balance-pill");
  const sBalance     = document.getElementById("s-balance");

  async function loadBalance() {
    try {
      const r = await fetch("/api/deepseek/balance");
      if (!r.ok) return;
      const d = await r.json();
      const info = (d.balance_infos || []).find(b => b.currency === "CNY") ||
                   (d.balance_infos || [])[0];
      if (!info) return;
      const val = parseFloat(info.total_balance);
      sBalance.textContent = info.currency === "CNY" ? "¥" + val.toFixed(2) : "$" + val.toFixed(4);
      sBalance.className = "stats-val" + (val < 1 ? " danger" : val < 5 ? " warn" : "");
      sBalancePill.style.display = "";
    } catch {}
  }

  // ── Auto stream ───────────────────────────────────────────
  function initAutoStream() {
    if (typeof EventSource === "undefined") return;
    if (autoSource) { autoSource.close(); autoSource = null; }
    const src = new EventSource("/api/auto/stream");
    src.addEventListener("auto", (event) => {
      try {
        const payload = JSON.parse(event.data);
        handleAutoPayload(payload);
      } catch (err) {
        console.error("[auto] 无法解析自动消息", err);
      }
    });
    src.addEventListener("ping", () => {});
    src.onerror = () => {
      src.close();
      autoSource = null;
      if (!autoReconnectTimer) {
        autoReconnectTimer = setTimeout(() => {
          autoReconnectTimer = null;
          initAutoStream();
        }, 4000);
      }
    };
    autoSource = src;
  }

  function handleAutoPayload(payload) {
    if (!payload || !payload.text) return;
    const sid = AUTO_SESSION_ID;
    const ts = payload.ts || Date.now();
    const role = payload.role === "user" ? "user" : "bot";
    if (!allSessions[sid]) {
      allSessions[sid] = {
        id: sid,
        name: AUTO_SESSION_NAME,
        createdAt: ts,
        updatedAt: ts,
        messages: [],
      };
    }
    const session = allSessions[sid];
    if (!Array.isArray(session.messages)) session.messages = [];
    const exists = session.messages.some((m) =>
      m.autoId === payload.id ||
      m.meta?.autoId === payload.id ||
      (m.ts === ts && m.text === payload.text && m.role === role) ||
      (
        m.role === role &&
        m.text === payload.text &&
        (m.meta?.sourceSession || "") === (payload.sessionKey || "") &&
        Number.isFinite(m.ts) &&
        Math.abs(m.ts - ts) <= 2000
      )
    );
    if (exists) return;
    const msg = {
      role,
      text: payload.text,
      ts,
      autoId: payload.id,
      meta: {
        autoId: payload.id,
        sourceSession: payload.sessionKey || null,
        channel: payload.channel || null,
        sourceLabel: payload.originLabel || null,
      },
    };
    session.messages.push(msg);
    session.updatedAt = ts;
    if (currentSessionId === sid) {
      appendMsg(role, msg.text, ts, false);
      scrollBottom();
      delete autoUnseen[sid];
    } else {
      autoUnseen[sid] = (autoUnseen[sid] || 0) + 1;
    }
    renderSidebar();
    cacheSessions();
  }

  // ── Service Worker & Push ─────────────────────────────────
  let swReg = null;

  function urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    const raw = atob(base64);
    return Uint8Array.from(Array.from(raw).map(c => c.charCodeAt(0)));
  }

  async function initPush() {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) return;
    try {
      swReg = await navigator.serviceWorker.register("/sw.js");
      const existing = await swReg.pushManager.getSubscription();
      notifBtn.style.display = "";
      if (existing) {
        notifBtn.textContent = "🔕";
        notifBtn.title = "关闭通知";
      } else {
        notifBtn.textContent = "🔔";
        notifBtn.title = "开启通知";
      }
    } catch (e) {
      console.warn("[push] SW 注册失败:", e);
    }
  }

  notifBtn.addEventListener("click", async () => {
    if (!swReg) return;
    const existing = await swReg.pushManager.getSubscription();
    if (existing) {
      await existing.unsubscribe();
      await fetch("/api/push/subscribe", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint: existing.endpoint }),
      });
      notifBtn.textContent = "🔔";
      notifBtn.title = "开启通知";
    } else {
      try {
        const r = await fetch("/api/push/public-key");
        const { publicKey } = await r.json();
        const sub = await swReg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        });
        await fetch("/api/push/subscribe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(sub),
        });
        notifBtn.textContent = "🔕";
        notifBtn.title = "关闭通知";
      } catch (e) {
        alert("无法开启通知: " + e.message);
      }
    }
  });

  // ── Init ──────────────────────────────────────────────────
  checkHealth();
  loadSessions();
  loadAgentStats();
  loadBalance();
  initAutoStream();
  initPush();
  setInterval(checkHealth, 30000);
  setInterval(loadBalance, 300000);
  inputEl.focus();
})();
</script>
</body>
</html>`;

// ── Auto-delivery helpers ─────────────────────────────────────────────────────

function ensureAutoSession(store) {
  if (!store.sessions[AUTO_SESSION_ID]) {
    const now = Date.now();
    store.sessions[AUTO_SESSION_ID] = {
      id: AUTO_SESSION_ID,
      name: AUTO_SESSION_NAME,
      createdAt: now,
      updatedAt: now,
      messages: [],
      system: true,
    };
  }
  if (!Array.isArray(store.sessions[AUTO_SESSION_ID].messages)) {
    store.sessions[AUTO_SESSION_ID].messages = [];
  }
  return store.sessions[AUTO_SESSION_ID];
}

function seedAutoHistory() {
  try {
    const store = loadWebSessions();
    const session = store.sessions?.[AUTO_SESSION_ID];
    if (!session || !Array.isArray(session.messages)) return;
    const tail = session.messages.slice(-AUTO_HISTORY_LIMIT);
    for (const msg of tail) {
      autoHistory.push({
        id: msg.meta?.autoId || msg.autoId || crypto.randomUUID(),
        role: msg.role === "user" ? "user" : "bot",
        text: msg.text,
        ts: msg.ts,
        sessionKey: msg.meta?.sourceSession || null,
        channel: msg.meta?.channel || null,
        originLabel: msg.meta?.sourceLabel || null,
        sessionName: session.name || AUTO_SESSION_NAME,
      });
    }
  } catch (err) {
    console.warn("[auto] 无法读取历史记录:", err.message);
  }
}

function initAutoDelivery() {
  refreshDeliveryTargets();
  deliveryRefreshTimer = setInterval(refreshDeliveryTargets, 60000);
  deliveryPollTimer = setInterval(pollAllMonitors, DELIVERY_POLL_MS);
  feishuSyncPollTimer = setInterval(pollAllFeishuSyncs, FEISHU_SYNC_POLL_MS);
  if (deliveryRefreshTimer?.unref) deliveryRefreshTimer.unref();
  if (deliveryPollTimer?.unref) deliveryPollTimer.unref();
  if (feishuSyncPollTimer?.unref) feishuSyncPollTimer.unref();
}

function refreshDeliveryTargets() {
  let parsed;
  try {
    const raw = fs.readFileSync(OPENCLAW_SESSIONS_FILE, "utf8");
    parsed = JSON.parse(raw);
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.warn("[auto] 读取 OpenClaw 会话失败:", err.message);
    }
    return;
  }
  const wanted = new Set();
  for (const [key, entry] of Object.entries(parsed)) {
    if (!entry || !entry.sessionFile) continue;
    if (DELIVERY_SESSION_KEY && key !== DELIVERY_SESSION_KEY) continue;
    const channel = entry.deliveryContext?.channel || entry.lastChannel || entry.origin?.provider || null;
    if (DELIVERY_CHANNEL && channel && channel !== DELIVERY_CHANNEL) continue;
    if (DELIVERY_TO && entry.deliveryContext?.to && entry.deliveryContext.to !== DELIVERY_TO) continue;
    if (!entry.deliveryContext && !DELIVERY_SESSION_KEY) continue;
    const file = entry.sessionFile;
    wanted.add(file);
    if (!deliveryMonitors.has(file)) {
      const monitor = {
        sessionKey: key,
        sessionId: entry.sessionId,
        displayName: entry.origin?.label || entry.deliveryContext?.channel || AUTO_SESSION_NAME,
        channel,
        file,
        buffer: "",
        offset: 0,
        reading: false,
      };
      try {
        const stats = fs.statSync(file);
        monitor.offset = stats.size;
      } catch {
        monitor.offset = 0;
      }
      deliveryMonitors.set(file, monitor);
      console.log(`[auto] 正在监听会话 ${key} → ${file}`);
    }
  }
  for (const file of Array.from(deliveryMonitors.keys())) {
    if (!wanted.has(file)) {
      deliveryMonitors.delete(file);
    }
  }
}

function pollAllMonitors() {
  deliveryMonitors.forEach((monitor) => pollMonitor(monitor));
}

function pollMonitor(monitor) {
  if (!monitor || monitor.reading) return;
  let stats;
  try {
    stats = fs.statSync(monitor.file);
  } catch (err) {
    if (err.code === "ENOENT") {
      monitor.offset = 0;
      monitor.buffer = "";
    }
    return;
  }
  if (stats.size < monitor.offset) {
    monitor.offset = 0;
    monitor.buffer = "";
  }
  if (stats.size === monitor.offset) return;
  monitor.reading = true;
  const stream = fs.createReadStream(monitor.file, {
    start: monitor.offset,
    end: stats.size - 1,
    encoding: "utf8",
  });
  stream.on("data", (chunk) => processMonitorChunk(monitor, chunk));
  stream.on("error", (err) => {
    console.warn("[auto] 读取日志失败:", err.message);
    monitor.reading = false;
  });
  stream.on("end", () => {
    monitor.offset = stats.size;
    monitor.reading = false;
  });
}

function processMonitorChunk(monitor, chunk) {
  monitor.buffer += chunk;
  let newline;
  while ((newline = monitor.buffer.indexOf("\n")) >= 0) {
    const line = monitor.buffer.slice(0, newline).trim();
    monitor.buffer = monitor.buffer.slice(newline + 1);
    if (!line) continue;
    try {
      const evt = JSON.parse(line);
      handleDeliveryEvent(monitor, evt);
    } catch (err) {
      console.warn("[auto] 无法解析日志行:", err.message);
    }
  }
}

function extractTextParts(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text.trim())
    .filter(Boolean);
}

function parseExternalUserMessage(text) {
  const raw = typeof text === "string" ? text.trim() : "";
  if (!raw) return { text: "", messageId: null };

  const messageIdMatch = raw.match(/\[message_id:\s*([^\]]+)\]/i);
  const messageId = messageIdMatch ? messageIdMatch[1].trim() : null;
  const tailMatch = raw.match(/\[message_id:[^\]]+\]\s*\n([\s\S]+)$/i);
  if (tailMatch) {
    const tail = tailMatch[1].trim();
    const colonIndex = tail.indexOf(":");
    if (colonIndex >= 0) {
      return {
        text: tail.slice(colonIndex + 1).trim(),
        messageId,
      };
    }
    return { text: tail, messageId };
  }

  const dmMatch = raw.match(/DM from [^:]+:\s*([\s\S]+)$/i);
  if (dmMatch) {
    return { text: dmMatch[1].trim(), messageId };
  }

  return { text: raw, messageId };
}

function sendFeishuText(target, accountId, text) {
  if (!target || !text) return;
  execFile(
    OPENCLAW_BIN,
    ["message", "send", "--channel", "feishu", "--target", target, "--account", accountId || "default", "--message", text],
    { timeout: 15000 },
    (err) => {
      if (err) console.warn("[feishu-sync] 发送失败:", err.message);
    }
  );
}

function buildFeishuSyncTextKey(text) {
  const normalized = typeof text === "string"
    ? text.replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").trim()
    : "";
  if (!normalized) return null;
  return crypto.createHash("sha1").update(normalized).digest("hex");
}

function markFeishuSyncTextSent(sync, text) {
  const key = buildFeishuSyncTextKey(text);
  if (!sync || !key) return false;
  if (sync.sentTextKeys.has(key)) return false;
  sync.sentTextKeys.add(key);
  return true;
}

function sendFeishuSyncText(sync, text) {
  if (!sync || !text) return false;
  if (!markFeishuSyncTextSent(sync, text)) return false;
  sync.lastEventAt = Date.now();
  sendFeishuText(sync.target, sync.accountId, `🐱 ${text}`);
  return true;
}

function flushFeishuSyncFallback(syncId, texts) {
  const sync = syncId ? activeFeishuSyncs.get(syncId) : null;
  if (!sync || !Array.isArray(texts)) return;
  for (const text of texts) {
    if (!text || !text.trim()) continue;
    sendFeishuSyncText(sync, text.trim());
  }
}

function startFeishuLiveSync(userText) {
  const target = getFeishuDeliveryTarget();
  if (!target) {
    console.warn("[feishu-sync] 未找到飞书 delivery target");
    return null;
  }

  const mainSession = getMainAgentSessionEntry();
  if (!mainSession?.sessionFile) {
    console.warn("[feishu-sync] 未找到主会话日志文件");
    return null;
  }

  let offset = 0;
  try {
    offset = fs.statSync(mainSession.sessionFile).size;
  } catch {}

  const sync = {
    id: crypto.randomUUID(),
    file: mainSession.sessionFile,
    offset,
    buffer: "",
    reading: false,
    prompt: userText,
    target: target.target,
    accountId: target.accountId || "default",
    sentEventIds: new Set(),
    sentTextKeys: new Set(),
    done: false,
    expiresAt: 0,
    lastEventAt: Date.now(),
  };

  activeFeishuSyncs.set(sync.id, sync);
  sendFeishuText(sync.target, sync.accountId, `💬 ${userText}`);
  pollFeishuSync(sync);
  return sync.id;
}

function stopFeishuLiveSync(syncId) {
  const sync = activeFeishuSyncs.get(syncId);
  if (!sync) return;
  sync.done = true;
  sync.expiresAt = Date.now() + FEISHU_SYNC_GRACE_MS;
}

function pollAllFeishuSyncs() {
  for (const sync of Array.from(activeFeishuSyncs.values())) {
    pollFeishuSync(sync);
  }
}

function pollFeishuSync(sync) {
  if (!sync || sync.reading) return;

  let stats;
  try {
    stats = fs.statSync(sync.file);
  } catch (err) {
    if (err.code === "ENOENT") {
      activeFeishuSyncs.delete(sync.id);
    }
    return;
  }

  if (stats.size < sync.offset) {
    sync.offset = 0;
    sync.buffer = "";
  }

  if (stats.size === sync.offset) {
    if (sync.done && Date.now() >= sync.expiresAt) {
      activeFeishuSyncs.delete(sync.id);
    }
    return;
  }

  sync.reading = true;
  const stream = fs.createReadStream(sync.file, {
    start: sync.offset,
    end: stats.size - 1,
    encoding: "utf8",
  });

  stream.on("data", (chunk) => processFeishuSyncChunk(sync, chunk));
  stream.on("error", (err) => {
    console.warn("[feishu-sync] 读取日志失败:", err.message);
    sync.reading = false;
  });
  stream.on("end", () => {
    sync.offset = stats.size;
    sync.reading = false;
    if (sync.done && Date.now() >= sync.expiresAt) {
      activeFeishuSyncs.delete(sync.id);
    }
  });
}

function processFeishuSyncChunk(sync, chunk) {
  sync.lastEventAt = Date.now();
  sync.buffer += chunk;
  let newline;
  while ((newline = sync.buffer.indexOf("\n")) >= 0) {
    const line = sync.buffer.slice(0, newline).trim();
    sync.buffer = sync.buffer.slice(newline + 1);
    if (!line) continue;

    try {
      const evt = JSON.parse(line);
      handleFeishuSyncEvent(sync, evt);
    } catch (err) {
      console.warn("[feishu-sync] 无法解析日志行:", err.message);
    }
  }
}

function handleFeishuSyncEvent(sync, evt) {
  if (!evt || evt.type !== "message") return;
  if (sync.sentEventIds.has(evt.id)) return;

  const msg = evt.message || {};
  if (msg.role !== "assistant") return;

  const segments = extractTextParts(msg.content);
  if (!segments.length) return;

  sync.sentEventIds.add(evt.id);
  sendFeishuSyncText(sync, segments.join("\n\n"));
}

function handleDeliveryEvent(monitor, evt) {
  if (!evt || evt.type !== "message") return;
  const msg = evt.message || {};
  if (msg.role !== "assistant" && msg.role !== "user") return;
  const segments = extractTextParts(msg.content);
  if (!segments.length) return;
  let text = segments.join("\n\n");
  let payloadId = `${monitor.sessionKey}:${evt.id || msg.id || crypto.randomUUID()}`;
  if (msg.role === "user") {
    const parsed = parseExternalUserMessage(text);
    text = parsed.text;
    if (!text) return;
    if (parsed.messageId) {
      payloadId = `${monitor.sessionKey}:user:${parsed.messageId}`;
    }
  }
  const ts = evt.timestamp ? Date.parse(evt.timestamp) : Date.now();
  const payload = {
    id: payloadId,
    role: msg.role === "user" ? "user" : "bot",
    text,
    ts: Number.isNaN(ts) ? Date.now() : ts,
    sessionKey: monitor.sessionKey,
    sessionId: monitor.sessionId,
    sessionName: AUTO_SESSION_NAME,
    originLabel: monitor.displayName || null,
    channel: monitor.channel,
  };
  enqueueAutoMessage(payload);
}

function enqueueAutoMessage(payload) {
  if (!payload || !payload.text) return;
  if (autoHistory.find((m) => m.id === payload.id)) return;
  autoHistory.push(payload);
  if (autoHistory.length > AUTO_HISTORY_LIMIT) autoHistory.shift();
  persistAutoSessionMessage(payload);
  broadcastAutoMessage(payload);
  // Send Web Push to all subscribed devices
  if (webpush && payload.role !== "user") {
    const subs = loadPushSubs();
    const pushData = JSON.stringify({
      title: "OpenClaw",
      body: payload.text.slice(0, 100),
      url: "/",
    });
    for (const sub of subs) {
      webpush.sendNotification(sub, pushData).then(() => {
        if (VERBOSE_PUSH_LOGS) {
          console.log("[push] 推送成功 →", sub.endpoint.slice(0, 60));
        }
      }).catch((err) => {
        console.error("[push] 推送失败:", err.statusCode, err.message);
        if (err.statusCode === 410 || err.statusCode === 404) removePushSub(sub.endpoint);
      });
    }
  }
}

function persistAutoSessionMessage(payload) {
  try {
    const store = loadWebSessions();
    const session = ensureAutoSession(store);
    const exists = session.messages.some((m) =>
      m.meta?.autoId === payload.id ||
      (
        (m.role || "bot") === (payload.role || "bot") &&
        (m.text || "") === payload.text &&
        (m.meta?.sourceSession || "") === (payload.sessionKey || "") &&
        Number.isFinite(m.ts) &&
        Number.isFinite(payload.ts) &&
        Math.abs(m.ts - payload.ts) <= 2000
      )
    );
    if (exists) return;
    session.messages.push({
      role: payload.role || "bot",
      text: payload.text,
      ts: payload.ts,
      autoId: payload.id,
      meta: {
        autoId: payload.id,
        sourceSession: payload.sessionKey,
        channel: payload.channel,
        sourceLabel: payload.originLabel || null,
      },
    });
    session.updatedAt = payload.ts || Date.now();
    saveWebSessions(store);
  } catch (err) {
    console.warn("[auto] 写入自动消息失败:", err.message);
  }
}

function broadcastAutoMessage(payload) {
  if (autoSubscribers.size === 0) return;
  const data = `event: auto\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of Array.from(autoSubscribers)) {
    try {
      client.res.write(data);
    } catch {
      autoSubscribers.delete(client);
    }
  }
}

function broadcastAutoPing() {
  if (autoSubscribers.size === 0) return;
  const data = "event: ping\ndata: {}\n\n";
  for (const client of Array.from(autoSubscribers)) {
    try {
      client.res.write(data);
    } catch {
      autoSubscribers.delete(client);
    }
  }
}

if (AUTO_STREAM_ENABLED) {
  seedAutoHistory();
  initAutoDelivery();
  autoPingTimer = setInterval(broadcastAutoPing, AUTO_PING_MS);
  if (autoPingTimer?.unref) autoPingTimer.unref();
}

// ── HTTP helpers ──────────────────────────────────────────────────────────────

function jsonResp(res, code, body) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => (body += chunk));
    req.on("end", () => {
      try { resolve(JSON.parse(body)); }
      catch { resolve({}); }
    });
    req.on("error", reject);
  });
}

// ── HTTPS server ──────────────────────────────────────────────────────────────

const sslOptions = {
  key:  fs.readFileSync(path.join(CERTS_DIR, "server.key")),
  cert: fs.readFileSync(path.join(CERTS_DIR, "server.crt")),
};

const server = require("https").createServer(sslOptions, async (req, res) => {
  const url = new URL(req.url, "https://localhost");

  // HSTS — enforce HTTPS for 1 year
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");

  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  // ── Public routes (no auth required) ──────────────────────────────────────

  // GET /sw.js → Service Worker
  if (req.method === "GET" && url.pathname === "/sw.js") {
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
    res.end(SERVICE_WORKER_JS);
    return;
  }

  // GET /manifest.json → PWA manifest
  if (req.method === "GET" && url.pathname === "/manifest.json") {
    res.writeHead(200, { "Content-Type": "application/manifest+json; charset=utf-8" });
    res.end(MANIFEST_JSON);
    return;
  }

  // GET /icon.svg → App icon
  if (req.method === "GET" && url.pathname === "/icon.svg") {
    res.writeHead(200, { "Content-Type": "image/svg+xml" });
    res.end(ICON_SVG);
    return;
  }

  // GET /certs/ca.crt → Download CA cert for iPhone installation
  if (req.method === "GET" && url.pathname === "/certs/ca.crt") {
    try {
      const cert = fs.readFileSync(path.join(CERTS_DIR, "ca.crt"));
      res.writeHead(200, {
        "Content-Type": "application/x-x509-ca-cert",
        "Content-Disposition": "attachment; filename=openclaw-ca.crt",
      });
      res.end(cert);
    } catch { jsonResp(res, 404, { error: "Not found" }); }
    return;
  }

  // GET /api/push/public-key → VAPID public key (needed before subscription)
  if (req.method === "GET" && url.pathname === "/api/push/public-key") {
    if (!VAPID_PUBLIC_KEY) return jsonResp(res, 503, { error: "Push not available" });
    jsonResp(res, 200, { publicKey: VAPID_PUBLIC_KEY });
    return;
  }

  // POST /api/auth/login → verify token, set cookie
  if (req.method === "POST" && url.pathname === "/api/auth/login") {
    const ip = req.socket.remoteAddress || "unknown";
    if (!checkLoginRate(ip)) {
      return jsonResp(res, 429, { error: "登录尝试次数过多，请稍后再试" });
    }
    const body = await readBody(req);
    if (body.token === ACCESS_TOKEN) {
      const cookieStr = `oc_session=${COOKIE_VALUE}; HttpOnly; Secure; SameSite=Strict; Max-Age=31536000; Path=/`;
      res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": cookieStr });
      res.end(JSON.stringify({ ok: true }));
    } else {
      jsonResp(res, 401, { error: "密码错误" });
    }
    return;
  }

  // POST /api/auth/logout → clear cookie
  if (req.method === "POST" && url.pathname === "/api/auth/logout") {
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Set-Cookie": "oc_session=; HttpOnly; Secure; SameSite=Strict; Max-Age=0; Path=/",
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // ── Auth middleware ────────────────────────────────────────────────────────
  if (!checkAuth(req)) {
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(LOGIN_HTML);
      return;
    }
    return jsonResp(res, 401, { error: "Unauthorized" });
  }

  // ── Authenticated routes ───────────────────────────────────────────────────

  // GET / → chat UI
  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(HTML);
    return;
  }

  // GET /api/health
  if (req.method === "GET" && url.pathname === "/api/health") {
    execFile(OPENCLAW_BIN, ["gateway", "call", "health", "--json"], { timeout: 8000 }, (err, stdout) => {
      if (err) return jsonResp(res, 503, { ok: false, error: err.message });
      try { jsonResp(res, 200, { ok: true, gateway: JSON.parse(stdout) }); }
      catch { jsonResp(res, 200, { ok: true }); }
    });
    return;
  }

  // GET /api/session → openclaw session info
  if (req.method === "GET" && url.pathname === "/api/session") {
    try {
      const raw = fs.readFileSync(OPENCLAW_SESSIONS_FILE, "utf8");
      const sessions = JSON.parse(raw);
      const sessionKey = `agent:${AGENT}:main`;
      const session = sessions[sessionKey] || Object.values(sessions).find(s => s.sessionId) || {};
      let model = session.lastModel || null;
      if (!model && session.sessionFile) {
        try {
          const buf = Buffer.alloc(4096);
          const fd = fs.openSync(session.sessionFile, "r");
          const size = fs.fstatSync(fd).size;
          const start = Math.max(0, size - 4096);
          fs.readSync(fd, buf, 0, Math.min(4096, size), start);
          fs.closeSync(fd);
          const tail = buf.toString("utf8");
          for (const line of tail.split("\n").reverse()) {
            try {
              const evt = JSON.parse(line.trim());
              const m = evt?.message?.model || evt?.agentMeta?.model || evt?.meta?.agentMeta?.model;
              if (m) { model = m; break; }
            } catch {}
          }
        } catch {}
      }
      const contextWindow = model ? (CONTEXT_WINDOWS[model] || null) : null;
      const promptTokens = (session.cacheRead || 0);
      const agentMeta = {
        sessionId: session.sessionId || null,
        model,
        compactionCount: session.compactionCount || 0,
        usage: { input: 0, output: 0, cacheRead: session.cacheRead || 0, total: session.cacheRead || 0 },
        promptTokens,
      };
      jsonResp(res, 200, { ok: true, sessionKey, agentMeta, contextWindow });
    } catch (err) {
      jsonResp(res, 500, { ok: false, error: err.message });
    }
    return;
  }

  // GET /api/auto/messages → latest auto-delivery items
  if (req.method === "GET" && url.pathname === "/api/auto/messages") {
    if (!AUTO_STREAM_ENABLED) return jsonResp(res, 404, { ok: false, error: "auto messaging disabled" });
    jsonResp(res, 200, { ok: true, messages: autoHistory });
    return;
  }

  // GET /api/auto/stream → SSE stream for auto messages
  if (req.method === "GET" && url.pathname === "/api/auto/stream") {
    if (!AUTO_STREAM_ENABLED) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("auto messaging disabled");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 5000\n\n");
    const client = { id: crypto.randomUUID(), res };
    autoSubscribers.add(client);
    autoHistory.forEach((msg) => {
      res.write(`event: auto\ndata: ${JSON.stringify(msg)}\n\n`);
    });
    req.on("close", () => {
      autoSubscribers.delete(client);
    });
    return;
  }

  // GET /api/sessions → list web sessions
  if (req.method === "GET" && url.pathname === "/api/sessions") {
    const store = loadWebSessions();
    jsonResp(res, 200, { current: store.current, sessions: store.sessions });
    return;
  }

  // POST /api/sessions → create new session
  if (req.method === "POST" && url.pathname === "/api/sessions") {
    const body = await readBody(req);
    const store = loadWebSessions();
    const id = crypto.randomUUID();
    const count = Object.keys(store.sessions).length + 1;
    const now = Date.now();
    store.sessions[id] = {
      id, name: body.name || `会话 ${count}`,
      createdAt: now, updatedAt: now, messages: [],
    };
    store.current = id;
    saveWebSessions(store);
    jsonResp(res, 200, { ok: true, current: store.current, sessions: store.sessions });
    return;
  }

  // PUT /api/sessions/current → switch current session
  if (req.method === "PUT" && url.pathname === "/api/sessions/current") {
    const body = await readBody(req);
    const store = loadWebSessions();
    if (!store.sessions[body.id]) return jsonResp(res, 404, { ok: false, error: "Session not found" });
    store.current = body.id;
    saveWebSessions(store);
    jsonResp(res, 200, { ok: true, current: store.current, sessions: store.sessions });
    return;
  }

  // PATCH /api/sessions/:id → rename
  const patchMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (req.method === "PATCH" && patchMatch) {
    const id = patchMatch[1];
    const body = await readBody(req);
    const store = loadWebSessions();
    if (!store.sessions[id]) return jsonResp(res, 404, { ok: false, error: "Session not found" });
    if (id === AUTO_SESSION_ID) return jsonResp(res, 400, { ok: false, error: "Auto session is read-only" });
    if (body.name) store.sessions[id].name = body.name.trim().slice(0, 40);
    saveWebSessions(store);
    jsonResp(res, 200, { ok: true, sessions: store.sessions });
    return;
  }

  // DELETE /api/sessions/:id
  const delMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (req.method === "DELETE" && delMatch) {
    const id = delMatch[1];
    const store = loadWebSessions();
    if (!store.sessions[id]) return jsonResp(res, 404, { ok: false, error: "Session not found" });
    if (id === AUTO_SESSION_ID) return jsonResp(res, 400, { ok: false, error: "Cannot delete auto session" });
    if (Object.keys(store.sessions).length <= 1) return jsonResp(res, 400, { ok: false, error: "Cannot delete last session" });
    delete store.sessions[id];
    if (store.current === id) store.current = Object.keys(store.sessions)[0];
    saveWebSessions(store);
    jsonResp(res, 200, { ok: true, current: store.current, sessions: store.sessions });
    return;
  }

  // POST /api/push/subscribe → store push subscription
  if (req.method === "POST" && url.pathname === "/api/push/subscribe") {
    const body = await readBody(req);
    if (!body || !body.endpoint) return jsonResp(res, 400, { error: "Invalid subscription" });
    const subs = loadPushSubs();
    if (!subs.find(s => s.endpoint === body.endpoint)) {
      subs.push(body);
      savePushSubs(subs);
    }
    jsonResp(res, 200, { ok: true });
    return;
  }

  // DELETE /api/push/subscribe → remove push subscription
  if (req.method === "DELETE" && url.pathname === "/api/push/subscribe") {
    const body = await readBody(req);
    if (body && body.endpoint) removePushSub(body.endpoint);
    jsonResp(res, 200, { ok: true });
    return;
  }

  // POST /api/chat → run agent turn
  if (req.method === "POST" && url.pathname === "/api/chat") {
    const body = await readBody(req);
    const { message, sessionId } = body;
    if (!message || typeof message !== "string" || !message.trim()) {
      return jsonResp(res, 400, { error: "message is required" });
    }

    const trimmedMessage = message.trim();
    const feishuSyncId = body.feishuSync ? startFeishuLiveSync(trimmedMessage) : null;
    const args = ["agent", "--agent", AGENT, "--message", message.trim(), "--json"];
    execFile(OPENCLAW_BIN, args, { timeout: 120000 }, (err, stdout) => {
      if (err) {
        if (feishuSyncId) stopFeishuLiveSync(feishuSyncId);
        console.error("[chat] agent error:", err.message);
        return jsonResp(res, 500, { error: err.message || "Agent failed" });
      }

      try {
        const data = JSON.parse(stdout);
        const payloads = data?.result?.payloads || [];
        const texts = payloads.map(p => p?.text).filter(t => t && t.trim());
        if (texts.length === 0) texts.push("(空响应)");
        if (feishuSyncId) flushFeishuSyncFallback(feishuSyncId, texts);
        const meta = data?.result?.meta || {};
        const agentMeta = meta?.agentMeta || {};
        const u = agentMeta.usage || {};
        agentMeta.promptTokens = (u.cacheRead || 0) + (u.input || 0);
        const model = agentMeta.model;
        const contextWindow = CONTEXT_WINDOWS[model] || null;
        const ts = Date.now();

        const store = loadWebSessions();
        const sid = sessionId && store.sessions[sessionId] ? sessionId : store.current;
        const session = store.sessions[sid];
        if (session) {
          session.messages.push({ role: "user", text: trimmedMessage, ts });
          texts.forEach((t, i) => session.messages.push({ role: "bot", text: t, ts: ts + 1 + i }));
          session.updatedAt = ts;
          if (session.messages.length <= texts.length + 1 && session.name.startsWith("会话 ")) {
            session.name = trimmedMessage.slice(0, 20) + (trimmedMessage.length > 20 ? "…" : "");
          }
          saveWebSessions(store);
        }

        jsonResp(res, 200, { texts, model, durationMs: meta.durationMs, runId: data?.runId, agentMeta, contextWindow, ts, sessions: store.sessions });
      } catch (parseErr) {
        console.error("[chat] parse error:", parseErr.message);
        jsonResp(res, 500, { error: "Failed to parse agent response" });
      } finally {
        if (feishuSyncId) stopFeishuLiveSync(feishuSyncId);
      }
    });
    return;
  }

  // GET /api/deepseek/balance → proxy DeepSeek balance API (hides key from browser)
  if (req.method === "GET" && url.pathname === "/api/deepseek/balance") {
    const apiKey = getDeepSeekApiKey();
    if (!apiKey) return jsonResp(res, 503, { error: "no api key" });
    https.get(
      { hostname: "api.deepseek.com", path: "/user/balance", headers: { "Authorization": `Bearer ${apiKey}`, "Accept": "application/json" } },
      (r) => {
        let body = "";
        r.on("data", c => body += c);
        r.on("end", () => {
          try { jsonResp(res, 200, JSON.parse(body)); }
          catch { jsonResp(res, 502, { error: "parse error" }); }
        });
      }
    ).on("error", e => jsonResp(res, 502, { error: e.message }));
    return;
  }

  // GET /api/debug/push-status → check delivery monitors and push subs
  if (req.method === "GET" && url.pathname === "/api/debug/push-status") {
    const monitors = [];
    for (const [file, m] of deliveryMonitors) {
      monitors.push({ sessionKey: m.sessionKey, file, offset: m.offset, channel: m.channel });
    }
    const subs = loadPushSubs();
    jsonResp(res, 200, {
      autoEnabled: AUTO_STREAM_ENABLED,
      monitors,
      pushSubCount: subs.length,
      vapidReady: !!VAPID_PUBLIC_KEY,
      autoHistoryCount: autoHistory.length,
    });
    return;
  }

  // POST /api/debug/test-push → send a test push notification
  if (req.method === "POST" && url.pathname === "/api/debug/test-push") {
    if (!webpush) return jsonResp(res, 503, { error: "web-push not available" });
    const subs = loadPushSubs();
    if (subs.length === 0) return jsonResp(res, 400, { error: "no subscriptions" });
    const pushData = JSON.stringify({ title: "OpenClaw 测试", body: "推送通知测试 ✓", url: "/" });
    const results = await Promise.allSettled(subs.map(sub =>
      webpush.sendNotification(sub, pushData).then(() => ({ ok: true, ep: sub.endpoint.slice(0, 60) }))
    ));
    results.forEach((r, i) => {
      if (r.status === "fulfilled") console.log("[push] 测试成功:", r.value.ep);
      else console.error("[push] 测试失败:", r.reason?.statusCode, r.reason?.message);
    });
    jsonResp(res, 200, { results: results.map(r => r.status === "fulfilled" ? { ok: true } : { ok: false, err: r.reason?.message }) });
    return;
  }

  jsonResp(res, 404, { error: "Not found" });
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`❌ 端口 ${PORT} 已被占用，请先执行: lsof -ti:${PORT} | xargs kill -9`);
  } else {
    console.error("Server error:", err.message);
  }
  process.exit(1);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`🦞 OpenClaw Web Chat → https://0.0.0.0:${PORT}`);
  console.log(`   Agent:        ${AGENT}`);
  console.log(`   Access token: ${ACCESS_TOKEN}`);
  if (VAPID_PUBLIC_KEY) console.log(`   VAPID pub key: ${VAPID_PUBLIC_KEY.slice(0, 20)}…`);
});
