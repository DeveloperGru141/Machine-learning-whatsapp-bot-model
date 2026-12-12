import { createHash } from 'node:crypto';
import { db } from '../../memory/db.js';
import { CourseMaterialService, courseMaterialService } from './course-material-service.js';

export const STUDY_CHECKIN_MIN_DELAY_MS = 90 * 60_000;
export const STUDY_CHECKIN_MAX_DELAY_MS = 150 * 60_000;
export const STUDY_CHECKIN_ACTIVE_MS = 7 * 24 * 60 * 60_000;
export const STUDY_CHECKIN_DAILY_LIMIT = 6;
const STUDY_CHECKIN_RETRY_MS = 20 * 60_000;

export interface StudyCheckInRecord {
  chatJid: string;
  senderJid: string;
  courseQuery: string;
  fileName: string;
  coursePath: string;
  lastStudyAt: number;
  nextCheckAt: number;
}

export function randomizedStudyCheckInDelay(random: () => number = Math.random): number {
  const sample = Math.min(0.999999999, Math.max(0, random()));
  const minutes = 90 + Math.floor(sample * 61);
  return minutes * 60_000;
}

export function getLagosHour(now = new Date()): number {
  return Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Lagos',
    hour: '2-digit',
    hourCycle: 'h23',
  }).format(now));
}

export function isWithinStudyCheckInHours(now = new Date()): boolean {
  const hour = getLagosHour(now);
  return hour >= 7 && hour < 22;
}

export function isStudyCheckInQuietTime(now = new Date()): boolean {
  if (process.env.NODE_ENV === 'test' || Boolean(process.env.LIVETEST_RUNNER)) return false;
  return !isWithinStudyCheckInHours(now);
}

function contentHash(content: string): string {
  return createHash('sha256').update(content.normalize('NFKC').replace(/\s+/g, ' ').trim().toLocaleLowerCase()).digest('hex');
}

/** Durable per-DM scheduling for grounded study nudges and surprise drills. */
export class StudyCheckInService {
  constructor(
    private readonly materials: CourseMaterialService = courseMaterialService,
    private readonly random: () => number = Math.random,
  ) {}

  /** Start or refresh a schedule only when the user's course discussion matches indexed PDF evidence. */
  public async recordCourseInteraction(
    chatJid: string,
    senderJid: string,
    message: string,
    now = Date.now(),
    requestedCourse = '',
  ): Promise<boolean> {
    if (!chatJid || chatJid.endsWith('@broadcast') || !message.trim()) return false;
    const isGroup = chatJid.endsWith('@g.us');
    if (isGroup && !(await this.isGroupAllowed(chatJid))) return false;
    const courseCode = message.match(/\b[A-Z]{2,6}[\s_-]?\d{2,4}\b/i)?.[0] || '';
    const courseScope = (requestedCourse || courseCode).trim();
    // Never schedule from a high-scoring document unless it belongs to the
    // course the user explicitly selected.
    if (!courseScope) return false;
    const scopedDocuments = await this.materials.listDocuments(courseScope);
    if (!scopedDocuments.length) {
      // If the user switched to an unindexed course, stop the old course's
      // reminders instead of silently continuing to drill the previous one.
      await db.prepare('DELETE FROM course_study_engagement WHERE chat_jid = ?').run(chatJid);
      return false;
    }
    const allowedFileIds = new Set(scopedDocuments.map((document) => document.fileId));
    const matches = await this.materials.search(message.trim(), 8);
    const bestMatch = matches.find((match) => allowedFileIds.has(match.fileId) && match.score >= 0.2)
      || scopedDocuments[0];
    if (!bestMatch) return false;
    const coursePath = String(bestMatch.coursePath || '');
    const courseQuery = courseScope || coursePath || String(bestMatch.name || '').replace(/\.(?:pdf|docx?)$/i, '');

    const nextCheckAt = now + randomizedStudyCheckInDelay(this.random);
    await db.prepare(`
      INSERT INTO course_study_engagement
        (chat_jid, sender_jid, course_query, file_name, course_path, is_group, last_study_at, next_check_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_jid) DO UPDATE SET
        sender_jid = excluded.sender_jid,
        course_query = excluded.course_query,
        file_name = excluded.file_name,
        course_path = excluded.course_path,
        is_group = excluded.is_group,
        last_study_at = excluded.last_study_at,
        next_check_at = excluded.next_check_at,
        paused = CASE WHEN excluded.is_group = 1 THEN 0 ELSE course_study_engagement.paused END,
        updated_at = excluded.updated_at
    `).run(chatJid, senderJid, courseQuery.slice(0, 500), bestMatch.name, coursePath || courseScope, isGroup ? 1 : 0, now, nextCheckAt, now);
    return true;
  }

  public async allowGroup(groupJid: string, ownerJid: string, now = Date.now()): Promise<boolean> {
    if (!groupJid?.endsWith('@g.us') || !ownerJid) return false;
    await db.prepare(`
      INSERT INTO group_study_checkin_permissions (group_jid, enabled, granted_by, updated_at)
      VALUES (?, 1, ?, ?)
      ON CONFLICT(group_jid) DO UPDATE SET enabled = 1, granted_by = excluded.granted_by, updated_at = excluded.updated_at
    `).run(groupJid, ownerJid, now);
    return true;
  }

