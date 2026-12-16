/* Phone actions: KIE writes a link like [Text Sarah](sms:+256700000000?body=Hi) and it becomes a green button.
   Nothing happens until the user taps it, and the phone then shows its own call, message or map screen. */

const APPS = [
  ['📞', /^tel:/i], ['💬', /^sms:/i], ['✉️', /^mailto:[^?]*\?/i],
  ['🟢', /^https:\/\/(wa\.me|api\.whatsapp\.com)\//i],
  ['📍', /^https:\/\/(www\.google\.com\/maps|maps\.google\.com|maps\.app\.goo\.gl)\b/i],
  ['📅', /^https:\/\/(www\.google\.com\/calendar\/render|calendar\.google\.com\/calendar\/(render|r\/eventedit))\b/i],
  ['▶️', /^https:\/\/(www\.|m\.)?youtube\.com\/results\b/i],
  ['🎵', /^https:\/\/open\.spotify\.com\/search\b/i],
];
export const actionIcon = (href = '') => APPS.find(([, re]) => re.test(href))?.[0];

// The link may have (one level of) brackets inside it.
const LINK = /\[([^\]\n]+)\]\(((?:tel:|sms:|mailto:|https:\/\/)(?:[^()\n]|\([^()\n]*\))*)\)/gi;

const HALF = /\[[^\]\n]*\]\((tel:|sms:|mailto:|https:\/\/)[^)\n]*$/i; // a link still being written

/** Models sometimes leave spaces in links, which Markdown then doesn't treat as links. */
export const fixLinks = (text) => text.replace(LINK, (all, label, url) =>
  (actionIcon(url) ? `[${label}](${url.trim().replace(/\s+/g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/[<>"]/g, encodeURIComponent)})` : all))
  .replace(HALF, '');

/** The actions in an answer, and the answer without them (for voice mode). */
export function splitActions(text) {
  const actions = [];
  const rest = text.replace(LINK, (all, label, href) => {
    if (!actionIcon(href)) return label;
    actions.push({ label, href: fixLinks(all).slice(label.length + 3, -1) });
    return '';
  }).replace(/\[[^\]\n]*\]\([^)\n]*$/, '').replace(/[ \t]+\n/g, '\n').trim(); // also hide a link still being written
  return { actions, rest };
}

/** Android's Chrome can show the contact list to a web app; iPhones and PCs can't. */
export const canPick = () => !!navigator.contacts?.select;

/** KIE doesn't know the number: let the user pick a contact where the phone allows it. */
async function pickContact() {
  try {
    const [c] = await navigator.contacts.select(['name', 'tel']);
    if (c?.tel?.[0]) window.location.href = 'tel:' + c.tel[0].replace(/[^\d+*#]/g, '').replace(/#/g, '%23');
  } catch { /* closed the list */ }
}

export function ActionButton({ href, children, onUse }) {
  const pick = /^tel:(pick)?$/i.test(href);
  if (pick && !canPick()) return null;
  const own = /^(tel|sms|mailto):/i.test(href);
  // iPhones want "&body=", Androids "?body=": "?&body=" works on both.
  const to = href.replace(/^(sms:[^?&]*)[?&]+body=/i, '$1?&body=');
  return (
    <a className="action-btn" href={pick ? '#' : to} {...(own ? {} : { target: '_blank', rel: 'noreferrer' })}
      onClick={(e) => { if (pick) { e.preventDefault(); pickContact(); } onUse?.(); }}>
      <span aria-hidden="true">{actionIcon(href)}</span> {children}
    </a>
  );
}
