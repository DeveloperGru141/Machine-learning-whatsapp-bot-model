const COURSE_CUES = /\b(?:course|coursework|lecture|lectures|department|departmental|class notes?|handout|syllabus|semester|mid[- ]?sem|exam|quiz|assignment|homework|lab report|course pdf|course materials?|study group|revision)\b/i;
const ACADEMIC_TOPICS = /\b(?:algorithms?|binary search(?:es)?|divide and conquer|sorting algorithms?|data structures?|calculus|linear algebra|statistics|probability|physics|chemistry|biology|databases?|operating systems?|computer networks?|programming languages?|machine learning|artificial intelligence|thermodynamics|circuit|economics|accounting|research method|theorems?|recursion|normalization|inheritance|photosynthesis|cell division|startups?|incubators?|entrepreneurship|venture capital|business models?|innovation|market research)\b/i;
const EXPLANATION_REQUEST = /\b(?:explain|define|describe|derive|compare|discuss|summari[sz]e|what is|what are|how does|how do|difference between|teach me|help me understand)\b/i;
const COURSE_CODE = /\b[A-Z]{2,6}\s?\d{2,4}\b/i;
const STUDY_ACTIVITY = /\b(?:quiz me|test me|drill me|practice questions?|exam questions?|revision questions?|random(?:ly)? (?:quiz|test|drill)|ask me a question|next question|another practice question)\b/i;
const SIMPLE_SUMMARY = /\b(?:summari[sz](?:e|ation)|summary|put .{0,25} in simple terms|explain .{0,25} simply|break .{0,25} down)\b/i;

/** Marks academic questions for course-source retrieval and a light study nudge. */
export function isStudyBuddyRequest(text: string): boolean {
  const normalized = (text || '').trim();
  if (!normalized) return false;
  return COURSE_CUES.test(normalized) || COURSE_CODE.test(normalized) || STUDY_ACTIVITY.test(normalized) || ((SIMPLE_SUMMARY.test(normalized) || EXPLANATION_REQUEST.test(normalized)) && ACADEMIC_TOPICS.test(normalized));
}

/** Broader study intent used to retrieve course evidence even when the course cue is omitted. */
export function shouldSearchCourseMaterials(text: string): boolean {
  const normalized = (text || '').trim();
  return isStudyBuddyRequest(normalized);
}
