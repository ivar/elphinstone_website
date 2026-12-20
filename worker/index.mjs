// The server side of the Harvest Share. Everything else on the site is static files; this Worker
// answers /api/harvest-share/*, the password-protected /admin/harvest-share pages, and a timer that
// runs every minute.
//
// It keeps members, payments and messages in a D1 database (worker/schema.sql), takes sign-ups from
// the website and the admin page, keeps to ten boxes a week, records payments entered by hand (cash,
// cheque, e-transfer; in as many parts as people like), and sends email (Resend) and texts (Twilio):
// confirmations, receipts, pickup reminders the day before each pickup, and messages written on the
// admin page. Texts sent to the farm's Twilio number show up on the admin page and are forwarded by email.
//
// Season settings (prices, dates, boxes a week, payment and reminder options) come from
// data/harvest_share.json, the same file the Hugo pages read. Secrets come from the Worker's
// environment (see README, "Harvest Share"):
//   ADMIN_PASSWORD                                      the admin pages
//   RESEND_API_KEY, EMAIL_FROM                          sending email
//   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM  sending and receiving texts
//   ADMIN_EMAIL                                         where farm notifications go (default: contactEmail)
//   SITE_URL                                            the site's address, for links in timer messages
//   HARVEST_SHARE_STATE                                 optional: force "teaser", "open" or "closed"
import config from "../data/harvest_share.json";

const API = "/api/harvest-share";
const ADMIN = "/admin/harvest-share";
const PAGE = "/harvest-share/";
const THANKS = "/harvest-share/thanks/";
const SEASON = config.season;
const TZ = "America/Vancouver";
const DAY = 24 * 60 * 60 * 1000;
const BATCH = 10; // messages sent per run; keeps each run well inside the Worker's request limits
const METHODS = { etransfer: "E-transfer", cheque: "Cheque", cash: "Cash", other: "Other" };

// ── Small helpers ────────────────────────────────────────────────────────────

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const redirect = (request, path, params = {}) => {
  const url = new URL(path, request.url);
  for (const [name, value] of Object.entries(params)) if (value != null) url.searchParams.set(name, value);
  return new Response(null, { status: 303, headers: { location: url.href, "cache-control": "no-store" } });
};

const backWithError = (request, code) => {
  const url = new URL(PAGE, request.url);
  url.searchParams.set("error", code);
  url.hash = "join";
  return new Response(null, { status: 303, headers: { location: url.href, "cache-control": "no-store" } });
};

const e = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export const dollars = (cents) =>
  (cents < 0 ? "-$" : "$") + (Math.abs(cents) / 100).toLocaleString("en-CA", { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 });
const toCents = (value) => {
  const amount = Number(String(value ?? "").replace(/[$,\s]/g, ""));
  return Number.isFinite(amount) ? Math.round(amount * 100) : NaN;
};
const clean = (value, max = 200) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const cleanText = (value, max = 2000) => String(value ?? "").replace(/\r\n/g, "\n").trim().slice(0, max);
const validEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
const isoDate = (value) => (/^\d{4}-\d{2}-\d{2}$/.test(value ?? "") ? value : null);

