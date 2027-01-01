'use strict';

const $ = id => document.getElementById(id);

const COUNTRIES = {
  EG: 'مصر', SA: 'السعودية', AE: 'الإمارات', KW: 'الكويت', QA: 'قطر', BH: 'البحرين', OM: 'عُمان',
  IQ: 'العراق', JO: 'الأردن', LB: 'لبنان', SY: 'سوريا', PS: 'فلسطين', YE: 'اليمن', MA: 'المغرب',
  DZ: 'الجزائر', TN: 'تونس', LY: 'ليبيا', SD: 'السودان', US: 'USA', GB: 'UK', TR: 'تركيا',
  DE: 'ألمانيا', FR: 'فرنسا', IT: 'إيطاليا', IN: 'الهند', PK: 'باكستان', ID: 'إندونيسيا',
  NG: 'نيجيريا', ZA: 'جنوب أفريقيا', BR: 'البرازيل',
};

const MAX_FILES = 10;
const MAX_BYTES = 8 * 1024 * 1024;
let files = []; // { file, url }
let launching = false;

// ─── helpers ────────────────────────────────────────────────────────────────
function say(el, text, cls) {
  el.textContent = text || '';
  el.className = 'msg' + (cls ? ' ' + cls : '');
}

function log(type, msg) {
  const d = document.createElement('div');
  d.className = type;
  d.textContent = '> ' + msg; // textContent: server/Meta text is never parsed as HTML
  const box = $('log');
  box.appendChild(d);
  box.scrollTop = box.scrollHeight;
  while (box.children.length > 200) box.removeChild(box.firstChild);
}

async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  let data = null;
  try { data = await res.json(); } catch (_) { /* non-JSON */ }
  if (res.status === 401 && path !== '/api/login') { showLogin(); throw new Error('انتهت جلسة الدخول'); }
  if (!res.ok || !data?.ok) throw new Error(data?.error || `خطأ ${res.status}`);
  return data;
}

// ─── view state ─────────────────────────────────────────────────────────────
function showLogin() {
  $('card-login').classList.remove('hidden');
  $('app').classList.add('hidden');
  $('btn-logout').classList.add('hidden');
  setConnected(false);
}
function showApp() {
  $('card-login').classList.add('hidden');
  $('app').classList.remove('hidden');
  $('btn-logout').classList.remove('hidden');
}
function setConnected(on, uid) {
  const chip = $('chip');
  chip.textContent = on ? `متصل · ${uid}` : 'غير متصل';
  chip.className = 'chip ' + (on ? 'on' : 'off');
  $('btn-connect').classList.toggle('hidden', on);
  $('btn-disconnect').classList.toggle('hidden', !on);
  $('f-cookies').disabled = on;
  if (!on) resetAssets();
  refreshLaunch();
}

function refreshLaunch() {
  $('btn-launch').disabled = launching || !$('chip').classList.contains('on') || files.length === 0;
}

// ─── init ───────────────────────────────────────────────────────────────────
(function init() {
  const sel = $('f-country');
  for (const [code, name] of Object.entries(COUNTRIES)) {
    const o = document.createElement('option');
    o.value = code; o.textContent = `${name} (${code})`;
    sel.appendChild(o);
  }

  api('/api/status').then(s => {
    if (!s.authed) return showLogin();
    showApp();
    setConnected(s.connected, s.uid);
    if (s.connected) loadAssets();
  }).catch(showLogin);
})();

// ─── login / logout ─────────────────────────────────────────────────────────
async function doLogin() {
  try {
    await api('/api/login', { password: $('app-pass').value });
    $('app-pass').value = '';
    say($('login-msg'), '');
    const s = await api('/api/status');
    showApp();
    setConnected(s.connected, s.uid);
    if (s.connected) loadAssets();
  } catch (e) { say($('login-msg'), e.message, 'err'); }
}
$('btn-login').onclick = doLogin;
$('app-pass').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
$('btn-logout').onclick = async () => {
  try { await api('/api/logout', {}); } catch (_) { /* ignore */ }
  showLogin();
};

// ─── connect ────────────────────────────────────────────────────────────────
$('btn-connect').onclick = async () => {
  const btn = $('btn-connect');
  btn.disabled = true;
  say($('connect-msg'), 'جاري الاتصال...');
  try {
    const act0 = $('f-act0').value.trim();
    const r = await api('/api/connect', {
      cookies: $('f-cookies').value,
      userAgent: $('f-ua').value,
      act: act0,
    });
    $('f-cookies').value = ''; // don't keep secrets in the DOM after use
    if (act0 && !$('f-act').value) $('f-act').value = act0;
    setConnected(true, r.uid);
    say($('connect-msg'), 'تم الاتصال ✓', 'ok');
    loadAssets();
  } catch (e) {
    say($('connect-msg'), e.message, 'err');
  } finally { btn.disabled = false; }
};
$('btn-disconnect').onclick = async () => {
  try { await api('/api/disconnect', {}); } catch (_) { /* ignore */ }
  setConnected(false);
  say($('connect-msg'), 'تم الفصل');
};

