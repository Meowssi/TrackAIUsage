#!/usr/bin/env node
// AI Usage Dashboard - runs only on this PC (http://localhost:7878).
// Shows usage limits for your Claude and ChatGPT (Codex) accounts.
//
// Where the numbers come from:
//   Claude  - GET https://api.anthropic.com/api/oauth/usage   (same call Claude Code's /usage makes)
//   ChatGPT - GET https://chatgpt.com/backend-api/wham/usage  (same call the Codex app's usage panel makes)
//
// Accounts:
//   * "This PC" accounts = whatever the Claude Code app and the Codex app are signed into right now.
//     Read-only: the dashboard never refreshes those tokens, so it can never log the apps out.
//   * Added accounts = their own separate sign-in, stored in ./accounts/<id>/. The dashboard keeps
//     these fresh itself. Signing one in does not touch the apps.
//
// Tokens never go to the browser page. The server listens on 127.0.0.1 only.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const ACCOUNTS_DIR = path.join(ROOT, 'accounts');
const DATA_DIR = path.join(ROOT, 'data'); // notes and manual reset tallies (this PC only)
const PORT = Number(process.env.PORT || 7878);
const DEMO = process.argv.includes('--demo');
const HOME = os.homedir();
const CACHE_MS = 60_000;

const CLAUDE_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const CLAUDE_TOKEN_URLS = [
  'https://platform.claude.com/v1/oauth/token',
  'https://console.anthropic.com/v1/oauth/token',
];
const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token';

class UserError extends Error { constructor(msg, action) { super(msg); this.action = action; } }

// ---------- accounts ----------

function builtInAccounts() {
  const list = [];
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
  // Only the `claude` command in a terminal keeps this file fresh. The Claude desktop app never
  // writes it, so it goes stale and stays stale. Hide the card once its sign-in has expired
  // (add the account with "+ Claude account" instead). It comes back if the file is fresh again.
  if (claudeAppSignInFresh(path.join(claudeDir, '.credentials.json'))) {
    list.push({ id: 'app-claude', kind: 'claude', name: 'Claude app (this PC)', dir: claudeDir, readOnly: true });
  }
  const codexDir = process.env.CODEX_HOME || path.join(HOME, '.codex');
  if (fs.existsSync(path.join(codexDir, 'auth.json'))) {
    list.push({ id: 'app-codex', kind: 'codex', name: 'Codex app (this PC)', dir: codexDir, readOnly: true });
  }
  return list;
}

function claudeAppSignInFresh(credPath) {
  try {
    const o = JSON.parse(fs.readFileSync(credPath, 'utf8')).claudeAiOauth;
    return !!o?.accessToken && (!o.expiresAt || o.expiresAt > Date.now());
  } catch { return false; }
}

async function addedAccounts() {
  let entries = [];
  try { entries = await fsp.readdir(ACCOUNTS_DIR, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    try {
      const meta = JSON.parse(await fsp.readFile(path.join(ACCOUNTS_DIR, e.name, 'account.json'), 'utf8'));
      if (meta.kind !== 'claude' && meta.kind !== 'codex') continue; // a kind this version does not know
      out.push({ id: e.name, kind: meta.kind, name: meta.name, dir: path.join(ACCOUNTS_DIR, e.name, 'home'), readOnly: false, createdAt: meta.createdAt });
    } catch { /* half-made folder, skip */ }
  }
  out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  return out;
}

async function allAccounts() {
  return [...builtInAccounts(), ...(await addedAccounts())];
}

// ---------- helpers ----------

async function readJson(p) { return JSON.parse(await fsp.readFile(p, 'utf8')); }

async function writeJsonAtomic(p, obj) {
  const tmp = p + '.tmp-' + process.pid;
  await fsp.writeFile(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  await fsp.rename(tmp, p);
}

async function fetchJson(url, opts = {}) {
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(20_000) });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = { _text: text.slice(0, 500) }; }
  return { status: r.status, body };
}

function jwtPayload(token) {
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')); } catch { return {}; }
}

function toIso(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  const d = new Date(v);
  return isNaN(d) ? null : d.toISOString();
}

function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }

function prettify(key) {
  return key.replace(/_/g, ' ').replace(/\bseven day\b/i, 'Weekly').replace(/\bfive hour\b/i, '5-hour').replace(/^\w/, c => c.toUpperCase());
}

