// Cloud backup & sync with Supabase (optional: only after you sign in under Settings → Account).
// The copy on this device stays the main one, so the app is still fast and works offline;
// Supabase keeps a private backup and brings your chats, profile and memories to your other devices.
// The anon key below is public by design: the database only lets each signed-in user see their own rows
// (Row Level Security, see supabase.sql).

const SUPABASE_URL = 'https://cwunybwafqelwkvjlncx.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImN3dW55YndhZnFlbHdrdmpsbmN4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTcxODQ3MTUsImV4cCI6MjExMjc2MDcxNX0.R-_LTSZRggkzigLiDGWlTe3YLBmg2rTc1khf9u18JxU';
const SESSION_KEY = 'sb-cwunybwafqelwkvjlncx-auth-token';

let clientP;
// The Supabase library is only downloaded once you use an account, so the app opens fast.
const client = () => (clientP ??= import('@supabase/supabase-js').then(({ createClient }) =>
  createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } })));

export const maybeSignedIn = () => !!localStorage.getItem(SESSION_KEY) || /access_token=|code=/.test(location.href);

export async function currentUser() {
  const sb = await client();
  const { data } = await sb.auth.getSession();
  return data.session?.user || null;
}

/** Turns Supabase's messages into plain words. */
export function friendlyAuthError(m = '') {
  if (/not confirmed/i.test(m)) return 'NOT_CONFIRMED';
  if (/rate limit|too many|security purposes/i.test(m)) return 'Too many tries or emails in a short time. Please wait a few minutes, then try again.';
  if (/already (registered|exists)/i.test(m)) return 'ALREADY';
  if (/invalid login credentials/i.test(m)) return 'Wrong email or password. If you just created the account, confirm your email first.';
  if (/invalid.*email|email.*invalid|unable to validate email/i.test(m)) return "That email address doesn't look right.";
  if (/password/i.test(m) && /(weak|short|least|characters)/i.test(m)) return 'Please use a stronger password (at least 6 characters, mixing letters and numbers).';
  if (/fetch|network|load failed/i.test(m)) return "Can't reach the backup service. Check your internet and try again.";
  return m || 'Something went wrong. Please try again.';
}

export async function signIn(email, password) {
  const sb = await client();
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw new Error(friendlyAuthError(error.message));
  return data.user;
}

/** Creates an account. Returns { needsConfirm } (true when Supabase sends a confirmation email first). */
export async function signUp(email, password) {
  const sb = await client();
  const { data, error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: location.origin } });
  if (error) throw new Error(friendlyAuthError(error.message));
  // Supabase hides "this email already has an account" by returning a user with no identities.
  if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) throw new Error('ALREADY');
  return { user: data.user, needsConfirm: !data.session };
}

/** Sends the confirmation email again. */
export async function resendConfirm(email) {
  const sb = await client();
  const { error } = await sb.auth.resend({ type: 'signup', email, options: { emailRedirectTo: location.origin } });
  if (error) throw new Error(friendlyAuthError(error.message));
}

export async function signOut() { const sb = await client(); await sb.auth.signOut(); }

export const onAuthChange = async (fn) => (await client()).auth.onAuthStateChange((_e, s) => fn(s?.user || null));

const iso = (ms) => new Date(ms || Date.now()).toISOString();
const ms = (s) => new Date(s).getTime();

/* ---------- chats ---------- */

export async function pushChats(chats) {
  if (!chats.length) return;
  const sb = await client();
  const rows = chats.map((c) => ({
    id: c.id, title: c.title || 'New chat', created_at: iso(c.created), updated_at: iso(c.updated),
    // Photos, videos and generated images stay on the device; only their names are backed up (keeps it fast and small).
    messages: (c.messages || []).filter((m) => m.content || m.image || m.video || m.attachments).map(({ id, role, content, attachments, image, video }) => ({
      id, role,
      content: content || (image ? '[Created an image]' : video ? '[Edited video]' : ''),
      ...(attachments?.length ? { files: attachments.map((a) => a.name) } : {}),
    })),
    deleted: false,
  }));
  const { error } = await sb.from('chats').upsert(rows, { onConflict: 'user_id,id' });
  if (error) throw new Error(error.message);
}

export async function pushDeletes(ids) {
  if (!ids.length) return;
  const sb = await client();
  const now = iso();
  const { error } = await sb.from('chats').upsert(ids.map((id) => ({ id, deleted: true, messages: [], title: '', updated_at: now })), { onConflict: 'user_id,id' });
  if (error) throw new Error(error.message);
}

/**
 * Two-way merge: the newest version of each chat wins, and deletions spread to every device.
 * Returns { chats (merged list to keep locally), changed (local chats that need saving), deleted (ids to remove locally) }.
 */
export async function syncChats(local) {
  const sb = await client();
  const { data, error } = await sb.from('chats').select('id,title,messages,created_at,updated_at,deleted').limit(5000);
  if (error) throw new Error(error.message);
  const remote = new Map(data.map((r) => [r.id, r]));
  const byId = new Map(local.map((c) => [c.id, c]));
  const changed = [], deleted = [], toPush = [];
  for (const r of data) {
    const l = byId.get(r.id);
    if (r.deleted) { if (l && l.updated <= ms(r.updated_at)) { deleted.push(r.id); byId.delete(r.id); } continue; }
    if (!l || ms(r.updated_at) > l.updated) {
      const c = { id: r.id, title: r.title, messages: r.messages, created: ms(r.created_at), updated: ms(r.updated_at) };
      byId.set(r.id, c); changed.push(c);
    }
  }
  for (const l of byId.values()) {
    const r = remote.get(l.id);
    if (!r || (!r.deleted && l.updated > ms(r.updated_at)) || (r.deleted && l.updated > ms(r.updated_at))) toPush.push(l);
  }
  await pushChats(toPush);
  return { chats: [...byId.values()].sort((a, b) => b.updated - a.updated), changed, deleted };
}

/* ---------- profile + memories ---------- */

export async function pushProfile(profile, memories, updated = Date.now()) {
  const sb = await client();
  const { data: u } = await sb.auth.getUser();
  if (!u.user) return;
  const { error } = await sb.from('profiles').upsert({ user_id: u.user.id, profile, memories, updated_at: iso(updated) });
  if (error) throw new Error(error.message);
}

/** Returns the cloud copy if it's newer than `localUpdated`, otherwise pushes the local one and returns null. */
export async function syncProfile(profile, memories, localUpdated) {
  const sb = await client();
  const { data, error } = await sb.from('profiles').select('profile,memories,updated_at').maybeSingle();
  if (error) throw new Error(error.message);
  if (data && ms(data.updated_at) > localUpdated) return { profile: data.profile, memories: data.memories, updated: ms(data.updated_at) };
  await pushProfile(profile, memories, localUpdated || Date.now());
  return null;
}
