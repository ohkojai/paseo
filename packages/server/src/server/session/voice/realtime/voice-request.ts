/**
 * Wrapper for prompts the realtime model delegates to the coding agent. It reuses the cascaded
 * `<spoken-input>` envelope so stock clients strip it from the timeline
 * (packages/app/src/agent-stream/presentation.ts); only the instruction's second sentence differs.
 * The wrapper lives in the prompt text so it survives provider history rebuilds.
 */

const OPEN_TAG = "<spoken-input>";
const CLOSE_TAG = "</spoken-input>";
// The first sentence must stay "This message was spoken by the user." for the app's regex.
const REALTIME_INSTRUCTION =
  "This message was spoken by the user. Reply in normal text; do not use the speak tool.";
const INSTRUCTION_BLOCK = `<instruction>${REALTIME_INSTRUCTION}</instruction>`;

function caseInsensitive(name: string): string {
  return [...name]
    .map((char) => (/[a-z]/.test(char) ? `[${char}${char.toUpperCase()}]` : char))
    .join("");
}

// Spelled out because the escape prefix must stay case-sensitive.
const TAG_NAME = `(?:${caseInsensitive("spoken-input")}|${caseInsensitive("instruction")})`;
const TAG_START = new RegExp(`<(?=/?${TAG_NAME})`, "g");
const ESCAPED_ENTITY = new RegExp(`&(?:amp;)*lt;(?=/?${TAG_NAME})`, "g");

const REALTIME_ENVELOPE = new RegExp(
  `^${OPEN_TAG}\\n([\\s\\S]*)\\n${CLOSE_TAG}\\n${INSTRUCTION_BLOCK}\\s*$`,
);
// The cascaded envelope from `wrapSpokenInput` carries raw, unescaped text.
const CASCADED_ENVELOPE =
  /^\s*<spoken-input>\n?([\s\S]*?)\n?<\/spoken-input>(?:\s*<instruction>This message was spoken by the user\.[^<]*<\/instruction>)?\s*$/;
// COMPAT(voice-request-tag): dev builds only, remove after 2027-06-01
const LEGACY_VOICE_REQUEST = /^<voice-request>\n([\s\S]*)\n<\/voice-request>\s*$/;
const LEGACY_TAG_NAME = caseInsensitive("voice-request");
const LEGACY_ESCAPED_ENTITY = new RegExp(`&(?:amp;)*lt;(?=/?${LEGACY_TAG_NAME})`, "g");

export interface UnwrappedVoiceRequest {
  text: string;
  wasVoice: boolean;
}

/**
 * Only text that could form an envelope tag is escaped: `<` becomes `&lt;`, and an existing
 * `&lt;` (or `&amp;lt;`, ...) in the same position gains one `amp;` so unescaping stays unambiguous.
 * Ordinary code and prose pass unchanged.
 */
function escapeVoiceRequestText(text: string): string {
  return text
    .replace(ESCAPED_ENTITY, (match) => `&amp;${match.slice(1)}`)
    .replace(TAG_START, "&lt;");
}

function unescapeEntities(text: string, pattern: RegExp): string {
  return text.replace(pattern, (match) => (match === "&lt;" ? "<" : `&${match.slice(5)}`));
}

export function wrapVoiceRequest(text: string): string {
  return `${OPEN_TAG}\n${escapeVoiceRequestText(text)}\n${CLOSE_TAG}\n${INSTRUCTION_BLOCK}`;
}

/**
 * Both the realtime and the cascaded envelope report `wasVoice`. Only the realtime instruction
 * (`do not use the speak tool`) marks the realtime engine, and only its text is escaped.
 */
export function unwrapVoiceRequest(text: string): UnwrappedVoiceRequest {
  const realtime = REALTIME_ENVELOPE.exec(text);
  if (realtime) {
    return { text: unescapeEntities(realtime[1], ESCAPED_ENTITY), wasVoice: true };
  }
  const cascaded = CASCADED_ENVELOPE.exec(text);
  if (cascaded) {
    return { text: cascaded[1], wasVoice: true };
  }
  const legacy = LEGACY_VOICE_REQUEST.exec(text);
  if (legacy) {
    return { text: unescapeEntities(legacy[1], LEGACY_ESCAPED_ENTITY), wasVoice: true };
  }
  return { text, wasVoice: false };
}
