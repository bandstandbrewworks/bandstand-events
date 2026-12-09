// Payment emails to clients for Toast invoices.
//
//   POST from the database's daily job (header x-hook-secret)              -> sends any reminders that are due
//   POST from the app (Authorization: Bearer <staff session>) { id, preview, kind }
//     kind 'payment' (default): emails the Toast payment link for what's due now (deposit, then balance)
//     kind 'proposal': emails the proposal link (the app marks the proposal sent after a successful send)
//     preview: true returns the email without sending it
//
// Reminder rules (Settings: payReminderOn, payReminderDays, balanceDueDays):
//   deposit: the deposit is still unpaid payReminderDays after the payment link was emailed. Sent once.
//   balance: the deposit is paid, a balance remains, and the balance due date is payReminderDays away or less. Sent once.

const fs = require('fs'), path = require('path'), vm = require('vm');
const { SB_URL, SB_KEY, APP_URL, pickMailer, send, rpc, safeEq } = require('./_lib/mail');

let core = null;
function runCore(src) {
  const ctx = { window: {}, console };
  vm.createContext(ctx);
  vm.runInContext(src + '\n;this.__c={totals,money,fmtDate,num,r2,safeUrl,addDays,todayISO};', ctx);
  return ctx.__c;
}
async function loadCore() {
  if (core) return core;
  for (const p of [path.join(process.cwd(), 'public', 'core.js'), path.join(__dirname, '..', 'public', 'core.js')]) {
    try { return (core = runCore(fs.readFileSync(p, 'utf8'))); } catch (e) { /* try next */ }
  }
  const r = await fetch(APP_URL + '/core.js');
  if (!r.ok) throw new Error('core.js not available');
  return (core = runCore(await r.text()));
}

const todayET = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000);

function balanceDueDate(ev, cfg, C) {
  if (ev.imported && ev.imported.balanceDueDate && !(ev.items || []).length) return ev.imported.balanceDueDate;
  return ev.date ? C.addDays(ev.date, -C.num(cfg.balanceDueDays == null ? 7 : cfg.balanceDueDays)) : '';
}

// What the client owes right now: the rest of the deposit first, then the balance.
function amountDue(ev, cfg, C) {
  const t = C.totals(ev);
  if (!(t.total > 0)) return null;
  if (!t.depositMet) return { kind: 'deposit', amount: C.r2(t.depositDue - t.paid), t };
  if (t.balance > 0.005) return { kind: 'balance', amount: t.balance, due: balanceDueDate(ev, cfg, C), t };
  return null;
}

// Written in the venue's voice: plain, direct, warm. No em-dashes.
function paymentEmail(ev, cfg, due, mode, C, proposalUrl) {
  const c = ev.client || {}, first = String(c.name || '').trim().split(/\s+/)[0] || 'there';
  const venue = cfg.venueName || 'Bandstand Brew Works';
  const link = C.safeUrl((ev.toast || {}).invoiceUrl);
  const when = C.fmtDate(ev.date, true);
  const title = ev.title || 'your event';
  const amt = C.money(due.amount);
  const L = [`Hi ${first},`, ''];
  if (mode === 'link' && due.kind === 'deposit') {
    L.push(`Thanks again for choosing ${venue} for ${title} on ${when}. A deposit of ${amt} holds your date.`, '',
      `You can pay it securely through Toast here:`, link);
  } else if (mode === 'link') {
    L.push(`We're looking forward to ${title} on ${when}. The remaining balance is ${amt}${due.due ? `, due by ${C.fmtDate(due.due, true)}` : ''}.`, '',
      `You can pay it securely through Toast here:`, link);
  } else if (due.kind === 'deposit') {
    L.push(`Just a friendly reminder that the ${amt} deposit for ${title} on ${when} is still open. We're holding the date for you, and the deposit locks it in.`, '',
      `You can pay it securely through Toast here:`, link);
  } else {
    L.push(`${title} on ${when} is coming up soon, and we're looking forward to it! The remaining balance of ${amt} is due by ${C.fmtDate(due.due, true)}.`, '',
      `You can pay it securely through Toast here:`, link);
  }
  if (proposalUrl) L.push('', `Your proposal and the event details are always here: ${proposalUrl}`);
  L.push('', mode === 'link' ? `If you have any questions, just reply to this email. Thank you!` : `If you've already paid, thank you, and please ignore this note. Let me know if you have any questions.`);
  if (ev.owner) L.push('', ev.owner);
  L.push(venue);
  const subject = mode === 'link'
    ? `${due.kind === 'deposit' ? 'Deposit' : 'Balance'} for ${title}, ${C.fmtDate(ev.date)}`
    : `Reminder: ${due.kind === 'deposit' ? 'deposit' : 'balance'} for ${title}, ${C.fmtDate(ev.date)}`;
  return { subject, text: L.join('\n') };
}

