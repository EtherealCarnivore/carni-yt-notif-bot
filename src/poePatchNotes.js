// PoE update poster (hybrid sources):
//   - PoE1: the official news RSS (announcements + patch-note previews).
//   - PoE2 has two complementary public sources:
//       * Steam News API — the "Content Update X.Y.Z" community announcements.
//       * The official forum's "Early Access Patch Notes" board — the granular
//         numbered notes + hotfixes (X.Y.Zb Patch Notes, Hotfix N). The forum
//         sits behind Cloudflare, but the gate is only User-Agent filtering
//         (it 403s the default fetch/rss-parser UA); served full HTML to a
//         normal browser UA, no JS challenge. So we scrape it directly.
//     The two are split by title so each update posts once: Steam owns the
//     "Content Update" announcement, the forum owns the granular notes/hotfixes.
//
// Seen-IDs persist in the store so a restart/redeploy never silently swallows
// an update that dropped while the bot was down, up to MAX_POST_AGE_MS old.

import Parser from 'rss-parser';
import { EmbedBuilder } from 'discord.js';
import { POE } from './copy.js';
import { store } from './membership/store.js';

const parser = new Parser();
const NEWS_FEED = process.env.POE_NEWS_RSS_URL || 'https://www.pathofexile.com/news/rss';
const STEAM_POE2_APPID = process.env.POE2_STEAM_APPID || '2694490';
// PoE2 "Early Access Patch Notes" board. Forum ID may change when PoE2 leaves
// Early Access, hence the override.
const PATCH_FORUM_URL = process.env.POE2_PATCH_FORUM_URL || 'https://www.pathofexile.com/forum/view-forum/2212';
// The forum's Cloudflare edge blocks the default fetch UA; a browser UA gets
// served full HTML (no JS challenge). Overridable in case the UA needs
// refreshing if GGG ever tightens the rule.
const FORUM_UA = process.env.POE_FORUM_USER_AGENT ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const INTERVAL_MS = Number(process.env.POE_CHECK_INTERVAL_MIN || 10) * 60_000;
const SEEN_CAP = 300;
// Unseen items older than this are marked seen without posting, so coming back
// from a long outage doesn't dump (and ping for) the whole backlog.
const MAX_POST_AGE_MS = Number(process.env.POE_MAX_POST_AGE_HOURS || 48) * 60 * 60_000;

let running = false;

function classifyGame(title) {
  const t = (title || '').toLowerCase();
  if (t.includes('path of exile 2') || t.includes('poe 2') || t.includes('poe2') || /\b0\.\d+/.test(title)) return 'poe2';
  if (/\b3\.\d+/.test(title) || t.includes('path of exile')) return 'poe1';
  return null;
}

// Light filter: keep update/patch-relevant posts, drop showcases, podcasts,
// sales, etc. A version number (3.x / 0.x) also qualifies. Edit this regex to
// tune what lands in the channels.
function isUpdateRelevant(title) {
  return /\bpatch\b|\bhotfix\b|content update|\bbalance\b|\bexpansion\b|\b\d+\.\d+/i.test(title || '');
}

// Tighter filter for the PoE2 forum board: only the granular numbered notes and
// hotfixes. The big "Content Update X.Y.Z" announcement also lives there, but
// Steam already posts it — matching only "Patch Notes"/"Hotfix" leaves that to
// Steam so each update lands in Discord exactly once.
function isGranularPatchNote(title) {
  return /\bpatch notes\b|\bhotfix\b/i.test(title || '');
}

