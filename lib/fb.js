'use strict';
/**
 * Meta (Facebook) client — server side.
 * Ports the flow of the JAMAIKA extension: product picker -> image upload ->
 * validate -> create -> confirm, using the user's own logged-in session.
 */
const crypto = require('crypto');
const { fetch, FormData, ProxyAgent } = require('undici');

const FB_BASE = (process.env.FB_BASE || 'https://business.facebook.com').replace(/\/$/, '');
const ADSMANAGER_BASE = (process.env.FB_ADSMANAGER_BASE || 'https://adsmanager.facebook.com').replace(/\/$/, '');
const GRAPH_BASE = (process.env.FB_GRAPH_BASE || 'https://graph.facebook.com').replace(/\/$/, '');
const GRAPH_VERSION = process.env.FB_GRAPH_VERSION || 'v25.0';
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const DEFAULT_DOC_IDS = {
  upload: '9778970048838259',
  productPicker: '27207154105626543',
  validate: '27037101609252255',
  create: '9955578997835249',
  confirm: '28252858670975901',
};

function docIds() {
  let override = {};
  try { override = JSON.parse(process.env.DOC_IDS || '{}'); } catch (_) { /* ignore bad JSON */ }
  return { ...DEFAULT_DOC_IDS, ...override };
}

// ─── Proxy ──────────────────────────────────────────────────────────────────
const PROXY_ERROR = 'PROXY_URL غير صالح — الصيغة: http://user:pass@host:port أو host:port:user:pass (SOCKS غير مدعوم)';

/** PROXY_URL in any of the forms providers hand out -> URL. Errors never echo it (it holds a password). */
function parseProxy(input) {
  let s = String(input || '').trim();
  if (!s) return null;
  if (!s.includes('://')) {
    const m = s.match(/^([^:@/]+):(\d+):([^:]+):(.+)$/); // host:port:user:pass
    if (m) s = `http://${encodeURIComponent(m[3])}:${encodeURIComponent(m[4])}@${m[1]}:${m[2]}`;
    else if (/:\d+$/.test(s)) s = `http://${s}`;
    else throw new Error(PROXY_ERROR);
  }
  let url;
  try { url = new URL(s); } catch (_) { throw new Error(PROXY_ERROR); }
  if (!/^https?:$/.test(url.protocol) || !url.hostname) throw new Error(PROXY_ERROR);
  return url;
}

/** A bad PROXY_URL keeps the server up but blocks connecting: never fall back to the server's own IP. */
function loadProxy(input) {
  try {
    const url = parseProxy(input);
    if (!url) return { dispatcher: undefined, host: null, error: null };
    const host = `${url.hostname}:${url.port || (url.protocol === 'https:' ? 443 : 80)}`;
    return { dispatcher: new ProxyAgent(url.href), host, error: null };
  } catch (_) {
    return { dispatcher: undefined, host: null, error: PROXY_ERROR };
  }
}

const proxy = loadProxy(process.env.PROXY_URL);
const { dispatcher } = proxy;

/** Short reason for a failed request, saying so when it went through the proxy. */
function netError(e) {
  // undici reports a refused tunnel (e.g. 407) as an aborted request; its message has the status.
  const reason = e.cause?.code === 'UND_ERR_ABORTED' ? e.cause.message : e.cause?.code || e.message;
  if (!dispatcher) return reason;
  return /\(407\)/.test(reason) ? 'البروكسي رفض اليوزر أو الباسورد (407)' : `${reason} (عبر البروكسي)`;
}

class FbError extends Error {
  constructor(message, hint) {
    super(message);
    this.name = 'FbError';
    this.hint = hint || null;
  }
}

function hintFor(msg) {
  if (/persisted|doc_id|query.*not found/i.test(msg || '')) {
    return 'غالباً ميتا غيّرت الـ doc_id — حدّثه من متغير DOC_IDS (شوف README).';
  }
  return null;
}

// ─── Helpers ────────────────────────────────────────────────────────────────
const sleep = ms => new Promise(r => setTimeout(r, ms));

function parseCookies(input) {
  const s = String(input || '').trim();
  if (!s) throw new FbError('الصق الكوكيز أولاً');
  if (/[\r\n]/.test(s) && !s.startsWith('[')) throw new FbError('الكوكيز لازم تكون سطر واحد (name=value; name=value)');
  let pairs;
  if (s.startsWith('[')) {
    let arr;
    try { arr = JSON.parse(s); } catch (_) { throw new FbError('صيغة JSON للكوكيز غير صحيحة'); }
    pairs = arr.filter(c => c && c.name).map(c => [String(c.name), String(c.value ?? '')]);
  } else {
    pairs = s.split(/;\s*/).map(p => {
      const i = p.indexOf('=');
      return i > 0 ? [p.slice(0, i).trim(), p.slice(i + 1).trim()] : null;
    }).filter(Boolean);
  }
  const map = new Map(pairs);
  if (!map.get('c_user') || !map.get('xs')) throw new FbError('الكوكيز لازم تحتوي على c_user و xs على الأقل');
  const header = pairs.map(([k, v]) => `${k}=${v}`).join('; ');
  if (/[\r\n\0]/.test(header)) throw new FbError('الكوكيز فيها رموز غير مسموحة');
  return { header, uid: map.get('c_user') };
}

