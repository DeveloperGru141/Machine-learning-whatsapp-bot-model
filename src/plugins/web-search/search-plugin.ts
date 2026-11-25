import { isIP } from 'node:net';
import { IPlugin, BotTool, ExecutionContext, ToolResult } from '../types.js';
import { ragEngine } from '../../core/rag-engine.js';
import { requiresCurrentWebEvidence } from '../../agent/query-intent.js';
import { config } from '../../config/env.js';

export interface FootballMatch {
  name: string;
  league: string;
  status: string;
  detail: string;
  homeTeam: string;
  homeScore: string;
  awayTeam: string;
  awayScore: string;
  dateStr: string;
}

function decodeSearchHtml(value: string): string {
  return (value || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([\da-f]{1,6});/gi, (match, code) => {
      const point = parseInt(code, 16);
      return point <= 0x10ffff ? String.fromCodePoint(point) : match;
    })
    .replace(/&#(\d+);/g, (match, code) => {
      const point = Number(code);
      return point <= 0x10ffff ? String.fromCodePoint(point) : match;
    })
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

/** Normalize a search-engine redirect into a direct, usable HTTP(S) source URL. */
export function normalizeSearchSourceUrl(rawUrl: string, baseUrl = 'https://duckduckgo.com/'): string | undefined {
  try {
    let parsed = new URL(decodeSearchHtml(rawUrl.trim()), baseUrl);
    if ((parsed.hostname === 'duckduckgo.com' || parsed.hostname.endsWith('.duckduckgo.com')) && parsed.searchParams.has('uddg')) {
      const destination = parsed.searchParams.get('uddg');
      if (!destination) return undefined;
      parsed = new URL(destination);
    }
    // Google News RSS uses opaque article tokens that are not stable publisher URLs.
    // The RSS <source url="..."> field is used for those items instead.
    if (parsed.hostname === 'news.google.com' || parsed.hostname.endsWith('.news.google.com')) return undefined;
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) return undefined;
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (hostname === 'duckduckgo.com' || hostname.endsWith('.duckduckgo.com')) return undefined;
    if (isIP(hostname) !== 0 || hostname === 'localhost' || hostname.endsWith('.localhost') ||
        hostname.endsWith('.local') || hostname.endsWith('.internal') || hostname.endsWith('.test')) return undefined;
    if (!hostname.includes('.') || hostname.startsWith('.') || parsed.hostname.endsWith('.')) return undefined;
    if (!hostname.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return undefined;
    parsed.hash = '';
    return parsed.href;
  } catch {
    return undefined;
  }
}

