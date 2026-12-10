import { Client, GatewayIntentBits, EmbedBuilder, Partials } from 'discord.js';
import Parser from 'rss-parser';
import express from 'express';
import dotenv from 'dotenv';
import { mountMembershipRoutes } from './membership/routes.js';
import { registerCommands, attachInteractionHandler } from './membership/commands.js';
import { reconcile } from './membership/reconcile.js';
import { RECONCILE_INTERVAL_MS } from './membership/config.js';
import { attachWelcomeDmHandler } from './membership/welcome.js';
import { buildVideoNotificationRow } from './membership/linkButton.js';
import { startStatsLoop } from './stats.js';
import { notifyOps } from './ops.js';
import { attachVerifyJoinHandler } from './verify.js';
import { attachAuditHandlers } from './audit.js';
import { mountCaptchaRoutes } from './captcha.js';
import { startPoePatchPoller, postLatestForTest } from './poePatchNotes.js';
import { VIDEO } from './copy.js';

dotenv.config();

// Verify required environment variables
const required = ['DISCORD_TOKEN', 'DISCORD_CHANNEL_ID', 'YOUTUBE_RSS_URL'];
const missing = required.filter(key => !process.env[key]);
if (missing.length > 0) {
  console.error(`❌ Missing required environment variables: ${missing.join(', ')}`);
  process.exit(1);
}

const MEMBERSHIP_ENABLED = !!(
  process.env.DISCORD_GUILD_ID &&
  process.env.DISCORD_CLIENT_ID &&
  process.env.DISCORD_CLIENT_SECRET &&
  process.env.SE_JWT &&
  process.env.PUBLIC_BASE_URL
);
if (!MEMBERSHIP_ENABLED) {
  console.warn('⚠️ Membership sync disabled — missing one or more of: DISCORD_GUILD_ID, DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, SE_JWT, PUBLIC_BASE_URL');
}

console.log('✅ Environment variables loaded');
console.log(`   - Channel ID: ${process.env.DISCORD_CHANNEL_ID}`);
console.log(`   - Role ID: ${process.env.DISCORD_ROLE_ID || 'not set'}`);
console.log(`   - Token: ${process.env.DISCORD_TOKEN ? '***' + process.env.DISCORD_TOKEN.slice(-10) : 'MISSING'}`);

const app = express();
const parser = new Parser();
const CHECK_INTERVAL = 5 * 60 * 1000; // 5 minutes

// Discord bot setup
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,    // privileged — enable in dev portal
    GatewayIntentBits.GuildMessages,   // for audit log
    GatewayIntentBits.MessageContent,  // privileged — enable in dev portal
    GatewayIntentBits.GuildModeration, // ban/unban events for audit
  ],
  // Required to receive delete/edit events for messages (and leave events for
  // members) that aren't in the bot's cache — e.g. anything from before the
  // bot last started. Without these, the audit log only catches activity on
  // messages the bot saw posted while running.
  partials: [
    Partials.Message,
    Partials.Channel,
    Partials.GuildMember,
    Partials.User,
  ],
});

let notificationChannel = null;
let lastVideoId = null;

// An 'error' event with no listener, or an unhandled rejection, would otherwise
// take the whole process down. Both are survivable, so log and alert instead.
client.on('error', (error) => {
  console.error('❌ Discord client error:', error);
  notifyOps(client, 'client_error', `⚠️ **Discord client error:** \`${String(error?.message ?? error).slice(0, 500)}\``);
});

process.on('unhandledRejection', (reason) => {
  console.error('❌ Unhandled rejection:', reason);
  notifyOps(client, 'unhandled_rejection', `⚠️ **Unhandled rejection:** \`${String(reason?.message ?? reason).slice(0, 500)}\``);
});

// State is unknown after an uncaught exception, so alert and exit; Railway
// restarts the process. The timer caps how long the alert can delay the exit.
process.on('uncaughtException', (error) => {
  console.error('❌ Uncaught exception:', error);
  setTimeout(() => process.exit(1), 5000);
  notifyOps(client, 'uncaught_exception', `🚨 **Bot crashed, restarting:** \`${String(error?.message ?? error).slice(0, 500)}\``)
    .finally(() => process.exit(1));
});

client.once('ready', async () => {
  console.log(`✅ Bot logged in as ${client.user.tag}`);

  // Get the notification channel. Non-fatal — if it's missing, we just skip
  // video notifications; membership sync, slash commands, etc. still run.
  try {
    notificationChannel = await client.channels.fetch(process.env.DISCORD_CHANNEL_ID);
    console.log(`✅ Connected to channel: ${notificationChannel.name}`);
  } catch (error) {
    console.error('⚠️ Could not fetch notification channel — video notifications disabled:', error.message);
    notificationChannel = null;
  }

  // Start video polling only if we have somewhere to post.
  if (notificationChannel) {
    await initializeLastVideo();
    console.log(`🔄 Starting YouTube RSS polling (every ${CHECK_INTERVAL / 60000} minutes)`);
    setInterval(checkForNewVideos, CHECK_INTERVAL);
  } else {
    console.warn('⚠️ Skipping YouTube RSS polling (no notification channel)');
  }

  // Membership sync
  if (MEMBERSHIP_ENABLED) {
    try {
      await registerCommands();
      attachInteractionHandler(client);
      attachWelcomeDmHandler(client);
      console.log(`🔁 Starting membership reconcile loop (every ${RECONCILE_INTERVAL_MS / 60000} minutes)`);
      setInterval(() => reconcile(client).catch(e => console.error('reconcile error:', e.message)), RECONCILE_INTERVAL_MS);
      reconcile(client).catch(e => console.error('initial reconcile error:', e.message));
    } catch (e) {
      console.error('❌ Membership setup failed:', e.message);
    }
  }

  startStatsLoop(client);
  startPoePatchPoller(client);

  if (process.env.DISCORD_UNVERIFIED_ROLE_ID) {
    attachVerifyJoinHandler(client);
    console.log('🛂 Verification gate active');
  }

  if (process.env.BOT_AUDIT_CHANNEL_ID) {
    attachAuditHandlers(client);
    console.log('📜 Audit log active');
  }
});

