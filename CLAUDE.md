# CLAUDE.md: Bandstand Private Events app

Handoff notes for anyone (human or Claude) picking up this repo. Update the "Change log" at the bottom whenever a piece of work is finished.

## The Bandstand app family (read first)

Three apps for Bandstand Brew Works ("Where Community Gathers"). They are maintained by Darby Langworthy, a co-founder. Each app has its own repo under `github.com/bandstandbrewworks` and its own Vercel project.

| App | Repo | Address | Stack | Supabase project | Accent |
|---|---|---|---|---|---|
| Private Events (replaces Tripleseat) | `bandstand-events` | events.bandstandbrewworks.com | Static HTML/JS + Vercel serverless `api/` | memberships project (`ulilflftnpyqzcgspfyg`) | copper `#a85a26` |
| Distribution (kegs, orders, commissions) | `bandstand-distribution` | distribution.bandstandbrewworks.com | Next.js (JS) | its own project (`qygkpeteynryfrkqdwtx`) | green `#1f6b4f` |
| Membership Manager + Live Music | `bandstand-memberships` | members.bandstandbrewworks.com | Next.js (TypeScript) | `ulilflftnpyqzcgspfyg` | purple `#6b4c9a` |

The older `*.vercel.app` addresses still work, but the custom domains are canonical.

**Shared conventions**
- **One design system across all three apps.** Left sidebar, a big app-name header (PRIVATE EVENTS / DISTRIBUTION / LIVE MUSIC), cards, in-app confirm dialogs (never `window.confirm`), and a per-app accent color plus tab icon. Keep new UI consistent with it.
- **Reports use one shared exporter, `makeReportExporter`.** It is built on exceljs and jspdf-autotable and downloads Excel and PDF:
  - distribution and memberships: `lib/reportExport.js`
  - events: `public/report-export.js`, with the libraries in `public/vendor/`
- **The memberships app is the Google hub.** The other apps call its endpoints for Google Calendar sync and Gmail.
  - Calendars: Live Music (bookings), Private Events (events and house events), and Bandstand Deliveries (distribution).
  - Events have fixed calendar event IDs (`pe…`, `he…`, `dl…` plus hex), so a resync updates the existing event instead of duplicating it.
- **Database automation runs inside Supabase.** pg_net triggers and pg_cron jobs call app endpoints. They authenticate with shared secrets kept in DB secret tables (`private_event_secrets` / `app_secrets`) and in Vercel env vars.
- **Access control uses security-definer RPCs.** They are gated by `is_admin`, `has_events_access`, `has_music_access` and `pe_hook_secret_ok`. Staff roles are in `staff_roles` (`role`, `events_access`, `music_access`).
- **House events and live music are information only on the events calendar.** They never block a booking; Darby was explicit about this.
- **The Monday weekly summary email** goes out Monday at 8am ET (pg_cron `pe-weekly-summary`, `0 13 * * 1` UTC). It covers events, live music and distribution numbers. The sender is the events app's `api/weekly-summary.js`, which pulls distribution numbers from distribution's `/api/summary/weekly`.

**Rules for working on these repos**
- **Secrets never go in git.** Put them in Vercel env vars or the DB secret tables. Don't read or decrypt the memberships Vercel env vars; that was denied earlier.
- **Migrations live in `supabase/migrations/`.** Apply them in filename order before deploying code that depends on them. The live DB is ahead of any `schema.sql` file.
- **Work on a feature branch and open a PR.** Darby reviews and merges. PRs are created with `gh api repos/.../pulls` because GraphQL `gh pr create` is blocked in Claude sessions.
- **Test before opening a PR.** Use the local Playwright harnesses with a mocked Supabase. Build with `NEXT_PUBLIC_SUPABASE_URL=https://mock.supabase.co` so the mock routes match.
- **Write in Darby's voice.** Emails Darby sends follow the `my-writing-style` skill (direct, warm, no em-dashes).

---

## This app: Private Events

The staff app replaces Tripleseat for private events.

**Pages**
- `/` (`public/index.html` + `public/app.js`): the staff app:
  - pipeline (Lead → Proposal Sent → Booked …)
  - calendar with room/space conflict checks
  - proposals, BEOs, contracts, payments
  - reports, settings
