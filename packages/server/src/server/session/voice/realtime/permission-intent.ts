export type PermissionAnswer = "allow" | "deny" | "unclear";

export const PERMISSION_ANSWER_MAX_WORDS = 12;

const ALLOW_PHRASES = [
  "yes",
  "yeah",
  "yea",
  "yep",
  "yup",
  "sure",
  "ok",
  "okay",
  "approve",
  "approved",
  "allow",
  "proceed",
  "absolutely",
  "definitely",
  "affirmative",
  "go ahead",
  "do it",
  "go for it",
  "sounds good",
  "please do",
];

const DENY_PHRASES = [
  "no",
  "nope",
  "not",
  "never",
  "deny",
  "denied",
  "reject",
  "cancel",
  "stop",
  "do not",
  "never mind",
  "nevermind",
];

/** Phrases that mean "no" even though they contain an allow phrase. Matched before the scan. */
const EXPLICIT_DENY_PHRASES = [
  "do not do it",
  "do not go ahead",
  "do not approve",
  "do not allow",
  "please do not",
  "not allowed",
];

/** Phrases that make the answer ambiguous whatever else it says. */
const UNCLEAR_PHRASES = [
  "maybe",
  "perhaps",
  "wait",
  "hold on",
  "hang on",
  "not sure",
  "do not know",
  "no problem",
  "no worries",
  "guess",
  "suppose",
  "think",
  "what",
  "whats",
  "why",
  "which",
  "how",
  "explain",
  "tell me",
  "first",
  "but",
  "only",
  "except",
  "unless",
  "instead",
  "however",
  "actually",
];

const NEGATION_CONTRACTION =
  /^(?:do|does|did|is|are|was|were|can|could|will|would|should|has|have)nt$/;

interface PhraseTable {
  byFirstToken: Map<string, string[][]>;
}

function buildTable(phrases: readonly string[]): PhraseTable {
  const byFirstToken = new Map<string, string[][]>();
  for (const phrase of phrases) {
    const tokens = phrase.split(" ");
    const list = byFirstToken.get(tokens[0]) ?? [];
    list.push(tokens);
    list.sort((a, b) => b.length - a.length);
    byFirstToken.set(tokens[0], list);
  }
  return { byFirstToken };
}

const ALLOW_TABLE = buildTable(ALLOW_PHRASES);
const DENY_TABLE = buildTable(DENY_PHRASES);
const EXPLICIT_DENY_TABLE = buildTable(EXPLICIT_DENY_PHRASES);
const UNCLEAR_TABLE = buildTable(UNCLEAR_PHRASES);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[‘’ʼ`]/g, "'")
    .replace(/'/g, "")
    .replace(/[^a-z0-9\s]+/g, " ")
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

/** Words after contraction handling: "don't" becomes the two tokens "do" "not". */
function expandNegations(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (const token of tokens) {
    if (token === "cant" || token === "cannot") {
      out.push("can", "not");
    } else if (token === "wont") {
      out.push("will", "not");
    } else if (NEGATION_CONTRACTION.test(token)) {
      out.push(token.slice(0, -2), "not");
    } else {
      out.push(token);
    }
  }
  return out;
}

function matchAt(table: PhraseTable, tokens: readonly string[], index: number): number {
  const candidates = table.byFirstToken.get(tokens[index]);
  if (!candidates) {
    return 0;
  }
  for (const phrase of candidates) {
    if (phrase.every((word, offset) => tokens[index + offset] === word)) {
      return phrase.length;
    }
  }
  return 0;
}

interface Hits {
  allow: boolean;
  deny: boolean;
  unclear: boolean;
}

function scan(tokens: readonly string[]): Hits {
  const hits: Hits = { allow: false, deny: false, unclear: false };
  let index = 0;
  while (index < tokens.length) {
    const explicit = matchAt(EXPLICIT_DENY_TABLE, tokens, index);
    if (explicit > 0) {
      hits.deny = true;
      index += explicit;
      continue;
    }
    const unclear = matchAt(UNCLEAR_TABLE, tokens, index);
    if (unclear > 0) {
      hits.unclear = true;
      index += unclear;
      continue;
    }
    const deny = matchAt(DENY_TABLE, tokens, index);
    if (deny > 0) {
      hits.deny = true;
      index += deny;
      continue;
    }
    const allow = matchAt(ALLOW_TABLE, tokens, index);
    if (allow > 0) {
      hits.allow = true;
      index += allow;
      continue;
    }
    index += 1;
  }
  return hits;
}

/**
 * Classifies a user's spoken answer to "should I approve X?". Anything that is not a short,
 * one-sided answer is "unclear": a wrong "allow" runs a command, so doubt never resolves to allow.
 */
export function classifyPermissionAnswer(text: string): PermissionAnswer {
  const tokens = expandNegations(tokenize(text));
  if (tokens.length === 0 || tokens.length > PERMISSION_ANSWER_MAX_WORDS) {
    return "unclear";
  }
  const hits = scan(tokens);
  if (hits.unclear) {
    return "unclear";
  }
  if (hits.allow && hits.deny) {
    return "unclear";
  }
  if (hits.deny) {
    return "deny";
  }
  if (hits.allow) {
    return "allow";
  }
  return "unclear";
}
