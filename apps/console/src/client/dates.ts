const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

/** An API time in the reader's own language and time zone. */
export const formatDate = (value: string): string =>
  dateFormat.format(new Date(value));

const instantFormat = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
  fractionalSecondDigits: 3,
});

/** An event's time to the millisecond, for telling close events apart. Text that is no time stays as it is. */
export function formatInstant(value: string): string {
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? value : instantFormat.format(time);
}
