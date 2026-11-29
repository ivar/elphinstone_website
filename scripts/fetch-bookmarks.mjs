// Builds data/bookmarks.json: the links saved in our Semble collections, for the project
// pages that ask for them. Run with `npm run bookmarks`; also runs in `npm run build`.
//
// A page opts in by naming collections in its front matter:
//
//   semble: ["bc wetlands", "natural pond"]   # Semble collection names (capitals don't matter)
//
// Only the named collections are fetched, and only each link's address, title, site name and
// our own note are kept. Everything in data/bookmarks.json is published on the website and
// committed to the repository; the Semble account itself is not named or linked.
//
// Needs SEMBLE_API_KEY (from https://semble.so/settings/api-keys) in the environment or in
// .env.local. Without it, or if Semble is unreachable, the existing file is kept.
import { readFile, writeFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";

const API = "https://api.semble.so/xrpc";
const CONTENT = new URL("../content/projects/", import.meta.url);
const OUTPUT = new URL("../data/bookmarks.json", import.meta.url);
const ENV_FILE = new URL("../.env.local", import.meta.url);
const PAGE_SIZE = 100;

async function apiKey() {
  if (process.env.SEMBLE_API_KEY) return process.env.SEMBLE_API_KEY;
  if (!existsSync(ENV_FILE)) return null;
  const line = (await readFile(ENV_FILE, "utf8")).match(/^\s*SEMBLE_API_KEY\s*=\s*(.*)$/m);
  return line ? line[1].trim().replace(/^["']|["']$/g, "") : null;
}

// Every item (under `field`) of a paginated Semble listing.
async function listing(method, field, key, params = {}) {
  const all = [];
  for (let page = 1; ; page++) {
    const url = new URL(`${API}/${method}`);
    for (const [name, value] of Object.entries({ ...params, limit: PAGE_SIZE, page })) url.searchParams.set(name, value);
    const res = await fetch(url, { headers: { "x-api-key": key } });
    if (!res.ok) throw new Error(`Semble answered ${res.status} ${res.statusText} for ${method}`);
    const body = await res.json();
    all.push(...body[field]);
    if (!body.pagination?.hasMore) return all;
  }
}

// The collection names each project page asks for, keyed by page folder name.
async function pageSettings() {
  const pages = {};
  for (const entry of await readdir(CONTENT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = new URL(`${entry.name}/index.md`, CONTENT);
    if (!existsSync(file)) continue;
    const frontMatter = (await readFile(file, "utf8")).split(/^---\s*$/m)[1] ?? "";
    const list = frontMatter.match(/^semble:\s*(\[.*\])\s*(?:#.*)?$/m);
    if (list) pages[entry.name] = JSON.parse(list[1]);
  }
  return pages;
}

const tidy = (text) => (text ?? "").replace(/\s+/g, " ").trim();
const capitalise = (text) => text.charAt(0).toUpperCase() + text.slice(1);

// A collection's name as a heading: "bc wetlands" → "BC wetlands".
const heading = (name) => capitalise(tidy(name).replace(/\bbc\b/gi, "BC"));

// What we publish about one saved link.
function link(card) {
  const address = new URL(card.url);
  const host = address.hostname.replace(/^www\./, "");
  let note = tidy(card.note?.text);
  let title = tidy(card.cardContent?.title);
  // No page title was captured (common for PDFs): our note stands in for it, cut short if it runs long.
  if (!title && note) {
    title = note.length > 110 ? note.slice(0, 110).replace(/\s+\S*$/, "") + "…" : note;
    if (title === note) note = "";
  }
  if (!title) title = host + decodeURIComponent(address.pathname).replace(/\/$/, "").slice(0, 60);
  const site = tidy(card.cardContent?.siteName);
  const out = { title: capitalise(title), url: address.href, site: site && site.length <= 40 && site !== title ? site : host };
  if (note) out.note = capitalise(note);
  return out;
}

async function main() {
  const pages = await pageSettings();
  const key = await apiKey();
  if (!key) throw new Error("no SEMBLE_API_KEY in the environment or .env.local");

  const mine = await listing("network.cosmik.collection.listMine", "collections", key);
  const byName = new Map(mine.map((c) => [c.name.trim().toLowerCase(), c]));
  const fetched = new Map();
  const collection = async (name) => {
    const found = byName.get(name.trim().toLowerCase());
    if (!found) return null;
    if (!fetched.has(found.id)) {
      const cards = await listing("network.cosmik.collection.get", "urlCards", key, { collectionId: found.id });
      // Newest first.
      cards.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const group = { name: heading(found.name), links: cards.map(link) };
      if (tidy(found.description)) group.description = tidy(found.description);
      fetched.set(found.id, group);
    }
    return fetched.get(found.id);
  };

  const data = {};
  let total = 0;
  for (const [slug, names] of Object.entries(pages)) {
    data[slug] = [];
    const seen = new Set();
    for (const name of names) {
      const group = await collection(name);
      if (!group) {
        console.warn(`bookmarks: ${slug} asks for the Semble collection "${name}", which doesn't exist`);
        continue;
      }
      // A link saved to several of a page's collections is listed once, under the first.
      const links = group.links.filter((l) => !seen.has(l.url) && seen.add(l.url));
      if (links.length) data[slug].push({ ...group, links });
      total += links.length;
    }
  }

  await writeFile(OUTPUT, JSON.stringify(data, null, 2) + "\n");
  console.log(`bookmarks: ${total} links for ${Object.keys(data).length} project pages → data/bookmarks.json`);
}

main().catch((err) => {
  const fallback = existsSync(OUTPUT) ? "keeping the existing data/bookmarks.json" : "project pages will show no bookmarks";
  console.warn(`bookmarks: could not refresh from Semble (${err.message}); ${fallback}`);
});
