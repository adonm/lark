// Local Gradium Phonon TTS voice catalog.

import type { Voice } from "./types.ts";

export const DEFAULT_VOICE = "juniper";
export const STORY_VOICE = "sterling";

export const VOICE_CATALOG: readonly Voice[] = Object.freeze([
  Object.freeze({ id: DEFAULT_VOICE, name: "Juniper", lang: "en" }), // warm, cheerful, resonant
  Object.freeze({ id: STORY_VOICE, name: "Sterling", lang: "en" }), // warm, theatrical (stories)
  Object.freeze({ id: "imogen", name: "Imogen", lang: "en" }), // bubbly, friendly (British)
  Object.freeze({ id: "zoey", name: "Zoey", lang: "en" }), // playful, upbeat
  Object.freeze({ id: "pippa", name: "Pippa", lang: "en" }), // confident, upbeat (British)
  Object.freeze({ id: "toby", name: "Toby", lang: "en" }), // sparky, attentive (British)
  Object.freeze({ id: "marlowe", name: "Marlowe", lang: "en" }), // bubbly, warm young
  Object.freeze({ id: "hadley", name: "Hadley", lang: "en" }), // settled, genuinely kind
  Object.freeze({ id: "miles", name: "Miles", lang: "en" }), // resonant, dynamic range
  Object.freeze({ id: "everly", name: "Everly", lang: "en" }), // soft-edged, gentle, relaxed
]);

const VOICE_MAP: ReadonlyMap<string, Voice> = new Map(
  VOICE_CATALOG.map((voice) => [voice.id, voice]),
);

/** Returns the catalog entry for id, or undefined when unknown. */
export function voiceById(id: string): Voice | undefined {
  return VOICE_MAP.get(id);
}
