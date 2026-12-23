const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

/** An API time in the reader's own language and time zone. */
export const formatDate = (value: string): string =>
  dateFormat.format(new Date(value));