const longDate = (iso) =>
  new Date(iso + "T12:00:00Z").toLocaleDateString("en-CA", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
const shortDate = (iso) =>
  new Date(iso + "T12:00:00Z").toLocaleDateString("en-CA", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
const stamp = (ms) => (ms ? new Date(ms).toLocaleString("en-CA", { timeZone: TZ, dateStyle: "medium", timeStyle: "short" }) : "");
export const addDays = (iso, days) => new Date(Date.parse(iso + "T12:00:00Z") + days * DAY).toISOString().slice(0, 10);

// Today's date and the hour on the farm's clock.
export function localNow(ms) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

// A phone number in the +16045551234 form texts need. Takes a 10-digit North American number typed
// any way (brackets, dashes, dots, spaces, a leading 1 or +1). Returns null for anything else.
export function toE164(raw) {
  let digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.length === 11 && digits[0] === "1") digits = digits.slice(1);
  return digits.length === 10 ? "+1" + digits : null;
}

// A readable number as 604-555-1234, however it was typed.
export function tidyPhone(raw) {
  const e164 = toE164(raw);
  return e164 ? `${e164.slice(2, 5)}-${e164.slice(5, 8)}-${e164.slice(8)}` : String(raw ?? "").trim();
}

// Builds numbered SQL parameters: p(value) returns "?N" and remembers the value.
function params() {
  const values = [];
  const p = (value) => {
    values.push(value);
    return `?${values.length}`;
  };
  return { p, values };
}

// ── Season rules ─────────────────────────────────────────────────────────────

const shareKeys = Object.keys(config.shares).filter((key) => /^[a-z]+$/.test(key));
const weeklyKeys = shareKeys.filter((key) => !config.shares[key].everyOtherWeek);
const alternateKeys = shareKeys.filter((key) => config.shares[key].everyOtherWeek);
const sqlList = (keys) => (keys.length ? keys.map((key) => `'${key}'`).join(", ") : "''");
const isAlternate = (key) => alternateKeys.includes(key);
const shareName = (key) => config.shares[key]?.name ?? key;
const adminEmail = (env) => env.ADMIN_EMAIL || config.contactEmail;

// "teaser" (page only, no forms), "open" (sign-ups) or "closed" (season over). With "state": "auto"
// sign-ups stay open until the last pickup. HARVEST_SHARE_STATE in the environment overrides both.
export function seasonState(now, env = {}) {
  const fixed = env.HARVEST_SHARE_STATE || config.state;
  if (["teaser", "open", "closed"].includes(fixed)) return fixed;
  return now > Date.parse(config.lastPickup + "T23:59:59-07:00") ? "closed" : "open";
}

// Every pickup date of the season, a week apart.
export function pickupDates() {
  const dates = [];
  const last = Date.parse(config.lastPickup + "T12:00:00Z");
  for (let day = Date.parse(config.firstPickup + "T12:00:00Z"); day <= last; day += 7 * DAY) dates.push(new Date(day).toISOString().slice(0, 10));
  return dates;
}

// Every-other-week shares alternate: group A collects on the first pickup, group B a week later.
export const groupForDate = (date) => {
  const index = pickupDates().indexOf(date);
  return index < 0 ? null : index % 2 === 0 ? "A" : "B";
};

export function datesFor(shareKey, group) {
  const all = pickupDates();
  if (!isAlternate(shareKey)) return all;
  return all.filter((_, index) => index % 2 === (group === "B" ? 1 : 0));
}

const instalmentsOffered = (now) => config.payment.instalments && now < Date.parse(config.balanceDue + "T23:59:59-08:00");
const depositFor = (price) => Math.round((price * config.payment.depositPercent) / 100);
const dueNowFor = (member) => (member.payment_plan === "instalments" ? depositFor(member.price) : member.price);

// ── Places: ten boxes a week ─────────────────────────────────────────────────
//
// A weekly share needs a box every week; an every-other-week share needs one in its own group's
// weeks only. So in group A's weeks the farm packs (weekly shares + group A shares) boxes, and in
// group B's weeks (weekly shares + group B shares). Both must stay within boxesPerWeek.

const CAP = config.boxesPerWeek;

// Counts of active members by kind, leaving out one member (whose share is being changed).
function loadSql(p, exceptId = "") {
  const base = `FROM members WHERE season = ${p(SEASON)} AND status = 'active' AND id != ${p(exceptId)}`;
  return `SELECT
    (SELECT COUNT(*) ${base} AND share IN (${sqlList(weeklyKeys)})) AS f,
    (SELECT COUNT(*) ${base} AND share IN (${sqlList(alternateKeys)}) AND pickup_group = 'A') AS a,
    (SELECT COUNT(*) ${base} AND share IN (${sqlList(alternateKeys)}) AND pickup_group = 'B') AS b`;
}

export function placesFrom({ f, a, b }) {
  const groupA = Math.max(0, CAP - f - a);
  const groupB = Math.max(0, CAP - f - b);
  return { weekly: Math.max(0, CAP - f - Math.max(a, b)), alternate: groupA + groupB, groupA, groupB, f, a, b };
}

async function load(db) {
  const { p, values } = params();
  return db.prepare(loadSql(p)).bind(...values).first();
}

async function availability(db) {
  const counts = db ? await load(db) : { f: 0, a: 0, b: 0 };
  const places = placesFrom(counts);
  const shares = {};
  for (const key of shareKeys) shares[key] = { remaining: isAlternate(key) ? places.alternate : places.weekly };
  return { shares, remaining: places.weekly + places.alternate, places };
}

// Gives a member a place (or changes their share or group), only if the boxes allow it. The check
// and the change are one statement, so two sign-ups at the same moment can never both get the last
// box. Without a group, an every-other-week share goes to whichever group has more room.
// Returns true if the member now has the place.
async function takePlace(db, id, shareKey, group = null) {
  const { p, values } = params();
  const half = isAlternate(shareKey);
  const loadQuery = loadSql(p, id);
  const groupParam = half && group ? p(group) : null;
  const groupExpr = !half ? "NULL" : groupParam ?? "CASE WHEN l.a <= l.b THEN 'A' ELSE 'B' END";
  const needed = !half ? "MAX(l.a, l.b)" : groupParam ? `(CASE ${groupParam} WHEN 'A' THEN l.a ELSE l.b END)` : "MIN(l.a, l.b)";
  const sql = `UPDATE members SET status = 'active', share = ${p(shareKey)}, pickup_group = ${groupExpr}, cancelled_at = NULL
    FROM (${loadQuery}) AS l
    WHERE members.id = ${p(id)} AND l.f + ${needed} < ${p(CAP)}`;
  const result = await db.prepare(sql).bind(...values).run();
  return result.meta.changes === 1;
}

// ── Members and money ────────────────────────────────────────────────────────

const PAID = `COALESCE((SELECT SUM(amount) FROM payments WHERE payments.member_id = members.id AND voided_at IS NULL), 0)`;

const getMember = (db, id) => db.prepare(`SELECT members.*, ${PAID} AS paid FROM members WHERE id = ?`).bind(id).first();
const allMembers = async (db) =>
  (await db.prepare(`SELECT members.*, ${PAID} AS paid FROM members WHERE season = ? ORDER BY last_name COLLATE NOCASE, first_name COLLATE NOCASE`).bind(SEASON).all())
    .results;

const fullName = (m) => `${m.first_name} ${m.last_name}`.trim();
const owing = (m) => Math.max(0, m.price - (m.paid ?? 0));
const picksUpOn = (m, date) => m.status === "active" && (!isAlternate(m.share) || m.pickup_group === groupForDate(date));
const shareLabel = (m) => `${shareName(m.share)}${m.pickup_group ? ` (group ${m.pickup_group})` : ""}`;

// ── Message wording ──────────────────────────────────────────────────────────

const signOff = `\nQuestions? Reply to this email or write to ${config.contactEmail}.\n\nElphinstone Farm`;
const STOP = " Reply STOP to stop texts.";

const pickupLine = () =>
  `Pickup is at ${config.pickup.location}${config.pickup.window ? `, ${config.pickup.window}` : ". We will send the pickup time window before the season starts"}.`;

function howToPay(member) {
  const lines = {
    etransfer: config.payment.etransferEmail
      ? `E-transfer: send it to ${config.payment.etransferEmail}, with your name in the message.`
      : "E-transfer: reply to this email and we will send you the details.",
    cheque: `Cheque: make it payable to ${config.payment.chequePayableTo || "Elphinstone Farm"} and bring it to the farm, or ask us for our mailing address.`,
    cash: "Cash: at the farm. Reply to this email to arrange a time.",
  };
  const methods = config.payment.methods.filter((m) => lines[m]);
  methods.sort((x, y) => (x === member.preferred_method ? -1 : y === member.preferred_method ? 1 : 0));
  return methods.map((m) => `  ${lines[m]}`).join("\n");
}

function scheduleText(member) {
  const dates = datesFor(member.share, member.pickup_group);
  return [`Your ${dates.length} pickups:`, ...dates.map((date) => `  ${longDate(date)}`)].join("\n");
}

function paymentText(member, now = Date.now()) {
  const paid = member.paid ?? 0;
  const left = member.price - paid;
  if (left <= 0) return `Your share is paid in full (${dollars(member.price)}). Thank you.`;
  const due = addDays(localNow(now).date, config.payment.firstPaymentDays ?? 7);
  if (paid > 0) return `You have paid ${dollars(paid)} of ${dollars(member.price)}. The balance of ${dollars(left)} is due by ${longDate(config.balanceDue)}.`;
  if (member.payment_plan === "instalments") {
    const first = dueNowFor(member);
    return `Please pay the first instalment of ${dollars(first)} by ${longDate(due)}, and the balance of ${dollars(member.price - first)} by ${longDate(config.balanceDue)}.`;
  }
  return `Please pay the season price of ${dollars(member.price)} by ${longDate(due)}.`;
}

const channelsText = (m) =>
  [m.notify_email && "email", m.notify_sms && m.phone_e164 && "text"].filter(Boolean).join(" and ") || "";

function welcomeMessages(member) {
  const share = config.shares[member.share];
  const reminders = channelsText(member);
  return {
    email: {
      subject: `Welcome to the ${SEASON} Harvest Share`,
      body:
        `Hello ${member.first_name},\n\nThank you for joining the ${SEASON} Elphinstone Farm Harvest Share. ` +
        `Your ${share.name} (${share.frequency}${member.pickup_group ? `, pickup group ${member.pickup_group}` : ""}) is reserved for you.\n\n` +
        `PAYMENT\n${paymentText(member)}\n\nHow to pay:\n${howToPay(member)}\n\n` +
        `PICKUP\n${pickupLine()}\n${scheduleText(member)}\n\n` +
        (config.reminders.pickup && reminders ? `We will remind you by ${reminders} the day before each pickup.\n` : "") +
        signOff,
    },
    sms: `Elphinstone Farm: thanks ${member.first_name}! Your ${SEASON} ${share.name} is reserved. Payment and pickup details are in your email.${STOP}`,
  };
}

function waitlistMessages(member) {
  return {
    email: {
      subject: `You're on the ${SEASON} Harvest Share waitlist`,
      body:
        `Hello ${member.first_name},\n\nThank you for your interest in the ${SEASON} Elphinstone Farm Harvest Share. ` +
        `All our boxes for the ${shareName(member.share)} are spoken for at the moment, so we have put you on the waitlist.\n\n` +
        `If a place comes up, we will contact people on the waitlist in the order they joined. Being on the waitlist costs nothing.\n` +
        signOff,
    },
    sms: null,
  };
}

function receiptMessages(member, amount, method) {
  const left = owing(member);
  return {
    email: {
      subject: `Payment received: ${dollars(amount)}`,
      body:
        `Hello ${member.first_name},\n\nThank you. We received your payment of ${dollars(amount)} (${METHODS[method]?.toLowerCase() ?? method}) for your ${SEASON} ${shareName(member.share)}.\n\n` +
        (left > 0
          ? `You have paid ${dollars(member.paid)} of ${dollars(member.price)}. The balance of ${dollars(left)} is due by ${longDate(config.balanceDue)}.\n`
          : `Your share is now paid in full. See you at the first pickup on ${longDate(datesFor(member.share, member.pickup_group)[0])}.\n`) +
        signOff,
    },
    sms: `Elphinstone Farm: we received your payment of ${dollars(amount)}. ${left > 0 ? `Balance owing: ${dollars(left)}.` : "You're paid in full. Thank you!"}`,
  };
}

function reminderMessages(member, date) {
  const when = shortDate(date);
  const window = config.pickup.window ? `, ${config.pickup.window}` : "";
  return {
    email: {
      subject: `Harvest Share pickup ${when}`,
      body:
        `Hello ${member.first_name},\n\nA reminder that your harvest share box will be ready for pickup on ${when}${window}, at ${config.pickup.location}.\n\n` +
        (owing(member) > 0 ? `Balance owing on your share: ${dollars(owing(member))}.\n\n` : "") +
        `If you can't make it, you're welcome to send someone in your place.\n${signOff}`,
    },
    sms: `Elphinstone Farm: your harvest share box is ready for pickup ${when}${window} at ${config.pickup.location}.${STOP}`,
  };
}

// Fills {first_name}, {last_name}, {name}, {share}, {balance} into a message written on the admin page.
const personalise = (text, m) =>
  text.replace(/\{(first_name|last_name|name|share|balance)\}/g, (_, key) =>
    ({ first_name: m.first_name, last_name: m.last_name, name: fullName(m), share: shareName(m.share), balance: dollars(owing(m)) })[key],
  );

// ── Sending: everything goes through the deliveries queue ────────────────────

// Turns messages for one member into queue rows. With respectPrefs, an email goes only to members who
// asked for email and a text only to those who asked for texts.
function rowsFor(member, messages, kind, { respectPrefs = true, channels = ["email", "sms"], key = null, now = Date.now() } = {}) {
  const rows = [];
  if (channels.includes("email") && messages.email && member.email && (!respectPrefs || member.notify_email))
    rows.push({ member_id: member.id, kind, channel: "email", recipient: member.email, subject: messages.email.subject, body: messages.email.body });
  if (channels.includes("sms") && messages.sms && member.phone_e164 && (!respectPrefs || member.notify_sms))
    rows.push({ member_id: member.id, kind, channel: "sms", recipient: member.phone_e164, subject: null, body: messages.sms });
  for (const row of rows) {
    row.dedupe_key = key ? `${key}:${member.id}:${row.channel}` : null;
    row.created_at = now;
  }
  return rows;
}

const farmRow = (env, subject, body, now = Date.now()) => ({
  member_id: null, kind: "farm", channel: "email", recipient: adminEmail(env), subject, body, dedupe_key: null, created_at: now,
});

async function enqueue(db, rows) {
  if (!rows.length) return 0;
  const results = await db.batch(
    rows.map((r) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO deliveries (member_id, kind, channel, recipient, subject, body, status, dedupe_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
        )
        .bind(r.member_id, r.kind, r.channel, r.recipient, r.subject, r.body, r.dedupe_key, r.created_at),
    ),
  );
  return results.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
}

async function sendEmail(env, row) {
  if (!env.RESEND_API_KEY) return { status: "not-configured", detail: "RESEND_API_KEY is not set" };
  const res = await fetch(`${env.RESEND_API_BASE || "https://api.resend.com"}/emails`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: env.EMAIL_FROM || `Elphinstone Farm <${config.contactEmail}>`,
      to: [row.recipient],
      reply_to: config.contactEmail,
      subject: row.subject || "Elphinstone Farm",
      text: row.body,
    }),
  });
  const text = await res.text();
  if (res.ok) {
    let id = null;
    try {
      id = JSON.parse(text).id ?? null;
    } catch {}
    return { status: "sent", providerId: id };
  }
  return { status: res.status >= 500 || res.status === 429 ? "retry" : "failed", detail: `${res.status} ${text.slice(0, 300)}` };
}

