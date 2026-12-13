// Spoken choice matching: tokenise, drop filler words, and accept ordinals.
import type { Choice } from "./stories.ts";

export function normalizeSpeechTokens(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

const STOP_TOKENS = new Set(["the", "a", "an", "to", "and", "or", "of", "in", "on", "at", "for", "with"]);

export function filterStopTokens(tokens: readonly string[]): string[] {
  return tokens.filter((token) => !STOP_TOKENS.has(token));
}

const ORDINALS: Record<string, number> = {
  first: 0, "1st": 0, one: 0, "1": 0,
  second: 1, "2nd": 1, two: 1, "2": 1,
  third: 2, "3rd": 2, three: 2, "3": 2,
};

/** Match spoken text to one of at most three labels without an LLM. */
export function matchChoice(spoken: string, choices: readonly Choice[]): { index: number; matched: boolean } {
  if (choices.length === 0) return { index: 0, matched: false };
  const tokens = normalizeSpeechTokens(spoken);
  if (tokens.length === 0) return { index: 0, matched: false };

  let bestIdx = -1;
  let bestScore = 0;
  let secondScore = 0;
  const spokenJoined = tokens.join(" ");
  for (let i = 0; i < choices.length; i++) {
    const choice = choices[i];
    if (choice === undefined) continue;
    let choiceTokens = filterStopTokens(normalizeSpeechTokens(choice.label));
    if (choiceTokens.length === 0) choiceTokens = normalizeSpeechTokens(choice.label);
    if (choiceTokens.length === 0) continue;
    let hits = 0;
    for (const token of choiceTokens) if (tokens.includes(token)) hits++;
    if (hits === 0) continue;
    let score = hits / choiceTokens.length;
    if (spokenJoined.includes(choiceTokens.join(" "))) score += 0.5;
    if (score > bestScore) {
      secondScore = bestScore;
      bestScore = score;
      bestIdx = i;
    } else if (score > secondScore) {
      secondScore = score;
    }
  }
  if (bestIdx >= 0 && bestScore >= 0.5 && bestScore > secondScore) {
    return { index: bestIdx, matched: true };
  }

  for (const token of tokens) {
    const ordinal = token === "last" ? choices.length - 1 : ORDINALS[token];
    if (ordinal !== undefined) {
      return ordinal >= 0 && ordinal < choices.length ? { index: ordinal, matched: true } : { index: 0, matched: false };
    }
  }
  return { index: 0, matched: false };
}
