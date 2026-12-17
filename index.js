'use strict';

require('dotenv').config();

const express = require('express');
const crypto = require('crypto');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const KICK_API = 'https://api.kick.com';
const TOKEN_URL = process.env.KICK_TOKEN_URL || 'https://id.kick.com/oauth/token';

const config = {
  clientId: process.env.KICK_CLIENT_ID || '',
  clientSecret: process.env.KICK_CLIENT_SECRET || '',
  accessToken: process.env.KICK_ACCESS_TOKEN || '',
  refreshToken: process.env.KICK_REFRESH_TOKEN || '',
  broadcasterId: process.env.KICK_BROADCASTER_USER_ID || '',
  webhookPublicKey: process.env.KICK_WEBHOOK_PUBLIC_KEY || '',
  publicBaseUrl: process.env.PUBLIC_BASE_URL || '',
  adminKey: process.env.ADMIN_KEY || '',
  secondaryUrl: process.env.SECONDARY_STREAM_URL || '',
  keywords: csv(process.env.KEYWORDS || '#ask,@me'),
  events: csv(process.env.KICK_EVENTS || 'channel.followed,channel.raid,channel.subscription.new,chat.message.sent'),
  followPush: process.env.FOLLOW_PUSH !== 'false',
  raidPush: process.env.RAID_PUSH !== 'false',
  subscriptionPush: process.env.SUBSCRIPTION_PUSH !== 'false',
  minMessageGapMs: Number(process.env.MIN_MESSAGE_GAP_MS || 8000),
  dedupeTtlMs: Number(process.env.DEDUPE_TTL_MS || 900000),
  maxQueue: Number(process.env.MAX_MESSAGE_QUEUE || 20),
  maxTimestampSkewMs: Number(process.env.MAX_WEBHOOK_SKEW_MS || 300000)
};

let accessToken = config.accessToken;
let publicKey = config.webhookPublicKey;
let lastMessageAt = 0;
let sending = false;
const messageQueue = [];
const seenEvents = new Map();

function csv(value) {
  return String(value).split(',').map((item) => item.trim()).filter(Boolean);
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'kick-engagement-automation',
    tokenConfigured: Boolean(accessToken || config.refreshToken),
    broadcasterConfigured: Boolean(config.broadcasterId),
    publicUrlConfigured: Boolean(config.publicBaseUrl),
    queueDepth: messageQueue.length
  });
});

app.post('/webhooks/kick', express.raw({ type: 'application/json', limit: '256kb' }), async (req, res) => {
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');

  try {
    verifyKickWebhook(req.headers, rawBody);
    const eventId = req.headers['kick-event-message-id'] || sha256(rawBody);

    if (isDuplicate(eventId)) {
      return res.status(202).json({ accepted: true, duplicate: true });
    }

    rememberEvent(eventId);
    const payload = JSON.parse(rawBody.toString('utf8'));
    const eventName = normalizeEventName(
      payload.event || payload.type || req.headers['kick-event-type'] || ''
    );

    res.status(202).json({ accepted: true });
    processEvent(eventName, payload).catch((error) => console.error('Event processing failed:', error));
  } catch (error) {
    console.error('Webhook rejected:', error.message);
    return res.status(401).json({ error: 'invalid webhook' });
  }
});

app.use(express.json({ limit: '32kb' }));

app.post('/admin/subscribe', async (req, res) => {
  if (!config.adminKey || req.get('x-admin-key') !== config.adminKey) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  try {
    const result = await createKickSubscriptions();
    res.json(result);
  } catch (error) {
    console.error('Subscription registration failed:', error);
    res.status(500).json({ error: error.message });
  }
});

async function processEvent(eventName, payload) {
  if (eventName === 'chat.message.sent') {
    return handleChatMessage(payload);
  }

  const username = extractUsername(payload);
  const suffix = config.secondaryUrl ? ` Check out ${config.secondaryUrl}` : '';

  if (config.followPush && ['channel.followed', 'followed', 'follow'].includes(eventName)) {
    return enqueueMessage(`Thanks for the follow${username ? `, @${username}` : ''}.${suffix}`, 'follow');
  }

  if (config.raidPush && ['channel.raid', 'raided', 'raid'].includes(eventName)) {
    return enqueueMessage(`Welcome from the raid${username ? `, @${username}` : ''}.${suffix}`, 'raid');
  }

  if (config.subscriptionPush && ['channel.subscription.new', 'subscribed', 'subscription'].includes(eventName)) {
    return enqueueMessage(`Thanks for the subscription${username ? `, @${username}` : ''}.${suffix}`, 'subscription');
  }
}

async function handleChatMessage(payload) {
  const text = extractMessageText(payload);
  const username = extractUsername(payload);
  const match = config.keywords.find((keyword) => text.toLowerCase().includes(keyword.toLowerCase()));

  if (!match) return;

  const suffix = config.secondaryUrl ? ` Try this other stream: ${config.secondaryUrl}` : '';
  await enqueueMessage(`@${username || 'viewer'} I saw ${match}. Ask your question and I’ll bring it into the conversation.${suffix}`, 'keyword');
}