function stripHtml(s) {
  return (s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}
function stripSteam(s) {
  // Steam contents use BBCode plus occasional HTML.
  return (s || '').replace(/\[\/?[^\]]+\]/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}
function decodeEntities(s) {
  return (s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ');
}
// Forum post bodies are HTML; turn the OP into readable plain text for a preview,
// keeping list/section breaks so the Discord embed stays scannable.
function forumBodyToText(html) {
  const withBreaks = (html || '')
    .replace(/<li[^>]*>/gi, '\n• ')
    .replace(/<\/(p|h[1-6]|ul|ol|tr|div)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n');
  return decodeEntities(withBreaks.replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// PoE1 candidates from the news RSS (only PoE1-classified items).
async function fetchPoe1Items() {
  const feed = await parser.parseURL(NEWS_FEED);
  const out = [];
  for (const it of feed.items || []) {
    if (classifyGame(it.title) !== 'poe1') continue;
    if (!isUpdateRelevant(it.title)) continue;
    out.push({
      id: `rss_${it.guid || it.link}`,
      game: 'poe1',
      title: it.title || 'Update',
      link: it.link || null,
      date: it.isoDate ? new Date(it.isoDate) : new Date(),
      desc: stripHtml(it.contentSnippet || it.content || ''),
    });
  }
  return out;
}

// PoE2 content-update announcements from Steam, GGG community posts only.
async function fetchPoe2Steam() {
  const url = `https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?appid=${STEAM_POE2_APPID}&count=20&maxlength=600`;
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Steam news ${res.status}`);
  const data = await res.json();
  const out = [];
  for (const it of data.appnews?.newsitems || []) {
    if (it.feedname !== 'steam_community_announcements') continue;
    if (!isUpdateRelevant(it.title)) continue;
    out.push({
      id: `steam_${it.gid}`,
      game: 'poe2',
      title: it.title || 'Update',
      link: it.url || null,
      date: new Date((it.date || 0) * 1000),
      desc: stripSteam(it.contents),
    });
  }
  return out;
}

// PoE2 granular patch notes + hotfixes scraped from the forum board. Server-
// rendered HTML, so we parse the page-1 thread list (newest threads land there).
// A browser UA is required to clear Cloudflare's UA filter — see FORUM_UA.
async function fetchPoe2Forum() {
  const res = await fetch(PATCH_FORUM_URL, { headers: { 'User-Agent': FORUM_UA, Accept: 'text/html' } });
  if (!res.ok) throw new Error(`forum ${res.status}`);
  const html = (await res.text()).replace(/\s+/g, ' ');
  const out = [];
  // Each thread row: <a href="/forum/view-thread/{id}"> {title} </a> … later in
  // the same row <span class="post_date">, {date}</span>. Lazy match binds the
  // date to the nearest title above it.
  const re = /view-thread\/(\d+)">\s*([^<]+?)\s*<\/a>[\s\S]*?class="post_date">,?\s*([^<]+?)<\/span>/g;
  let m;
  while ((m = re.exec(html))) {
    const [, id, rawTitle, rawDate] = m;
    const title = rawTitle.trim();
    if (!isGranularPatchNote(title)) continue;
    const date = new Date(rawDate);
    out.push({
      id: `forum_${id}`,
      game: 'poe2',
      title,
      link: `https://www.pathofexile.com/forum/view-thread/${id}`,
      date: isNaN(date) ? new Date() : date,
      desc: '',
    });
  }
  return out;
}

// Fetch a forum thread and return a plain-text preview of the original post.
// The thread-list page carries no body, so this is a second request made only
// for an item about to be posted. Best-effort: returns '' on any failure so a
// missing snippet never blocks the post (the title still links to the thread).
async function fetchForumSnippet(threadUrl, title) {
  try {
    const res = await fetch(threadUrl, { headers: { 'User-Agent': FORUM_UA, Accept: 'text/html' } });
    if (!res.ok) return '';
    const html = await res.text();
    // OP body = the first post's content div, just before its signature div.
    const m = html.match(/class="content-container">[\s\S]*?<div class="content">([\s\S]*?)<\/div>\s*<div class="signature"/);
    let text = m ? forumBodyToText(m[1]) : '';
    if (!text) return '';
    // Drop the leading version header the embed title already shows.
    if (title && text.toLowerCase().startsWith(title.toLowerCase()))
      text = text.slice(title.length).replace(/^\s+/, '');
    return text.length > 480 ? text.slice(0, 480).replace(/\s+\S*$/, '') + ' …' : text;
  } catch {
    return '';
  }
}

// PoE2 from both sources, each isolated so one failing never suppresses the other.
async function fetchPoe2Items() {
  const out = [];
  try { out.push(...await fetchPoe2Steam()); }
  catch (e) { console.error('🎮 PoE2 Steam API failed:', e.message); }
  try { out.push(...await fetchPoe2Forum()); }
  catch (e) { console.error('🎮 PoE2 patch-notes forum failed:', e.message); }
  return out;
}

function channelFor(game) {
  return game === 'poe2' ? process.env.POE2_PATCH_CHANNEL_ID : process.env.POE1_PATCH_CHANNEL_ID;
}
function pingFor(game) {
  return game === 'poe2' ? process.env.POE2_PING_ROLE_ID : process.env.POE1_PING_ROLE_ID;
}
function thumbFor(game) {
  return game === 'poe2' ? process.env.POE2_THUMBNAIL_URL : process.env.POE1_THUMBNAIL_URL;
}

async function postItem(client, item) {
  const channelId = channelFor(item.game);
  if (!channelId) return false;

  const gameLabel = item.game === 'poe2' ? POE.game2Label : POE.game1Label;
  const embed = new EmbedBuilder()
    .setColor(item.game === 'poe2' ? 0x8B0000 : 0xC79A6B)
    .setAuthor({ name: gameLabel })
    .setTitle((item.title || 'Update').slice(0, 250))
    .setURL(item.link || null)
    .setDescription((item.desc || '').slice(0, 500) || '​')
    .setTimestamp(item.date || new Date());

  const thumb = thumbFor(item.game);
  if (thumb) embed.setThumbnail(thumb);

  const ping = pingFor(item.game);
  const channel = await client.channels.fetch(channelId);
  await channel.send({
    content: ping ? `<@&${ping}>` : undefined,
    embeds: [embed],
    allowedMentions: ping ? { roles: [ping] } : undefined,
  });
  console.log(`🎮 Posted ${gameLabel}: ${item.title}`);
  return true;
}

async function gatherItems() {
  const items = [];
  try { items.push(...await fetchPoe1Items()); }
  catch (e) { console.error('🎮 PoE1 news RSS failed:', e.message); }
  items.push(...await fetchPoe2Items()); // self-contained: logs per-source failures
  return items;
}

async function poll(client) {
  if (running) return;
  running = true;
  try {
    const items = await gatherItems();
    if (items.length === 0) return;

    const state = await store.read();

    // First-ever run: baseline silently so we don't dump history.
    if (!state.poeBaselined) {
      await store.update(s => {
        s.poeSeenIds = items.map(i => i.id).slice(-SEEN_CAP);
        s.poeBaselined = true;
        s.poeForumBaselined = true; // forum items are already in `items` here
      });
      console.log(`🎮 PoE poller baselined (${items.length} items, no posts on first run)`);
      return;
    }

    // The forum source was added after the global baseline. Seed its existing
    // threads once, silently, so a backlog of old patch notes doesn't flood in.
    if (!state.poeForumBaselined) {
      const forumIds = items.filter(i => i.id.startsWith('forum_')).map(i => i.id);
      await store.update(s => {
        s.poeSeenIds = [...(s.poeSeenIds || []), ...forumIds].slice(-SEEN_CAP);
        s.poeForumBaselined = true;
      });
      console.log(`🎮 PoE forum source baselined (${forumIds.length} existing threads, no posts)`);
      return;
    }

    const seen = new Set(state.poeSeenIds || []);
    const fresh = items
      .filter(i => !seen.has(i.id))
      .sort((a, b) => a.date - b.date); // oldest first → chronological posts

    if (fresh.length === 0) return;

    // Only mark an item seen once it's actually been posted. A transient send
    // failure (rate-limit, missing perms, channel cache miss) or a not-yet-
    // configured channel must NOT consume the update — leave it unseen so the
    // next poll retries it. Items still in the source feed will be re-attempted
    // until they post or scroll out of the fetch window.
    const cutoff = Date.now() - MAX_POST_AGE_MS;
    const stale = fresh.filter(i => i.date.getTime() < cutoff);
    if (stale.length > 0) console.log(`🎮 Skipping ${stale.length} PoE update(s) past the max post age`);

    const newlySeen = stale.map(i => i.id);
    for (const item of fresh) {
      if (item.date.getTime() < cutoff) continue;
      try {
        // Forum items carry no body from the list page — fetch a preview now.
        if (item.id.startsWith('forum_') && !item.desc) {
          item.desc = await fetchForumSnippet(item.link, item.title);
        }
        const posted = await postItem(client, item);
        if (posted) newlySeen.push(item.id);
        else console.warn(`🎮 ${item.game} update not posted (no channel configured); will retry: ${item.title}`);
      } catch (e) {
        console.error('🎮 post failed (will retry next poll):', e.message);
      }
    }

    await store.update(s => {
      const merged = [...(s.poeSeenIds || []), ...newlySeen];
      s.poeSeenIds = merged.slice(-SEEN_CAP);
    });
  } finally {
    running = false;
  }
}

// Force-post the latest item per game, bypassing the seen-set. For /test-poe.
export async function postLatestForTest(client) {
  const results = [];
  for (const [game, fetcher] of [['poe1', fetchPoe1Items], ['poe2', fetchPoe2Items]]) {
    if (!channelFor(game)) { results.push({ game, skipped: 'no channel configured' }); continue; }
    let items;
    try { items = await fetcher(); }
    catch (e) { results.push({ game, error: e.message }); continue; }
    if (!items.length) { results.push({ game, skipped: 'no items found in source' }); continue; }
    const latest = [...items].sort((a, b) => b.date - a.date)[0];
    if (latest.id.startsWith('forum_') && !latest.desc) {
      latest.desc = await fetchForumSnippet(latest.link, latest.title);
    }
    try { await postItem(client, latest); results.push({ game, posted: latest.title }); }
    catch (e) { results.push({ game, error: e.message }); }
  }
  return { results };
}

export function startPoePatchPoller(client) {
  const enabled = !!(process.env.POE1_PATCH_CHANNEL_ID || process.env.POE2_PATCH_CHANNEL_ID);
  if (!enabled) {
    console.log('🎮 PoE updates disabled (no POE1_PATCH_CHANNEL_ID / POE2_PATCH_CHANNEL_ID set)');
    return;
  }
  console.log(`🎮 Starting PoE update poller (PoE1=news RSS, PoE2=Steam+forum; every ${INTERVAL_MS / 60000} min)`);
  setInterval(() => poll(client).catch(e => console.error('🎮 PoE poll error:', e.message)), INTERVAL_MS);
  poll(client).catch(e => console.error('🎮 PoE initial poll error:', e.message));
}
