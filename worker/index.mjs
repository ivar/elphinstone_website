// The server side of the Harvest Share pages. Everything else on the site is static files;
// this Worker only answers /api/harvest-share/* and /admin/harvest-share*, and the daily timer.
//
// It keeps the priority list, the waitlist and the memberships in a D1 database (worker/schema.sql),
// enforces the share limits, starts card payments on Stripe's hosted checkout (no card details ever
// touch this site), listens for Stripe's payment notifications, sends the emails and serves the
// password-protected admin page.
//
// Season settings (prices, limits, dates) come from data/harvest_share.json, the same file the
// Hugo pages read. Secrets come from the Worker's environment (see README, "Harvest Share"):
//   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET   card payments
//   RESEND_API_KEY, EMAIL_FROM                 sending email
//   ADMIN_PASSWORD                             the admin page
//   ADMIN_EMAIL                                where farm notifications go (default: contactEmail)
//   HARVEST_SHARE_STATE                        optional: force "priority", "open" or "closed"
import config from "../data/harvest_share.json";

const API = "/api/harvest-share";
const ADMIN = "/admin/harvest-share";
const PAGE = "/harvest-share/";
const THANKS = "/harvest-share/thanks/";
const SEASON = config.season;
const DAY = 24 * 60 * 60 * 1000;
const STRIPE_MIN_SESSION_MINUTES = 31; // Stripe won't expire a checkout sooner than 30 minutes

// ── Small helpers ────────────────────────────────────────────────────────────

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const redirect = (request, path, params = {}) => {
  const url = new URL(path, request.url);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return new Response(null, { status: 303, headers: { location: url.href, "cache-control": "no-store" } });
};

const backWithError = (request, code) => {
  const url = new URL(PAGE, request.url);
  url.searchParams.set("error", code);
  url.hash = "join";
  return new Response(null, { status: 303, headers: { location: url.href, "cache-control": "no-store" } });
};

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const dollars = (cents) => "$" + (cents / 100).toLocaleString("en-CA", { minimumFractionDigits: cents % 100 ? 2 : 0 });
const cents = (amount) => Math.round(amount * 100);
const clean = (value, max = 200) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const validEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

const longDate = (iso) =>
  new Date(iso + "T12:00:00Z").toLocaleDateString("en-CA", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
const shortDate = (iso) => new Date(iso + "T12:00:00Z").toLocaleDateString("en-CA", { month: "long", day: "numeric", timeZone: "UTC" });
const stamp = (ms) => (ms ? new Date(ms).toLocaleString("en-CA", { timeZone: "America/Vancouver", dateStyle: "medium", timeStyle: "short" }) : "");

const balanceDueAt = Date.parse(config.balanceDue + "T23:59:59-08:00");

// Rows that take up a place right now: paid memberships, and holds that haven't run out.
const active = (now, table = "memberships") =>
  `(${table}.status = 'confirmed' OR (${table}.status IN ('held', 'pending') AND ${table}.expires_at > ${Number(now)}))`;

// ── Season rules ─────────────────────────────────────────────────────────────

// "priority" (list only, no payment), "open" (registration) or "closed" (season over).
// With "state": "auto" in the settings the page opens by itself at registrationOpens.
// HARVEST_SHARE_STATE in the Worker's environment overrides both, for trying a state out on staging.
export function seasonState(now, env = {}) {
  const fixed = env.HARVEST_SHARE_STATE || config.state;
  if (["priority", "open", "closed"].includes(fixed)) return fixed;
  if (now > Date.parse(config.lastPickup + "T23:59:59-07:00")) return "closed";
  return now < Date.parse(config.registrationOpens) ? "priority" : "open";
}

// Every pickup date of the season, a week apart.
export function pickupDates() {
  const dates = [];
  const last = Date.parse(config.lastPickup + "T12:00:00Z");
  for (let day = Date.parse(config.firstPickup + "T12:00:00Z"); day <= last; day += 7 * DAY) dates.push(new Date(day).toISOString().slice(0, 10));
  return dates;
}

// The dates one member collects on. Every-other-week shares alternate: group A starts on the
// first pickup, group B a week later.
export function datesFor(shareKey, group) {
  const all = pickupDates();
  if (!config.shares[shareKey]?.everyOtherWeek) return all;
  return all.filter((_, index) => index % 2 === (group === "B" ? 1 : 0));
}

const instalmentsOffered = (now) => config.payment.instalments && now < balanceDueAt;
const depositFor = (share) => Math.round((cents(share.price) * config.payment.depositPercent) / 100);

function paymentMethods(env) {
  const methods = [];
  if (config.payment.card && env.STRIPE_SECRET_KEY) methods.push("card");
  if (config.payment.etransfer && config.payment.etransferEmail) methods.push("etransfer");
  return methods;
}

// Places left in each share, never more than the places left overall.
async function availability(db, now) {
  const taken = {};
  let total = 0;
  if (db) {
    const { results } = await db
      .prepare(`SELECT share, COUNT(*) AS n FROM memberships WHERE season = ? AND ${active(now)} GROUP BY share`)
      .bind(SEASON)
      .all();
    for (const row of results) {
      taken[row.share] = row.n;
      total += row.n;
    }
  }
  const shares = {};
  for (const [key, share] of Object.entries(config.shares)) {
    shares[key] = { limit: share.limit, remaining: Math.max(0, Math.min(share.limit - (taken[key] ?? 0), config.capacity - total)) };
  }
  return { shares, remaining: Math.max(0, config.capacity - total) };
}

async function count(db, type, now) {
  await db
    .prepare("INSERT INTO events (day, type, count) VALUES (?, ?, 1) ON CONFLICT (day, type) DO UPDATE SET count = count + 1")
    .bind(new Date(now).toISOString().slice(0, 10), type)
    .run();
}

// ── Email ────────────────────────────────────────────────────────────────────

// Sends a plain-text email through Resend and keeps a record in the outbox table either way,
// so nothing is lost if email isn't set up yet or a send fails.
async function sendEmail(env, to, subject, body) {
  let status = "not-configured";
  let detail = null;
  if (env.RESEND_API_KEY) {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          from: env.EMAIL_FROM || `Elphinstone Farm <${config.contactEmail}>`,
          to: [to],
          reply_to: config.contactEmail,
          subject,
          text: body,
        }),
      });
      status = res.ok ? "sent" : "failed";
      if (!res.ok) detail = `${res.status} ${(await res.text()).slice(0, 300)}`;
    } catch (err) {
      status = "failed";
      detail = String(err.message ?? err).slice(0, 300);
    }
  }
  await env.DB.prepare("INSERT INTO outbox (recipient, subject, body, status, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(to, subject, body, status, detail, Date.now())
    .run();
  return status === "sent";
}

