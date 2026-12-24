export const TIME_ZONE = "America/Los_Angeles";

export interface Schedule {
  weekday: number; // 0 = Sunday
  start: string; // "09:00", inclusive
  end: string; // "12:00", exclusive
}

const fmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE, hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

function localParts(ms: number) {
  const p: Record<string, number> = {};
  for (const { type, value } of fmt.formatToParts(ms)) if (type !== "literal") p[type] = Number(value);
  return p as { year: number; month: number; day: number; hour: number; minute: number; second: number };
}

/** Is this moment inside the weekly window, on the door's local clock? */
export function inSchedule(s: Schedule, ms: number): boolean {
  const p = localParts(ms);
  const weekday = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
  const hhmm = `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
  return weekday === s.weekday && hhmm >= s.start && hhmm < s.end;
}

/** The next local midnight after this moment, as Unix ms. */
export function endOfLocalDay(ms: number): number {
  const p = localParts(ms);
  const target = Date.UTC(p.year, p.month - 1, p.day + 1);
  // Find the instant whose local clock reads `target`. The second pass corrects
  // for an offset change between now and midnight.
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const g = localParts(guess);
    guess += target - Date.UTC(g.year, g.month - 1, g.day, g.hour, g.minute, g.second);
  }
  return guess;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function parseSchedule(v: unknown): Schedule | null {
  if (typeof v !== "object" || v === null) return null;
  const { weekday, start, end } = v as Record<string, unknown>;
  if (!Number.isInteger(weekday) || (weekday as number) < 0 || (weekday as number) > 6) return null;
  if (typeof start !== "string" || typeof end !== "string") return null;
  if (!HHMM.test(start) || !HHMM.test(end) || start >= end) return null;
  return { weekday: weekday as number, start, end };
}