function firstMatch(text, regexes) {
  for (const re of regexes) {
    const m = text.match(re);
    if (m) {
      try { return JSON.parse(`"${m[1]}"`); } catch (_) { return m[1]; }
    }
  }
  return null;
}

/** Same extraction as the extension's background.js (GET_GRAPH_DATA), plus a generic EAA fallback. */
function extractToken(html) {
  const m1 = html.match(/window\.adAccountTokens\s*=\s*(\{[^;]+?\});/);
  if (m1) {
    try { const v = Object.values(JSON.parse(m1[1]))[0]; if (typeof v === 'string' && v) return v; } catch (_) { /* fall through */ }
    const inner = m1[1].match(/EAA\w{20,}/);
    if (inner) return inner[0];
  }
  const m2 = html.match(/(EAAB\w{20,})/);
  if (m2) return m2[1];
  const m3 = html.match(/(EAA[A-Za-z0-9]{20,})/);
  return m3 ? m3[1] : null;
}

/** Ads Manager can redirect with a script (window.location.replace("…")) instead of a 30x. */
function scriptRedirect(html, baseUrl) {
  const m = html.match(/location\.replace\(\s*("(?:[^"\\]|\\.)*")\s*\)/);
  if (!m) return null;
  try { return new URL(JSON.parse(m[1]), baseUrl); } catch (_) { return null; }
}

function parseGql(raw) {
  const text = String(raw).replace(/^for\s*\(;;\);/, '').trim();
  if (!text) return null;
  if (text.startsWith('<')) return { __html: true };
  let result = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') {
        if (!result) result = obj;
        else {
          if (obj.data) result.data = Object.assign(result.data || {}, obj.data);
          if (obj.errors) result.errors = (result.errors || []).concat(obj.errors);
        }
      }
    } catch (_) { /* skip non-JSON lines */ }
  }
  return result;
}

function fbErrorMessage(parsed) {
  if (parsed.error) {
    return parsed.errorDescription || parsed.errorSummary || `خطأ من ميتا (code ${parsed.error})`;
  }
  if (parsed.errors?.length) {
    const e = parsed.errors[0];
    return e.message || e.summary || JSON.stringify(e).slice(0, 200);
  }
  return null;
}

// Minimal PNG/JPEG header reader (no dependency).
function imageSize(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), mime: 'image/png' };
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m === 0xff) { i++; continue; }
      if ((m >= 0xd0 && m <= 0xd9) || m === 0x01) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7), mime: 'image/jpeg' };
      }
      i += 2 + len;
    }
  }
  return null;
}

// ─── Client ─────────────────────────────────────────────────────────────────
class FbClient {
  constructor({ cookieInput, userAgent }) {
    if (proxy.error) throw new FbError(proxy.error);
    const { header, uid } = parseCookies(cookieInput);
    this.cookie = header;
    this.uid = uid;
    this.ua = (userAgent || '').trim() || DEFAULT_UA;
    if (/[\r\n]/.test(this.ua)) throw new FbError('User-Agent غير صالح');
    this.dtsg = '';
    this.lsd = '';
    this.jazoest = '';
    this.tokensAt = 0;
    this.token = null;
    this.tokenAt = 0;
    this.bootToken = null;
    this.tokenSource = '';
    this.accounts = new Map(); // ad account id -> currency + minimum budget
    this.connectedAt = Date.now();
  }

  headers(extra = {}) {
    return {
      'user-agent': this.ua,
      'accept-language': 'ar,en-US;q=0.9,en;q=0.8',
      cookie: this.cookie,
      ...extra,
    };
  }

  trustedHost(u) {
    const base = new URL(FB_BASE);
    return u.host === base.host || /(^|\.)facebook\.com$/i.test(u.hostname);
  }

