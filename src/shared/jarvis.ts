import { speechVoices } from './speech';

export const jarvisSummaryMaxChars = 300;
export const jarvisMemoryTimeoutMs = 15_000;
export const jarvisTrustTimeoutMs = 15_000;
export const jarvisDefaultSilenceSeconds = 3;
export const jarvisMinSilenceSeconds = 2;
export const jarvisMaxSilenceSeconds = 10;
export const jarvisIncompleteGraceMs = 3_000;
export const jarvisWaitNoticeDelayMs = 3_000;
export const jarvisDefaultLocalVoice = 'local:em_alex';

export type JarvisCoreState = 'idle' | 'listening' | 'thinking' | 'speaking';
export type JarvisSpeechEngine = 'chrome' | 'local';
export type JarvisVoiceOutput = 'browser' | 'server';

export interface JarvisWindowState {
  active: boolean;
  activeWindowId: string | null;
}

export interface JarvisUsageToday {
  spentUsd: number;
  planUsd: number;
  runs: number;
  inputTokens: number;
  outputTokens: number;
  unpriced: boolean;
  usingPlan: boolean;
  date: string;
  timeZone: string;
}

export function isWebChannel(channel: string | null | undefined): boolean {
  return channel === 'web' || channel === 'web:jarvis' || channel === 'web:jarvis-fast';
}

export function isJarvisChannel(channel: string | null | undefined): boolean {
  return channel === 'web:jarvis' || channel === 'web:jarvis-fast';
}

export function isJarvisFastChannel(channel: string | null | undefined): boolean {
  return channel === 'web:jarvis-fast';
}

/**
 * Strips markdown formatting into clean spoken prose while keeping paragraphs intact.
 */