const twilioReady = (env) => Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM);

async function sendSms(env, row, db) {
  if (!twilioReady(env)) return { status: "not-configured", detail: "Twilio is not set up" };
  const form = new URLSearchParams({ To: row.recipient, Body: row.body });
  if (env.TWILIO_FROM.startsWith("MG")) form.set("MessagingServiceSid", env.TWILIO_FROM);
  else form.set("From", env.TWILIO_FROM);
  const res = await fetch(`${env.TWILIO_API_BASE || "https://api.twilio.com"}/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: "POST",
    headers: { authorization: "Basic " + btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`), "content-type": "application/x-www-form-urlencoded" },
    body: form,
  });
  let data = {};
  try {
    data = await res.json();
  } catch {}
  if (res.ok) return { status: "sent", providerId: data.sid ?? null };
  // 21610: the person replied STOP. Stop texting them until they reply START.
  if (data.code === 21610) {
    await db.prepare("UPDATE members SET notify_sms = 0 WHERE phone_e164 = ?").bind(row.recipient).run();
    return { status: "failed", detail: "This number has replied STOP to the farm's texts." };
  }
  return { status: res.status >= 500 || res.status === 429 ? "retry" : "failed", detail: `${res.status} ${data.code ?? ""} ${data.message ?? ""}`.trim().slice(0, 300) };
}

// Sends the next few queued messages. Each row is claimed in one statement before it is sent, so two
// runs at the same moment never send the same message twice.
export async function processQueue(env, limit = BATCH) {
  const db = env.DB;
  const now = Date.now();
  const { results } = await db
    .prepare(
      `UPDATE deliveries SET status = 'sending', attempts = attempts + 1, sent_at = ?1
       WHERE id IN (SELECT id FROM deliveries WHERE status = 'queued' ORDER BY id LIMIT ?2) RETURNING *`,
    )
    .bind(now, limit)
    .all();
  if (!results.length) return 0;
  const updates = [];
  for (const row of results) {
    let outcome;
    try {
      outcome = row.channel === "sms" ? await sendSms(env, row, db) : await sendEmail(env, row);
    } catch (err) {
      outcome = { status: "retry", detail: String(err.message ?? err).slice(0, 300) };
    }
    const status = outcome.status === "retry" ? (row.attempts < 3 ? "queued" : "failed") : outcome.status;
    updates.push(
      db
        .prepare("UPDATE deliveries SET status = ?, detail = ?, provider_id = ?, sent_at = ? WHERE id = ?")
        .bind(status, outcome.detail ?? null, outcome.providerId ?? null, Date.now(), row.id),
    );
  }
  await db.batch(updates);
  return results.length;
}

// Queues the day-before pickup reminders. Runs every minute from the reminder hour on; the dedupe
// key means each member gets each reminder once, including people who join that evening.
export async function queueReminders(env, now = Date.now()) {
  if (!config.reminders?.pickup) return 0;
  const { date, hour } = localNow(now);
  if (hour < config.reminders.hour) return 0;
  const target = addDays(date, config.reminders.daysBefore ?? 1);
  if (!groupForDate(target)) return 0;
  const members = (await allMembers(env.DB)).filter((m) => picksUpOn(m, target));
  const rows = members.flatMap((m) => rowsFor(m, reminderMessages(m, target), "reminder", { key: `reminder:${target}`, now }));
  return enqueue(env.DB, rows);
}

// A message that was being sent when a run stopped half-way: don't risk sending it twice.
async function tidyQueue(db, now = Date.now()) {
  await db
    .prepare("UPDATE deliveries SET status = 'failed', detail = 'Interrupted while sending; check before sending again.' WHERE status = 'sending' AND sent_at < ?")
    .bind(now - 10 * 60 * 1000)
    .run();
}

// ── Public API ───────────────────────────────────────────────────────────────

async function status(env) {
  const now = Date.now();
  const { shares, remaining, places } = await availability(env.DB);
  return json({
    season: SEASON,
    state: seasonState(now, env),
    live: Boolean(env.DB),
    instalments: instalmentsOffered(now),
    shares,
    remaining,
    groups: { A: places.groupA, B: places.groupB },
  });
}

async function formData(request) {
  const type = request.headers.get("content-type") ?? "";
  if (!type.includes("application/x-www-form-urlencoded") && !type.includes("multipart/form-data")) return null;
  return request.formData();
}

// Reads and checks the member fields shared by the website form and the admin page.
// Returns { member } or { error }.
function readMemberForm(form, now) {
  const share = clean(form.get("share"), 20);
  const member = {
    first_name: clean(form.get("first_name"), 80),
    last_name: clean(form.get("last_name"), 80),
    email: clean(form.get("email"), 200).toLowerCase(),
    phone: clean(form.get("phone"), 40),
    notify_email: form.get("notify_email") ? 1 : 0,
    notify_sms: form.get("notify_sms") ? 1 : 0,
    share,
    payment_plan: form.get("plan") === "instalments" && config.payment.instalments ? "instalments" : "full",
    preferred_method: config.payment.methods.includes(form.get("method")) ? form.get("method") : null,
  };
  // The phone number is optional, but one that was typed has to be readable, and texts need one.
  member.phone_e164 = toE164(member.phone);
  if (!member.first_name || !member.last_name || !validEmail(member.email) || !shareKeys.includes(share)) return { error: "details" };
  if (member.phone && !member.phone_e164) return { error: "phone" };
  if (member.notify_sms && !member.phone_e164) return { error: "sms-phone" };
  member.phone = tidyPhone(member.phone);
  return { member };
}

async function insertMember(db, member, { source, now, termsAccepted }) {
  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO members (id, season, first_name, last_name, email, phone, phone_e164, notify_email, notify_sms, share, status, price,
         payment_plan, preferred_method, notes, source, terms_accepted_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waitlist', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id, SEASON, member.first_name, member.last_name, member.email, member.phone, member.phone_e164, member.notify_email, member.notify_sms,
      member.share, member.price ?? Math.round(config.shares[member.share].price * 100), member.payment_plan, member.preferred_method,
      member.notes ?? null, source, termsAccepted ? now : null, now,
    )
    .run();
  return id;
}

function farmNotice(env, origin, m) {
  return farmRow(
    env,
    m.status === "active" ? `Harvest Share sign-up: ${fullName(m)}, ${shareLabel(m)}` : `Harvest Share waitlist: ${fullName(m)}, ${shareName(m.share)}`,
    `${fullName(m)}\n${m.email}\n${m.phone}\nShare: ${shareLabel(m)}\nStatus: ${m.status}\nPayment: ${m.payment_plan}${m.preferred_method ? `, ${m.preferred_method}` : ""}\n` +
      `Reminders: ${channelsText(m) || "none"}\n\n${origin}${ADMIN}/member?id=${m.id}`,
  );
}