// Look for any count of resets anywhere in the reply (e.g. "resets_remaining", "banked_resets",
// "available_resets"). Skips reset TIMES (resets_at, reset_at, reset_after_seconds).
function findResetCounts(obj, trail = []) {
  const found = [];
  if (!obj || typeof obj !== 'object') return found;
  for (const [k, v] of Object.entries(obj)) {
    const isTime = /(_at|_after_seconds|_time|_date)$/i.test(k);
    // e.g. ChatGPT's rate_limit_reset_credits: { available_count: 4, ... }
    const inner = v && typeof v === 'object' && !Array.isArray(v) ? (v.available_count ?? v.remaining ?? v.count ?? v.available) : undefined;
    if (/reset/i.test(k) && !isTime && typeof inner === 'number') {
      found.push({ label: prettify([...trail, k].join(' ')), value: inner });
    } else if (/reset/i.test(k) && !isTime && typeof v === 'number') {
      found.push({ label: prettify([...trail, k].join(' ')), value: v });
    } else if (/reset/i.test(k) && !isTime && Array.isArray(v)) {
      found.push({ label: prettify([...trail, k].join(' ')), value: v.length });
    } else if (v && typeof v === 'object') {
      found.push(...findResetCounts(v, [...trail, k]));
    }
  }
  return found;
}

// ---------- Claude ----------

const CLAUDE_WINDOW_LABELS = {
  five_hour: '5-hour limit',
  seven_day: 'Weekly limit (all models)',
  seven_day_oauth_apps: 'Weekly limit (apps)',
};

function claudeHeaders(token) {
  return { Authorization: 'Bearer ' + token, 'anthropic-beta': 'oauth-2025-04-20', 'Content-Type': 'application/json' };
}

async function refreshClaude(acc, creds, credPath) {
  const o = creds.claudeAiOauth;
  if (!o?.refreshToken) throw new UserError('Signed out. Sign in again.', 'login');
  let lastStatus = 0;
  for (const url of CLAUDE_TOKEN_URLS) {
    const r = await fetchJson(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: o.refreshToken, client_id: CLAUDE_CLIENT_ID }),
    });
    lastStatus = r.status;
    if (r.status === 200 && r.body?.access_token) {
      o.accessToken = r.body.access_token;
      if (r.body.refresh_token) o.refreshToken = r.body.refresh_token;
      if (r.body.expires_in) o.expiresAt = Date.now() + r.body.expires_in * 1000;
      await writeJsonAtomic(credPath, creds);
      return o;
    }
    if (r.status === 400 || r.status === 401) break; // refresh token itself is dead
  }
  throw new UserError(`Sign-in expired (refresh ${lastStatus}). Sign in again.`, 'login');
}

async function claudeUsage(acc) {
  const credPath = path.join(acc.dir, '.credentials.json');
  let creds;
  try { creds = await readJson(credPath); } catch { throw new UserError('Not signed in yet.', 'login'); }
  let o = creds.claudeAiOauth;
  if (!o?.accessToken) throw new UserError('Not signed in yet.', 'login');

  if (!acc.readOnly && o.expiresAt && o.expiresAt < Date.now() + 60_000) o = await refreshClaude(acc, creds, credPath);

  let r = await fetchJson('https://api.anthropic.com/api/oauth/usage', { headers: claudeHeaders(o.accessToken) });
  if (r.status === 401 && !acc.readOnly) {
    o = await refreshClaude(acc, creds, credPath);
    r = await fetchJson('https://api.anthropic.com/api/oauth/usage', { headers: claudeHeaders(o.accessToken) });
  }
  if (r.status === 401 || r.status === 403) {
    throw acc.readOnly
      ? new UserError('Sign-in expired. Open the Claude app once, then Refresh.')
      : new UserError('Sign-in expired. Sign in again.', 'login');
  }
  if (r.status !== 200) throw serviceError('Claude', r);

  const u = r.body || {};
  const windows = claudeWindows(u);

  let profile = acc._profile;
  if (profile === undefined) {
    try {
      const p = await fetchJson('https://api.anthropic.com/api/oauth/profile', { headers: claudeHeaders(o.accessToken) });
      const b = p.status === 200 ? p.body : {};
      const org = b?.organization || {};
      const real = findRenewal(b);
      // Claude sends only when the subscription started, not when it renews. Estimate the next
      // monthly renewal from that start date, and say it is an estimate.
      const est = real ? null : nextMonthly(org.subscription_created_at);
      profile = {
        email: b?.account?.email_address || b?.account?.email || null,
        plan: org.plan_display_name || org.plan_display_label || null,
        status: org.subscription_status || null,
        renewal: real || (est ? { at: est, estimated: true } : null),
      };
    } catch { profile = { email: null, plan: null, status: null, renewal: null }; }
    profileCache.set(acc.id, profile);
  }

  return {
    plan: profile.plan || o.subscriptionType || null,
    email: profile.email,
    renewsAt: profile.renewal?.at || null,
    renewsEstimated: !!profile.renewal?.estimated,
    subscriptionStatus: profile.status,
    windows,
  };
}

