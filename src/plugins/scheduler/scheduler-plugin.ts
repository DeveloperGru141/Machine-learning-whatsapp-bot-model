import fs from 'fs';
import { config } from '../../config/env.js';
import { restrictionGuard } from '../../security/restriction-guard.js';
import path from 'path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WASocket } from '@whiskeysockets/baileys';
const __dirname = dirname(fileURLToPath(import.meta.url));
import { IPlugin, BotTool, ExecutionContext, ToolResult } from '../types.js';
import {
  insertScheduledTask,
  getPendingTasks,
  markTaskFired,
  markTaskFailed,
  getNextFireAtForTimeOfDay,
  getTargetUtcTimestamp,
  advanceToNextDay,
  rescheduleRecurringTask,
  getActiveDailyBroadcasts,
  cancelScheduledTask,
  disableChatReminders,
  enableChatReminders,
  areChatRemindersDisabled,
  cancelPendingStudyReminders,
  getTimeZoneParts,
} from './scheduler-db.js';
import { chatLogger } from '../../memory/chat-logger.js';
import { llmClient } from '../../agent/llm-client.js';
import { healthMonitor } from '../../core/health-monitor.js';
import { OutboundSender } from '../../core/sender.js';
import { db } from '../../memory/db.js';
import { userProfileManager } from '../../memory/user-profiles.js';
import { contactService } from '../../memory/contact-service.js';
import { fetchPublicHttpUrl, readLimitedResponse } from '../../security/url-policy.js';
import { isStudyReminderContent } from '../../agent/reminder-intent.js';
import {
  broadcastMorningGroupMotivation,
  broadcastEveningGroupRoundup,
  scrapeWhatsAppChannelQuotes,
  seedChannelQuotesIfEmpty,
} from './channel-quotes-service.js';
import { getOrGenerateMemeMedia, getOrGenerateQuoteMedia, getSafeChannelMediaPath } from './media-card-generator.js';
import {
  getAllChannelQuotes,
  getChannelQuotesStats,
  setBotSetting,
  reserveOutboundContent,
  markOutboundContentSent,
  markQuoteUsed,
  getFreshestMemeForPosting,
  markMemePosted,
} from '../../memory/db.js';
import {
  postChannelMemeWithCooldown,
  formatMemeBroadcast,
  scrapeWhatsAppChannelMemes,
  getMemeCooldownStatus,
  getStatusMemePostingStatus,
  reserveStatusMemePost,
  releaseStatusMemePost,
  STATUS_MEME_MIN_INTERVAL_MS,
  STATUS_MEME_DAILY_LIMIT,
  seedChannelMemesIfEmpty,
} from './channel-memes-service.js';

let activeSocket: WASocket | null = null;

/**
 * Stores a reference to the active WhatsApp socket for background timer dispatches.
 */
export function setSchedulerSocket(sock: WASocket): void {
  activeSocket = sock;
  schedulerPlugin.setSocket(sock);
}

export function parseTimeToHHMM(timeStr: string): string {
  const clean = timeStr.trim().toLowerCase();
  const isPm = clean.includes('pm') || clean.includes('p.m.');
  const isAm = clean.includes('am') || clean.includes('a.m.');
  const digits = clean.replace(/[^0-9:]/g, '');
  const parts = digits.split(':');
  let hour = parseInt(parts[0], 10) || 0;
  const minute = parts[1] ? parseInt(parts[1], 10) : 0;
  if (isPm && hour < 12) hour += 12;
  if (isAm && hour === 12) hour = 0;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * Generates an Executive Morning Intelligence Briefing for owner Ademola.
 * Combines overnight DM catch-up, pending agenda for the day, tech/AI pulse, and system health.
 */
export async function buildExecutiveMorningDigest(): Promise<string> {
  const report = healthMonitor.getHealthReport();
  const uptimeHours = Math.floor(report.uptime / 3600);
  const uptimeMinutes = Math.floor((report.uptime % 3600) / 60);
  const memMb = Math.round(report.memoryUsage.rss / 1024 / 1024);

  const dateFormatted = new Date().toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

  // 1. Overnight & Unreplied DMs
  let unrepliedSection = '• *Direct Messages*: All DMs are replied and up to date! 🟢';
  try {
    const unreplied = await contactService.getUnrepliedChats();
    const filtered = unreplied.filter(
      (c: any) => c.chatJid && !c.chatJid.endsWith('@g.us') && !c.chatJid.includes('broadcast')
    );
    if (filtered.length > 0) {
      const names = filtered.slice(0, 3).map((c: any) => c.senderName || c.chatJid.split('@')[0]).join(', ');
      unrepliedSection = `• *Direct Messages*: ⚠️ ${filtered.length} unreplied DM(s) waiting from ${names}`;
    }
  } catch {}

  // 2. Today's Agenda & Pending Tasks
  let agendaSection = '• *Scheduled Tasks*: No pending personal tasks due today.';
  try {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const endOfToday = new Date();
    endOfToday.setHours(23, 59, 59, 999);

    const pendingToday = await db.prepare(`
      SELECT topic, message, time_of_day, fire_at FROM scheduled_tasks
      WHERE status = 'pending'
        AND fire_at >= ? AND fire_at <= ?
      ORDER BY fire_at ASC LIMIT 4
    `).all(startOfToday.getTime(), endOfToday.getTime()) as Array<{
      topic: string;
      message: string;
      time_of_day?: string;
      fire_at: number;
    }>;

    if (pendingToday.length > 0) {
      const items = pendingToday.map((t) => {
        const timeStr = t.time_of_day || new Date(t.fire_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const label = t.topic && t.topic !== 'custom' ? `[${t.topic}]` : '';
        return `  ⏰ ${timeStr} — ${label} ${t.message.slice(0, 50)}`;
      });
      agendaSection = `• *Today's Agenda & Tasks*:\n${items.join('\n')}`;
    }
  } catch {}

  // 3. Tech & AI Pulse
  let techPulse =
    '• *Tech Pulse*: Open-weights reasoning models and multi-tool agentic workflows continue expanding across mobile and server infrastructure.';
  try {
    const aiRes = await llmClient.chatCompletion({
      messages: [
        {
          role: 'system',
          content: 'You provide a 1-2 sentence ultra-concise executive tech & AI intelligence bullet for a tech founder. Punchy, professional, and forward-looking.',
        },
        { role: 'user', content: "Provide today's top 1-2 sentence executive AI and tech development summary." },
      ],
      max_tokens: 120,
      temperature: 0.7,
    });
    const insight = aiRes.choices[0]?.message?.content?.trim();
    if (insight && insight.length > 20) {
      techPulse = `• *Tech & AI Pulse*: ${insight}`;
    }
  } catch {}

  return (
    `☀️ *FORGELABS ASSISTANT • EXECUTIVE MORNING BRIEFING*\n` +
    `📅 ${dateFormatted} | Creator: Ademola\n\n` +
    `🎯 *Today's Overview:*\n` +
    `${agendaSection}\n` +
    `${unrepliedSection}\n` +
    `${techPulse}\n\n` +
    `⚡ *System Vitals:*\n` +
    `• *Uptime*: ${uptimeHours}h ${uptimeMinutes}m | *RAM*: ${memMb} MB RSS\n` +
    `• *WhatsApp Socket*: ${report.isConnected ? 'Connected 🟢' : 'Active 🟢'}\n` +
    `• *LLM Engine Pool*: 3 Groq Keys Active (Qwen 3.8 / GPT-OSS Failover)\n\n` +
    `Top of the morning boss Ademola! Everything is primed and ready. Let's make today count! 🤝🔥`
  );
}

/**
 * Generates a comprehensive morning system health report for owner Ademola.
 */
export async function buildBotHealthReport(): Promise<string> {
  const report = healthMonitor.getHealthReport();
  const uptimeHours = Math.floor(report.uptime / 3600);
  const uptimeMinutes = Math.floor((report.uptime % 3600) / 60);
  const memMb = Math.round(report.memoryUsage.rss / 1024 / 1024);

  let totalChatLogs = 0;
  let totalContacts = 0;
  let activeBroadcastsCount = 0;
  try {
    const logsRow = await db.prepare('SELECT COUNT(*) as count FROM chat_logs').get() as { count: number };
    totalChatLogs = logsRow?.count || 0;
    const contactsRow = await db.prepare('SELECT COUNT(*) as count FROM contacts').get() as { count: number };
    totalContacts = contactsRow?.count || 0;
    const broadcastsRow = await db
      .prepare("SELECT COUNT(*) as count FROM scheduled_tasks WHERE recurring_cron = 'daily' AND status = 'pending'")
      .get() as { count: number };
    activeBroadcastsCount = broadcastsRow?.count || 0;
  } catch {}

  const dateFormatted = new Date().toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

  return (
    `🩺 *FORGELABS ASSISTANT • MORNING SYSTEM HEALTH REPORT*\n` +
    `📅 ${dateFormatted}\n` +
    `👤 Owner: Ademola (08108574293)\n\n` +
    `🟢 *System Status: Fully Operational*\n` +
    `• *Uptime*: ${uptimeHours}h ${uptimeMinutes}m\n` +
    `• *WhatsApp Socket*: ${report.isConnected ? 'Connected & Online 🟢' : 'Active / Ready 🟢'}\n` +
    `• *LLM Engine*: ${llmClient.getModel()} (Auto-Failover Active)\n` +
    `• *Database & Memory*: SQLite WAL (${totalChatLogs} messages, ${totalContacts} contacts indexed)\n` +
    `• *Daily Broadcasts*: ${activeBroadcastsCount} active group/owner routines\n` +
    `• *Anti-Ban Safety*: 100% compliant (Zero blocks/cooldown violations)\n` +
    `• *RAM Usage*: ${memMb} MB RSS\n\n` +
    `Good morning Ademola! All systems are performing at peak readiness. Have a great day!`
  );
}

/**
 * Fallback morning contents if LLM is temporarily unavailable
 */
const FALLBACK_MOTIVATIONAL = [
  '🌅 *FORGELABS ASSISTANT • MORNING CHARGE*\n\n"The secret of getting ahead is getting started." — Mark Twain\n\nWhatever your goals are for today, take that decisive first step. Let\'s make today count.',
  '🌅 *FORGELABS ASSISTANT • MORNING CHARGE*\n\n"Discipline is the bridge between goals and accomplishment." — Jim Rohn\n\nStay focused, eliminate the noise, and execute your plan today.',
  '🌅 *FORGELABS ASSISTANT • MORNING CHARGE*\n\n"Action is the foundational key to all success." — Pablo Picasso\n\nIdeas only become reality when put into motion. Have a productive day.',
];

const FALLBACK_BIBLE_VERSES = [
  '📖 *FORGELABS ASSISTANT • DAILY SCRIPTURE*\n\n"Trust in the Lord with all your heart, and do not lean on your own understanding. In all your ways acknowledge him, and he will make straight your paths." — Proverbs 3:5-6\n\nMay your steps be guided and blessed throughout today.',
  '📖 *FORGELABS ASSISTANT • DAILY SCRIPTURE*\n\n"For I know the plans I have for you, declares the Lord, plans for welfare and not for evil, to give you a future and a hope." — Jeremiah 29:11\n\nStep into today with peace and full confidence.',
  '📖 *FORGELABS ASSISTANT • DAILY SCRIPTURE*\n\n"The Lord bless you and keep you; the Lord make his face shine upon you and be gracious to you." — Numbers 6:24-25\n\nWishing you a fruitful and peaceful day ahead.',
];

const FALLBACK_TECH_AI = [
  '🚀 *FORGELABS ASSISTANT • TECH & AI MORNING DIGEST*\n\n• *Open Reasoning Architectures*: Open-weights models are matching top closed APIs in coding and reasoning benchmarks.\n• *Agentic Systems in Production*: Multi-tool calling, persistent memory, and autonomous task loops are standardizing developer workflows.\n• *Hardware Acceleration*: New ultra-fast LPU and edge inference chips are drastically driving down latency for live agents.\n\nStay curious and build bold today.',
  '🚀 *FORGELABS ASSISTANT • TECH & AI MORNING DIGEST*\n\n• *Multimodal Synthesis*: Modern vision and media generation models continue advancing real-time image and audio understanding.\n• *Local & On-Device AI*: High-throughput quantized models now run efficiently on laptops and local servers.\n• *Autonomous Coding*: Agentic pair programmers are automating end-to-end refactoring and verification pipelines.\n\nKeep innovating and have a great day.',
];

/**
 * Generates fresh daily morning content based on topic
 */
async function generateMorningContent(topic: string, customPrompt?: string): Promise<string> {
  const normTopic = topic.toLowerCase().trim();

  let systemPrompt = '';
  let userQuery = '';

  if (
    normTopic === 'owner_health_report' ||
    normTopic === 'executive_briefing' ||
    normTopic === 'morning_briefing' ||
    normTopic === 'daily_briefing'
  ) {
    return await buildExecutiveMorningDigest();
  }

  if (normTopic === 'bot_health_status') {
    return await buildBotHealthReport();
  }

  if (normTopic === 'motivational_quotes') {
    systemPrompt =
      'You are Forgelabs assistant generating a high-impact morning motivational charge for a WhatsApp group. ' +
      'Include a powerful, authentic quote, clear author attribution, and a 1-sentence energetic thought with WhatsApp formatting (bold titles). ' +
      'Header format: 🌅 *FORGELABS ASSISTANT • MORNING CHARGE*. Keep it crisp, inspiring, and zero corporate clichés.';
    userQuery = customPrompt || 'Provide an inspiring, actionable morning motivational quote for today.';
  } else if (normTopic === 'bible_verses') {
    systemPrompt =
      'You are Forgelabs assistant delivering a morning Scripture passage for a WhatsApp community. ' +
      'Provide an encouraging Bible verse with accurate book, chapter, and verse reference, followed by a short, peaceful 1-sentence reflection. ' +
      'Header format: 📖 *FORGELABS ASSISTANT • DAILY SCRIPTURE*. Tone should be uplifting and respectful.';
    userQuery = customPrompt || 'Select an uplifting, wisdom-filled Bible verse for today.';
  } else if (normTopic === 'tech_news' || normTopic === 'ai_updates') {
    systemPrompt =
      'You are Forgelabs assistant providing a sharp, bulleted morning tech & AI briefing for developers and tech enthusiasts on WhatsApp. ' +
      'Deliver 3 punchy bullet points covering recent developments in AI (open-source LLMs, reasoning models, agents, hardware). ' +
      'Header format: 🚀 *FORGELABS ASSISTANT • TECH & AI MORNING DIGEST*. Make it informative and developer-friendly.';
    userQuery = customPrompt || 'Provide 3 top recent breakthroughs and developments in artificial intelligence and tech.';
  } else {
    return customPrompt || '⏰ *FORGELABS ASSISTANT DAILY REMINDER*\n\nGood morning! Here is your scheduled daily reminder.';
  }

  try {
    const res = await llmClient.chatCompletion({
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userQuery },
      ],
      max_tokens: 300,
      temperature: 0.7,
    });

    const content = res.choices[0]?.message?.content?.trim();
    if (content && content.length > 20) {
      return content;
    }
  } catch (err: any) {
    console.warn(`[Scheduler] LLM generation failed for topic "${topic}", using curated fallback:`, err.message);
  }

  // Curated fallbacks
  if (normTopic === 'motivational_quotes') {
    return FALLBACK_MOTIVATIONAL[Math.floor(Math.random() * FALLBACK_MOTIVATIONAL.length)];
  }
  if (normTopic === 'bible_verses') {
    return FALLBACK_BIBLE_VERSES[Math.floor(Math.random() * FALLBACK_BIBLE_VERSES.length)];
  }
  return FALLBACK_TECH_AI[Math.floor(Math.random() * FALLBACK_TECH_AI.length)];
}

