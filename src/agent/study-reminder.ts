import { createHash } from 'node:crypto';
import { db } from '../memory/db.js';

const REMINDER_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const REMINDER_HISTORY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const LAST_REMINDER_KEY = '__last_study_nudge__';
const STUDY_REMINDERS = [
  'Your notes are gathering dust, abeg give them 15 minutes before they start filing complaints 😏',
  'Quick revision break: 15 focused minutes now can save you from academic panic later. Try it, scholar 😂',
  'Read one small section today. Your future self is tired of doing emergency rescue at 2 a.m.',
  'Study nudge: open the notes before your excuses open another episode 😅',
  'Give the course one honest 15-minute round today; vibes alone no dey pass exams 😌',
  'Tiny reminder: revise one concept now. The exam timetable is not moved by confidence alone 😂',
  'Go and touch your lecture notes small. They have missed you more than your group chat has 😏',
  'One page at a time, please. Your brain cannot download the whole semester overnight.',
  'Study reminder: do a quick review now, before “I will start tomorrow” becomes your full-time course.',
  'Abeg revise one topic today. Even your notes are wondering whether you two are still together 😂',
  'Take 15 minutes for revision. Future-you will complain less, and present-you can return to cruise after.',
  'Read a little today; academic miracles still appreciate preparation 😅',
];

function reminderHash(value: string): string {
  return createHash('sha256').update(value.normalize('NFKC').toLocaleLowerCase()).digest('hex');
}

export async function appendStudyReminder(response: string, chatJid: string, now = Date.now()): Promise<string> {
  const answer = (response || '').trim();
  if (!answer || /📚\s*Study nudge:/i.test(answer)) return answer;
  const historyExpiresBefore = now - REMINDER_HISTORY_WINDOW_MS;
  const cooldownExpiresBefore = now - REMINDER_COOLDOWN_MS;
  try {
    await db.prepare('DELETE FROM study_reminder_history WHERE chat_jid = ? AND used_at < ?')
      .run(chatJid, historyExpiresBefore);

    // Reserve one daily slot atomically so concurrent replies cannot each add a nudge.
    const cooldown = await db.prepare(`
      INSERT INTO study_reminder_history (chat_jid, content_hash, used_at)
      VALUES (?, ?, ?)
      ON CONFLICT(chat_jid, content_hash) DO UPDATE SET used_at = excluded.used_at
      WHERE study_reminder_history.used_at < ?
    `).run(chatJid, LAST_REMINDER_KEY, now, cooldownExpiresBefore);
    if (cooldown.changes === 0) return answer;

    const usedRows = await db.prepare(`
      SELECT content_hash AS contentHash, used_at AS usedAt
      FROM study_reminder_history
      WHERE chat_jid = ? AND content_hash != ? AND used_at >= ?
    `).all(chatJid, LAST_REMINDER_KEY, historyExpiresBefore) as Array<{ contentHash: string; usedAt: number }>;
    const usedAtByHash = new Map(usedRows.map((row) => [String(row.contentHash), Number(row.usedAt)]));
    const offset = createHash('sha1').update(chatJid).digest().readUInt32BE(0) % STUDY_REMINDERS.length;
    const rotated = Array.from({ length: STUDY_REMINDERS.length }, (_, index) => STUDY_REMINDERS[(offset + index) % STUDY_REMINDERS.length]);
    const reminder = rotated.find((candidate) => !usedAtByHash.has(reminderHash(candidate)))
      || rotated.slice().sort((left, right) => (usedAtByHash.get(reminderHash(left)) || 0) - (usedAtByHash.get(reminderHash(right)) || 0))[0];
    const hash = reminderHash(reminder);
    await db.prepare(`
      INSERT INTO study_reminder_history (chat_jid, content_hash, used_at)
      VALUES (?, ?, ?)
      ON CONFLICT(chat_jid, content_hash) DO UPDATE SET used_at = excluded.used_at
    `).run(chatJid, hash, now);
    return `${answer}\n\n📚 Study nudge: ${reminder}`;
  } catch (error: any) {
    console.warn('[StudyReminder] Could not reserve an occasional study nudge:', error?.message || error);
    return answer;
  }
}
