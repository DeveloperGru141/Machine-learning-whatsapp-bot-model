const STUDY_CUES = /\b(?:course|coursework|lecture|lectures|department|departmental|class notes?|handout|syllabus|semester|mid[- ]?sem|exam|quiz|assignment|homework|lab report|course pdf|course materials?|study group|revision)\b/i;
const COURSE_SOURCE_CUES = /\b(?:course\s+(?:pdfs?|materials?|notes?|folder|content|index|bundle|topics?|units?)|lecture\s+(?:pdfs?|notes?|slides?|materials?)|class\s+notes?|handouts?|syllabi|syllabus|drive\s+(?:folder|files?|materials?)|indexed\s+(?:course\s+)?(?:files?|materials?|pdfs?|bundle)|from\s+(?:my\s+)?(?:course|lecture|class)\s+(?:notes?|materials?|pdfs?)|according\s+to\s+(?:my\s+)?(?:course|lecture|class)\s+(?:notes?|materials?|pdfs?))\b/i;
const ACADEMIC_TOPICS = /\b(?:algorithms?|binary search(?:es)?|divide and conquer|sorting algorithms?|data structures?|calculus|linear algebra|statistics|probability|physics|chemistry|biology|databases?|operating systems?|computer networks?|programming languages?|machine learning|artificial intelligence|thermodynamics|circuit|economics|accounting|research method|theorems?|recursion|normalization|inheritance|photosynthesis|cell division|startups?|incubators?|entrepreneurship|venture capital|business models?|innovation|market research)\b/i;
const EXPLANATION_REQUEST = /\b(?:explain|define|describe|derive|compare|discuss|summari[sz]e|what is|what are|how does|how do|difference between|teach me|help me understand)\b/i;
const COURSE_CODE = /\b[A-Z]{2,6}\s?\d{2,4}\b/i;
const COURSE_SELECTION = /\b(?:i\s+(?:want|would like|wanna|plan)\s+to\s+(?:study|learn|revise|review)|i(?:'m| am)\s+(?:studying|learning|revising)|we(?:'re| are)\s+(?:studying|learning|revising)|let(?:'s| us)\s+(?:study|learn|revise)|help me\s+(?:study|learn|revise)|teach me(?:\s+about)?|(?:my|the)\s+course\s+(?:is|will be|for))\s+(?:the\s+)?(.{2,100})$/i;
const STUDY_ACTIVITY = /\b(?:quiz me|test me|drill me|practice questions?|exam questions?|revision questions?|random(?:ly)? (?:quiz|test|drill)|ask me a question|next question|another practice question)\b/i;
const SIMPLE_SUMMARY = /\b(?:summari[sz](?:e|ation)|summary|put .{0,25} in simple terms|explain .{0,25} simply|break .{0,25} down)\b/i;

/** Marks academic questions for course-source retrieval and a light study nudge. */
export function isStudyBuddyRequest(text: string): boolean {
  const normalized = (text || '').trim();
  if (!normalized) return false;
  return STUDY_CUES.test(normalized) || COURSE_CODE.test(normalized) || STUDY_ACTIVITY.test(normalized) || ((SIMPLE_SUMMARY.test(normalized) || EXPLANATION_REQUEST.test(normalized)) && ACADEMIC_TOPICS.test(normalized));
}

/** Explicit course scope required before searching the shared Drive index. */
export function hasExplicitCourseScope(text: string): boolean {
  const normalized = (text || '').trim();
  return Boolean(normalized) && (COURSE_CODE.test(normalized) || COURSE_SOURCE_CUES.test(normalized) || Boolean(extractCourseSelection(normalized)));
}

/** Extract the course explicitly selected for a study session, if any. */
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