async function initializeLastVideo() {
  try {
    const feed = await parser.parseURL(process.env.YOUTUBE_RSS_URL);
    if (feed.items && feed.items.length > 0) {
      lastVideoId = feed.items[0].id;
      console.log(`📌 Initialized with latest video: ${feed.items[0].title}`);
    }
  } catch (error) {
    console.error('❌ Error initializing:', error.message);
  }
}

let consecutiveFeedFailures = 0;
const FEED_FAIL_ALERT_THRESHOLD = 3;

async function checkForNewVideos() {
  try {
    const feed = await parser.parseURL(process.env.YOUTUBE_RSS_URL);
    consecutiveFeedFailures = 0;

    if (!feed.items || feed.items.length === 0) {
      console.log('⚠️ No videos found in feed');
      return;
    }

    const latestVideo = feed.items[0];

    // Check if this is a new video
    if (lastVideoId && latestVideo.id === lastVideoId) {
      console.log('✓ No new videos');
      return;
    }

    // New video detected!
    console.log(`🎥 New video detected: ${latestVideo.title}`);
    lastVideoId = latestVideo.id;

    // Send notification
    await sendVideoNotification(latestVideo, feed);

  } catch (error) {
    consecutiveFeedFailures++;
    console.error('❌ Error checking for videos:', error.message);
    if (consecutiveFeedFailures >= FEED_FAIL_ALERT_THRESHOLD) {
      notifyOps(client, 'rss_feed_failed',
        `🚨 **YouTube RSS poll failed ${consecutiveFeedFailures}× in a row.** Last error: \`${error.message}\``)
        .catch(() => {});
    }
  }
}

async function sendVideoNotification(video, feed) {
  if (!notificationChannel) {
    console.error('❌ Notification channel not available');
    return { ok: false, error: 'Notification channel not available' };
  }

  // Extract video ID from the link
  const videoId = video.id.split(':').pop();
  const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;

  // Role mention + message (Discord will auto-embed the YouTube link)
  const content = VIDEO.notification({
    roleMention: process.env.DISCORD_ROLE_ID ? `<@&${process.env.DISCORD_ROLE_ID}>` : '',
    feedTitle: feed.title,
    videoTitle: video.title,
    videoUrl,
  });

  const components = [buildVideoNotificationRow(MEMBERSHIP_ENABLED)];

  try {
    await notificationChannel.send({ content, components });
    console.log(`✅ Notification sent for: ${video.title}`);
    return { ok: true };
  } catch (error) {
    console.error('❌ Error sending notification:', error.message);
    return { ok: false, error: error.message };
  }
}

// The test endpoints post (and ping) for real, so they need ?key=TEST_ENDPOINT_KEY.
// With no key configured they are off.
function requireTestKey(req, res, next) {
  const key = process.env.TEST_ENDPOINT_KEY;
  if (!key || req.query.key !== key) return res.status(404).json({ error: 'Not found' });
  next();
}

// Test endpoint to manually trigger notification with latest video
app.get('/test', requireTestKey, async (req, res) => {
  try {
    const feed = await parser.parseURL(process.env.YOUTUBE_RSS_URL);

    if (!feed.items || feed.items.length === 0) {
      return res.status(404).json({ error: 'No videos found' });
    }

    const latestVideo = feed.items[0];

    if (!notificationChannel) {
      return res.status(500).json({ error: 'Bot not connected to channel' });
    }

    const result = await sendVideoNotification(latestVideo, feed);

    res.status(result.ok ? 200 : 502).json({
      success: result.ok,
      ...(result.ok ? {} : { error: result.error }),
      channel: notificationChannel.name,
      channelId: notificationChannel.id,
      video: latestVideo.title,
      url: `https://www.youtube.com/watch?v=${latestVideo.id.split(':').pop()}`
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Test endpoint — force-posts the latest PoE patch note for each game
app.get('/test-poe', requireTestKey, async (req, res) => {
  try {
    const result = await postLatestForTest(client);
    if (result.error) return res.status(502).json({ success: false, ...result });
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Health check endpoint
app.get('/', (req, res) => {
  res.json({
    status: 'online',
    bot: client.user?.tag || 'not ready',
    channel: notificationChannel?.name || 'not connected',
    lastVideo: lastVideoId || 'none',
    uptime: process.uptime()
  });
});

if (MEMBERSHIP_ENABLED) {
  mountMembershipRoutes(app, client);
}

mountCaptchaRoutes(app, client);

// Start Express server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🌐 Test server listening on port ${PORT}`);
});

// Login to Discord with error handling
console.log('🔑 Attempting to login to Discord...');
client.login(process.env.DISCORD_TOKEN).catch(error => {
  console.error('❌ Failed to login to Discord:', error.message);
  process.exit(1);
});
