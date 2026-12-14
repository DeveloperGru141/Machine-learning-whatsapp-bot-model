import { extractCourseSelection, shouldSearchCourseMaterials } from './course-intent.js';

const COURSE_CODE = /\b[A-Z]{2,6}[\s_-]?\d{2,4}\b/i;
const COURSE_ANCHOR = /\b(?:course\s+(?:pdfs?|materials?|notes?|folder|content|index|bundle|topics?|units?)|lecture\s+(?:pdfs?|notes?|slides?|materials?)|class\s+notes?|handouts?|syllabi|syllabus|drive\s+(?:folder|files?|materials?)|indexed\s+(?:course\s+)?(?:files?|materials?|pdfs?|bundle))\b/i;
const COURSE_FOLLOW_UP = /\b(?:it|its|this|that|these|those|them|they|same|next|another|more|continue|elaborate|page one|first page|from page|in that folder|the folder|the pdf|the notes|the one|one you have|your index|in your index|indexed|what about|and then|summari[sz]e|list|show|find|check|send|share|topics?|outline|units?|chapters?|contents?|covered|syllabus|bundle)\b/i;
const FOLDER_REFERENCE = /\b(?:under|inside|in|from)\s+(?:the\s+)?(.{2,100}?)\s+folder\b/i;

function cleanMessage(value: string): string {
  return String(value || '')
    .replace(/^\s*[^:\n]{1,80}:\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 700);
}

function lastMatch(values: string[], pattern: RegExp): string | undefined {
  for (let index = values.length - 1; index >= 0; index--) {
    const match = values[index].match(pattern);
    if (match?.[0]) return match[0].trim();
  }
  return undefined;
}

export interface CourseConversationContext {
  /** Search question enriched with the active course conversation when needed. */
  query: string;
  /** Text used by tool routing to recognize references to the active course. */
  routingText: string;
  /** Most recently explicit course code, folder label, or course reference. */
  activeCourse: string;
  requestedCourse: string;
  activeCourseCode: string;
  activeFolder: string;
  hasActiveCourse: boolean;
  isFollowUp: boolean;
  shouldSearch: boolean;
}

/** Fills missing scope on model-generated course lookup arguments from this chat. */
export function applyCourseScopeToToolArguments(
  toolName: string,
  toolArgs: Record<string, unknown>,
  courseConversation: CourseConversationContext,
): Record<string, unknown> {
  if (!courseConversation.hasActiveCourse) return toolArgs;
  const scope = courseConversation.activeFolder || courseConversation.activeCourseCode || courseConversation.activeCourse;
  if (!scope) return toolArgs;

  if (toolName === 'search_course_materials') {
    const currentQuery = typeof toolArgs.query === 'string' ? toolArgs.query.trim() : '';
    const baseQuery = currentQuery || courseConversation.query;
    return {
      ...toolArgs,
      query: baseQuery.toLocaleLowerCase().includes(scope.toLocaleLowerCase())
        ? baseQuery.slice(0, 1000)
        : `${baseQuery} ${scope}`.trim().slice(0, 1000),
    };
  }

  if (toolName === 'list_course_pdfs'
    && typeof toolArgs.course_or_folder !== 'string'
    && typeof toolArgs.folder !== 'string'
    && typeof toolArgs.course_name !== 'string') {
    return { ...toolArgs, course_or_folder: scope };
  }
  if (toolName === 'send_course_pdf') {
    const currentFileName = typeof toolArgs.file_name === 'string' ? toolArgs.file_name.trim() : '';
    const baseFileName = currentFileName || courseConversation.query;
    return {
      ...toolArgs,
      file_name: baseFileName.toLocaleLowerCase().includes(scope.toLocaleLowerCase())
        ? baseFileName.slice(0, 180)
        : `${baseFileName} ${scope}`.trim().slice(0, 180),
    };
  }
  return toolArgs;
}

/**
 * Carries the current chat's recent course reference into retrieval and routing.
 * Callers must pass only user messages from this same chat (and, in groups, this
 * same sender) so a classmate's course does not become another user's context.
 */
export function buildCourseConversationContext(
  currentMessage: string,
  recentUserMessages: string[] = [],
): CourseConversationContext {
  const current = cleanMessage(currentMessage);
  const recent = recentUserMessages.map(cleanMessage).filter(Boolean).slice(-8);
  const explicitCode = current.match(COURSE_CODE)?.[0] || '';
  const requestedCourse = extractCourseSelection(current);
  const requestedCourseCode = requestedCourse.match(COURSE_CODE)?.[0] || '';
  const activeCourseCode = explicitCode || requestedCourseCode || (requestedCourse ? '' : lastMatch(recent, COURSE_CODE) || '');

  let anchorIndex = -1;
  if (!explicitCode && !requestedCourse) {
    for (let index = recent.length - 1; index >= 0; index--) {
      if (COURSE_ANCHOR.test(recent[index]) || COURSE_CODE.test(recent[index])) {
        anchorIndex = index;
        break;
      }
    }
  }
  const anchorStart = anchorIndex >= 0 ? Math.max(0, Math.min(anchorIndex, recent.length - 4)) : Math.max(0, recent.length - 4);
  const anchorMessages = anchorIndex >= 0 ? recent.slice(anchorStart, anchorIndex + 4) : [];
  const anchorText = anchorMessages.join(' ');
  const scopeText = explicitCode || requestedCourse ? current : `${anchorText} ${current}`.trim();
  const activeFolder = scopeText.match(FOLDER_REFERENCE)?.[1]?.trim().replace(/[.!?]+$/, '') || '';
  const activeCourse = requestedCourse || activeCourseCode || activeFolder || (anchorMessages[0] || '');
  const hasActiveCourse = Boolean(requestedCourse || activeCourseCode || activeFolder || anchorMessages.length);
  const isFollowUp = !explicitCode && !requestedCourse && hasActiveCourse && COURSE_FOLLOW_UP.test(current);
  const shouldSearch = shouldSearchCourseMaterials(current) || (isFollowUp && hasActiveCourse);

  const historyForQuery = isFollowUp ? anchorMessages.slice(-3).map((message) => {
    if (!activeCourseCode) return message;
    return message.replace(/\b[A-Z]{2,6}[\s_-]?\d{2,4}\b/gi, (code) =>
      code.replace(/[\s_-]/g, '').toLowerCase() === activeCourseCode.replace(/[\s_-]/g, '').toLowerCase() ? code : '');
  }) : [];
  const query = Array.from(new Set([current, activeCourseCode, ...historyForQuery]))
    .filter(Boolean)
    .join(' ')
    .slice(0, 1_200);
  const routingText = [current, activeCourse ? `Active course reference: ${activeCourse}` : '', activeFolder ? `Active course folder: ${activeFolder}` : '']
    .filter(Boolean)
    .join('\n')
    .slice(0, 1_800);

  return {
    query,
    routingText,
    activeCourse,
    requestedCourse,
    activeCourseCode,
    activeFolder,
    hasActiveCourse,
    isFollowUp,
    shouldSearch,
  };
}