  /** Load fb_dtsg / lsd from a page opened with the user's cookies. */
  async bootstrap(act) {
    const start = act
      ? `${FB_BASE}/adsmanager/manage/campaigns?act=${encodeURIComponent(act)}`
      : `${FB_BASE}/latest/home`;
    let url = start;
    let html = '';
    for (let hop = 0; hop < 4; hop++) {
      let res;
      try {
        res = await fetch(url, {
          headers: this.headers({
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'sec-fetch-dest': 'document',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-site': 'none',
            'upgrade-insecure-requests': '1',
          }),
          redirect: 'manual',
          dispatcher,
          signal: AbortSignal.timeout(45000),
        });
      } catch (e) {
        throw new FbError('تعذر الوصول لميتا: ' + netError(e));
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        try { await res.body?.cancel(); } catch (_) { /* ignore */ }
        if (!loc) break;
        const next = new URL(loc, url);
        if (/login|checkpoint|recover|confirmemail/i.test(next.pathname)) {
          throw new FbError('الجلسة غير صالحة: ميتا حولتك لتسجيل الدخول/checkpoint. جدد الكوكيز أو أكّد الحساب من المتصفح.');
        }
        if (!this.trustedHost(next)) throw new FbError('تحويل غير متوقع لدومين خارجي');
        url = next.href;
        continue;
      }
      html = await res.text();
      break;
    }

    const dtsg = firstMatch(html, [
      /"DTSGInitialData",\[\],\{"token":"([^"]+)"/,
      /"DTSGInitData",\[\],\{"token":"([^"]+)"/,
      /name="fb_dtsg" value="([^"]+)"/,
      /"fb_dtsg":"([^"]+)"/,
    ]);
    if (!dtsg) {
      throw new FbError('تعذر قراءة fb_dtsg — الكوكيز منتهية، أو الحساب عليه checkpoint، أو ميتا غيرت شكل الصفحة.');
    }
    const pageUid = firstMatch(html, [/"USER_ID":"(\d+)"/, /"ACCOUNT_ID":"(\d+)"/]);
    if (pageUid && pageUid !== '0' && pageUid !== this.uid) {
      throw new FbError('الكوكيز مش بتطابق حساب واحد (c_user مختلف عن الجلسة الفعلية)');
    }
    this.bootToken = extractToken(html);
    this.dtsg = dtsg;
    this.lsd = firstMatch(html, [/"LSD",\[\],\{"token":"([^"]+)"/, /name="lsd" value="([^"]+)"/]) || '';
    this.jazoest =
      firstMatch(html, [/name="jazoest" value="(\d+)"/]) ||
      '2' + Array.from(dtsg).reduce((s, c) => s + c.charCodeAt(0), 0);
    this.tokensAt = Date.now();
    return { uid: this.uid, hasLsd: !!this.lsd };
  }

  async ensureFresh(act, maxAgeMs = 15 * 60 * 1000) {
    if (!this.dtsg || Date.now() - this.tokensAt > maxAgeMs) await this.bootstrap(act);
  }

  baseParams(name, docId, variables) {
    return {
      av: this.uid,
      __user: this.uid,
      __a: '1',
      fb_dtsg: this.dtsg,
      ...(this.jazoest ? { jazoest: this.jazoest } : {}),
      ...(this.lsd ? { lsd: this.lsd } : {}),
      fb_api_caller_class: 'RelayModern',
      fb_api_req_friendly_name: name,
      server_timestamps: 'true',
      variables: JSON.stringify(variables),
      doc_id: docId,
    };
  }

  async post(name, body, referer) {
    let res;
    try {
      res = await fetch(`${FB_BASE}/api/graphql/`, {
        method: 'POST',
        headers: this.headers({
          origin: FB_BASE,
          referer,
          accept: '*/*',
          'sec-fetch-dest': 'empty',
          'sec-fetch-mode': 'cors',
          'sec-fetch-site': 'same-origin',
          'x-fb-friendly-name': name,
          ...(this.lsd ? { 'x-fb-lsd': this.lsd } : {}),
          ...(typeof body === 'string' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        }),
        body,
        redirect: 'manual',
        dispatcher,
        signal: AbortSignal.timeout(90000),
      });
    } catch (e) {
      throw new FbError('تعذر الاتصال بميتا: ' + netError(e));
    }
    if (res.status >= 300 && res.status < 400) {
      throw new FbError('الجلسة انتهت: ميتا حولت الطلب لتسجيل الدخول. اتصل من جديد بكوكيز حديثة.');
    }
    const raw = await res.text();
    const parsed = parseGql(raw);
    if (!parsed) throw new FbError(`رد غير مفهوم من ميتا (HTTP ${res.status})`);
    if (parsed.__html) throw new FbError('ميتا رجعت صفحة HTML بدل البيانات — الجلسة منتهية أو محتاجة تأكيد.');
    return parsed;
  }

  async gql(name, docId, variables, referer) {
    const body = new URLSearchParams(this.baseParams(name, docId, variables)).toString();
    return this.post(name, body, referer);
  }

  // ── Access token + assets (ad accounts / pages) ───────────────────────────
  /** GET an HTML page with the session cookies, following same-site redirects. */
  async fetchHtml(startUrl) {
    let url = startUrl;
    for (let hop = 0; hop < 5; hop++) {
      let res;
      try {
        res = await fetch(url, {
          headers: this.headers({
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'cache-control': 'no-cache',
            'sec-fetch-dest': 'document',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-site': 'none',
            'upgrade-insecure-requests': '1',
          }),
          redirect: 'manual',
          dispatcher,
          signal: AbortSignal.timeout(45000),
        });
      } catch (e) {
        throw new Error('تعذر الوصول: ' + netError(e));
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        try { await res.body?.cancel(); } catch (_) { /* ignore */ }
        if (!loc) throw new Error(`HTTP ${res.status} بدون location`);
        const next = new URL(loc, url);
        if (/login|checkpoint|recover|confirmemail/i.test(next.pathname)) {
          throw new Error(`اتحولت لـ ${next.pathname} (الجلسة منتهية أو checkpoint)`);
        }
        if (!this.trustedHost(next)) throw new Error('تحويل لدومين خارجي');
        url = next.href;
        continue;
      }
      return { status: res.status, url, html: await res.text() };
    }
    throw new Error('تحويلات كتير');
  }

  /** Same method as the extension: Ads Manager HTML -> window.adAccountTokens, then EAAB regex. */
  async getAccessToken(force = false) {
    if (!force && this.token && Date.now() - this.tokenAt < 30 * 60 * 1000) return this.token;
    const pages = [
      `${ADSMANAGER_BASE}/adsmanager/manage/campaigns`,
      `${FB_BASE}/adsmanager/manage/campaigns`,
    ];
    const tried = [];
    let token = null;
    let source = '';
    for (const url of pages) {
      const label = new URL(url).host + new URL(url).pathname;
      try {
        let r = await this.fetchHtml(url);
        token = extractToken(r.html);
        const next = token ? null : scriptRedirect(r.html, r.url);
        if (next && this.trustedHost(next)) {
          r = await this.fetchHtml(next.href);
          token = extractToken(r.html);
        }
        if (!token) tried.push(`${label} → HTTP ${r.status}، ${r.html.length} حرف، مفيش توكن في الصفحة`);
      } catch (e) {
        tried.push(`${label} → ${e.message}`);
      }
      if (token) { source = label; break; }
    }
    // The connect page's token can belong to another Meta app, so it is only the last resort.
    if (!token && this.bootToken) {
      console.warn('[assets] no Ads Manager token, using the connect page one:', tried.join(' | '));
      token = this.bootToken;
      source = 'connect page';
    }
    if (!token) {
      console.warn('[assets] token extraction failed:', tried.join(' | '));
      throw new FbError('تعذر استخراج Access Token — ' + tried.join(' | '));
    }
    this.token = token;
    this.tokenSource = source;
    this.tokenAt = Date.now();
    return token;
  }

  async graphUrl(pathAndQuery) {
    const token = await this.getAccessToken();
    const sep = pathAndQuery.includes('?') ? '&' : '?';
    return `${GRAPH_BASE}/${GRAPH_VERSION}/${pathAndQuery}${sep}access_token=${encodeURIComponent(token)}`;
  }

  /** One Graph API call -> its JSON body. */
  async graphRequest(url) {
    let res;
    try {
      res = await fetch(url, {
        // Sent as Ads Manager sends it: with the session cookies, to Facebook hosts only.
        headers: this.trustedHost(new URL(url))
          ? this.headers({ accept: 'application/json', origin: ADSMANAGER_BASE, referer: `${ADSMANAGER_BASE}/` })
          : { 'user-agent': this.ua, accept: 'application/json' },
        dispatcher,
        signal: AbortSignal.timeout(45000),
      });
    } catch (e) {
      throw new FbError('تعذر الاتصال بـ Graph API: ' + netError(e));
    }
    let j = null;
    try { j = await res.json(); } catch (_) { /* non-JSON */ }
    if (!j) throw new FbError(`رد غير مفهوم من Graph API (HTTP ${res.status})`);
    if (j.error) {
      const { message, type, code, error_subcode: subcode, fbtrace_id: trace } = j.error;
      if (code === 190) this.token = null; // expired/invalid token -> re-extract next time
      console.warn('[assets] Meta refused', new URL(url).pathname,
        JSON.stringify({ status: res.status, code, subcode, type, message, trace, tokenFrom: this.tokenSource }));
      throw new FbError((message || 'خطأ من Graph API') + (code ? ` (code ${code})` : ''));
    }
    return j;
  }

  /** A Graph API list, following its pages. */
  async graphGet(pathAndQuery) {
    const items = [];
    let url = await this.graphUrl(pathAndQuery);
    for (let pageNo = 0; pageNo < 10 && url; pageNo++) {
      const j = await this.graphRequest(url);
      items.push(...(j.data || []));
      const next = j.paging?.next;
      url = null;
      if (next) {
        const u = new URL(next);
        if (u.origin === new URL(GRAPH_BASE).origin) url = u.href;
      }
    }
    return items;
  }

  /** Active ad accounts (account_status = 1) + pages, using the same token. */
  async listAssets() {
    await this.getAccessToken();
    const [accs, pgs] = await Promise.all([
      withMinBudget(fields => this.graphGet(`me/adaccounts?fields=${fields}&limit=200`)),
      this.graphGet('me/accounts?fields=name,id&limit=200'),
    ]);
    const adAccounts = accs
      .filter(a => a.account_status === undefined || a.account_status === 1)
      .map(a => {
        const id = String(a.account_id || '').replace(/^act_/, '');
        const { currency, minBudget } = this.rememberAccount(id, a);
        return { id, name: a.name || 'Ad Account', currency, minBudget };
      })
      .filter(a => a.id);
    const pages = pgs.map(p => ({ id: String(p.id), name: p.name || String(p.id) }));
    return { adAccounts, pages, skippedAccounts: accs.length - adAccounts.length };
  }

  rememberAccount(id, { currency, min_daily_budget: rawMin }) {
    const code = String(currency || '').toUpperCase();
    const minDailyBudget = Number(rawMin) || 0; // in Meta's minor units
    const minBudget = minDailyBudget ? minDailyBudget / currencyOffset(code) : null;
    const info = { currency: code, minDailyBudget, minBudget };
    if (id && code) this.accounts.set(id, info);
    return info;
  }

  /** Currency and minimum daily budget of one ad account (also one typed by hand). */
  async accountInfo(act) {
    if (!this.accounts.has(act)) {
      const node = await withMinBudget(async fields => this.graphRequest(await this.graphUrl(`act_${act}?fields=${fields}`)));
      if (!this.rememberAccount(act, node).currency) throw new FbError('ميتا ما رجعتش عملة الحساب');
    }
    return this.accounts.get(act);
  }

  // ── Steps ─────────────────────────────────────────────────────────────────
  async uploadImage({ buffer, filename, mime, w, h, act }, referer) {
    const p = this.baseParams('LWICometAdAccountUploadImageMutation', docIds().upload, {
      input: {
        ad_account_id: act,
        hide_in_ad_image_library: false,
        actor_id: this.uid,
        client_mutation_id: '1',
      },
      imageWidth: w || 1200,
      imageHeight: h || 628,
    });
    const fd = new FormData();
    for (const [k, v] of Object.entries(p)) fd.append(k, v);
    fd.append('file', new Blob([buffer], { type: mime }), filename);
    const parsed = await this.post('LWICometAdAccountUploadImageMutation', fd, referer);
    const msg = fbErrorMessage(parsed);
    const hash = parsed?.data?.ad_account_upload_image?.image?.image_hash || null;
    if (!hash && msg) throw new FbError(msg, hintFor(msg));
    return hash;
  }

  async fetchTargetId(page, goalProduct, referer) {
    const parsed = await this.gql('LWIBizWebProductPickerViewQuery', docIds().productPicker, {
      caller: 'PRODUCT_PICKER_VIEW',
      draftCount: 10,
      excluded_products: null,
      filtered_products: [
        'BOOSTED_AUTOMATED_ADS', 'BOOSTED_AUTOMOTIVE_INVENTORY', 'BOOSTED_CATALOG_SALES',
        'BOOSTED_CONSOLIDATED_PRODUCT', 'BOOSTED_CTA', 'BOOSTED_EVENT', 'BOOSTED_INSTAGRAM_MEDIA',
        'BOOSTED_INTEGRATED_BUSINESS', 'BOOSTED_LEAD_GEN', 'BOOSTED_LOCAL_AWARENESS', 'BOOSTED_PAGELIKE',
        'BOOSTED_POST', 'BOOSTED_PURCHASE', 'BOOSTED_WEBSITE', 'BOOSTED_POST_AB_TEST', 'BOOSTED_CALL_NOW',
        'BOOSTED_FB_STORY', 'BOOSTED_IG_STORY',
      ],
      lwiAssetID: { id: page },
      pageID: page,
      scale: 2,
      shouldSkipFetchingCreativeSpec: true,
    }, referer);
    const products = parsed?.data?.lwi?.eligible_product_data?.product_data || [];
    return products.find(p => p.product === goalProduct)?.target_id || null;
  }

  async validate(input, referer) {
    const parsed = await this.gql('LWICometValidationNoticesProviderQuery', docIds().validate, {
      input,
      previous_input: null,
      validate_options: { is_blocking_ads_creation: true },
      scale: 1,
    }, referer);
    const msg = fbErrorMessage(parsed);
    if (msg) return { ok: false, error: msg, hint: hintFor(msg) };
    const notices = parsed?.data?.lwi?.validate_spec || [];
    return { ok: true, notices };
  }

  async create(input, referer) {
    const parsed = await this.gql('LWICometCreateBoostedComponentMutation', docIds().create, { input }, referer);
    const msg = fbErrorMessage(parsed);
    if (msg) return { ok: false, error: msg, hint: hintFor(msg) };
    const comp = parsed?.data?.create_boosted_component;
    const campaignId = comp?.id || comp?.campaign?.id;
    if (!campaignId) return { ok: false, error: 'ميتا ما رجعتش Campaign ID' };
    return { ok: true, campaignId, status: comp?.spec?.boosting_status || null };
  }

  async confirm(input, act, referer) {
    // eslint-disable-next-line no-unused-vars
    const { actor_id, client_mutation_id, external_dependent_ent_id, ...confirmInput } = input;
    const parsed = await this.gql('LWICometPostAdCreationConfirmationDialogOptimizedQuery', docIds().confirm, {
      input: confirmInput,
      paymentAccountID: act,
      __relay_internal__pv__IsSiteBizWebrelayprovider: true,
    }, referer);
    const msg = fbErrorMessage(parsed);
    if (msg) return { ok: false, error: msg };
    return { ok: true };
  }
}

