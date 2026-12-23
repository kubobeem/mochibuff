// Channels: Telegram / Discord / Slack / LINE send+receive adapters.
// Zero deps: plain fetch against each platform's HTTP API. A channel
// is enabled only when its token is configured (config `channels` or
// env); unconfigured channels are inert, never crash the daemon.
//   telegram: Bot API long-polling (getUpdates) + sendMessage
//   discord:  webhook send; receive via daemon POST /channels/discord
//             (bot gateway needs a WebSocket; see note in README)
//   slack:    incoming-webhook send; receive via Events API payload
//             POSTed to /channels/slack (url_verification handled)
//   line:     Messaging API push/reply; receive via webhook POST to
//             /channels/line with x-line-signature HMAC verification
// Every inbound message is normalised to
//   { channel, senderId, senderName, text, replyTo }
// and routed through profiles.js before the agent sees it.
import crypto from 'node:crypto';

export const CHANNEL_NAMES = ['telegram', 'discord', 'slack', 'line'];

export function channelConfig(cfg = {}, env = process.env) {
  const c = cfg.channels || {};
  return {
    telegram: {
      token: c.telegram?.token || env.TELEGRAM_BOT_TOKEN || '',
      allowFrom: c.telegram?.allowFrom || [],
      apiBase: c.telegram?.apiBase || 'https://api.telegram.org',
    },
    discord: {
      webhookUrl: c.discord?.webhookUrl || env.DISCORD_WEBHOOK_URL || '',
      botToken: c.discord?.botToken || env.DISCORD_BOT_TOKEN || '',
      allowFrom: c.discord?.allowFrom || [],
      apiBase: c.discord?.apiBase || 'https://discord.com/api/v10',
    },
    slack: {
      webhookUrl: c.slack?.webhookUrl || env.SLACK_WEBHOOK_URL || '',
      botToken: c.slack?.botToken || env.SLACK_BOT_TOKEN || '',
      allowFrom: c.slack?.allowFrom || [],
      apiBase: c.slack?.apiBase || 'https://slack.com/api',
    },
    line: {
      channelAccessToken: c.line?.channelAccessToken || env.LINE_CHANNEL_ACCESS_TOKEN || '',
      channelSecret: c.line?.channelSecret || env.LINE_CHANNEL_SECRET || '',
      allowFrom: c.line?.allowFrom || [],
      apiBase: c.line?.apiBase || 'https://api.line.me',
    },
  };
}

export function enabledChannels(cfg = {}, env = process.env) {
  const c = channelConfig(cfg, env);
  const out = [];
  if (c.telegram.token) out.push('telegram');
  if (c.discord.webhookUrl || c.discord.botToken) out.push('discord');
  if (c.slack.webhookUrl || c.slack.botToken) out.push('slack');
  if (c.line.channelAccessToken) out.push('line');
  return out;
}

export function senderAllowed(channelCfg, senderId) {
  const allow = channelCfg?.allowFrom || [];
  if (!allow.length) return true;
  return allow.map(String).includes(String(senderId));
}

async function postJson(fetchImpl, url, body, headers = {}) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text().catch(() => '');
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  try { return JSON.parse(text); } catch { return { ok: true, text }; }
}

// Send `text` to a channel target (chat id / channel id / user id).
// replyTo may carry platform extras (LINE replyToken).
export async function sendChannelMessage(name, cfg, target, text, { fetchImpl = fetch, replyTo = null } = {}) {
  const c = channelConfig(cfg)[name];
  const chunk = String(text).slice(0, 4000);
  switch (name) {
    case 'telegram': {
      if (!c.token) throw new Error('telegram: no bot token configured');
      return postJson(fetchImpl, `${c.apiBase}/bot${c.token}/sendMessage`,
        { chat_id: target, text: chunk });
    }
    case 'discord': {
      if (c.botToken && target) {
        return postJson(fetchImpl, `${c.apiBase}/channels/${target}/messages`,
          { content: chunk }, { authorization: `Bot ${c.botToken}` });
      }
      if (!c.webhookUrl) throw new Error('discord: no webhookUrl or botToken configured');
      return postJson(fetchImpl, c.webhookUrl, { content: chunk });
    }
    case 'slack': {
      if (c.botToken && target) {
        return postJson(fetchImpl, `${c.apiBase}/chat.postMessage`,
          { channel: target, text: chunk }, { authorization: `Bearer ${c.botToken}` });
      }
      if (!c.webhookUrl) throw new Error('slack: no webhookUrl or botToken configured');
      return postJson(fetchImpl, c.webhookUrl, { text: chunk });
    }
    case 'line': {
      if (!c.channelAccessToken) throw new Error('line: no channelAccessToken configured');
      const headers = { authorization: `Bearer ${c.channelAccessToken}` };
      if (replyTo?.replyToken) {
        return postJson(fetchImpl, `${c.apiBase}/v2/bot/message/reply`,
          { replyToken: replyTo.replyToken, messages: [{ type: 'text', text: chunk }] }, headers);
      }
      return postJson(fetchImpl, `${c.apiBase}/v2/bot/message/push`,
        { to: target, messages: [{ type: 'text', text: chunk }] }, headers);
    }
    default:
      throw new Error('unknown channel ' + name);
  }
}