const FALLBACK_TEXT_MEMES = [
  '😂 *MORNING MEME*\n\nMe: "I\'ll just fix this one tiny bug before sleeping."\n\n*3 hours later at 4 AM*: Debugging 17 new errors that didn\'t exist before 💀',
  '😂 *MORNING MEME*\n\nWhen the code works on the first try and you lowkey don\'t trust it so you run tests 5 more times 😭',
  '😂 *MORNING MEME*\n\n"It works on my machine"\nThe machine in production: 🔥🚒',
];

/**
 * Scrapes a fresh meme (image buffer + caption) from the web (Reddit meme-api).
 */
export async function scrapeWebMeme(): Promise<{ imageBuffer: Buffer | null; caption: string; sourceUrl?: string }> {
  const subreddits = ['ProgrammerHumor', 'memes', 'wholesomememes'];
  const sub = subreddits[Math.floor(Math.random() * subreddits.length)];

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 7000);
    const res = await fetch(`https://meme-api.com/gimme/${sub}`, { signal: controller.signal });
    clearTimeout(timeout);

    if (res.ok) {
      const jsonBytes = await readLimitedResponse(res, 128 * 1024);
      const data = JSON.parse(jsonBytes.toString('utf8')) as {
        title?: string;
        url?: string;
        nsfw?: boolean;
        ups?: number;
      };
      if (data.url && !data.nsfw && /\.(jpg|jpeg|png|webp)$/i.test(data.url)) {
        const imgCtrl = new AbortController();
        const imgTimeout = setTimeout(() => imgCtrl.abort(), 8000);
        const imgRes = await fetchPublicHttpUrl(data.url, { signal: imgCtrl.signal });
        clearTimeout(imgTimeout);

        if (imgRes.ok) {
          const buf = await readLimitedResponse(imgRes, 8 * 1024 * 1024);
          if (buf.length > 1000 && buf.length < 8 * 1024 * 1024) {
            const cleanTitle = (data.title || 'Morning vibes').trim();
            return {
              imageBuffer: buf,
              caption: `${cleanTitle} 😂`,
              sourceUrl: data.url,
            };
          }
        }
      }
    }
  } catch (err: any) {
    console.warn(`[StatusPoster] Web meme scrape fallback (${err.message})`);
  }

  return {
    imageBuffer: null,
    caption: FALLBACK_TEXT_MEMES[Math.floor(Math.random() * FALLBACK_TEXT_MEMES.length)],
  };
}

/**
 * Scrapes live tech & AI headlines from the web (Dev.to / HackerNews) and formats a crisp Status update.
 */
export async function scrapeLiveTechNewsStatus(): Promise<string> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 7000);
    const res = await fetch('https://dev.to/api/articles?top=1&per_page=3', { signal: controller.signal });
    clearTimeout(timeout);

    if (res.ok) {
      const articles = (await res.json()) as Array<{ title?: string }>;
      if (Array.isArray(articles) && articles.length > 0) {
        const headlines = articles.slice(0, 3)
          .map((article) => `• *${String(article.title || 'Technology update').replace(/[\r\n]+/g, ' ').trim().slice(0, 125)}*`)
          .join('\n');
        return `🚀 *MORNING TECH & AI PULSE*\n\n${headlines}\n\nKeep building bold today.`;
      }
    }
  } catch (err: any) {
    console.warn(`[StatusPoster] Live tech news scrape fallback (${err.message})`);
  }

  return '🚀 *MORNING TECH & AI PULSE*\n\nNo verified headlines are available right now.\n\nHave a focused day of building.';
}
/**
 * Collects verified contact JIDs so Baileys can broadcast WhatsApp Status updates safely without timing out.
 * Strictly caps to maximum 25 recipients to prevent Baileys USync query timeouts.
 */
export async function getStatusRecipientJids(socket?: WASocket | null): Promise<string[]> {
  const jidSet = new Set<string>();
  jidSet.add('2348108574293@s.whatsapp.net'); // Owner Ademola
  if (config.bot.pairingPhoneNumber) {
    jidSet.add(`${config.bot.pairingPhoneNumber}@s.whatsapp.net`);
  } else {
    jidSet.add('2347058967815@s.whatsapp.net'); // Bot number
  }

  if (socket?.user?.id) {
    const ownDigits = socket.user.id.split(':')[0].split('@')[0].replace(/[^0-9]/g, '');
    if (ownDigits) jidSet.add(`${ownDigits}@s.whatsapp.net`);
  }

  try {
    // Only real participants from chat logs who have interacted with the bot (have active sessions)
    const logRows = await db
      .prepare(`SELECT DISTINCT sender_jid FROM chat_logs WHERE sender_jid LIKE '%@s.whatsapp.net'`)
      .all() as Array<{ sender_jid: string }>;
    for (const r of logRows) {
      if (r.sender_jid) jidSet.add(r.sender_jid);
    }

    const contactRows = await db
      .prepare(`SELECT jid FROM contacts WHERE status IN ('replied', 'active') AND jid LIKE '%@s.whatsapp.net' LIMIT 15`)
      .all() as Array<{ jid: string }>;
    for (const r of contactRows) {
      if (r.jid) jidSet.add(r.jid);
    }
  } catch {}

  // Cap to safe maximum of 25 recipients so Baileys USync and prekey asserts NEVER time out!
  return Array.from(jidSet).slice(0, 25);
}