const adminEmail = (env) => env.ADMIN_EMAIL || config.contactEmail;
const signOff = `\nQuestions? Reply to this email or write to ${config.contactEmail}.\n\nElphinstone Farm`;

const pickupLine = () =>
  `Pickup is at ${config.pickup.location}${config.pickup.window ? `, ${config.pickup.window}` : ". We will send the pickup time window and instructions before the season starts"}.`;

function scheduleText(member) {
  const share = config.shares[member.share];
  const dates = datesFor(member.share, member.pickup_group);
  const lines = [`Your ${dates.length} pickups (${share.frequency}${member.pickup_group ? `, group ${member.pickup_group}` : ""}):`];
  for (const date of dates) lines.push(`  ${longDate(date)}`);
  return lines.join("\n");
}

function balanceText(member, origin, env) {
  const owing = member.price - member.amount_paid;
  if (owing <= 0) return "Your share is paid in full.";
  const lines = [`Balance of ${dollars(owing)} is due by ${longDate(config.balanceDue)}.`];
  if (config.payment.card && env.STRIPE_SECRET_KEY) lines.push(`Pay the balance by card: ${origin}${API}/balance?token=${member.balance_token}`);
  if (config.payment.etransfer && config.payment.etransferEmail) lines.push(`Or send an e-transfer to ${config.payment.etransferEmail}.`);
  return lines.join("\n");
}

async function sendConfirmation(env, member, origin, amount) {
  const share = config.shares[member.share];
  await sendEmail(
    env,
    member.email,
    `Your ${SEASON} ${share.name} is confirmed`,
    `Hello ${member.name},\n\nThank you. Your ${SEASON} Elphinstone Farm ${share.name} is confirmed.\n\n` +
      `Payment received: ${dollars(amount)} (${member.method === "card" ? "card" : "e-transfer"})\n` +
      `Season price: ${dollars(member.price)}\n${balanceText(member, origin, env)}\n\n` +
      `${scheduleText(member)}\n\n${pickupLine()}\n${signOff}`,
  );
  await sendEmail(
    env,
    adminEmail(env),
    `Harvest Share: ${share.name} confirmed for ${member.name}`,
    `${member.name} <${member.email}>, ${member.phone}\n${share.name}${member.pickup_group ? `, group ${member.pickup_group}` : ""}\n` +
      `Paid ${dollars(amount)} of ${dollars(member.price)} by ${member.method}.\n\n${origin}${ADMIN}`,
  );
}

// ── Stripe ───────────────────────────────────────────────────────────────────

// Starts a hosted checkout for one payment and returns Stripe's session ({ id, url }).
async function createCheckout(env, request, member, kind, amount) {
  const origin = new URL(request.url).origin;
  const share = config.shares[member.share];
  const label = kind === "balance" ? "balance" : member.plan === "instalment" ? "first instalment" : "full season";
  const form = new URLSearchParams({
    mode: "payment",
    client_reference_id: member.id,
    customer_email: member.email,
    success_url: `${origin}${THANKS}?s=${kind === "balance" ? "balance" : "paid"}&ref=${member.id}`,
    cancel_url: `${origin}${PAGE}?error=cancelled#join`,
    expires_at: String(Math.floor(Date.now() / 1000) + STRIPE_MIN_SESSION_MINUTES * 60),
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "cad",
    "line_items[0][price_data][unit_amount]": String(amount),
    "line_items[0][price_data][product_data][name]": `${SEASON} ${share.name}, ${label}`,
    "metadata[membership_id]": member.id,
    "metadata[kind]": kind,
    "payment_intent_data[description]": `Elphinstone Farm ${SEASON} ${share.name} (${label})`,
  });
  const res = await fetch(`${env.STRIPE_API_BASE || "https://api.stripe.com"}/v1/checkout/sessions`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "content-type": "application/x-www-form-urlencoded" },
    body: form,
  });
  if (!res.ok) throw new Error(`Stripe answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");

// True if the notification really comes from Stripe (and isn't an old one replayed).
export async function stripeSignatureOk(body, header, secret, now = Date.now()) {
  const parts = Object.fromEntries((header ?? "").split(",").map((part) => part.split("=").map((s) => s.trim())));
  const signatures = (header ?? "").split(",").filter((p) => p.trim().startsWith("v1=")).map((p) => p.trim().slice(3));
  if (!parts.t || !signatures.length || Math.abs(now / 1000 - Number(parts.t)) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${parts.t}.${body}`)));
  return signatures.some((given) => {
    if (given.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
    return diff === 0;
  });
}

// ── Recording a payment ──────────────────────────────────────────────────────

