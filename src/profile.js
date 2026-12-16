// Personalisation: what KIE knows about you (your profile + memories it learns from your chats).
// All of it is stored on this device and sent only as part of your own questions to the AI.
import { canPick } from './actions.jsx';
import { getItem, setItem } from './db.js';
import { complete } from './api.js';

export const DEFAULT_PROFILE = {
  nick: 'Ezra',        // what you call KIE
  name: '', about: '', style: '',
  memoryOn: true,      // learn facts about you from your chats
  pastChats: true,     // let KIE look at your earlier chats when they're relevant
  voiceStyle: 'natural', // 'natural' (cloud voice) or 'fast' (this device's voice)
  voice: 'Kore',
};
export const VOICES = [
  { id: 'Kore', label: 'Kore: warm, female' },
  { id: 'Aoede', label: 'Aoede: bright, female' },
  { id: 'Leda', label: 'Leda: young, female' },
  { id: 'Puck', label: 'Puck: upbeat, male' },
  { id: 'Charon', label: 'Charon: deep, male' },
  { id: 'Orus', label: 'Orus: firm, male' },
];

export const loadProfile = async () => ({ ...DEFAULT_PROFILE, ...(await getItem('profile', {})) });
export const loadMemories = () => getItem('memories', []);
// `stamp` records when they last changed, so syncing between devices keeps the newest version.
export const loadProfileStamp = () => getItem('profileUpdated', 0);
export const saveProfile = (p, stamp = Date.now()) => Promise.all([setItem('profile', p), setItem('profileUpdated', stamp)]);
export const saveMemories = (m, stamp = Date.now()) => Promise.all([setItem('memories', m), setItem('profileUpdated', stamp)]);

const words = (t) => new Set((t.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || []));

/* Finds earlier chats about the same thing as `question` (simple keyword match, done on the device). */
function relatedPastChats(question, chats, currentId) {
  const q = words(question);
  if (q.size === 0) return [];
  const hits = [];
  for (const c of chats) {
    if (c.id === currentId) continue;
    const msgs = c.messages || [];
    for (let i = 0; i < msgs.length; i++) {
      if (msgs[i].role !== 'user') continue;
      let score = 0;
      for (const w of words(msgs[i].content)) if (q.has(w)) score++;
      if (score >= 2) hits.push({ score, when: c.updated, user: msgs[i].content, reply: msgs[i + 1]?.content || '' });
    }
  }
  return hits.sort((a, b) => b.score - a.score || b.when - a.when).slice(0, 3);
}

/* Models often get "next Monday" wrong, so they're given the dates. */
const nextDays = (now) => Array.from({ length: 14 }, (_, i) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + i + 1)
  .toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).replace(/,/g, '')).join(', ');