// Claude's reply lists its limits in `limits`: kind "session" (5-hour), "weekly_all" (weekly),
// and "weekly_scoped" (one model or surface, e.g. Fable, named in scope.model.display_name).
// Older replies only have five_hour / seven_day blocks, so fall back to those.
function claudeWindows(u) {
  const out = [];
  if (Array.isArray(u.limits) && u.limits.length) {
    u.limits.forEach((l, i) => {
      if (!l || typeof l !== 'object') return;
      const kind = String(l.kind || '');
      const scope = l.scope || {};
      const scopeName = scope.model?.display_name || scope.surface?.display_name || (typeof scope.surface === 'string' ? scope.surface : null);
      let key = `limit_${i}`, label;
      if (kind === 'session' || l.group === 'session') { key = 'five_hour'; label = '5-hour limit'; }
      else if (kind === 'weekly_all') { key = 'seven_day'; label = 'Weekly limit (all models)'; }
      else label = scopeName || prettify(kind || 'limit');
      out.push({ key, label, usedPercent: num(l.percent), resetsAt: toIso(l.resets_at) });
    });
    // `limits` is Claude's own full list of what applies to the account. No "session" entry in it
    // means the account has no 5-hour limit at all (seen on verified accounts), not an unused one.
    if (!out.some(w => w.key === 'five_hour')) {
      out.push({ key: 'five_hour', label: '5-hour limit', usedPercent: null, resetsAt: null, none: true });
    }
  } else {
    out.push(...collectClaudeWindows(u));
    // Older reply shape: five_hour present but null means the window has not started yet.
    if ('five_hour' in u && !out.some(w => w.key === 'five_hour')) {
      out.push({ key: 'five_hour', label: '5-hour limit', usedPercent: 0, resetsAt: null });
    }
  }
  const order = w => (w.key === 'five_hour' ? 0 : w.key === 'seven_day' ? 1 : 2);
  return out.sort((a, b) => order(a) - order(b));
}

function nextMonthly(startIso) {
  const s = new Date(startIso);
  if (!startIso || isNaN(s)) return null;
  const now = new Date();
  for (let m = 0; m < 600; m++) {
    const y = s.getUTCFullYear(), mo = s.getUTCMonth() + m;
    const last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
    const d = new Date(Date.UTC(y, mo, Math.min(s.getUTCDate(), last), s.getUTCHours(), s.getUTCMinutes()));
    if (d > now) return d.toISOString();
  }
  return null;
}

// Every { utilization, resets_at } block in the reply is one limit, however deeply it sits
// (Claude adds per-model limits such as Fable over time). Paid extra-usage credits are skipped:
// these accounts do not buy them.
function collectClaudeWindows(obj, trail = []) {
  const out = [];
  for (const [k, v] of Object.entries(obj || {})) {
    if (!v || typeof v !== 'object') continue;
    const path = [...trail, k];
    if (/extra/i.test(path.join('_'))) continue;
    if ('utilization' in v) {
      const named = v.display_name || v.name || v.model || v.label;
      out.push({ key: path.join('.'), label: claudeLabel(path, named), usedPercent: num(v.utilization), resetsAt: toIso(v.resets_at ?? v.reset_at) });
    } else {
      out.push(...collectClaudeWindows(v, path));
    }
  }
  return out;
}

function claudeLabel(path, named) {
  const k = path.join('_').toLowerCase();
  if (CLAUDE_WINDOW_LABELS[k]) return CLAUDE_WINDOW_LABELS[k];
  for (const model of ['fable', 'opus', 'sonnet', 'haiku']) {
    if (k.includes(model) || String(named || '').toLowerCase().includes(model)) return model[0].toUpperCase() + model.slice(1);
  }
  if (named && typeof named === 'string') return named;
  return prettify(path[path.length - 1]);
}