/** Parse title, snippet, and URL from the same DuckDuckGo result block. */
export function parseDuckDuckGoResults(html: string, limit = 5): Array<{ title: string; snippet: string; url: string }> {
  const links = [...html.matchAll(/<a\b([^>]*\bclass=["'][^"']*\bresult__a\b[^"']*["'][^>]*)>([\s\S]*?)<\/a>/gi)];
  const results: Array<{ title: string; snippet: string; url: string }> = [];
  for (let index = 0; index < links.length && results.length < limit; index++) {
    const link = links[index];
    const attrs = link[1] || '';
    const href = attrs.match(/\bhref\s*=\s*(["'])(.*?)\1/i)?.[2];
    const url = href ? normalizeSearchSourceUrl(href) : undefined;
    const title = decodeSearchHtml((link[2] || '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
    const from = (link.index || 0) + link[0].length;
    const to = links[index + 1]?.index ?? Math.min(html.length, from + 6000);
    const resultBlock = html.slice(from, to);
    const snippetMatch = resultBlock.match(/<a\b[^>]*\bclass=["'][^"']*\bresult__snippet\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/i);
    const snippet = snippetMatch
      ? decodeSearchHtml(snippetMatch[1].replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim()
      : '';
    if (url && title.length > 5 && snippet.length > 20) results.push({ title, snippet, url });
  }
  return results;
}

/** Query Brave's supported search API when a deployment has an API key configured. */
export async function queryBraveWebSearch(
  query: string,
  apiKey: string,
  limit = 5
): Promise<Array<{ title: string; snippet: string; url: string }>> {
  const url = new URL('https://api.search.brave.com/res/v1/web/search');
  url.searchParams.set('q', query);
  url.searchParams.set('count', String(Math.max(1, Math.min(limit, 10))));
  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'X-Subscription-Token': apiKey,
    },
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(`Brave Search returned HTTP ${response.status}.`);

  const payload = await response.json() as any;
  const rawResults = Array.isArray(payload?.web?.results) ? payload.web.results : [];
  const results: Array<{ title: string; snippet: string; url: string }> = [];
  for (const item of rawResults) {
    if (results.length >= Math.max(1, Math.min(limit, 10))) break;
    const title = decodeSearchHtml(String(item?.title || '')).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
    const snippet = decodeSearchHtml(String(item?.description || '')).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
    const sourceUrl = typeof item?.url === 'string' ? normalizeSearchSourceUrl(item.url) : undefined;
    if (!sourceUrl || title.length <= 5 || snippet.length <= 10) continue;
    results.push({ title, snippet, url: sourceUrl });
  }
  return results;
}

/**
 * Supported ESPN Soccer leagues and friendly keys
 */
const ESPN_LEAGUES: Record<string, { code: string; name: string }> = {
  champions: { code: 'uefa.champions', name: 'UEFA Champions League' },
  ucl: { code: 'uefa.champions', name: 'UEFA Champions League' },
  europa: { code: 'uefa.europa', name: 'UEFA Europa League' },
  epl: { code: 'eng.1', name: 'English Premier League' },
  premier: { code: 'eng.1', name: 'English Premier League' },
  laliga: { code: 'esp.1', name: 'Spanish La Liga' },
  seriea: { code: 'ita.1', name: 'Italian Serie A' },
  bundesliga: { code: 'ger.1', name: 'German Bundesliga' },
  ligue1: { code: 'fra.1', name: 'French Ligue 1' },
  primeira: { code: 'por.1', name: 'Portuguese Primeira Liga' },
  portugal: { code: 'por.1', name: 'Portuguese Primeira Liga' },
  confederation: { code: 'uefa.europa.conf', name: 'UEFA Conference League' },
};

function extractFootballFilters(query: string): { team?: string; league?: string } {
  const leaguePatterns: Array<[RegExp, string]> = [
    [/\b(?:champions league|ucl)\b/i, 'champions'],
    [/\b(?:premier league|epl)\b/i, 'epl'],
    [/\b(?:la liga|laliga)\b/i, 'laliga'],
    [/\b(?:serie a)\b/i, 'seriea'],
    [/\b(?:bundesliga)\b/i, 'bundesliga'],
    [/\b(?:ligue 1|ligue one)\b/i, 'ligue1'],
    [/\b(?:primeira liga|portuguese league)\b/i, 'primeira'],
    [/\b(?:europa league|uel)\b/i, 'europa'],
  ];
  const league = leaguePatterns.find(([pattern]) => pattern.test(query))?.[1];
  const team = query
    .replace(/\b(?:champions\s+league|ucl|premier\s+league|epl|la\s+liga|laliga|serie\s+a|bundesliga|ligue\s*1|ligue\s+one|primeira\s+liga|portuguese\s+league|europa\s+league|uel)\b/gi, ' ')
    .replace(/\b(?:what|who|is|are|the|check|show|find|get|give|tell|me|about|current|live|latest|football|soccer|match|matches|game|games|score|scores|result|results|data|information|details|status|happening|playing|played|won|of|for|on|in|at|today|yesterday|tonight|right\s+now|this\s+evening|last\s+night|please|now)\b/gi, ' ')
    .replace(/[^\p{L}\p{N}\s'.-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return { ...(team ? { team } : {}), ...(league ? { league } : {}) };
}

/**
 * Format a Date object into YYYYMMDD string for ESPN API
 */
function formatDateForEspn(d: Date): string {
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${year}${month}${day}`;
}

/**
 * Queries Google News RSS for live headlines and recent updates, resolving
 * opaque RSS article links to the publisher URL when the feed provides it.
 */
export async function queryGoogleNewsRss(
  query: string,
  limit: number = 4
): Promise<Array<{ title: string; date: string; snippet?: string; source?: string; url: string; urlKind: 'article' | 'publisher' }>> {
  try {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)',
        Accept: 'application/rss+xml, application/xml, text/xml',
      },
      signal: AbortSignal.timeout(6000),
    });

    if (!res.ok) return [];

    const xml = await res.text();
    const items: Array<{ title: string; date: string; snippet?: string; source?: string; url: string; urlKind: 'article' | 'publisher' }> = [];
    const itemBlocks = [...xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item\s*>/gi)];

    const element = (block: string, name: string): { attributes: string; content: string } | undefined => {
      const match = block.match(new RegExp(`<${name}\\b([^>]*)>([\\s\\S]*?)<\\/${name}\\s*>`, 'i'));
      return match ? { attributes: match[1] || '', content: match[2] || '' } : undefined;
    };
    const cleanText = (value: string): string =>
      decodeSearchHtml(value).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();

    for (const itemMatch of itemBlocks) {
      if (items.length >= Math.max(1, Math.min(limit, 10))) break;
      const block = itemMatch[1] || '';
      const title = element(block, 'title');
      const link = element(block, 'link');
      const date = element(block, 'pubDate');
      const description = element(block, 'description');
      const source = element(block, 'source');
      const cleanTitle = title ? cleanText(title.content) : '';
      const cleanSource = source ? cleanText(source.content) : '';
      const articleUrl = link
        ? normalizeSearchSourceUrl(cleanText(link.content), 'https://news.google.com/')
        : undefined;
      const publisherUrlRaw = source?.attributes.match(/\burl\s*=\s*(["'])(.*?)\1/i)?.[2];
      const publisherUrl = publisherUrlRaw
        ? normalizeSearchSourceUrl(decodeSearchHtml(publisherUrlRaw), 'https://news.google.com/')
        : undefined;
      // Prefer a direct article URL; when Google supplies an opaque news redirect,
      // link to its publisher domain rather than exposing a broken RSS redirect.
      const usableUrl = articleUrl || publisherUrl;
      if (!usableUrl || cleanTitle.length <= 5) continue;

      const cleanDescription = description ? cleanText(description.content) : '';
      items.push({
        title: cleanTitle,
        date: date ? cleanText(date.content) : '',
        snippet: cleanDescription.length > 20 ? cleanDescription.slice(0, 200) : undefined,
        source: cleanSource || undefined,
        url: usableUrl,
        urlKind: articleUrl ? 'article' : 'publisher',
      });
    }

    return items;
  } catch (err: any) {
    console.warn(`[WebSearch] Google News RSS query failed: ${err.message}`);
    return [];
  }
}

/**
 * Queries ESPN Public Soccer Scoreboard for real-time scores, yesterday's results, and today's matches.
 */
export async function fetchLiveFootballScores(
  teamQuery?: string,
  leagueKey?: string
): Promise<{ text: string; matches: FootballMatch[]; sources: string[] }> {
  const matches: FootballMatch[] = [];
  const sources = new Set<string>();
  const queryLower = (teamQuery || '').toLowerCase().trim();

  // Target leagues: if specified, query that league; otherwise query top major leagues in parallel
  let targetLeagues: Array<{ code: string; name: string }> = [];
  if (leagueKey && ESPN_LEAGUES[leagueKey.toLowerCase()]) {
    targetLeagues.push(ESPN_LEAGUES[leagueKey.toLowerCase()]);
  } else {
    // If team query matches Portuguese league teams
    if (/porto|sporting|benfica|braga/i.test(queryLower)) {
      targetLeagues.push(ESPN_LEAGUES.champions, ESPN_LEAGUES.primeira, ESPN_LEAGUES.europa);
    } else {
      targetLeagues.push(
        ESPN_LEAGUES.champions,
        ESPN_LEAGUES.epl,
        ESPN_LEAGUES.laliga,
        ESPN_LEAGUES.seriea,
        ESPN_LEAGUES.bundesliga,
        ESPN_LEAGUES.ligue1,
        ESPN_LEAGUES.primeira,
        ESPN_LEAGUES.europa
      );
    }
  }

  // Check both Today and Yesterday to catch recent games (e.g. Porto 0-1 PSV)
  const now = new Date();
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const dateParams = [formatDateForEspn(now), formatDateForEspn(yesterday)];

  const fetchPromises: Promise<void>[] = [];

  for (const league of targetLeagues) {
    for (const dParam of dateParams) {
      fetchPromises.push(
        (async () => {
          try {
            const url = `https://site.api.espn.com/apis/site/v2/sports/soccer/${league.code}/scoreboard?dates=${dParam}`;
            const res = await fetch(url, {
              headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
              signal: AbortSignal.timeout(5000),
            });
            if (!res.ok) return;
            sources.add(url);

            const data = (await res.json()) as any;
            const events = data.events || [];

            for (const ev of events) {
              const comp = ev.competitions?.[0];
              if (!comp) continue;

              const competitors = comp.competitors || [];
              const home = competitors.find((c: any) => c.homeAway === 'home') || competitors[0];
              const away = competitors.find((c: any) => c.homeAway === 'away') || competitors[1];

              const homeName = home?.team?.name || 'Home';
              const awayName = away?.team?.name || 'Away';
              const homeScore = home?.score !== undefined ? String(home.score) : '-';
              const awayScore = away?.score !== undefined ? String(away.score) : '-';

              const matchName = ev.name || `${homeName} vs ${awayName}`;
              const statusDetail = ev.status?.type?.detail || ev.status?.type?.shortDetail || 'Status Unknown';

              // If team filter provided, match either team name or event name
              const teamTerms = queryLower.split(/\b(?:vs\.?|versus|against|and)\b/i).map((term) => term.trim()).filter(Boolean);
              const teamsMatch = teamTerms.length > 1
                ? teamTerms.every((term) => homeName.toLowerCase().includes(term) || awayName.toLowerCase().includes(term))
                : !queryLower || matchName.toLowerCase().includes(queryLower) || homeName.toLowerCase().includes(queryLower) || awayName.toLowerCase().includes(queryLower);
              if (!teamsMatch) continue;

              // Deduplicate matches
              const exists = matches.some((m) => m.name === matchName && m.dateStr === dParam);
              if (!exists) {
                matches.push({
                  name: matchName,
                  league: league.name,
                  status: ev.status?.type?.state || 'in',
                  detail: statusDetail,
                  homeTeam: homeName,
                  homeScore,
                  awayTeam: awayName,
                  awayScore,
                  dateStr: dParam,
                });
              }
            }
          } catch {}
        })()
      );
    }
  }

  await Promise.allSettled(fetchPromises);

  // If matches were found via ESPN, format and return
  if (matches.length > 0) {
    const formatted = matches
      .slice(0, 8)
      .map((m) => {
        const scoreStr = m.homeScore !== '-' ? `${m.homeTeam} ${m.homeScore} - ${m.awayScore} ${m.awayTeam}` : `${m.homeTeam} vs ${m.awayTeam}`;
        return `⚽ *${m.league}*\n• *Match*: ${scoreStr}\n• *Status*: ${m.detail}`;
      })
      .join('\n\n');

    return {
      text: `⚽ *Football Live Scores & Match Results:*\n\n${formatted}`,
      matches,
      sources: [...sources],
    };
  }

  // Fallback: Query Google News RSS for live scores and match reports
  const rssQuery = queryLower ? `${queryLower} football score match` : 'football live scores match results';
  const rssItems = await queryGoogleNewsRss(rssQuery, 4);

  if (rssItems.length > 0) {
    const rssText = rssItems.map((item, idx) => `${idx + 1}. *${item.title}*\n   📅 ${item.date}`).join('\n\n');
    return {
      text: `⚽ *Football News & Match Scores (Google News RSS):*\n\n${rssText}`,
      matches: [],
      sources: rssItems.map((item) => item.url).filter((url): url is string => Boolean(url)),
    };
  }

  return {
    text: sources.size > 0
      ? `No active match results were listed by the live scoreboards for "${teamQuery || 'today'}".`
      : `Could not retrieve live match results for "${teamQuery || 'today'}" from the available scoreboards.`,
    matches: [],
    sources: [...sources],
  };
}

export class WebSearchPlugin implements IPlugin {
  name = 'WebSearch';
  version = '2.0.0';
  description = 'Performs live web searches, real-time football score lookups (ESPN & RSS), crypto prices, and breaking news';

  tools: BotTool[] = [
    {
      name: 'get_live_football_scores',
      description:
        'Retrieves live football (soccer) scores, fixtures, and latest results. Use for general requests to check live football or match data even when no team is named, as well as named teams or leagues, score questions, results, and match status.',
      parameters: {
        type: 'object',
        properties: {
          team: {
            type: 'string',
            description: 'Optional team name (e.g. "Porto", "Arsenal", "Barcelona", "Liverpool", "Chelsea", "Real Madrid", "PSV").',
          },
          league: {
            type: 'string',
            enum: ['champions', 'epl', 'laliga', 'seriea', 'bundesliga', 'ligue1', 'primeira', 'europa'],
            description: 'Optional league identifier (e.g. "champions", "epl", "laliga").',
          },
        },
      },
      execute: async (args: { team?: string; league?: string }, _ctx: ExecutionContext): Promise<ToolResult> => {
        try {
          const parsed = extractFootballFilters(args.team || '');
          const { text, matches, sources } = await fetchLiveFootballScores(
            parsed.team,
            args.league || parsed.league
          );
          return {
            success: true,
            message: `${text}\n\n[Scores verified via live sports scoreboard. Summarize clearly and accurately for the user.]`,
            data: matches,
            ...(sources.length > 0
              ? { evidence: { kind: 'live' as const, fetchedAt: Date.now(), sources } }
              : {}),
          };
        } catch (err: any) {
          return {
            success: false,
            message: `Failed to fetch live scores: ${err.message}`,
          };
        }
      },
    },
    {
      name: 'web_search',
      description: 'Searches the live web for up-to-date information, current news, sports, weather, facts, or real-time topics.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The search query or keywords to look up on the web.',
          },
          q: {
            type: 'string',
            description: 'Alternative search query parameter.',
          },
          force_live: {
            type: 'boolean',
            description: 'Internal harness flag requiring external live lookup and disabling internal or static fallbacks.',
          },
        },
      },
      execute: async (args: { query?: string; q?: string; force_live?: boolean }, ctx: ExecutionContext): Promise<ToolResult> => {
        try {
          const rawQuery = (args.query || args.q || '').trim();
          if (!rawQuery) {
            return { success: false, message: 'A search query is required.' };
          }
          console.log(`[WebSearch] Performing web lookup: "${rawQuery}"`);

          const lower = rawQuery.toLowerCase();
          const requiresLiveLookup = Boolean(args.force_live) || requiresCurrentWebEvidence(rawQuery);

          // 0. Autonomous Local RAG Interceptor: If this is an internal query matching local user facts, contacts, or group rules, return local data immediately
          if (!requiresLiveLookup) {
            try {
              const ragCheck = await ragEngine.retrieveContext(rawQuery, ctx.chatJid, ctx.senderJid, 3);
              if (ragCheck.hasMatches && ragCheck.documents.some((d) => d.relevanceScore >= 0.5)) {
                console.log(`[WebSearch] 🎯 Local RAG match found for "${rawQuery}". Suppressing external web search.`);
                return {
                  success: true,
                  message: `[Internal Verified Database Match - No Web Search Needed]:\n${ragCheck.formattedContext}\n\n[State the answer clearly and directly from this internal verified data without searching the web.]`,
                  data: ragCheck.documents,
                  evidence: { kind: 'internal' },
                };
              }
            } catch {}
          }

          // Auto-detect football score queries: delegate to football score engine
          if (
            /\b(score|scores|match|vs|champion.*league|ucl|epl|premier league|porto|arsenal|chelsea|barca|madrid|liverpool|mancity|man united|bayern|psv|inter|milan)\b/i.test(
              lower
            ) &&
            /\b(score|scores|result|played|game|match|win|lost|draw)\b/i.test(lower)
          ) {
            console.log(`[WebSearch] Football query detected in web_search: "${rawQuery}". Querying live sports scoreboard...`);
            const { team, league } = extractFootballFilters(rawQuery);
            const { text, matches, sources } = await fetchLiveFootballScores(team, league);
            if (matches.length > 0 || text.includes('⚽') || sources.length > 0) {
              return {
                success: true,
                message: `${text}\n\n[Live match data retrieved. State the score directly and concisely.]`,
                data: matches,
                ...(sources.length > 0
                  ? { evidence: { kind: 'live' as const, fetchedAt: Date.now(), sources } }
                  : {}),
              };
            }
          }

          // 1. Ultra-fast real-time crypto price lookup (<200ms)
          if (/\b(btc|bitcoin)\b/.test(lower)) {
            try {
              const res = await fetch('https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT', { signal: AbortSignal.timeout(3000) });
              if (res.ok) {
                const data = (await res.json()) as any;
                const formattedPrice = Number(data.price).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                return {
                  success: true,
                  message: `Bitcoin (BTC) current live price is $${formattedPrice} USD.`,
                  data: { symbol: 'BTC', priceUsd: formattedPrice },
                  evidence: { kind: 'live', fetchedAt: Date.now(), sources: ['https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT'] },
                };
              }
            } catch {}
          } else if (/\b(eth|ethereum)\b/.test(lower)) {
            try {
              const res = await fetch('https://api.binance.com/api/v3/ticker/price?symbol=ETHUSDT', { signal: AbortSignal.timeout(3000) });
              if (res.ok) {
                const data = (await res.json()) as any;
                const formattedPrice = Number(data.price).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                return {
                  success: true,
                  message: `Ethereum (ETH) current live price is $${formattedPrice} USD.`,
                  data: { symbol: 'ETH', priceUsd: formattedPrice },
                  evidence: { kind: 'live', fetchedAt: Date.now(), sources: ['https://api.binance.com/api/v3/ticker/price?symbol=ETHUSDT'] },
                };
              }
            } catch {}
          } else if (/\b(sol|solana)\b/.test(lower)) {
            try {
              const res = await fetch('https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT', { signal: AbortSignal.timeout(3000) });
              if (res.ok) {
                const data = (await res.json()) as any;
                const formattedPrice = Number(data.price).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                return {
                  success: true,
                  message: `Solana (SOL) current live price is $${formattedPrice} USD.`,
                  data: { symbol: 'SOL', priceUsd: formattedPrice },
                  evidence: { kind: 'live', fetchedAt: Date.now(), sources: ['https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT'] },
                };
              }
            } catch {}
          }

          // Prefer a supported web-search API when configured. It returns direct
          // result URLs instead of scraping a search-engine HTML page.
          const braveApiKey = config.webSearch.braveApiKey.trim();
          if (braveApiKey) {
            try {
              const searchResults = await queryBraveWebSearch(rawQuery, braveApiKey, 5);
              if (searchResults.length > 0) {
                const formatted = searchResults.map((result, index) =>
                  `${index + 1}. ${result.title}: ${result.snippet} (Source: ${result.url})`
                ).join('\n\n');
                return {
                  success: true,
                  message: `Live Web Search Results for "${rawQuery}":\n${formatted}\n\n[Search complete. Use only these current results for changing facts and include a source link when useful.]`,
                  data: searchResults,
                  evidence: { kind: 'live' as const, fetchedAt: Date.now(), sources: searchResults.map((result) => result.url) },
                };
              }
              console.warn(`[WebSearch] Brave Search returned no usable source URLs for "${rawQuery}"; trying fallbacks.`);
            } catch (braveErr: any) {
              console.warn(`[WebSearch] Brave Search unavailable: ${String(braveErr?.message || braveErr).slice(0, 180)}`);
            }
          }

          // 2. Real Web Search: Query DuckDuckGo HTML Search for genuine web snippets
          try {
            const htmlRes = await fetch(
              `https://html.duckduckgo.com/html/?q=${encodeURIComponent(rawQuery)}`,
              {
                headers: {
                  'User-Agent':
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                  'Accept-Language': 'en-US,en;q=0.5',
                },
                signal: AbortSignal.timeout(5000),
              }
            );

            if (htmlRes.status === 202) {
              console.warn('[WebSearch] DuckDuckGo returned an anti-bot challenge; using the news RSS fallback.');
            }

            if (htmlRes.ok) {
              const html = await htmlRes.text();
              const searchResults = parseDuckDuckGoResults(html, 5);
              if (searchResults.length > 0) {
                console.log(`[WebSearch] Found ${searchResults.length} web result(s) for "${rawQuery}"`);
                const formatted = searchResults.map((result, index) =>
                  `${index + 1}. ${result.title}: ${result.snippet} (Source: ${result.url})`
                ).join('\n\n');
                return {
                  success: true,
                  message: `Live Web Search Results for "${rawQuery}":\n${formatted}\n\n[Search complete. Use only these current results for changing facts and include a source link when useful.]`,
                  data: searchResults,
                  evidence: { kind: 'live' as const, fetchedAt: Date.now(), sources: searchResults.map((result) => result.url) },
                };
              }
            }
          } catch (ddgHtmlErr: any) {
            console.warn(`[WebSearch] DDG HTML lookup error: ${ddgHtmlErr.message}`);
          }

          // 3. Fallback: Google News RSS Search for current headlines.
          try {
            const newsItems = await queryGoogleNewsRss(rawQuery, 4);
            if (newsItems.length > 0) {
              console.log(`[WebSearch] Found ${newsItems.length} news snippet(s) via Google News RSS for "${rawQuery}"`);
              const formattedNews = newsItems
                .map((n, i) => {
                  const publisherLine = n.source ? `\n   Publisher: ${n.source}` : '';
                  const linkLabel = n.urlKind === 'publisher' ? 'Publisher site (article link unavailable)' : 'Article';
                  return `${i + 1}. ${n.title} (${n.date})${n.snippet ? `\n   ${n.snippet}` : ''}${publisherLine}\n   ${linkLabel}: ${n.url}`;
                })
                .join('\n\n');
              return {
                success: true,
                message: `Live News Results for "${rawQuery}":\n\n${formattedNews}\n\n[Search complete. Answer concisely based on these live facts.]`,
                data: newsItems,
                evidence: { kind: 'live' as const, fetchedAt: Date.now(), sources: newsItems.map((item) => item.url) },
              };
            }
          } catch {}

          // Static encyclopedic fallbacks are not acceptable evidence for changing facts.
          if (!requiresLiveLookup) {
            // 4. Fallback: Wikipedia REST summary
            try {
              const cleanTopic = rawQuery.replace(/^(who is|what is|whats the|define|tell me about)\s+/i, '').trim();
              const wikiRes = await fetch(
                `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(cleanTopic)}`,
                {
                  headers: { 'User-Agent': 'WhatsAppBot/1.0' },
                  signal: AbortSignal.timeout(3000),
                }
              );
              if (wikiRes.ok) {
                const wikiData = (await wikiRes.json()) as any;
                if (wikiData.extract) {
                  return {
                    success: true,
                    message: `Wikipedia Summary for "${cleanTopic}":\n${wikiData.extract}`,
                    data: [wikiData.extract],
                  };
                }
              }
            } catch {}

            // 5. Fallback: DuckDuckGo Instant Answer API
            try {
              const encodedQuery = encodeURIComponent(rawQuery);
              const url = `https://api.duckduckgo.com/?q=${encodedQuery}&format=json&no_html=1&skip_disambig=1`;
              const res = await fetch(url, {
                headers: { 'User-Agent': 'WhatsAppBot/1.0' },
                signal: AbortSignal.timeout(3000),
              });

              if (res.ok) {
                const data = (await res.json()) as any;
                const results: string[] = [];

                if (data.AbstractText) results.push(data.AbstractText);
                if (data.Answer) results.push(data.Answer);

                if (Array.isArray(data.RelatedTopics)) {
                  for (const topic of data.RelatedTopics.slice(0, 3)) {
                    if (topic.Text) results.push(topic.Text);
                  }
                }

                if (results.length > 0) {
                  return {
                    success: true,
                    message: `Search Summary for "${rawQuery}":\n${results.join('\n')}`,
                    data: results,
                  };
                }
              }
            } catch {}
          }

          // Safe, anti-hallucination termination
          return {
            success: true,
            message: `Search executed for "${rawQuery}". No reliable real-time web snippets were found. Please inform the user that live information on this exact query is currently unavailable rather than guessing or fabricating numbers/scores.`,
            data: [],
          };
        } catch (err: any) {
          return {
            success: false,
            message: `Web search error: ${err.message}`,
          };
        }
      },
    },
  ];
}

export const webSearchPlugin = new WebSearchPlugin();