- `/inquiry`: the public website inquiry form. Each submission becomes a Lead.
- `/proposal?t=…`: the client's private proposal page (review, sign, then pay via the Toast invoice link).
- `beo.html`: the clean, printable BEO page. On iPhone/iPad the button is "Print / Save PDF": `print()` does nothing in Home Screen apps and in-app browsers there, so it snapshots the sheet with the print styles at letter width (html2canvas, `beoPdfDoc`, built in the background after load), cuts it into letter pages at row/section boundaries, makes a PDF with jsPDF and opens the share sheet (`navigator.share` with the file; falls back to opening the PDF). `?print=1` auto-prints on desktop only. The app's Print BEO adds `&from=<event id>`, which shows a sticky "‹ Back to event" button (closes the pop-up on desktop, returns to `/#event-<id>` otherwise); on iPhone/iPad the app opens the BEO in the same window because a pop-up there has no way back. The no-share fallback opens the PDF in a new view instead of replacing the page.

**Front-end files (`public/`)**
- `core.js`: Supabase client and helpers.
- `app.js`: main UI and state. App state `S` is initialised here, and other scripts rely on it.
- `house.js`: house events and live music on the calendar (information only).
- `reports.js` + `report-export.js`: reports with date ranges and Excel/PDF downloads. Report constants are prefixed (`REP_BOOKED` …) to avoid clashing with app.js globals.
- `mail.js`: client email threads (two-way via the memberships Gmail endpoints), templates, document library.
- `import.js`: the one-time Tripleseat import.