// Counts one payment towards a membership, exactly once however often we are told about it.
// All the steps run as a single database transaction:
//   - a payment on a confirmed membership (the balance) just adds to the amount paid;
//   - a registration payment confirms the membership if its hold is still good;
//   - if the hold had run out, it confirms only if there is still room;
//   - otherwise the membership is flagged "review" so a person can sort it out (refund or fit in).
async function applyPayment(env, origin, { paymentId, membershipId, kind, method, amount }) {
  const db = env.DB;
  const now = Date.now();
  const member = await db.prepare("SELECT * FROM memberships WHERE id = ?").bind(membershipId).first();
  if (!member) return { unknown: true };
  const share = config.shares[member.share];
  const unseen = "NOT EXISTS (SELECT 1 FROM payments WHERE payments.id = ?)";
  const confirm = "status = 'confirmed', amount_paid = amount_paid + ?, confirmed_at = ?, expires_at = NULL";
  const others = (extra) =>
    `(SELECT COUNT(*) FROM memberships m2 WHERE m2.season = memberships.season AND m2.id != memberships.id ${extra} AND ${active(now, "m2")})`;
  const inGroup = (group) =>
    `(SELECT COUNT(*) FROM memberships m2 WHERE m2.season = memberships.season AND m2.share = memberships.share AND m2.status = 'confirmed' AND m2.pickup_group = '${group}')`;

  const statements = [
    db.prepare(`UPDATE memberships SET amount_paid = amount_paid + ? WHERE id = ? AND status IN ('confirmed', 'review') AND ${unseen}`).bind(amount, membershipId, paymentId),
    db
      .prepare(`UPDATE memberships SET ${confirm} WHERE id = ? AND status IN ('held', 'pending') AND expires_at > ? AND ${unseen}`)
      .bind(amount, now, membershipId, now, paymentId),
    db
      .prepare(
        `UPDATE memberships SET ${confirm} WHERE id = ? AND status IN ('held', 'pending', 'released') AND ${unseen}
         AND ${others("AND m2.share = memberships.share")} < ? AND ${others("")} < ?`,
      )
      .bind(amount, now, membershipId, paymentId, share.limit, config.capacity),
    db
      .prepare(`UPDATE memberships SET status = 'review', amount_paid = amount_paid + ?, expires_at = NULL WHERE id = ? AND status IN ('held', 'pending', 'released', 'cancelled') AND ${unseen}`)
      .bind(amount, membershipId, paymentId),
    // Every-other-week shares: join whichever pickup group has fewer members, so the weeks stay even.
    db
      .prepare(
        `UPDATE memberships SET pickup_group = CASE WHEN ${inGroup("A")} <= ${inGroup("B")} THEN 'A' ELSE 'B' END
         WHERE id = ? AND status = 'confirmed' AND pickup_group IS NULL AND ? = 1`,
      )
      .bind(membershipId, share.everyOtherWeek ? 1 : 0),
    db.prepare("INSERT OR IGNORE INTO payments (id, membership_id, kind, method, amount, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(paymentId, membershipId, kind, method, amount, now),
  ];
  const [added, held, reclaimed, review, , recorded] = (await db.batch(statements)).map((result) => result.meta.changes);
  if (!recorded) return { duplicate: true };

  const updated = await db.prepare("SELECT * FROM memberships WHERE id = ?").bind(membershipId).first();
  if (held || reclaimed) {
    await count(db, "payment_confirmed", now);
    await sendConfirmation(env, updated, origin, amount);
    return { confirmed: true };
  }
  if (review) {
    await sendEmail(
      env,
      adminEmail(env),
      `Harvest Share: payment needs your attention (${updated.name})`,
      `${dollars(amount)} arrived from ${updated.name} <${updated.email}> for a ${share.name}, but their reservation had ended and the share is now full.\n` +
        `Nothing has been confirmed to them. Either refund the payment or make room, then update the record:\n${origin}${ADMIN}`,
    );
    return { review: true };
  }
  if (added && updated.status === "confirmed") {
    await sendEmail(
      env,
      updated.email,
      `Payment received for your ${SEASON} ${share.name}`,
      `Hello ${updated.name},\n\nWe received your payment of ${dollars(amount)}. Thank you.\n${balanceText(updated, origin, env)}\n${signOff}`,
    );
  }
  return { added: true };
}

// ── Public endpoints ─────────────────────────────────────────────────────────

async function status(env) {
  const now = Date.now();
  const places = await availability(env.DB, now);
  const methods = paymentMethods(env);
  return json({
    season: SEASON,
    state: seasonState(now, env),
    live: Boolean(env.DB),
    registration: Boolean(env.DB) && methods.length > 0,
    methods,
    instalments: instalmentsOffered(now),
    ...places,
  });
}

async function formData(request) {
  const type = request.headers.get("content-type") ?? "";
  if (!type.includes("application/x-www-form-urlencoded") && !type.includes("multipart/form-data")) return null;
  return request.formData();
}

// Priority list (before registration opens) and waitlist (once a share has sold out). Free.
async function signup(request, env) {
  const form = await formData(request);
  if (!form) return json({ error: "expected a form" }, 400);
  if (form.get("website")) return redirect(request, THANKS, { s: "list" }); // a field people can't see; only bots fill it in
  const now = Date.now();
  const state = seasonState(now, env);
  const list = state === "priority" ? "priority" : "waitlist";
  if (state === "closed") return backWithError(request, "closed");

  const name = clean(form.get("name"), 120);
  const email = clean(form.get("email"), 200).toLowerCase();
  const phone = clean(form.get("phone"), 40);
  const share = clean(form.get("share"), 20);
  const allowed = list === "priority" ? [...Object.keys(config.shares), "either"] : Object.keys(config.shares);
  if (!name || !validEmail(email) || !allowed.includes(share)) return backWithError(request, "details");
  if (list === "waitlist") {
    const places = await availability(env.DB, now);
    if (places.shares[share].remaining > 0) return backWithError(request, "not-sold-out");
  }

  const added = await env.DB.prepare(
    "INSERT INTO signups (season, list, share, name, email, phone, news_opt_in, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
  )
    .bind(SEASON, list, share, name, email, phone || null, form.get("news") ? 1 : 0, now)
    .run();

  // Someone already on the list gets the same answer, and no second email.
  if (added.meta.changes) {
    await count(env.DB, `${list}_signup`, now);
    const shareName = config.shares[share]?.name ?? "harvest share";
    const origin = new URL(request.url).origin;
    const body =
      list === "priority"
        ? `Hello ${name},\n\nYou are on the priority list for the ${SEASON} Elphinstone Farm Harvest Share (${share === "either" ? "either share" : shareName}).\n\n` +
          `Registration opens on ${longDate(config.registrationOpens.slice(0, 10))}. We will email you when it does. ` +
          `Being on the list costs nothing and does not reserve a share: shares are confirmed in the order registration payments are received.\n\n${origin}${PAGE}\n${signOff}`
        : `Hello ${name},\n\nYou are on the waitlist for a ${SEASON} Elphinstone Farm ${shareName}.\n\n` +
          `If a ${shareName} becomes available we will contact people on the waitlist in the order they joined. ` +
          `Being on the waitlist costs nothing. It is not a reservation, and we can't promise that a place will come up.\n${signOff}`;
    await sendEmail(env, email, list === "priority" ? `You're on the ${SEASON} Harvest Share priority list` : `You're on the ${shareName} waitlist`, body);
    await sendEmail(env, adminEmail(env), `Harvest Share ${list}: ${name}`, `${name} <${email}>${phone ? `, ${phone}` : ""}\nList: ${list}\nShare: ${share}\n\n${origin}${ADMIN}`);
  }
  return redirect(request, THANKS, { s: list });
}

// Registration: keeps a place while the visitor pays, then sends them to the hosted checkout
// (card) or records a reservation awaiting an e-transfer.
async function register(request, env) {
  const form = await formData(request);
  if (!form) return json({ error: "expected a form" }, 400);
  if (form.get("website")) return backWithError(request, "details");
  const db = env.DB;
  const now = Date.now();
  if (seasonState(now, env) !== "open") return backWithError(request, "not-open");

  const methods = paymentMethods(env);
  const method = methods.includes(form.get("method")) ? form.get("method") : methods[0];
  if (!method) return backWithError(request, "payments-unavailable");

  const shareKey = clean(form.get("share"), 20);
  const share = config.shares[shareKey];
  const name = clean(form.get("name"), 120);
  const email = clean(form.get("email"), 200).toLowerCase();
  const phone = clean(form.get("phone"), 40);
  if (!share || !name || !validEmail(email) || phone.replace(/\D/g, "").length < 7) return backWithError(request, "details");
  if (!form.get("terms")) return backWithError(request, "terms");
  const plan = form.get("plan") === "instalment" && instalmentsOffered(now) ? "instalment" : "full";
  const price = cents(share.price);
  const dueNow = plan === "instalment" ? depositFor(share) : price;

  // Trying again after an abandoned checkout: let go of the earlier hold first.
  await db.prepare("UPDATE memberships SET status = 'released' WHERE season = ? AND email = ? AND status = 'held'").bind(SEASON, email).run();

  const id = crypto.randomUUID();
  const holdFor = method === "card" ? Math.max(config.payment.checkoutHoldMinutes, STRIPE_MIN_SESSION_MINUTES + 5) * 60 * 1000 : config.payment.etransferHoldDays * DAY;
  const expires = now + holdFor;
  // The limits are checked and the place taken in one statement, so two people paying at the
  // same moment can never both get the last share.
  const inserted = await db
    .prepare(
      `INSERT INTO memberships (id, season, share, name, email, phone, plan, method, price, status, news_opt_in, terms_accepted_at, expires_at, balance_token, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM memberships WHERE season = ? AND share = ? AND ${active(now)}) < ?
         AND (SELECT COUNT(*) FROM memberships WHERE season = ? AND ${active(now)}) < ?
         AND NOT EXISTS (SELECT 1 FROM memberships WHERE season = ? AND email = ? AND ${active(now)})`,
    )
    .bind(
      id, SEASON, shareKey, name, email, phone, plan, method, price, method === "card" ? "held" : "pending", form.get("news") ? 1 : 0, now, expires, crypto.randomUUID(), now,
      SEASON, shareKey, share.limit, SEASON, config.capacity, SEASON, email,
    )
    .run();
  if (!inserted.meta.changes) {
    const existing = await db.prepare(`SELECT 1 FROM memberships WHERE season = ? AND email = ? AND ${active(now)}`).bind(SEASON, email).first();
    return backWithError(request, existing ? "already-registered" : "sold-out");
  }
  await count(db, "checkout_start", now);
  const member = await db.prepare("SELECT * FROM memberships WHERE id = ?").bind(id).first();
  const origin = new URL(request.url).origin;

  if (method === "card") {
    try {
      const session = await createCheckout(env, request, member, "registration", dueNow);
      await db.prepare("UPDATE memberships SET checkout_session = ? WHERE id = ?").bind(session.id, id).run();
      return new Response(null, { status: 303, headers: { location: session.url, "cache-control": "no-store" } });
    } catch (err) {
      console.error("harvest share: could not start checkout:", err.message);
      await db.prepare("UPDATE memberships SET status = 'released' WHERE id = ? AND status = 'held'").bind(id).run();
      return backWithError(request, "payment-error");
    }
  }

  const deadline = new Date(expires).toLocaleString("en-CA", { timeZone: "America/Vancouver", dateStyle: "full", timeStyle: "short" });
  await sendEmail(
    env,
    email,
    `Your ${share.name} is reserved until payment arrives`,
    `Hello ${name},\n\nWe are holding a ${SEASON} ${share.name} for you. It is not confirmed yet.\n\n` +
      `To confirm it, send an e-transfer of ${dollars(dueNow)} to ${config.payment.etransferEmail} by ${deadline}. ` +
      `Put your name in the message. If we haven't received it by then, the reservation ends and the share is offered to someone else.\n\n` +
      (plan === "instalment" ? `The balance of ${dollars(price - dueNow)} is due by ${longDate(config.balanceDue)}.\n\n` : "") +
      `We will email you a confirmation with your pickup dates once the payment arrives.\n${signOff}`,
  );
  await sendEmail(
    env,
    adminEmail(env),
    `Harvest Share: ${share.name} reserved, awaiting e-transfer from ${name}`,
    `${name} <${email}>, ${phone}\n${share.name}, ${plan === "instalment" ? "two instalments" : "paid in full"}: expecting ${dollars(dueNow)} by ${deadline}.\n` +
      `Mark the payment as received here once it arrives:\n${origin}${ADMIN}`,
  );
  return redirect(request, THANKS, { s: "pending", ref: id });
}

// What the thank-you page shows after a payment. The reference is a long random id from the
// member's own link; no contact details are returned.
async function confirmation(request, env) {
  const ref = new URL(request.url).searchParams.get("ref") ?? "";
  const member = await env.DB.prepare("SELECT * FROM memberships WHERE id = ?").bind(ref).first();
  if (!member) return json({ error: "not found" }, 404);
  const share = config.shares[member.share];
  const owing = Math.max(0, member.price - member.amount_paid);
  return json({
    status: member.status === "held" && member.expires_at <= Date.now() ? "released" : member.status,
    share: share.name,
    frequency: share.frequency,
    method: member.method,
    paid: dollars(member.amount_paid),
    balance: owing ? dollars(owing) : null,
    balanceDue: owing ? longDate(config.balanceDue) : null,
    dueNow: member.status === "pending" ? dollars(member.plan === "instalment" ? depositFor(share) : member.price) : null,
    etransferEmail: member.status === "pending" ? config.payment.etransferEmail : null,
    expires: member.status === "pending" ? new Date(member.expires_at).toLocaleString("en-CA", { timeZone: "America/Vancouver", dateStyle: "full", timeStyle: "short" }) : null,
    pickupGroup: member.pickup_group,
    pickupDates: member.status === "confirmed" ? datesFor(member.share, member.pickup_group).map(longDate) : [],
  });
}

// The "pay the balance" link from the reminder email.
async function payBalance(request, env) {
  const token = new URL(request.url).searchParams.get("token") ?? "";
  const member = token ? await env.DB.prepare("SELECT * FROM memberships WHERE balance_token = ? AND status = 'confirmed'").bind(token).first() : null;
  if (!member) return redirect(request, THANKS, { s: "balance-unknown" });
  const owing = member.price - member.amount_paid;
  if (owing <= 0) return redirect(request, THANKS, { s: "balance", ref: member.id });
  if (!paymentMethods(env).includes("card")) return redirect(request, THANKS, { s: "balance-unknown" });
  try {
    const session = await createCheckout(env, request, member, "balance", owing);
    return new Response(null, { status: 303, headers: { location: session.url, "cache-control": "no-store" } });
  } catch (err) {
    console.error("harvest share: could not start balance checkout:", err.message);
    return redirect(request, THANKS, { s: "balance-unknown" });
  }
}

async function stripeWebhook(request, env) {
  if (!env.STRIPE_WEBHOOK_SECRET) return json({ error: "webhook secret not set" }, 503);
  const body = await request.text();
  if (!(await stripeSignatureOk(body, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET))) return json({ error: "bad signature" }, 400);
  const event = JSON.parse(body);
  const session = event.data?.object ?? {};
  const membershipId = session.metadata?.membership_id;
  if (!membershipId) return json({ received: true });
  const origin = new URL(request.url).origin;

  const paid = event.type === "checkout.session.async_payment_succeeded" || (event.type === "checkout.session.completed" && session.payment_status === "paid");
  if (paid) {
    // Keyed by the checkout session, so Stripe repeating itself changes nothing.
    await applyPayment(env, origin, { paymentId: session.id, membershipId, kind: session.metadata.kind === "balance" ? "balance" : "registration", method: "card", amount: session.amount_total });
  } else if (event.type === "checkout.session.expired" || event.type === "checkout.session.async_payment_failed") {
    await env.DB.prepare("UPDATE memberships SET status = 'released' WHERE id = ? AND status = 'held' AND checkout_session = ?").bind(membershipId, session.id).run();
  }
  return json({ received: true });
}

async function trackVisit(env) {
  await count(env.DB, "visit", Date.now());
  return new Response(null, { status: 204 });
}

// ── Daily timer ──────────────────────────────────────────────────────────────

async function daily(env, origin) {
  const db = env.DB;
  const now = Date.now();
  await db.prepare("UPDATE memberships SET status = 'released' WHERE status IN ('held', 'pending') AND expires_at <= ?").bind(now).run();

  // One reminder to each member who still owes a balance, a couple of weeks before it is due.
  if (now < balanceDueAt - config.balanceReminderDays * DAY || now > balanceDueAt) return;
  const { results } = await db
    .prepare("SELECT * FROM memberships WHERE season = ? AND status = 'confirmed' AND amount_paid < price AND reminder_sent_at IS NULL")
    .bind(SEASON)
    .all();
  for (const member of results) {
    const share = config.shares[member.share];
    const sent = await sendEmail(
      env,
      member.email,
      `Reminder: your ${share.name} balance is due ${shortDate(config.balanceDue)}`,
      `Hello ${member.name},\n\nA reminder about your ${SEASON} Elphinstone Farm ${share.name}.\n\n${balanceText(member, origin, env)}\n\n` +
        `Your first pickup is ${longDate(datesFor(member.share, member.pickup_group)[0])}.\n${signOff}`,
    );
    if (sent) await db.prepare("UPDATE memberships SET reminder_sent_at = ? WHERE id = ?").bind(now, member.id).run();
  }
}

// ── Admin ────────────────────────────────────────────────────────────────────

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

const csvCell = (value) => {
  let text = String(value ?? "");
  if (/^[=+\-@]/.test(text)) text = "'" + text; // so a spreadsheet never runs it as a formula
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};
const csv = (rows, filename) =>
  new Response(rows.map((row) => row.map(csvCell).join(",")).join("\n") + "\n", {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${filename}"`, "cache-control": "no-store" },
  });

const statusLabel = (member, now) => (["held", "pending"].includes(member.status) && member.expires_at <= now ? "released" : member.status);

async function adminExport(request, env) {
  const what = new URL(request.url).searchParams.get("what");
  const now = Date.now();
  if (what === "lists") {
    const { results } = await env.DB.prepare("SELECT * FROM signups WHERE season = ? ORDER BY list, share, created_at").bind(SEASON).all();
    return csv(
      [["List", "Share", "Position", "Name", "Email", "Phone", "Farm news", "Joined", "Notified"]].concat(
        results.map((row, i, all) => [row.list, row.share, all.slice(0, i).filter((r) => r.list === row.list && r.share === row.share).length + 1, row.name, row.email, row.phone, row.news_opt_in ? "yes" : "no", stamp(row.created_at), stamp(row.notified_at)]),
      ),
      `harvest-share-${SEASON}-lists.csv`,
    );
  }
  const { results } = await env.DB.prepare("SELECT * FROM memberships WHERE season = ? ORDER BY created_at").bind(SEASON).all();
  return csv(
    [["Name", "Email", "Phone", "Share", "Pickup group", "Status", "Payment plan", "Method", "Season price", "Amount paid", "Outstanding balance", "Farm news", "Registered", "Confirmed", "Reservation ends"]].concat(
      results.map((m) => [m.name, m.email, m.phone, config.shares[m.share]?.name ?? m.share, m.pickup_group, statusLabel(m, now), m.plan, m.method, m.price / 100, m.amount_paid / 100, Math.max(0, m.price - m.amount_paid) / 100, m.news_opt_in ? "yes" : "no", stamp(m.created_at), stamp(m.confirmed_at), ["held", "pending"].includes(m.status) ? stamp(m.expires_at) : ""]),
    ),
    `harvest-share-${SEASON}-memberships.csv`,
  );
}

async function adminAction(request, env) {
  // The browser sends the password by itself, so make sure the form really came from this page.
  const origin = new URL(request.url).origin;
  if (request.headers.get("origin") !== origin) return new Response("Forbidden", { status: 403 });
  const form = await request.formData();
  const db = env.DB;
  const id = form.get("id");
  const action = form.get("action");
  let note = "Done.";

  if (action === "paid") {
    const amount = cents(Number(form.get("amount")));
    const member = await db.prepare("SELECT * FROM memberships WHERE id = ?").bind(id).first();
    if (!member || !(amount > 0)) note = "Enter the amount received.";
    else {
      const result = await applyPayment(env, origin, { paymentId: `manual-${crypto.randomUUID()}`, membershipId: id, kind: member.status === "confirmed" ? "balance" : "registration", method: "etransfer", amount });
      note = result.confirmed ? "Payment recorded and membership confirmed. A confirmation email has gone to the member." : result.review ? "Payment recorded, but the share is full: this one needs a decision (see Status)." : "Payment recorded.";
    }
  } else if (action === "cancel") {
    await db.prepare("UPDATE memberships SET status = 'cancelled', expires_at = NULL WHERE id = ?").bind(id).run();
    note = "Cancelled. The place is available again. Any refund has to be made separately, in Stripe or by e-transfer.";
  } else if (action === "group") {
    const group = form.get("group") === "B" ? "B" : "A";
    // Moving someone must not put more households in one week than an even split allows.
    const moved = await db
      .prepare(
        `UPDATE memberships SET pickup_group = ? WHERE id = ? AND
         (SELECT COUNT(*) FROM memberships m2 WHERE m2.season = memberships.season AND m2.share = memberships.share AND m2.id != memberships.id AND m2.status = 'confirmed' AND m2.pickup_group = ?) < ?`,
      )
      .bind(group, id, group, Math.ceil((config.shares[form.get("share")]?.limit ?? 2) / 2))
      .run();
    note = `Moved to group ${group}.`;
    if (!moved.meta.changes) {
      // The group is full: trade places with its longest-standing member, so each week keeps the same number of pickups.
      const other = await db
        .prepare("SELECT m2.id, m2.name FROM memberships m JOIN memberships m2 ON m2.season = m.season AND m2.share = m.share AND m2.id != m.id WHERE m.id = ? AND m.status = 'confirmed' AND m2.status = 'confirmed' AND m2.pickup_group = ? ORDER BY m2.confirmed_at LIMIT 1")
        .bind(id, group)
        .first();
      if (!other) note = "Nothing was changed.";
      else {
        await db.batch([
          db.prepare("UPDATE memberships SET pickup_group = ? WHERE id = ?").bind(group === "A" ? "B" : "A", other.id),
          db.prepare("UPDATE memberships SET pickup_group = ? WHERE id = ?").bind(group, id),
        ]);
        note = `Swapped with ${other.name}, who is now in group ${group === "A" ? "B" : "A"}. Tell both members their new dates.`;
      }
    }
  } else if (action === "notify-priority") {
    if (seasonState(Date.now(), env) !== "open") note = "Registration isn't open yet, so nobody was emailed.";
    else {
      const { results } = await db.prepare("SELECT * FROM signups WHERE season = ? AND list = 'priority' AND notified_at IS NULL ORDER BY created_at").bind(SEASON).all();
      let sent = 0;
      for (const person of results) {
        const ok = await sendEmail(
          env,
          person.email,
          `Registration is open for the ${SEASON} Harvest Share`,
          `Hello ${person.name},\n\nYou asked us to tell you when registration opened for the ${SEASON} Elphinstone Farm Harvest Share. It is open now:\n\n${origin}${PAGE}\n\n` +
            `There are ${config.capacity} shares in total, confirmed in the order registration payments are received.\n${signOff}`,
        );
        if (ok) {
          sent++;
          await db.prepare("UPDATE signups SET notified_at = ? WHERE id = ?").bind(Date.now(), person.id).run();
        }
      }
      note = `Emailed ${sent} of ${results.length} people on the priority list.`;
    }
  }
  return redirect(request, ADMIN, { note });
}

async function adminPage(request, env) {
  const db = env.DB;
  const now = Date.now();
  const note = new URL(request.url).searchParams.get("note");
  const places = await availability(db, now);
  const members = (await db.prepare("SELECT * FROM memberships WHERE season = ? ORDER BY created_at").bind(SEASON).all()).results;
  const lists = (await db.prepare("SELECT * FROM signups WHERE season = ? ORDER BY list, share, created_at").bind(SEASON).all()).results;
  const events = (await db.prepare("SELECT type, SUM(count) AS n FROM events GROUP BY type ORDER BY type").all()).results;
  const mail = (await db.prepare("SELECT * FROM outbox ORDER BY id DESC LIMIT 25").all()).results;
  const e = escapeHtml;

  const memberRows = members
    .map((m) => {
      const state = statusLabel(m, now);
      const owing = Math.max(0, m.price - m.amount_paid);
      const live = !["cancelled", "released"].includes(state);
      const hidden = `<input type="hidden" name="id" value="${e(m.id)}">`;
      const groupForm =
        config.shares[m.share]?.everyOtherWeek && state === "confirmed"
          ? `<form method="post" action="${ADMIN}/action">${hidden}<input type="hidden" name="action" value="group"><input type="hidden" name="share" value="${e(m.share)}"><input type="hidden" name="group" value="${m.pickup_group === "A" ? "B" : "A"}"><button>Move to group ${m.pickup_group === "A" ? "B" : "A"}</button> <small>(swaps if that group is full)</small></form>`
          : "";
      const payForm =
        live && owing > 0
          ? `<form method="post" action="${ADMIN}/action">${hidden}<input type="hidden" name="action" value="paid"><label>Received $ <input name="amount" type="number" min="1" step="0.01" value="${owing / 100}" required></label><button>Record payment</button></form>`
          : "";
      const cancelForm = live ? `<form method="post" action="${ADMIN}/action" onsubmit="return confirm('Cancel this membership and free the place?')">${hidden}<input type="hidden" name="action" value="cancel"><button>Cancel</button></form>` : "";
      return `<tr class="${e(state)}"><td>${e(m.name)}<br><a href="mailto:${e(m.email)}">${e(m.email)}</a><br>${e(m.phone)}</td>
        <td>${e(config.shares[m.share]?.name ?? m.share)}${m.pickup_group ? `<br>Group ${e(m.pickup_group)}` : ""}</td>
        <td><strong>${e(state)}</strong>${["held", "pending"].includes(state) ? `<br>until ${e(stamp(m.expires_at))}` : ""}<br>${e(m.method)}, ${m.plan === "instalment" ? "instalments" : "in full"}</td>
        <td>${dollars(m.amount_paid)} of ${dollars(m.price)}${owing && state === "confirmed" ? `<br><strong>${dollars(owing)} owing</strong>` : ""}</td>
        <td>${e(stamp(m.created_at))}</td><td class="actions">${payForm}${groupForm}${cancelForm}</td></tr>`;
    })
    .join("");
  const listRows = lists.map((s) => `<tr><td>${e(s.list)}</td><td>${e(s.share)}</td><td>${e(s.name)}</td><td><a href="mailto:${e(s.email)}">${e(s.email)}</a></td><td>${e(s.phone)}</td><td>${s.news_opt_in ? "yes" : "no"}</td><td>${e(stamp(s.created_at))}</td><td>${e(stamp(s.notified_at))}</td></tr>`).join("");
  const setup = [
    ["Card payments (Stripe)", Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET)],
    ["E-transfer", Boolean(config.payment.etransfer && config.payment.etransferEmail)],
    ["Email sending", Boolean(env.RESEND_API_KEY)],
  ];

  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Harvest Share ${SEASON} admin</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;color:#243;margin:0;padding:1.5rem;background:#f8f4e9}
h1,h2{color:#244333}h2{margin-top:2.5rem}
table{border-collapse:collapse;width:100%;background:#fff}th,td{border:1px solid #cfd6cf;padding:.5rem .6rem;text-align:left;vertical-align:top}
th{background:#244333;color:#fff}.scroll{overflow-x:auto}
tr.cancelled,tr.released{color:#777;background:#f3f3f3}tr.review{background:#fde8e4}tr.pending,tr.held{background:#fff8dc}
.note{background:#fff;border-left:6px solid #244333;padding:.75rem 1rem}
.actions form{margin:0 0 .4rem}.actions input[type=number]{width:6rem}
button{font:inherit;padding:.25rem .7rem;cursor:pointer}
.cards{display:flex;flex-wrap:wrap;gap:1rem}.cards div{background:#fff;padding:.75rem 1rem;border:1px solid #cfd6cf;border-radius:.5rem}
.no{color:#a6241c}.yes{color:#1c6b36}
</style></head><body>
<h1>Harvest Share ${SEASON}</h1>
${note ? `<p class="note" role="status">${e(note)}</p>` : ""}
<div class="cards">
  <div><strong>Page state:</strong> ${e(seasonState(now, env))}</div>
  ${Object.entries(config.shares).map(([key, share]) => `<div><strong>${e(share.name)}:</strong> ${places.shares[key].remaining} of ${share.limit} left</div>`).join("")}
  <div><strong>Places left overall:</strong> ${places.remaining} of ${config.capacity}</div>
  ${setup.map(([label, ok]) => `<div>${e(label)}: <strong class="${ok ? "yes" : "no"}">${ok ? "set up" : "not set up"}</strong></div>`).join("")}
</div>

<h2>Memberships and reservations</h2>
<p><a href="${ADMIN}/export.csv?what=memberships">Download as a spreadsheet (CSV)</a></p>
<div class="scroll"><table><tr><th>Member</th><th>Share</th><th>Status</th><th>Paid</th><th>Registered</th><th>Actions</th></tr>${memberRows || `<tr><td colspan="6">Nobody yet.</td></tr>`}</table></div>
<p><small><strong>held</strong>: paying by card right now. <strong>pending</strong>: waiting for an e-transfer. <strong>review</strong>: money arrived after the place had gone; refund it or make room. <strong>released</strong>: the reservation ran out.</small></p>

<h2>Priority list and waitlist</h2>
<p><a href="${ADMIN}/export.csv?what=lists">Download as a spreadsheet (CSV)</a></p>
<form method="post" action="${ADMIN}/action" onsubmit="return confirm('Email everyone on the priority list who has not been told yet?')"><input type="hidden" name="action" value="notify-priority"><button>Tell the priority list that registration is open</button></form>
<div class="scroll"><table><tr><th>List</th><th>Share</th><th>Name</th><th>Email</th><th>Phone</th><th>Farm news</th><th>Joined</th><th>Notified</th></tr>${listRows || `<tr><td colspan="8">Nobody yet.</td></tr>`}</table></div>

<h2>Page activity</h2>
<div class="cards">${events.map((row) => `<div>${e(row.type.replace(/_/g, " "))}: <strong>${row.n}</strong></div>`).join("") || "<div>Nothing recorded yet.</div>"}</div>

<h2>Recent emails</h2>
<div class="scroll"><table><tr><th>When</th><th>To</th><th>Subject</th><th>Result</th></tr>${mail.map((m) => `<tr><td>${e(stamp(m.created_at))}</td><td>${e(m.recipient)}</td><td>${e(m.subject)}</td><td>${e(m.status)}${m.detail ? `<br><small>${e(m.detail)}</small>` : ""}</td></tr>`).join("") || `<tr><td colspan="4">None yet.</td></tr>`}</table></div>
</body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
}

async function admin(request, env, path) {
  if (!env.ADMIN_PASSWORD) return new Response("The admin page is switched off until ADMIN_PASSWORD is set.", { status: 503 });
  if (!adminAllowed(request, env)) return new Response("Sign in to continue.", { status: 401, headers: { "www-authenticate": 'Basic realm="Harvest Share admin", charset="UTF-8"' } });
  if (!env.DB) return new Response("The database isn't connected.", { status: 503 });
  if (path === ADMIN || path === ADMIN + "/") return request.method === "GET" ? adminPage(request, env) : new Response("Method not allowed", { status: 405 });
  if (path === ADMIN + "/export.csv" && request.method === "GET") return adminExport(request, env);
  if (path === ADMIN + "/action" && request.method === "POST") return adminAction(request, env);
  return new Response("Not found", { status: 404 });
}

// ── Routing ──────────────────────────────────────────────────────────────────

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    try {
      if (pathname.startsWith(ADMIN)) return await admin(request, env, pathname);
      if (pathname.startsWith(API + "/")) {
        const route = `${request.method} ${pathname.slice(API.length)}`;
        if (route === "GET /status") return await status(env);
        if (!env.DB) return request.method === "POST" ? backWithError(request, "unavailable") : json({ error: "unavailable" }, 503);
        if (route === "POST /signup") return await signup(request, env);
        if (route === "POST /register") return await register(request, env);
        if (route === "GET /confirmation") return await confirmation(request, env);
        if (route === "GET /balance") return await payBalance(request, env);
        if (route === "POST /stripe-webhook") return await stripeWebhook(request, env);
        if (route === "POST /visit") return await trackVisit(env);
        return json({ error: "not found" }, 404);
      }
    } catch (err) {
      console.error("harvest share:", err.stack ?? err);
      // Stripe retries on a 500, which is what we want if a payment couldn't be recorded.
      if (pathname.endsWith("/stripe-webhook")) return json({ error: "try again" }, 500);
      if (request.method === "POST" && pathname.startsWith(API)) return backWithError(request, "unavailable");
      return json({ error: "unavailable" }, 500);
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(controller, env, ctx) {
    if (env.DB) ctx.waitUntil(daily(env, env.SITE_URL || "https://elphinstone.farm"));
  },
};