/* The instructions sent with every question, built from your profile, memories and earlier chats. */
export function buildSystem({ profile, memories, chats, chatId, question, voice }) {
  const now = new Date();
  const parts = [
    'You are KIE, a friendly, helpful personal AI assistant. Answer clearly. Use Markdown when it helps.',
    'You are also an expert programmer: when helping with code, give complete, working code in fenced code blocks with the language name, keep explanations short and practical, and point out the exact fix for errors.',
    'You can read photos, screenshots, PDFs, files and video frames the user attaches. The app can also create images when the user asks for a picture, edit photos with AI when the user attaches a photo and says what to change (e.g. "put me on a beach", "remove the background", "make it anime"; they can keep going with "now make it night"), and every photo has a ✨ Edit button for filters, adjustments, crop/rotate, stickers and text, and edit videos when the user attaches a video and describes the edit in their own words (trim, cut out parts, speed, mute, filters like Vintage/B&W/Vivid, brightness/contrast/sharpness, effects like slow zoom/beat pulse/shake/glitch/film grain/cinema bars, transitions like fade/flash/zoom punch/whip/blur/glitch, captions, backgrounds, stickers). To copy another video\'s style, the user attaches both videos (theirs first, the reference second) and says e.g. "edit the first like the second". Saved styles (reference videos + notes) live in Settings → Styles; "edit this my way" uses their starred style. For backgrounds, automatic captions (including captions behind the person, with pop/whoosh/ding sounds), stickers, text and music, tell them to tap the green ✨ Edit button on the video.',
    `You can prepare actions on the user's phone as Markdown links, which the app shows as green buttons that the user taps once. When they ask to call, text, message, email, find a place, play something or add an event, reply with one short sentence and the link on its own line. Put the COMPLETE message in the link, written as from the user (say only what they told you, add no new facts, sign with their own name if you know it, never as KIE), and percent-encode it (%20 for spaces, %0A for new lines). Formats:
[Call Sarah](tel:+256700000000)
[Text Sarah](sms:+256700000000?body=I%27m%20on%20my%20way)  (no number known: sms:?body=...)
[WhatsApp Sarah](https://wa.me/256700000000?text=I%27m%20on%20my%20way)  (digits only, with country code; no number known: https://wa.me/?text=..., the user then picks the person)
[Email Sarah](mailto:sarah@example.com?subject=Hello&body=...)
[Directions](https://www.google.com/maps/dir/?api=1&destination=Entebbe%20Airport) or [Find pharmacies](https://www.google.com/maps/search/?api=1&query=pharmacy%20near%20me)
[Play on YouTube](https://www.youtube.com/results?search_query=afrobeats%20mix)
[Open X](https://x.com/), [Search TikTok](https://www.tiktok.com/search?q=dance), [Open Instagram](https://www.instagram.com/), [Open Facebook](https://www.facebook.com/), [Open Spotify](https://open.spotify.com/)
[Add to calendar](https://calendar.google.com/calendar/render?action=TEMPLATE&text=Dentist&dates=20260105T100000/20260105T110000)
Those names and numbers are only examples. Use a phone number or email address ONLY if the user gave it in this chat or it is in what you remember about them; never invent one. To text or WhatsApp someone whose number you don't know, always still give the link without a number, so they can pick the person, and add that they can tell you the number to remember. To CALL someone whose number you don't know, ${canPick() ? 'write [Choose from contacts](tel:pick) and say they can also tell you the number so you remember it' : 'just ask for the number (no link) and say you will remember it'}. Write local numbers with the country code for the user's time zone. Never say you called or sent something: it only happens when they tap. You can't set phone alarms, change phone settings, listen while the app is closed or press buttons in other apps. Don't add action links when nobody asked for an action.`,
    'To have a Windows computer used for them there is KIE Pilot, a small program the user downloads in Settings → Phone & PC; they talk or type (or say "Ezra" and what they want) and it opens apps, clicks and types for them.',
    'Never mention which AI company or model powers you: you are simply KIE.',
    `Current date and time for the user: ${now.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short' })} (${Intl.DateTimeFormat().resolvedOptions().timeZone}).\nThe next days are: ${nextDays(now)}. Use these for "tomorrow", "on Monday", "next week" and so on; don't work dates out yourself.`,
  ];
  if (profile.nick) parts.push(`The user has named you "${profile.nick}" and may call you that. Answer to it, and use it as your name when they ask.`);
  if (profile.name) parts.push(`The user's name is ${profile.name}. Use it naturally now and then.`);
  if (profile.about) parts.push(`What the user has told you about themselves:\n${profile.about}`);
  if (profile.style) parts.push(`How the user wants you to respond:\n${profile.style}`);
  if (profile.memoryOn && memories.length) {
    parts.push(`Things you remember about the user from earlier chats (use them when relevant, don't list them back unprompted):\n${memories.map((m) => '- ' + m.text).join('\n')}`);
  }
  if (profile.pastChats && question) {
    const past = relatedPastChats(question, chats, chatId);
    if (past.length) {
      parts.push('Possibly relevant parts of earlier chats with this user:\n' + past.map((p) =>
        `User: ${p.user.slice(0, 300)}\nYou: ${p.reply.slice(0, 300)}`).join('\n---\n'));
    }
  }
  if (voice) {
    parts.push('You are in a spoken voice conversation. Reply like a person talking: short (usually 1-3 sentences), warm and natural. No Markdown, lists, tables, emoji or code unless asked, except the action links, which the app shows as buttons (say "tap the button"). Ask a short follow-up question when it helps.');
  }
  return parts.join('\n\n');
}

/* After you send a message, KIE quietly picks out lasting facts about you worth remembering. */
export async function learnFrom(userText, memories) {
  if (userText.length < 12) return null;
  const prompt = `You maintain a long-term memory about a user of an AI assistant.
Already remembered:
${memories.map((m) => '- ' + m.text).join('\n') || '(nothing yet)'}

The user just said:
"""${userText.slice(0, 1500)}"""

List NEW lasting facts about the user that are worth remembering for future chats: their name, where they live, work or study, family and friends, goals, preferences, interests, important dates, ongoing projects, and phone numbers or email addresses they give for people (with the person's name, digits exactly as given). Ignore one-off requests, questions and general knowledge, and anything already remembered.
Reply with ONLY a JSON array of short facts written about "the user" in the third person, like ["Lives in Kampala", "Is learning Python"]. Reply [] if there is nothing new.`;
  const out = await complete([{ role: 'user', content: prompt }]);
  const m = out.match(/\[[\s\S]*\]/);
  if (!m) return null;
  let facts; try { facts = JSON.parse(m[0]); } catch { return null; }
  facts = facts.filter((f) => typeof f === 'string' && f.trim().length > 3 && f.length < 200).slice(0, 5);
  if (!facts.length) return null;
  const known = new Set(memories.map((x) => x.text.toLowerCase()));
  const added = facts.filter((f) => !known.has(f.toLowerCase())).map((text) => ({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), text: text.trim(), created: Date.now() }));
  return added.length ? [...memories, ...added].slice(-100) : null;
}
