// BEO reminder emails to the team before each booked event.
//
//   POST from the database's hourly job (header x-hook-secret)       -> emails every event that is now due
//   POST from the app (Authorization: Bearer <staff session>) { id } -> emails that event's BEO right away
//
// Recipients, lead time and on/off live in Settings (beoReminderTo / beoReminderHours / beoReminderOn).

const fs = require('fs'), path = require('path'), vm = require('vm');
const { SB_URL, SB_KEY, APP_URL, pickMailer, send, rpc, safeEq, splitList } = require('./_lib/mail');

const DEFAULT_TO = 'erin@bandstandbrewworks.com, deane@bandstandbrewworks.com, adam@bandstandbrewworks.com, laurie@bandstandbrewworks.com, darby@bandstandbrewworks.com';

// Reuse the app's own totals/formatting code so the email matches what staff see.
let core = null;
function runCore(src) {
  const ctx = { window: {}, console };
  vm.createContext(ctx);
  vm.runInContext(src + '\n;this.__c={totals,money,fmtDate,fmtTime,fmtShort,num};', ctx);
  return ctx.__c;
}
async function loadCore() {
  if (core) return core;
  for (const p of [path.join(process.cwd(), 'public', 'core.js'), path.join(__dirname, '..', 'public', 'core.js')]) {
    try { return (core = runCore(fs.readFileSync(p, 'utf8'))); } catch (e) { /* try next */ }
  }
  // Fallback: the same file is served publicly by the site.
  const r = await fetch(APP_URL + '/core.js');
  if (!r.ok) throw new Error('core.js not available');
  return (core = runCore(await r.text()));
}

// ---- BEO reminder email: an HTML version laid out like the printed BEO, and a matching plain-text version ----
const ESC = v => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const NL = v => ESC(v).replace(/\r?\n/g, '<br>');
const COL = { ink: '#221e1a', muted: '#6e645a', line: '#e4ddd3', soft: '#faf7f3', accent: '#a85a26', warn: '#b42318', warnBg: '#fdecea' };

function beoParts(ev, cfg, C) {
  const c = ev.client || {}, beo = ev.beo || {};
  const spaces = (ev.spaceIds || []).map(id => ((cfg.spaces || []).find(s => s.id === id) || {}).name || '(removed space)').join(', ') || '—';
  const timeline = (beo.timeline || []).filter(r => r && (r.time || r.desc));
  const notes = [['Setup / floor plan', beo.setup], ['Music / stage / AV', beo.music], ['Bar', beo.bar], ['Kitchen', beo.kitchen], ['Staffing', beo.staffing]].filter(([, v]) => v);
  let money = null; try { money = C.totals(ev); } catch (e) { /* totals are a nice-to-have */ }
  const time = ev.start ? (ev.end ? `${C.fmtTime(ev.start)}–${C.fmtTime(ev.end)}` : C.fmtTime(ev.start)) : '';
  const clientLine = [c.name, c.company].filter(Boolean).join(', ');
  const sp = (ev.spaceIds || []).length ? spaces : '';
  // Only fields that have something in them; blank ones are left out of the email.
  const facts = [['Date', ev.date ? C.fmtDate(ev.date, true) : ''], ['Time', time], ['Guests', ev.guests ? C.num(ev.guests) : ''], ['Space', sp],
    ['Type', ev.type], ['Status', ev.status], ['Event manager', ev.owner], ['Client', clientLine], ['Client phone', c.phone], ['Client email', c.email]]
    .filter(([, v]) => v != null && String(v).trim() !== '');
  const hasMoney = money && [money.total, money.paid, money.balance].some(x => Math.abs(Number(x) || 0) > 0.004);
  return { c, beo, spaces: sp, timeline, notes, money: hasMoney ? money : null, items: ev.items || [], time, clientLine, facts,
    when: [ev.date ? C.fmtDate(ev.date, true) : '', time, sp].filter(Boolean).join(' · ') };
}