// The proposal email, same wording as the app's proposal email.
function proposalEmail(ev, cfg, C, proposalUrl) {
  const c = ev.client || {}, first = String(c.name || '').trim().split(/\s+/)[0] || 'there';
  const venue = cfg.venueName || 'Bandstand Brew Works';
  const t = C.totals(ev), link = C.safeUrl((ev.toast || {}).invoiceUrl);
  const title = ev.title || 'your event';
  const L = [`Hi ${first},`, '',
    `Thanks for thinking of ${venue} for ${title}. Your proposal for ${C.fmtDate(ev.date, true)} (${C.num(ev.guests)} guests) is ready. The total is ${C.money(t.total)}, and a ${C.money(t.depositDue)} deposit holds the date.`, '',
    `You can review and sign your proposal here: ${proposalUrl}`];
  if (link && !t.depositMet) L.push('', `Pay the deposit securely through our Toast invoice: ${link}`);
  L.push('', `We're holding the date for you for 7 days. Let me know if you have any questions.`);
  if (ev.owner) L.push('', ev.owner);
  L.push(venue);
  return { subject: `Your proposal for ${title}, ${C.fmtDate(ev.date)}`, text: L.join('\n') };
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch (e) { return {}; } }
  return {};
}
async function rest(pathAndQuery, token) {
  const r = await fetch(`${SB_URL}/rest/v1/${pathAndQuery}`, { headers: { apikey: SB_KEY, Authorization: 'Bearer ' + token } });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error((j && j.message) || 'Database error ' + r.status);
  return j;
}