  public async disableGroup(groupJid: string, now = Date.now()): Promise<boolean> {
    if (!groupJid?.endsWith('@g.us')) return false;
    const result = await db.prepare(`
      UPDATE group_study_checkin_permissions SET enabled = 0, updated_at = ? WHERE group_jid = ?
    `).run(now, groupJid);
    await db.prepare(`
      UPDATE course_study_engagement SET paused = 1, updated_at = ? WHERE chat_jid = ? AND is_group = 1
    `).run(now, groupJid);
    return result.changes > 0;
  }

  public async isGroupAllowed(groupJid: string): Promise<boolean> {
    if (!groupJid?.endsWith('@g.us')) return false;
    const permission = await db.prepare(`
      SELECT 1 AS allowed FROM group_study_checkin_permissions WHERE group_jid = ? AND enabled = 1
    `).get(groupJid);
    return Boolean(permission);
  }

  public async pause(chatJid: string): Promise<boolean> {
    if (!chatJid || chatJid.endsWith('@g.us')) return false;
    const result = await db.prepare(`
      UPDATE course_study_engagement SET paused = 1, updated_at = ? WHERE chat_jid = ?
    `).run(Date.now(), chatJid);
    return result.changes > 0;
  }

  public async resume(chatJid: string, now = Date.now()): Promise<boolean> {
    if (!chatJid || chatJid.endsWith('@g.us')) return false;
    const result = await db.prepare(`
      UPDATE course_study_engagement
      SET paused = 0, next_check_at = ?, updated_at = ?
      WHERE chat_jid = ? AND last_study_at >= ?
    `).run(now + randomizedStudyCheckInDelay(this.random), now, chatJid, now - STUDY_CHECKIN_ACTIVE_MS);
    return result.changes > 0;
  }

  /** Atomically reserve one due DM so overlapping scheduler ticks cannot send duplicates. */
  public async reserveDue(now = Date.now()): Promise<StudyCheckInRecord | null> {
    const candidates = await db.prepare(`
      SELECT chat_jid AS chatJid, sender_jid AS senderJid, course_query AS courseQuery,
        file_name AS fileName, course_path AS coursePath, last_study_at AS lastStudyAt, next_check_at AS nextCheckAt
      FROM course_study_engagement
      WHERE paused = 0 AND chat_jid NOT LIKE '%@broadcast'
        AND (is_group = 0 OR EXISTS (
          SELECT 1 FROM group_study_checkin_permissions p
          WHERE p.group_jid = course_study_engagement.chat_jid AND p.enabled = 1
        ))
        AND last_study_at >= ? AND next_check_at <= ?
        AND (SELECT COUNT(*) FROM course_study_checkin_history h
             WHERE h.chat_jid = course_study_engagement.chat_jid AND h.sent_at >= ?) < ?
      ORDER BY next_check_at ASC
      LIMIT 10
    `).all(now - STUDY_CHECKIN_ACTIVE_MS, now, now - 24 * 60 * 60_000, STUDY_CHECKIN_DAILY_LIMIT) as any[];

    for (const row of candidates) {
      const reserved = await db.prepare(`
        UPDATE course_study_engagement SET next_check_at = ?, updated_at = ?
        WHERE chat_jid = ? AND paused = 0 AND next_check_at = ? AND last_study_at >= ?
      `).run(now + STUDY_CHECKIN_RETRY_MS, now, String(row.chatJid), Number(row.nextCheckAt), now - STUDY_CHECKIN_ACTIVE_MS);
      if (reserved.changes > 0) {
        return {
          chatJid: String(row.chatJid),
          senderJid: String(row.senderJid),
          courseQuery: String(row.courseQuery),
          fileName: String(row.fileName),
          coursePath: String(row.coursePath || ''),
          lastStudyAt: Number(row.lastStudyAt),
          nextCheckAt: Number(row.nextCheckAt),
        };
      }
    }
    return null;
  }

  public async markDelivered(record: StudyCheckInRecord, message: string, now = Date.now()): Promise<void> {
    await db.prepare(`
      INSERT INTO course_study_checkin_history (chat_jid, content_hash, sent_at)
      VALUES (?, ?, ?)
    `).run(record.chatJid, contentHash(message), now);
    await db.prepare(`
      UPDATE course_study_engagement
      SET last_checkin_at = ?, next_check_at = ?, updated_at = ?
      WHERE chat_jid = ?
    `).run(now, now + randomizedStudyCheckInDelay(this.random), now, record.chatJid);
  }

  public async scheduleRetry(record: StudyCheckInRecord, now = Date.now()): Promise<void> {
    await db.prepare(`
      UPDATE course_study_engagement SET next_check_at = ?, updated_at = ?
      WHERE chat_jid = ? AND paused = 0
    `).run(now + STUDY_CHECKIN_RETRY_MS, now, record.chatJid);
  }
}

export const studyCheckInService = new StudyCheckInService();