// ─── Currency ───────────────────────────────────────────────────────────────
const ACCOUNT_FIELDS = 'name,account_id,currency,account_status';

/** min_daily_budget is a bonus: ask again without it if Meta refuses the field. */
const withMinBudget = get => get(`${ACCOUNT_FIELDS},min_daily_budget`).catch(() => get(ACCOUNT_FIELDS));

// Meta takes budgets in the currency's minor unit; for these the minor unit is the whole coin.
// https://developers.facebook.com/docs/marketing-api/currencies
const WHOLE_UNIT_CURRENCIES = new Set(['CLP', 'COP', 'CRC', 'HUF', 'ISK', 'IDR', 'JPY', 'KRW', 'PYG', 'TWD', 'VND']);
const currencyOffset = code => (WHOLE_UNIT_CURRENCIES.has(code) ? 1 : 100);

/** Daily budget as typed -> what Meta expects for this ad account. */
function applyCurrency(opts, { currency, minDailyBudget }) {
  const offset = currencyOffset(currency);
  const budget = Math.round(opts.budget * offset);
  const min = minDailyBudget || offset;
  if (budget < min) throw new FbError(`الميزانية أقل من الحد الأدنى للحساب: ${min / offset} ${currency} في اليوم`);
  // Typo guard: about 10,000 US dollars a day.
  const max = minDailyBudget ? Math.max(minDailyBudget, offset) * 10000 : offset === 100 ? 10000 * offset : Infinity;
  if (budget > max) throw new FbError('الميزانية اليومية كبيرة بشكل مريب — راجعها');
  return { ...opts, budget, currency };
}

