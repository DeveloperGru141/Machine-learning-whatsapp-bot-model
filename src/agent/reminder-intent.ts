/** Detect explicit requests to stop future reminders. */
export function isReminderOptOutRequest(text: string): boolean {
  const normalized = String(text || '').toLowerCase().replace(/[’‘]/g, "'").trim();
  if (!normalized) return false;

  const stopLanguage = /\b(?:stop|cancel|disable|turn off|no more|never|quit|don't|do not|dont|not anymore|anymore|don't want|do not want|no need)\b/;
  const reminderLanguage = /\b(?:remind(?:er|ers|ing)?|nudg(?:e|es|ing)|notification(?:s)?)\b/;
  return (
    /\b(?:stop|cancel|disable|turn off|no more|never|quit|don't|do not|dont|not anymore|anymore)\b.{0,70}\b(?:remind(?:er|ers|ing)?|nudg(?:e|es|ing))\b/.test(normalized) ||
    /\b(?:remind(?:er|ers|ing)?|nudg(?:e|s|ing))\b.{0,70}\b(?:stop|cancel|disable|turn off|no more|never|don't|do not|dont|not anymore|anymore)\b/.test(normalized) ||
    /\bno\s+(?:more\s+)?reminders?\b/.test(normalized) ||
    (stopLanguage.test(normalized) && reminderLanguage.test(normalized)) ||
    /\bno\b.{0,50}\b(?:remind(?:er|ers|ing)?|nudg(?:e|es|ing))\b.{0,50}\b(?:again|anymore|ever|anything|nothing)\b/.test(normalized)
  );
}

/** Study prompts are not a supported scheduled reminder category. */
export function isStudyReminderContent(text: string): boolean {
  return /\b(?:study|studying|revision|revise|revising|quiz|quizzes|drill|drills|practice questions?|exam prep(?:aration)?|course(?:work)?|lecture|notes|homework|assignment|classwork|schoolwork|semester)\b/i.test(String(text || ''));
}
