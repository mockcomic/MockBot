const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
// The prefix grammar lives in exactly one place (Staff_prefix.js, shared with
// !config); the portal must honour the same rule or it can store a prefix —
// e.g. "@" or ">" — that the Discord-side prefix command would reject.
const { PREFIX_RE } = require('../commands/Staff_prefix');
// The welcome-text grammar lives in Staff_welcome (shared with `welcome
// message`): the portal must enforce the same rule or a stored text can 400
// every later save of unrelated guild fields.
const { WELCOME_TEXT_RE } = require('../commands/Staff_welcome');

/**
 * Admin web portal, served by the bot process itself.
 *
 * Read: bot status, per-server detail (members, channels, boosts, voice),
 * music state with remote controls, most-used commands, feedback, and the
 * audit trail of everything this page changed.
 *
 * Write: global params (prefix, cooldowns, idle-leave, vote-skip/autoplay
 * defaults, reaction roles), per-guild overrides, and command toggles that
 * switch commands on/off globally or per server. Writes go through
 * lib/runtimeConfig (config.json + DATA_DIR/runtime-config.json, applied in
 * place so the running bot honours them without a restart), lib/guildSettings
 * and lib/commandToggles, and every one is recorded in lib/auditLog.
 *
 * Security model:
 *   - Login is WEB_USER + WEB_PASS (or WEB_PASS_HASH, a hex sha256, so the
 *     .env can hold a digest instead of the password). Constant-time compares
 *     on both. Optional WEB_USERS="alice:hash,bob:hash" for named accounts —
 *     then the audit log names who changed what.
 *   - Sessions are in-memory random 32-byte tokens in an HttpOnly,
 *     SameSite=Strict cookie, sliding 12h expiry, capped count, bound to a
 *     hash of the user agent when the login carried one (a stolen cookie
 *     presented by a different UA is dead; UA-less clients skip the check).
 *   - Every state-changing POST needs the CSRF token issued with the session
 *     in an X-CSRF-Token header — SameSite is the first wall, this is the
 *     second. Login/logout use a double-submit cookie for the same reason.
 *   - Login is throttled per source address and API mutations are
 *     rate-limited too; both maps are swept, and WEB_TRUST_PROXY=1 reads the
 *     client address from X-Forwarded-For behind a proxy.
 *   - WEB_ALLOWLIST (comma-separated address prefixes, e.g. "127.,192.168.0.")
 *     hard-gates which addresses may reach the portal at all. Prefixes match
 *     on octet boundaries: "192.168.1" admits 192.168.1.0/24, not 192.168.12.34.
 *   - WEB_TLS_CERT/WEB_TLS_KEY serve HTTPS directly and flip the cookie
 *     `Secure` flag (WEB_SECURE=1 forces the flag behind a TLS proxy).
 *   - CSP locks the page down: no external resources, inline styles/scripts
 *     only (the page is one file on purpose — the reference deployment is a
 *     Raspberry Pi and there are no npm dependencies to serve).
 *   - Remote text (song titles, feedback, guild names) reaches the DOM only
 *     via JSON + textContent, so it cannot inject markup.
 *
 * Enabled when WEB_USERS names at least one account, or when WEB_USER and
 * (WEB_PASS or WEB_PASS_HASH) are present. A bind failure costs a log line,
 * never the bot.
 */

const DEFAULT_BIND = '0.0.0.0'; // all interfaces: reachable on the local network
const DEFAULT_PORT = 8787;
const COOKIE_NAME = 'mockbot_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 h, refreshed on use
const MAX_SESSIONS = 32;
const MAX_BODY_BYTES = 64 * 1024;
const LOGIN_LIMIT = 10; // failed logins per window before a 429
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const API_LIMIT = 240; // requests per window per address (UI polls every 10 s)
const API_WINDOW_MS = 5 * 60 * 1000;
const FEEDBACK_LIMIT = 200; // newest lines the portal will show
const AUDIT_LIMIT = 100;
const LOGS_LIMIT = 800; // newest log lines the portal will show
const LOGS_DOWNLOAD_MAX = 250 * 1024; // /logs.txt byte cap (newest tail)
const STATUS_REFRESH_MS = 10000;

const REPEAT_LABELS = ['off', 'song', 'queue'];

/**
 * Editable global params. `path` is a dot-path into config; the portal can
 * only touch what is listed here, and values are coerced/clamped before they
 * reach lib/runtimeConfig.
 */
const SETTINGS_SCHEMA = [
    {
        path: 'prefix', label: 'Default command prefix', type: 'string',
        maxLen: 5, hint: 'Used unless a server sets its own with the prefix command.',
        // The same grammar `prefix set` enforces (Staff_prefix.js): without
        // this the global field could store '@'/'>'/interior spaces and the
        // bot would parse blockquotes and mention-styled text as commands.
        re: PREFIX_RE, reMsg: 'prefix is 1-5 visible characters without spaces or @ < >',
    },
    {
        path: 'cooldowns.default', label: 'Default cooldown (seconds)', type: 'int',
        min: 0, max: 3600, hint: 'Per user per command. 0 disables. Owner is exempt.',
    },
    {
        path: 'cooldowns.play', label: 'Play cooldown (seconds)', type: 'int',
        min: 0, max: 3600, hint: 'The heavier search+stream command gets its own window.',
    },
    {
        path: 'music.leaveOnEmptyAfterSeconds', label: 'Leave empty voice after (seconds)', type: 'int',
        min: 0, max: 86400, hint: '0 = never auto-leave (server 24/7 overrides still apply).',
    },
    {
        path: 'music.voteSkipEnabled', label: 'Vote skip required by default', type: 'bool',
        hint: 'Servers can opt in/out per guild; requester and owner always skip outright.',
    },
    {
        path: 'music.autoplayByDefault', label: 'Autoplay on by default', type: 'bool',
        hint: 'Queue the YouTube radio mix when a queue runs dry. Per-guild override wins.',
    },
    {
        path: 'music.sponsorBlockByDefault', label: 'SponsorBlock on by default', type: 'bool',
        hint: 'Skip sponsor/self-promo segments on VODs. Per-guild `sponsorblock` override wins.',
    },
    {
        path: 'music.soundboardEnabled', label: 'Soundboard enabled', type: 'bool',
        hint: 'Master switch for `sfx`. Clips live in data/sounds; add them from Discord.',
    },
    {
        path: 'reactionRoles.enabled', label: 'Reaction roles system', type: 'bool',
        hint: 'Master switch for the emoji-to-role listener.',
    },
];

const ROLES_PATH = 'reactionRoles.roles';

function sha256(text) {
    return crypto.createHash('sha256').update(String(text), 'utf8').digest();
}

/** Length-independent constant-time compare (both sides are 32-byte digests). */
function matchesSecret(given, expectedHash) {
    return crypto.timingSafeEqual(sha256(given), expectedHash);
}

/** Compare a lowercase hex digest string without leaking its content/length. */
function matchesHexDigest(given, expectedHex) {
    let expected;
    try {
        expected = Buffer.from(String(expectedHex).toLowerCase(), 'hex');
    } catch {
        return false;
    }
    if (expected.length !== 32) return false;
    return crypto.timingSafeEqual(sha256(given), expected);
}