export function stripMarkdownForSpeech(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^[ \t]*(?:#{1,6}|>|[-*+]|\d+\.)[ \t]+/gm, '')
    .replace(/(\*\*|__|\*|_|~~)(.*?)\1/g, '$2')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * Extracts the first non-empty spoken paragraph from an assistant reply.
 */
export function extractFirstParagraph(markdown: string): string {
  const blocks = markdown
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((block) => stripMarkdownForSpeech(block).replace(/\n+/g, ' ').trim())
    .filter(Boolean);
  return blocks[0] ?? '';
}

/**
 * Ensures spoken summary text never exceeds maxChars (default 300),
 * breaking cleanly at sentence or word boundaries.
 */
export function truncateSpokenSummary(text: string, maxChars = jarvisSummaryMaxChars): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const slice = clean.slice(0, maxChars);
  const sentenceBreak = Math.max(
    slice.lastIndexOf('. '),
    slice.lastIndexOf('! '),
    slice.lastIndexOf('? '),
    slice.lastIndexOf('.\n'),
  );
  if (sentenceBreak >= Math.floor(maxChars * 0.45)) {
    return slice.slice(0, sentenceBreak + 1).trim();
  }
  const wordBreak = slice.lastIndexOf(' ');
  const base =
    wordBreak >= Math.floor(maxChars * 0.5)
      ? slice.slice(0, wordBreak).trim()
      : slice.slice(0, maxChars - 1).trim();
  return `${base.replace(/[,;:\s]+$/, '')}.`;
}

/**
 * Extracts the first complete sentence from a streaming reply so TTS can begin immediately.
 */
export function extractFirstReadySentence(streamText: string): string | null {
  const firstParagraph = extractFirstParagraph(streamText);
  if (!firstParagraph) return null;
  const match = /^(.{12,280}?[.!?])(?:\s|$)/.exec(firstParagraph);
  if (match) return match[1].trim();
  if (firstParagraph.length >= 160) {
    const comma = firstParagraph.lastIndexOf(',', 160);
    if (comma >= 50) return firstParagraph.slice(0, comma + 1).trim();
  }
  return null;
}

/**
 * Collapses consecutive repeated words (e.g. "hola hola hola" -> "hola")
 * and repeated adjacent 2-word phrases caused by dictation glitches.
 */
export function dedupeTranscriptWords(input: string): string {
  const tokens = input.trim().split(/\s+/).filter(Boolean);
  if (tokens.length <= 1) return tokens.join(' ');
  const norm = (word: string) =>
    word
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/^[¡¿.,;:!?()"'-]+|[¡¿.,;:!?()"'-]+$/g, '');
  const singlePass: string[] = [];
  for (const token of tokens) {
    const current = norm(token);
    const prev = singlePass.length ? norm(singlePass[singlePass.length - 1]!) : '';
    if (current && current === prev) continue;
    singlePass.push(token);
  }
  // Collapse immediate 2-word stutter loops ("por favor por favor" -> "por favor")
  const out: string[] = [];
  let i = 0;
  while (i < singlePass.length) {
    if (
      i + 3 < singlePass.length &&
      norm(singlePass[i]!) === norm(singlePass[i + 2]!) &&
      norm(singlePass[i + 1]!) === norm(singlePass[i + 3]!)
    ) {
      out.push(singlePass[i]!, singlePass[i + 1]!);
      i += 4;
      while (
        i + 1 < singlePass.length &&
        norm(singlePass[i]!) === norm(out[out.length - 2]!) &&
        norm(singlePass[i + 1]!) === norm(out[out.length - 1]!)
      ) {
        i += 2;
      }
      continue;
    }
    out.push(singlePass[i]!);
    i++;
  }
  return out.join(' ');
}

const holdCommandPattern =
  /(?:^|[\s,.;!?]+)(?:espera(?:\s+un\s+momento)?|un\s+momento)(?=[\s,.;!?]*$)/iu;
const sendCommandPattern =
  /(?:^|[\s,.;!?]+)(?:env[ií]alo(?:\s+ya)?|enviarlo(?:\s+ya)?)(?=[\s,.;!?]*$)/iu;

/**
 * Detects spoken control phrases ("espera", "un momento", "envíalo") and removes them from the message.
 */
export function parseVoiceCommands(text: string): {
  action: 'hold' | 'send' | null;
  cleaned: string;
} {
  const trimmed = text.trim();
  if (!trimmed) return { action: null, cleaned: '' };
  if (sendCommandPattern.test(trimmed)) {
    const cleaned = trimmed
      .replace(sendCommandPattern, '')
      .replace(/[\s,;:]+$/, '')
      .trim();
    return { action: 'send', cleaned };
  }
  if (holdCommandPattern.test(trimmed)) {
    const cleaned = trimmed
      .replace(holdCommandPattern, '')
      .replace(/[\s,;:]+$/, '')
      .trim();
    return { action: 'hold', cleaned };
  }
  return { action: null, cleaned: trimmed };
}

const trailingConnectors = new Set([
  'y',
  'e',
  'o',
  'u',
  'ni',
  'pero',
  'sino',
  'aunque',
  'porque',
  'que',
  'como',
  'cuando',
  'donde',
  'si',
  'para',
  'por',
  'con',
  'sin',
  'sobre',
  'entre',
  'hacia',
  'desde',
  'hasta',
  'de',
  'del',
  'a',
  'al',
  'en',
  'el',
  'la',
  'los',
  'las',
  'un',
  'una',
  'unos',
  'unas',
  'mi',
  'mis',
  'tu',
  'tus',
  'su',
  'sus',
  'este',
  'esta',
  'ese',
  'esa',
  'quiero',
  'necesito',
  'puedes',
  'dime',
  'busca',
  'manda',
  'envia',
  'abre',
]);

/**
 * Heuristic for Spanish utterances that sound mid-sentence so JARVIS waits a few extra seconds.
 */
export function isIncompleteSpanishUtterance(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/[.!?]$/.test(trimmed)) return false;
  if (/[,;:—-]$/.test(trimmed)) return true;
  const words = trimmed
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return false;
  const last = words[words.length - 1]!.replace(/[^a-z0-9]/g, '');
  if (trailingConnectors.has(last)) return true;
  return words.length === 1 && last.length <= 3;
}

const paymentConfirmPattern =
  /^(?:s[ií]|si|claro|adelante|apruebo|aprobar|confirmo|confirmar|dale|ok|okay|listo|hazlo|paga|pagar|procede|de acuerdo|autorizo)(?:[\s,.!]+(?:adelante|apruebo|confirmo|por favor|jarvis|ya|listo))*[\s,.!]*$/iu;

/**
 * Returns true if the spoken phrase is a bare confirmation while a Vault payment is open,
 * which must NOT be sent as a new chat message because that would close the payment prompt.
 */
export function isPaymentVoiceConfirmation(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  return paymentConfirmPattern.test(clean);
}

/**
 * Resolves the Whisper / speech base language code from a saved voice ID.
 * Always returns an explicit language code (defaults to 'es') so Whisper never guesses.
 */
export function languageCodeForVoice(voiceId: string | null | undefined): string {
  if (!voiceId) return 'es';
  const match = speechVoices.find((voice) => voice.id === voiceId);
  if (match && 'language' in match && typeof match.language === 'string') {
    return match.language.toLowerCase().split('-')[0] || 'es';
  }
  const raw = voiceId.includes(':') ? voiceId.split(':')[1] : voiceId;
  if (raw?.startsWith('ef_') || raw?.startsWith('em_')) return 'es';
  if (raw?.startsWith('pf_') || raw?.startsWith('pm_')) return 'pt';
  if (
    raw?.startsWith('af_') ||
    raw?.startsWith('am_') ||
    raw?.startsWith('bf_') ||
    raw?.startsWith('bm_')
  )
    return 'en';
  if (raw?.startsWith('ff_')) return 'fr';
  if (raw?.startsWith('if_') || raw?.startsWith('im_')) return 'it';
  if (raw?.startsWith('hf_') || raw?.startsWith('hm_')) return 'hi';
  return 'es';
}
