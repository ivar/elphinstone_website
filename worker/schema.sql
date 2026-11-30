-- Harvest Share database (Cloudflare D1). Apply with:
--   npx wrangler d1 execute harvest-share --remote --file worker/schema.sql
-- Safe to run again: it only creates what is missing.

-- Priority list and sold-out waitlist sign-ups. No payment is ever attached to these.
CREATE TABLE IF NOT EXISTS signups (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  season      INTEGER NOT NULL,
  list        TEXT NOT NULL CHECK (list IN ('priority', 'waitlist')),
  share       TEXT NOT NULL,              -- family | couples | either
  name        TEXT NOT NULL,
  email       TEXT NOT NULL,
  phone       TEXT,
  news_opt_in INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,           -- milliseconds since 1970
  notified_at INTEGER,                    -- when we told them registration had opened
  UNIQUE (season, list, share, email)
);

-- One row per reservation or membership.
--   held      a card checkout is in progress; the place is kept until expires_at
--   pending   waiting for an e-transfer; the place is kept until expires_at
--   confirmed registration payment received; the place is taken
--   released  the hold ran out or the payment failed
--   cancelled cancelled by the farm
--   review    money arrived after the place had gone to someone else; needs a person
CREATE TABLE IF NOT EXISTS memberships (
  id               TEXT PRIMARY KEY,
  season           INTEGER NOT NULL,
  share            TEXT NOT NULL,          -- family | couples
  name             TEXT NOT NULL,
  email            TEXT NOT NULL,
  phone            TEXT NOT NULL,
  plan             TEXT NOT NULL CHECK (plan IN ('full', 'instalment')),
  method           TEXT NOT NULL CHECK (method IN ('card', 'etransfer')),
  price            INTEGER NOT NULL,       -- season price, in cents
  amount_paid      INTEGER NOT NULL DEFAULT 0,
  status           TEXT NOT NULL,
  pickup_group     TEXT,                   -- A or B, for every-other-week shares
  news_opt_in      INTEGER NOT NULL DEFAULT 0,
  terms_accepted_at INTEGER NOT NULL,
  expires_at       INTEGER,                -- for held and pending rows
  checkout_session TEXT,
  balance_token    TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  confirmed_at     INTEGER,
  reminder_sent_at INTEGER
);
CREATE INDEX IF NOT EXISTS memberships_season ON memberships (season, share, status);

-- Every payment counted, keyed by the payment provider's own id so a repeated notification
-- can never be counted twice.
CREATE TABLE IF NOT EXISTS payments (
  id            TEXT PRIMARY KEY,
  membership_id TEXT NOT NULL,
  kind          TEXT NOT NULL,             -- registration | balance
  method        TEXT NOT NULL,
  amount        INTEGER NOT NULL,          -- cents
  created_at    INTEGER NOT NULL
);

-- Daily counts for the page (visits, sign-ups, checkout starts, confirmed payments).
-- Counts only: nothing here identifies a person.
CREATE TABLE IF NOT EXISTS events (
  day   TEXT NOT NULL,
  type  TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, type)
);

-- Every email the site has tried to send.
CREATE TABLE IF NOT EXISTS outbox (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient  TEXT NOT NULL,
  subject    TEXT NOT NULL,
  body       TEXT NOT NULL,
  status     TEXT NOT NULL,                -- sent | failed | not-configured
  detail     TEXT,
  created_at INTEGER NOT NULL
);
