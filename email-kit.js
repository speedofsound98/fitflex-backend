// Shared pieces of FitFlex emails: the brand colours, calendar files (.ics) and
// "Add to Google Calendar" links. Used by server.js and studio-profile.js.

// The site's orange (frontend src/index.css, brand-600 / brand-50): readable white-on-accent
// for buttons, and a soft tint for the details box.
const BRAND = { accent: '#d55f1f', soft: '#fdf3ec', danger: '#dc2626', dangerSoft: '#fef2f2' };

// Subjects are plain text (Resend sends them as a JSON string): one line, never HTML-escaped.
const oneLine = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim();

// ---- .ics (RFC 5545) ----

// TEXT values: backslash, semicolon and comma are escaped and line breaks become \n, so a
// class name or address can never end the line and add its own properties.
const icsText = (s) => String(s ?? '')
  .replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r\n|\r|\n/g, '\\n');

const icsDate = (d) => new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

// Lines are at most 75 octets; longer ones continue on the next line after a space.
function fold(line) {
  const parts = [];
  let cur = '', bytes = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > (parts.length ? 74 : 75)) { parts.push(cur); cur = ''; bytes = 0; }
    cur += ch; bytes += b;
  }
  parts.push(cur);
  return parts.join('\r\n ');
}

// One event to add to a calendar (METHOD:PUBLISH: a file to import, not an invitation that
// expects a reply). The same uid on a later file updates the event instead of duplicating it.
function buildICS({ uid, summary, start, end, location, description, url }) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//FitFlex//FitFlex//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${String(uid).replace(/[^\w.-]/g, '')}@fitflex.nadavhardof.com`,
    `DTSTAMP:${icsDate(new Date())}`,
    `DTSTART:${icsDate(start)}`,
    `DTEND:${icsDate(end)}`,
    `SUMMARY:${icsText(summary)}`,
    location ? `LOCATION:${icsText(location)}` : '',
    description ? `DESCRIPTION:${icsText(description)}` : '',
    url && /^https:\/\/[^\s]+$/.test(url) ? `URL:${url}` : '',
    'STATUS:CONFIRMED',
    'END:VEVENT',
    'END:VCALENDAR',
  ].filter(Boolean).map(fold).join('\r\n') + '\r\n';
}

// The same event as a Google Calendar link: Gmail (and phones) handle a link better than an
// attachment.
function googleCalendarUrl({ summary, start, end, location, description }) {
  const p = new URLSearchParams({ action: 'TEMPLATE', text: summary, dates: `${icsDate(start)}/${icsDate(end)}` });
  if (location) p.set('location', location);
  if (description) p.set('details', description);
  return `https://calendar.google.com/calendar/render?${p}`;
}

// The calendar part of an email: the button (HTML) and the attachment for sendEmail.
function calendarParts(event, { lang = 'en', esc, filename = 'fitflex.ics' }) {
  const he = lang === 'he';
  const button = `
      <p style="margin:16px 0">
        <a href="${esc(googleCalendarUrl(event))}" style="display:inline-block;background:${BRAND.accent};color:#fff;padding:10px 20px;border-radius:999px;text-decoration:none;font-weight:600">${he ? 'הוספה ליומן Google' : 'Add to Google Calendar'}</a>
      </p>
      <p style="color:#888;font-size:13px">${he
        ? 'לאפל, Outlook ויומנים אחרים: פתחו את הקובץ המצורף (<span dir="ltr">.ics</span>).'
        : 'For Apple Calendar, Outlook and others: open the attached .ics file.'}</p>`;
  return { button, ics: { content: buildICS(event), filename } };
}

// Emails captured instead of sent while Resend isn't configured in tests.
const outbox = [];

module.exports = { BRAND, oneLine, icsText, icsDate, buildICS, googleCalendarUrl, calendarParts, outbox };
