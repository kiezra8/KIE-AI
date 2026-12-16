/* "Open TikTok", "search YouTube for Afrobeats", "Ezra, open X": understood on the device, without asking the AI,
   so the app opens at once. The phone shows the installed app for these addresses, or the website if it isn't installed. */

// name, what people say (or what speech recognition hears), home address, search address
const APPS = [
  ['YouTube', 'you ?tube', 'https://www.youtube.com/', 'https://www.youtube.com/results?search_query=', '▶️'],
  ['TikTok', 'tic?k? ?toc?k', 'https://www.tiktok.com/', 'https://www.tiktok.com/search?q=', '🎬'],
  ['X', 'x|ex|twitter|x twitter|twitter x', 'https://x.com/', 'https://x.com/search?q=', '𝕏'],
  ['Instagram', 'instagram|insta', 'https://www.instagram.com/', 'https://www.instagram.com/explore/search/keyword/?q=', '📸'],
  ['Facebook', 'facebook', 'https://www.facebook.com/', 'https://www.facebook.com/search/top?q=', '👥'],
  ['Spotify', 'spotify', 'https://open.spotify.com/', 'https://open.spotify.com/search/', '🎵'],
  ['Google Maps', '(?:google )?maps?', 'https://www.google.com/maps', 'https://www.google.com/maps/search/?api=1&query=', '📍'],
  ['Google', 'google', 'https://www.google.com/', 'https://www.google.com/search?q=', '🔎'],
  ['Gmail', 'g ?mail|my e?mails?', 'https://mail.google.com/', null, '✉️'],
  ['WhatsApp', "what'?s ?app", 'https://wa.me/', null, '🟢'],
  ['Telegram', 'telegram', 'https://t.me/', null, '💬'],
  ['Netflix', 'netflix', 'https://www.netflix.com/', 'https://www.netflix.com/search?q=', '🎞️'],
];
const bare = (u) => u.replace(/^https:\/\/(www\.|m\.)?/i, '').replace(/\/$/, '').toLowerCase();

/** The icon for a link that opens one of these apps or searches in it (other links to the same site stay ordinary links). */
export const appIcon = (href) => APPS.find(([, , home, search]) => bare(href) === bare(home) || (search && bare(href).startsWith(bare(search))))?.[4];

const any = `(${APPS.map((a) => a[1]).join('|')})`;
const OPEN = '(?:open|launch|start|go to|take me to)';
const PATTERNS = [
  [new RegExp(`^${OPEN} (?:up )?(?:the |my )?${any}(?: app)?$`, 'i'), 1, 0],
  [new RegExp(`^(?:${OPEN} )?(?:the |my )?${any}(?: app)?,? (?:and )?(?:then )?(?:search|look|find|play|show me)(?: for| up)? (.+)$`, 'i'), 1, 2],
  [new RegExp(`^search (?:on |in )?${any} for (.+)$`, 'i'), 1, 2],
  [new RegExp(`^(?:search|look|find|play|watch|show me)(?: for| up)? (.+?) (?:on|in) ${any}$`, 'i'), 2, 1],
];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** { label, href } when the words just ask to open or search one of these apps, else null (then the AI answers). */
export function openAppRequest(text, name = '') {
  let t = text.trim().replace(/[.!?…]+$/, '').replace(/\s+/g, ' ');
  t = t.replace(new RegExp(`^(?:(?:hey|hi|ok|okay)[, ]+)?(?:${['kie', name.trim()].filter(Boolean).map(esc).join('|')})[,.!: ]+`, 'i'), '');
  t = t.replace(/^(?:(?:please|can you|could you|will you|kindly|i want you to)[, ]+)+/i, '').replace(/(?:[, ]+(?:please|for me|now|on my phone))+$/i, '');
  for (const [re, app, what] of PATTERNS) {
    const m = re.exec(t); if (!m) continue;
    const a = APPS.find((x) => new RegExp(`^(?:${x[1]})$`, 'i').test(m[app]));
    if (!a || (what && (!a[3] || m[what].length > 120))) return null;
    const q = what && m[what].trim().replace(/^["“](.*)["”]$/, '$1');
    return q ? { label: `${a[0]}: ${q.replace(/[[\]]/g, '')}`, href: a[3] + encodeURIComponent(q).replace(/[()']/g, (c) => '%' + c.charCodeAt(0).toString(16)) } : { label: `Open ${a[0]}`, href: a[2] };
  }
  return null;
}