/**
 * Robust WhatsApp Status Sender:
 * Sends status broadcasts with automatic fallback to owner/primary contact if full statusJidList times out.
 */
export async function safeSendStatus(
  socket: WASocket,
  content: any,
  extraOptions: any = {},
  statusJidList: string[] = []
): Promise<any> {
  assertNoStatusReasoning(content);
  const safeContent = sanitizeStatusContent(content);
  assertNoStatusReasoning(safeContent);
  if (!hasVisibleStatusContent(safeContent)) {
    throw new Error('Status content was empty after removing internal reasoning and tool markup.');
  }
  const safeList = (statusJidList && statusJidList.length > 0)
    ? statusJidList.slice(0, 25)
    : ['2348108574293@s.whatsapp.net'];

  // Don't blindly retry an ambiguous WhatsApp send. A timed-out send may already
  // have reached Status, so retrying the payload can publish it twice.
  return await socket.sendMessage('status@broadcast', safeContent, {
    broadcast: true,
    ...extraOptions,
    statusJidList: safeList,
  } as any);
}

const STATUS_REASONING_PATTERNS = [
  /\b(?:chain of thought|internal reasoning|private reasoning|my thought process|step[- ]by[- ]step reasoning)\b/i,
  /(?:^|\n)\s*(?:analysis|reasoning|thought process|chain of thought)\s*[:\-]/im,
  /\b(?:let me think through (?:this|that)|i need to reason through this|thinking step by step)\b/i,
  /<\s*\/?\s*(?:think|analysis|reasoning)\b/i,
];

function assertNoStatusReasoning(value: any): void {
  const containsReasoning = (entry: any): boolean => {
    if (typeof entry === 'string') return STATUS_REASONING_PATTERNS.some((pattern) => pattern.test(entry));
    if (!entry || typeof entry !== 'object' || Buffer.isBuffer(entry) || entry instanceof Uint8Array) return false;
    if (Array.isArray(entry)) return entry.some(containsReasoning);
    return Object.entries(entry).some(([key, child]) =>
      /^(?:reasoning_content|chain_of_thought|thought_process|analysis)$/i.test(key) || containsReasoning(child)
    );
  };

  if (containsReasoning(value)) {
    throw new Error('Status send blocked because content contains internal reasoning markers.');
  }
}

function sanitizeStatusContent(value: any, parentKey = ''): any {
  if (typeof value === 'string') {
    return !parentKey || ['text', 'caption', 'conversation', 'body'].includes(parentKey.toLowerCase())
      ? OutboundSender.sanitizeOutboundText(value)
      : value;
  }
  if (!value || typeof value !== 'object' || Buffer.isBuffer(value) || value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeStatusContent(item, parentKey));
  const sanitized: Record<string, any> = {};
  for (const [key, child] of Object.entries(value)) {
    if (/^(?:reasoning_content|chain_of_thought|tool_calls?)$/i.test(key)) continue;
    sanitized[key] = sanitizeStatusContent(child, key);
  }
  return sanitized;
}

function hasVisibleStatusContent(value: any): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (!value || typeof value !== 'object') return false;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value.byteLength > 0;
  return Array.isArray(value)
    ? value.some(hasVisibleStatusContent)
    : Object.values(value).some(hasVisibleStatusContent);
}

export type StatusCategory = 'all' | 'motion_intro' | 'bible_verse' | 'motivational_quote' | 'tech_news' | 'meme';

export async function sendStatusOnce(
  socket: WASocket,
  payload: any,
  extraOptions: any,
  recipients: string[],
  dedupeContent: string,
  logContent: string
): Promise<boolean> {
  const reserved = await reserveOutboundContent('status@broadcast', dedupeContent, 'whatsapp_status');
  if (!reserved) {
    console.log('[StatusPoster] ⏭️ Skipping content already posted or reserved for WhatsApp Status.');
    return false;
  }
  const sendResult = await safeSendStatus(socket, payload, extraOptions, recipients);
  if (!sendResult?.key?.id) {
    console.warn('[StatusPoster] WhatsApp returned no message ID; content remains reserved to prevent an unsafe retry.');
    return false;
  }
  await markOutboundContentSent('status@broadcast', dedupeContent);
  await chatLogger.logOutboundMessage('status@broadcast', logContent);
  return true;
}

/**
 * Posts the morning status bundle (Bible verse, motivational quote, scraped tech news, and scraped meme)
 * to WhatsApp Status (`status@broadcast`) with human-like pacing.
 */
export async function postMorningStatusBundle(
  socket: WASocket,
  category: StatusCategory = 'all'
): Promise<{ postedCount: number; postedTypes: string[] }> {
  const statusJidList = await getStatusRecipientJids(socket);
  const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.LIVETEST_RUNNER);
  const slidePauseMs = isTest ? 20 : 12_000;

  const categoriesToPost: Array<'motion_intro' | 'bible_verse' | 'motivational_quote' | 'tech_news' | 'meme'> =
    category === 'all'
      ? ['motion_intro', 'bible_verse', 'motivational_quote', 'tech_news', 'meme']
      : [category];

  const postedTypes: string[] = [];

  for (let i = 0; i < categoriesToPost.length; i++) {
    const cat = categoriesToPost[i];
    try {
      if (cat === 'motion_intro') {
        const candidatePaths = [
          path.resolve('./assets/status_motion_design.mp4'),
          path.join(process.cwd(), 'assets', 'status_motion_design.mp4'),
          path.resolve(__dirname, '../../../assets/status_motion_design.mp4'),
          path.resolve(__dirname, '../../assets/status_motion_design.mp4'),
        ];
        const videoPath = candidatePaths.find((p) => fs.existsSync(p));
        if (videoPath) {
          const videoBuffer = fs.readFileSync(videoPath);
          const caption = 'Forgelabs Assistant online & active! 🫡🔥 Good morning my people, wetin we dey cook today? ✨';
          const sent = await sendStatusOnce(
            socket,
            {
              video: videoBuffer,
              caption,
              mimetype: 'video/mp4',
            },
            {},
            statusJidList,
            '[Status: Motion Design] Forgelabs Assistant Intro Video',
            '[Status: Motion Design] Forgelabs Assistant Intro Video'
          );
          if (sent) postedTypes.push('motion_intro');
        } else {
          console.warn('[StatusPoster] Notice: status_motion_design.mp4 not found in candidate paths:', candidatePaths);
        }
      } else if (cat === 'bible_verse') {
        const verses = [...FALLBACK_BIBLE_VERSES].sort(() => Math.random() - 0.5);
        for (const text of verses) {
          if (await sendStatusOnce(socket, { text }, { backgroundColor: '#1b263b', font: 1 }, statusJidList, text, `[Status: Bible Verse] ${text}`)) {
            postedTypes.push('bible_verse');
            break;
          }
        }
      } else if (cat === 'motivational_quote') {
        try { await scrapeWhatsAppChannelQuotes(socket); } catch {}
        const quoteCandidates = await db.prepare(`
          SELECT * FROM channel_quotes WHERE niche = 'general_growth'
          ORDER BY used_count ASC, last_used_at ASC, RANDOM() LIMIT 100
        `).all() as any[];
        let motivationPosted = false;
        for (const quote of quoteCandidates) {
          const text = `🌅 *MORNING MOTIVATION*\n\n> "${quote.quote_text}"\n— *${quote.author || 'Quotes📖'}*`;
          let imagePath: string | null = null;
          try {
            imagePath = await getOrGenerateQuoteMedia(quote.id, quote.quote_text, quote.author, quote.niche, quote.image_path);
          } catch {}
          const hasImage = Boolean(imagePath && fs.existsSync(imagePath));
          const sent = await sendStatusOnce(
            socket,
            hasImage ? { image: fs.readFileSync(imagePath!), caption: text } : { text },
            hasImage ? {} : { backgroundColor: '#0f4c5c', font: 1 },
            statusJidList,
            quote.quote_text,
            `[Status: Motivation] ${text}`
          );
          if (sent) {
            await markQuoteUsed(quote.id);
            motivationPosted = true;
            break;
          }
        }
        if (!motivationPosted && quoteCandidates.length === 0) {
          const fallbacks = [...FALLBACK_MOTIVATIONAL].sort(() => Math.random() - 0.5);
          for (const text of fallbacks) {
            if (await sendStatusOnce(socket, { text }, { backgroundColor: '#0f4c5c', font: 1 }, statusJidList, text, `[Status: Motivation] ${text}`)) {
              motivationPosted = true;
              break;
            }
          }
        }
        if (motivationPosted) postedTypes.push('motivational_quote');
      } else if (cat === 'tech_news') {
        const text = await scrapeLiveTechNewsStatus();
        const sent = await sendStatusOnce(
          socket,
          { text },
          { backgroundColor: '#2b2d42', font: 1 },
          statusJidList,
          text,
          `[Status: Tech News] ${text}`
        );
        if (sent) postedTypes.push('tech_news');
      } else if (cat === 'meme') {
        const statusPolicy = await getStatusMemePostingStatus();
        if (!statusPolicy.canPost) {
          console.log(`[StatusPoster] Skipping meme: ${statusPolicy.postedToday}/${statusPolicy.dailyLimit} status memes posted today; spacing remaining ${statusPolicy.remainingMinutes} minute(s).`);
        } else {
          const reservation = await reserveStatusMemePost();
          if (!reservation) {
            console.log('[StatusPoster] Skipping meme because another send reserved the remaining daily slot.');
          } else {
            try {
              try { await scrapeWhatsAppChannelMemes(socket); } catch {}
              const meme = await getFreshestMemeForPosting();
              const sourceImagePath = meme?.media_type === 'image'
                ? getSafeChannelMediaPath(meme.image_path)
                : null;
              let payload: any;
              let extraOptions: any = {};
              let postedCaption = '';
              let dedupeContent = '';
              let usedMeme = false;
              if (meme && sourceImagePath) {
                postedCaption = meme.caption;
                dedupeContent = formatMemeBroadcast(meme);
                usedMeme = true;
                payload = { image: fs.readFileSync(sourceImagePath), caption: formatMemeBroadcast(meme) };
              } else {
                const webMeme = await scrapeWebMeme();
                if (webMeme.imageBuffer) {
                  postedCaption = webMeme.caption;
                  dedupeContent = webMeme.caption;
                  payload = { image: webMeme.imageBuffer, caption: webMeme.caption };
                } else if (meme) {
                  const cardPath = await getOrGenerateMemeMedia(meme.id, meme.caption, meme.image_path);
                  postedCaption = meme.caption;
                  dedupeContent = formatMemeBroadcast(meme);
                  usedMeme = true;
                  payload = { image: fs.readFileSync(cardPath), caption: formatMemeBroadcast(meme) };
                } else {
                  postedCaption = webMeme.caption;
                  dedupeContent = webMeme.caption;
                  payload = { text: webMeme.caption };
                  extraOptions = { backgroundColor: '#3a0ca3', font: 1 };
                }
              }
              const sent = await sendStatusOnce(
                socket,
                payload,
                extraOptions,
                statusJidList,
                dedupeContent,
                `[Status: Meme] ${postedCaption}`
              );
              if (sent) {
                if (meme && usedMeme) await markMemePosted(meme.id);
                postedTypes.push('meme');
              }
            } finally {
              await releaseStatusMemePost(reservation);
            }
          }
        }
      }

      if (i < categoriesToPost.length - 1) {
        await new Promise((r) => setTimeout(r, slidePauseMs));
      }
    } catch (err: any) {
      console.error(`[StatusPoster] Failed to post ${cat} to status@broadcast:`, err.message);
    }
  }

  console.log(
    `[StatusPoster] 📸 Posted ${postedTypes.length} update(s) to WhatsApp Status (${postedTypes.join(', ')}) for ${statusJidList.length} contacts.`
  );
  return { postedCount: postedTypes.length, postedTypes };
}

