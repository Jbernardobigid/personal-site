// api/_day.js: calendar days in São Paulo, as YYYY-MM-DD. The newsletter counts in whole
// days: one confirmation email per inbox a day, and the day somebody confirmed.

export const DAY_MS = 24 * 60 * 60 * 1000;

export const saoPauloDay = (time) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(time));

/** The moment that day starts, in ms. Brazil has had no daylight saving since 2019. */
export const startOfDay = (day) => Date.parse(`${day}T00:00:00-03:00`);