function beoEmailHtml(ev, cfg, hours, C) {
  const P = beoParts(ev, cfg, C), c = P.c;
  const h2 = t => `<tr><td style="padding:22px 0 6px;font:700 13px/1.2 Arial,Helvetica,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:${COL.accent};border-bottom:2px solid ${COL.ink}">${ESC(t)}</td></tr>`;
  const kv = (k, v) => `<td style="padding:8px 12px 8px 0;vertical-align:top;width:50%"><div style="font:700 10px/1.2 Arial,Helvetica,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:${COL.muted}">${ESC(k)}</div><div style="font:15px/1.35 Arial,Helvetica,sans-serif;color:${COL.ink};padding-top:2px">${v}</div></td>`;
  const tel = c.phone ? `<a href="tel:${ESC(String(c.phone).replace(/[^\d+]/g, ''))}" style="color:${COL.ink}">${ESC(c.phone)}</a>` : '';
  const mail = c.email ? `<a href="mailto:${ESC(c.email)}" style="color:${COL.ink}">${ESC(c.email)}</a>` : '';
  const cells = P.facts.map(([k, v]) => kv(k, k === 'Client phone' ? tel : k === 'Client email' ? mail : ESC(v)));
  const details = cells.reduce((rows, c, i) => { if (i % 2 === 0) rows.push([c]); else rows[rows.length - 1].push(c); return rows; }, [])
    .map(r => `<tr>${r.join('')}${r.length < 2 ? '<td></td>' : ''}</tr>`).join('');
  const row = (cells, last) => `<tr>${cells.map(([v, st]) => `<td style="padding:9px 8px;border-bottom:${last ? '0' : '1px solid ' + COL.line};font:14px/1.4 Arial,Helvetica,sans-serif;color:${COL.ink};vertical-align:top;${st || ''}">${v}</td>`).join('')}</tr>`;
  const table = rows => `<tr><td style="padding-top:6px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">${rows}</table></td></tr>`;
  const box = (html, warn) => `<tr><td style="padding-top:8px"><div style="padding:12px 14px;border-radius:6px;font:14px/1.5 Arial,Helvetica,sans-serif;color:${warn ? COL.warn : COL.ink};background:${warn ? COL.warnBg : COL.soft};border:1px solid ${warn ? '#f5c2bd' : COL.line}">${html}</div></td></tr>`;
  const btn = (href, label, primary) => `<a href="${ESC(href)}" style="display:inline-block;margin:0 8px 8px 0;padding:11px 18px;border-radius:6px;font:700 14px Arial,Helvetica,sans-serif;text-decoration:none;${primary ? `background:${COL.accent};color:#fff` : `background:#fff;color:${COL.accent};border:1px solid ${COL.accent}`}">${label}</a>`;
  const out = [];
  if (P.beo.allergies) { out.push(h2('⚠ Allergies & dietary')); out.push(box(NL(P.beo.allergies), true)); }
  if (P.timeline.length) {
    out.push(h2('Timeline'));
    out.push(table(P.timeline.map((r, i) => row([[ESC(C.fmtTime(r.time) || ''), 'width:80px;font-weight:700;white-space:nowrap'], [NL(r.desc || '')]], i === P.timeline.length - 1)).join('')));
  }
  if (P.items.length) out.push(h2('Food & beverage'), table(P.items.map((it, i) => row([
    [ESC(C.num(it.qty) || '—'), 'width:44px;text-align:right;font-weight:700;white-space:nowrap'],
    [`${ESC(it.name)}${it.desc ? `<div style="font-size:12px;color:${COL.muted};padding-top:2px">${NL(it.desc)}</div>` : ''}`],
    [ESC(it.category || ''), `width:110px;font-size:12px;color:${COL.muted}`]], i === P.items.length - 1)).join('')));
  P.notes.forEach(([t, v]) => { out.push(h2(t)); out.push(box(NL(v))); });
  if (ev.notes) { out.push(h2('Event notes')); out.push(box(NL(ev.notes))); }
  if (P.money) {
    const bal = Number(P.money.balance) || 0;
    out.push(h2('Money'));
    out.push(table(row([[`Estimated total<br><b style="font-size:16px">${ESC(C.money(P.money.total))}</b>`], [`Paid<br><b style="font-size:16px">${ESC(C.money(P.money.paid))}</b>`], [`Balance due<br><b style="font-size:16px;color:${bal > 0.005 ? COL.warn : COL.ink}">${ESC(C.money(P.money.balance))}</b>`]], true)));
  }
  const links = [ev.beoToken ? btn(`${APP_URL}/beo?t=${ev.beoToken}`, 'Open the BEO', true) : '', btn(`${APP_URL}/#event-${ev.id}`, 'Open the event', !ev.beoToken)].join('');
  const banner = hours ? `Event in about ${hours} hours` : 'Latest BEO';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head>
<body style="margin:0;padding:0;background:#efebe5">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#efebe5"><tr><td align="center" style="padding:20px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;background:#fff;border-radius:8px;border-top:6px solid ${COL.accent}">
<tr><td style="padding:22px 26px 6px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
    <td style="vertical-align:middle;width:64px"><img src="${APP_URL}/logo-email.png" width="56" height="56" alt="Bandstand Brew Works" style="display:block;border:0;border-radius:50%"></td>
    <td style="vertical-align:middle;padding-left:12px"><div style="font:700 11px/1.2 Arial,Helvetica,sans-serif;letter-spacing:.1em;text-transform:uppercase;color:${COL.accent}">${ESC(banner)}</div>
      <div style="font:700 22px/1.25 Arial,Helvetica,sans-serif;color:${COL.ink};padding-top:3px">${ESC(ev.title || 'Untitled event')}</div>
      ${P.when ? `<div style="font:15px/1.35 Arial,Helvetica,sans-serif;color:${COL.muted};padding-top:2px">${ESC(P.when)}</div>` : ''}</td>
  </tr></table>
</td></tr>
<tr><td style="padding:10px 26px 0">${links}</td></tr>
<tr><td style="padding:4px 26px 26px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
    ${details ? h2('Event details') + `<tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${details}</table></td></tr>` : ''}
    ${out.join('\n    ')}
  </table>
</td></tr>
<tr><td style="padding:14px 26px;border-top:1px solid ${COL.line};font:12px/1.5 Arial,Helvetica,sans-serif;color:${COL.muted}">The BEO link always shows the latest version. Sent by the Bandstand Private Events app to the event team.</td></tr>
</table></td></tr></table></body></html>`;
}

function beoEmail(ev, cfg, hours, C) {
  const P = beoParts(ev, cfg, C), c = P.c, L = [], rule = '─'.repeat(44);
  const head = t => L.push('', t.toUpperCase(), rule);
  L.push(hours ? `EVENT IN ABOUT ${hours} HOURS` : 'LATEST BEO', ev.title || 'Untitled event');
  if (P.when) L.push(P.when);
  if (ev.beoToken) L.push('', `BEO (always the latest): ${APP_URL}/beo?t=${ev.beoToken}`);
  L.push(`Open the event (staff login): ${APP_URL}/#event-${ev.id}`);
  if (P.facts.length) { head('Event details'); P.facts.forEach(([k, v]) => L.push(`${(k + ':').padEnd(15)}${v}`)); }
  if (P.beo.allergies) { head('⚠ Allergies & dietary'); L.push(String(P.beo.allergies)); }
  if (P.timeline.length) { head('Timeline'); P.timeline.forEach(r => L.push(`${(C.fmtTime(r.time) || '').padEnd(10)}${r.desc || ''}`)); }
  if (P.items.length) { head('Food & beverage'); P.items.forEach(i => L.push(`${String(C.num(i.qty) || '').padStart(4)} × ${i.name}${i.category ? '  (' + i.category + ')' : ''}${i.desc ? '\n       ' + String(i.desc).replace(/\n/g, '\n       ') : ''}`)); }
  P.notes.forEach(([t, v]) => { head(t); L.push(String(v)); });
  if (ev.notes) { head('Event notes'); L.push(String(ev.notes)); }
  if (P.money) { head('Money'); L.push(`Estimated total ${C.money(P.money.total)}   Paid ${C.money(P.money.paid)}   Balance due ${C.money(P.money.balance)}`); }
  const subject = `${hours ? 'Event in ' + hours + ' hrs' : 'BEO'}: ${ev.title || 'Event'} · ${C.fmtShort(ev.date)}${ev.start ? ' ' + C.fmtTime(ev.start) : ''}`;
  return { subject, text: L.join('\n'), html: beoEmailHtml(ev, cfg, hours, C) };
}