// ─── Options ────────────────────────────────────────────────────────────────
const GOAL_PRODUCT = { '1': 'BOOSTED_POST', '2': 'BOOSTED_PAGELIKE', '3': 'BOOSTED_CTA', '4': 'BOOSTED_WEBSITE' };

function normalizeOptions(raw) {
  const fail = m => { throw new FbError(m); };
  const digits = (v, label, min = 3) => {
    const s = String(v ?? '').trim().replace(/^act_/, '');
    if (!new RegExp(`^\\d{${min},}$`).test(s)) fail(`${label} لازم يكون أرقام فقط`);
    return s;
  };
  const o = {};
  o.act = digits(raw.act, 'Ad Account ID', 6);
  o.page = digits(raw.page, 'Page ID', 5);
  o.country = String(raw.country || '').trim().toUpperCase();
  o.savedAudienceId = String(raw.savedAudienceId || '').trim();
  if (o.savedAudienceId) o.savedAudienceId = digits(o.savedAudienceId, 'Saved Audience ID', 5);
  if (o.country && !/^[A-Z]{2}$/.test(o.country)) fail('كود الدولة غير صحيح');
  if (!o.country && !o.savedAudienceId) fail('اختر دولة أو أدخل Saved Audience ID');
  if (o.country && o.savedAudienceId) o.country = '';

  o.gender = String(raw.gender ?? '0');
  if (!['0', '1', '2'].includes(o.gender)) fail('قيمة الجنس غير صحيحة');
  o.ageMin = parseInt(raw.ageMin, 10) || 18;
  o.ageMax = parseInt(raw.ageMax, 10) || 65;
  if (o.ageMin < 13 || o.ageMax > 65 || o.ageMin > o.ageMax) fail('نطاق السن غير صحيح (13–65 والحد الأدنى ≤ الأقصى)');

  o.goal = String(raw.goal || '1');
  if (!GOAL_PRODUCT[o.goal]) fail('الهدف غير معروف');

  const budget = parseFloat(raw.budget);
  if (!Number.isFinite(budget) || budget <= 0) fail('اكتب الميزانية اليومية');
  o.budget = budget; // as typed; applyCurrency() converts it for the ad account

  o.continuous = !!raw.continuous;
  o.days = parseInt(raw.days, 10) || 4;
  if (!o.continuous && (o.days < 1 || o.days > 90)) fail('عدد الأيام بين 1 و 90');
  o.startDelayMin = Math.max(5, Math.min(parseInt(raw.startDelayMin, 10) || 30, 60 * 24 * 14));

  o.msg = String(raw.msg || '').trim();
  if (!o.msg) fail('نص الإعلان مطلوب');
  if (o.msg.length > 2000) fail('نص الإعلان أطول من 2000 حرف');
  o.storeName = String(raw.storeName || '').trim().slice(0, 100);
  o.website = String(raw.website || '').trim();
  if (o.goal === '4') {
    if (!/^https?:\/\/[^\s]+$/i.test(o.website)) fail('الهدف "زيارات الموقع" يحتاج رابط موقع يبدأ بـ http(s)://');
  }
  o.ignoreNotices = !!raw.ignoreNotices;
  return o;
}

