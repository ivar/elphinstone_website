# Elphinstone Farm

Landing page for a a small-scale agritech solarpunk venture on the Sunshine Coast, BC.
Syntropic agroforestry lab, local and indigenous agriculture, and a collaborative workspace — rooted in the Salish Sea bioregion.
published at  <https://elphinstone.farm>

## Getting Started

You need [Hugo](https://gohugo.io/installation/) (extended edition) and Node.js installed.

```bash
npm install
npm run dev
```

`npm run dev` rebuilds the CSS as you edit and starts Hugo's local server; it prints the address to open.

## Build

```bash
npm run build
```

This refreshes the species list from iNaturalist, builds the CSS, and writes the finished site to `public/`.

## Tech Stack

- [Hugo](https://gohugo.io/) — static site generator (templates in `layouts/`, pages in `content/`)
- [Tailwind CSS v4](https://tailwindcss.com/) — utility-first CSS, built with the Tailwind CLI
- [DaisyUI v5](https://daisyui.com/) — component library
- [Fraunces](https://fonts.google.com/specimen/Fraunces) + [Nunito](https://fonts.google.com/specimen/Nunito) — typography, self-hosted in `static/fonts/`
- [Cloudflare](https://developers.cloudflare.com/workers/static-assets/) — hosts the built `public/` folder (`wrangler.jsonc`); project photos live in an R2 bucket
- [iNaturalist](https://www.inaturalist.org/) — source of the species list, fetched at build time

## Projects

Each project is a folder under `content/projects/` holding an `index.md`. Photos live in the `elphinstone-media` R2 bucket, in a folder named after the project.

- **New project:** `hugo new projects/my-project/index.md` (uses `archetypes/projects.md`).
- **New progress update:** upload photos to the bucket (e.g. `npx wrangler r2 object put elphinstone-media/my-project/2026-05-rows.jpg --file ./2026-05-rows.jpg --remote`), then add an entry under `updates:` in its `index.md`:

```yaml
updates:
  - date: 2026-05-10
    title: "First rows planted"
    text: "What happened, who helped. **Markdown** works."
    why: "Optional: the reasoning behind this step."
    photos:
      - src: "2026-05-rows.jpg"
        alt: "Describe the photo for screen readers"
        caption: "Optional caption"
```

Updates are shown newest first. Hugo resizes photos automatically, so full-size camera files are fine. Photos are fetched from `mediaBaseURL` (set in `hugo.toml`) at build time; a photo saved next to `index.md` also works and takes precedence. A misspelled photo name shows a warning during the build (and a placeholder box in `npm run dev`).
The educational text is the page body below the front matter; use the `term` shortcode for definitions.

### Projects map

The top of `/projects/` is an overhead photo of the western half of the property with a marker linking to each project. To place a project on it, add a `location` to its `index.md`; `x` and `y` are percentages from the left and top of the photo: Keep the quotes around `"y"`: without them some Hugo versions read it as "yes" and the marker ends up at the top edge.

```yaml
location:
  x: 48.4
  "y": 31.3
  label: "left"   # optional: put the label left of the marker
  area: [[20, 62], [55, 66], [50, 88], [24, 86]]   # optional: corners of a highlighted, clickable patch
```

In `npm run dev`, click the photo on `/projects/` and it shows (and copies) the snippet for that spot. Click around the edge of a patch (three or more points) and the snippet includes an `area` for it; "Start a new area" resets the points. Projects without a `location` only appear in the cards below the photo.

By default the photo is the Sunshine Coast Regional District's 2024 aerial photo, fetched at build time for the area set under `[params.propertyMap]` in `hugo.toml`, with the property boundary drawn over it. To use a newer photo (e.g. a drone shot), save it as `assets/images/property-overhead.jpg`; it replaces the fetched photo, the boundary line is no longer drawn, and the markers need re-placing.

### Species list

`/projects/species/` lists every species recorded on [iNaturalist](https://www.inaturalist.org/) inside the property boundary (`data/property_boundary.json`). `npm run build` refreshes it; `npm run species` refreshes just the data file, `data/species.json`. That file is committed so the page still builds if iNaturalist is unreachable. To add a species, post an observation on iNaturalist from the property; it appears after the next build once it is identified to species.

### Bookmarks

Project pages can list links saved in our [Semble](https://semble.so/) collections. Add the collection names to the page's front matter, e.g. `semble: ["bc wetlands", "natural pond"]`; each collection becomes a short list under "From our bookmarks", and a collection with more than five links shows the first five with a "Show more" button. `npm run build` refreshes the lists; `npm run bookmarks` refreshes just the data file, `data/bookmarks.json`. Both need a Semble API key as `SEMBLE_API_KEY`, in the environment or in `.env.local`; without one the committed file is used as is. **Before pushing to production, run `npm run bookmarks` and commit `data/bookmarks.json`.** The production build has no Semble key, so it publishes whatever was last committed.

A link's title comes from the page it points to; where Semble captured none (PDFs, mostly), the note on the card is used instead, so a short note on the card is the way to fix an odd-looking title.

### Password-protected course

The Home Power Basics course at `/projects/agrivoltaics-and-power/home-power-basics/` asks for a password. This is to stop casual browsing, not to keep a secret: the readable course is in this repository.

- **Readable course:** `courses/home-power-basics.html`. Edit this one.
- **Published page:** `static/projects/agrivoltaics-and-power/home-power-basics/index.html`, the encrypted course plus a password form. Never edit it by hand.
- **Password:** `COURSE_PASSWORD` in `.env.local` (or the environment). It is not stored in the repository.

After editing the course, run `npm run course` and commit both files. To change the password, change it in `.env.local` and run `npm run course` again.

### Next tasks

Project pages can list their open tasks from our task tracker, [OpenProject](https://tasks.elphinstone.farm). Add the tracker project's identifier (the last part of its URL) to the page's front matter, e.g. `openproject: ["blueberry-fields"]`; subprojects are included. `tasksMatch: "apple"` keeps only tasks whose title matches, `tasksExclude` drops them. `npm run build` refreshes the lists; `npm run tasks` refreshes just the data file, `data/tasks.json`. Both need an OpenProject API token as `OPENPROJECT_TOKEN`, in the environment or in a `.env.local` file; without one the committed file is used as is. Only task titles, priorities and dates are published, and only for projects a page asks for, so keep titles fit for the public.

## Harvest Share

The Harvest Share (CSA) section lives at `/harvest-share/`, with a feature on the home page and a link in the navigation. Members sign up on the website (or are added on the admin page), pay by e-transfer, cheque or cash, which the farm records by hand, and get email and/or text reminders before each pickup.

| What | Where |
|---|---|
| Prices, dates, boxes a week, payment and reminder options | `data/harvest_share.json` |
| The words on the page, the FAQ, photo names | `content/harvest-share/_index.md` |
| Membership terms (a skeleton; unpublished until `draft: true` is removed) | `content/harvest-share/terms.md` |
| Photos | `assets/images/harvest-share/` |
| Page templates | `layouts/harvest-share/`, `layouts/partials/harvest-share/`, `static/js/harvest-share.js` |
| Sign-ups, places, payments, email, texts, admin pages | `worker/index.mjs` (a Cloudflare Worker) and `worker/schema.sql` (its D1 database) |

### Shares and places

A **Full Share** collects a box every week; a **Half Share** collects one every other week, in pickup group A (starting on the first pickup) or B (a week later). The farm packs at most `boxesPerWeek` (10) boxes a week, so the limit is: weekly shares + group A shares ≤ 10, and weekly shares + group B shares ≤ 10. A new Half Share goes to whichever group has more room. When there is no room for the share someone picks, the form puts them on the waitlist instead. The check and the place are taken in one database statement, so two people signing up at once can't both get the last box.

A Quarter Share (one box a month) is a possible later addition, with a small admin charge.

### The states

`"state"` in `data/harvest_share.json`:

- `"teaser"`: the page without the form; people email `contactEmail` to hear when sign-ups open. Nothing calls the Worker. Use this while the setup below isn't done.
- `"auto"` (or `"open"`): sign-ups open until the last pickup, then closed.
- `"closed"`: season over.

The wording baked into the pages only changes when the site is rebuilt. Visitors' browsers correct the places left and switch to the waitlist from the live numbers either way, and the server refuses anything the state doesn't allow.

### One-time setup (to go live)

1. **Database.** Create it and load its tables:
   ```bash
   npx wrangler d1 create harvest-share        # paste the id it prints into worker/wrangler.live.jsonc
   npx wrangler d1 execute harvest-share --remote --file worker/schema.sql
   ```
2. **Admin password.** `npx wrangler secret put ADMIN_PASSWORD` (a long passphrase). Optional: `ADMIN_EMAIL`, where sign-up notices and forwarded texts go (default `contactEmail`).
3. **Email** through [Resend](https://resend.com): add and verify the `elphinstone.farm` domain (Resend gives DNS records to add in Cloudflare), create an API key, then set `RESEND_API_KEY` and `EMAIL_FROM` (for example `Elphinstone Farm <harvest@elphinstone.farm>`). Replies go to `contactEmail`.
4. **Texts** through [Twilio](https://www.twilio.com): buy a Canadian number with SMS, then set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_FROM` (the number as `+1604…`, or a Messaging Service id starting `MG`). On the number's settings, set "A message comes in" to webhook `https://elphinstone.farm/api/harvest-share/sms` (HTTP POST). Twilio handles STOP and START replies itself; the site keeps each member's text setting in step.
5. **Payment details** in `data/harvest_share.json`: `payment.etransferEmail` (the address e-transfers go to), `chequePayableTo`, `methods`, `firstPaymentDays`.
6. **Switch on:** copy `worker/wrangler.live.jsonc` over `wrangler.jsonc`, set `"state": "auto"`, commit and push.

Until email or texts are set up, every message is still recorded on the admin page (marked "not-configured") and nothing is lost.

### Admin pages

`https://elphinstone.farm/admin/harvest-share` (any user name, the `ADMIN_PASSWORD`):

- **Members:** places left, boxes at the next pickup, money received and outstanding; every member with contact details, reminder choices, price, paid and balance; the waitlist with a "Give a place" button; CSV downloads of members and payments.
- **A member's page:** record a payment (any amount, any number of times; cash, cheque, e-transfer or other; with a reference such as a cheque number; a negative amount for a refund) and optionally send a receipt; void a payment entered by mistake; edit their details, pickup group and price (the share itself can't be changed for now); cancel; send them an email or text; see every message to and from them.
- **Add a member:** for sign-ups in person or by phone.
- **Pickup lists:** who collects on each date, with phone numbers and anything owing, ready to print.
- **Messages:** send an email and/or text now to all members, one share, one pickup group, everyone picking up next, everyone with a balance owing, or the waitlist (`{first_name}`, `{name}`, `{share}`, `{balance}` are filled in for each person); see texts people have sent to the farm's number, and every message sent.

Group messages go only by the ways each member chose. Pickup reminders go out automatically at `reminders.hour` (17:00) the day before each pickup.

### How messages are sent

Every email and text is first written to the `deliveries` table, then sent a few at a time, straight away and by the timer that runs every minute. This keeps a message to every member inside the Worker's limits, retries a failed send up to three times, and (with a key per message) makes sure a reminder or a double-clicked message never goes out twice.

### Trying it locally

```bash
cp worker/wrangler.live.jsonc wrangler.jsonc   # on a branch, until the site has gone live
npm run build
npx wrangler d1 execute harvest-share --local --file worker/schema.sql
npx wrangler dev --test-scheduled --var ADMIN_PASSWORD:test --var HARVEST_SHARE_STATE:open
```

Without Resend and Twilio keys, messages are recorded on the admin page but not sent. `curl "localhost:8787/__scheduled?cron=*+*+*+*+*"` runs the timer once. `hugo server` (`npm run dev`) shows the pages but not the form or live counts, which need the Worker.

### Next season

Edit `data/harvest_share.json` (`season`, dates, prices) and the copy in `content/harvest-share/_index.md`. Records are kept per season, so last year's members stay in the database and the counts start again from zero.