// A renewal / billing-period-end date anywhere in a reply, if there is one.
function findRenewal(obj, pattern = /(renew|period_end|next_billing|billing_date|active_until|subscription_end|ends_at)/i) {
  let hit = null;
  (function walk(o) {
    if (!o || typeof o !== 'object' || hit) return;
    for (const [k, v] of Object.entries(o)) {
      if (hit) return;
      if (pattern.test(k) && !/trial/i.test(k) && (typeof v === 'string' || typeof v === 'number')) {
        const at = toIso(v);
        if (at) { hit = { key: k, at }; return; }
      } else if (v && typeof v === 'object') walk(v);
    }
  })(obj);
  return hit;
}

// ---------- ChatGPT / Codex ----------

function codexWindowLabel(w, fallback) {
  const s = num(w?.limit_window_seconds);
  if (s === 18000) return '5-hour limit';
  if (s === 604800) return 'Weekly limit';
  if (s) {
    if (s % 86400 === 0) return `${s / 86400}-day limit`;
    if (s % 3600 === 0) return `${s / 3600}-hour limit`;
  }
  return fallback;
}

function codexWindow(w, fallback, key) {
  if (!w || typeof w !== 'object') return null;
  let resetsAt = toIso(w.reset_at ?? w.resets_at);
  if (!resetsAt && num(w.reset_after_seconds) !== null) resetsAt = new Date(Date.now() + num(w.reset_after_seconds) * 1000).toISOString();
  return { key, label: codexWindowLabel(w, fallback), usedPercent: num(w.used_percent), resetsAt };
}

async function refreshCodex(auth, authPath) {
  const t = auth.tokens;
  if (!t?.refresh_token) throw new UserError('Signed out. Sign in again.', 'login');
  const r = await fetchJson(CODEX_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: CODEX_CLIENT_ID, grant_type: 'refresh_token', refresh_token: t.refresh_token, scope: 'openid profile email' }),
  });
  if (r.status !== 200 || !r.body?.access_token) throw new UserError(`Sign-in expired (refresh ${r.status}). Sign in again.`, 'login');
  t.access_token = r.body.access_token;
  if (r.body.refresh_token) t.refresh_token = r.body.refresh_token;
  if (r.body.id_token) t.id_token = r.body.id_token;
  auth.last_refresh = new Date().toISOString();
  await writeJsonAtomic(authPath, auth);
  return t;
}

async function codexUsage(acc) {
  const authPath = path.join(acc.dir, 'auth.json');
  let auth;
  try { auth = await readJson(authPath); } catch { throw new UserError('Not signed in yet.', 'login'); }
  let t = auth.tokens;
  if (!t?.access_token) {
    throw auth.OPENAI_API_KEY
      ? new UserError('This sign-in is an API key, not a ChatGPT plan. No plan limits to show.')
      : new UserError('Not signed in yet.', 'login');
  }

  const exp = jwtPayload(t.access_token).exp;
  if (!acc.readOnly && exp && exp * 1000 < Date.now() + 60_000) t = await refreshCodex(auth, authPath);

  const call = tok => fetchJson('https://chatgpt.com/backend-api/wham/usage', {
    headers: {
      Authorization: 'Bearer ' + tok.access_token,
      'ChatGPT-Account-Id': tok.account_id || '',
      'User-Agent': 'codex_cli_rs',
      originator: 'codex_cli_rs',
    },
  });
  let r = await call(t);
  if (r.status === 401 && !acc.readOnly) { t = await refreshCodex(auth, authPath); r = await call(t); }
  if (r.status === 401 || r.status === 403) {
    throw acc.readOnly
      ? new UserError('Sign-in expired. Open the Codex app once, then Refresh.')
      : new UserError('Sign-in expired. Sign in again.', 'login');
  }
  if (r.status !== 200) throw serviceError('ChatGPT', r);

  const u = r.body || {};
  const windows = [];
  const rl = u.rate_limit || {};
  const p = codexWindow(rl.primary_window, 'Short limit', 'primary');
  const s = codexWindow(rl.secondary_window, 'Long limit', 'secondary');
  if (p) windows.push(p);
  if (s) windows.push(s);
  for (const [k, v] of Object.entries(u)) {
    if (k === 'rate_limit' || !v || typeof v !== 'object') continue;
    if (v.primary_window || v.secondary_window) {
      const name = prettify(k.replace(/_?rate_limit$/, '')) || prettify(k);
      const a = codexWindow(v.primary_window, 'Short limit', k + '.primary');
      const b = codexWindow(v.secondary_window, 'Long limit', k + '.secondary');
      if (a) windows.push({ ...a, label: `${name}: ${a.label}` });
      if (b) windows.push({ ...b, label: `${name}: ${b.label}` });
    }
  }

  const idp = jwtPayload(t.id_token || '');
  const authClaims = idp['https://api.openai.com/auth'] || {};

  // Renewal date: the sign-in carries a paid-through date, but it is only as fresh as the
  // sign-in (it was weeks old on the Codex app), so ask ChatGPT's account check first.
  let acct = codexAcctCache.get(acc.id);
  if (!acct || Date.now() - acct.at > 6 * 3600_000) {
    acct = { at: Date.now(), renewal: null };
    try {
      const c = await fetchJson('https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27', {
        headers: { Authorization: 'Bearer ' + t.access_token, 'ChatGPT-Account-Id': t.account_id || '', 'User-Agent': 'codex_cli_rs', originator: 'codex_cli_rs' },
      });
      if (c.status === 200) {
        const entry = c.body?.accounts?.[t.account_id] || c.body?.accounts?.default || c.body;
        const ent = entry?.entitlement || {};
        // A cancelled plan has cancels_at (and no renewal): show when it ends instead.
        const cancels = toIso(ent.cancels_at);
        const renews = toIso(ent.renews_at);
        if (cancels) acct.renewal = { at: cancels, ends: true };
        else if (renews) acct.renewal = { at: renews };
        else if (toIso(ent.expires_at)) acct.renewal = { at: toIso(ent.expires_at), ends: entry?.last_active_subscription?.will_renew === false };
      }
    } catch { /* no renewal date this time; the sign-in's own date is the fallback below */ }
    codexAcctCache.set(acc.id, acct);
  }
  const tokenUntil = toIso(authClaims.chatgpt_subscription_active_until);
  const renewsAt = acct.renewal?.at || (tokenUntil && new Date(tokenUntil) > Date.now() ? tokenUntil : null);

  return {
    plan: u.plan_type || authClaims.chatgpt_plan_type || null,
    email: idp.email || u.email || null,
    renewsAt,
    planEnds: !!acct.renewal?.ends,
    windows,
    resetCounts: findResetCounts(u),
  };
}

