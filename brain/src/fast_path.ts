// Zero-LLM local fast-path matcher for unambiguous device, clock, and timer
// voice commands. Anything conversational or ambiguous returns undefined and
// goes straight to OpenCode.

export type FastPathCommand =
  | { kind: "time" }
  | { kind: "date" }
  | { kind: "volume_delta"; delta: number }
  | { kind: "volume_set"; level: number }
  | { kind: "timers" }
  | { kind: "sleep" }
  | { kind: "wake" }
  | { kind: "stop" };

export function matchFastPath(transcript: string): FastPathCommand | undefined {
  const normalized = transcript
    .trim()
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/\s+/g, " ")
    .replace(/[.!?,]+$/g, "")
    .trim();
  if (normalized === "" || normalized.length > 80) return undefined;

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
  return undefined;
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