// ─── ad accounts / pages dropdowns ──────────────────────────────────────────
let accCurrency = {};
function fillSelect(sel, items, label, input) {
  sel.textContent = '';
  const first = document.createElement('option');
  first.value = ''; first.textContent = `— اختر ${label} —`;
  sel.appendChild(first);
  for (const it of items) {
    const o = document.createElement('option');
    o.value = it.id;
    o.textContent = `${it.name} (${it.id})${it.currency ? ' · ' + it.currency : ''}`;
    sel.appendChild(o);
  }
  const man = document.createElement('option');
  man.value = '__manual'; man.textContent = 'إدخال يدوي...';
  sel.appendChild(man);
  sel.classList.remove('hidden');
  input.classList.add('hidden');
  const cur = input.value.trim();
  if (cur && items.some(i => i.id === cur)) sel.value = cur;
}
function resetAssets() {
  for (const [s, i] of [['s-act', 'f-act'], ['s-page', 'f-page']]) {
    $(s).classList.add('hidden'); $(i).classList.remove('hidden');
  }
  $('btn-assets').classList.add('hidden');
  say($('assets-msg'), '');
}
async function loadAssets(refresh) {
  const btn = $('btn-assets');
  btn.classList.remove('hidden'); btn.disabled = true;
  say($('assets-msg'), 'جاري جلب الحسابات والصفحات...');
  try {
    const r = await api('/api/assets' + (refresh ? '?refresh=1' : ''));
    accCurrency = Object.fromEntries(r.adAccounts.map(a => [a.id, a.currency]));
    fillSelect($('s-act'), r.adAccounts, 'حساب إعلاني', $('f-act'));
    fillSelect($('s-page'), r.pages, 'صفحة', $('f-page'));
    say($('assets-msg'),
      `${r.adAccounts.length} حساب شغال · ${r.pages.length} صفحة` + (r.skippedAccounts ? ` · ${r.skippedAccounts} حساب غير نشط اتخفى` : ''),
      r.adAccounts.length || r.pages.length ? 'ok' : 'err');
  } catch (e) {
    resetAssets();
    btn.classList.remove('hidden');
    say($('assets-msg'), e.message + ' — ادخل الـ IDs يدوي', 'err');
  } finally { btn.disabled = false; }
}
function onPick(selId, inputId) {
  const sel = $(selId), input = $(inputId);
  if (sel.value === '__manual') { input.value = ''; input.classList.remove('hidden'); input.focus(); return; }
  input.classList.add('hidden');
  input.value = sel.value;
  if (selId === 's-act' && accCurrency[sel.value]) $('f-currency').value = accCurrency[sel.value];
}
$('s-act').onchange = () => onPick('s-act', 'f-act');
$('s-page').onchange = () => onPick('s-page', 'f-page');
$('btn-assets').onclick = () => loadAssets(true);

// ─── form interactions ──────────────────────────────────────────────────────
function syncForm() {
  const saved = $('f-saved').value.trim();
  $('f-country').disabled = !!saved;
  if (saved) $('f-country').value = '';
  $('f-saved').disabled = !!$('f-country').value;
  $('f-days').disabled = $('f-cont').checked;
  $('f-delay').disabled = $('f-cont').checked;
  $('row-website').classList.toggle('hidden', $('f-goal').value !== '4');
}
['f-saved', 'f-country', 'f-cont', 'f-goal'].forEach(id => {
  $(id).addEventListener('input', syncForm);
  $(id).addEventListener('change', syncForm);
});
syncForm();

// ─── images ─────────────────────────────────────────────────────────────────
function renderThumbs() {
  const box = $('thumbs');
  box.textContent = '';
  files.forEach((it, i) => {
    const d = document.createElement('div');
    d.className = 'thumb';
    const img = document.createElement('img');
    img.src = it.url; img.alt = '';
    const x = document.createElement('button');
    x.type = 'button'; x.textContent = '×'; x.title = 'حذف';
    x.onclick = () => { URL.revokeObjectURL(it.url); files.splice(i, 1); renderThumbs(); };
    const n = document.createElement('span');
    n.textContent = String(i + 1);
    d.append(img, x, n);
    box.appendChild(d);
  });
  refreshLaunch();
}
$('btn-pick').onclick = () => $('f-files').click();
$('f-files').onchange = () => {
  const picked = Array.from($('f-files').files || []);
  $('f-files').value = '';
  for (const f of picked) {
    if (files.length >= MAX_FILES) { log('wrn', `الحد الأقصى ${MAX_FILES} صور`); break; }
    if (!/^image\/(jpeg|png)$/.test(f.type)) { log('wrn', `تم تجاهل "${f.name}" — JPG/PNG فقط`); continue; }
    if (f.size > MAX_BYTES) { log('wrn', `تم تجاهل "${f.name}" — أكبر من 8MB`); continue; }
    files.push({ file: f, url: URL.createObjectURL(f) });
  }
  renderThumbs();
};

