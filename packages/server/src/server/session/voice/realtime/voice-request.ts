/**
 * Marker wrapper for prompts the realtime model delegates to the coding agent. The wrapper lives in
 * the prompt text so it survives provider history rebuilds. It is distinct from the cascaded
 * `<spoken-input>` tag.
 */

const OPEN_TAG = "<voice-request>";
const CLOSE_TAG = "</voice-request>";

// Case-insensitive "voice-request", spelled out because the escape prefix must stay case-sensitive.
const TAG_NAME = "[vV][oO][iI][cC][eE]-[rR][eE][qQ][uU][eE][sS][tT]";
const TAG_START = new RegExp(`<(?=/?${TAG_NAME})`, "g");
const ESCAPED_ENTITY = new RegExp(`&(?:amp;)*lt;(?=/?${TAG_NAME})`, "g");
const WRAPPED = new RegExp(`^${OPEN_TAG}\\n([\\s\\S]*)\\n${CLOSE_TAG}\\s*$`);

export interface UnwrappedVoiceRequest {
  text: string;
  wasVoice: boolean;
}

/**
 * Only text that could form a `voice-request` tag is escaped: `<` becomes `&lt;`, and an existing
 * `&lt;` (or `&amp;lt;`, ...) in the same position gains one `amp;` so unescaping stays unambiguous.
 * Ordinary code and prose pass unchanged.
 */
function escapeVoiceRequestText(text: string): string {
  return text
    .replace(ESCAPED_ENTITY, (match) => `&amp;${match.slice(1)}`)
    .replace(TAG_START, "&lt;");
}

function unescapeVoiceRequestText(text: string): string {
  return text.replace(ESCAPED_ENTITY, (match) => (match === "&lt;" ? "<" : `&${match.slice(5)}`));
}

export function wrapVoiceRequest(text: string): string {
  return `${OPEN_TAG}\n${escapeVoiceRequestText(text)}\n${CLOSE_TAG}`;
}

export function unwrapVoiceRequest(text: string): UnwrappedVoiceRequest {
  const match = WRAPPED.exec(text);
  if (!match) {
    return { text, wasVoice: false };
  }
  return { text: unescapeVoiceRequestText(match[1]), wasVoice: true };
}