// The sign-up form on /harvest-share/. Takes a place if the boxes allow; otherwise puts the person
// on the waitlist. No payment is taken online: the farm records payments on the admin page.
async function register(request, env, ctx) {
  const form = await formData(request);
  if (!form) return json({ error: "expected a form" }, 400);
  if (form.get("website")) return backWithError(request, "details"); // a field people can't see; only bots fill it in
  const db = env.DB;
  const now = Date.now();
  if (seasonState(now, env) !== "open") return backWithError(request, "closed");
  const { member, error } = readMemberForm(form, now);
  if (error) return backWithError(request, error);
  if (form.get("terms_shown") && !form.get("terms")) return backWithError(request, "terms");
  if (!instalmentsOffered(now)) member.payment_plan = "full";

  const existing = await db
    .prepare("SELECT id FROM members WHERE season = ? AND email = ? AND share = ? AND status IN ('active', 'waitlist')")
    .bind(SEASON, member.email, member.share)
    .first();
  if (existing) return backWithError(request, "already-registered");

  const id = await insertMember(db, member, { source: "web", now, termsAccepted: Boolean(form.get("terms")) });
  await takePlace(db, id, member.share);
  const saved = await getMember(db, id);
  const origin = new URL(request.url).origin;
  const messages = saved.status === "active" ? welcomeMessages(saved) : waitlistMessages(saved);
  // The welcome email carries the payment details, so it goes to everyone; the text only to people who asked for texts.
  await enqueue(db, [
    ...rowsFor(saved, messages, saved.status === "active" ? "confirmation" : "waitlist", { respectPrefs: false, channels: ["email"], now }),
    ...rowsFor(saved, messages, "confirmation", { channels: ["sms"], now }),
    farmNotice(env, origin, saved),
  ]);
  ctx.waitUntil(processQueue(env));
  return redirect(request, THANKS, { s: saved.status === "active" ? "registered" : "waitlist", ref: id });
}

// What the thank-you page shows after a sign-up. The id in the link is long and random.
async function confirmation(request, env) {
  const id = new URL(request.url).searchParams.get("ref") ?? "";
  const m = id ? await getMember(env.DB, id) : null;
  if (!m || m.season !== SEASON) return json({ error: "not found" }, 404);
  const first = m.payment_plan === "instalments" ? dueNowFor(m) : m.price;
  return json({
    firstName: m.first_name,
    status: m.status,
    share: shareName(m.share),
    pickupGroup: m.pickup_group,
    price: dollars(m.price),
    dueNow: dollars(first),
    balance: m.payment_plan === "instalments" ? dollars(m.price - first) : null,
    balanceDue: longDate(config.balanceDue),
    payment: paymentText(m),
    howToPay: howToPay(m).split("\n").map((line) => line.trim()),
    pickupDates: m.status === "active" ? datesFor(m.share, m.pickup_group).map(longDate) : [],
    reminders: channelsText(m),
  });
}

// Twilio's signature: HMAC-SHA1 of the full address plus every form field (sorted by name), keyed
// with the auth token, base64-encoded.
export async function twilioSignatureOk(url, fields, signature, token) {
  if (!signature || !token) return false;
  const data = url + [...fields].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => k + v).join("");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  const expected = btoa(String.fromCharCode(...mac));
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