// ---------- usage, cached ----------

const usageCache = new Map(); // id -> { at, data }
const profileCache = new Map(); // id -> { email, plan, status, renewal } (Claude)
const codexAcctCache = new Map(); // id -> { at, renewal } (ChatGPT)
const inFlight = new Map(); // id -> promise of a fetch that is running right now

const FETCHERS = { claude: claudeUsage, codex: codexUsage };

// What the card shows when a service answers with something other than "ok". The reply itself
// goes to this window's log only, never to the page.
function serviceError(label, r) {
  console.error(`[${label}] usage server said ${r.status}:`, JSON.stringify(r.body).slice(0, 300));
  const e = new UserError(
    r.status === 429 ? `${label} is limiting how often usage can be checked. Trying again in a few minutes.`
      : r.status >= 500 ? `${label} is having trouble right now (${r.status}).`
        : `${label} usage server said ${r.status}.`);
  e.passing = r.status === 429 || r.status >= 500; // likely fine again soon
  return e;
}

function usageFor(acc, force) {
  const hit = usageCache.get(acc.id);
  // After a passing failure, wait 5 minutes before asking again unless Refresh is clicked.
  if (!force && hit && Date.now() - hit.at < (hit.backOff ? 5 * CACHE_MS : CACHE_MS)) return Promise.resolve(hit.data);
  // Two page loads at the same moment share one fetch. Without this, both could try to renew the
  // same sign-in, and the slower one would be told the sign-in is no longer valid.
  if (inFlight.has(acc.id)) return inFlight.get(acc.id);
  const p = fetchUsage(acc).finally(() => inFlight.delete(acc.id));
  inFlight.set(acc.id, p);
  return p;
}

async function fetchUsage(acc) {
  const base = { id: acc.id, kind: acc.kind, name: acc.name, readOnly: acc.readOnly };
  let data, backOff = false;
  try {
    acc._profile = profileCache.has(acc.id) ? profileCache.get(acc.id) : undefined;
    const u = await FETCHERS[acc.kind](acc);
    data = { ...base, ...u, fetchedAt: new Date().toISOString() };
  } catch (e) {
    let message = e.message, passing = !!e.passing;
    if (!(e instanceof UserError)) {
      console.error(`[${acc.name}]`, e);
      passing = e.name === 'TimeoutError' || e.name === 'AbortError' || e.message === 'fetch failed';
      message = passing ? 'Could not reach the service. Check your internet connection.' : 'Something went wrong reading this account. Details are in the dashboard window.';
    }
    backOff = passing;
    // A passing failure keeps the last good numbers on the card (up to 6 hours old) with a note,
    // instead of blanking it.
    const last = usageCache.get(acc.id)?.data;
    data = passing && last && !last.error && Date.now() - new Date(last.fetchedAt) < 6 * 3600_000
      ? { ...last, ...base, stale: message }
      : { ...base, error: message, action: e.action || null, fetchedAt: new Date().toISOString() };
  }
  usageCache.set(acc.id, { at: Date.now(), data, backOff });
  return data;
}

