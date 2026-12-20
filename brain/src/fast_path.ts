// Zero-LLM local fast-path matcher for unambiguous device, clock, timer, and
// intercom voice commands. Anything conversational or ambiguous returns
// undefined and goes straight to OpenCode.

export const INTERCOM_MAX_MESSAGE = 240;

export const INTERCOM_SKIP_TARGETS = new Set([
  "me",
  "us",
  "him",
  "her",
  "them",
  "you",
  "yourself",
  "myself",
  "someone",
  "somebody",
  "anyone",
  "anybody",
  "nobody",
  "a",
  "an",
  "the",
  "about",
  "my",
  "our",
  "your",
  "this",
  "that",
  "it",
  "what",
  "why",
  "how",
  "when",
  "where",
  "who",
  "if",
  "whether",
]);

export type FastPathCommand =
  | { kind: "time" }
  | { kind: "date" }
  | { kind: "volume_delta"; delta: number }
  | { kind: "volume_set"; level: number }
  | { kind: "timers" }
  | { kind: "sleep" }
  | { kind: "wake" }
  | { kind: "stop" }
  | { kind: "intercom"; target: string; message: string };

export interface FastPathOptions {
  /** Known companion IDs, display names, and owner names for multi-word/Unicode intercom prefix matching. */
  intercomTargets?: readonly string[];
}

function matchIntercom(raw: string, knownTargets?: readonly string[]): FastPathCommand | undefined {
  const cleaned = raw.normalize("NFC").trim().replace(/[’]/g, "'").replace(/\s+/g, " ");
  if (cleaned === "" || cleaned.length > INTERCOM_MAX_MESSAGE + 128) return undefined;

  const broadcast =
    /^(?:(?:tell|intercom|page)\s+(?:everyone|everybody|all\s+rooms)|announce\s+(?:to\s+)?(?:everyone|everybody|all\s+rooms))(?:\s*[,:]\s*|\s+(?:that\s+)?)(.+)$/i.exec(
      cleaned,
    );
  if (broadcast !== null) {
    const message = (broadcast[1] ?? "").trim();
    if (message.length >= 1 && message.length <= INTERCOM_MAX_MESSAGE) {
      return { kind: "intercom", target: "all", message };
    }
    return undefined;
  }

  const prefix = /^(?:tell|intercom|page)\s+(.+)$/i.exec(cleaned);
  if (prefix === null) return undefined;
  const rest = prefix[1] ?? "";

  if (knownTargets !== undefined && knownTargets.length > 0) {
    const restLower = rest.toLowerCase();
    const candidates = [...new Set(knownTargets.map((t) => t.normalize("NFC").trim().replace(/\s+/g, " ")).filter((t) => t !== ""))]
      .filter((t) => !INTERCOM_SKIP_TARGETS.has(t.toLowerCase()))
      .sort((a, b) => b.length - a.length);
    for (const candidate of candidates) {
      const candLower = candidate.toLowerCase();
      if (!restLower.startsWith(candLower)) continue;
      const tail = rest.slice(candidate.length);
      const sep = /^(?:\s*[,:]\s*|\s+(?:that\s+)?)(.+)$/i.exec(tail);
      if (sep === null) continue;
      const message = (sep[1] ?? "").trim();
      if (message.length >= 1 && message.length <= INTERCOM_MAX_MESSAGE) {
        return { kind: "intercom", target: candLower, message };
      }
      return undefined;
    }
  }

  const targeted = /^([\p{L}\p{M}][\p{L}\p{M}\p{N}_-]{0,31})(?:\s*[,:]\s*|\s+(?:that\s+)?)(.+)$/iu.exec(rest);
  if (targeted !== null) {
    const target = (targeted[1] ?? "").toLowerCase();
    const message = (targeted[2] ?? "").trim();
    if (
      target !== "" &&
      !INTERCOM_SKIP_TARGETS.has(target) &&
      message.length >= 1 &&
      message.length <= INTERCOM_MAX_MESSAGE
    ) {
      return { kind: "intercom", target, message };
    }
  }
  return undefined;
}

export function matchFastPath(transcript: string, options?: FastPathOptions): FastPathCommand | undefined {
  const normalized = transcript
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/\s+/g, " ")
    .replace(/[.!?,]+$/g, "")
    .trim();
  if (normalized === "") return undefined;

  if (normalized.length <= 80) {
    if (/^(?:what(?:'s| is) the time|what time is it)(?: right now| please)?$/.test(normalized)) {
      return { kind: "time" };
    }
    if (/^(?:what(?:'s| is) (?:the date|today(?:'s date)?)|what day is it)(?: today| please)?$/.test(normalized)) {
      return { kind: "date" };
    }
    if (/^(?:volume up|turn (?:it |the volume )?up|louder)(?: please)?$/.test(normalized)) {
      return { kind: "volume_delta", delta: 10 };
    }
    if (/^(?:volume down|turn (?:it |the volume )?down|quieter|softer)(?: please)?$/.test(normalized)) {
      return { kind: "volume_delta", delta: -10 };
    }
    const volSet = /^(?:set )?(?:the )?volume(?: to)? (\d{1,3})\s*(?:percent|%)?(?: please)?$/.exec(normalized);
    if (volSet !== null) {
      const level = Number.parseInt(volSet[1]!, 10);
      if (Number.isInteger(level) && level >= 0 && level <= 100) {
        return { kind: "volume_set", level };
      }
    }
    if (/^(?:how (?:long|much time)(?: is)? left(?: on (?:the |my )?timers?)?|check (?:the |my )?timers?|any timers)$/.test(normalized)) {
      return { kind: "timers" };
    }
    if (/^(?:go to sleep|screen off|turn off the screen|dim the screen)(?: please)?$/.test(normalized)) {
      return { kind: "sleep" };
    }
    if (/^(?:wake up|screen on|turn on the screen)(?: please)?$/.test(normalized)) {
      return { kind: "wake" };
    }
    if (/^(?:stop|be quiet|shush)(?: please)?$/.test(normalized)) {
      return { kind: "stop" };
    }
  }

  return matchIntercom(transcript, options?.intercomTargets);
}

export function formatSpokenTime(nowMs: number): string {
  const d = new Date(nowMs);
  const rawHour = d.getHours();
  const hour12 = rawHour % 12 === 0 ? 12 : rawHour % 12;
  const minute = d.getMinutes();
  const meridiem = rawHour >= 12 ? "PM" : "AM";
  if (minute === 0) return `It's ${hour12} o'clock ${meridiem}.`;
  const minText = minute < 10 ? `oh ${minute}` : String(minute);
  return `It's ${hour12} ${minText} ${meridiem}.`;
}

export function formatSpokenDate(nowMs: number): string {
  const d = new Date(nowMs);
  const weekday = d.toLocaleDateString("en-US", { weekday: "long" });
  const month = d.toLocaleDateString("en-US", { month: "long" });
  return `Today is ${weekday}, ${month} ${d.getDate()}.`;
}
