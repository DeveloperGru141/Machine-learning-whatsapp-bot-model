const COURSE_SOURCE_CUES = /\b(?:course\s+(?:pdfs?|materials?|notes?|folder|content|index|bundle|topics?|units?)|lecture\s+(?:pdfs?|notes?|slides?|materials?)|class\s+notes?|handouts?|syllabi|syllabus|drive\s+(?:folder|files?|materials?)|indexed\s+(?:course\s+)?(?:files?|materials?|pdfs?|bundle)|from\s+(?:my\s+)?(?:course|lecture|class)\s+(?:notes?|materials?|pdfs?)|according\s+to\s+(?:my\s+)?(?:course|lecture|class)\s+(?:notes?|materials?|pdfs?))\b/i;
const COURSE_CODE = /\b[A-Z]{2,6}\s?\d{2,4}\b/i;
const COURSE_SELECTION = /\b(?:i\s+(?:want|would like|wanna|plan)\s+to\s+(?:study|learn|revise|review)|i(?:'m| am)\s+(?:studying|learning|revising)|we(?:'re| are)\s+(?:studying|learning|revising)|let(?:'s| us)\s+(?:study|learn|revise)|help me\s+(?:study|learn|revise)|teach me(?:\s+about)?|(?:my|the)\s+course\s+(?:is|will be|for))\s+(?:the\s+)?(.{2,100})$/i;

/** Explicit course scope required before searching the shared Drive index. */
export function hasExplicitCourseScope(text: string): boolean {
  const normalized = (text || '').trim();
  return Boolean(normalized) && (COURSE_CODE.test(normalized) || COURSE_SOURCE_CUES.test(normalized) || Boolean(extractCourseSelection(normalized)));
}

/** Extract an explicitly selected course label from a course-material request. */
export function extractCourseSelection(text: string): string {
  const normalized = (text || '').trim();
  const match = normalized.match(COURSE_SELECTION);
  if (!match?.[1]) return '';
  const course = match[1]
    .replace(/\b(?:today|tonight|this week|this semester|for now|with you|with the bot|please|now)\b.*$/i, '')
    .replace(/[.!?,;:]+$/g, '')
    .trim();
  return course.length >= 2 ? course.slice(0, 100) : '';
}

/** Retrieve Drive evidence only for an identified course or an explicit course-source request. */
export function shouldSearchCourseMaterials(text: string): boolean {
  return hasExplicitCourseScope(text);
}