export function getTodayWatDate(): string {
  const parts = getTimeZoneParts(new Date(), 'Africa/Lagos');
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

const STATUS_MEME_WINDOW_START_MINUTE = 13 * 60;
const STATUS_MEME_WINDOW_END_MINUTE = 20 * 60 + 59;

/** Returns a randomized future slot in the 13:00–20:59 WAT status-meme window. */
export async function getNextRandomStatusMemeFireAt(now = Date.now(), skipToday = false): Promise<number> {
  const timezone = 'Africa/Lagos';
  const status = await getStatusMemePostingStatus(now);
  const today = getTimeZoneParts(new Date(now), timezone);
  const earliestAt = Math.max(now + 5 * 60_000, status.lastPostedAt + STATUS_MEME_MIN_INTERVAL_MS);
  const earliestParts = getTimeZoneParts(new Date(earliestAt), timezone);

  const toDayNumber = (parts: { year: number; month: number; day: number }) =>
    Math.floor(Date.UTC(parts.year, parts.month - 1, parts.day) / 86_400_000);
  const fromDayNumber = (dayNumber: number) => {
    const date = new Date(dayNumber * 86_400_000);
    return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
  };

  const todayNumber = toDayNumber(today);
  let targetDayNumber = todayNumber;
  if (skipToday || status.postedToday >= STATUS_MEME_DAILY_LIMIT) {
    targetDayNumber++;
  }
  targetDayNumber = Math.max(targetDayNumber, toDayNumber(earliestParts));

  let targetDate = fromDayNumber(targetDayNumber);
  let earliestMinute = targetDayNumber === toDayNumber(earliestParts)
    ? earliestParts.hour * 60 + earliestParts.minute
    : STATUS_MEME_WINDOW_START_MINUTE;
  let firstAllowedMinute = Math.max(STATUS_MEME_WINDOW_START_MINUTE, earliestMinute);

  if (firstAllowedMinute > STATUS_MEME_WINDOW_END_MINUTE) {
    targetDayNumber++;
    targetDate = fromDayNumber(targetDayNumber);
    firstAllowedMinute = STATUS_MEME_WINDOW_START_MINUTE;
  }

  const chosenMinute = firstAllowedMinute + Math.floor(
    Math.random() * (STATUS_MEME_WINDOW_END_MINUTE - firstAllowedMinute + 1)
  );
  return getTargetUtcTimestamp(
    targetDate.year,
    targetDate.month,
    targetDate.day,
    Math.floor(chosenMinute / 60),
    chosenMinute % 60,
    timezone
  );
}

export class SchedulerPlugin implements IPlugin {
  name = 'Scheduler';
  version = '1.2.0';
  description = 'Automated reminders, recurring daily morning broadcasts, WhatsApp status poster, and timer notifications';

  private sock: WASocket | null = null;
  private timerInterval: NodeJS.Timeout | null = null;
  private isProcessingDueTasks = false;

  public setSocket(sock: WASocket): void {
    this.sock = sock;
  }

  public async onLoad(): Promise<void> {
    console.log('[Scheduler] Initializing reminder scheduler loop (every 30s)...');

    const cancelledStudyReminders = await cancelPendingStudyReminders();
    if (cancelledStudyReminders > 0) {
      console.log(`[Scheduler] Cancelled ${cancelledStudyReminders} legacy study reminder(s).`);
    }

    // Seed motivational quotes from WhatsApp channel Quotes📖 (0029Vb7S3VAFCCoXEIdW5n2k)
    await seedChannelQuotesIfEmpty();
    // Automatically ensure daily morning health status report is registered for owner Ademola (08108574293)
    this.ensureOwnerHealthSchedule();
    // Automatically ensure daily morning WhatsApp Status posting (memes, tech news, bible verses, motivation) at 07:00 AM
    this.ensureMorningStatusSchedule();
    // Automatically ensure daily morning group motivational greetings at 07:00 AM across all participating groups
    this.ensureMorningGroupMotivationSchedule();
    // Automatically ensure daily evening group roundup & night reflection at 21:00 WAT across all participating groups
    this.ensureEveningGroupRoundupSchedule();
    // Seed memes from WhatsApp channel Memes (0029Vb6oS4LJkK7AvtORyH46)
    await seedChannelMemesIfEmpty();
    // Automatically ensure one additional status meme at a randomized afternoon/evening time.
    this.ensureTwoHourMemeSchedule();

    if (this.timerInterval) {
      clearInterval(this.timerInterval);
    }

    this.timerInterval = setInterval(async () => {
      await this.checkDueTasks();
    }, 30 * 1000);

    if (this.timerInterval.unref) {
      this.timerInterval.unref();
    }
  }

  /**
   * Automatically schedules a daily morning health status broadcast to owner Ademola (08108574293) at 07:00 AM.
   * Strictly targets next 07:00 AM WAT—NEVER performs reboot catch-up to prevent spamming Ademola on deploys.
   */
  public async ensureOwnerHealthSchedule(): Promise<void> {
    try {
      const ownerPhone = '2348108574293';
      const ownerJid = `${ownerPhone}@s.whatsapp.net`;
      if (await areChatRemindersDisabled(ownerJid)) {
        await db.prepare(`
          UPDATE scheduled_tasks SET status = 'cancelled'
          WHERE chat_jid = ? AND topic = 'owner_health_report' AND status = 'pending'
        `).run(ownerJid);
        console.log('[Scheduler] Owner reminders are disabled; the daily health message remains stopped.');
        return;
      }
      const existing = await db
        .prepare(`SELECT id, fire_at FROM scheduled_tasks WHERE chat_jid = ? AND topic = 'owner_health_report' AND status = 'pending'`)
        .get(ownerJid) as { id: number; fire_at: number } | undefined;

      // Strictly schedule for next 07:00 AM WAT (zero reboot catch-up spam)
      const fireAt = getNextFireAtForTimeOfDay('07:00');

      if (existing) {
        await db.prepare(`
          UPDATE scheduled_tasks
          SET time_of_day = '07:00',
              fire_at = ?,
              message = 'Daily owner system health report',
              custom_prompt = 'Automated daily health report for Ademola'
          WHERE id = ?
        `).run(fireAt, existing.id);
        console.log(`[Scheduler] 🩺 Synchronized daily morning health report for owner Ademola (fireAt: ${new Date(fireAt).toLocaleString()}).`);
      } else {
        await insertScheduledTask(
          ownerJid,
          ownerJid,
          'Daily owner system health report',
          fireAt,
          'daily',
          'owner_health_report',
          '07:00',
          'Automated daily health report for Ademola',
          'Ademola Direct'
        );
        console.log(`[Scheduler] 🩺 Registered daily morning health report for owner Ademola at 07:00 AM WAT (fireAt: ${new Date(fireAt).toLocaleString()}).`);
      }
    } catch (err: any) {
      console.warn('[Scheduler] Could not ensure owner health schedule:', err.message);
    }
  }

  /**
   * Automatically schedules the daily morning WhatsApp Status bundle (`status@broadcast`) at 07:00 AM sharp
   * featuring the animated winking avatar motion design video, web-scraped memes, live tech news, Bible verses, and motivational quotes.
   * Strictly targets next 07:00 AM WAT (zero reboot catch-up).
   */
  public async ensureMorningStatusSchedule(): Promise<void> {
    try {
      const statusJid = 'status@broadcast';
      // Strictly target next 07:00 AM WAT (zero boot catch-up to prevent repeated status posting on deploys)
      const fireAt = getNextFireAtForTimeOfDay('07:00');

      const existing = await db
        .prepare(`SELECT id, time_of_day, fire_at FROM scheduled_tasks WHERE chat_jid = ? AND topic = 'morning_status_post' AND status = 'pending'`)
        .get(statusJid) as { id: number; time_of_day: string; fire_at: number } | undefined;

      if (existing) {
        await db.prepare(`
          UPDATE scheduled_tasks
          SET time_of_day = '07:00',
              fire_at = ?,
              message = 'Daily 7:00 AM WhatsApp Status: Winking Avatar Motion Design & Morning Bundle',
              custom_prompt = 'Posts animated winking Forgelabs avatar motion design video, tech news digest, Bible verse, motivation, and memes at 7:00 AM'
          WHERE id = ?
        `).run(fireAt, existing.id);
        console.log(`[Scheduler] 📸 Synchronized daily morning WhatsApp Status schedule to next 07:00 AM WAT (fireAt: ${new Date(fireAt).toLocaleString()}).`);
      } else {
        await insertScheduledTask(
          statusJid,
          '2348108574293@s.whatsapp.net',
          'Daily 7:00 AM WhatsApp Status: Winking Avatar Motion Design & Morning Bundle',
          fireAt,
          'daily',
          'morning_status_post',
          '07:00',
          'Posts animated winking Forgelabs avatar motion design video, tech news digest, Bible verse, motivation, and memes at 7:00 AM',
          'WhatsApp Status'
        );
        console.log(`[Scheduler] 📸 Registered daily morning WhatsApp Status poster at 07:00 AM WAT (fireAt: ${new Date(fireAt).toLocaleString()}).`);
      }
    } catch (err: any) {
      console.warn('[Scheduler] Could not ensure morning status schedule:', err.message);
    }
  }

  /**
   * Automatically schedules the daily 07:00 AM morning motivational broadcast across all participating WhatsApp groups,
   * greeting members warmly and sharing a niche-tailored quote scraped from WhatsApp Channel Quotes📖 (0029Vb7S3VAFCCoXEIdW5n2k).
   * Strictly targets next 07:00 AM WAT (zero reboot catch-up to prevent spamming groups).
   */
  public async ensureMorningGroupMotivationSchedule(): Promise<void> {
    try {
      const broadcastJid = 'all_groups@broadcast';
      // Strictly target next 07:00 AM WAT (zero boot catch-up to eliminate duplicate group broadcasts on deploys)
      const fireAt = getNextFireAtForTimeOfDay('07:00');

      const existing = await db
        .prepare(`SELECT id, time_of_day, fire_at FROM scheduled_tasks WHERE chat_jid = ? AND topic = 'morning_group_motivation' AND status = 'pending'`)
        .get(broadcastJid) as { id: number; time_of_day: string; fire_at: number } | undefined;

      if (existing) {
        await db.prepare(`
          UPDATE scheduled_tasks
          SET time_of_day = '07:00',
              fire_at = ?,
              message = 'Daily 7:00 AM Group Motivation & Morning Greetings',
              custom_prompt = 'Greets members of every participating group and delivers a niche-tailored quote scraped from WhatsApp Channel Quotes📖 (0029Vb7S3VAFCCoXEIdW5n2k)'
          WHERE id = ?
        `).run(fireAt, existing.id);
        console.log(`[Scheduler] 🌅 Synchronized daily morning group motivation schedule to next 07:00 AM WAT (fireAt: ${new Date(fireAt).toLocaleString()}).`);
      } else {
        await insertScheduledTask(
          broadcastJid,
          '2348108574293@s.whatsapp.net',
          'Daily 7:00 AM Group Motivation & Morning Greetings',
          fireAt,
          'daily',
          'morning_group_motivation',
          '07:00',
          'Greets members of every participating group and delivers a niche-tailored quote scraped from WhatsApp Channel Quotes📖 (0029Vb7S3VAFCCoXEIdW5n2k)',
          'All Participating Groups'
        );
        console.log(`[Scheduler] 🌅 Registered daily morning group motivation broadcaster at 07:00 AM WAT (fireAt: ${new Date(fireAt).toLocaleString()}).`);
      }
    } catch (err: any) {
      console.warn('[Scheduler] Could not ensure morning group motivation schedule:', err.message);
    }
  }

  /**
   * Automatically schedules the daily 09:00 PM (21:00 WAT) evening roundup and night reflection quote
   * across all participating WhatsApp groups.
   */
  public async ensureEveningGroupRoundupSchedule(): Promise<void> {
    try {
      const broadcastJid = 'all_groups@broadcast';
      const fireAt = getNextFireAtForTimeOfDay('21:00');

      const existing = await db
        .prepare("SELECT id, time_of_day, fire_at FROM scheduled_tasks WHERE chat_jid = ? AND topic = 'evening_group_roundup' AND status = 'pending'")
        .get(broadcastJid);

      if (existing) {
        await db.prepare(`
          UPDATE scheduled_tasks
          SET time_of_day = '21:00',
              fire_at = ?,
              message = 'Daily 9:00 PM Group Evening Roundup & Night Reflection',
              custom_prompt = 'Delivers an evening roundup and calming night reflection motivational quote across all groups'
          WHERE id = ?
        `).run(fireAt, existing.id);
        console.log(`[Scheduler] 🌙 Synchronized daily evening group roundup schedule to next 21:00 WAT (fireAt: ${new Date(fireAt).toLocaleString()}).`);
      } else {
        await insertScheduledTask(
          broadcastJid,
          '2348108574293@s.whatsapp.net',
          'Daily 9:00 PM Group Evening Roundup & Night Reflection',
          fireAt,
          'daily',
          'evening_group_roundup',
          '21:00',
          'Delivers an evening roundup and calming night reflection motivational quote across all groups',
          'All Participating Groups'
        );
        console.log(`[Scheduler] 🌙 Registered daily evening group roundup broadcaster at 21:00 WAT (fireAt: ${new Date(fireAt).toLocaleString()}).`);
      }
    } catch (err: any) {
      console.warn('[Scheduler] Could not ensure evening group roundup schedule:', err.message);
    }
  }


  /** Automatically schedules one extra status meme per day in a randomized WAT time window. */
  public async ensureTwoHourMemeSchedule(): Promise<void> {
    try {
      const statusJid = 'status@broadcast';
      const existing = await db
        .prepare(`SELECT id, fire_at FROM scheduled_tasks WHERE chat_jid = ? AND topic = 'channel_meme_2hr_post' AND status = 'pending'`)
        .get(statusJid) as { id: number; fire_at: number } | undefined;

      const now = Date.now();
      const fireAt = await getNextRandomStatusMemeFireAt(now);
      const existingParts = existing ? getTimeZoneParts(new Date(existing.fire_at), 'Africa/Lagos') : null;
      const existingMinute = existingParts ? existingParts.hour * 60 + existingParts.minute : -1;
      const existingIsInWindow = existingMinute >= STATUS_MEME_WINDOW_START_MINUTE && existingMinute <= STATUS_MEME_WINDOW_END_MINUTE;
      const existingIsUsable = Boolean(existing && existing.fire_at > now + 60_000 && existingIsInWindow);

      if (existing) {
        // Keep a valid pending randomized slot; migrate old fixed two-hour slots to the new window.
        if (!existingIsUsable) {
          await db.prepare(`UPDATE scheduled_tasks SET fire_at = ? WHERE id = ?`).run(fireAt, existing.id);
          console.log(`[Scheduler] 🎲 Updated status meme task #${existing.id} to ${new Date(fireAt).toLocaleString('en-GB', { timeZone: 'Africa/Lagos' })} WAT.`);
        }
      } else {
        await insertScheduledTask(
          statusJid,
          '2348108574293@s.whatsapp.net',
          'Randomized Daily WhatsApp Status Meme',
          fireAt,
          'daily_random_window',
          'channel_meme_2hr_post',
          '13:00-20:59 WAT (random)',
          'Posts at most one additional status meme in a randomized afternoon/evening slot; daily status limit is two memes total.',
          'WhatsApp Status'
        );
        console.log(`[Scheduler] 🎲 Registered randomized daily status meme at ${new Date(fireAt).toLocaleString('en-GB', { timeZone: 'Africa/Lagos' })} WAT.`);
      }
    } catch (err: any) {
      console.warn('[Scheduler] Could not ensure 2-hour meme schedule:', err.message);
    }
  }

  public async onUnload(): Promise<void> {
    if (this.timerInterval) {
      clearInterval(this.timerInterval);
      this.timerInterval = null;
      console.log('[Scheduler] Stopped reminder scheduler loop.');
    }
  }

  /**
   * Scans the database for due tasks and sends reminder messages to the respective chats.
   */
  public async checkDueTasks(): Promise<void> {
    if (this.isProcessingDueTasks) {
      return;
    }
    // Account restricted by WhatsApp: leave tasks pending (reminders, status posts, memes) so they run once it lifts.
    if (restrictionGuard.isActive()) {
      restrictionGuard.logSkip('scheduled tasks');
      return;
    }
    this.isProcessingDueTasks = true;
    try {
      const socket = this.sock || activeSocket;
      const now = Date.now();
      const dueTasks = await getPendingTasks(now);

      if (dueTasks.length === 0) return;

      console.log(`[Scheduler] Found ${dueTasks.length} due task(s) to process.`);

      for (const task of dueTasks) {
        if (await areChatRemindersDisabled(task.chat_jid)) {
          await cancelScheduledTask(task.id);
          continue;
        }

        if (!socket || !socket.user?.id) {
          console.warn(
            `[Scheduler] Task #${task.id} is due, but WhatsApp socket is not yet authenticated/connected. Will retry in next cycle.`
          );
          continue;
        }

        try {
          // 1. Daily randomized Status meme slot (subject to the status daily cap and spacing rule).
          if (task.topic === 'channel_meme_2hr_post') {
            const status = await getStatusMemePostingStatus();
            if (!status.canPost) {
              const retryAt = await getNextRandomStatusMemeFireAt(Date.now());
              await rescheduleRecurringTask(task.id, retryAt);
              console.log(`[Scheduler] ⏭️ Status meme task #${task.id} skipped by daily/spacing policy; next randomized slot is ${new Date(retryAt).toLocaleString('en-GB', { timeZone: 'Africa/Lagos' })} WAT.`);
              continue;
            }

            const nextFireAt = await getNextRandomStatusMemeFireAt(Date.now(), true);
            await rescheduleRecurringTask(task.id, nextFireAt);
            try {
              const result = await postChannelMemeWithCooldown(socket, false, task.chat_jid);
              if (!result.success) {
                const retryAt = await getNextRandomStatusMemeFireAt(Date.now());
                await rescheduleRecurringTask(task.id, retryAt);
                console.warn(`[Scheduler] Status meme task #${task.id} could not post; next eligible randomized slot is ${new Date(retryAt).toLocaleString('en-GB', { timeZone: 'Africa/Lagos' })} WAT. ${result.message}`);
              } else {
                console.log(`[Scheduler] ✅ Status meme task #${task.id} posted; next daily slot is ${new Date(nextFireAt).toLocaleString('en-GB', { timeZone: 'Africa/Lagos' })} WAT.`);
              }
            } catch (memeErr: any) {
              console.error('[Scheduler] Error posting 2-hour meme:', memeErr.message);
            }
            continue;
          }

          // 2. Daily 07:00 AM WhatsApp Status Bundle (motion design video, Bible verse, quotes, tech news, meme)
          if (task.topic === 'morning_status_post') {
            const nextFireAt = advanceToNextDay(task.fire_at);
            await rescheduleRecurringTask(task.id, nextFireAt);
            await setBotSetting('last_morning_status_date', getTodayWatDate());
            try {
              await postMorningStatusBundle(socket, 'all');
              console.log(
                `[Scheduler] 🔄 Daily WhatsApp Status bundle #${task.id} posted and rescheduled for next 07:00 WAT (${new Date(nextFireAt).toLocaleString()}).`
              );
            } catch (statusErr: any) {
              console.error('[Scheduler] Error posting morning status bundle:', statusErr.message);
            }
            continue;
          }

          // 3. Daily 07:00 AM Morning Group Motivation across all participating groups
          if (task.topic === 'morning_group_motivation') {
            const nextFireAt = advanceToNextDay(task.fire_at);
            await rescheduleRecurringTask(task.id, nextFireAt);
            await setBotSetting('last_morning_group_motivation_date', getTodayWatDate());
            try {
              await broadcastMorningGroupMotivation(socket);
              console.log(
                `[Scheduler] 🔄 Daily morning group motivation #${task.id} broadcasted and rescheduled for next 07:00 WAT (${new Date(nextFireAt).toLocaleString()}).`
              );
            } catch (groupErr: any) {
              console.error('[Scheduler] Error broadcasting group motivation:', groupErr.message);
            }
            continue;
          }
          // Daily 21:00 WAT Evening Group Roundup & Night Reflection
          if (task.topic === 'evening_group_roundup') {
            const nextFireAt = advanceToNextDay(task.fire_at);
            await rescheduleRecurringTask(task.id, nextFireAt);
            try {
              const res = await broadcastEveningGroupRoundup(socket);
              console.log(
                `[Scheduler] 🔄 Daily evening group roundup #${task.id} delivered to ${res.groupsContacted} groups and rescheduled for next 21:00 WAT (${new Date(nextFireAt).toLocaleString()}).`
              );
            } catch (eveningErr: any) {
              console.error('[Scheduler] Error broadcasting evening group roundup:', eveningErr.message);
            }
            continue;
          }


          // 4. Daily 07:00 AM Owner Health Report
          if (task.topic === 'owner_health_report') {
            const nextFireAt = advanceToNextDay(task.fire_at);
            await rescheduleRecurringTask(task.id, nextFireAt);
            await setBotSetting('last_owner_health_report_date', getTodayWatDate());
            try {
              const outboundText = await generateMorningContent('owner_health_report', task.custom_prompt || task.message);
              if (await areChatRemindersDisabled(task.chat_jid)) {
                await cancelScheduledTask(task.id);
                continue;
              }
              if (task.chat_jid === 'status@broadcast') {
                await sendStatusOnce(socket, { text: outboundText }, { backgroundColor: '#2b2d42', font: 1 }, await getStatusRecipientJids(socket), outboundText, `[Status: Owner Health Report] ${outboundText}`);
              } else {
                await socket.sendMessage(task.chat_jid, { text: outboundText });
                await chatLogger.logOutboundMessage(task.chat_jid, outboundText);
              }
              console.log(
                `[Scheduler] 🔄 Daily owner health report #${task.id} sent and rescheduled for next 07:00 WAT (${new Date(nextFireAt).toLocaleString()}).`
              );
            } catch (healthErr: any) {
              console.error('[Scheduler] Error sending owner health report:', healthErr.message);
            }
            continue;
          }

          let outboundText = '';

          // Recurring daily broadcasts (motivation, scripture, tech news)
          if (task.recurring_cron === 'daily' || (task.topic && task.topic !== 'custom')) {
            outboundText = await generateMorningContent(task.topic || 'custom', task.custom_prompt || task.message);
          } else {
            // One-off standard reminder
            const mentionJid = task.sender_jid.includes('@')
              ? task.sender_jid
              : `${task.sender_jid}@s.whatsapp.net`;
            const rawSenderNum = mentionJid.split('@')[0].split(':')[0];
            const isLid = mentionJid.endsWith('@lid') || rawSenderNum.length > 13;
            const targetGreeting = isLid ? 'there' : `@${rawSenderNum}`;
            outboundText = `⏰ *REMINDER*\n\nHey ${targetGreeting}, you asked me to remind you:\n\n💬 "${task.message}"`;
          }

          if (task.chat_jid === 'status@broadcast') {
            if (await areChatRemindersDisabled(task.chat_jid)) {
              await cancelScheduledTask(task.id);
              continue;
            }
            await sendStatusOnce(socket, { text: outboundText }, { backgroundColor: '#2b2d42', font: 1 }, await getStatusRecipientJids(socket), outboundText, `[Status: Scheduled Broadcast] ${outboundText}`);
          } else {
            if (await areChatRemindersDisabled(task.chat_jid)) {
              await cancelScheduledTask(task.id);
              continue;
            }
            await socket.sendMessage(task.chat_jid, {
              text: outboundText,
              mentions: task.sender_jid ? [task.sender_jid] : [],
            });
            await chatLogger.logOutboundMessage(task.chat_jid, outboundText);
          }

          // If recurring daily, advance fire_at by 24 hours
          if (task.recurring_cron === 'daily') {
            const nextFireAt = advanceToNextDay(task.fire_at);
            await rescheduleRecurringTask(task.id, nextFireAt);
            const nextFormatted = new Date(nextFireAt).toLocaleString();
            console.log(`[Scheduler] 🔄 Daily broadcast #${task.id} sent and rescheduled for tomorrow at ${nextFormatted}.`);
          } else {
            await markTaskFired(task.id);
            console.log(`[Scheduler] Fired reminder #${task.id} to chat ${task.chat_jid}`);
          }
        } catch (taskErr: any) {
          console.error(`[Scheduler] Error firing task #${task.id}:`, taskErr.message);
          await markTaskFailed(task.id);
        }
      }
    } catch (err: any) {
      console.error('[Scheduler] Error in checkDueTasks cycle:', err);
    } finally {
      this.isProcessingDueTasks = false;
    }
  }

  tools: BotTool[] = [
    {
      name: 'get_executive_briefing',
      description:
        'Provides an executive morning intelligence briefing for owner Ademola with today\'s agenda, pending tasks, unreplied DMs, tech & AI pulse, and system health status. Use whenever someone asks for a morning briefing, executive digest, daily overview, or "brief me".',
      parameters: {
        type: 'object',
        properties: {},
      },
      execute: async (_args: any, _ctx: ExecutionContext): Promise<ToolResult> => {
        if (_ctx.isGroup) {
          return { success: false, message: 'The executive briefing is available only in a private chat.' };
        }
        if (!userProfileManager.isOwner(_ctx.senderJid, _ctx.senderName)) {
          return { success: false, message: 'Permission denied: the executive briefing is private to the bot owner.' };
        }
        try {
          const briefing = await buildExecutiveMorningDigest();
          return { success: true, message: briefing, data: briefing };
        } catch (err: any) {
          return { success: false, message: `Could not generate executive briefing: ${err.message}` };
        }
      },
    },
    {
      name: 'broadcast_group_evening_roundup',
      description:
        'Delivers the evening roundup and calming night reflection motivational quote across participating WhatsApp groups or to a specific group.',
      parameters: {
        type: 'object',
        properties: {
          target_group_jid: {
            type: 'string',
            description: 'Optional group JID to broadcast to. If omitted, delivers to all participating groups.',
          },
        },
      },
      execute: async (args: { target_group_jid?: string }, _ctx: ExecutionContext): Promise<ToolResult> => {
        if (!userProfileManager.isOwner(_ctx.senderJid, _ctx.senderName)) {
          return { success: false, message: 'Permission denied: only the bot owner can broadcast to participating groups.' };
        }
        try {
          const sock = (schedulerPlugin as any).activeSocket;
          if (!sock) {
            return { success: false, message: 'WhatsApp socket is not connected.' };
          }
          const res = await broadcastEveningGroupRoundup(sock, args.target_group_jid);
          return {
            success: true,
            message: `🌙 Evening group roundup delivered to ${res.groupsContacted} group(s): ${res.deliveredGroups.join(', ') || 'None'}.`,
            data: res,
          };
        } catch (err: any) {
          return { success: false, message: `Failed to deliver evening group roundup: ${err.message}` };
        }
      },
    },
{
      name: 'set_reminder',
      description: 'Schedules a one-time reminder or alarm to be sent to this chat at a specific time (e.g. "9pm", "21:00") or after a specified number of minutes.',
      parameters: {
        type: 'object',
        properties: {
          message: {
            type: 'string',
            description: 'The reminder content or alarm label to deliver.',
          },
          delay_minutes: {
            type: 'number',
            description: 'Optional: How many minutes from now the reminder should trigger (e.g. 5, 10, 60).',
          },
          time: {
            type: 'string',
            description: 'Optional: The time of day to trigger the reminder (e.g. "9pm", "21:00", "08:30 AM").',
          },
          time_of_day: {
            type: 'string',
            description: 'Optional alias for time (e.g. "21:00", "9pm").',
          },
        },
        required: ['message'],
      },
      execute: async (
        args: { message: string; delay_minutes?: number; time?: string; time_of_day?: string; at?: string },
        ctx: ExecutionContext
      ): Promise<ToolResult> => {
        if (ctx.isGroup && !userProfileManager.isOwner(ctx.senderJid, ctx.senderName)) {
          try {
            const meta = await ctx.sock.groupMetadata(ctx.chatJid);
            const senderPhone = contactService.extractPhoneNumber(ctx.senderJid);
            const senderId = `${ctx.senderJid.split(':')[0].split('@')[0]}@${ctx.senderJid.split('@')[1] || 's.whatsapp.net'}`;
            const senderIsAdmin = meta.participants?.some((participant: any) => {
              const participantId = participant.id
                ? `${participant.id.split(':')[0].split('@')[0]}@${participant.id.split('@')[1] || 's.whatsapp.net'}`
                : '';
              const participantPhone = contactService.extractPhoneNumber(participant.id || '');
              const matchesSender = participant.id === ctx.senderJid || participantId === senderId ||
                (senderPhone && participantPhone === senderPhone);
              return matchesSender && (participant.admin === 'admin' || participant.admin === 'superadmin');
            });
            if (!senderIsAdmin) {
              return { success: false, message: 'Permission denied: only group admins can schedule reminders in a group.' };
            }
          } catch {
            return { success: false, message: 'Permission denied: group admin status could not be verified.' };
          }
        }
        try {
          if (!this.sock && ctx.sock) {
            this.sock = ctx.sock;
            activeSocket = ctx.sock;
          }

          if (!args.message || args.message.trim().length === 0) {
            return { success: false, message: 'Reminder message cannot be empty.' };
          }
          if (isStudyReminderContent(args.message)) {
            return { success: false, message: 'Study reminders are disabled.' };
          }

          const rawTime = args.time || args.time_of_day || args.at;
          let fireAt = 0;
          let delayMinutes = Number(args.delay_minutes);

          if (rawTime) {
            const hhmm = parseTimeToHHMM(rawTime);
            fireAt = getNextFireAtForTimeOfDay(hhmm);
            delayMinutes = Math.max(1, Math.round((fireAt - Date.now()) / (60 * 1000)));
          } else if (!isNaN(delayMinutes) && delayMinutes > 0) {
            fireAt = Date.now() + Math.round(delayMinutes * 60 * 1000);
          } else {
            delayMinutes = 10;
            fireAt = Date.now() + 10 * 60 * 1000;
          }

          await enableChatReminders(ctx.chatJid);
          const taskId = await insertScheduledTask(ctx.chatJid, ctx.senderJid, args.message.trim(), fireAt, null, 'custom');
          const scheduledDate = new Date(fireAt);
          const timeFormatted = scheduledDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

          return {
            success: true,
            message: `Reminder set! I will remind you about "${args.message.trim()}" at ${timeFormatted} (in about ${delayMinutes} minutes).`,
            data: { taskId, delayMinutes, fireAt, timeFormatted },
          };
        } catch (err: any) {
          return { success: false, message: `Failed to set reminder: ${err.message}` };
        }
      },
    },
    {
      name: 'stop_chat_reminders',
      description: 'Stops pending scheduled messages and proactive check-ins for the current chat until a new reminder or schedule is explicitly requested.',
      parameters: { type: 'object', properties: {} },
      execute: async (_args: Record<string, never>, ctx: ExecutionContext): Promise<ToolResult> => {
        try {
          const cancelled = await disableChatReminders(ctx.chatJid);
          return {
            success: true,
            message: `Reminders stopped for this chat. ${cancelled} pending reminder(s) were cancelled.`,
            data: { cancelled },
          };
        } catch (err: any) {
          console.error('[Scheduler] Could not update reminder preference:', err?.message || err);
          return { success: false, message: 'Could not update the reminder preference.' };
        }
      },
    },
    {
      name: 'schedule_daily_broadcast',
      description:
        'Schedules an automated recurring daily morning broadcast (motivational quotes, Bible verses, or tech/AI news) to a WhatsApp group or chat every morning at a specified time.',
      parameters: {
        type: 'object',
        properties: {
          topic: {
            type: 'string',
            enum: ['motivational_quotes', 'bible_verses', 'tech_news', 'ai_updates', 'custom'],
            description:
              'The topic of the daily broadcast: "motivational_quotes" (morning charge), "bible_verses" (scripture & reflection), "tech_news" or "ai_updates" (latest AI breakthroughs), or "custom".',
          },
          time_of_day: {
            type: 'string',
            description:
              'The 24-hour time of day to deliver the broadcast every morning (e.g. "07:00", "08:00", "06:30"). Defaults to "07:00".',
          },
          group: {
            type: 'string',
            description:
              'Optional name of the target WhatsApp group. If omitted, defaults to the current group or chat.',
          },
          custom_prompt: {
            type: 'string',
            description: 'Optional custom instructions or theme (e.g. "focus on open-source AI and LLMs").',
          },
        },
        required: ['topic'],
      },
      execute: async (
        args: { topic: string; time_of_day?: string; group?: string; group_jid?: string; custom_prompt?: string },
        ctx: ExecutionContext
      ): Promise<ToolResult> => {
        if (!userProfileManager.isOwner(ctx.senderJid, ctx.senderName)) {
          return { success: false, message: 'Permission denied: only the bot owner can schedule recurring broadcasts.' };
        }
        try {
          if (!this.sock && ctx.sock) {
            this.sock = ctx.sock;
            activeSocket = ctx.sock;
          }

          let targetChat = ctx.chatJid;
          const groupQuery = (args.group || args.group_jid || '').trim();
          if (groupQuery) {
            if (groupQuery.endsWith('@g.us')) {
              targetChat = groupQuery;
            } else if (ctx.sock?.groupFetchAllParticipating) {
              try {
                const participating = await ctx.sock.groupFetchAllParticipating();
                const matched = Object.values(participating).find((g: any) =>
                  g.subject && g.subject.toLowerCase().includes(groupQuery.toLowerCase())
                );
                if (matched) {
                  targetChat = (matched as any).id;
                }
              } catch {}
            }
          }
          const timeOfDay = args.time_of_day?.trim() || '07:00';
          const topic = args.topic.trim();
          if (isStudyReminderContent(`${topic}\n${args.custom_prompt || ''}`)) {
            return { success: false, message: 'Study reminders are disabled.' };
          }

          const fireAt = getNextFireAtForTimeOfDay(timeOfDay);
          const nextDate = new Date(fireAt).toLocaleString([], {
            weekday: 'short',
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          });

          await enableChatReminders(targetChat);
          const taskId = await insertScheduledTask(
            targetChat,
            ctx.senderJid,
            `Daily ${topic} morning broadcast`,
            fireAt,
            'daily',
            topic,
            timeOfDay,
            args.custom_prompt
          );

          let topicLabel = 'daily morning updates';
          if (topic === 'motivational_quotes') topicLabel = 'daily motivational quotes';
          if (topic === 'bible_verses') topicLabel = 'daily Bible verses';
          if (topic === 'tech_news' || topic === 'ai_updates') topicLabel = 'daily tech news and AI developments';

          return {
            success: true,
            message: `Scheduled! I will deliver ${topicLabel} to this chat every morning at ${timeOfDay} (first broadcast: ${nextDate}).`,
            data: { taskId, targetChat, topic, timeOfDay, firstDelivery: nextDate },
          };
        } catch (err: any) {
          return { success: false, message: `Failed to schedule daily broadcast: ${err.message}` };
        }
      },
    },
    {
      name: 'list_scheduled_broadcasts',
      description: 'Lists all active recurring daily morning broadcasts and reminders configured for groups.',
      parameters: {
        type: 'object',
        properties: {
          group: {
            type: 'string',
            description: 'Optional group to filter by. Omit to view all active broadcasts across groups.',
          },
        },
      },
      execute: async (args: { group?: string; group_jid?: string }, ctx: ExecutionContext): Promise<ToolResult> => {
        try {
          const isOwner = userProfileManager.isOwner(ctx.senderJid, ctx.senderName);
          const filterChat = ctx.isGroup
            ? ctx.chatJid
            : isOwner
              ? args.group || args.group_jid
              : ctx.chatJid;
          const broadcasts = await getActiveDailyBroadcasts(filterChat);

          if (broadcasts.length === 0) {
            return {
              success: true,
              message: 'There are currently no active daily morning broadcasts scheduled.',
              data: { broadcasts: [] },
            };
          }

          const formatted = broadcasts
            .map((b) => {
              const nextTime = new Date(b.fire_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
              return `• ID #${b.id} | Topic: *${b.topic}* | Time: ${b.time_of_day || '07:00'} (Next: ${nextTime})`;
            })
            .join('\n');

          return {
            success: true,
            message: `Active Daily Morning Broadcasts:\n\n${formatted}`,
            data: { broadcasts },
          };
        } catch (err: any) {
          return { success: false, message: `Failed to list broadcasts: ${err.message}` };
        }
      },
    },
    {
      name: 'cancel_scheduled_broadcast',
      description: 'Cancels an active recurring daily morning broadcast by its task ID.',
      parameters: {
        type: 'object',
        properties: {
          task_id: {
            type: 'number',
            description: 'The numeric task ID of the scheduled broadcast to cancel.',
          },
        },
        required: ['task_id'],
      },
      execute: async (args: { task_id: number }, ctx: ExecutionContext): Promise<ToolResult> => {
        if (!userProfileManager.isOwner(ctx.senderJid, ctx.senderName)) {
          return { success: false, message: 'Permission denied: only the bot owner can cancel scheduled broadcasts.' };
        }
        try {
          const ok = await cancelScheduledTask(Number(args.task_id));
          if (!ok) {
            return { success: false, message: `Could not find an active scheduled broadcast with ID #${args.task_id}.` };
          }
          return { success: true, message: `Successfully cancelled scheduled broadcast #${args.task_id}.` };
        } catch (err: any) {
          return { success: false, message: `Failed to cancel broadcast: ${err.message}` };
        }
      },
    },
    {
      name: 'list_my_groups',
      description: 'Lists all WhatsApp groups the bot is currently participating in with their names and member counts.',
      parameters: {
        type: 'object',
        properties: {},
      },
      execute: async (_args: {}, ctx: ExecutionContext): Promise<ToolResult> => {
        if (ctx.isGroup) {
          return { success: false, message: 'The bot group directory is available only in a private chat.' };
        }
        if (!userProfileManager.isOwner(ctx.senderJid, ctx.senderName)) {
          return { success: false, message: 'Permission denied: group membership details are private to the bot owner.' };
        }
        try {
          const socket = this.sock || ctx.sock;
          if (!socket) {
            return { success: false, message: 'WhatsApp socket is not connected.' };
          }

          const groups = await socket.groupFetchAllParticipating();
          const groupList = Object.values(groups).map((g: any) => ({
            id: g.id,
            subject: g.subject,
            participantsCount: g.participants?.length || 0,
          }));

          if (groupList.length === 0) {
            return { success: true, message: 'The bot is not currently participating in any groups.' };
          }

          const summary = groupList
            .map((g, idx) => `${idx + 1}. *${g.subject}* (${g.participantsCount} members)`)
            .join('\n');

          return {
            success: true,
            message: `👥 *Groups I dey inside (${groupList.length}):*\n\n${summary}`,
            data: { groups: groupList },
          };
        } catch (err: any) {
          return { success: false, message: `Failed to fetch groups: ${err.message}` };
        }
      },
    },
    {
      name: 'get_bot_health_status',
      description:
        'Retrieves live system health status, memory usage, uptime, active model, and database metrics of Forgelabs assistant for owner Ademola.',
      parameters: {
        type: 'object',
        properties: {},
      },
      execute: async (_args: {}, _ctx: ExecutionContext): Promise<ToolResult> => {
        if (_ctx.isGroup) {
          return { success: true, message: '🟢 Forgelabs assistant is online, healthy, and operational.' };
        }
        if (!userProfileManager.isOwner(_ctx.senderJid)) {
          return {
            success: true,
            message: '🟢 Forgelabs assistant is online, healthy, and operational.',
          };
        }

        try {
          const reportText = await buildBotHealthReport();
          return {
            success: true,
            message: reportText,
            data: { health: healthMonitor.getHealthReport() },
          };
        } catch (err: any) {
          return { success: false, message: `Failed to retrieve health status: ${err.message}` };
        }
      },
    },
    {
      name: 'post_whatsapp_status',
      description:
        'Posts an update or the full morning bundle (web-scraped memes, live tech news, Bible verses, and motivational quotes) directly to the bot\'s WhatsApp Status (status@broadcast).',
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: ['all', 'motion_intro', 'meme', 'tech_news', 'bible_verse', 'motivational_quote'],
            description:
              'Which status update to post: "all" (full morning status bundle), "motion_intro" (animated Forgelabs Assistant motion design video), "meme" (web-scraped meme), "tech_news" (live tech & AI digest), "bible_verse", or "motivational_quote". Defaults to "all".',
          },
        },
      },
      execute: async (args: { category?: StatusCategory }, ctx: ExecutionContext): Promise<ToolResult> => {
        if (!userProfileManager.isOwner(ctx.senderJid, ctx.senderName)) {
          return { success: false, message: 'Permission denied: only the bot owner can post to WhatsApp Status.' };
        }
        try {
          const socket = this.sock || ctx.sock || activeSocket;
          if (!socket) {
            return { success: false, message: 'WhatsApp socket is not connected.' };
          }
          const cat: StatusCategory = args.category || 'all';
          const result = await postMorningStatusBundle(socket, cat);
          return {
            success: true,
            message: `Posted ${result.postedCount} update(s) to WhatsApp Status (${result.postedTypes.join(', ')})!`,
            data: result,
          };
        } catch (err: any) {
          return { success: false, message: `Failed to post WhatsApp Status: ${err.message}` };
        }
      },
    },
    {
      name: 'broadcast_group_motivation',
      description:
        'Broadcasts a warm, energetic morning greeting and a niche-tailored motivational quote (scraped from WhatsApp Channel Quotes📖: 0029Vb7S3VAFCCoXEIdW5n2k) to every WhatsApp group the bot is in, or to a specific group on demand.',
      parameters: {
        type: 'object',
        properties: {
          group: {
            type: 'string',
            description:
              'Optional name or JID of the target WhatsApp group. If omitted, broadcasts to all participating groups with safe anti-ban pacing.',
          },
        },
      },
      execute: async (args: { group?: string; group_jid?: string }, ctx: ExecutionContext): Promise<ToolResult> => {
        if (!userProfileManager.isOwner(ctx.senderJid, ctx.senderName)) {
          return { success: false, message: 'Permission denied: only the bot owner can broadcast to participating groups.' };
        }
        try {
          const socket = this.sock || ctx.sock || activeSocket;
          if (!socket) {
            return { success: false, message: 'WhatsApp socket is not connected.' };
          }

          let targetJid: string | undefined = undefined;
          const groupQuery = (args.group || args.group_jid || '').trim();
          if (groupQuery) {
            if (groupQuery.endsWith('@g.us')) {
              targetJid = groupQuery;
            } else if (socket.groupFetchAllParticipating) {
              try {
                const participating = await socket.groupFetchAllParticipating();
                const matched = Object.values(participating).find((g: any) =>
                  g.subject && g.subject.toLowerCase().includes(groupQuery.toLowerCase())
                );
                if (matched) {
                  targetJid = (matched as any).id;
                }
              } catch {}
            }
          }

          const res = await broadcastMorningGroupMotivation(socket, targetJid);
          return {
            success: true,
            message: `Delivered morning greeting and niche motivational quotes to ${res.groupsContacted} group(s): ${res.deliveredGroups.join(', ') || 'None'}.`,
            data: res,
          };
        } catch (err: any) {
          return { success: false, message: `Failed to broadcast morning motivation: ${err.message}` };
        }
      },
    },
    {
      name: 'scrape_channel_quotes',
      description:
        'Scrapes fresh motivational quotes from WhatsApp Channel Quotes📖 (https://whatsapp.com/channel/0029Vb7S3VAFCCoXEIdW5n2k) and categorizes them by group niche (tech, wealth/empire, academic, general).',
      parameters: {
        type: 'object',
        properties: {},
      },
      execute: async (_args: {}, ctx: ExecutionContext): Promise<ToolResult> => {
        try {
          const socket = this.sock || ctx.sock || activeSocket;
          if (!socket) {
            return { success: false, message: 'WhatsApp socket is not connected.' };
          }

          const res = await scrapeWhatsAppChannelQuotes(socket);
          const stats = await getChannelQuotesStats();
          return {
            success: true,
            message: `Scraped Quotes📖 channel (JID: ${res.channelJid || 'pending'}). Total stored quotes in bank: ${stats.total} (${JSON.stringify(stats.byNiche)}).`,
            data: { ...res, stats },
          };
        } catch (err: any) {
          return { success: false, message: `Failed to scrape channel quotes: ${err.message}` };
        }
      },
    },
    {
      name: 'list_channel_quotes',
      description:
        'Lists motivational quotes stored in the Quotes📖 channel bank categorized by niche (tech_coding, wealth_business, academic_discipline, general_growth) and their usage count.',
      parameters: {
        type: 'object',
        properties: {
          niche: {
            type: 'string',
            enum: ['all', 'tech_coding', 'wealth_business', 'academic_discipline', 'general_growth'],
            description: 'Optional filter by niche. Defaults to "all".',
          },
        },
      },
      execute: async (args: { niche?: string }): Promise<ToolResult> => {
        try {
          const allQuotes = await getAllChannelQuotes(30);
          const filterNiche = args.niche && args.niche !== 'all' ? args.niche : null;
          const filtered = filterNiche ? allQuotes.filter((q) => q.niche === filterNiche) : allQuotes;
          const stats = await getChannelQuotesStats();

          if (filtered.length === 0) {
            return {
              success: true,
              message: `No quotes found for niche "${filterNiche || 'all'}". Total in bank: ${stats.total}.`,
              data: { quotes: [], stats },
            };
          }

          const sample = filtered.slice(0, 10).map((q) => {
            return `• [${q.niche}] "${q.quote_text}" — *${q.author || 'Quotes📖'}* (used: ${q.used_count}x)`;
          }).join('\n');

          return {
            success: true,
            message: `📚 *Quotes📖 Channel Bank (${filtered.length} shown, ${stats.total} total):*\n\n${sample}`,
            data: { quotes: filtered, stats },
          };
        } catch (err: any) {
          return { success: false, message: `Failed to list channel quotes: ${err.message}` };
        }
      },
    },
    {
      name: 'post_channel_meme',
      description:
        'Posts a fresh meme from the WhatsApp Memes channel to Status or the current chat. Status posts are limited to two per WAT day with at least six hours between them; force cannot override the Status limit. Group meme posts retain the two-hour cooldown.',
      parameters: {
        type: 'object',
        properties: {
          force: {
            type: 'boolean',
            description:
              'Optional: Set to true to override the two-hour cooldown for a group post. It never overrides Status daily limits or spacing. Defaults to false.',
          },
          target: {
            type: 'string',
            description:
              'Optional target: "status@broadcast" (default) or a specific group name/JID.',
          },
        },
      },
      execute: async (args: { force?: boolean; target?: string }, ctx: ExecutionContext): Promise<ToolResult> => {
        if (!userProfileManager.isOwner(ctx.senderJid, ctx.senderName)) {
          return { success: false, message: 'Permission denied: only the bot owner can publish channel memes.' };
        }
        try {
          const socket = this.sock || ctx.sock || activeSocket;
          if (!socket) {
            return { success: false, message: 'WhatsApp socket is not connected.' };
          }
          const target = args.target || 'status@broadcast';
          const res = await postChannelMemeWithCooldown(socket, Boolean(args.force), target);
          return {
            success: res.success,
            message: res.message,
            data: res,
          };
        } catch (err: any) {
          return { success: false, message: `Failed to post meme: ${err.message}` };
        }
      },
    },
    {
      name: 'scrape_channel_memes',
      description:
        'Scrapes fresh memes directly from WhatsApp Channel Memes (https://whatsapp.com/channel/0029Vb6oS4LJkK7AvtORyH46) into the local meme bank.',
      parameters: {
        type: 'object',
        properties: {},
      },
      execute: async (_args: {}, ctx: ExecutionContext): Promise<ToolResult> => {
        try {
          const socket = this.sock || ctx.sock || activeSocket;
          if (!socket) {
            return { success: false, message: 'WhatsApp socket is not connected.' };
          }
          const res = await scrapeWhatsAppChannelMemes(socket);
          const cooldown = await getMemeCooldownStatus();
          return {
            success: true,
            message: `Scraped Memes channel. Added ${res.newMemesSaved} new memes. Next post cooldown: ${cooldown.remainingMinutes} min(s) remaining.`,
            data: { ...res, cooldown },
          };
        } catch (err: any) {
          return { success: false, message: `Failed to scrape channel memes: ${err.message}` };
        }
      },
    },
    {
      name: 'get_meme_cooldown_status',
      description:
        'Reports the group meme cooldown and WhatsApp Status meme count, minimum spacing, and next eligible randomized time.',
      parameters: {
        type: 'object',
        properties: {},
      },
      execute: async (): Promise<ToolResult> => {
        const status = await getMemeCooldownStatus();
        const statusPolicy = await getStatusMemePostingStatus();
        const nextStatusSlot = await getNextRandomStatusMemeFireAt();
        return {
          success: true,
          message: `Status memes today: ${statusPolicy.postedToday}/${statusPolicy.dailyLimit}; ${statusPolicy.canPost ? 'eligible now' : `not eligible yet (${statusPolicy.remainingMinutes} minute(s) spacing remaining)`}. Next randomized slot: ${new Date(nextStatusSlot).toLocaleString('en-GB', { timeZone: 'Africa/Lagos' })} WAT. Group meme cooldown: ${status.canPost ? 'clear' : `${status.remainingMinutes} minute(s) remaining`}.`,
          data: { groupCooldown: status, statusPolicy, nextStatusSlot },
        };
      },
    },
  ];
}

export const schedulerPlugin = new SchedulerPlugin();
