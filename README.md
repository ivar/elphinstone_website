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

The Harvest Share (CSA) section lives at `/harvest-share/`, with a feature on the home page and a link in the navigation.

| What | Where |
|---|---|
| Prices, limits, dates, payment options | `data/harvest_share.json` |
| The words on the page, the FAQ, photo names | `content/harvest-share/_index.md` |
| Membership terms (a skeleton; unpublished until `draft: true` is removed) | `content/harvest-share/terms.md` |
| Photos | `assets/images/harvest-share/` |
| Page templates | `layouts/harvest-share/`, `layouts/partials/harvest-share/`, `static/js/harvest-share.js` |
| Forms, limits, payments, emails, admin page | `worker/index.mjs` (a Cloudflare Worker) and `worker/schema.sql` (its D1 database) |

### Teaser (current)

`"state": "teaser"` in `data/harvest_share.json` shows the page, the prices and the FAQ with no forms: the "join" section asks people to email `contactEmail` to hear when registration opens, and the page makes no calls to the Worker. The site deploys as plain static files with `wrangler.jsonc`; the Worker's settings wait in `worker/wrangler.live.jsonc`.

To go live: do the one-time setup below, copy `worker/wrangler.live.jsonc` over `wrangler.jsonc` (with the real database id), set `"state"` to `"auto"`, and push. Remember to add the people who emailed to the priority list, or write to them yourself.

**Before going live, the Worker's limits need reworking.** The farm's limit is boxes per week (`capacity`: 10): a Full Share takes one box every week, and two Half Shares in opposite pickup groups share one weekly box. The Worker still counts memberships (at most `capacity` in total, and each share's `limit`), so as set up it never packs more than ten boxes but stops at ten households even when some are Half Shares. Rework the availability count and the reservation statements in `worker/index.mjs` to count boxes per pickup group (a Full Share counts in both groups, a Half Share in its own), still in a single statement. A Quarter Share (one box a month) is a possible later addition, with a small admin charge.

### The states

With `"state": "auto"` the page follows the calendar: **priority list** until `registrationOpens`, then **registration open**. Each share shows its own live count and turns into a **waitlist** when it sells out; when every share is gone the main buttons become "Join the waitlist". Set `"state"` to `"priority"`, `"open"` or `"closed"` to force one. The home page feature follows the same state.

The site is static, so the wording baked into the pages only changes when the site is rebuilt: push a commit (or re-run the Cloudflare build) on the day registration opens. Visitors' browsers correct the state and the counts from the live numbers either way, and the server refuses anything the state doesn't allow.

### One-time setup

Nothing below is done yet. Until it is, keep the page in the teaser state and deploy with the static-only `wrangler.jsonc`: the Worker deploy needs the database id.

1. Create the database and load its tables:
   ```bash
   npx wrangler d1 create harvest-share        # paste the id it prints into worker/wrangler.live.jsonc
   npx wrangler d1 execute harvest-share --remote --file worker/schema.sql
   ```
2. Set the secrets (`npx wrangler secret put NAME`, or in the Cloudflare dashboard):
   - `ADMIN_PASSWORD`: for the admin page. Use a long passphrase.
   - `RESEND_API_KEY` and `EMAIL_FROM` (for example `Elphinstone Farm <harvest@elphinstone.farm>`): email goes out through [Resend](https://resend.com), which needs the sending domain verified. Without these, emails are recorded on the admin page but not sent.
   - `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`: card payments. In Stripe, add a webhook to `https://elphinstone.farm/api/harvest-share/stripe-webhook` for the events `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded` and `checkout.session.async_payment_failed`; the webhook's signing secret is `STRIPE_WEBHOOK_SECRET`. Start with Stripe's test-mode keys.
   - Optional: `ADMIN_EMAIL` (where farm notifications go; default is `contactEmail`), `HARVEST_SHARE_STATE` (force a state on a staging deployment).
3. For e-transfer instead of, or as well as, cards: set `payment.etransfer` to `true` and `payment.etransferEmail` in `data/harvest_share.json`. A reservation is then held for `etransferHoldDays` and confirmed when you record the payment on the admin page.

The priority list needs only step 1, `ADMIN_PASSWORD` and (to send acknowledgements) the email keys.

### Admin page

`https://elphinstone.farm/admin/harvest-share` (any user name, the `ADMIN_PASSWORD`). It shows places left, every membership and reservation with payment status, amount paid and balance, the priority list and waitlist, page activity counts and recent emails. From it you can download both lists as spreadsheets, record an e-transfer or balance payment, cancel a membership, move a Couples Share to the other pickup group, and email the priority list when registration opens. Refunds are made in Stripe or by e-transfer, not from this page.

### How the limits are kept

The share limits and the overall limit are checked in the same database statement that takes the place, so simultaneous checkouts cannot oversell. A card checkout holds its place for `checkoutHoldMinutes`; the hold is released if the payment fails, is abandoned or expires. A payment is counted once however many times Stripe reports it. If money arrives after a hold has lapsed and the share has since filled, the membership is marked `review` and the farm is emailed, rather than going over the limit.

### Trying it locally

```bash
npm run build   # or: hugo
npx wrangler d1 execute harvest-share --local --file worker/schema.sql
npx wrangler dev --var ADMIN_PASSWORD:test --var HARVEST_SHARE_STATE:open
```

`hugo server` (`npm run dev`) shows the pages but not the forms or live counts, which need the Worker.

### Next season

Edit `data/harvest_share.json` (`season`, dates, prices, limits) and the copy in `content/harvest-share/_index.md`. Records are kept per season, so last year's members and lists stay in the database and the counts start again from zero.
