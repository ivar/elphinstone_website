-- Harvest Share database (Cloudflare D1). Apply with:
--   npx wrangler d1 execute harvest-share --remote --file worker/schema.sql
-- Safe to run again: it only creates what is missing.

-- One row per member, and per person on the waitlist.
--   active     has a place (counts against the ten boxes a week), whether or not they have paid yet
--   waitlist   asked for a share when none was left
--   cancelled  no longer a member; their place is free again
CREATE TABLE IF NOT EXISTS members (
  id               TEXT PRIMARY KEY,        -- random; also used in the thank-you link
  season           INTEGER NOT NULL,
  first_name       TEXT NOT NULL,
  last_name        TEXT NOT NULL,
  email            TEXT NOT NULL,
  phone            TEXT NOT NULL,           -- as the member typed it
  phone_e164       TEXT,                    -- +16045551234, for texts; NULL if it couldn't be read
  notify_email     INTEGER NOT NULL DEFAULT 1,
  notify_sms       INTEGER NOT NULL DEFAULT 0,
  share            TEXT NOT NULL,           -- full (weekly) | half (every other week)
  pickup_group     TEXT,                    -- A or B, for half shares
  status           TEXT NOT NULL CHECK (status IN ('active', 'waitlist', 'cancelled')),
  price            INTEGER NOT NULL,        -- season price in cents; can be changed on the admin page
  payment_plan     TEXT NOT NULL DEFAULT 'full' CHECK (payment_plan IN ('full', 'instalments')),
  preferred_method TEXT,                    -- etransfer | cheque | cash, as chosen on the form
  news_opt_in      INTEGER NOT NULL DEFAULT 0,
  notes            TEXT,                    -- for the farm only
  source           TEXT NOT NULL DEFAULT 'web', -- web | admin
  terms_accepted_at INTEGER,
  created_at       INTEGER NOT NULL,        -- milliseconds since 1970
  cancelled_at     INTEGER
);
CREATE INDEX IF NOT EXISTS members_season ON members (season, status, share, pickup_group);
CREATE INDEX IF NOT EXISTS members_phone ON members (phone_e164);

-- Money received, entered by hand on the admin page. A member can pay in as many parts as they
-- like; their balance is their price minus the payments that haven't been voided.
CREATE TABLE IF NOT EXISTS payments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id   TEXT NOT NULL,
  amount      INTEGER NOT NULL,             -- cents; negative for a refund
  method      TEXT NOT NULL CHECK (method IN ('etransfer', 'cheque', 'cash', 'other')),
  received_on TEXT NOT NULL,                -- YYYY-MM-DD
  reference   TEXT,                         -- cheque number, e-transfer reference
  note        TEXT,
  created_at  INTEGER NOT NULL,
  voided_at   INTEGER                       -- entered by mistake; no longer counted
);
CREATE INDEX IF NOT EXISTS payments_member ON payments (member_id);

-- Every email and text the site sends or tries to send. Messages are queued here first and sent
-- a few at a time (on the spot, and by the timer every minute), so a message to everyone never
-- runs into the Worker's per-request limits. dedupe_key stops a reminder going out twice.
CREATE TABLE IF NOT EXISTS deliveries (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id   TEXT,                         -- NULL for notes to the farm
  kind        TEXT NOT NULL,                -- confirmation | reminder | message | farm
  channel     TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
  recipient   TEXT NOT NULL,
  subject     TEXT,
  body        TEXT NOT NULL,
  status      TEXT NOT NULL,                -- queued | sending | sent | failed | not-configured
  detail      TEXT,
  provider_id TEXT,
  attempts    INTEGER NOT NULL DEFAULT 0,
  dedupe_key  TEXT UNIQUE,
  created_at  INTEGER NOT NULL,
  sent_at     INTEGER
);
CREATE INDEX IF NOT EXISTS deliveries_status ON deliveries (status, id);
CREATE INDEX IF NOT EXISTS deliveries_member ON deliveries (member_id);

-- Texts people send to the farm's Twilio number.
CREATE TABLE IF NOT EXISTS inbox (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  from_number TEXT NOT NULL,
  member_id   TEXT,
  body        TEXT NOT NULL,
  provider_id TEXT UNIQUE,
  created_at  INTEGER NOT NULL
);