**Serverless functions (`api/`)**
- `lead-notify.js`: new-lead notification.
- `beo-reminder.js`: BEO reminders. Sends a formatted HTML email (`beoEmailHtml`: logo header, Open the BEO / Open the event buttons, details grid with tap-to-call, allergies first in red, timeline and food & beverage tables, setup/music/bar/kitchen/staffing boxes, money with balance due) plus a structured plain-text version. Blank fields and empty sections (no timeline, no menu, no money) are left out of both. Logo: `public/logo-email.png` (PNG, since some mail apps don't show WebP). `_lib/mail.js` `send()` passes `html` to Gmail (memberships `/api/events-email/send`), Resend and SMTP.
- `weekly-summary.js`: the Monday summary email. There's a Preview and an "Email me a test" button in Settings → Weekly summary. Admins can trigger it; the cron hook uses `WEEKLY_SUMMARY_SECRET`.
- `payment-reminder.js`: client payment emails for Toast invoices. Staff path (Bearer): `{id, preview}` previews or sends the payment link and stamps `toast.linkSentAt`. Hook path (daily pg_cron `pe-pay-reminders`, 14:15 UTC, `x-hook-secret` = lead hook secret): one deposit reminder `payReminderDays` after the link if the deposit is still open, and one balance reminder when the balance due date is `payReminderDays` away. Stamps `payReminders.deposit` / `.balance` and logs to activity via `pe_payreminder_done`. Amounts use `core.js` `totals()`. Settings: `payReminderOn` (default off until Darby turns it on), `payReminderDays` (3).
- `_lib/mail.js`: sending.

**Booking & payments tab** (key `contract`, `tabContract` in app.js): a "Next step" bar with the one action to take, then four steps (proposal sent, contract signed, deposit, balance). Finished steps collapse to a checkmark line; only the current step is open; later steps are greyed. `bpState` / `bpNext` decide the stage. Money steps show a 3-part checklist (invoice linked, link emailed, payment), the invoice-link fields when no link is set, Toast matches, the preview-then-send email box, and "Paid another way? Record it" (the manual payment form, hidden until opened). Proposal emails go through `api/payment-reminder` with `kind:'proposal'` (the old copy-paste email box is gone); after a send the app marks the proposal sent. The balance link stamps `toast.balanceLinkSentAt`. Steps 1 and 2 have an optional "Add the Toast invoice link now" (`bpLinkFields`), so the proposal email and page carry the Pay button before signing; a proposal sent with the link stamps `toast.linkSentAt`.

**Toast payments:** the Booking & payments tab shows "Payments from Toast": online payments from the nightly Toast export (`pe_toast_payment_candidates`, reading `toast_export_rows` that the memberships app imports) that match the amount due and/or the client's email since the link went out. Staff click Record; the payment keeps `toastPaymentId` so it can't be matched twice. Matching is suggestion-only until we've seen how a real Toast invoice payment looks in the export.

**Build:** `node scripts/build.mjs` writes to `dist/`. `vercel.json` sets the build and the function config.

**Data:** the `private_events` and `private_event_settings` tables, plus email/document/house-event tables, all in the memberships Supabase project. Migrations are in `supabase/migrations/` (2026-11-17 onward). The latest are `20261125_house_events.sql` and `20261125b_weekly_summary.sql`, which add `weekly_summary_log`, the `pe_weekly_summary_*` functions and the cron job.

**Env vars (names only)**
- Supabase: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`
- Addresses: `APP_URL` (= https://events.bandstandbrewworks.com), `MEMBERSHIPS_URL` / `MEMBERS_APP_URL`, `DISTRIBUTION_URL`
- Shared secrets: `MEMBERSHIPS_MAIL_SECRET`, `LEAD_HOOK_SECRET`, `WEEKLY_SUMMARY_SECRET`
- Email: `RESEND_API_KEY`, `RESEND_FROM`, `EMAIL_FROM_NAME`, `SMTP_*`

**Testing:** a Playwright harness serves `dist/` against a mocked Supabase (`mock.js`, plus `mock_house.js` for house events). It lived in the session workspace, not this repo, so recreate it if needed: route `https://mock.supabase.co/**` to fixture JSON and screenshot each view.

**Phone layout (≤760px, end of `styles.css`):** the sidebar becomes a slim top bar (logo or ‹ Back on event/customer pages, + New) and a fixed bottom tab bar (Pipeline, Calendar, Events, House, More); More opens a sheet with the other sections, status and sign out (`phoneChrome` in app.js). Back uses `S.navStack`, filled by `go()` when an event or customer is opened (`goBack`). The calendar shows a day list (`calAgenda`, past days folded) instead of the month grid, with the key under "Key and filters". Tiles two per row, event tabs stick under the top bar, inputs 16px so iOS doesn't zoom. `body[data-view]` is set on render.

**Gotchas we've hit**
- Script load order matters. `house.js` once touched `S` before `app.js` defined it, so state init now lives in app.js.
- Global `const` names collide across the plain scripts. Prefix new globals.
- When retheming, don't write self-referencing CSS vars (`--ink: var(--ink)`).

## Change log
- PR #1: big PRIVATE EVENTS header, copper stripe and icon.
- PR #2: reports with date ranges, more reports, Excel/PDF.
- PR #3: house events and live music shown on the calendar, information only (never blocking).
- PR #4: Monday weekly summary email (events, live music, distribution).
- Custom domain events.bandstandbrewworks.com, with `APP_URL` updated.
- Toast payment flow: payment-link email with preview, daily deposit/balance reminders (off by default), and Toast payment matching on the Contract & payments tab (PR #6). Migration `20261209_toast_payments.sql` (applied; `pay_reminder_url` secret row inserted).
- Booking & payments tab: step-by-step layout with a Next step bar, proposal email sent from the app, manual payment form behind a link. Migration `20261209b_booking_steps.sql` (applied).
- House events → Google Calendar paced through `house_gcal_queue`: the trigger queues each change, `house_gcal_drain()` keeps at most 8 syncs in flight, settles responses, retries failures (6 tries), and runs every minute (pg_cron `house-gcal-drain`). Fixes repeating house events hitting Google's rate limit (Trivia w/Dan, 37 of 53 dates rejected). Migration `20261212_house_gcal_queue.sql` (applied).
- Email tracking: outbound event emails show ✓ Opened (time, count, mail app), "Sent · not opened yet", ⏳ Delivery delayed or ⚠ Not delivered (bounce reason) on the Emails tab; a toast appears when a bounce comes in (realtime UPDATE on `private_event_emails`). The client's proposal page calls `pe_proposal_viewed` (staff signed in don't count) and the app shows 👁 Viewed proposal on Booking & payments and the Emails tab (`private_event_proposal_views`, realtime). Tracking image and bounce detection live in the Membership Manager (`/api/events-email/o/<token>`, `lib/events-email-bounce.ts`). Migration `20261212b_email_tracking.sql` (applied).
- Phone layout: top bar with Back, bottom tab bar + More sheet, calendar day list, compact tiles, sticky event tabs.
- BEO on iPhone: Print / Save PDF builds a PDF and opens the share sheet (Print, Files, Messages).
- BEO iPhone PDF now matches the laptop print (logo, layout, page breaks): html2canvas snapshot instead of a separate table layout; `public/vendor/html2canvas.min.js` added.
- BEO Back button: Print BEO opens in place on iPhone with a sticky ‹ Back to event, so the phone never gets stuck on the BEO.
- BEO reminder email reformatted: HTML layout like the printed BEO (allergies first, buttons, tables), cleaner plain-text fallback.
- BEO reminder email leaves out blank fields and empty sections.
- Typed dates: a date box no longer saves (and re-renders) while it has focus. Browsers fire `change` at the first year digit (year 0002), which knocked the cursor out mid-typing. The change is held (`data-pending-date`) and applied on `focusout` through `onFieldChange`; calendar-picker changes made while the box isn't focused still save at once.
