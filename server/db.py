"""Tiny SQLite storage: personas (custom AIs), chats, knowledge chunks, settings."""
import json
import sqlite3
import threading
import time
import uuid

from .config import DATA_DIR

_conn = sqlite3.connect(DATA_DIR / "kie.db", check_same_thread=False)
_conn.row_factory = sqlite3.Row
_lock = threading.Lock()

SCHEMA = """
CREATE TABLE IF NOT EXISTS personas(
  id TEXT PRIMARY KEY, name TEXT, avatar TEXT, system_prompt TEXT,
  provider TEXT DEFAULT 'auto', speak INTEGER DEFAULT 0, created REAL);
CREATE TABLE IF NOT EXISTS conversations(
  id TEXT PRIMARY KEY, persona_id TEXT, title TEXT, created REAL, updated REAL);
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT, role TEXT,
  content TEXT, provider TEXT, created REAL);
CREATE INDEX IF NOT EXISTS idx_msg_conv ON messages(conversation_id);
CREATE TABLE IF NOT EXISTS knowledge(
  id INTEGER PRIMARY KEY AUTOINCREMENT, persona_id TEXT, filename TEXT, chunk INTEGER, text TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
"""

DEFAULT_PROMPT = (
    "You are KIE, a friendly, capable personal assistant. Answer clearly and concisely, "
    "use Markdown when it helps (lists, code blocks), and ask a short follow-up question "
    "when a request is ambiguous. If you don't know something, say so."
)


def q(sql, args=(), one=False):
    with _lock:
        cur = _conn.execute(sql, args)
        rows = [dict(r) for r in cur.fetchall()]
        _conn.commit()
    if one:
        return rows[0] if rows else None
    return rows


def init():
    with _lock:
        _conn.executescript(SCHEMA)
        _conn.commit()
    if not q("SELECT id FROM personas WHERE id='default'", one=True):
        q("INSERT INTO personas VALUES (?,?,?,?,?,?,?)",
          ("default", "KIE", "🤖", DEFAULT_PROMPT, "auto", 0, time.time()))


# ---------- settings ----------
def get_setting(key, default=None):
    row = q("SELECT value FROM settings WHERE key=?", (key,), one=True)
    return json.loads(row["value"]) if row else default


def set_setting(key, value):
    q("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      (key, json.dumps(value)))


# ---------- personas ----------
def list_personas():
    return q("SELECT * FROM personas ORDER BY created")


def get_persona(pid):
    return q("SELECT * FROM personas WHERE id=?", (pid,), one=True)


def save_persona(pid, name, avatar, system_prompt, provider, speak):
    pid = pid or uuid.uuid4().hex[:12]
    q("""INSERT INTO personas VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, avatar=excluded.avatar,
         system_prompt=excluded.system_prompt, provider=excluded.provider, speak=excluded.speak""",
      (pid, name, avatar, system_prompt, provider, int(speak), time.time()))
    return get_persona(pid)


def delete_persona(pid):
    q("DELETE FROM personas WHERE id=?", (pid,))
    q("DELETE FROM knowledge WHERE persona_id=?", (pid,))


# ---------- knowledge ----------
def add_chunks(pid, filename, chunks):
    q("DELETE FROM knowledge WHERE persona_id=? AND filename=?", (pid, filename))
    with _lock:
        _conn.executemany("INSERT INTO knowledge(persona_id,filename,chunk,text) VALUES(?,?,?,?)",
                          [(pid, filename, i, c) for i, c in enumerate(chunks)])
        _conn.commit()


def knowledge_files(pid):
    return q("SELECT filename, COUNT(*) AS chunks FROM knowledge WHERE persona_id=? GROUP BY filename", (pid,))


def knowledge_chunks(pid):
    return q("SELECT filename, text FROM knowledge WHERE persona_id=?", (pid,))


def delete_knowledge(pid, filename):
    q("DELETE FROM knowledge WHERE persona_id=? AND filename=?", (pid, filename))


# ---------- conversations ----------
def create_conversation(persona_id, title):
    cid = uuid.uuid4().hex[:16]
    now = time.time()
    q("INSERT INTO conversations VALUES (?,?,?,?,?)", (cid, persona_id, title, now, now))
    return cid


def get_conversation(cid):
    return q("SELECT * FROM conversations WHERE id=?", (cid,), one=True)


def list_conversations(limit=100):
    return q("SELECT * FROM conversations ORDER BY updated DESC LIMIT ?", (limit,))


def rename_conversation(cid, title):
    q("UPDATE conversations SET title=? WHERE id=?", (title, cid))


def touch(cid):
    q("UPDATE conversations SET updated=? WHERE id=?", (time.time(), cid))


def delete_conversation(cid):
    q("DELETE FROM conversations WHERE id=?", (cid,))
    q("DELETE FROM messages WHERE conversation_id=?", (cid,))


def add_message(cid, role, content, provider=None):
    q("INSERT INTO messages(conversation_id,role,content,provider,created) VALUES(?,?,?,?,?)",
      (cid, role, content, provider, time.time()))


def messages(cid):
    return q("SELECT role, content, provider, created FROM messages WHERE conversation_id=? ORDER BY id", (cid,))


def past_qa(limit=600):
    """Recent question → answer pairs from all chats (used for offline answers)."""
    rows = q("SELECT conversation_id, role, content FROM messages ORDER BY id DESC LIMIT ?", (limit,))
    rows.reverse()
    pairs = []
    for a, b in zip(rows, rows[1:]):
        if (a["conversation_id"] == b["conversation_id"] and a["role"] == "user" and b["role"] == "assistant"
                and not b["content"].startswith("📴")):
            pairs.append({"q": a["content"][:1000], "a": b["content"][:4000]})
    return pairs


def all_knowledge():
    return q("SELECT persona_id, filename, text FROM knowledge ORDER BY persona_id, filename, chunk")


def recent_messages(cid, n=20):
    rows = q("SELECT role, content FROM messages WHERE conversation_id=? ORDER BY id DESC LIMIT ?", (cid, n))
    return list(reversed(rows))