function buildBoostInput(client, opts, imgHashes, targetId) {
  const { act, page, country, gender, ageMin, ageMax, goal, budget, currency, continuous, days, msg,
    storeName, savedAudienceId, startDelayMin, website } = opts;
  const isMessages = goal === '3';
  const startTime = continuous ? null : Math.floor(Date.now() / 1e3) + startDelayMin * 60;

  const targetingObj = {
    genders: gender === '0' ? [0] : [parseInt(gender, 10)],
    age_min: ageMin,
    age_max: ageMax,
    targeting_optimization: 'expansion_all',
    targeting_automation: { advantage_audience: 1 },
    user_age_unknown: true,
  };
  if (country) targetingObj.geo_locations = { countries: [country], location_types: ['home', 'recent'] };
  const targetingSpecString = JSON.stringify(targetingObj);
  const audienceOption = savedAudienceId ? 'SAVED_AUDIENCE' : 'AUTO_TARGETING';
  const abTestAudiences = [{
    audience_option: audienceOption,
    saved_audience_id: savedAudienceId || null,
    targeting_spec_string: targetingSpecString,
  }];

  let adsGoal, objective, ctaObj, publisherPlatforms;
  if (goal === '1') {
    adsGoal = 'POST_ENGAGEMENT'; objective = 'POST_ENGAGEMENT';
    ctaObj = { type: 'LIKE_PAGE', value: { page } }; publisherPlatforms = [];
  } else if (goal === '2') {
    adsGoal = 'GET_PAGE_LIKES'; objective = 'PAGE_LIKES';
    ctaObj = { type: 'LIKE_PAGE', value: { page } }; publisherPlatforms = [];
  } else if (goal === '3') {
    adsGoal = 'GET_MULTI_MESSAGES'; objective = 'MESSAGES';
    ctaObj = { type: 'MESSAGE_PAGE', value: { app_destination: 'MESSENGER' } };
    publisherPlatforms = ['FACEBOOK', 'MESSENGER'];
  } else {
    adsGoal = 'GET_WEBSITE_VISITORS'; objective = 'LINK_CLICKS';
    ctaObj = null; publisherPlatforms = [];
  }

  const adLink = goal === '4' ? website : (isMessages ? `https://facebook.com/${page}` : `https://www.facebook.com/${page}`);
  const isCarousel = imgHashes.length > 1;
  const linkData = { call_to_action: ctaObj, link: adLink, message: msg };
  if (storeName) linkData.name = storeName;
  if (isCarousel) {
    linkData.child_attachments = imgHashes.map(h => {
      const child = { link: adLink, image_hash: h };
      if (storeName) child.name = storeName;
      return child;
    });
    linkData.multi_share_end_card = false;
    linkData.multi_share_optimized = true;
  } else {
    linkData.image_hash = imgHashes[0];
  }

  const creationSpec = {
    ab_test_audiences: abTestAudiences,
    ads_lwi_goal: adsGoal,
    audience_option: audienceOption,
    auto_boost_settings_id: null,
    auto_targeting_sources: [],
    billing_event: 'IMPRESSIONS',
    budget,
    budget_type: 'DAILY_BUDGET',
    currency,
    dayparting_specs: [],
    draft_id: null,
    dsa_beneficiary: '',
    dsa_payor: '',
    duration_in_days: continuous ? -1 : days,
    enable_clo: false,
    impression_id: crypto.randomUUID(),
    is_automatic_goal: false,
    is_budget_flex: false,
    is_gen_ai_media: false,
    is_in_subscription_subsidy: false,
    is_instant_ad: false,
    is_link_click_defaulted_ad: false,
    is_sgc_opted_in: false,
    legacy_ad_account_id: act,
    legacy_entry_point: 'business_content_manager_list_view',
    local_ads_location_page_id: null,
    pacing_type: null,
    partner_app_welcome_message: null,
    pixel_event_type: null,
    pixel_id: null,
    placement_spec: { publisher_platforms: publisherPlatforms },
    regional_regulated_categories: [],
    regulated_categories: [],
    regulated_category: 'NONE',
    retargeting_enabled: false,
    run_continuously: continuous,
    sabr_version: 'v1_v2',
    saved_audience_id: savedAudienceId || null,
    similar_advertiser_budget_recommendation: 0,
    similar_advertiser_conversion_count: 0,
    special_ad_category_countries: [],
    start_time: startTime,
    surface: 'BIZ_WEB',
    targeting_spec_string: targetingSpecString,
    zero_outcomes_budget_recommendation: 0,
    adgroup_specs: [{
      creative: {
        body: msg,
        branded_content: {},
        call_to_action: ctaObj,
        creative_sourcing_spec: {},
        degrees_of_freedom_spec: { degrees_of_freedom_type: 'USER_ENROLLED_LWI_ACO' },
        facebook_branded_content: {},
        instagram_branded_content: {},
        object_story_spec: { link_data: linkData, page_id: page, product_data: [] },
        use_page_actor_override: null,
      },
    }],
    cta_data: isMessages ? null : (ctaObj ? { is_cta_share_post: false, link: adLink, type: ctaObj.type } : null),
    objective,
  };

  if (isMessages) {
    creationSpec.messenger_welcome_message = {
      auto_follow_up: 'مرحباً {{user_first_name}}، هل لديك أي استفسار؟',
      auto_follow_up_message_edited: false,
      ai_generated_icebreaker_toggle_enabled: false,
      call_prompt_message: '',
      greeting: 'أهلاً {{user_first_name}}! كيف يمكننا مساعدتك؟',
      icebreaker_model_version: null,
      icebreakers: ['ما هي خدماتكم؟', 'ما هي الأسعار؟', 'كيف يمكنني الطلب؟'],
      icebreakers_enabled: true,
      image_url: '',
      is_call_prompt_enabled: false,
      lwi_web_ai_generated_icebreakers_enabled: false,
      prefill: 'مرحباً، أريد الاستفسار',
      prefill_enabled: false,
      responses: ['', '', ''],
    };
  }

  return {
    startTime,
    input: {
      boost_id: null,
      creation_spec: creationSpec,
      external_dependent_ent_id: null,
      flow_id: crypto.randomUUID(),
      lwi_asset_id: { id: page },
      manual_review_requested: false,
      page_id: page,
      product: 'BOOSTED_CONSOLIDATED_PRODUCT',
      target_id: targetId,
      actor_id: client.uid,
      client_mutation_id: '1',
    },
  };
}