async function sendBeo(ev, cfg, hours, m) {
  const to = splitList(cfg.beoReminderTo || DEFAULT_TO);
  const { subject, text, html } = beoEmail(ev, cfg, hours, await loadCore());
  const ok = [], bad = [];
  for (const addr of to) {
    try { await send({ to: addr, subject, text, html }, m); ok.push(addr); }
    catch (e) { bad.push(`${addr} (${e.message})`); }
  }
  const lines = [];
  if (ok.length) lines.push(`${hours ? 'BEO reminder' : 'BEO'} emailed to ${ok.join(', ')}.`);
  if (bad.length) lines.push(`BEO email failed for ${bad.join('; ')}`);
  if (!to.length) lines.push('BEO email not sent: no recipients in Settings.');
  return { lines, failed: !ok.length };
}

async function rest(pathAndQuery, token) {
  const r = await fetch(`${SB_URL}/rest/v1/${pathAndQuery}`, { headers: { apikey: SB_KEY, Authorization: 'Bearer ' + token } });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error((j && j.message) || 'Database error ' + r.status);
  return j;
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch (e) { return {}; } }
  return {};
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    if (!SB_URL || !SB_KEY) return res.status(500).json({ error: 'Supabase settings missing' });
    const secret = process.env.LEAD_HOOK_SECRET;

    // Hourly job from the database.
    const hook = req.headers['x-hook-secret'];
    if (hook) {
      if (!safeEq(hook, secret)) return res.status(401).json({ error: 'Not allowed' });
      const claim = await rpc('pe_beo_claim', { p_secret: hook });
      const evs = (claim && claim.events) || [];
      if (!evs.length) return res.status(200).json({ sent: 0 });
      const cfg = claim.settings || {};
      const m = await pickMailer();
      const out = [];
      for (const row of evs) {
        const ev = Object.assign({}, row.data, { id: row.id, beoToken: row.beo_token });
        let r;
        if (!m) r = { lines: ['BEO reminder not sent: email sending is not set up yet.'], failed: true };
        else r = await sendBeo(ev, cfg, cfg.beoReminderHours || 36, m).catch(e => ({ lines: ['BEO reminder failed: ' + e.message], failed: true }));
        await rpc('pe_beo_done', { p_id: row.id, p_secret: hook, p_status: r.failed ? 'failed' : 'sent', p_lines: r.lines });
        out.push({ id: row.id, failed: r.failed });
      }
      return res.status(200).json({ sent: out.filter(x => !x.failed).length, results: out });
    }

    // "Email BEO now" from a signed-in staff member.
    const auth = String(req.headers.authorization || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const body = await readBody(req);
    if (!token) return res.status(401).json({ error: 'Sign in first' });
    if ((await rpc('has_events_access', {}, token).catch(() => false)) !== true) return res.status(403).json({ error: 'No events access' });
    const id = String(body.id || '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return res.status(400).json({ error: 'Bad id' });
    const [rows, st] = await Promise.all([
      rest(`private_events?id=eq.${encodeURIComponent(id)}&select=id,data,beo_token`, token),
      rest('private_event_settings?id=eq.main&select=data', token)
    ]);
    if (!rows || !rows.length) return res.status(404).json({ error: 'Event not found' });
    const cfg = (st && st[0] && st[0].data) || {};
    const m = await pickMailer();
    if (!m) return res.status(400).json({ error: 'Email sending is not set up yet' });
    const r = await sendBeo(Object.assign({}, rows[0].data, { id, beoToken: rows[0].beo_token }), cfg, 0, m);
    if (secret) await rpc('pe_beo_done', { p_id: id, p_secret: secret, p_status: null, p_lines: r.lines }).catch(() => {});
    return res.status(r.failed ? 502 : 200).json({ ok: !r.failed, lines: r.lines });
  } catch (e) {
    return res.status(500).json({ error: e.message || 'Something went wrong' });
  }
};

module.exports._test = { beoEmail, beoEmailHtml };
