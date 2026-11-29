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