// ---------- notes and manual reset tallies (./data, this PC only) ----------

const META_FILE = path.join(DATA_DIR, 'meta.json');
// id -> { note, resets, resetsAt }. No prototype, so an id like "constructor" is just a key.
const meta = Object.create(null);
if (!DEMO) { try { Object.assign(meta, JSON.parse(fs.readFileSync(META_FILE, 'utf8'))); } catch { /* none saved yet */ } }
let metaTimer = null;

function saveMetaSoon() {
  if (DEMO || metaTimer) return;
  metaTimer = setTimeout(async () => {
    metaTimer = null;
    try { await fsp.mkdir(DATA_DIR, { recursive: true }); await writeJsonAtomic(META_FILE, meta); }
    catch (e) { console.error('Could not save meta.json', e.message); }
  }, 1000);
}

const metaView = m => ({ note: m?.note || '', manualResets: m?.resets || 0, manualResetsAt: m?.resetsAt || null });

// What the page gets: the numbers plus the user's own notes. Raw service replies stay on the server.
function withExtras(r) {
  return { ...r, ...metaView(meta[r.id]) };
}

function updateMeta(id, body) {
  if (!meta[id] && Object.keys(meta).length >= 500) throw new UserError('Too many saved notes.');
  const m = meta[id] || (meta[id] = {});
  if (typeof body.note === 'string') m.note = body.note.replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 200);
  if (body.resets === 'add' || body.resets === 'remove') {
    m.resets = Math.max(0, Math.min(99, (m.resets || 0) + (body.resets === 'add' ? 1 : -1)));
    m.resetsAt = new Date().toISOString();
  }
  saveMetaSoon();
  return metaView(m);
}

// A "this PC" app card and an added account can be the same sign-in (same email, same service).
// Show it once: keep the added one (it has the user's name and keeps itself fresh), hide the app card.
function dropAppDuplicates(results) {
  const key = r => (r.email ? `${r.kind}:${String(r.email).toLowerCase()}` : null);
  const added = new Set(results.filter(r => !r.readOnly && !r.error).map(key).filter(Boolean));
  return results.filter(r => !(r.readOnly && added.has(key(r))));
}

// ---------- adding accounts / sign-in windows ----------