// Which reminder (if any) is due today for this event.
function reminderDue(ev, cfg, C, today) {
  const due = amountDue(ev, cfg, C);
  if (!due || !(due.amount > 0.005)) return null;
  const sent = ev.payReminders || {}, days = Math.max(1, C.num(cfg.payReminderDays == null ? 3 : cfg.payReminderDays));
  if (due.kind === 'deposit') {
    const linkSent = ((ev.toast || {}).linkSentAt || '').slice(0, 10);
    if (!linkSent || sent.deposit) return null;
    return daysBetween(linkSent, today) >= days ? due : null;
  }
  if (sent.balance || !due.due) return null;
  return daysBetween(today, due.due) <= days ? due : null;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    if (!SB_URL || !SB_KEY) return res.status(500).json({ error: 'Supabase settings missing' });
    const secret = process.env.LEAD_HOOK_SECRET;
    const C = await loadCore();

    // Daily job from the database.
    const hook = req.headers['x-hook-secret'];
    if (hook) {
      if (!safeEq(hook, secret)) return res.status(401).json({ error: 'Not allowed' });
      const claim = await rpc('pe_payreminder_claim', { p_secret: hook });
      const evs = (claim && claim.events) || [];
      const cfg = claim.settings || {};
      const today = todayET();
      const due = evs.map(row => ({ row, ev: Object.assign({}, row.data, { id: row.id }) }))
        .map(x => Object.assign(x, { due: reminderDue(x.ev, cfg, C, today) })).filter(x => x.due);
      if (!due.length) return res.status(200).json({ sent: 0 });
      const m = await pickMailer();
      const out = [];
      for (const { row, ev, due: d } of due) {
        const proposalUrl = row.token ? `${APP_URL}/proposal?t=${row.token}` : '';
        const { subject, text } = paymentEmail(ev, cfg, d, 'reminder', C, proposalUrl);
        let ok = false, line;
        try {
          if (!m) throw new Error('email sending is not set up yet');
          await send({ to: ev.client.email, subject, text, eventId: ev.id }, m);
          ok = true; line = `Payment reminder (${d.kind}, ${C.money(d.amount)}) emailed to ${ev.client.email}.`;
        } catch (e) { line = `Payment reminder (${d.kind}) failed: ${e.message}`; }
        await rpc('pe_payreminder_done', { p_id: row.id, p_secret: hook, p_kind: d.kind, p_ok: ok, p_lines: [line] });
        out.push({ id: row.id, kind: d.kind, ok });
      }
      return res.status(200).json({ sent: out.filter(x => x.ok).length, results: out });
    }

    // "Email payment link" from a signed-in staff member.
    const auth = String(req.headers.authorization || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const body = await readBody(req);
    if (!token) return res.status(401).json({ error: 'Sign in first' });
    if ((await rpc('has_events_access', {}, token).catch(() => false)) !== true) return res.status(403).json({ error: 'No events access' });
    const id = String(body.id || '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return res.status(400).json({ error: 'Bad id' });
    const [rows, st] = await Promise.all([
      rest(`private_events?id=eq.${encodeURIComponent(id)}&select=id,data,client_token`, token),
      rest('private_event_settings?id=eq.main&select=data', token)
    ]);
    if (!rows || !rows.length) return res.status(404).json({ error: 'Event not found' });
    const cfg = (st && st[0] && st[0].data) || {};
    const ev = Object.assign({}, rows[0].data, { id });
    const to = String((ev.client || {}).email || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return res.status(400).json({ error: 'The client needs an email address first.' });
    const proposalUrl = rows[0].client_token ? `${APP_URL}/proposal?t=${rows[0].client_token}` : '';
    const kind = body.kind === 'proposal' ? 'proposal' : 'payment';
    let email, line, stamp = null;
    if (kind === 'proposal') {
      if (!proposalUrl) return res.status(400).json({ error: 'Save the event first so it has a proposal link.' });
      email = proposalEmail(ev, cfg, C, proposalUrl);
      const t = C.totals(ev), withPay = !!C.safeUrl((ev.toast || {}).invoiceUrl) && t.total > 0 && !t.depositMet;
      line = withPay ? `Proposal with the deposit payment link emailed to ${to}.` : `Proposal emailed to ${to}.`;
      if (withPay) stamp = 'link'; // the deposit link went out with the proposal
    } else {
      if (!C.safeUrl((ev.toast || {}).invoiceUrl)) return res.status(400).json({ error: 'Add the Toast invoice link first (it must start with https://).' });
      const d = amountDue(ev, cfg, C);
      if (!d || !(d.amount > 0.005)) return res.status(400).json({ error: 'Nothing is due on this event right now.' });
      email = paymentEmail(ev, cfg, d, 'link', C, proposalUrl);
      line = `Payment link (${d.kind}, ${C.money(d.amount)}) emailed to ${to}.`;
      stamp = d.kind === 'deposit' ? 'link' : 'balancelink';
    }
    if (body.preview) return res.status(200).json({ to, ...email });
    const m = await pickMailer();
    if (!m) return res.status(400).json({ error: 'Email sending is not set up yet' });
    await send({ to, subject: email.subject, text: email.text, eventId: id }, m);
    if (stamp && secret) await rpc('pe_payreminder_done', { p_id: id, p_secret: secret, p_kind: stamp, p_ok: true, p_lines: [line] }).catch(() => {});
    return res.status(200).json({ ok: true, line });
  } catch (e) {
    return res.status(500).json({ error: e.message || 'Something went wrong' });
  }
};

module.exports._test = { paymentEmail, proposalEmail, reminderDue, amountDue, loadCore };