// Normalise an inbound webhook/poll payload. Returns an array of
// messages (LINE sends batches), [] for non-message events, or
// { challenge } for Slack url_verification.
export function parseChannelEvent(name, payload) {
  if (!payload || typeof payload !== 'object') return [];
  switch (name) {
    case 'telegram': {
      const m = payload.message || payload.edited_message;
      if (!m?.text) return [];
      return [{
        channel: 'telegram',
        senderId: String(m.from?.id ?? ''),
        senderName: m.from?.username || m.from?.first_name || '',
        text: m.text,
        replyTo: { chatId: m.chat?.id },
        target: m.chat?.id,
      }];
    }
    case 'discord': {
      // Bot gateway MESSAGE_CREATE shape, or a plain {content,...}.
      const m = payload.d || payload;
      if (payload.t && payload.t !== 'MESSAGE_CREATE') return [];
      if (!m.content || m.author?.bot) return [];
      return [{
        channel: 'discord',
        senderId: String(m.author?.id ?? ''),
        senderName: m.author?.username || '',
        text: m.content,
        replyTo: { channelId: m.channel_id },
        target: m.channel_id,
      }];
    }
    case 'slack': {
      if (payload.type === 'url_verification') return { challenge: payload.challenge };
      const e = payload.event || payload;
      if (e.type && e.type !== 'message' && e.type !== 'app_mention') return [];
      if (!e.text || e.bot_id || e.subtype) return [];
      return [{
        channel: 'slack',
        senderId: String(e.user ?? ''),
        senderName: e.username || '',
        text: String(e.text).replace(/<@[A-Z0-9]+>/g, '').trim(),
        replyTo: { channelId: e.channel, threadTs: e.thread_ts || e.ts },
        target: e.channel,
      }];
    }
    case 'line': {
      const out = [];
      for (const e of payload.events || []) {
        if (e.type !== 'message' || e.message?.type !== 'text') continue;
        out.push({
          channel: 'line',
          senderId: String(e.source?.userId ?? ''),
          senderName: '',
          text: e.message.text,
          replyTo: { replyToken: e.replyToken },
          target: e.source?.userId,
        });
      }
      return out;
    }
    default:
      return [];
  }
}

// LINE webhook signature: base64(HMAC-SHA256(channelSecret, rawBody)).
export function verifyLineSignature(secret, rawBody, signature) {
  if (!secret) return true; // not configured: caller decides policy
  if (!signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
  const a = Buffer.from(expected), b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Telegram long-polling loop. onMessage(msg) may return a reply string,
// which is sent back to the same chat. Injectable fetch for tests;
// stop() ends the loop after the current poll.
export class TelegramPoller {
  constructor(cfg, onMessage, { fetchImpl = fetch, pollTimeoutSec = 25 } = {}) {
    this.cfg = cfg;
    this.onMessage = onMessage;
    this.fetchImpl = fetchImpl;
    this.pollTimeoutSec = pollTimeoutSec;
    this.offset = 0;
    this.stopped = false;
  }

  async pollOnce() {
    const c = channelConfig(this.cfg).telegram;
    if (!c.token) return 0;
    const url = `${c.apiBase}/bot${c.token}/getUpdates?timeout=${this.pollTimeoutSec}&offset=${this.offset}`;
    const res = await this.fetchImpl(url, { signal: AbortSignal.timeout((this.pollTimeoutSec + 10) * 1000) });
    if (!res.ok) throw new Error(`telegram getUpdates HTTP ${res.status}`);
    const data = await res.json();
    let handled = 0;
    for (const update of data.result || []) {
      this.offset = Math.max(this.offset, update.update_id + 1);
      for (const msg of parseChannelEvent('telegram', update)) {
        if (!senderAllowed(c, msg.senderId)) continue;
        handled++;
        const reply = await this.onMessage(msg);
        if (reply) {
          await sendChannelMessage('telegram', this.cfg, msg.target, reply,
            { fetchImpl: this.fetchImpl }).catch(() => {});
        }
      }
    }
    return handled;
  }

  async run(log = () => {}) {
    while (!this.stopped) {
      try { await this.pollOnce(); }
      catch (e) {
        log('telegram poll error: ' + e.message);
        await new Promise(r => setTimeout(r, 5000));
      }
    }
  }

  stop() { this.stopped = true; }
}
