// Dates as `YYYY-MM-DD`: a calendar date, read and written in local time, so no time zone ever shifts it a day.

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The local midnight of a `YYYY-MM-DD` date; null for anything else (including dates that don't exist). */
export function parseDate(value: unknown): Date | null {
  const m = typeof value === "string" ? ISO.exec(value) : null;
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  // Not `new Date(y, ...)`, which takes the years 0 to 99 for 19xx: a browser reports a year being typed as 0002, 0020, 0202.
  const date = new Date(2000, 0, 1);
  date.setFullYear(y, mo - 1, d);
  return date.getFullYear() === y && date.getMonth() === mo - 1 && date.getDate() === d ? date : null;
}

/** A local date as `YYYY-MM-DD`. */
export function formatDate(date: Date): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** `date` moved into `min`..`max` (either may be missing). */
export function clampDate(date: Date, min: Date | null, max: Date | null): Date {
  if (min && date < min) return min;
  if (max && date > max) return max;
  return date;
}
