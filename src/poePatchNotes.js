// PoE patch-note poster. Each game has one official source:
//   - PoE1: the "Patch Notes" board on the pathofexile.com forum. Server-rendered
//     HTML behind a Cloudflare User-Agent filter, so it needs a browser UA.
//   - PoE2: the "Patch Notes" category on pathofexile2.com/community, where GGG
//     moved PoE2 notes with the 1.0 release. Read through the JSON endpoint the
//     site itself uses; it is undocumented, so it may change without notice.
//
// Seen-IDs persist in the store so a restart/redeploy never silently swallows
// an update that dropped while the bot was down, up to MAX_POST_AGE_MS old.

import { EmbedBuilder } from 'discord.js';
import { POE } from './copy.js';
import { store } from './membership/store.js';
import { notifyOps } from './ops.js';

const POE1_FORUM_URL = process.env.POE1_PATCH_FORUM_URL || 'https://www.pathofexile.com/forum/view-forum/patch-notes';
const POE2_SITE = 'https://pathofexile2.com';
// Overridable in case the UA needs refreshing to keep clearing the filter.
const FORUM_UA = process.env.POE_FORUM_USER_AGENT ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const INTERVAL_MS = Number(process.env.POE_CHECK_INTERVAL_MIN || 10) * 60_000;
const FETCH_TIMEOUT_MS = 30_000;
const SNIPPET_MAX = 480;
const SEEN_CAP = 300;
// Unseen items older than this are marked seen without posting, so a first run
// or a long outage doesn't dump (and ping for) the whole backlog.
const MAX_POST_AGE_MS = Number(process.env.POE_MAX_POST_AGE_HOURS || 48) * 60 * 60_000;
const SOURCE_FAIL_ALERT_THRESHOLD = 3;

let running = false;

// Both sources only carry patch threads, plus the odd server notice.
function isPatchNote(title) {
  return !/\b(restart|maintenance)\b/i.test(title || '');
}