function parseCookies(header) {
    const out = Object.create(null);
    if (!header) return out;
    for (const part of header.split(';')) {
        const idx = part.indexOf('=');
        if (idx === -1) continue;
        out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
    return out;
}

function readBody(req, limit) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', chunk => {
            size += chunk.length;
            if (size > limit) {
                // Both carriers: routes read err.code, the backup route reads
                // err.statusCode. No req.destroy() — the response has to reach
                // the client first (a 413 that never arrives reads as a hung
                // request); the unread remainder is dropped once the response
                // flushes, and chunks stop growing here so memory stays capped.
                reject(Object.assign(new Error('body too large'), { statusCode: 413, code: 413 }));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

function esc(text) {
    return String(text)
        .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

// The only brand pixel the CSP allows: img-src admits data:, so ship
// lib/logo.png inline instead of the empty `data:,` placeholder. Read once;
// a missing/unreadable logo falls back to the silent placeholder.
let FAVICON;
function faviconHref() {
    if (FAVICON === undefined) {
        try {
            FAVICON = 'data:image/png;base64,' + fs.readFileSync(__dirname + '/../lib/logo.png').toString('base64');
        } catch {
            FAVICON = 'data:,';
        }
    }
    return FAVICON;
}

function loginPage(error, csrfField) {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<link rel="icon" href="${faviconHref()}">
<title>MockBot admin — sign in</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;background:#111418;color:#e6e8ea;display:grid;place-items:center;min-height:100vh;margin:0}
main{box-sizing:border-box;background:#1b2026;border:1px solid #2c333b;border-radius:10px;padding:28px 32px;width:min(320px,92vw)}
:focus-visible{outline:2px solid #8ea1ff;outline-offset:2px}
@media (max-width:400px){main{padding:20px 18px}}
h1{font-size:17px;margin:0 0 18px}
label{display:block;font-size:13px;color:#9aa4ae;margin-bottom:4px}
input{box-sizing:border-box;width:100%;margin-bottom:12px;padding:8px 10px;border-radius:6px;border:1px solid #2c333b;background:#111418;color:#e6e8ea}
button{width:100%;padding:9px;border:0;border-radius:6px;background:#5865f2;color:#fff;font:inherit;cursor:pointer}
.error{color:#f2a3a3;font-size:13px;margin:0 0 12px}
</style>
</head>
<body>
<main>
<h1>MockBot admin</h1>
${error ? `<p class="error">${esc(error)}</p>` : ''}
<form method="post" action="/login">
<input type="hidden" name="csrf" value="${esc(csrfField)}">
<label for="user">Username</label>
<input id="user" name="user" autocomplete="username" required>
<label for="pass">Password</label>
<input id="pass" name="pass" type="password" autocomplete="current-password" required>
<button type="submit">Sign in</button>
</form>
</main>
</body>
</html>`;
}

const DASHBOARD_CSS = `
body{font:15px/1.5 system-ui,sans-serif;background:#111418;color:#e6e8ea;margin:0;padding:0 0 40px}
header{display:flex;justify-content:space-between;align-items:center;gap:12px;max-width:980px;margin:0 auto;padding:18px 24px 0}
h1{font-size:17px;margin:0}
nav{display:flex;gap:6px;max-width:980px;margin:14px auto 18px;padding:0 24px;flex-wrap:wrap}
nav button{padding:7px 14px;border:1px solid #2c333b;border-radius:999px;background:#1b2026;color:#c7ccd1;font:inherit;cursor:pointer}
nav button.on{background:#5865f2;border-color:#5865f2;color:#fff}
main{display:grid;gap:14px;max-width:980px;margin:0 auto;padding:0 24px;overflow-wrap:anywhere}
section{background:#1b2026;border:1px solid #2c333b;border-radius:10px;padding:16px 18px}
:focus-visible{outline:2px solid #8ea1ff;outline-offset:2px}
h2{font-size:12px;margin:0 0 10px;color:#9aa4ae;text-transform:uppercase;letter-spacing:.08em}
h3{font-size:15px;margin:16px 0 6px;color:#c7ccd1}
dl{display:grid;grid-template-columns:auto 1fr;gap:4px 14px;margin:0}
dt{color:#9aa4ae}dd{margin:0}
ul,ol{margin:0;padding-left:20px}
li{margin:4px 0;overflow-wrap:anywhere}
.muted{color:#9aa4ae}
a{color:#8ea1ff}
button.act{padding:5px 10px;border:0;border-radius:6px;background:#5865f2;color:#fff;font:inherit;cursor:pointer}
button.act.sec{background:#2c333b;color:#c7ccd1}
input,select,textarea{box-sizing:border-box;padding:6px 8px;border-radius:6px;border:1px solid #2c333b;background:#111418;color:#e6e8ea;font:inherit}
textarea{width:100%;min-height:110px;font-family:ui-monospace,monospace;font-size:13px}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:8px 0}
.row label{color:#9aa4ae;font-size:13px}
table{width:100%;border-collapse:collapse;font-size:14px}
th{text-align:left;color:#9aa4ae;font-weight:500;font-size:12px;text-transform:uppercase;letter-spacing:.04em;padding:4px 6px;border-bottom:1px solid #2c333b}
td{padding:6px;border-bottom:1px solid #232a31;vertical-align:middle}
td.n{text-align:right;color:#9aa4ae;font-variant-numeric:tabular-nums}
label.sw{display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:13px}
.badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;background:#2c333b;color:#9aa4ae}
.badge.on{background:#2a4d2e;color:#a6e3a1}
.badge.off{background:#4d2a2a;color:#f2a3a3}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:8px}
.card{border:1px solid #2c333b;border-radius:8px;padding:10px 12px;background:#171b20;cursor:pointer}
.card.on{border-color:#5865f2}
pre{background:#111418;border:1px solid #2c333b;border-radius:6px;padding:10px;overflow:auto;font-size:12px}
.toast{position:fixed;bottom:18px;right:18px;max-width:70vw;background:#5865f2;color:#fff;padding:10px 16px;border-radius:8px;opacity:0;transition:opacity .2s;pointer-events:none}
.toast.show{opacity:1}
.toast.error{background:#4d2a2a;color:#f2a3a3}
.banner{display:block;padding:8px 12px;border-radius:8px;background:#4d2a2a;color:#f2a3a3;font-size:14px}
`;

const DASHBOARD_JS = String.raw`
'use strict';
var CSRF = document.body.getAttribute('data-csrf');
var $ = function (id) { return document.getElementById(id); };
function el(tag, text, cls) {
    var n = document.createElement(tag);
    if (text !== undefined && text !== null) n.textContent = text;
    if (cls) n.className = cls;
    return n;
}
function clear(n) { n.textContent = ''; return n; }
var toastTimer = null;
function toast(msg, isErr) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.toggle('error', Boolean(isErr));
    t.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    // Successes fade; errors stay on screen until the next action — a
    // 2.5-second failure notice nobody can re-read is not feedback.
    if (!isErr) toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2500);
}
function toastError(e) { toast(String(e && e.message ? e.message : e), true); }
async function get(path) {
    var r = await fetch(path, { cache: 'no-store' });
    if (r.status === 401) { window.location = '/login'; throw new Error('signed out'); }
    if (!r.ok) throw new Error((await r.text().catch(function () { return ''; })) || ('HTTP ' + r.status));
    return r.json();
}
async function post(path, body) {
    var r = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': CSRF },
        body: JSON.stringify(body || {}),
    });
    if (r.status === 401) { window.location = '/login'; throw new Error('signed out'); }
    var data = await r.json().catch(function () { return { ok: r.ok }; });
    if (!r.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + r.status));
    if (Array.isArray(data.notes) && data.notes.length) toast(data.message + ' — ' + data.notes.join('; '));
    else toast(data.message || 'saved');
    return data;
}
// Fire-once guard for mutation buttons: a double-click on 'skip' must skip
// one song, not two. The button re-enables when the request settles.
function once(btn, fn) {
    btn.addEventListener('click', function () {
        if (btn.disabled) return;
        btn.disabled = true;
        Promise.resolve()
            .then(fn)
            .catch(toastError)
            .finally(function () { btn.disabled = false; });
    });
}
function fmtUptime(total) {
    var d = Math.floor(total / 86400), h = Math.floor((total % 86400) / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    return (d ? d + 'd ' : '') + (d || h ? h + 'h ' : '') + m + 'm ' + s + 's';
}
function fmtDate(ms) {
    // null/NaN must not become the epoch: new Date(null) is 1970, and an
    // out-of-range stamp renders "Invalid Date". Both read as 'n/a'.
    if (ms === null || ms === undefined || ms === '' || !Number.isFinite(Number(ms))) return 'n/a';
    var d = new Date(Number(ms));
    return Number.isFinite(d.getTime()) ? d.toLocaleString() : 'n/a';
}
function dl(node, rows) {
    clear(node);
    rows.forEach(function (row) { node.appendChild(el('dt', row[0])); node.appendChild(el('dd', row[1] === null || row[1] === undefined ? 'n/a' : String(row[1]))); });
}

var current = { tab: 'overview', guildId: null, guilds: null };

var TABS = ['overview', 'servers', 'commands', 'settings', 'feedback', 'audit', 'logs'];
function showTab(name) {
    if (TABS.indexOf(name) === -1) name = 'overview';
    current.tab = name;
    TABS.forEach(function (t) {
        var sec = $('tab-' + t); if (sec) sec.style.display = t === name ? '' : 'none';
        var nav = $('nav-' + t);
        if (nav) {
            nav.className = t === name ? 'on' : '';
            nav.setAttribute('aria-selected', t === name ? 'true' : 'false');
            nav.setAttribute('tabindex', t === name ? '0' : '-1');
        }
    });
    // Remember position: a refresh or a back button must not dump the
    // operator on Overview with their guild selection gone.
    try { history.replaceState(null, '', '#' + name + (name === 'servers' && current.guildId ? '/' + current.guildId : '')); } catch {}
    var loaders = { overview: loadOverview, servers: loadServers, commands: loadCommandsTab, settings: loadSettings, feedback: loadFeedback, audit: loadAudit, logs: loadLogs };
    if (loaders[name]) loaders[name]().catch(function (e) { toastError(e); });
}
TABS.forEach(function (t) {
    document.addEventListener('DOMContentLoaded', function () {
        var b = $('nav-' + t); if (b) b.addEventListener('click', function () { showTab(t); });
    });
});
function tabFromHash() {
    var m = (location.hash || '').match(/^#([a-z]+)(?:\/([0-9]+))?$/);
    if (!m || TABS.indexOf(m[1]) === -1) return null;
    return { tab: m[1], guildId: m[2] || null };
}
window.addEventListener('hashchange', function () {
    var h = tabFromHash();
    if (h && (h.tab !== current.tab || h.guildId !== current.guildId)) {
        if (h.guildId) current.guildId = h.guildId;
        showTab(h.tab);
    }
});

// ---- overview ---------------------------------------------------------------
async function loadOverview() {
    var st = await get('/api/status');
    dl($('status'), [
        ['Signed in as', st.user.tag],
        ['Version', st.version + ' · node ' + st.node],
        ['Uptime', fmtUptime(st.user.uptimeSeconds)],
        ['Gateway ping', st.user.wsPing === null ? 'n/a' : st.user.wsPing + ' ms'],
        ['Memory (rss)', st.process.memoryRssMb + ' MB'],
        ['Guilds', String(st.guilds)],
        ['Commands loaded', st.commands.total + ' (' + st.commands.disabled + ' disabled globally)'],
        ['Total executions', String(st.usage.grandTotal)],
        ['Portal user', st.session.actor],
    ]);
    var ul = clear($('music'));
    if (!st.music.length) { ul.appendChild(el('li', 'no active queue', 'muted')); }
    st.music.forEach(function (m) {
        var li = el('li');
        li.appendChild(el('strong', m.guild + ': '));
        if (m.playing) {
            li.appendChild(document.createTextNode(m.playing.name));
            var bits = [];
            if (m.playing.requestedBy) bits.push('requested by ' + m.playing.requestedBy);
            if (m.playing.duration) bits.push(m.playing.duration);
            if (m.playing.live) bits.push('LIVE');
            bits.push('vol ' + m.volume + ', repeat ' + m.repeatMode + ', ' + m.queued + ' queued');
            li.appendChild(el('span', ' — ' + bits.join(', '), 'muted'));
        } else {
            li.appendChild(el('span', 'queue idle', 'muted'));
        }
        ul.appendChild(li);
    });
    var top = clear($('topOverall'));
    if (!st.usage.top.length) { top.appendChild(el('li', 'no commands used yet', 'muted')); }
    st.usage.top.forEach(function (row) { top.appendChild(el('li', row.name + ' — ' + row.count + '×')); });

    var hist = (st.history || {});
    var rec = clear($('recentPlayed'));
    if (!hist.recent || !hist.recent.length) { rec.appendChild(el('li', 'nothing played yet', 'muted')); }
    (hist.recent || []).forEach(function (r) {
        var li = document.createElement('li');
        if (r.url) {
            var a = el('a', r.name); a.href = r.url; a.target = '_blank'; a.rel = 'noopener';
            li.appendChild(a);
        } else li.appendChild(document.createTextNode(r.name));
        li.appendChild(el('span', ' — ' + r.guild + (r.by ? ' · ' + r.by : '') + ' · ' + fmtDate(r.ts), 'muted'));
        rec.appendChild(li);
    });
    var mp = clear($('mostPlayed'));
    if (!hist.mostPlayed || !hist.mostPlayed.length) { mp.appendChild(el('li', 'no plays counted yet', 'muted')); }
    (hist.mostPlayed || []).forEach(function (row) { mp.appendChild(el('li', row.name + ' — ' + row.plays + '×')); });
    var ms = clear($('mostSkipped'));
    if (!hist.mostSkipped || !hist.mostSkipped.length) { ms.appendChild(el('li', 'nothing skipped yet', 'muted')); }
    (hist.mostSkipped || []).forEach(function (row) { ms.appendChild(el('li', row.name + ' — skipped ' + row.skips + '× of ' + row.plays + ' plays')); });

    $('ownerWarn').style.display = st.owner.set ? 'none' : '';
    $('ownerWarn').textContent = 'OWNER is not set in .env — owner-only commands are unreachable and the portal is the only admin surface.';
}

// ---- servers ----------------------------------------------------------------
// The 10 s poll must never eat in-flight typing: if focus is inside the
// guild form, or any field differs from what was loaded, skip the rebuild.
function guildFormBusy() {
    var form = $('guildSettingsForm');
    if (!form || form.children.length === 0) return false;
    if (form.contains(document.activeElement)) return true;
    var inputs = form.querySelectorAll('input,select,textarea');
    for (var i = 0; i < inputs.length; i += 1) {
        var n = inputs[i];
        if (n.type === 'checkbox') { if (n.checked !== (n.getAttribute('data-loaded') === '1')) return true; }
        else if (n.tagName === 'SELECT') { if (n.value !== (n.getAttribute('data-loaded') || '')) return true; }
        else if (n.value !== (n.getAttribute('data-loaded') || '')) return true;
    }
    return false;
}
function markLoaded(n) {
    if (n.type === 'checkbox') n.setAttribute('data-loaded', n.checked ? '1' : '0');
    else n.setAttribute('data-loaded', n.value);
}
async function loadServers() {
    var data = await get('/api/guilds' + (current.guildId ? '?id=' + encodeURIComponent(current.guildId) : ''));
    current.guilds = data.guilds;
    var grid = clear($('guildGrid'));
    data.guilds.forEach(function (g) {
        var card = el('div', null, 'card' + (g.id === current.guildId ? ' on' : ''));
        card.appendChild(el('strong', g.name));
        card.appendChild(el('div', g.memberCount + ' members · ' + g.channelCount + ' channels', 'muted'));
        card.appendChild(el('button', 'Manage', 'act'));
        card.querySelector('button').addEventListener('click', function () {
            current.guildId = g.id; loadServers().catch(toastError);
        });
        // The card wears cursor:pointer: make the whole card the click
        // target, minus clicks that already landed on the button.
        card.addEventListener('click', function (e) {
            if (e.target.closest('button')) return;
            current.guildId = g.id; loadServers().catch(toastError);
        });
        grid.appendChild(card);
    });
    if (!data.guilds.length) grid.appendChild(el('p', 'the bot is in no servers', 'muted'));

    if (guildFormBusy()) return; // the operator is mid-edit: rebuild nothing below the grid
    var detail = clear($('guildDetail'));
    var sel = data.selected;
    if (!sel) { detail.appendChild(el('p', 'pick a server above', 'muted')); return; }
    dl(detail, [
        ['Name', sel.name], ['ID', sel.id],
        ['Owner', sel.ownerTag + ' (' + sel.ownerId + ')'],
        ['Member count', String(sel.memberCount)],
        ['Channels', sel.channelCount + ' (' + sel.voiceChannels + ' voice)'],
        ['Boost tier', sel.premiumTier + ' (' + sel.premiumCount + ' boosts)'],
        ['Joined', fmtDate(sel.joinedAt)], ['Created', fmtDate(sel.createdAt)],
        ['Bot permissions', sel.permissions],
    ]);

    var form = clear($('guildSettingsForm'));
    form.appendChild(el('h3', 'Server settings'));
    function field(labelText, id, value, kind) {
        var row = el('div', null, 'row');
        var input = el('input');
        var lab = el('label', labelText);
        input.id = id; lab.htmlFor = id;
        if (kind === 'check') { input.type = 'checkbox'; input.checked = Boolean(value); }
        else { input.value = value === null || value === undefined ? '' : String(value); if (kind === 'number') input.type = 'number'; }
        if (kind === 'prefix') { input.maxLength = 5; input.style.maxWidth = '8ch'; }
        markLoaded(input);
        row.appendChild(lab);
        row.appendChild(input);
        form.appendChild(row);
        return input;
    }
    // Tri-state override: a select can only carry a valid state — no 'ture'
    // silently becoming Off, and 'inherit' stays visible after save.
    function triField(labelText, id, value) {
        var row = el('div', null, 'row');
        var lab = el('label', labelText);
        var sel2 = el('select');
        lab.htmlFor = id; sel2.id = id;
        [['', 'inherit'], ['true', 'on'], ['false', 'off']].forEach(function (pair) {
            var o = el('option', pair[1]); o.value = pair[0];
            if (pair[0] === (value === null || value === undefined ? '' : String(value))) o.selected = true;
            sel2.appendChild(o);
        });
        sel2.setAttribute('aria-label', labelText + ' override');
        markLoaded(sel2);
        row.appendChild(lab); row.appendChild(sel2);
        form.appendChild(row);
        return sel2;
    }
    function triVal(n) { return n.value === '' ? null : n.value === 'true'; }
    var prefixIn = field('Prefix (blank = global)', 'g-prefix', sel.settings.prefix, 'prefix');
    var g247 = field('24/7 — never auto-leave', 'g-247', sel.settings.twentyFourSeven, 'check');
    var gAuto = triField('Autoplay', 'g-autoplay', sel.settings.autoplay);
    var gVote = triField('Vote-skip', 'g-voteskip', sel.settings.voteSkip);
    var gMod = field('Modlog channel ID', 'g-modlog', sel.settings.modlogChannelId, 'text');
    var gWelcome = field('Welcome channel ID', 'g-welcome', sel.settings.welcomeChannelId, 'text');
    var gWelcomeMsg = field('Welcome text ({member} {guild} {count} {prefix})', 'g-welcome-msg', sel.settings.welcomeMessage, 'text');
    var gAutoRoles = field('Auto-role IDs (comma-separated, max 5)', 'g-autoroles',
        Array.isArray(sel.settings.autoRoleIds) ? sel.settings.autoRoleIds.join(',') : '', 'text');
    var gDj = field('DJ role ID (blank = off)', 'g-dj', sel.settings.djRoleId, 'text');
    var gMusicCh = field('Music channel ID (blank = any)', 'g-music-ch', sel.settings.musicChannelId, 'text');
    var gSb = triField('SponsorBlock', 'g-sb', sel.settings.sponsorBlock);
    form.appendChild(el('p', 'Channel and role IDs: right-click a channel or role in Discord (with Developer Mode on in User Settings → Advanced) → Copy ID.', 'muted'));
    var saveBtn = el('button', 'Save server settings', 'act');
    once(saveBtn, async function () {
        function ids(v) { return (v || '').trim() ? (v || '').trim() : null; }
        await post('/api/guild/settings', {
            guildId: sel.id,
            patch: {
                prefix: (prefixIn.value || '').trim() ? (prefixIn.value || '').trim() : null,
                twentyFourSeven: g247.checked,
                autoplay: triVal(gAuto),
                voteSkip: triVal(gVote),
                modlogChannelId: ids(gMod.value),
                welcomeChannelId: ids(gWelcome.value),
                welcomeMessage: ids(gWelcomeMsg.value),
                autoRoleIds: ids(gAutoRoles.value),
                djRoleId: ids(gDj.value),
                musicChannelId: ids(gMusicCh.value),
                sponsorBlock: triVal(gSb),
            },
        });
        // Saved: the form is clean again, so the next refresh may rebuild it
        // even if focus never left.
        if (form.contains(document.activeElement)) document.activeElement.blur();
        form.querySelectorAll('input,select,textarea').forEach(markLoaded);
        loadServers().catch(toastError);
    });
    var resetBtn = el('button', 'Reset this server', 'act sec');
    once(resetBtn, async function () {
        if (!confirm('Reset clears this server\u2019s settings, its per-server command overrides, and its usage stats. This cannot be undone except from a backup. Continue?')) return;
        await post('/api/guild/reset', { guildId: sel.id });
        if (form.contains(document.activeElement)) document.activeElement.blur();
        loadServers().catch(toastError);
    });
    form.appendChild(saveBtn); form.appendChild(resetBtn);

    var tg = clear($('guildToggles'));
    sel.commands.forEach(function (c) {
        var tr = document.createElement('tr');
        tr.appendChild(el('td', c.name));
        tr.appendChild(el('td', c.description, 'muted'));
        var tdUse = el('td', String(c.uses), 'n'); tr.appendChild(tdUse);
        var td = el('td');
        var sel2 = el('select');
        [['', 'inherit global'], ['on', 'force on'], ['off', 'force off']].forEach(function (pair) {
            var o = el('option', pair[1]); o.value = pair[0];
            if (pair[0] === (c.guildOverride || '')) o.selected = true;
            sel2.appendChild(o);
        });
        sel2.setAttribute('aria-label', c.name + ' override for ' + sel.name);
        markLoaded(sel2);
        sel2.disabled = !!c.ownerOnly;
        sel2.addEventListener('change', function () {
            post('/api/commands/toggle', {
                name: c.name, guildId: sel.id,
                on: sel2.value === '' ? null : sel2.value === 'on',
            }).then(function () {
                sel2.blur(); markLoaded(sel2);
                return loadServers();
            }).catch(function (e) {
                // Same contract as the global checkbox: never leave the UI
                // showing a state the server refused.
                sel2.value = c.guildOverride || '';
                toastError(e);
            });
        });
        td.appendChild(sel2);
        td.appendChild(el('span', c.enabled ? '' : '  ', 'muted'));
        if (!c.enabled) td.appendChild(el('span', ' off', 'badge off'));
        tr.appendChild(td);
        tg.appendChild(tr);
    });

    var gu = clear($('guildUsage'));
    if (!sel.topCommands.length) gu.appendChild(el('li', 'no commands used in this server yet', 'muted'));
    sel.topCommands.forEach(function (row) { gu.appendChild(el('li', row.name + ' — ' + row.count + '×')); });

    var mc = clear($('guildMusic'));
    if (!sel.music) { mc.appendChild(el('li', 'no active queue here', 'muted')); }
    else {
        var li = el('li');
        li.appendChild(el('strong', (sel.music.playing ? sel.music.playing.name : 'idle queue') + ' '));
        li.appendChild(el('span', '— ' + sel.music.queued + ' queued, vol ' + sel.music.volume + ', repeat ' + sel.music.repeatMode, 'muted'));
        mc.appendChild(li);
        ['skip', 'pause', 'resume', 'stop'].forEach(function (op) {
            var b = el('button', op, 'act');
            b.style.marginRight = '6px';
            b.setAttribute('aria-label', op + ' playback in ' + sel.name);
            once(b, function () { return post('/api/music', { guildId: sel.id, op: op }).then(loadServers); });
            mc.appendChild(b);
        });
        // ?? not ||: a muted queue (volume 0) is a real value, not "unset".
        // 0-150, matching the volume command (commands/volume.js): a queue set
        // to 120% from Discord must stay editable here, not clamp to 100.
        var volIn = el('input'); volIn.type = 'number'; volIn.min = '0'; volIn.max = '150'; volIn.value = String(sel.music.volume ?? 80);
        volIn.style.width = '80px';
        volIn.setAttribute('aria-label', 'volume 0 to 150');
        var volBtn = el('button', 'set volume', 'act sec');
        once(volBtn, function () {
            // Number('') is 0: an emptied or mistyped box must not post a
            // silent mute (the settings ints got this guard; volume didn't).
            if (volIn.value.trim() === '' || !Number.isFinite(Number(volIn.value))) {
                toast('volume must be a number 0-150', true);
                return;
            }
            return post('/api/music', { guildId: sel.id, op: 'volume', value: Number(volIn.value) }).then(loadServers);
        });
        mc.appendChild(volIn); mc.appendChild(volBtn);

        // Full live queue: the playing row first, then up to 50 pending rows.
        var ql = el('ol'); ql.style.marginTop = '8px';
        (sel.music.queueList || []).forEach(function (row) {
            var li = document.createElement('li');
            var label = row.url ? document.createElement('a') : document.createElement('span');
            if (row.url) { label.href = row.url; label.target = '_blank'; label.rel = 'noopener'; }
            label.textContent = row.name;
            li.appendChild(label);
            var meta = ' — ' + (row.live ? 'LIVE' : (row.duration || '?'));
            if (row.by) meta += ' · ' + row.by;
            li.appendChild(el('span', meta, 'muted'));
            if (row.pos === 1) li.style.fontWeight = 'bold';
            ql.appendChild(li);
        });
        mc.appendChild(ql);
        if (sel.music.queued > (sel.music.queueList || []).length - 1) {
            mc.appendChild(el('li', '…and ' + (sel.music.queued - Math.max(0, (sel.music.queueList || []).length - 1)) + ' more beyond row 50', 'muted'));
        }
    }
}

// ---- commands (global toggles) ------------------------------------------------
var commandFilter = '';
async function loadCommandsTab() {
    var data = await get('/api/commands');
    var tb = clear($('cmdRows'));
    var search = $('cmdSearch');
    if (!search.bound) {
        search.bound = true;
        search.addEventListener('input', function () {
            commandFilter = search.value.trim().toLowerCase();
            applyCommandFilter();
        });
    }
    applyCommandFilter(); // survive a reload: re-apply the current filter
    data.commands.forEach(function (c) {
        var tr = document.createElement('tr');
        tr.dataset.search = c.name.toLowerCase();
        tr.appendChild(el('td', c.name));
        tr.appendChild(el('td', c.description, 'muted'));
        var tdBadges = el('td');
        if (c.ownerOnly) tdBadges.appendChild(el('span', 'owner', 'badge'));
        if (c.adminOnly) tdBadges.appendChild(el('span', 'admin', 'badge'));
        tr.appendChild(tdBadges);
        tr.appendChild(el('td', String(c.uses), 'n'));
        var td = el('td');
        var lab = el('label', null, 'sw');
        var box = el('input'); box.type = 'checkbox'; box.checked = c.enabled;
        box.setAttribute('aria-label', 'enable ' + c.name);
        var state = el('span', c.enabled ? 'enabled' : 'disabled');
        box.addEventListener('change', function () {
            post('/api/commands/toggle', { name: c.name, guildId: null, on: box.checked })
                .then(function () {
                    // Update the row in place: a full re-render would reset
                    // scroll, focus and the active filter on every click.
                    state.textContent = box.checked ? 'enabled' : 'disabled';
                })
                .catch(function (e) { box.checked = !box.checked; toastError(e); });
        });
        lab.appendChild(box); lab.appendChild(state);
        td.appendChild(lab);
        tr.appendChild(td);
        tb.appendChild(tr);
    });
    applyCommandFilter();
}
function applyCommandFilter() {
    var rows = $('cmdRows').children;
    for (var i = 0; i < rows.length; i += 1) {
        rows[i].style.display = !commandFilter || rows[i].dataset.search.indexOf(commandFilter) !== -1 ? '' : 'none';
    }
}

// ---- settings ------------------------------------------------------------------
// This tab is never polled, so the only rebuild risk is a save re-rendering
// the form under someone typing in the JSON textarea or a sibling field.
function settingsBusy() {
    var form = $('settingsForm');
    if (!form || form.children.length === 0) return false;
    if (form.contains(document.activeElement)) return true;
    var ta = $('rolesJson');
    if (ta && ta.value !== ta.getAttribute('data-loaded')) return true;
    return false;
}
async function loadSettings(force) {
    var data = await get('/api/settings');
    if (!force && settingsBusy()) return;
    var form = clear($('settingsForm'));
    data.schema.forEach(function (item) {
        var row = el('div', null, 'row');
        var input;
        if (item.type === 'bool') {
            input = el('input'); input.type = 'checkbox'; input.checked = Boolean(item.value);
            var lab = el('label', null, 'sw');
            lab.appendChild(input); lab.appendChild(el('span', item.label));
            row.appendChild(lab);
        } else {
            input = el('input');
            var lab2 = el('label', item.label);
            input.id = 'set-' + item.path.replace(/[^a-z0-9]+/gi, '-');
            lab2.htmlFor = input.id;
            if (item.type === 'int') { input.type = 'number'; input.min = String(item.min); input.max = String(item.max); }
            if (item.maxLen) input.maxLength = item.maxLen;
            input.value = item.value === null || item.value === undefined ? '' : String(item.value);
            row.appendChild(lab2);
            row.appendChild(input);
        }
        if (item.overridden) row.appendChild(el('span', 'overridden', 'badge on'));
        if (item.hint) row.appendChild(el('span', item.hint, 'muted'));
        var saveTimer = null;
        input.addEventListener('change', function () {
            // Spinner drags fire a change event per click: debounce so one
            // tuning session is one save, one audit line, one toast — not ~27.
            if (saveTimer) clearTimeout(saveTimer);
            saveTimer = setTimeout(function () {
                saveTimer = null;
                var value;
                if (item.type === 'bool') value = input.checked;
                else if (item.type === 'int') {
                    // An emptied number box means "revert to config.json" (null),
                    // not 0 — Number('') === 0 silently turned cooldowns off.
                    value = input.value === '' ? null : Number(input.value);
                } else value = input.value;
                // .then(loadSettings) would pass the response object as the force
                // argument, truthy-bypassing the settingsBusy() guard that exists
                // to protect typing in a sibling field — wrap it instead.
                post('/api/settings', { path: item.path, value: value }).then(() => loadSettings()).catch(function (e) {
                    input.blur(); // drop focus so the re-sync rebuild can run
                    loadSettings().catch(toastError);
                    toastError(e);
                });
            }, 400);
        });
        form.appendChild(row);
    });

    form.appendChild(el('h3', 'Reaction-role table (JSON)'));
    var ta = el('textarea');
    ta.id = 'rolesJson'; ta.value = JSON.stringify(data.roles, null, 2);
    ta.setAttribute('aria-label', 'reaction role table, JSON');
    ta.setAttribute('data-loaded', ta.value);
    form.appendChild(ta);
    var rolesBtn = el('button', 'Save roles', 'act');
    once(rolesBtn, async function () {
        try {
            await post('/api/settings', { path: 'reactionRoles.roles', value: ta.value });
        } catch (e) {
            // A rejected save left the textarea dirty, so settingsBusy()
            // stayed true forever and the tab never re-synced to the server.
            // Force the rebuild (dropping the refused edits) and say so.
            loadSettings(true).catch(toastError);
            toastError(e);
            return;
        }
        loadSettings().catch(toastError);
    });
    form.appendChild(rolesBtn);

    form.appendChild(el('h3', 'Config backup'));
    var expBtn = el('button', 'Export settings JSON', 'act');
    expBtn.addEventListener('click', async function () {
        try {
            var data2 = await get('/api/backup');
            var blob = new Blob([JSON.stringify(data2, null, 2)], { type: 'application/json' });
            var a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = 'mockbot-backup-' + new Date().toISOString().slice(0, 10) + '.json';
            a.click();
            URL.revokeObjectURL(a.href);
        } catch (e) { toastError(e); }
    });
    form.appendChild(expBtn);
    var fileIn = el('input'); fileIn.type = 'file'; fileIn.accept = '.json,application/json';
    fileIn.style.display = 'none';
    fileIn.addEventListener('change', async function () {
        try {
            var f = fileIn.files && fileIn.files[0];
            if (!f) return;
            if (!confirm('Restore replaces the current per-server settings, playlists, overrides and watch list. Continue?')) return;
            var parsed = JSON.parse(await f.text());
            var r = await post('/api/backup', parsed);
            toast('restored: ' + ((r.restored || []).join(', ') || 'nothing'));
        } catch (e) { toast(e.message); }
        // Reset so picking the SAME file twice still fires change (the DOM
        // only fires it when the input's value changes).
        finally { fileIn.value = ''; }
    });
    var impBtn = el('button', 'Import backup…', 'act sec');
    impBtn.addEventListener('click', function () { fileIn.click(); });
    form.appendChild(impBtn);
    form.appendChild(fileIn);
    form.appendChild(el('p', 'Restore writes the files; restart the bot so every store re-reads them.', 'muted'));

    var ov = clear($('overrides'));
    var keys = Object.keys(data.overrides);
    if (!keys.length) ov.appendChild(el('li', 'no runtime overrides — everything comes from config.json', 'muted'));
    keys.forEach(function (k) {
        var li = el('li', k + ' = ' + JSON.stringify(data.overrides[k]));
        var b = el('button', 'revert', 'act sec');
        b.style.marginLeft = '8px';
        b.addEventListener('click', function () {
            post('/api/settings', { path: k, value: null }).then(() => loadSettings()).catch(function (e) { toast(e.message); });
        });
        li.appendChild(b);
        ov.appendChild(li);
    });

    var notes = clear($('securityNote'));
    data.securityNotes.forEach(function (line) { notes.appendChild(el('li', line)); });
}

// ---- feedback / audit -------------------------------------------------------------
async function loadFeedback() {
    var data = await get('/api/feedback');
    var ol = clear($('feedback'));
    if (!data.lines.length) { ol.appendChild(el('li', 'no feedback recorded yet', 'muted')); return; }
    data.lines.forEach(function (line) { ol.appendChild(el('li', line)); });
}
async function loadAudit() {
    var data = await get('/api/audit');
    var ol = clear($('audit'));
    if (!data.lines.length) { ol.appendChild(el('li', 'nothing has been changed through this portal yet', 'muted')); return; }
    data.lines.forEach(function (line) { ol.appendChild(el('li', line)); });
}

// ---- persistent log ---------------------------------------------------------------
async function loadLogs() {
    var errsOnly = $('logErrorsOnly') && $('logErrorsOnly').checked;
    var data = await get('/api/logs?errors=' + (errsOnly ? '1' : '0'));
    var pre = $('logView');
    if (!data.lines.length) { pre.textContent = 'no log entries yet'; return; }
    pre.textContent = data.lines.join('\n');
    pre.scrollTop = pre.scrollHeight; // newest at the bottom, keep it in view
    $('logMeta').textContent = data.lines.length + ' newest lines · file: ' + data.file +
        (data.truncated ? ' (older lines omitted)' : '');
}

document.addEventListener('DOMContentLoaded', function () {
    // A failed refresh must surface (toastError), not vanish as an unhandled
    // rejection the operator never sees.
    $('refreshFb').addEventListener('click', function () { loadFeedback().catch(toastError); });
    $('refreshAudit').addEventListener('click', function () { loadAudit().catch(toastError); });
    $('refreshLogs').addEventListener('click', function () { loadLogs().catch(toastError); });
    $('logErrorsOnly').addEventListener('change', function () { loadLogs().catch(toastError); });
    // Tabs are a real tablist: arrow keys move between them.
    document.querySelector('nav').addEventListener('keydown', function (e) {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        var i = TABS.indexOf(current.tab);
        var next = TABS[(i + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length];
        showTab(next);
        var btn = $('nav-' + next); if (btn) btn.focus();
        e.preventDefault();
    });
    // Land where the URL says, not always on Overview.
    var start = tabFromHash();
    if (start) {
        if (start.guildId) current.guildId = start.guildId;
        showTab(start.tab);
    } else {
        showTab('overview');
    }
    var pollsFailed = 0;
    setInterval(function () {
        var failing = function (e) {
            pollsFailed += 1;
            var b = $('liveBanner');
            b.textContent = 'data is stale: the last refresh failed (' + e.message + ')';
            b.style.display = '';
        };
        var ok = function () {
            if (pollsFailed) { pollsFailed = 0; $('liveBanner').style.display = 'none'; }
        };
        if (current.tab === 'overview') loadOverview().then(ok, failing);
        if (current.tab === 'servers') loadServers().then(ok, failing);
    }, STATUS_REFRESH_MS);
});
`;

function dashboardPage(csrf) {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<link rel="icon" href="${faviconHref()}">
<title>MockBot admin</title>
<style>${DASHBOARD_CSS}</style>
</head>
<body data-csrf="${esc(csrf)}">
<header>
<h1>MockBot admin</h1>
<form method="post" action="/logout"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="act sec" type="submit">Log out</button></form>
</header>
<nav role="tablist">
<button id="nav-overview" type="button" role="tab" class="on" aria-selected="true" tabindex="0" aria-controls="tab-overview">Overview</button>
<button id="nav-servers" type="button" role="tab" aria-selected="false" tabindex="-1" aria-controls="tab-servers">Servers</button>
<button id="nav-commands" type="button" role="tab" aria-selected="false" tabindex="-1" aria-controls="tab-commands">Commands</button>
<button id="nav-settings" type="button" role="tab" aria-selected="false" tabindex="-1" aria-controls="tab-settings">Settings</button>
<button id="nav-feedback" type="button" role="tab" aria-selected="false" tabindex="-1" aria-controls="tab-feedback">Feedback</button>
<button id="nav-audit" type="button" role="tab" aria-selected="false" tabindex="-1" aria-controls="tab-audit">Audit</button>
<button id="nav-logs" type="button" role="tab" aria-selected="false" tabindex="-1" aria-controls="tab-logs">Logs</button>
</nav>
<main>
<div id="liveBanner" class="banner" role="alert" style="display:none"></div>
<div id="tab-overview" role="tabpanel" aria-labelledby="nav-overview">
<p id="ownerWarn" class="banner" style="display:none"></p>
<section><h2>Status</h2><dl id="status"><dt>…</dt><dd class="muted">loading</dd></dl></section>
<section><h2>Music</h2><ul id="music"><li class="muted">loading</li></ul></section>
<section><h2>Recently played</h2><ol id="recentPlayed"><li class="muted">loading</li></ol></section>
<section><h2>Most played</h2><ol id="mostPlayed"><li class="muted">loading</li></ol></section>
<section><h2>Most skipped</h2><ol id="mostSkipped"><li class="muted">loading</li></ol></section>
<section><h2>Most used commands (all servers)</h2><ol id="topOverall"><li class="muted">loading</li></ol></section>
</div>
<div id="tab-servers" role="tabpanel" aria-labelledby="nav-servers" style="display:none">
<section><h2>Servers</h2><div id="guildGrid" class="grid"><span class="muted">loading</span></div></section>
<section><h2>Server</h2><dl id="guildDetail"><dt>…</dt><dd class="muted">pick a server</dd></dl>
<div id="guildSettingsForm"></div>
<h3>Commands in this server</h3>
<table><thead><tr><th>Command</th><th>Description</th><th>Uses</th><th>Override</th></tr></thead><tbody id="guildToggles"><tr><td colspan="4" class="muted">loading</td></tr></tbody></table>
<h3>Most used here</h3><ol id="guildUsage"><li class="muted">loading</li></ol>
<h3>Playback</h3><ul id="guildMusic"><li class="muted">loading</li></ul></section>
</div>
<div id="tab-commands" role="tabpanel" aria-labelledby="nav-commands" style="display:none">
<section><h2>Command toggles (all servers)</h2>
<p class="muted">Unchecking hides the command from the prefix parser and help everywhere except for the bot owner, and from the global slash picker. Per-server overrides (Servers tab) change prefix/help only — Discord's picker is registered from the global set.</p>
<p class="row"><input id="cmdSearch" type="search" placeholder="Filter commands…" aria-label="Filter commands by name"></p>
<table><thead><tr><th>Command</th><th>Description</th><th>Access</th><th>Uses</th><th>Enabled</th></tr></thead><tbody id="cmdRows"><tr><td colspan="5" class="muted">loading</td></tr></tbody></table></section>
</div>
<div id="tab-settings" role="tabpanel" aria-labelledby="nav-settings" style="display:none">
<section><h2>Global parameters</h2><ul id="securityNote" class="muted"></ul><div id="settingsForm"></div></section>
<section><h2>Active overrides (runtime-config.json)</h2><ul id="overrides"><li class="muted">loading</li></ul></section>
</div>
<div id="tab-feedback" role="tabpanel" aria-labelledby="nav-feedback" style="display:none">
<section>
<h2>Feedback <button id="refreshFb" type="button" class="act sec" style="float:right">refresh</button></h2>
<ol id="feedback" reversed><li class="muted">loading</li></ol>
</section>
</div>
<div id="tab-audit" role="tabpanel" aria-labelledby="nav-audit" style="display:none">
<section>
<h2>Audit log <button id="refreshAudit" type="button" class="act sec" style="float:right">refresh</button></h2>
<ol id="audit"><li class="muted">loading</li></ol>
</section>
</div>
<div id="tab-logs" role="tabpanel" aria-labelledby="nav-logs" style="display:none">
<section>
<h2>Bot log
<span style="float:right">
<label class="muted"><input id="logErrorsOnly" type="checkbox"> errors only</label>
<button id="refreshLogs" type="button" class="act sec">refresh</button>
<a class="act sec" href="/logs.txt" download>download</a>
</span>
</h2>
<p id="logMeta" class="muted">loading</p>
<pre id="logView" style="max-height:60vh;overflow:auto;white-space:pre-wrap;background:#0d1117;padding:10px;border-radius:6px">loading</pre>
</section>
</div>
</main>
<div id="toast" class="toast" role="status" aria-live="polite"></div>
<script>${DASHBOARD_JS}</script>
</body>
</html>`;
}

/** One snapshot of what the Discord-side bot knows. Never throws. */
function buildStatus({ client, distube, commands, commandToggles, usage, playHistory, session }) {
    const rawPing = Number(client?.ws?.ping);
    const snapshot = {
        version: (() => {
            try { return String(require('../package.json').version); } catch { return 'unknown'; }
        })(),
        node: process.versions.node,
        process: {
            memoryRssMb: Math.round(process.memoryUsage().rss / 1048576),
            pid: process.pid,
        },
        user: {
            tag: String(client?.user?.tag ?? 'unknown'),
            uptimeSeconds: Math.floor((Number(client?.uptime) || 0) / 1000),
            // ws.ping is -1 until the first heartbeat ACK arrives (see commands/ping.js).
            wsPing: Number.isFinite(rawPing) && rawPing >= 0 ? Math.round(rawPing) : null,
        },
        owner: { set: Boolean(String(process.env.OWNER ?? '').trim()) },
        guilds: Number(client?.guilds?.cache?.size) || 0,
        commands: {
            total: Number(commands?.size) || 0,
            disabled: commandToggles ? commandToggles.view([...(commands?.keys?.() ?? [])]).filter(c => !c.enabled).length : 0,
        },
        usage: {
            grandTotal: usage ? usage.grandTotal() : 0,
            top: usage ? usage.top(null, 15) : [],
        },
        history: {
            recent: playHistory ? playHistory.recentPlays(15).map(r => ({
                ...r,
                // Only http(s) may become a clickable link: a persisted
                // javascript:/data: URL from a plugin-provided song.url would
                // otherwise be an executable same-origin navigation.
                url: typeof r?.url === 'string' && /^https?:/i.test(r.url) ? r.url : null,
            })) : [],
            mostPlayed: playHistory ? playHistory.top(10, 'plays') : [],
            mostSkipped: playHistory ? playHistory.top(10, 'skips').filter(r => r.skips > 0) : [],
        },
        session: { actor: String(session?.actor ?? 'admin') },
        music: [],
    };

    let guilds = [];
    try {
        const cache = client?.guilds?.cache;
        guilds = cache && typeof cache.values === 'function' ? [...cache.values()] : [];
    } catch {
        guilds = [];
    }

    for (const guild of guilds) {
        try {
            const queue = distube?.getQueue?.(guild?.id);
            if (!queue) continue;
            const song = queue.songs?.[0];
            snapshot.music.push({
                guild: String(guild?.name ?? guild?.id ?? 'unknown'),
                playing: song ? {
                    name: String(song.name ?? 'unknown'),
                    url: typeof song.url === 'string' ? song.url : null,
                    requestedBy: song.user?.tag ?? song.user?.username ?? song.user?.id ?? null,
                    duration: song.formattedDuration ?? null,
                    live: Boolean(song.isLive), // DisTube exposes isLive, not live
                } : null,
                volume: Number.isFinite(queue.volume) ? queue.volume : null,
                repeatMode: REPEAT_LABELS[queue.repeatMode] ?? 'off',
                queued: Math.max(0, (queue.songs?.length ?? 1) - 1),
                queueList: (queue.songs ?? []).slice(0, 50).map((s, i) => ({
                    pos: i + 1,
                    name: String(s?.name ?? 'unknown').slice(0, 120),
                    url: typeof s?.url === 'string' && /^https?:/i.test(s.url) ? s.url : null,
                    duration: s?.formattedDuration ?? null,
                    live: Boolean(s?.isLive),
                    by: s?.user?.tag ?? s?.user?.id ?? null,
                })),
            });
        } catch {
            // A queue torn down mid-snapshot skips this guild, not the endpoint.
        }
    }
    return snapshot;
}

function guildSummary(guild, { commandToggles, usage, guildSettings, config }) {
    const channels = guild?.channels?.cache ? [...guild.channels.cache.values()] : [];
    return {
        id: String(guild?.id ?? ''),
        name: String(guild?.name ?? guild?.id ?? 'unknown'),
        memberCount: Number(guild?.memberCount) || 0,
        channelCount: channels.length,
    };
}

function guildDetail(guild, { commandToggles, usage, guildSettings, config }) {
    const channels = guild?.channels?.cache ? [...guild.channels.cache.values()] : [];
    const voice = channels.filter(c => c?.type === 2 || c?.type === 'GUILD_VOICE' || c?.type === 'GUILD_STAGE_VOICE');
    const settings = guildSettings ? guildSettings.get(guild.id) : {};
    const owner = guild?.ownerId
        ? guild.client?.users?.cache?.get(guild.ownerId) ?? null
        : null;
    const permissions = guild?.members?.me?.permissions
        ? guild.members.me.permissions.toArray().join(', ')
        : '';
    return {
        id: String(guild?.id ?? ''),
        name: String(guild?.name ?? guild?.id ?? 'unknown'),
        ownerId: String(guild?.ownerId ?? 'unknown'),
        ownerTag: owner?.tag ?? 'unknown',
        memberCount: Number(guild?.memberCount) || 0,
        channelCount: channels.length,
        voiceChannels: voice.length,
        premiumTier: Number(guild?.premiumTier) || 0,
        premiumCount: Number(guild?.premiumSubscriptionCount) || 0,
        createdAt: Number(guild?.createdTimestamp) || null,
        joinedAt: Number(guild?.joinedTimestamp) || null,
        icon: typeof guild?.iconURL === 'function' ? guild.iconURL({ size: 64 }) : null,
        permissions,
        settings,
        effectivePrefix: settings.prefix ?? config?.prefix ?? '!',
        topCommands: usage ? usage.top(guild.id, 15) : [],
        music: null,
    };
}

/**
 * Start the portal. Returns `{ server, port, close }`, or `null` when disabled
 * (missing credentials) or when the port could not be bound — a taken port
 * must not take the bot down, the same rule as the process-wide error traps.
 *
 * @param {object} [options]
 * @param {object} [options.client]   the discord.js Client to report on
 * @param {object} [options.distube]  the DisTube instance for queues/controls
 * @param {Map}    [options.commands] loaded command map
 * @param {Function} [options.resyncSlashCommands] async fn re-registering slash
 *                 commands after a toggle (wired by bot.js)
 * @param {object} [options.env]      credential source (default process.env)
 * @param {number} [options.port]     bind port override (default WEB_PORT or 8787; 0 = ephemeral)
 * @param {string} [options.bind]     bind address override (default WEB_BIND or 0.0.0.0)
 * @param {object} [options.log]      console-shaped logger
 * @param {object} [options.deps]     internal: injected lib modules (tests)
 */
async function startPortal(options = {}) {
    const env = options.env ?? process.env;
    const log = options.log ?? console;
    const deps = options.deps ?? {};
    const guildSettings = deps.guildSettings ?? require('../lib/guildSettings');
    const commandToggles = deps.commandToggles ?? require('../lib/commandToggles');
    const runtimeConfig = deps.runtimeConfig ?? require('../lib/runtimeConfig');
    const usage = deps.usage ?? require('../lib/usage');
    const auditLog = deps.auditLog ?? require('../lib/auditLog');
    const playHistory = deps.playHistory ?? require('../lib/playHistory');
    const liveWatch = deps.liveWatch ?? require('../lib/liveWatch');
    const playlistsStore = deps.playlistsStore ?? require('../lib/playlistsStore');
    const logSink = deps.logSink ?? require('../lib/logSink');

    const user = env.WEB_USER;
    const pass = env.WEB_PASS;
    const passHash = env.WEB_PASS_HASH;
    const usersSpec = env.WEB_USERS; // "alice:hexsha,bob:hexsha"

    // Accounts: named list wins; otherwise one shared WEB_USER account.
    /** @type {Map<string, {hash: Buffer|null, hex: string|null}>} user -> secret */
    const accounts = new Map();
    if (usersSpec) {
        for (const pair of String(usersSpec).split(',')) {
            const idx = pair.indexOf(':');
            if (idx <= 0) continue;
            const name = pair.slice(0, idx).trim();
            const hex = pair.slice(idx + 1).trim().toLowerCase();
            if (!name || !/^[0-9a-f]{64}$/.test(hex)) {
                // Never echo the malformed value — it is probably a mangled
                // sha256 of the password, and this log is portal-readable.
                log.warn(`[web] WEB_USERS entry for "${name || pair.split(':')[0] || '(unnamed)'}" is not a 64-char hex sha256; ignored.`);
                continue;
            }
            accounts.set(name, { hash: null, hex });
        }
    }
    if (!accounts.size && user) {
        if (passHash && /^[0-9a-f]{64}$/i.test(String(passHash).trim())) {
            accounts.set(String(user), { hash: null, hex: String(passHash).trim().toLowerCase() });
        } else if (pass) {
            accounts.set(String(user), { hash: sha256(pass), hex: null });
        }
    }
    if (!accounts.size) {
        log.warn('[web] WEB_USER/WEB_PASS (or WEB_PASS_HASH / WEB_USERS) not set — web portal disabled.');
        return null;
    }

    let port = DEFAULT_PORT;
    const rawPort = options.port ?? env.WEB_PORT;
    if (rawPort !== undefined) {
        const parsed = Number.parseInt(String(rawPort), 10);
        if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) port = parsed;
        else log.warn(`[web] WEB_PORT "${rawPort}" is not a port number; using ${DEFAULT_PORT}.`);
    }

    // Default faces the local network; WEB_BIND=127.0.0.1 locks it back to
    // this machine. A bad address fails the listen and costs only a log line.
    const bind = String(options.bind ?? env.WEB_BIND ?? '').trim() || DEFAULT_BIND;

    // Optional hard address gate: comma-separated address prefixes, matched
    // on octet/hextet boundaries — "192.168.1" admits 192.168.1.0/24, never
    // 192.168.12.34 (raw string prefixes silently over-admitted).
    const allowlist = String(env.WEB_ALLOWLIST ?? '')
        .split(',')
        .map(s => s.trim().replace(/[.:]+$/, '')) // the header's own example uses trailing dots
        .filter(Boolean);
    const allowlisted = addr => allowlist.some(prefix => {
        const ip = String(addr ?? '');
        if (!ip.startsWith(prefix)) return false;
        // The prefix must end at an address boundary: full match, a dot
        // (IPv4 octet), or a colon (IPv6 hextet / zone).
        const next = ip[prefix.length];
        return next === undefined || next === '.' || next === ':';
    });

    // Behind a TLS-terminating or forwarding proxy (WEB_TRUST_PROXY=1), every
    // socket looks like 127.0.0.1: take the client address from the leftmost
    // XFF hop instead, or the allowlist and both throttles collapse onto one
    // shared bucket. Only trust this header from a proxy you point the bot at.
    const trustProxy = ['1', 'true', 'yes'].includes(String(env.WEB_TRUST_PROXY ?? '').toLowerCase());
    const clientIp = req => {
        const sock = String(req.socket.remoteAddress ?? '');
        if (trustProxy) {
            const fwd = req.headers['x-forwarded-for'];
            const first = String(Array.isArray(fwd) ? fwd[0] : fwd ?? '').split(',')[0].trim();
            if (first) return first;
        }
        return sock;
    };

    // TLS: serve https when a cert/key pair is given; WEB_SECURE forces the
    // Secure cookie flag behind a TLS-terminating proxy.
    let tls = null;
    if (env.WEB_TLS_CERT && env.WEB_TLS_KEY) {
        try {
            tls = {
                cert: fs.readFileSync(String(env.WEB_TLS_CERT)),
                key: fs.readFileSync(String(env.WEB_TLS_KEY)),
            };
        } catch (err) {
            log.error(`[web] WEB_TLS_CERT/KEY unreadable (${err.message}) — falling back to plain http.`);
        }
    }
    const secureCookie = Boolean(tls) || ['1', 'true', 'yes'].includes(String(env.WEB_SECURE ?? '').toLowerCase());

    const loginLimit = Number.isInteger(options.loginLimit) ? options.loginLimit : LOGIN_LIMIT;
    const loginWindowMs = Number.isFinite(options.loginWindowMs) ? options.loginWindowMs : LOGIN_WINDOW_MS;
    const apiLimit = Number.isInteger(options.apiLimit) ? options.apiLimit : API_LIMIT;
    const readFeedback = typeof options.readFeedback === 'function'
        ? options.readFeedback
        : (deps.feedbackStore ?? require('../lib/feedbackStore')).readAll;

    const sessions = new Map(); // token -> { expiry, csrf, uaHash, actor }
    const loginAttempts = new Map(); // ip -> { count, firstAt }

    function sessionCookie(token, maxAgeSeconds) {
        return `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}${secureCookie ? '; Secure' : ''}`;
    }

    const sweep = setInterval(() => {
        const now = Date.now();
        for (const [token, s] of sessions) if (s.expiry <= now) sessions.delete(token);
        for (const [ip, entry] of loginAttempts) if (now - entry.firstAt > loginWindowMs) loginAttempts.delete(ip);
        // apiAttempts needs the same sweep or it grows one entry per distinct
        // source address for the process lifetime (unauthenticated leak).
        for (const [ip, entry] of apiAttempts) if (now - entry.firstAt > API_WINDOW_MS) apiAttempts.delete(ip);
    }, 60_000);
    sweep.unref(); // never keep the process (or a test run) alive

    function uaHash(req) {
        return sha256(String(req.headers['user-agent'] ?? '')).toString('hex').slice(0, 16);
    }

    function touchSession(req, res) {
        const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
        if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
        const entry = sessions.get(token);
        if (!entry || entry.expiry <= Date.now()) {
            sessions.delete(token);
            return null;
        }
        // A different browser presenting the same cookie is treated as stolen.
        // Only compare when BOTH sides have a UA: an omitted header (curl,
        // health checks) cannot prove anything and must not destroy the
        // session — a mismatch requires two real, differing values.
        if (entry.uaHash && req.headers['user-agent'] && entry.uaHash !== uaHash(req)) {
            sessions.delete(token);
            return null;
        }
        entry.expiry = Date.now() + SESSION_TTL_MS; // sliding expiry
        res.setHeader('set-cookie', sessionCookie(token, SESSION_TTL_MS / 1000));
        return entry;
    }

    function throttled(map, key, limit, windowMs) {
        const entry = map.get(key);
        return Boolean(entry && entry.count >= limit && Date.now() - entry.firstAt <= windowMs);
    }

    function bumpFailure(map, key, windowMs) {
        const now = Date.now();
        const entry = map.get(key);
        if (!entry || now - entry.firstAt > windowMs) map.set(key, { count: 1, firstAt: now });
        else entry.count += 1;
    }

    const apiAttempts = new Map();

    function fail(res, code, message) {
        // JSON like everything else: the client's post() only reads the
        // message from a JSON body, so a text/plain 400 showed as bare
        // "HTTP 400" and the real explanation was lost.
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: String(message ?? '') }));
    }

    function redirect(res, location) {
        // no-store on 302s too: a cached "session expired -> /login" redirect
        // served right after a fresh login reads as a login loop.
        res.writeHead(302, { location, 'cache-control': 'no-store' });
        return res.end();
    }

    function json(res, code, payload) {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(payload));
    }

    async function audit(session, action, detail) {
        // A broken audit.log must not block the mutation, but the trail
        // silently vanishing is worse than a log line saying so.
        await auditLog.record(session?.actor ?? 'admin', action, detail)
            .catch(err => log.warn(`[web] audit failed: ${err?.message ?? err}`));
    }

    /** Coerce/validate a settings value against SETTINGS_SCHEMA; throws on bad. */
    function coerceSetting(item, raw) {
        if (raw === null) return null; // revert to config.json
        if (item.type === 'bool') {
            if (typeof raw === 'boolean') return raw;
            const s = String(raw).toLowerCase();
            if (['true', 'on', '1', 'yes'].includes(s)) return true;
            if (['false', 'off', '0', 'no'].includes(s)) return false;
            throw new Error(`${item.path} needs true/false`);
        }
        if (item.type === 'int') {
            const n = Number(raw);
            if (!Number.isInteger(n)) throw new Error(`${item.path} needs a whole number`);
            if (n < item.min || n > item.max) throw new Error(`${item.path} must be ${item.min}-${item.max}`);
            return n;
        }
        const s = String(raw).trim();
        if (!s) throw new Error(`${item.path} cannot be empty`);
        if (s.length > (item.maxLen ?? 32)) throw new Error(`${item.path} too long (max ${item.maxLen ?? 32})`);
        // `<` opens Discord mention syntax, control chars break the log file.
        if (/[\r\n<]/.test(s)) throw new Error(`${item.path} contains forbidden characters`);
        // Schema items may carry a shared grammar (PREFIX_RE for the prefix):
        // the backup-restore path runs the same check, so both surfaces agree.
        if (item.re && !item.re.test(s)) throw new Error(item.reMsg ?? `${item.path} has an invalid format`);
        return s;
    }

    function coerceRoles(raw) {
        let value = raw;
        if (typeof raw === 'string') {
            try { value = JSON.parse(raw); } catch (err) { throw new Error(`roles JSON: ${err.message}`); }
        }
        if (!Array.isArray(value)) throw new Error('roles must be a JSON array');
        if (value.length > 25) throw new Error('at most 25 roles (Discord reaction limit)');
        for (const entry of value) {
            if (!entry || typeof entry !== 'object') throw new Error('each role needs {name, emoji}');
            if (!entry.emoji || String(entry.emoji).length > 10) throw new Error('each role needs a short emoji');
            if (!entry.name && !entry.roleId) throw new Error('each role needs a name or roleId');
            if (entry.name && String(entry.name).length > 60) throw new Error('role name too long');
            if (entry.roleId && !/^\d{5,25}$/.test(String(entry.roleId))) throw new Error('roleId must be a snowflake');
            if (entry.channelId && !/^\d{5,25}$/.test(String(entry.channelId))) throw new Error('channelId must be a snowflake');
        }
        return value;
    }

    /**
     * Strict boolean coercion for toggle/patch fields: Boolean('off') is
     * true, so the UI's own 'off'/'false' strings must not flip a toggle the
     * opposite way. Accepts real booleans, null (revert/inherit) and the
     * on/off/1/0/yes/no strings config.js's parseValue accepts; anything
     * else throws (the caller maps it to a 400).
     */
    function coerceBoolish(raw) {
        if (raw === true || raw === false) return raw;
        if (raw === null || raw === undefined) return null;
        const s = String(raw).toLowerCase();
        if (['true', 'on', '1', 'yes'].includes(s)) return true;
        if (['false', 'off', '0', 'no'].includes(s)) return false;
        throw new Error('needs true/false');
    }

    /**
     * Backup-restore VALUE validation (the shape checks run first, in the
     * handler): the live endpoints coerce every value, and a restored bundle
     * must pass the same grammar or the running bot gets config nothing could
     * have set — {"cooldowns.default":"abc"} → NaN → every cooldown off
     * bot-wide (bot.js Number() ?? 0), {"prefix":""} → the prefix gate gone,
     * a 4000-char welcomeMessage → sends rejected and swallowed. Returns the
     * first problem, or null when the bundle is clean.
     */
    function checkRestoredValues(stores) {
        const SNOWFLAKE = /^\d{5,25}$/;
        for (const [name, value] of Object.entries(stores)) {
            if (value === null) continue; // null = "not included": the safe empty shape
            if (name === 'runtime-config.json') {
                for (const [key, v] of Object.entries(value)) {
                    if (v === null || v === undefined) continue; // set() deletes these; never a real override
                    if (key === ROLES_PATH) {
                        try { coerceRoles(v); } catch (err) { return `runtime-config.json: ${ROLES_PATH}: ${err.message}`; }
                        continue;
                    }
                    const item = SETTINGS_SCHEMA.find(s => s.path === key);
                    if (!item) continue; // unknown well-formed dot-path: nothing reads it
                    try { coerceSetting(item, v); } catch (err) { return `runtime-config.json: ${key}: ${err.message}`; }
                }
            } else if (name === 'guilds.json') {
                for (const [gid, s] of Object.entries(value.guilds ?? {})) {
                    if (!s || typeof s !== 'object' || Array.isArray(s)) return `guilds.json: guild ${gid} must be an object`;
                    const bad = key => `guilds.json: guild ${gid} ${key}`;
                    if (s.prefix !== null && s.prefix !== undefined
                        && (typeof s.prefix !== 'string' || !PREFIX_RE.test(s.prefix))) {
                        return `${bad('prefix')} must be 1-5 visible characters without spaces or @ < >`;
                    }
                    for (const k of ['modlogChannelId', 'welcomeChannelId', 'musicChannelId', 'djRoleId']) {
                        if (s[k] !== null && s[k] !== undefined && !SNOWFLAKE.test(String(s[k]))) return `${bad(k)} must be an id`;
                    }
                    if (s.welcomeMessage !== null && s.welcomeMessage !== undefined) {
                        if (typeof s.welcomeMessage !== 'string' || s.welcomeMessage.length > 400) return `${bad('welcomeMessage')} must be at most 400 characters`;
                        if (WELCOME_TEXT_RE.test(s.welcomeMessage)) return `${bad('welcomeMessage')} must be plain (no <, @, or links)`;
                    }
                    if (s.autoRoleIds !== null && s.autoRoleIds !== undefined
                        && (!Array.isArray(s.autoRoleIds) || s.autoRoleIds.length > 5
                            || !s.autoRoleIds.every(id => SNOWFLAKE.test(String(id))))) {
                        return `${bad('autoRoleIds')} must be up to 5 role ids`;
                    }
                    for (const k of ['twentyFourSeven', 'sponsorBlock', 'autoplay', 'voteSkip']) {
                        if (s[k] !== null && s[k] !== undefined && typeof s[k] !== 'boolean') return `${bad(k)} must be true/false`;
                    }
                }
            } else if (name === 'watch.json') {
                if (value.watchers !== undefined && !Array.isArray(value.watchers)) return 'watch.json: watchers must be an array';
                if (value.online !== undefined && (!value.online || typeof value.online !== 'object' || Array.isArray(value.online))) return 'watch.json: online must be an object';
            } else if (name === 'command-toggles.json') {
                if (value.disabled !== undefined && !Array.isArray(value.disabled)) return 'command-toggles.json: disabled must be an array';
                if (value.guilds !== undefined && (!value.guilds || typeof value.guilds !== 'object' || Array.isArray(value.guilds))) return 'command-toggles.json: guilds must be an object';
            } else if (name === 'usage.json') {
                if (value.all !== undefined && (!value.all || typeof value.all !== 'object' || Array.isArray(value.all))) return 'usage.json: all must be an object';
                if (value.guilds !== undefined && (!value.guilds || typeof value.guilds !== 'object' || Array.isArray(value.guilds))) return 'usage.json: guilds must be an object';
            }
        }
        return null;
    }

    function commandList(guildId) {
        const names = [...(options.commands?.keys?.() ?? [])];
        return commandToggles.view(names, guildId).map(t => {
            const cmd = options.commands.get(t.name);
            return {
                ...t,
                description: String(cmd?.description ?? ''),
                ownerOnly: Boolean(cmd?.ownerOnly),
                adminOnly: cmd?.adminOnly !== undefined && cmd?.adminOnly !== null && cmd?.adminOnly !== false,
                uses: usage.total(t.name, guildId),
            };
        }).sort((a, b) => a.name.localeCompare(b.name));
    }

    function resync() {
        if (typeof options.resyncSlashCommands !== 'function') return Promise.resolve(null);
        return options.resyncSlashCommands().catch(err => {
            log.warn('[web] slash resync failed:', err?.message ?? err);
            return { error: String(err?.message ?? err) };
        });
    }

    async function handle(req, res) {
        res.setHeader('x-content-type-options', 'nosniff');
        res.setHeader('referrer-policy', 'no-referrer');
        res.setHeader('content-security-policy',
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; img-src 'self' data:");
        res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=()');
        if (secureCookie) res.setHeader('strict-transport-security', 'max-age=31536000');
        res.setHeader('x-frame-options', 'DENY');

        let url;
        try {
            url = new URL(req.url, 'http://127.0.0.1');
        } catch {
            return fail(res, 400, 'bad request');
        }
        const pathname = url.pathname;
        const method = req.method ?? 'GET';
        const ip = clientIp(req);

        // Hard address gate (optional).
        if (allowlist.length && !allowlisted(ip)) {
            return fail(res, 403, 'address not allowlisted');
        }

        // Global rate limit on everything that is not a static-ish GET page, so
        // a script hammering the JSON APIs cannot DoS the Pi.
        const rateKey = ip;
        if (method !== 'GET' || pathname.startsWith('/api/')) {
            if (throttled(apiAttempts, rateKey, apiLimit, API_WINDOW_MS)) {
                res.setHeader('retry-after', String(Math.ceil(API_WINDOW_MS / 1000)));
                return fail(res, 429, 'too many requests; wait a few minutes.');
            }
            bumpFailure(apiAttempts, rateKey, API_WINDOW_MS);
        }

        if (method === 'GET' && pathname === '/login') {
            if (touchSession(req, res)) {
                return redirect(res, '/');
            }
            const csrfField = crypto.randomBytes(16).toString('hex');
            // Double-submit cookie for login CSRF: the form must carry the
            // token this response planted. SameSite=Strict stops a cross-site
            // form from sending it back, so forced-login needs same-site
            // navigation. HttpOnly: the value only ever travels as a field.
            res.setHeader('set-cookie', `mockbot_login_csrf=${csrfField}; HttpOnly; SameSite=Strict; Path=/; Max-Age=600${secureCookie ? '; Secure' : ''}`);
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            return res.end(loginPage('', csrfField));
        }

        if (method === 'POST' && pathname === '/login') {
            if (throttled(loginAttempts, ip, loginLimit, loginWindowMs)) {
                res.setHeader('retry-after', String(Math.ceil(loginWindowMs / 1000)));
                return fail(res, 429, 'too many failed logins; wait a few minutes.');
            }
            const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
            if (!contentType.startsWith('application/x-www-form-urlencoded')) {
                return fail(res, 400, 'expected a form post');
            }
            let body;
            try {
                body = await readBody(req, MAX_BODY_BYTES);
            } catch (err) {
                return fail(res, err.statusCode ?? 400, err.statusCode === 413 ? 'request body too large' : 'bad request');
            }
            const form = new URLSearchParams(body);
            // Login CSRF: the hidden field must match the cookie the login
            // page planted (see GET /login).
            const intent = parseCookies(req.headers.cookie)['mockbot_login_csrf'];
            const givenCsrf = String(form.get('csrf') ?? '');
            if (!intent || !givenCsrf
                || !crypto.timingSafeEqual(sha256(givenCsrf), sha256(String(intent)))) {
                return fail(res, 403, 'login form expired — reload it and try again');
            }
            const name = String(form.get('user') ?? '');
            const given = String(form.get('pass') ?? '');
            const account = accounts.get(name);
            // Compare against a constant probe for unknown users too, so a
            // wrong name costs the same time as a wrong password (the old
            // `account &&` short-circuit skipped the work entirely and left
            // a name-enumeration oracle).
            const probe = account ?? { hash: sha256('\u0000never-matches'), hex: null };
            const compared = probe.hex
                ? matchesHexDigest(given, probe.hex)
                : matchesSecret(given, probe.hash);
            const ok = Boolean(account) && compared;
            if (ok) {
                loginAttempts.delete(ip);
                let token;
                do token = crypto.randomBytes(32).toString('hex'); while (sessions.has(token));
                if (sessions.size >= MAX_SESSIONS) {
                    // Evict the soonest-to-expire to keep the map bounded.
                    const oldest = [...sessions.entries()].sort((a, b) => a[1].expiry - b[1].expiry)[0];
                    if (oldest) sessions.delete(oldest[0]);
                }
                const csrf = crypto.randomBytes(16).toString('hex');
                // Bind to the UA only when the login carried one: hashing an
                // absent header would store the hash of "" and then any later
                // request that DOES send a UA (or omits one) trips the
                // mismatch check and loses the session outright.
                const hasUa = Boolean(req.headers['user-agent']);
                sessions.set(token, { expiry: Date.now() + SESSION_TTL_MS, csrf, uaHash: hasUa ? uaHash(req) : null, actor: name });
                res.setHeader('set-cookie', [
                    sessionCookie(token, SESSION_TTL_MS / 1000),
                    // Consume the login-intent cookie.
                    'mockbot_login_csrf=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0',
                ]);
                res.writeHead(302, { location: '/', 'cache-control': 'no-store' });
                return res.end();
            }
            bumpFailure(loginAttempts, ip, loginWindowMs);
            const retryCsrf = crypto.randomBytes(16).toString('hex');
            res.setHeader('set-cookie', `mockbot_login_csrf=${retryCsrf}; HttpOnly; SameSite=Strict; Path=/; Max-Age=600${secureCookie ? '; Secure' : ''}`);
            res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            return res.end(loginPage('wrong username or password', retryCsrf));
        }

        if (method === 'POST' && pathname === '/logout') {
            const logoutSession = touchSession(req, res);
            const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
            if (logoutSession) {
                // Logout CSRF: without this check any cross-site form post
                // could force a log-out (annoying, and it ate the session
                // before validating anything).
                let csrfOk = false;
                try {
                    const raw = await readBody(req, MAX_BODY_BYTES);
                    const given = String(new URLSearchParams(raw).get('csrf') ?? '');
                    csrfOk = Boolean(given)
                        && crypto.timingSafeEqual(sha256(given), sha256(logoutSession.csrf));
                } catch { csrfOk = false; }
                if (!csrfOk) return fail(res, 403, 'missing or wrong CSRF token');
                if (token) sessions.delete(token);
            }
            res.setHeader('set-cookie', sessionCookie('', 0) + '; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
            return redirect(res, '/login');
        }

        // Everything below needs a live session.
        const session = touchSession(req, res);
        if (!session) {
            if (pathname.startsWith('/api/')) return fail(res, 401, 'unauthorized');
            return redirect(res, '/login');
        }

        // CSRF: every JSON mutation carries the token issued with the session.
        if (method === 'POST' && pathname.startsWith('/api/')) {
            const given = String(req.headers['x-csrf-token'] ?? '');
            if (!given || !crypto.timingSafeEqual(sha256(given), sha256(session.csrf))) {
                return fail(res, 403, 'missing or wrong CSRF token');
            }
        }

            /** A guild id the bot is actually in (rejects typos and forged ids). */
        function knownGuild(raw) {
        const gid = String(raw ?? '');
        if (!gid || gid.length > 30 || !/^[0-9a-z_-]+$/i.test(gid)) return null;
        const cache = options.client?.guilds?.cache;
        const known = cache?.get ? cache.get(gid) : [...(cache?.values?.() ?? [])].find(g => String(g.id) === gid);
        return known ? gid : null;
    }

    /** Read + JSON-parse a mutation body, 413/400 handled. */
        async function readJson() {
            const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
            if (!contentType.startsWith('application/json')) throw Object.assign(new Error('expected a json post'), { code: 400 });
            const body = await readBody(req, MAX_BODY_BYTES);
            let parsed;
            try { parsed = JSON.parse(body || '{}'); } catch { throw Object.assign(new Error('invalid json'), { code: 400 }); }
            // `null` is valid JSON, but every route dereferences body.*: a
            // null/primitive/array body must 400 here, not 500 in the handler.
            if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw Object.assign(new Error('body must be a json object'), { code: 400 });
            }
            return parsed;
        }

        try {
            if (method === 'GET' && pathname === '/') {
                res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
                return res.end(dashboardPage(session.csrf));
            }

            if (method === 'GET' && pathname === '/api/status') {
                return json(res, 200, buildStatus({ ...options, commandToggles, usage, playHistory, session }));
            }

            if (method === 'GET' && pathname === '/api/feedback') {
                let lines = [];
                try {
                    const content = await readFeedback();
                    lines = (content ?? '').split('\n').map(line => line.trim()).filter(Boolean)
                        .slice(-FEEDBACK_LIMIT).reverse(); // newest first
                } catch (err) {
                    log.warn('[web] feedback read failed:', err?.message ?? err);
                }
                return json(res, 200, { lines });
            }

            if (method === 'GET' && pathname === '/api/audit') {
                let lines = [];
                try { lines = await auditLog.read(AUDIT_LIMIT); } catch (err) {
                    log.warn('[web] audit read failed:', err?.message ?? err);
                }
                return json(res, 200, { lines });
            }

            if (method === 'GET' && pathname === '/api/logs') {
                const errorsOnly = /^(1|true|yes)$/i.test(url.searchParams.get('errors') ?? '');
                let lines = [];
                const tailMeta = {};
                try {
                    // over-fetch so filtering leaves enough error lines
                    lines = await logSink.tail(errorsOnly ? LOGS_LIMIT * 5 : LOGS_LIMIT, tailMeta);
                } catch (err) {
                    log.warn('[web] log read failed:', err?.message ?? err);
                }
                if (errorsOnly) {
                    lines = lines.filter(l => /^\S+\s(WARN|ERROR|FATAL)\s/.test(l)).slice(-LOGS_LIMIT);
                }
                // The Logs tab prints "(older lines omitted)" from this flag —
                // it was dead text the server never sent.
                return json(res, 200, { lines, file: logSink.FILE, truncated: Boolean(tailMeta.truncated) });
            }

            // Plain-text newest-first tail of the log, for download.
            if (method === 'GET' && pathname === '/logs.txt') {
                let lines = [];
                try { lines = await logSink.tail(LOGS_LIMIT * 4); } catch (err) {
                    log.warn('[web] log download failed:', err?.message ?? err);
                }
                const text = lines.join('\n') + '\n';
                const buf = Buffer.byteLength(text) > LOGS_DOWNLOAD_MAX
                    ? Buffer.from(text, 'utf8').subarray(-LOGS_DOWNLOAD_MAX)
                    : Buffer.from(text, 'utf8');
                res.writeHead(200, {
                    'content-type': 'text/plain; charset=utf-8',
                    'content-disposition': 'attachment; filename="mockbot.log"',
                    'content-length': buf.length,
                    'cache-control': 'no-store',
                });
                return res.end(buf);
            }

            if (method === 'GET' && pathname === '/api/commands') {
                return json(res, 200, { commands: commandList(null) });
            }

            if (method === 'GET' && pathname === '/api/settings') {
                const live = runtimeConfig.get?.() ?? {};
                const overrides = runtimeConfig.listOverrides();
                const schema = SETTINGS_SCHEMA.map(item => ({
                    ...item,
                    value: item.path.split('.').reduce((node, part) => (node ?? {})[part], live) ?? null,
                    overridden: overrides[item.path] !== undefined,
                }));
                const securityNotes = [];
                if (!tls && !secureCookie) securityNotes.push('serving plain http — set WEB_TLS_CERT/KEY or a TLS proxy + WEB_SECURE=1 if this leaves the LAN');
                if (!allowlist.length) securityNotes.push('no WEB_ALLOWLIST gate (any address that can route here may try the login)');
                if ([...accounts.values()].some(a => a.hex === null && a.hash)) securityNotes.push('password stored in .env (WEB_PASS_HASH keeps it a digest)');
                if (!process.env.OWNER) securityNotes.push('OWNER unset: owner-only commands are unreachable from Discord');
                return json(res, 200, {
                    schema,
                    roles: Array.isArray(live?.reactionRoles?.roles) ? live.reactionRoles.roles : [],
                    overrides,
                    securityNotes,
                });
            }

            if (method === 'GET' && pathname === '/api/guilds') {
                const wantId = url.searchParams.get('id');
                const guildsIterable = [...(options.client?.guilds?.cache?.values?.() ?? [])];
                const guilds = guildsIterable.map(g => guildSummary(g, { commandToggles, usage, guildSettings, config: runtimeConfig.get?.() }));
                let selected = null;
                const picked = wantId ? guildsIterable.find(g => String(g.id) === String(wantId)) : null;
                if (picked) {
                    selected = guildDetail(picked, { commandToggles, usage, guildSettings, config: runtimeConfig.get?.() });
                    // Commands need the real registry names + per-guild override.
                    selected.commands = commandList(picked.id).map(c => ({ ...c, guildOverride: c.guildOverride }));
                    try {
                        const queue = options.distube?.getQueue?.(picked.id);
                        if (queue) {
                            const song = queue.songs?.[0];
                            selected.music = {
                                playing: song ? { name: String(song.name ?? 'unknown'), duration: song.formattedDuration ?? null, live: Boolean(song.isLive) } : null,
                                volume: Number.isFinite(queue.volume) ? queue.volume : null,
                                repeatMode: REPEAT_LABELS[queue.repeatMode] ?? 'off',
                                queued: Math.max(0, (queue.songs?.length ?? 1) - 1),
                                queueList: (queue.songs ?? []).slice(0, 50).map((s, i) => ({
                                    pos: i + 1,
                                    name: String(s?.name ?? 'unknown').slice(0, 120),
                                    url: typeof s?.url === 'string' && /^https?:/i.test(s.url) ? s.url : null,
                                    duration: s?.formattedDuration ?? null,
                                    live: Boolean(s?.isLive),
                                    by: s?.user?.tag ?? s?.user?.id ?? null,
                                })),
                            };
                        }
                    } catch { /* queue torn down mid-snapshot */ }
                }
                return json(res, 200, { guilds, selected });
            }

            if (method === 'POST' && pathname === '/api/settings') {
                let body;
                try { body = await readJson(); } catch (err) { return fail(res, err.code ?? 400, String(err.message ?? err)); }
                const path = String(body.path ?? '');
                if (path === ROLES_PATH) {
                    // Revert (null) deletes the override — it must not go
                    // through coerceRoles, which only takes arrays, or the
                    // revert button always 400'd.
                    if (body.value === null || body.value === undefined) {
                        runtimeConfig.set(ROLES_PATH, null);
                        await audit(session, 'settings', `revert ${ROLES_PATH}`);
                        return json(res, 200, { ok: true, message: 'reverted to config.json' });
                    }
                    let roles;
                    try { roles = coerceRoles(body.value); } catch (err) { return fail(res, 400, err.message); }
                    runtimeConfig.set(ROLES_PATH, roles);
                    await audit(session, 'settings', `${ROLES_PATH} = ${JSON.stringify(roles).slice(0, 200)}`);
                    return json(res, 200, { ok: true, message: 'reaction roles saved' });
                }
                const item = SETTINGS_SCHEMA.find(s => s.path === path);
                if (!item) {
                    // Revert only deletes an override, so a hand-edited or
                    // restored path outside the schema may still be reverted;
                    // WRITES keep requiring a schema entry.
                    if (body.value !== null && body.value !== undefined) {
                        return fail(res, 400, `unknown or non-editable setting: ${path}`);
                    }
                    try { runtimeConfig.set(path, null); } catch (err) { return fail(res, 400, err.message); }
                    await audit(session, 'settings', `revert ${path}`);
                    return json(res, 200, { ok: true, message: 'reverted to config.json' });
                }
                let value;
                try { value = coerceSetting(item, body.value); } catch (err) { return fail(res, 400, err.message); }
                runtimeConfig.set(path, value);
                await audit(session, 'settings', value === null ? `revert ${path}` : `${path} = ${JSON.stringify(value)}`);
                return json(res, 200, { ok: true, message: value === null ? 'reverted to config.json' : 'saved' });
            }

            if (method === 'POST' && pathname === '/api/guild/settings') {
                let body;
                try { body = await readJson(); } catch (err) { return fail(res, err.code ?? 400, String(err.message ?? err)); }
                const gid = knownGuild(body.guildId);
                if (!gid) return fail(res, 400, 'unknown guild id');
                const patchIn = body.patch ?? {};
                if (typeof patchIn !== 'object' || patchIn === null || Array.isArray(patchIn)) {
                    return fail(res, 400, 'patch must be an object');
                }
                const allowed = [
                    'prefix', 'twentyFourSeven', 'autoplay', 'voteSkip', 'modlogChannelId',
                    'welcomeChannelId', 'welcomeMessage', 'autoRoleIds',
                    'djRoleId', 'musicChannelId', 'sponsorBlock',
                ];
                const patch = {};
                const notes = [];
                for (const key of allowed) {
                    if (!(key in patchIn)) continue;
                    let v = patchIn[key];
                    if (key === 'prefix') {
                        v = v === null || v === '' ? null : String(v).trim();
                        if (v && v.length > 5) { notes.push('prefix kept first 5 characters'); v = v.slice(0, 5); }
                        // Same grammar as `prefix set` / `config set prefix`:
                        // 1-5 visible chars, no spaces or @ < > (mention collisions).
                        if (v && !PREFIX_RE.test(v)) {
                            return fail(res, 400, 'prefix is 1-5 visible characters without spaces or @ < >');
                        }
                    } else if (key === 'modlogChannelId' || key === 'welcomeChannelId' || key === 'musicChannelId') {
                        v = v === null || v === '' ? null : String(v).trim();
                        if (v && !/^\d{5,25}$/.test(v)) return fail(res, 400, `${key} must be a channel id`);
                    } else if (key === 'djRoleId') {
                        v = v === null || v === '' ? null : String(v).trim();
                        if (v && !/^\d{5,25}$/.test(v)) return fail(res, 400, 'djRoleId must be a role id');
                    } else if (key === 'welcomeMessage') {
                        v = v === null || v === '' ? null : String(v);
                        if (v && v.length > 400) { notes.push('welcome text kept first 400 characters'); v = v.slice(0, 400); }
                        // A value stored before this rule existed (or set via
                        // `welcome message`, which used to allow anything) may
                        // carry @ or a link: re-saving it UNCHANGED must not
                        // 400 the whole patch — the client always re-sends the
                        // pre-filled field. Only a NEW value has to satisfy
                        // the plain-text grammar (shared with Staff_welcome).
                        const stored = guildSettings.get(gid).welcomeMessage ?? null;
                        if (v && v !== stored && WELCOME_TEXT_RE.test(v)) {
                            return fail(res, 400, 'welcome text must be plain (no <, @, or links; {member} {guild} {count} {prefix} allowed)');
                        }
                    } else if (key === 'autoRoleIds') {
                        if (v === null || v === '' || (Array.isArray(v) && !v.length)) v = null;
                        else {
                            const all = (Array.isArray(v) ? v : String(v).split(/[,\s]+/)).map(String).filter(Boolean);
                            const ids = all.slice(0, 5);
                            if (all.length > 5) notes.push(`auto-role ids kept first 5 of ${all.length}`);
                            if (!ids.length) v = null;
                            else if (!ids.every(s => /^\d{5,25}$/.test(s))) return fail(res, 400, 'autoRoleIds must be role ids');
                            else v = ids;
                        }
                    } else if (key === 'sponsorBlock' || key === 'twentyFourSeven' || key === 'autoplay' || key === 'voteSkip') {
                        // Strict: Boolean('off') is true, so the UI's own
                        // 'off' value must not store the opposite.
                        try { v = coerceBoolish(v); } catch (err) { return fail(res, 400, `${key} ${err.message}`); }
                    } else {
                        v = v === null ? null : Boolean(v);
                    }
                    patch[key] = v;
                }
                guildSettings.patch(gid, patch);
                await audit(session, 'guild-settings', `guild ${gid} ${JSON.stringify(patch)}`);
                return json(res, 200, { ok: true, message: 'server settings saved', notes });
            }

            if (method === 'POST' && pathname === '/api/guild/reset') {
                let body;
                try { body = await readJson(); } catch (err) { return fail(res, err.code ?? 400, String(err.message ?? err)); }
                const gid = knownGuild(body.guildId);
                if (!gid) return fail(res, 400, 'unknown guild id');
                guildSettings.reset(gid);
                commandToggles.clearGuild(gid);
                usage.clearGuild(gid);
                await audit(session, 'guild-reset', `guild ${gid}`);
                return json(res, 200, { ok: true, message: 'server settings, command overrides and usage stats cleared' });
            }

            if (method === 'POST' && pathname === '/api/commands/toggle') {
                let body;
                try { body = await readJson(); } catch (err) { return fail(res, err.code ?? 400, String(err.message ?? err)); }
                const name = String(body.name ?? '').toLowerCase();
                if (!options.commands?.has?.(name)) return fail(res, 400, 'unknown command');
                const cmd = options.commands.get(name);
                let gid = null;
                if (body.guildId !== null && body.guildId !== undefined) {
                    gid = knownGuild(body.guildId);
                    if (!gid) return fail(res, 400, 'unknown guild id');
                }
                let on;
                try { on = coerceBoolish(body.on); } catch (err) { return fail(res, 400, `on ${err.message}`); }
                if (gid === null) {
                    // Globally there is no "inherit" — the toggle IS the
                    // source of truth. An explicit null was a foot-gun that
                    // silently enabled while the audit line said "inherit".
                    if (on === null) return fail(res, 400, 'global toggle needs an explicit on/off (null = inherit is guild-only)');
                    commandToggles.setGlobal(name, on);
                } else {
                    if (cmd.ownerOnly) return fail(res, 400, 'owner-only commands ignore per-guild overrides');
                    commandToggles.setGuild(gid, name, on);
                }
                const sync = await resync();
                await audit(session, 'toggle', `${name} ${gid ? `guild ${gid}` : 'global'} -> ${on === null ? 'inherit' : on ? 'on' : 'off'}`);
                return json(res, 200, { ok: true, message: sync?.error ? `saved (slash resync failed: ${sync.error})` : 'saved', resync: sync });
            }

            if (method === 'POST' && pathname === '/api/music') {
                let body;
                try { body = await readJson(); } catch (err) { return fail(res, err.code ?? 400, String(err.message ?? err)); }
                const gid = knownGuild(body.guildId);
                if (!gid) return fail(res, 400, 'unknown guild id');
                const op = String(body.op ?? '');
                const distube = options.distube;
                const queue = distube?.getQueue?.(gid);
                if (!queue) return fail(res, 409, 'no active queue in that server');
                const map = {
                    skip: () => distube.skip(queue),
                    pause: () => distube.pause(queue),
                    resume: () => distube.resume(queue),
                    stop: () => distube.stop(queue),
                    volume: () => {
                        // Number() coercion let [50]/true/[] through and
                        // Number('') is 0 (a silent mute); only real numbers
                        // (or numeric strings) count. Same 0-150 range as
                        // commands/volume.js.
                        const raw = body.value;
                        const v = typeof raw === 'number' ? raw
                            : typeof raw === 'string' && raw.trim() !== '' ? Number(raw)
                                : NaN;
                        if (!Number.isInteger(v) || v < 0 || v > 150) {
                            throw Object.assign(new Error('volume must be a whole number 0-150'), { code: 400 });
                        }
                        return distube.setVolume(queue, v);
                    },
                };
                if (!map[op]) return fail(res, 400, 'unknown music op');
                try {
                    await map[op]();
                } catch (err) {
                    // Validation errors carry err.code (400); distube failures
                    // stay 502 — a bad volume must not read as "distube refused".
                    const msg = String(err?.message ?? err).slice(0, 200);
                    return fail(res, err.code ?? 502, err.code ? msg : `distube refused: ${msg}`);
                }
                await audit(session, 'music', `${op} guild ${gid}${op === 'volume' ? ` -> ${body.value}` : ''}`);
                const done = { skip: '⏭️ skipped', pause: '⏸️ paused', resume: '▶️ resumed', stop: '⏹️ stopped', volume: `🔊 volume → ${body.value}` };
                return json(res, 200, { ok: true, message: done[op] || op });
            }

            if (method === 'GET' && pathname === '/api/backup') {
                // Everything the portal can restore, as one downloadable JSON:
                // the runtime stores only (config.json ships with the repo).
                const files = {
                    'guilds.json': guildSettings.FILE,
                    'playlists.json': playlistsStore.FILE,
                    'runtime-config.json': runtimeConfig.FILE,
                    'watch.json': liveWatch.FILE,
                    // The reset confirm promises command overrides and usage
                    // stats are recoverable — they belong in the backup too.
                    'command-toggles.json': commandToggles.FILE,
                    'usage.json': usage.FILE,
                };
                const stores = {};
                for (const [name, file] of Object.entries(files)) {
                    try { stores[name] = JSON.parse(fs.readFileSync(file, 'utf8')); }
                    catch { stores[name] = null; } // missing/corrupt = not included
                }
                return json(res, 200, { ok: true, exportedAt: Date.now(), stores });
            }

            if (method === 'POST' && pathname === '/api/backup') {
                let body;
                try {
                    const raw = await readBody(req, 4 * 1024 * 1024); // a full playlist library is big
                    body = JSON.parse(raw || '{}');
                    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
                        throw Object.assign(new Error('body must be a json object'), { code: 400 });
                    }
                } catch (err) {
                    return fail(res, err.code ?? err.statusCode ?? 400, err.message ?? 'bad request');
                }
                const stores = body.stores;
                if (!stores || typeof stores !== 'object' || Array.isArray(stores)) return fail(res, 400, 'body.stores must be an object');
                const allowed = {
                    'guilds.json': guildSettings.FILE,
                    'playlists.json': playlistsStore.FILE,
                    'runtime-config.json': runtimeConfig.FILE,
                    'watch.json': liveWatch.FILE,
                    'command-toggles.json': commandToggles.FILE,
                    'usage.json': usage.FILE,
                };
                // Validate the shape BEFORE touching disk: a bad bundle must
                // not leave half the stores replaced.
                for (const [name, value] of Object.entries(stores)) {
                    // hasOwn, not `in`: 'toString'/'__proto__'/'constructor'
                    // sit on the prototype chain, and `in` would let them
                    // through to the write loop, where path.dirname(<fn>)
                    // throws mid-restore — half the stores already replaced.
                    if (!Object.hasOwn(allowed, name)) continue; // unknown keys are ignored, not written
                    if (value !== null && (typeof value !== 'object' || Array.isArray(value))) {
                        return fail(res, 400, `${name} must be an object or null`);
                    }
                    // typeof null is 'object', so the plain check let a
                    // backup with guilds:null through and the next reload
                    // silently wiped every server's settings.
                    if (name === 'guilds.json' && value
                        && (!value.guilds || typeof value.guilds !== 'object' || Array.isArray(value.guilds))) {
                        return fail(res, 400, 'guilds.json must carry a "guilds" object');
                    }
                }
                // Values too: the live endpoints coerce every field, and a
                // bundle of well-shaped but impossible values (NaN cooldown,
                // empty prefix, 4000-char welcome) must be refused before any
                // write — the shape loop above only checks containers.
                const valueError = checkRestoredValues(stores);
                if (valueError) return fail(res, 400, valueError);
                const restored = [];
                for (const [name, value] of Object.entries(stores)) {
                    if (!Object.hasOwn(allowed, name)) continue;
                    const file = allowed[name];
                    // A store exported as null (missing/corrupt then) must
                    // still roll back: write an empty document of the right
                    // shape instead of skipping, or newer data survives the
                    // restore of an older backup.
                    if (!file) continue;
                    const doc = value === null
                        ? (name === 'guilds.json' ? { guilds: {} }
                            : name === 'playlists.json' ? { playlists: {} }
                            : name === 'watch.json' ? { watchers: [], online: {} }
                            : name === 'command-toggles.json' ? { disabled: [], guilds: {} }
                            : name === 'usage.json' ? { all: {}, guilds: {} }
                            : {})
                        : value;
                    if (name === 'runtime-config.json') {
                        // Same whitelist the live set() enforces: drop keys
                        // that are not plain dot-paths so a crafted backup
                        // cannot inject arbitrary config.
                        for (const key of Object.keys(doc)) {
                            if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/i.test(String(key))) delete doc[key];
                        }
                    }
                    try {
                        fs.mkdirSync(path.dirname(file), { recursive: true });
                        const tmp = `${file}.tmp`;
                        fs.writeFileSync(tmp, JSON.stringify(doc, null, 4), 'utf8');
                        fs.renameSync(tmp, file);
                        restored.push(name);
                    } catch (err) {
                        return fail(res, 500, `restored ${restored.join(', ') || 'nothing'} before failing on ${name}: ${err.message}`);
                    }
                }
                // Re-read the stores we just overwrote so the live process
                // matches the disk (the stores cache their contents at first
                // use — load() alone returns the stale cache, and the next
                // write would clobber the restored file).
                const reloadNotes = [];
                for (const [mod, label] of [[guildSettings, 'guildSettings'], [playlistsStore, 'playlistsStore'], [liveWatch, 'liveWatch'], [commandToggles, 'commandToggles'], [usage, 'usage']]) {
                    try { mod.reload?.(); } catch (err) { reloadNotes.push(`${label}: ${err.message}`); }
                }
                try { runtimeConfig.loadOverrides(); runtimeConfig.apply(); } catch (err) { reloadNotes.push(`runtimeConfig: ${err.message}`); }
                await audit(session, 'backup', `restored ${restored.join(', ') || 'nothing'}`);
                return json(res, 200, {
                    ok: true,
                    restored,
                    notes: reloadNotes,
                    message: reloadNotes.length ? `restored with warnings: ${reloadNotes.join('; ')}` : 'restored',
                    note: 'stores were re-read in place; restart the bot to be certain',
                });
            }

            return fail(res, 404, 'not found');
        } catch (err) {
            log.error('[web]', err instanceof Error ? err : new Error(String(err)));
            if (!res.headersSent) return json(res, 500, { ok: false, error: 'internal error' });
            return res.end();
        }
    }

    const requestListener = (req, res) => {
        handle(req, res).catch(err => {
            log.error('[web]', err instanceof Error ? err : new Error(String(err)));
            if (!res.headersSent) fail(res, 500, 'internal error');
            else res.end();
        });
    };
    const server = tls ? https.createServer(tls, requestListener) : http.createServer(requestListener);

    const boundPort = await new Promise((resolve, reject) => {
        const onError = err => { server.off('listening', onListening); reject(err); };
        const onListening = () => { server.off('error', onError); resolve(server.address().port); };
        server.once('listening', onListening);
        server.once('error', onError);
        server.listen(port, bind);
    }).catch(err => {
        log.error(`[web] portal could not bind ${bind}:${port} (${err.code ?? err.message}) — the bot keeps running without it.`);
        return null;
    });
    if (boundPort === null) return null;

    // Anything after startup (rare) should also only cost us a log line.
    server.on('error', err => log.error('[web]', err?.message ?? err));
    const scheme = tls ? 'https' : 'http';
    const reach = bind === DEFAULT_BIND || bind === '::'
        ? 'sign in from the local network'
        : `sign in from ${bind}`;
    log.log(`[web] portal on ${scheme}://${bind === DEFAULT_BIND ? '127.0.0.1' : bind}:${boundPort}/ (${reach}${allowlist.length ? `, allowlist: ${allowlist.join(' ')}` : ''})`);

    return {
        server,
        port: boundPort,
        close() {
            clearInterval(sweep);
            sessions.clear();
            loginAttempts.clear();
            apiAttempts.clear();
            server.close();
            // Browser polls keep a keep-alive socket warm, which would make
            // close() wait forever; drop them so tests/shutdown tear down.
            server.closeAllConnections?.();
        },
    };
}

module.exports = { startPortal, DEFAULT_BIND, DEFAULT_PORT, SETTINGS_SCHEMA, buildStatus };