function safeName(s) { return String(s || '').replace(/[^\w .@'-]/g, '').trim().slice(0, 40); }

async function openLoginWindow(acc) {
  const accRoot = path.dirname(acc.dir);
  await fsp.mkdir(acc.dir, { recursive: true });
  const name = safeName(acc.name) || 'account';
  let script;
  if (acc.kind === 'claude') {
    script = [
      '@echo off',
      `title Sign in - ${name}`,
      `set "CLAUDE_CONFIG_DIR=${acc.dir}"`,
      `cd /d "${acc.dir}"`,
      'echo.',
      `echo  Signing in the Claude account for "${name}".`,
      'echo  1. Pick "Claude account with subscription" and sign in in the browser.',
      'echo  2. Once you see the Claude Code prompt, type /exit and press Enter.',
      'echo  3. Back on the dashboard, click Refresh.',
      'echo.',
      'claude',
      'echo.',
      'echo  Done. You can close this window.',
      'pause',
    ].join('\r\n');
  } else {
    // Keep this account's sign-in in a plain file in its own folder (not the system keyring),
    // so the dashboard can read it and it never collides with the Codex app's own sign-in.
    const cfg = path.join(acc.dir, 'config.toml');
    if (!fs.existsSync(cfg)) await fsp.writeFile(cfg, 'cli_auth_credentials_store = "file"\r\n');
    script = [
      '@echo off',
      `title Sign in - ${name}`,
      `set "CODEX_HOME=${acc.dir}"`,
      'echo.',
      `echo  Signing in the ChatGPT account for "${name}".`,
      'echo  Sign in in the browser that opens. This window says when it is done.',
      'echo  Then click Refresh on the dashboard.',
      'echo.',
      'codex login',
      'echo.',
      'echo  Done. You can close this window.',
      'pause',
    ].join('\r\n');
  }
  // No sign-in window outside Windows: the page shows the command to run instead.
  if (process.platform !== 'win32') {
    return { manual: `Run this in a terminal: ${acc.kind === 'claude' ? `CLAUDE_CONFIG_DIR="${acc.dir}" claude` : `CODEX_HOME="${acc.dir}" codex login`}` };
  }
  const cmdPath = path.join(accRoot, 'sign-in.cmd');
  await fsp.writeFile(cmdPath, script);
  spawn('cmd.exe', ['/c', 'start', '""', `"${cmdPath}"`], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' }).unref();
  return { opened: true };
}

async function createAccount(kind, name) {
  if (!Object.hasOwn(FETCHERS, kind)) throw new UserError('Unknown account type.');
  const clean = safeName(name);
  if (!clean) throw new UserError('Give the account a name.');
  const id = (clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'acct') + '-' + crypto.randomBytes(3).toString('hex');
  const root = path.join(ACCOUNTS_DIR, id);
  await fsp.mkdir(path.join(root, 'home'), { recursive: true });
  await writeJsonAtomic(path.join(root, 'account.json'), { kind, name: clean, createdAt: new Date().toISOString() });
  const acc = { id, kind, name: clean, dir: path.join(root, 'home'), readOnly: false };
  const how = await openLoginWindow(acc);
  return { id, ...how };
}

async function renameAccount(id, name) {
  const clean = safeName(name);
  if (!clean) throw new UserError('Give the account a name.');
  const p = path.join(ACCOUNTS_DIR, id, 'account.json');
  const meta = await readJson(p);
  meta.name = clean;
  await writeJsonAtomic(p, meta);
  usageCache.delete(id);
}

async function removeAccount(id) {
  // Only the dashboard's own copy. Never touches the apps' sign-ins.
  await fsp.rm(path.join(ACCOUNTS_DIR, id), { recursive: true, force: true });
  usageCache.delete(id);
  profileCache.delete(id);
  codexAcctCache.delete(id);
  delete meta[id]; saveMetaSoon();
}

// ---------- demo data (node server.mjs --demo) ----------

function demoAccounts() {
  const h = 3600_000, now = Date.now();
  const at = ms => new Date(now + ms).toISOString();
  const fetchedAt = new Date().toISOString();
  return [
    { id: 'd1', kind: 'claude', name: 'Claude app (this PC)', readOnly: true, plan: 'max', email: 'main@example.com',
      windows: [
        { key: 'five_hour', label: '5-hour limit', usedPercent: 64, resetsAt: at(2.2 * h) },
        { key: 'seven_day', label: 'Weekly limit (all models)', usedPercent: 41, resetsAt: at(3.4 * 24 * h) },
        { key: 'seven_day_fable', label: 'Fable', usedPercent: 0, resetsAt: at(3.4 * 24 * h) },
      ], renewsAt: at(12 * 24 * h), fetchedAt },
    { id: 'd2', kind: 'claude', name: 'Work Claude', readOnly: false, plan: 'pro', email: 'work@example.com',
      windows: [
        { key: 'five_hour', label: '5-hour limit', usedPercent: 100, resetsAt: at(0.4 * h) },
        { key: 'seven_day', label: 'Weekly limit (all models)', usedPercent: 97, resetsAt: at(0.9 * 24 * h) },
      ], fetchedAt },
    { id: 'd3', kind: 'claude', name: 'Side Claude', readOnly: false, plan: 'pro', email: 'side@example.com',
      windows: [
        { key: 'five_hour', label: '5-hour limit', usedPercent: 8, resetsAt: at(4.6 * h) },
        { key: 'seven_day', label: 'Weekly limit (all models)', usedPercent: 99, resetsAt: at(2.1 * 24 * h) },
      ], fetchedAt },
    { id: 'd4', kind: 'codex', name: 'Codex app (this PC)', readOnly: true, plan: 'pro', email: 'main@example.com',
      windows: [
        { key: 'primary', label: '5-hour limit', usedPercent: 12, resetsAt: at(4.1 * h) },
        { key: 'secondary', label: 'Weekly limit', usedPercent: 55, resetsAt: at(5 * 24 * h) },
      ], resetCounts: [{ label: 'Resets', value: 2 }], renewsAt: at(20 * 24 * h), fetchedAt },
    { id: 'd5', kind: 'codex', name: 'Work ChatGPT', readOnly: false, plan: 'plus', email: 'work@example.com',
      windows: [
        { key: 'primary', label: '5-hour limit', usedPercent: 71, resetsAt: at(1.3 * h) },
        { key: 'secondary', label: 'Weekly limit', usedPercent: 30, resetsAt: at(6.2 * 24 * h) },
      ], resetCounts: [{ label: 'Resets', value: 0 }], fetchedAt },
    { id: 'd6', kind: 'codex', name: 'Side ChatGPT', readOnly: false, error: 'Sign-in expired. Sign in again.', action: 'login', fetchedAt },
  ];
}

// ---------- HTTP ----------

// The page may only talk to this server and load its one typeface. Nothing may put it in a frame.
const PAGE_RULES = [
  "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline' https://fonts.googleapis.com",
  'font-src https://fonts.gstatic.com', "connect-src 'self'", "img-src 'self' data:", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
].join('; ');

function send(res, status, body, type = 'application/json') {
  const headers = { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' };
  if (type !== 'application/json') headers['Content-Security-Policy'] = PAGE_RULES;
  res.writeHead(status, headers);
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

async function readBody(req) {
  let s = '';
  for await (const chunk of req) { s += chunk; if (s.length > 10_000) throw new UserError('Too big.'); }
  try { return JSON.parse(s || '{}'); } catch { return {}; }
}

const server = http.createServer(async (req, res) => {
  try {
    // Only answer pages served from this PC (blocks other websites poking at it).
    const host = (req.headers.host || '').split(':')[0];
    if (!['localhost', '127.0.0.1'].includes(host)) return send(res, 403, { error: 'forbidden' });
    // Browsers say where a request comes from. Another website asking is refused, so it cannot
    // make the dashboard hammer the services with refreshes.
    if (req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, { error: 'forbidden' });
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return send(res, 200, await fsp.readFile(path.join(ROOT, 'index.html'), 'utf8'), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/api/usage') {
      if (DEMO) return send(res, 200, { demo: true, accounts: demoAccounts().map(withExtras) });
      const force = url.searchParams.get('force') === '1';
      const accounts = await allAccounts();
      const results = await Promise.all(accounts.map(a => usageFor(a, force)));
      return send(res, 200, { demo: false, accounts: dropAppDuplicates(results).map(withExtras) });
    }

    // Writes need our own header, which a page from another site cannot send without asking first.
    if (req.method !== 'GET' && req.headers['x-dashboard'] !== '1') return send(res, 403, { error: 'forbidden' });
    // Notes and manual reset tallies. Work for every card, including the "this PC" ones.
    const mm = url.pathname.match(/^\/api\/meta\/([a-z0-9-]{1,80})$/);
    if (mm && req.method === 'POST') return send(res, 200, updateMeta(mm[1], await readBody(req)));

    if (DEMO && req.method !== 'GET') return send(res, 400, { error: 'Demo mode. Start without --demo to add accounts.' });

    if (req.method === 'POST' && url.pathname === '/api/accounts') {
      const b = await readBody(req);
      return send(res, 200, await createAccount(b.kind, b.name));
    }
    const m = url.pathname.match(/^\/api\/accounts\/([a-z0-9-]+)(\/login)?$/);
    if (m && !m[1].startsWith('app-')) {
      const id = m[1];
      const accRoot = path.join(ACCOUNTS_DIR, id);
      if (!fs.existsSync(path.join(accRoot, 'account.json'))) return send(res, 404, { error: 'No such account.' });
      if (req.method === 'POST' && m[2]) {
        const meta = await readJson(path.join(accRoot, 'account.json'));
        if (!Object.hasOwn(FETCHERS, meta.kind)) return send(res, 400, { error: 'This kind of account has no sign-in.' });
        usageCache.delete(id);
        return send(res, 200, await openLoginWindow({ id, kind: meta.kind, name: meta.name, dir: path.join(accRoot, 'home') }));
      }
      if (req.method === 'PATCH' && !m[2]) { await renameAccount(id, (await readBody(req)).name); return send(res, 200, { ok: true }); }
      if (req.method === 'DELETE' && !m[2]) { await removeAccount(id); return send(res, 200, { ok: true }); }
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    if (e instanceof UserError) return send(res, 400, { error: e.message });
    console.error(e);
    return send(res, 500, { error: 'Something went wrong. Details are in the dashboard window.' });
  }
});

server.on('error', e => {
  if (e.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use. The dashboard may already be running: open http://localhost:${PORT}\nOr pick another port by setting PORT.`);
  else console.error(e);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`AI Usage Dashboard${DEMO ? ' (DEMO data)' : ''}: http://localhost:${PORT}`);
  console.log('Leave this window open while you use the dashboard. Ctrl+C stops it.');
});