async function enqueueMessage(message, reason) {
  const content = String(message).replace(/\s+/g, ' ').trim().slice(0, 500);
  if (!content) return;

  if (messageQueue.length >= config.maxQueue) {
    console.warn('Dropping engagement message because the queue is full');
    return;
  }

  messageQueue.push({ content, reason });
  void processMessageQueue();
}

async function processMessageQueue() {
  if (sending) return;
  sending = true;

  try {
    while (messageQueue.length) {
      const wait = config.minMessageGapMs - (Date.now() - lastMessageAt);
      if (wait > 0) await sleep(wait);

      const item = messageQueue.shift();
      try {
        await postKickMessage(item.content);
        lastMessageAt = Date.now();
        console.log(`Sent ${item.reason} message`);
      } catch (error) {
        console.error(`Could not send ${item.reason} message:`, error.message);
      }
    }
  } finally {
    sending = false;
  }
}

async function postKickMessage(content) {
  const token = await getAccessToken();
  const response = await fetch(`${KICK_API}/public/v1/chat`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ type: 'bot', content })
  });

  if (response.status === 401 && config.refreshToken) {
    accessToken = await refreshAccessToken();
    return postKickMessage(content);
  }

  if (!response.ok) throw new Error(`Kick chat request failed: HTTP ${response.status}`);
  return response.json().catch(() => ({}));
}

async function createKickSubscriptions() {
  if (!config.broadcasterId || !config.publicBaseUrl) {
    throw new Error('KICK_BROADCASTER_USER_ID and PUBLIC_BASE_URL are required');
  }

  const token = await getAccessToken();
  const response = await fetch(`${KICK_API}/public/v1/events/subscriptions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      broadcaster_user_id: Number(config.broadcasterId),
      method: 'webhook',
      events: config.events.map((name) => ({ name, version: 1 }))
    })
  });

  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Kick subscription request failed: HTTP ${response.status} ${JSON.stringify(body)}`);
  return body;
}

async function getAccessToken() {
  if (accessToken) return accessToken;
  return refreshAccessToken();
}

async function refreshAccessToken() {
  if (!config.clientId || !config.clientSecret || !config.refreshToken) {
    throw new Error('Kick OAuth refresh credentials are incomplete');
  }

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: config.refreshToken,
    client_id: config.clientId,
    client_secret: config.clientSecret
  });

  const response = await fetch(process.env.KICK_TOKEN_URL || TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    throw new Error(`Kick OAuth refresh failed: HTTP ${response.status}`);
  }

  accessToken = payload.access_token;
  return accessToken;
}

function verifyKickWebhook(headers, rawBody) {
  const signature = headers['kick-event-signature'];
  const messageId = headers['kick-event-message-id'];
  const timestamp = headers['kick-event-message-timestamp'];

  if (!signature || !messageId || !timestamp) {
    throw new Error('Missing Kick webhook signature headers');
  }

  const timestampMs = Date.parse(timestamp);
  if (!Number.isNaN(timestampMs) && Math.abs(Date.now() - timestampMs) > config.maxTimestampSkewMs) {
    throw new Error('Webhook timestamp is outside the accepted window');
  }

  if (!publicKey) {
    throw new Error('KICK_WEBHOOK_PUBLIC_KEY is not configured');
  }

  const signedPayload = Buffer.concat([
    Buffer.from(String(messageId)),
    Buffer.from(String(timestamp)),
    rawBody
  ]);

  const valid = crypto.verify(
    null,
    signedPayload,
    publicKey,
    Buffer.from(String(signature), 'base64')
  );

  if (!valid) throw new Error('Kick webhook signature verification failed');
}

function extractMessageText(payload) {
  return String(
    payload.content ||
    payload.message?.content ||
    payload.message?.text ||
    payload.data?.content ||
    payload.data?.message?.content ||
    payload.data?.message?.text ||
    ''
  );
}

function extractUsername(payload) {
  return String(
    payload.sender?.username ||
    payload.sender?.name ||
    payload.user?.username ||
    payload.user?.name ||
    payload.follower?.username ||
    payload.follower?.name ||
    payload.subscriber?.username ||
    payload.subscriber?.name ||
    payload.data?.sender?.username ||
    payload.data?.user?.username ||
    ''
  );
}

function normalizeEventName(value) {
  return String(value || '').toLowerCase().replace(/[_\s]+/g, '.');
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function isDuplicate(eventId) {
  return seenEvents.has(eventId);
}

function rememberEvent(eventId) {
  seenEvents.set(eventId, Date.now());
  for (const [id, timestamp] of seenEvents) {
    if (Date.now() - timestamp > config.dedupeTtlMs) seenEvents.delete(id);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

app.listen(PORT, () => {
  console.log(`Kick engagement automation listening on port ${PORT}`);
});
