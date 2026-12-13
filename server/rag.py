"""Knowledge files for personas: text extraction, chunking and BM25 keyword search.

Pure Python on purpose: no embedding model, so it costs no RAM and no API quota.
"""
import io
import math
import re
from collections import Counter

WORD = re.compile(r"[a-z0-9]+")
STOP = set("""a an the and or but if of to in on at for with by from is are was were be been being
it its this that these those as i you he she we they me my your our their what which who whom how
when where why do does did not no yes can could should would will just so than then there here about
into over under up down out also very""".split())


def tokens(text):
    return [w for w in WORD.findall(text.lower()) if len(w) > 1 and w not in STOP]


def extract_text(filename: str, data: bytes) -> str:
    if filename.lower().endswith(".pdf"):
        from pypdf import PdfReader
        reader = PdfReader(io.BytesIO(data))
        return "\n".join((page.extract_text() or "") for page in reader.pages)
    return data.decode("utf-8", errors="ignore")


def chunk_text(text, size=900, overlap=150):
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    chunks, i = [], 0
    while i < len(text):
        end = min(len(text), i + size)
        if end < len(text):  # try to cut at a paragraph or sentence boundary
            cut = text.rfind("\n", i + size // 2, end)
            if cut == -1:
                cut = text.rfind(". ", i + size // 2, end)
            if cut != -1:
                end = cut + 1
        piece = text[i:end].strip()
        if piece:
            chunks.append(piece)
        if end >= len(text):
            break
        i = max(end - overlap, i + 1)
    return chunks


def offline_answer(query, knowledge, qa):
    """Answer without any AI, from knowledge files and past chats (used when no provider works)."""
    docs = [{"source": "📄 " + k["filename"], "text": k["text"]} for k in knowledge]
    docs += [{"source": "💬 Past chat: “" + x["q"][:60] + "”", "text": x["q"] + "\n" + x["a"], "show": x["a"]} for x in qa]
    hits = search(docs, query, k=3)
    if not hits:
        return None

    def clip(t, n=700):
        t = re.sub(r"\s+", " ", t).strip()
        return t if len(t) <= n else t[:n].rsplit(" ", 1)[0] + "…"
    body = "\n\n".join(f"> {clip(h.get('show') or h['text'])}\n\n*{h['source']}*" for h in hits)
    return ("📴 **Offline answer.** I can't reach any AI right now (no internet, or the free limits are used up), "
            "so here's the most relevant information from your saved files and chats:\n\n" + body)


def search(chunks, query, k=4):
    """chunks: list of {"filename", "text"}. Returns the k best matches (BM25)."""
    q = set(tokens(query))
    if not q or not chunks:
        return []
    docs = [Counter(tokens(c["text"])) for c in chunks]
    n = len(docs)
    avg = sum(sum(d.values()) for d in docs) / n or 1
    df = Counter(w for d in docs for w in q if w in d)
    k1, b = 1.5, 0.75
    scored = []
    for c, d in zip(chunks, docs):
        length = sum(d.values()) or 1
        s = 0.0
        for w in q:
            tf = d.get(w, 0)
            if tf:
                idf = math.log(1 + (n - df[w] + 0.5) / (df[w] + 0.5))
                s += idf * tf * (k1 + 1) / (tf + k1 * (1 - b + b * length / avg))
        if s > 0:
            scored.append((s, c))
    scored.sort(key=lambda x: -x[0])
    return [c for _, c in scored[:k]]