// ─── Full flow ──────────────────────────────────────────────────────────────
/**
 * images: [{ buffer, filename, mime, w, h }]
 * log(type, msg) — type: inf | ok | wrn | err
 * Never retries the create step (would risk duplicate ads).
 */
async function runBoost(client, opts, images, log) {
  const referer = `${FB_BASE}/latest/posts/published_posts?asset_id=${opts.page}`;

  log('inf', 'تحديث بيانات الجلسة...');
  await client.ensureFresh(opts.act);

  // The budget means nothing without the account's currency, so never guess it.
  let account;
  try {
    account = await client.accountInfo(opts.act);
  } catch (e) {
    return { ok: false, error: 'تعذر معرفة عملة الحساب الإعلاني — ما اتعملش إعلان. ' + e.message };
  }
  log('inf', `الميزانية: ${opts.budget} ${account.currency} في اليوم`);
  opts = applyCurrency(opts, account);

  // 1) target id
  log('inf', 'جلب target_id...');
  let targetId = opts.page;
  try {
    const tid = await client.fetchTargetId(opts.page, GOAL_PRODUCT[opts.goal], referer);
    if (tid) { targetId = tid; log('ok', `target_id: ${tid}`); }
    else log('wrn', 'target_id غير موجود — هيتم استخدام page_id');
  } catch (e) {
    log('wrn', 'فشل جلب target_id — هيتم استخدام page_id (' + e.message + ')');
  }

  // 2) images
  const hashes = [];
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    log('inf', `صورة ${i + 1}/${images.length}: رفع...`);
    let hash = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= 2 && !hash; attempt++) {
      try {
        hash = await client.uploadImage({ ...img, act: opts.act }, referer);
        if (!hash) lastErr = new Error('ميتا ما رجعتش image_hash');
      } catch (e) {
        lastErr = e;
        if (attempt < 2 && !e.hint) await sleep(1200);
        else break;
      }
    }
    if (hash) { hashes.push(hash); log('ok', `صورة ${i + 1}/${images.length}: تم`); }
    else log('err', `صورة ${i + 1}/${images.length}: ${lastErr?.message || 'فشل الرفع'}`);
    if (i < images.length - 1) await sleep(800);
  }
  if (!hashes.length) return { ok: false, error: 'فشل رفع كل الصور — ما اتعملش إعلان' };
  if (hashes.length < images.length) {
    log('wrn', `${images.length - hashes.length} صورة فشلت — هيكمل بـ ${hashes.length}`);
  }
  if (hashes.length > 1) log('inf', `إعلان كاروسيل (${hashes.length} صور)`);

  // 3) validate
  const { input, startTime } = buildBoostInput(client, opts, hashes, targetId);
  log('inf', 'التحقق قبل الإنشاء...');
  const val = await client.validate(input, referer);
  if (!val.ok) return { ok: false, error: val.error, hint: val.hint };
  if (val.notices.length) {
    const text = val.notices.map(n => n.message || n.title || JSON.stringify(n).slice(0, 160)).join(' | ');
    if (!opts.ignoreNotices) {
      return { ok: false, error: 'ميتا رجّعت ملاحظات قبل الإنشاء: ' + text, notices: val.notices, canIgnore: true };
    }
    log('wrn', 'ملاحظات تم تجاهلها: ' + text);
  } else {
    log('ok', 'التحقق سليم');
  }

  // 4) create (no retry)
  log('inf', 'إنشاء الإعلان...');
  const created = await client.create(input, referer);
  if (!created.ok) return { ok: false, error: created.error, hint: created.hint };
  log('ok', `تم الإنشاء — الحالة: ${created.status || 'CREATING'}`);

  // 5) confirm
  log('inf', 'تأكيد ما بعد الإنشاء...');
  let confirmWarning = null;
  try {
    const conf = await client.confirm(input, opts.act, referer);
    if (conf.ok) log('ok', 'تم التأكيد النهائي');
    else { confirmWarning = conf.error; log('wrn', 'فشل التأكيد النهائي: ' + conf.error); }
  } catch (e) {
    confirmWarning = e.message;
    log('wrn', 'فشل التأكيد النهائي: ' + e.message);
  }

  return { ok: true, campaignId: created.campaignId, startTime, confirmWarning };
}

module.exports = { FbClient, FbError, runBoost, normalizeOptions, applyCurrency, imageSize, parseCookies, parseGql, parseProxy, proxy, FB_BASE };