function decodeEntities(s) {
  return (s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

// Turn a forum post's HTML into readable plain text, keeping list/section
// breaks so the Discord embed stays scannable.
function htmlToText(html) {
  const withBreaks = (html || '')
    .replace(/<li[^>]*>/gi, '\n• ')
    .replace(/<\/(p|h[1-6]|ul|ol|tr|div)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n');
  return decodeEntities(withBreaks.replace(/<[^>]+>/g, ''));
}

// Same for the PoE2 site's rich-text JSON (nested nodes with text leaves).
function docToText(node) {
  if (!node) return '';
  if (node.type === 'text') return node.text || '';
  if (node.type === 'hardBreak') return '\n';
  const inner = (node.content || []).map(docToText).join('');
  if (node.type === 'listItem') return `• ${inner}`;
  return node.type === 'paragraph' || node.type === 'heading' ? `${inner}\n` : inner;
}

function toSnippet(raw, title) {
  let text = raw
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  // Drop the leading header the embed title already shows.
  if (title && text.toLowerCase().startsWith(title.toLowerCase())) text = text.slice(title.length).trim();
  return text.length > SNIPPET_MAX ? text.slice(0, SNIPPET_MAX).replace(/\s+\S*$/, '') + ' …' : text;
}

async function fetchPoe1Items() {
  const res = await fetch(POE1_FORUM_URL, {
    headers: { 'User-Agent': FORUM_UA, Accept: 'text/html' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`PoE1 forum ${res.status}`);
  const out = [];
  let rows = 0;
  // One table row per thread. Matching within a row keeps links elsewhere on
  // the page (e.g. the nav menu) from being paired with a thread's date.
  for (const row of (await res.text()).split(/<tr\b/i).slice(1)) {
    const thread = row.match(/<div class="title">\s*<a href="\/forum\/view-thread\/(\d+)"[^>]*>([^<]+)<\/a>/);
    const posted = row.match(/<span class="post_date">,?\s*([^<]+)<\/span>/);
    if (!thread || !posted) continue;
    rows++;
    const title = decodeEntities(thread[2]).trim();
    if (!isPatchNote(title)) continue;
    // The forum prints local time without a zone, so it can be hours off; never
    // let that put an item in the future.
    const parsed = Date.parse(posted[1]);
    out.push({
      id: `forum_${thread[1]}`,
      game: 'poe1',
      title,
      link: `https://www.pathofexile.com/forum/view-thread/${thread[1]}`,
      date: new Date(Math.min(Number.isNaN(parsed) ? Date.now() : parsed, Date.now())),
      desc: '',
    });
  }
  if (rows === 0) throw new Error('PoE1 forum: no threads found, page layout may have changed');
  return out;
}

// The thread list carries no body, so this is a second request made only for an
// item about to be posted. Best-effort: a missing snippet never blocks the post.
async function fetchForumSnippet(threadUrl, title) {
  try {
    const res = await fetch(threadUrl, {
      headers: { 'User-Agent': FORUM_UA, Accept: 'text/html' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return '';
    // OP body = the first post's content div, just before its signature div.
    const m = (await res.text()).match(/class="content-container">[\s\S]*?<div class="content">([\s\S]*?)<\/div>\s*<div class="signature"/);
    return m ? toSnippet(htmlToText(m[1]), title) : '';
  } catch {
    return '';
  }
}

async function fetchPoe2Items() {
  const res = await fetch(`${POE2_SITE}/internal-api/community/posts?tags[]=patch-notes&sort=new&limit=10`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`PoE2 community ${res.status}`);
  const { data } = await res.json();
  if (!Array.isArray(data)) throw new Error('PoE2 community: unexpected response');
  // Re-check the tag: the endpoint returns every post if it ignores the filter.
  return data
    .filter(p => p.author?.staff && p.tags?.some(t => t.id === 'patch-notes') && isPatchNote(p.title))
    .map(p => ({
      id: `poe2_${p.id}`,
      game: 'poe2',
      title: p.title || 'Update',
      link: `${POE2_SITE}/community/post/${p.id}`,
      date: new Date(p.createTime),
      desc: toSnippet(docToText(p.content), p.title),
    }));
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

const SOURCES = { poe1: fetchPoe1Items, poe2: fetchPoe2Items };
const failures = { poe1: 0, poe2: 0 };

// Each game is isolated so one source failing never suppresses the other.
async function gatherItems(client) {
  const items = [];
  for (const [game, fetchItems] of Object.entries(SOURCES)) {
    if (!channelFor(game)) continue;
    try {
      items.push(...await fetchItems());
      failures[game] = 0;
    } catch (e) {
      failures[game]++;
      console.error(`🎮 ${game} patch-note source failed:`, e.message);
      if (failures[game] >= SOURCE_FAIL_ALERT_THRESHOLD) {
        await notifyOps(client, `${game}_source_failed`,
          `🚨 **${game} patch-note source failed ${failures[game]}× in a row.** Last error: \`${e.message}\``);
      }
    }
  }
  return items;
}

async function poll(client) {
  if (running) return;
  running = true;
  try {
    const items = await gatherItems(client);
    if (items.length === 0) return;

    const state = await store.read();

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
        if (item.game === 'poe1' && !item.desc) {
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
  for (const [game, fetcher] of Object.entries(SOURCES)) {
    if (!channelFor(game)) { results.push({ game, skipped: 'no channel configured' }); continue; }
    let items;
    try { items = await fetcher(); }
    catch (e) { results.push({ game, error: e.message }); continue; }
    if (!items.length) { results.push({ game, skipped: 'no items found in source' }); continue; }
    const latest = [...items].sort((a, b) => b.date - a.date)[0];
    if (latest.game === 'poe1' && !latest.desc) {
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
  console.log(`🎮 Starting PoE patch-note poller (every ${INTERVAL_MS / 60000} min)`);
  setInterval(() => poll(client).catch(e => console.error('🎮 PoE poll error:', e.message)), INTERVAL_MS);
  poll(client).catch(e => console.error('🎮 PoE initial poll error:', e.message));
}
