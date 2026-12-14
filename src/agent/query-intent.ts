import { isIP } from 'node:net';

/** Shared intent and evidence rules for volatile facts and follow-up questions. */
export interface LiveEvidence {
  kind: 'live' | 'internal' | 'static';
  fetchedAt?: number;
  sources?: string[];
}

const CURRENT_MARKERS =
  /\b(?:today|yesterday|tonight|last night|right now|currently|current|latest|newest|new|most recent|this season|season to date|so far this season|current season|as of now|this year|this week|this month|live score|live scores|up to date|at present|nowadays|this quarter|this fiscal year|recently|breaking|exchange rate|stock quote|crypto price|weather|forecast)\b|\b(?:current|latest|real[- ]time)\s+(?:price|prices|score|scores|match result|game result|lineup|starting eleven|standings|table position|transfer fee|exchange rate|stock quote|crypto price|benchmark|leaderboard|model release|release)\b|\b(?:hoy|ayer|actualmente|actual|últim[oa]s?|esta temporada|este año|ahora mismo|últim[oa]s? datos|en vivo|aujourd'hui|actuellement|dernier(?:e|s|es)?|cette saison|cette année|maintenant|heute|aktuell|neueste|diese saison|dieses jahr|oggi|attualmente|último|atualmente|esta época|agora|сейчас|последн(?:ий|яя|ее)|текущ(?:ий|ая|ее))\b/i;

const CURRENT_VOLATILE_TOPIC =
  /\b(?:news|events?|updates?|developments?|announcements?|release notes?|releases?|versions?|models?|benchmarks?|leaderboards?|technology|tech|research|papers?|weather|temperature|forecast|scores?|results?|match(?:es)?|games?|goals?|points?|standings|lineups?|starting eleven|transfers?|elections?|president|prime minister|ceo|head coach|manager|exchange rate|stock|share price|market cap|bitcoin|btc|ethereum|eth|solana|crypto|price|availability|flight status|traffic|population|revenue|profit|cases|deaths|followers|subscribers|views|votes|schedules?|fixtures)\b/i;
const CURRENT_INFORMATION_REQUEST =
  /^(?:(?:hey|boss|please|omo)\b[,:]?\s*)?(?:(?:can|could|would)\s+you\s+)?(?:do you know|compare|search(?:\s+for)?|what|who|where|when|which|how|is|are|did|does|has|have|tell me|show(?:\s+me)?|list|check|find|pull(?:\s+up)?|get me|give me|look up|any|latest|most recent|current|up to date|breaking)\b/i;

const CURRENT_QUANTITY =
  /\b(?:how many|number of|total|current stats?|latest stats?)\b.{0,80}\b(?:goals?|points?|wins?|losses?|assists?|appearances?|scores?|matches|games|titles|records|followers|subscribers|employees|posts|views|votes|cases|deaths|population|revenue|profit|price|value)\b|\b(?:goals?|points?|assists?|appearances?)\s+(?:has|have|did)\s+[\w'-]+\s+(?:score|scored|make|made)\b|\b(?:how much is|price of|value of)\b.{0,60}\b(?:bitcoin|btc|ethereum|eth|solana|sol|stock|share|dollar|euro|naira|gold|oil)\b/i;

const CURRENT_ROLE_OR_VALUE =
  /\b(?:who is|who's|what is)\s+(?:the\s+)?(?:current\s+)?(?:president|prime minister|ceo|head coach|manager|leader|governor|mayor|richest person)\s+(?:of|in)\b|\b(?:price|exchange rate|stock price|market cap|weather|temperature)\s+(?:of|in|for)\b|\bwhere does\s+[\w'-]+\s+play\b|\bwhat (?:team|club) does\s+[\w'-]+\s+play for\b/i;

const NEGATED_WEB_LOOKUP =
  /\b(?:don't|do not|never|stop|quit|avoid|no more)\b.{0,80}\b(?:perform(?:ing)?|run(?:ning)?|do(?:ing)?|search(?:ing)?|look(?:ing)?\s+up|brows(?:e|ing))\b.{0,50}\b(?:web|internet|online)\b|\b(?:don't|do not|never|stop|quit|avoid|no more)\b.{0,80}\b(?:live\s+)?web\s+search\b/i;
const EXPLICIT_WEB_LOOKUP =
  /\b(?:search(?:\s+for)?|look\s+up|google|browse)\s+(?:(?:the\s+)?(?:live\s+)?(?:web|internet|online))\b|\b(?:search|look\s+up|google|browse)\b.{0,60}\b(?:on|from|across)\s+(?:the\s+)?(?:live\s+)?(?:web|internet|online)\b|\b(?:perform|run|do)\s+(?:a\s+)?(?:live\s+)?web\s+search\b/i;

const INTERNAL_SEARCH_REQUEST =
  /\b(?:search|find|look\s+up|lookup)\b.{0,60}\b(?:my\s+)?(?:contacts?|address book|chat history|conversation history|messages?|group history|saved facts|memory|files?|documents?)\b|\b(?:contacts?|address book|chat history|conversation history|messages?|group history|saved facts|memory|files?|documents?)\b.{0,60}\b(?:search|find|look\s+up|lookup)\b/i;

const SEND_DISPATCH_VERB = /\b(?:send|message|msg|text|dm|tell|deliver|ping|inform|notify|write|forward|relay|holla|reach|alert|greet)\b/i;
const SEND_GROUP_TARGET = /\b(?:to|in|into|through)\s+(?:the\s+)?(?:whatsapp\s+)?(?:[\p{L}\p{N}'’-]+\s+){0,3}group(?:s|\s+chat)?\b|\b(?:send|message|post|share)\s+(?:a\s+)?group\s+(?:message|post)\b/iu;

/** True only for a clear direct-message dispatch to a person or phone number. */
export function isDirectContactSendRequest(text: string): boolean {
  const input = (text || '').trim();
  if (!input || /\b(?:contact card|vcard|vcf|export contacts)\b/i.test(input)) return false;
  if (SEND_GROUP_TARGET.test(input)) return false;

  const explicitlyNamesContactSend = /\bcontact[ _-]*send\b/i.test(input);
  const hasPhoneNumber = /\+?\d[\d\s-]{7,}\d/.test(input);
  const namedRecipientCue =
    /\bto\s+(?!(?:me|us|it|this|that|these|those)\b)(?:him|her|them|someone|my friend|my boss|[\p{L}][\p{L}'’-]{1,})\b/iu.test(input) ||
    /\b(?:message|msg|text|dm|ping)\s+(?!me\b|us\b|it\b|this\b|that\b|these\b|those\b|what\b|why\b|how\b)([\p{L}][\p{L}'’-]{1,})/iu.test(input) ||
    /\b(?:send|message|msg|text|dm|tell|ping|notify|forward)\s+(?:(?:a|the)\s+)?(?:(?:message|text|dm)\s+)?(?!me\b|us\b|it\b|this\b|that\b|these\b|those\b|what\b|why\b|how\b)([\p{L}][\p{L}'’-]{1,})\s*(?:(?:a|the)\s+)?(?:message|text|dm|saying|that|this|to|:)/iu.test(input);

  return explicitlyNamesContactSend || (SEND_DISPATCH_VERB.test(input) && (hasPhoneNumber || namedRecipientCue));
}

export function requiresCurrentWebEvidence(text: string): boolean {
  const normalized = (text || '').trim();
  const explicitWebRequest = !NEGATED_WEB_LOOKUP.test(normalized) && EXPLICIT_WEB_LOOKUP.test(normalized);
  if (!explicitWebRequest && INTERNAL_SEARCH_REQUEST.test(normalized)) return false;
  return (
    (CURRENT_MARKERS.test(normalized) && CURRENT_INFORMATION_REQUEST.test(normalized) && CURRENT_VOLATILE_TOPIC.test(normalized)) ||
    CURRENT_QUANTITY.test(normalized) ||
    CURRENT_ROLE_OR_VALUE.test(normalized) ||
    explicitWebRequest
  );
}

/** True only when the user explicitly asks to search an external web source. */
export function isExplicitWebLookupRequest(text: string): boolean {
  const normalized = (text || '').trim();
  return !NEGATED_WEB_LOOKUP.test(normalized) && EXPLICIT_WEB_LOOKUP.test(normalized);
}

const CURRENT_FOLLOW_UP =
  /^(?:and\s+)?(?:what about|how about|what of|also|he|she|they|it|that|those|them|him|his|her|their|its|there|how many|did he|did she|did they|has he|has she|have they|what's his|what is his|same for)\b|\b(?:this one|that one|the other one)\b/i;
const SHORT_ACKNOWLEDGEMENT = /^(?:and\s+)?(?:yes|yeah|yep|no|nope|ok|okay|thanks|thank you|great|cool|fine|right|lol|haha|hello|hi|bye|what|who|why|how|where|when|which|also|then)\b/i;

/**
 * Short follow-ups inherit live-data intent from an earlier user question in this chat.
 * Keep the source turn so a search such as “and Ronaldo?” retains its subject and stat.
 */
export function getCurrentEvidenceContext(
  currentMessage: string,
  previousUserMessages: string[]
): { required: boolean; query: string } {
  const current = currentMessage.trim();
  if (requiresCurrentWebEvidence(current)) return { required: true, query: current };

  // Bare short chat replies (for example “Ode” or “Fuck off”) should not inherit
  // an old web lookup. Allow explicit one-name questions and “and Name” follow-ups.
  const shortEntityFollowUp = /^(?:and\s+[\p{L}\p{M}'’-]+(?:\s+[\p{L}\p{M}'’-]+)?|[\p{L}\p{M}'’-]+\?)\??$/iu.test(current);
  if (!CURRENT_FOLLOW_UP.test(current) && !(shortEntityFollowUp && !SHORT_ACKNOWLEDGEMENT.test(current))) {
    return { required: false, query: current };
  }
  const sourceTurn = [...previousUserMessages].reverse().find((message) => requiresCurrentWebEvidence(message));
  if (!sourceTurn) return { required: false, query: current };

  return {
    required: true,
    query: `${sourceTurn.trim().slice(0, 300)} Follow-up: ${current.slice(0, 180)}`,
  };
}

export function hasFreshLiveEvidence(evidence: LiveEvidence | undefined, now = Date.now()): boolean {
  if (!evidence || evidence.kind !== 'live') return false;
  if (typeof evidence.fetchedAt !== 'number' || !Number.isFinite(evidence.fetchedAt)) return false;
  const age = now - evidence.fetchedAt;
  if (age < 0 || age > 10 * 60 * 1000) return false;
  return Array.isArray(evidence.sources) && evidence.sources.some((source) => {
    try {
      const url = new URL(source);
      if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return false;
      const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
      if (!hostname.includes('.') || isIP(hostname) !== 0 ||
          hostname === 'localhost' || hostname.endsWith('.localhost') ||
          hostname.endsWith('.local') || hostname.endsWith('.internal') || hostname.endsWith('.test')) {
        return false;
      }
      // Search redirects are not evidence links. Search adapters must resolve these
      // to a publisher or official data source before marking a result as live.
      if (hostname === 'news.google.com' || hostname.endsWith('.news.google.com') ||
          hostname === 'duckduckgo.com' || hostname.endsWith('.duckduckgo.com')) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  });
}

export function isConversationRecallRequest(text: string): boolean {
  return /\b(?:what did (?:we|i|you) (?:talk about|discuss|agree|decide|say|ask)|what was (?:our|the) (?:plan|decision|agreement)|remind me what|do you remember|remember (?:what|when|where|which|that|the)|recall (?:our|the) earlier|earlier (?:i|we|you) (?:said|talked|discussed|asked)|last time (?:we|i|you)|from (?:our|the) earlier conversation|what did i tell you)\b/i.test(
    text || ''
  );
}
