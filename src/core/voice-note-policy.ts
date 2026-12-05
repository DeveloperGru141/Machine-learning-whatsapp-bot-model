export interface VoiceNoteReplyPlan {
  needsTypedQuestion: boolean;
  promptText: string;
  directReply?: string;
}

/** Use recognized speech as private input and reply directly without a transcript card. */
export function planVoiceNoteReply(caption: string, recognizedSpeech = ''): VoiceNoteReplyPlan {
  const text = (caption || '').trim() || (recognizedSpeech || '').trim();
  if (!text) {
    return {
      needsTypedQuestion: true,
      promptText: '[The user sent a voice note, but speech recognition could not recover its content. Do not guess what was said.]',
      directReply: 'I couldn’t make out that voice note clearly. Please resend it or type the question and I’ll help with it.',
    };
  }
  return {
    needsTypedQuestion: false,
    promptText: `[The user's voice note says: "${text}". Reply directly to the request. Do not send a separate transcript or announce that you transcribed it unless the user asks.]`,
  };
}

/** Recognize only when there is no readable caption; recognition failure stays recoverable. */
export async function prepareVoiceNoteReply(
  caption: string,
  recognizeSpeech: () => Promise<string | null>
): Promise<VoiceNoteReplyPlan> {
  if ((caption || '').trim()) return planVoiceNoteReply(caption);
  let recognizedSpeech = '';
  try {
    recognizedSpeech = (await recognizeSpeech()) || '';
  } catch {
    // The caller asks for a repeat instead of guessing what the audio contained.
  }
  return planVoiceNoteReply('', recognizedSpeech);
}