// A text sent to the farm's number. Twilio itself answers STOP/START; we keep the member's settings
// in step, save the message for the admin page and forward it by email.
async function smsInbound(request, env, ctx) {
  const form = await formData(request);
  if (!form) return new Response("expected a form", { status: 400 });
  const fields = [...form.entries()].map(([k, v]) => [k, String(v)]);
  const url = env.TWILIO_WEBHOOK_URL || request.url;
  if (!(await twilioSignatureOk(url, fields, request.headers.get("x-twilio-signature"), env.TWILIO_AUTH_TOKEN)))
    return new Response("forbidden", { status: 403 });
  const db = env.DB;
  const now = Date.now();
  const from = clean(form.get("From"), 20);
  const body = cleanText(form.get("Body"), 1600);
  const word = body.trim().toUpperCase();
  const member = await db
    .prepare("SELECT * FROM members WHERE phone_e164 = ? AND season = ? ORDER BY (status = 'active') DESC, created_at DESC LIMIT 1")
    .bind(from, SEASON)
    .first();
  if (["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "OPTOUT", "REVOKE"].includes(word))
    await db.prepare("UPDATE members SET notify_sms = 0 WHERE phone_e164 = ?").bind(from).run();
  else if (["START", "UNSTOP", "YES"].includes(word)) await db.prepare("UPDATE members SET notify_sms = 1 WHERE phone_e164 = ?").bind(from).run();
  const saved = await db
    .prepare("INSERT OR IGNORE INTO inbox (from_number, member_id, body, provider_id, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(from, member?.id ?? null, body, clean(form.get("MessageSid"), 64) || null, now)
    .run();
  if (saved.meta.changes) {
    const origin = new URL(request.url).origin;
    await enqueue(db, [
      farmRow(env, `Text from ${member ? fullName(member) : from}`, `${member ? `${fullName(member)} (${from})` : from} wrote:\n\n${body}\n\nReply by text from the admin page: ${origin}${ADMIN}/messages`, now),
    ]);
    ctx.waitUntil(processQueue(env));
  }
  return new Response("<Response></Response>", { headers: { "content-type": "text/xml" } });
}

// ── Admin pages ──────────────────────────────────────────────────────────────

function adminAllowed(request, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Basic ")) return false;
  let given = "";
  try {
    given = atob(header.slice(6)).split(":").slice(1).join(":");
  } catch {
    return false;
  }
  if (given.length !== env.ADMIN_PASSWORD.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ env.ADMIN_PASSWORD.charCodeAt(i);
  return diff === 0;
}

// Browsers send the saved admin password with any request to the site, so a form on another site
// could post to the admin pages. Only accept forms posted from this site.
function sameOrigin(request) {
  const origin = request.headers.get("origin");
  if (origin) return origin === new URL(request.url).origin;
  const site = request.headers.get("sec-fetch-site");
  return !site || site === "same-origin" || site === "none";
}

const html = (body) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });

function layout(title, body, { note, active } = {}) {
  const nav = [
    ["", "Members"],
    ["/new", "Add a member"],
    ["/pickups", "Pickup lists"],
    ["/messages", "Messages"],
  ]
    .map(([path, label]) => `<a href="${ADMIN}${path}"${active === path ? ' aria-current="page"' : ""}>${label}</a>`)
    .join("");
  return html(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${e(title)} · Harvest Share ${SEASON}</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;color:#233;margin:0;background:#f8f4e9}
header{background:#244333;color:#fff;padding:.75rem 1.5rem;display:flex;flex-wrap:wrap;gap:.5rem 1.5rem;align-items:center}
header strong{font-size:1.1rem;margin-right:1rem}header a{color:#fff;text-decoration:none;padding:.2rem 0}header a[aria-current]{border-bottom:3px solid #e8b931}
main{padding:1.5rem;max-width:1200px;margin:0 auto}
h1,h2{color:#244333}h2{margin-top:2.2rem}
table{border-collapse:collapse;width:100%;background:#fff}th,td{border:1px solid #cfd6cf;padding:.45rem .6rem;text-align:left;vertical-align:top}
th{background:#e7ece4}td.num,th.num{text-align:right;white-space:nowrap}.scroll{overflow-x:auto}
.note{background:#fff;border-left:6px solid #244333;padding:.75rem 1rem}.warn{border-left-color:#c0392b}
.cards{display:flex;flex-wrap:wrap;gap:1rem}.cards>div{background:#fff;padding:.75rem 1rem;border:1px solid #cfd6cf;border-radius:.5rem;min-width:11rem}
.cards b{display:block;font-size:1.6rem;color:#244333}
form.inline{display:inline}fieldset{border:1px solid #cfd6cf;background:#fff;margin:0 0 1rem;padding:.75rem 1rem}
label{display:block;margin:.35rem 0}input[type=text],input[type=email],input[type=tel],input[type=date],select,textarea{font:inherit;padding:.3rem .4rem;max-width:100%}
textarea{width:100%;min-height:7rem}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(15rem,1fr));gap:0 1.5rem}
button{font:inherit;padding:.35rem .9rem;cursor:pointer;background:#244333;color:#fff;border:0;border-radius:.3rem}button.plain{background:#e7ece4;color:#233}button.danger{background:#a6241c}
.no{color:#a6241c}.yes{color:#1c6b36}.muted{color:#667}small{color:#556}
.tag{display:inline-block;padding:0 .4rem;border-radius:.3rem;background:#e7ece4;font-size:.85rem}.tag.owing{background:#fde8e4}.tag.paid{background:#dff1e2}
@media print{header,form,.noprint{display:none}main{padding:0}body{background:#fff}}
</style></head><body>
<header><strong>Harvest Share ${SEASON}</strong>${nav}</header>
<main>${note ? `<p class="note" role="status">${e(note)}</p>` : ""}${body}</main></body></html>`);
}

const checkbox = (name, label, checked) => `<label><input type="checkbox" name="${name}" value="yes"${checked ? " checked" : ""}> ${label}</label>`;
const select = (name, options, current) =>
  `<select name="${name}" id="${name}">${options.map(([value, label]) => `<option value="${e(value)}"${value === current ? " selected" : ""}>${e(label)}</option>`).join("")}</select>`;
const methodOptions = (allowOther) => Object.entries(METHODS).filter(([k]) => allowOther || k !== "other");

// The fields of the add and edit forms. With lockShare the share is shown but can't be changed
// (the edit form, for now); the server ignores a changed share on an edit as well.
function memberFields(m = {}, { lockShare = false } = {}) {
  return `<div class="grid">
  <label>First name <input type="text" name="first_name" required maxlength="80" value="${e(m.first_name)}"></label>
  <label>Last name <input type="text" name="last_name" required maxlength="80" value="${e(m.last_name)}"></label>
  <label>Email <input type="email" name="email" required maxlength="200" value="${e(m.email)}"></label>
  <label>Phone (optional) <input type="tel" name="phone" maxlength="40" placeholder="604-555-0123" value="${e(m.phone)}"></label>
  </div>
  <fieldset><legend>Reminders and messages</legend>${checkbox("notify_email", "By email", m.notify_email ?? 1)}${checkbox("notify_sms", "By text", m.notify_sms)}</fieldset>
  <div class="grid">
  ${
    lockShare
      ? `<label>Share <input type="text" value="${e(`${shareName(m.share)} (${config.shares[m.share].frequency})`)}" disabled><input type="hidden" name="share" value="${e(m.share)}"></label>`
      : `<label>Share ${select("share", shareKeys.map((k) => [k, `${shareName(k)} (${config.shares[k].frequency})`]), m.share)}</label>`
  }
  <label>Pickup group (every-other-week shares) ${select("group", [["", "Whichever has room"], ["A", "Group A (starts " + shortDate(pickupDates()[0]) + ")"], ["B", "Group B (starts " + shortDate(pickupDates()[1] ?? pickupDates()[0]) + ")"]], m.pickup_group ?? "")}</label>
  <label>Payment plan ${select("plan", [["full", "In full"], ...(config.payment.instalments ? [["instalments", `${config.payment.depositPercent}% now, balance by ${shortDate(config.balanceDue)}`]] : [])], m.payment_plan)}</label>
  <label>Paying by ${select("method", [["", "Not said"], ...config.payment.methods.map((k) => [k, METHODS[k]])], m.preferred_method ?? "")}</label>
  </div>
  <label>Notes (for the farm only)<textarea name="notes" maxlength="2000">${e(m.notes)}</textarea></label>`;
}

async function dashboard(request, env) {
  const db = env.DB;
  const note = new URL(request.url).searchParams.get("note");
  const members = await allMembers(db);
  const { places } = await availability(db);
  const active = members.filter((m) => m.status === "active");
  const waiting = members.filter((m) => m.status === "waitlist").sort((x, y) => x.created_at - y.created_at);
  const cancelled = members.filter((m) => m.status === "cancelled");
  const today = localNow(Date.now()).date;
  const next = pickupDates().find((d) => d >= today);
  const nextCount = next ? active.filter((m) => picksUpOn(m, next)).length : 0;
  const total = active.reduce((n, m) => n + m.price, 0);
  const received = members.reduce((n, m) => n + m.paid, 0);
  const outstanding = active.reduce((n, m) => n + owing(m), 0);
  const setup = [
    ["Email (Resend)", Boolean(env.RESEND_API_KEY)],
    ["Texts (Twilio)", twilioReady(env)],
    ["E-transfer address", Boolean(config.payment.etransferEmail)],
  ];

  const row = (m) => {
    const left = owing(m);
    return `<tr><td><a href="${ADMIN}/member?id=${e(m.id)}">${e(m.last_name)}, ${e(m.first_name)}</a></td>
      <td>${e(shareName(m.share))}${m.pickup_group ? ` <span class="tag">${m.pickup_group}</span>` : ""}</td>
      <td><a href="mailto:${e(m.email)}">${e(m.email)}</a>${m.phone ? `<br><a href="tel:${e(m.phone_e164 ?? m.phone)}">${e(m.phone)}</a>` : ""}</td>
      <td>${[m.notify_email ? "Email" : "", m.notify_sms ? "Text" : ""].filter(Boolean).join(", ") || '<span class="no">none</span>'}</td>
      <td class="num">${dollars(m.price)}</td><td class="num">${dollars(m.paid)}</td>
      <td class="num">${left > 0 ? `<span class="tag owing">${dollars(left)}</span>` : '<span class="tag paid">paid</span>'}</td>
      <td>${e(m.preferred_method ? METHODS[m.preferred_method] : "")}${m.payment_plan === "instalments" ? "<br><small>instalments</small>" : ""}</td>
      <td><a href="${ADMIN}/member?id=${e(m.id)}#payments">Record payment</a><br><a href="${ADMIN}/member?id=${e(m.id)}#edit">Edit</a></td></tr>`;
  };

  return layout(
    "Members",
    `<h1>Members</h1>
<div class="cards">
  <div>Weekly places left<b>${places.weekly}</b></div>
  <div>Every-other-week places left<b>${places.alternate}</b><small>group A ${places.groupA}, group B ${places.groupB}</small></div>
  <div>Members<b>${active.length}</b><small>${active.filter((m) => !isAlternate(m.share)).length} weekly, ${places.a} in group A, ${places.b} in group B</small></div>
  <div>Next pickup${next ? `<b>${nextCount} of ${CAP}</b><small>boxes on ${e(shortDate(next))} (group ${groupForDate(next)})</small>` : "<b>–</b><small>season over</small>"}</div>
  <div>Waitlist<b>${waiting.length}</b></div>
  <div>Received<b>${dollars(received)}</b><small>of ${dollars(total)}; ${dollars(outstanding)} outstanding</small></div>
</div>
<p class="muted">${setup.map(([label, ok]) => `${e(label)}: <strong class="${ok ? "yes" : "no"}">${ok ? "set up" : "not set up"}</strong>`).join(" · ")} · Sign-up page: <strong>${e(seasonState(Date.now(), env))}</strong></p>

<h2>Members (${active.length})</h2>
<p><a href="${ADMIN}/new">Add a member</a> · <a href="${ADMIN}/export.csv?what=members">Download members (CSV)</a> · <a href="${ADMIN}/export.csv?what=payments">Download payments (CSV)</a></p>
<div class="scroll"><table><tr><th>Name</th><th>Share</th><th>Contact</th><th>Reminders</th><th class="num">Price</th><th class="num">Paid</th><th class="num">Balance</th><th>Paying by</th><th></th></tr>
${active.map(row).join("") || `<tr><td colspan="9">Nobody yet.</td></tr>`}</table></div>

<h2>Waitlist (${waiting.length})</h2>
<div class="scroll"><table><tr><th>Name</th><th>Wants</th><th>Contact</th><th>Joined</th><th></th></tr>
${
  waiting
    .map(
      (m) => `<tr><td><a href="${ADMIN}/member?id=${e(m.id)}">${e(fullName(m))}</a></td><td>${e(shareName(m.share))}</td>
  <td>${e(m.email)}<br>${e(m.phone)}</td><td>${e(stamp(m.created_at))}</td>
  <td><form method="post" action="${ADMIN}/action" class="inline"><input type="hidden" name="action" value="place"><input type="hidden" name="id" value="${e(m.id)}"><input type="hidden" name="welcome" value="yes"><button>Give a place and send the welcome</button></form></td></tr>`,
    )
    .join("") || `<tr><td colspan="5">Nobody waiting.</td></tr>`
}</table></div>

${
  cancelled.length
    ? `<details><summary><h2 style="display:inline">Cancelled (${cancelled.length})</h2></summary><div class="scroll"><table><tr><th>Name</th><th>Share</th><th class="num">Paid</th><th>Cancelled</th></tr>
${cancelled.map((m) => `<tr><td><a href="${ADMIN}/member?id=${e(m.id)}">${e(fullName(m))}</a></td><td>${e(shareName(m.share))}</td><td class="num">${dollars(m.paid)}</td><td>${e(stamp(m.cancelled_at))}</td></tr>`).join("")}
</table></div></details>`
    : ""
}`,
    { note, active: "" },
  );
}

async function memberPage(request, env) {
  const db = env.DB;
  const url = new URL(request.url);
  const m = await getMember(db, url.searchParams.get("id") ?? "");
  if (!m) return layout("Not found", "<h1>No such member</h1>");
  const payments = (await db.prepare("SELECT * FROM payments WHERE member_id = ? ORDER BY received_on, id").bind(m.id).all()).results;
  const sent = (await db.prepare("SELECT * FROM deliveries WHERE member_id = ? ORDER BY id DESC LIMIT 30").bind(m.id).all()).results;
  const texts = (await db.prepare("SELECT * FROM inbox WHERE member_id = ? ORDER BY id DESC LIMIT 20").bind(m.id).all()).results;
  const left = owing(m);
  const today = localNow(Date.now()).date;
  const hidden = `<input type="hidden" name="id" value="${e(m.id)}">`;
  const statusText = { active: "Member", waitlist: "On the waitlist", cancelled: "Cancelled" }[m.status];

  return layout(
    fullName(m),
    `<h1>${e(fullName(m))} <span class="tag">${statusText}</span></h1>
<p>${e(shareLabel(m))} · ${dollars(m.price)} · paid ${dollars(m.paid)} · ${left > 0 ? `<strong class="no">${dollars(left)} owing</strong>` : '<strong class="yes">paid in full</strong>'} · joined ${e(stamp(m.created_at))} (${m.source === "admin" ? "added here" : "website"})</p>
${m.phone_e164 || !m.phone ? "" : '<p class="note warn">This phone number can\'t receive texts as written. It needs all 10 digits.</p>'}

<h2 id="payments">Payments</h2>
<div class="scroll"><table><tr><th>Received</th><th class="num">Amount</th><th>Method</th><th>Reference</th><th>Note</th><th></th></tr>
${
  payments
    .map(
      (p) => `<tr${p.voided_at ? ' class="muted"' : ""}><td>${e(p.received_on)}</td><td class="num">${p.voided_at ? `<s>${dollars(p.amount)}</s>` : dollars(p.amount)}</td>
  <td>${e(METHODS[p.method] ?? p.method)}</td><td>${e(p.reference)}</td><td>${e(p.note)}${p.voided_at ? ` <small>(voided ${e(stamp(p.voided_at))})</small>` : ""}</td>
  <td>${p.voided_at ? "" : `<form method="post" action="${ADMIN}/action" class="inline" onsubmit="return confirm('Void this payment? It will no longer count.')">${hidden}<input type="hidden" name="action" value="void"><input type="hidden" name="payment" value="${p.id}"><button class="plain">Void</button></form>`}</td></tr>`,
    )
    .join("") || `<tr><td colspan="6">No payments yet.</td></tr>`
}</table></div>
<form method="post" action="${ADMIN}/action"><fieldset><legend>Record a payment</legend>${hidden}<input type="hidden" name="action" value="pay">
<div class="grid">
<label>Amount ($) <input type="text" name="amount" inputmode="decimal" required value="${left > 0 ? (left / 100).toFixed(2).replace(/\.00$/, "") : ""}"></label>
<label>Method ${select("pay_method", methodOptions(true), m.preferred_method ?? "etransfer")}</label>
<label>Received on <input type="date" name="received_on" value="${today}" required></label>
<label>Reference <input type="text" name="reference" maxlength="80" placeholder="cheque no., e-transfer ref."></label>
</div>
<label>Note <input type="text" name="note" maxlength="200" style="width:100%"></label>
${checkbox("receipt", "Send a receipt (by the member's chosen email/text)", true)}
<button>Record payment</button> <small>For a refund, enter a negative amount.</small></fieldset></form>

<h2 id="edit">Edit details</h2>
<form method="post" action="${ADMIN}/action">${hidden}<input type="hidden" name="action" value="update">
${memberFields(m, { lockShare: true })}
<label>Season price ($) <input type="text" name="price" inputmode="decimal" value="${(m.price / 100).toFixed(2).replace(/\.00$/, "")}"></label>
<button>Save changes</button> <small>The share is fixed. A change of pickup group is only saved if the boxes allow it.</small></form>

<h2>Membership</h2>
${
  m.status === "active"
    ? `<form method="post" action="${ADMIN}/action" onsubmit="return confirm('Cancel ${e(fullName(m))}\\'s membership and free their place? Refunds are made separately.')">${hidden}<input type="hidden" name="action" value="cancel"><button class="danger">Cancel membership</button></form>`
    : `<form method="post" action="${ADMIN}/action">${hidden}<input type="hidden" name="action" value="place">${checkbox("welcome", "Send the welcome email and text", m.status === "waitlist")}<button>Give ${e(m.first_name)} a place</button></form>
       ${m.status === "waitlist" ? `<form method="post" action="${ADMIN}/action" style="margin-top:.5rem">${hidden}<input type="hidden" name="action" value="cancel"><button class="plain">Remove from the waitlist</button></form>` : ""}`
}

<h2>Send ${e(m.first_name)} a message</h2>
<form method="post" action="${ADMIN}/action" onsubmit="return confirm('Send this now?')">${hidden}<input type="hidden" name="action" value="send"><input type="hidden" name="audience" value="member:${e(m.id)}"><input type="hidden" name="send_id" value="${crypto.randomUUID()}">
${checkbox("channel_email", `Email (${e(m.email)})`, m.notify_email)}${checkbox("channel_sms", `Text (${e(m.phone || "no phone number")})`, m.notify_sms && m.phone_e164)}
<label>Email subject <input type="text" name="subject" maxlength="150" style="width:100%"></label>
<label>Message <textarea name="body" required maxlength="1600" data-count></textarea></label><small data-counter></small>
<p><button>Send now</button></p></form>

<h2>Messages</h2>
<div class="scroll"><table><tr><th>When</th><th>Kind</th><th>To</th><th>Message</th><th>Result</th></tr>
${[
  ...texts.map((t) => ({ when: t.created_at, html: `<td>Text from them</td><td>${e(t.from_number)}</td><td>${e(t.body)}</td><td></td>` })),
  ...sent.map((d) => ({ when: d.created_at, html: `<td>${e(d.kind)} · ${d.channel === "sms" ? "text" : "email"}</td><td>${e(d.recipient)}</td><td>${d.subject ? `<strong>${e(d.subject)}</strong><br>` : ""}<small>${e(d.body.slice(0, 160))}${d.body.length > 160 ? "…" : ""}</small></td><td>${e(d.status)}${d.detail ? `<br><small>${e(d.detail)}</small>` : ""}</td>` })),
]
  .sort((x, y) => y.when - x.when)
  .map((r) => `<tr><td>${e(stamp(r.when))}</td>${r.html}</tr>`)
  .join("") || `<tr><td colspan="5">None yet.</td></tr>`}
</table></div>
${counterScript}`,
    { note: url.searchParams.get("note") },
  );
}

const counterScript = `<script>
document.querySelectorAll("[data-count]").forEach(function (box) {
  var out = box.closest("form").querySelector("[data-counter]");
  function update() { var n = box.value.length; out.textContent = n + " characters" + (n > 160 ? " (a text this long is sent as " + Math.ceil(n / 153) + " parts)" : ""); }
  box.addEventListener("input", update); update();
});
</script>`;

function newMemberPage(request) {
  return layout(
    "Add a member",
    `<h1>Add a member</h1>
<p>For people who sign up in person or by phone. If there's no room for the share they want, they go on the waitlist.</p>
<form method="post" action="${ADMIN}/action"><input type="hidden" name="action" value="add">
${memberFields({ notify_email: 1, payment_plan: "full" })}
${checkbox("welcome", "Send the welcome email (payment and pickup details) and, if they chose texts, a text", true)}
<p><button>Add member</button></p></form>`,
    { note: new URL(request.url).searchParams.get("note"), active: "/new" },
  );
}

async function pickupsPage(request, env) {
  const url = new URL(request.url);
  const dates = pickupDates();
  const today = localNow(Date.now()).date;
  const date = dates.includes(url.searchParams.get("date")) ? url.searchParams.get("date") : (dates.find((d) => d >= today) ?? dates[dates.length - 1]);
  const members = (await allMembers(env.DB)).filter((m) => picksUpOn(m, date));
  return layout(
    "Pickup list",
    `<h1>Pickup list: ${e(longDate(date))}</h1>
<form method="get" class="noprint"><label>Date ${select("date", dates.map((d) => [d, `${shortDate(d)} (group ${groupForDate(d)})`]), date)}</label> <button>Show</button> <button type="button" class="plain" onclick="print()">Print</button></form>
<p><strong>${members.length} of ${CAP} boxes</strong>: ${members.filter((m) => !isAlternate(m.share)).length} weekly, ${members.length - members.filter((m) => !isAlternate(m.share)).length} from group ${groupForDate(date)}.</p>
<div class="scroll"><table><tr><th style="width:3rem">Picked up</th><th>Name</th><th>Share</th><th>Phone</th><th class="num">Owing</th><th>Notes</th></tr>
${members.map((m) => `<tr><td>☐</td><td>${e(m.last_name)}, ${e(m.first_name)}</td><td>${e(shareLabel(m))}</td><td>${e(m.phone)}</td><td class="num">${owing(m) > 0 ? dollars(owing(m)) : ""}</td><td>${e(m.notes ?? "")}</td></tr>`).join("") || `<tr><td colspan="6">Nobody picks up on this date.</td></tr>`}
</table></div>`,
    { active: "/pickups" },
  );
}

// Who a message on the Messages page goes to.
function audiences() {
  const today = localNow(Date.now()).date;
  const next = pickupDates().find((d) => d >= today);
  return [
    ["active", "All members"],
    ...(next ? [[`pickup:${next}`, `Everyone picking up on ${shortDate(next)}`]] : []),
    ...weeklyKeys.map((k) => [`share:${k}`, `${shareName(k)} members`]),
    ...(alternateKeys.length ? [["group:A", "Every-other-week, group A"], ["group:B", "Every-other-week, group B"]] : []),
    ["owing", "Members with a balance owing"],
    ["waitlist", "The waitlist"],
  ];
}

function inAudience(m, audience) {
  const [kind, value] = audience.split(":");
  if (kind === "member") return m.id === value;
  if (kind === "waitlist") return m.status === "waitlist";
  if (m.status !== "active") return false;
  if (kind === "active") return true;
  if (kind === "pickup") return picksUpOn(m, value);
  if (kind === "share") return m.share === value;
  if (kind === "group") return isAlternate(m.share) && m.pickup_group === value;
  if (kind === "owing") return owing(m) > 0;
  return false;
}

async function messagesPage(request, env) {
  const db = env.DB;
  const url = new URL(request.url);
  const sent = (await db.prepare("SELECT deliveries.*, members.first_name, members.last_name FROM deliveries LEFT JOIN members ON members.id = deliveries.member_id ORDER BY deliveries.id DESC LIMIT 60").all()).results;
  const texts = (await db.prepare("SELECT inbox.*, members.first_name, members.last_name FROM inbox LEFT JOIN members ON members.id = inbox.member_id ORDER BY inbox.id DESC LIMIT 30").all()).results;
  const queued = (await db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE status = 'queued'").first()).n;
  return layout(
    "Messages",
    `<h1>Messages</h1>
${twilioReady(env) ? "" : '<p class="note warn">Texts are not set up yet (Twilio), so texts are recorded below but not sent.</p>'}
${env.RESEND_API_KEY ? "" : '<p class="note warn">Email is not set up yet (Resend), so emails are recorded below but not sent.</p>'}
<form method="post" action="${ADMIN}/action" onsubmit="return confirm('Send this message now?')"><input type="hidden" name="action" value="send"><input type="hidden" name="send_id" value="${crypto.randomUUID()}">
<fieldset><legend>Send a message now</legend>
<label>To ${select("audience", audiences(), "active")}</label>
${checkbox("channel_email", "By email, to people who chose email", true)}${checkbox("channel_sms", "By text, to people who chose texts", true)}
<label>Email subject <input type="text" name="subject" maxlength="150" style="width:100%" placeholder="Harvest Share update"></label>
<label>Message <textarea name="body" required maxlength="1600" data-count></textarea></label><small data-counter></small>
<p><small>You can write {first_name}, {name}, {share} or {balance} and each person sees their own. Texts start with "Elphinstone Farm:" and end with how to stop them.</small></p>
<button>Send now</button></fieldset></form>
<p class="muted">Pickup reminders go out automatically ${config.reminders.pickup ? `at ${config.reminders.hour}:00 the day before each pickup` : "(switched off in the season settings)"}.${queued ? ` ${queued} message${queued === 1 ? " is" : "s are"} waiting to go out.` : ""}</p>

<h2>Texts received</h2>
<div class="scroll"><table><tr><th>When</th><th>From</th><th>Message</th></tr>
${texts.map((t) => `<tr><td>${e(stamp(t.created_at))}</td><td>${t.member_id ? `<a href="${ADMIN}/member?id=${e(t.member_id)}">${e(t.first_name)} ${e(t.last_name)}</a><br>` : ""}${e(t.from_number)}</td><td>${e(t.body)}</td></tr>`).join("") || `<tr><td colspan="3">None yet.</td></tr>`}
</table></div>

<h2>Sent</h2>
<p><a href="${ADMIN}/export.csv?what=deliveries">Download (CSV)</a></p>
<div class="scroll"><table><tr><th>When</th><th>Kind</th><th>To</th><th>Message</th><th>Result</th></tr>
${sent.map((d) => `<tr><td>${e(stamp(d.created_at))}</td><td>${e(d.kind)} · ${d.channel === "sms" ? "text" : "email"}</td><td>${d.member_id ? `<a href="${ADMIN}/member?id=${e(d.member_id)}">${e(d.first_name)} ${e(d.last_name)}</a><br>` : ""}<small>${e(d.recipient)}</small></td><td>${d.subject ? `<strong>${e(d.subject)}</strong><br>` : ""}<small>${e(d.body.slice(0, 160))}${d.body.length > 160 ? "…" : ""}</small></td><td>${e(d.status)}${d.detail ? `<br><small>${e(d.detail)}</small>` : ""}</td></tr>`).join("") || `<tr><td colspan="5">Nothing sent yet.</td></tr>`}
</table></div>
${counterScript}`,
    { note: url.searchParams.get("note"), active: "/messages" },
  );
}

const csvCell = (value) => {
  let text = String(value ?? "");
  if (/^[=+\-@]/.test(text)) text = "'" + text; // so a spreadsheet never runs it as a formula
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};
const csv = (rows, filename) =>
  new Response(rows.map((row) => row.map(csvCell).join(",")).join("\n") + "\n", {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${filename}"`, "cache-control": "no-store" },
  });

async function adminExport(request, env) {
  const db = env.DB;
  const what = new URL(request.url).searchParams.get("what");
  if (what === "payments") {
    const { results } = await db
      .prepare("SELECT payments.*, members.first_name, members.last_name FROM payments JOIN members ON members.id = payments.member_id WHERE members.season = ? ORDER BY received_on, payments.id")
      .bind(SEASON)
      .all();
    return csv(
      [["Received", "First name", "Last name", "Amount", "Method", "Reference", "Note", "Voided"], ...results.map((p) => [p.received_on, p.first_name, p.last_name, (p.amount / 100).toFixed(2), METHODS[p.method] ?? p.method, p.reference, p.note, p.voided_at ? stamp(p.voided_at) : ""])],
      `harvest-share-${SEASON}-payments.csv`,
    );
  }
  if (what === "deliveries") {
    const { results } = await db.prepare("SELECT * FROM deliveries ORDER BY id").all();
    return csv([["When", "Kind", "Channel", "To", "Subject", "Message", "Result", "Detail"], ...results.map((d) => [stamp(d.created_at), d.kind, d.channel, d.recipient, d.subject, d.body, d.status, d.detail])], `harvest-share-${SEASON}-messages.csv`);
  }
  const members = await allMembers(db);
  return csv(
    [
      ["Status", "First name", "Last name", "Email", "Phone", "Email reminders", "Text reminders", "Share", "Pickup group", "Price", "Paid", "Balance", "Payment plan", "Paying by", "Notes", "Joined", "Source"],
      ...members.map((m) => [m.status, m.first_name, m.last_name, m.email, m.phone, m.notify_email ? "yes" : "no", m.notify_sms ? "yes" : "no", shareName(m.share), m.pickup_group, (m.price / 100).toFixed(2), (m.paid / 100).toFixed(2), (owing(m) / 100).toFixed(2), m.payment_plan, m.preferred_method ? METHODS[m.preferred_method] : "", m.notes, stamp(m.created_at), m.source]),
    ],
    `harvest-share-${SEASON}-members.csv`,
  );
}

async function adminAction(request, env, ctx) {
  const db = env.DB;
  const form = await formData(request);
  if (!form) return new Response("expected a form", { status: 400 });
  const action = form.get("action");
  const id = clean(form.get("id"), 64);
  const now = Date.now();
  const origin = new URL(request.url).origin;
  const back = (note, path = id ? `${ADMIN}/member` : ADMIN) => redirect(request, path, { id: id || null, note });

  if (action === "add") {
    const { member, error } = readMemberForm(form, now);
    if (error) return redirect(request, `${ADMIN}/new`, { note: { details: "Please fill in the name, a valid email and the share.", phone: "That phone number couldn't be read. It needs all 10 digits.", "sms-phone": "Texts need a phone number. Add one, or untick text reminders." }[error] });
    member.notes = cleanText(form.get("notes"));
    const newId = await insertMember(db, member, { source: "admin", now, termsAccepted: false });
    const group = isAlternate(member.share) && ["A", "B"].includes(form.get("group")) ? form.get("group") : null;
    const placed = await takePlace(db, newId, member.share, group);
    const saved = await getMember(db, newId);
    if (form.get("welcome")) {
      const messages = placed ? welcomeMessages(saved) : waitlistMessages(saved);
      await enqueue(db, [...rowsFor(saved, messages, placed ? "confirmation" : "waitlist", { respectPrefs: false, channels: ["email"], now }), ...rowsFor(saved, messages, "confirmation", { channels: ["sms"], now })]);
      ctx.waitUntil(processQueue(env));
    }
    return redirect(request, `${ADMIN}/member`, { id: newId, note: placed ? `${fullName(saved)} added: ${shareLabel(saved)}.` : `There's no room for that share, so ${fullName(saved)} is on the waitlist.` });
  }

  const m = id ? await getMember(db, id) : null;
  if (!m && action !== "send") return back("No such member.", ADMIN);

  if (action === "update") {
    form.set("share", m.share); // the share can't be changed on an edit, whatever the form says
    const { member, error } = readMemberForm(form, now);
    if (error) return back({ details: "Please fill in the name, a valid email and the share.", phone: "That phone number couldn't be read. It needs all 10 digits.", "sms-phone": "Texts need a phone number. Add one, or untick text reminders." }[error]);
    const price = toCents(form.get("price"));
    await db
      .prepare(
        `UPDATE members SET first_name = ?, last_name = ?, email = ?, phone = ?, phone_e164 = ?, notify_email = ?, notify_sms = ?, payment_plan = ?,
           preferred_method = ?, notes = ?, price = ? WHERE id = ?`,
      )
      .bind(member.first_name, member.last_name, member.email, member.phone, member.phone_e164, member.notify_email, member.notify_sms, member.payment_plan,
        member.preferred_method, cleanText(form.get("notes")), Number.isFinite(price) && price >= 0 ? price : m.price, id)
      .run();
    const group = isAlternate(member.share) && ["A", "B"].includes(form.get("group")) ? form.get("group") : null;
    const moving = member.share !== m.share || (isAlternate(member.share) && group && group !== m.pickup_group);
    if (!moving) return back("Saved.");
    if (m.status !== "active") {
      await db.prepare("UPDATE members SET share = ? WHERE id = ?").bind(member.share, id).run();
      return back("Saved.");
    }
    const ok = await takePlace(db, id, member.share, group);
    const saved = await getMember(db, id);
    return back(ok ? `Saved. ${fullName(saved)} now has a ${shareLabel(saved)}.` : "The other details were saved, but there's no room for that change of share or group.");
  }

  if (action === "pay") {
    const amount = toCents(form.get("amount"));
    const method = Object.keys(METHODS).includes(form.get("pay_method")) ? form.get("pay_method") : "other";
    const date = isoDate(form.get("received_on")) ?? localNow(now).date;
    if (!Number.isFinite(amount) || amount === 0) return back("Enter the amount received.");
    await db
      .prepare("INSERT INTO payments (member_id, amount, method, received_on, reference, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(id, amount, method, date, clean(form.get("reference"), 80) || null, clean(form.get("note"), 200) || null, now)
      .run();
    const saved = await getMember(db, id);
    if (form.get("receipt") && amount > 0) {
      await enqueue(db, rowsFor(saved, receiptMessages(saved, amount, method), "receipt", { now }));
      ctx.waitUntil(processQueue(env));
    }
    return back(`Recorded ${dollars(amount)}. ${owing(saved) > 0 ? `${dollars(owing(saved))} still owing.` : "Paid in full."}`);
  }

  if (action === "void") {
    await db.prepare("UPDATE payments SET voided_at = ? WHERE id = ? AND member_id = ? AND voided_at IS NULL").bind(now, Number(form.get("payment")), id).run();
    return back("Payment voided.");
  }

  if (action === "cancel") {
    await db.prepare("UPDATE members SET status = 'cancelled', cancelled_at = ? WHERE id = ?").bind(now, id).run();
    return back(m.status === "waitlist" ? "Removed from the waitlist." : `Cancelled. The place is free again.${m.paid > 0 ? ` They have paid ${dollars(m.paid)}; record any refund as a negative payment.` : ""}`);
  }

  if (action === "place") {
    if (m.status === "active") return back("Already a member.");
    const placed = await takePlace(db, id, m.share);
    if (!placed) return back(`There's no room for a ${shareName(m.share)} right now.`);
    const saved = await getMember(db, id);
    if (form.get("welcome")) {
      const messages = welcomeMessages(saved);
      await enqueue(db, [...rowsFor(saved, messages, "confirmation", { respectPrefs: false, channels: ["email"], now }), ...rowsFor(saved, messages, "confirmation", { channels: ["sms"], now })]);
      ctx.waitUntil(processQueue(env));
    }
    return back(`${fullName(saved)} now has a ${shareLabel(saved)}.${form.get("welcome") ? " Welcome message sent." : ""}`);
  }

  if (action === "send") {
    const audience = clean(form.get("audience"), 80);
    const subject = clean(form.get("subject"), 150) || `Elphinstone Farm Harvest Share`;
    const body = cleanText(form.get("body"), 1600);
    const channels = [form.get("channel_email") && "email", form.get("channel_sms") && "sms"].filter(Boolean);
    const single = audience.startsWith("member:");
    const path = single ? `${ADMIN}/member` : `${ADMIN}/messages`;
    if (!body || !channels.length) return redirect(request, path, { id: single ? audience.slice(7) : null, note: "Write a message and choose email, text or both." });
    const recipients = (await allMembers(db)).filter((member) => inAudience(member, audience));
    const sendId = clean(form.get("send_id"), 64) || crypto.randomUUID();
    const rows = recipients.flatMap((member) =>
      rowsFor(
        member,
        {
          email: { subject: personalise(subject, member), body: personalise(body, member) + `\n\nElphinstone Farm\n${config.contactEmail}` },
          sms: `Elphinstone Farm: ${personalise(body, member)}${STOP}`,
        },
        "message",
        // A message to one person goes by whichever way the farm chose; a group message respects each person's choice.
        { respectPrefs: !single, channels, key: `message:${sendId}`, now },
      ),
    );
    const added = await enqueue(db, rows);
    ctx.waitUntil(processQueue(env));
    const emails = rows.filter((r) => r.channel === "email").length;
    const smses = rows.length - emails;
    const note = added
      ? `Sending ${emails} email${emails === 1 ? "" : "s"} and ${smses} text${smses === 1 ? "" : "s"}${recipients.length > 1 ? ` to ${recipients.length} people` : ""}. Anything not sent in the first few seconds goes out within a minute or two.`
      : rows.length
        ? "That message was already sent."
        : "Nobody in that group has chosen that way of hearing from us.";
    return redirect(request, path, { id: single ? audience.slice(7) : null, note });
  }

  return back("Unknown action.");
}

async function admin(request, env, ctx, path) {
  if (!env.ADMIN_PASSWORD) return new Response("The admin pages are switched off until ADMIN_PASSWORD is set.", { status: 503 });
  if (!adminAllowed(request, env)) return new Response("Sign in to continue.", { status: 401, headers: { "www-authenticate": 'Basic realm="Harvest Share admin", charset="UTF-8"' } });
  if (!env.DB) return new Response("The database isn't connected.", { status: 503 });
  const sub = path.slice(ADMIN.length).replace(/\/$/, "");
  if (request.method === "POST") {
    if (sub !== "/action") return new Response("Not found", { status: 404 });
    if (!sameOrigin(request)) return new Response("Forms can only be sent from this site.", { status: 403 });
    return adminAction(request, env, ctx);
  }
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
  if (sub === "") return dashboard(request, env);
  if (sub === "/member") return memberPage(request, env);
  if (sub === "/new") return newMemberPage(request);
  if (sub === "/pickups") return pickupsPage(request, env);
  if (sub === "/messages") return messagesPage(request, env);
  if (sub === "/export.csv") return adminExport(request, env);
  return new Response("Not found", { status: 404 });
}

// ── Routing ──────────────────────────────────────────────────────────────────

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === ADMIN || pathname.startsWith(ADMIN + "/")) return await admin(request, env, ctx, pathname);
      if (pathname.startsWith(API + "/")) {
        const route = `${request.method} ${pathname.slice(API.length)}`;
        if (route === "GET /status") return await status(env);
        if (!env.DB) return request.method === "POST" ? backWithError(request, "unavailable") : json({ error: "unavailable" }, 503);
        if (route === "POST /register") return await register(request, env, ctx);
        if (route === "GET /confirmation") return await confirmation(request, env);
        if (route === "POST /sms") return await smsInbound(request, env, ctx);
        return json({ error: "not found" }, 404);
      }
    } catch (err) {
      console.error("harvest share:", err.stack ?? err);
      if (pathname.endsWith("/sms")) return new Response("error", { status: 500 }); // Twilio tries again
      if (request.method === "POST" && pathname.startsWith(API)) return backWithError(request, "unavailable");
      return json({ error: "unavailable" }, 500);
    }
    return env.ASSETS.fetch(request);
  },

  // Every minute: queue any pickup reminders that are due, then send what's waiting.
  async scheduled(controller, env, ctx) {
    if (!env.DB) return;
    ctx.waitUntil(
      (async () => {
        await tidyQueue(env.DB);
        await queueReminders(env);
        await processQueue(env);
      })(),
    );
  },
};