// ─── launch ─────────────────────────────────────────────────────────────────
function collect() {
  return {
    act: $('f-act').value.trim(),
    page: $('f-page').value.trim(),
    goal: $('f-goal').value,
    country: $('f-country').value,
    savedAudienceId: $('f-saved').value.trim(),
    gender: $('f-gender').value,
    ageMin: $('f-amin').value,
    ageMax: $('f-amax').value,
    budget: $('f-budget').value,
    currency: $('f-currency').value.trim(),
    continuous: $('f-cont').checked,
    days: $('f-days').value,
    startDelayMin: $('f-delay').value,
    msg: $('f-msg').value.trim(),
    storeName: $('f-name').value.trim(),
    website: $('f-website').value.trim(),
    ignoreNotices: $('f-ignore').checked,
  };
}

function clientCheck(p) {
  if (!/^\d{6,}$/.test(p.act.replace(/^act_/, ''))) return 'Ad Account ID مطلوب (أرقام فقط)';
  if (!/^\d{5,}$/.test(p.page)) return 'Page ID مطلوب (أرقام فقط)';
  if (!p.country && !p.savedAudienceId) return 'اختر دولة أو أدخل Saved Audience ID';
  if (!p.msg) return 'نص الإعلان مطلوب';
  if (!(parseFloat(p.budget) >= 1)) return 'الميزانية لازم تكون 1 على الأقل';
  if (!files.length) return 'اختر صورة واحدة على الأقل';
  return null;
}

$('btn-launch').onclick = async () => {
  if (launching) return;
  const p = collect();
  const bad = clientCheck(p);
  if (bad) return log('err', bad);

  const summary = [
    `الميزانية: ${p.budget} ${p.currency.toUpperCase()} / يوم`,
    p.country ? `الدولة: ${p.country}` : `Saved Audience: ${p.savedAudienceId}`,
    p.continuous ? 'تشغيل مستمر' : `${p.days} يوم — يبدأ بعد ${p.startDelayMin} دقيقة`,
    `عدد الصور: ${files.length}`,
  ].join('\n');
  if (!confirm('تأكيد جدولة الإعلان؟\n\n' + summary)) return;

  launching = true;
  refreshLaunch();
  $('btn-launch').textContent = '⏳ جاري التنفيذ...';

  const fd = new FormData();
  fd.append('params', JSON.stringify(p));
  files.forEach(it => fd.append('images', it.file, it.file.name));

  try {
    const res = await fetch('/api/boost', { method: 'POST', body: fd, credentials: 'same-origin' });
    if (res.status === 401) { showLogin(); throw new Error('انتهت جلسة الدخول'); }
    const ctype = res.headers.get('content-type') || '';
    if (!ctype.includes('ndjson')) {
      let data = null;
      try { data = await res.json(); } catch (_) { /* ignore */ }
      throw new Error(data?.error || `خطأ ${res.status}`);
    }

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let final = null;
    const handle = line => {
      if (!line.trim()) return;
      let o; try { o = JSON.parse(line); } catch (_) { return; }
      if (o.t === 'log') log(o.type, o.msg);
      else if (o.t === 'done') final = o;
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 1); }
    }
    handle(buf);

    if (!final) {
      log('err', 'انقطع الاتصال قبل ما النتيجة توصل — راجع مركز الإعلانات قبل ما تعيد المحاولة عشان ما يتكررش الإعلان');
    } else if (final.ok) {
      log('ok', `✅ تمت الجدولة — Campaign ID: ${final.campaignId}`);
      if (final.startTime) log('ok', 'يبدأ: ' + new Date(final.startTime * 1000).toLocaleString('ar-EG'));
      else log('ok', 'تشغيل مستمر من الآن');
      if (final.confirmWarning) log('wrn', 'الإعلان اتنشأ لكن خطوة التأكيد فشلت — راجعه في مركز الإعلانات');
    } else {
      log('err', final.error || 'فشل غير معروف');
      if (final.hint) log('wrn', final.hint);
      if (final.canIgnore) log('wrn', 'لو عايز تكمل رغم الملاحظات فعّل "تجاهل ملاحظات ميتا" وأعد المحاولة');
    }
  } catch (e) {
    log('err', e.message);
  } finally {
    launching = false;
    $('btn-launch').textContent = '🚀 جدولة الإعلان';
    refreshLaunch();
  }
};
