"""KIE AI web server: chat API, voice, phone control, and the web app itself."""
import asyncio
import json
import secrets
from datetime import datetime

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import db, llm, phone, rag, voice
from .config import WEB_DIR, ensure_token, env

APP_TOKEN = ensure_token()
db.init()
app = FastAPI(title="KIE AI", docs_url=None, redoc_url=None)


@app.middleware("http")
async def auth(request: Request, call_next):
    path = request.url.path
    if path.startswith("/api/") and path != "/api/health" and request.method != "OPTIONS":
        tok = request.headers.get("x-app-token") or request.query_params.get("token") or ""
        if not secrets.compare_digest(tok, APP_TOKEN):
            return JSONResponse({"detail": "unauthorized"}, status_code=401)
    return await call_next(request)


# Lets the web app hosted on Cloudflare Pages (*.pages.dev) talk to this server.
# Every API call still needs the access token.
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=env("CORS_ORIGIN_REGEX") or r"https://([a-z0-9-]+\.)*pages\.dev",
    allow_methods=["*"], allow_headers=["*"], max_age=3600,
)


def user_keys(request: Request):
    """Bring-your-own-key: users can send their own free API keys with each request."""
    out = {}
    for pid in llm.PROVIDER_IDS:
        k = request.headers.get(f"x-key-{pid}", "").strip()
        if k:
            out[pid] = k
    return out


def sse(obj):
    return f"data: {json.dumps(obj)}\n\n"


# ======================= general =======================
@app.get("/api/health")
async def health():
    return {"ok": True}


@app.get("/api/config")
async def config(request: Request):
    keys = user_keys(request)
    return {"providers": llm.status(keys), "voice_id": voice.available(),
            "stt": bool(keys.get("groq") or keys.get("gemini") or llm.server_key("groq") or llm.server_key("gemini")),
            "adb": bool(phone.adb_path())}


SETTING_KEYS = {"phone_confirm": ("risky", "always", "never"), "phone_vision": (True, False)}


@app.get("/api/settings")
async def get_settings():
    return {"phone_confirm": db.get_setting("phone_confirm", "risky"),
            "phone_vision": db.get_setting("phone_vision", False), **{"voice": voice.settings()}}


@app.post("/api/settings")
async def set_settings(body: dict):
    for k, v in body.items():
        if k in SETTING_KEYS and v in SETTING_KEYS[k]:
            db.set_setting(k, v)
    return await get_settings()


# ======================= personas (custom AIs) =======================
class PersonaIn(BaseModel):
    name: str
    avatar: str = "🤖"
    system_prompt: str = ""
    provider: str = "auto"
    speak: bool = False


@app.get("/api/personas")
async def personas():
    return db.list_personas()


@app.post("/api/personas")
async def create_persona(p: PersonaIn):
    return db.save_persona(None, p.name.strip()[:40] or "My AI", p.avatar[:4], p.system_prompt[:8000], p.provider, p.speak)


@app.put("/api/personas/{pid}")
async def update_persona(pid: str, p: PersonaIn):
    if not db.get_persona(pid):
        raise HTTPException(404, "Persona not found")
    return db.save_persona(pid, p.name.strip()[:40] or "My AI", p.avatar[:4], p.system_prompt[:8000], p.provider, p.speak)


@app.delete("/api/personas/{pid}")
async def delete_persona(pid: str):
    if pid == "default":
        raise HTTPException(400, "The default assistant can be edited but not deleted")
    db.delete_persona(pid)
    return {"ok": True}


@app.get("/api/personas/{pid}/knowledge")
async def knowledge(pid: str):
    return db.knowledge_files(pid)


@app.post("/api/personas/{pid}/knowledge")
async def upload_knowledge(pid: str, file: UploadFile = File(...)):
    if not db.get_persona(pid):
        raise HTTPException(404, "Persona not found")
    data = await file.read()
    if len(data) > 15 * 1024 * 1024:
        raise HTTPException(413, "File too large (max 15 MB)")
    try:
        text = await asyncio.to_thread(rag.extract_text, file.filename or "file.txt", data)
    except Exception as e:
        raise HTTPException(400, f"Couldn't read that file: {e}")
    chunks = rag.chunk_text(text)
    if not chunks:
        raise HTTPException(400, "No text found in that file")
    db.add_chunks(pid, file.filename, chunks)
    return {"filename": file.filename, "chunks": len(chunks)}


@app.delete("/api/personas/{pid}/knowledge")
async def delete_knowledge(pid: str, filename: str):
    db.delete_knowledge(pid, filename)
    return {"ok": True}


# ======================= conversations & chat =======================
class ConvIn(BaseModel):
    persona_id: str = "default"
    title: str = "New chat"


class MsgIn(BaseModel):
    role: str
    content: str


class ChatIn(BaseModel):
    conversation_id: str | None = None
    persona_id: str = "default"
    message: str = ""
    images: list[str] = []
    messages: list[dict] | None = None   # raw conversation (used by the on-phone agent); not saved
    prefer: str = ""


@app.get("/api/sync")
async def sync():
    """Everything the app needs to keep working offline on the phone."""
    convs = db.list_conversations(30)
    for c in convs:
        c["messages"] = db.messages(c["id"])[-60:]
    return {"personas": db.list_personas(), "knowledge": db.all_knowledge(), "qa": db.past_qa(),
            "conversations": convs}


@app.get("/api/conversations")
async def conversations():
    return db.list_conversations()


@app.post("/api/conversations")
async def new_conversation(c: ConvIn):
    return {"id": db.create_conversation(c.persona_id, c.title[:80])}


@app.get("/api/conversations/{cid}")
async def conversation(cid: str):
    conv = db.get_conversation(cid)
    if not conv:
        raise HTTPException(404, "Chat not found")
    return {**conv, "messages": db.messages(cid)}


@app.patch("/api/conversations/{cid}")
async def rename_conversation(cid: str, body: dict):
    db.rename_conversation(cid, str(body.get("title", ""))[:80] or "Untitled")
    return {"ok": True}


@app.delete("/api/conversations/{cid}")
async def delete_conversation(cid: str):
    db.delete_conversation(cid)
    return {"ok": True}


@app.post("/api/conversations/{cid}/messages")
async def add_message(cid: str, m: MsgIn):
    if m.role not in ("user", "assistant") or not db.get_conversation(cid):
        raise HTTPException(400, "Bad message")
    db.add_message(cid, m.role, m.content[:20000])
    db.touch(cid)
    return {"ok": True}


def build_system(persona, query):
    parts = [persona["system_prompt"] or db.DEFAULT_PROMPT,
             f"Your name is {persona['name']}.",
             f"Current date and time: {datetime.now().strftime('%A %d %B %Y, %H:%M')}."]
    hits = rag.search(db.knowledge_chunks(persona["id"]), query) if query else []
    if hits:
        ctx = "\n\n".join(f"[{h['filename']}]\n{h['text']}" for h in hits)
        parts.append("Relevant excerpts from the user's knowledge files. Use them when they help answer, "
                     "and mention the file name when you rely on one:\n---\n" + ctx + "\n---")
    return "\n\n".join(parts)


@app.post("/api/chat")
async def chat(body: ChatIn, request: Request):
    if body.messages:
        keys = user_keys(request)

        async def raw():
            try:
                async for ev in llm.stream_chat(body.messages[-40:], keys, prefer=body.prefer or None,
                                                vision=any(isinstance(m.get("content"), list) for m in body.messages)):
                    yield sse(ev)
            except llm.AllProvidersFailed as e:
                yield sse({"type": "error", "unavailable": True, "text": "All AI providers are unavailable:\n- " + "\n- ".join(e.errors)})
            yield sse({"type": "done"})
        return StreamingResponse(raw(), media_type="text/event-stream", headers={"Cache-Control": "no-cache"})

    persona = db.get_persona(body.persona_id) or db.get_persona("default")
    text = body.message.strip()
    if not text and not body.images:
        raise HTTPException(400, "Empty message")
    cid = body.conversation_id
    if not cid or not db.get_conversation(cid):
        title = (text or "Image").replace("\n", " ")[:60]
        cid = db.create_conversation(persona["id"], title)
    history = db.recent_messages(cid, 20)
    note = f"\n\n[{len(body.images)} image(s) attached]" if body.images else ""
    db.add_message(cid, "user", text + note)

    msgs = [{"role": "system", "content": build_system(persona, text)}]
    msgs += [{"role": m["role"], "content": m["content"]} for m in history if m["content"]]
    if body.images:
        content = [{"type": "text", "text": text or "What's in this image?"}]
        content += [{"type": "image_url", "image_url": {"url": u}} for u in body.images[:4]]
        msgs.append({"role": "user", "content": content})
    else:
        msgs.append({"role": "user", "content": text})
    keys = user_keys(request)

    async def gen():
        full, provider = "", None
        yield sse({"type": "meta", "conversation_id": cid})
        try:
            async for ev in llm.stream_chat(msgs, keys, prefer=persona["provider"], vision=bool(body.images)):
                if ev["type"] == "provider":
                    provider = f"{ev['name']} · {ev['model']}"
                elif ev["type"] == "delta":
                    full += ev["text"]
                yield sse(ev)
        except llm.AllProvidersFailed as e:
            fallback = rag.offline_answer(text, db.knowledge_chunks(persona["id"]), db.past_qa()) if text else None
            if fallback:
                full, provider = fallback, "Offline · your files & past chats"
                yield sse({"type": "provider", "id": "offline", "name": "Offline", "model": "your files & past chats"})
                yield sse({"type": "delta", "text": fallback})
            else:
                yield sse({"type": "error", "text": "All AI providers are unavailable right now:\n- " + "\n- ".join(e.errors)})
        finally:
            if full:
                db.add_message(cid, "assistant", full, provider)
            db.touch(cid)
        yield sse({"type": "done"})

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ======================= voice =======================
def _voice_err(e):
    return HTTPException(400 if isinstance(e, voice.VoiceError) else 500, str(e))


@app.post("/api/transcribe")
async def transcribe(request: Request, audio: UploadFile = File(...), verify: bool = Form(True),
                     language: str = Form("")):
    data = await audio.read()
    vs, score = voice.settings(), None
    try:
        if verify and vs["lock"] and voice.enrolled():
            score = await asyncio.to_thread(voice.verify, data)
            if score < vs["threshold"]:
                return {"text": "", "rejected": True, "score": round(score, 3)}
        text, provider = await voice.transcribe(data, user_keys(request), language)
    except voice.VoiceError as e:
        raise _voice_err(e)
    return {"text": text, "rejected": False, "score": None if score is None else round(score, 3), "provider": provider}


@app.get("/api/voice")
async def voice_status():
    return {"available": voice.available(), "samples": len(voice.samples()), **voice.settings()}


@app.post("/api/voice/enroll")
async def voice_enroll(audio: UploadFile = File(...)):
    try:
        n = await asyncio.to_thread(voice.enroll, await audio.read())
    except voice.VoiceError as e:
        raise _voice_err(e)
    return {"samples": n}


@app.post("/api/voice/test")
async def voice_test(audio: UploadFile = File(...)):
    try:
        score = await asyncio.to_thread(voice.verify, await audio.read())
    except voice.VoiceError as e:
        raise _voice_err(e)
    return {"score": round(score, 3), "match": score >= voice.settings()["threshold"]}


@app.post("/api/voice/settings")
async def voice_settings(body: dict):
    if body.get("lock") and not voice.enrolled():
        raise HTTPException(400, "Record your voice samples first")
    return voice.save_settings(body.get("lock"), body.get("threshold"))


@app.delete("/api/voice")
async def voice_reset():
    voice.reset()
    return {"ok": True}


# ======================= phone =======================
def _phone_err(e: Exception):
    return HTTPException(400, str(e))


@app.get("/api/phone/status")
async def phone_status():
    path = phone.adb_path()
    if not path:
        return {"adb": None, "devices": [], "selected": None}
    try:
        devs = await phone.devices()
    except phone.PhoneError as e:
        return {"adb": path, "devices": [], "selected": None, "error": str(e)}
    return {"adb": path, "devices": devs, "selected": db.get_setting("phone_serial")}


@app.post("/api/phone/connect")
async def phone_connect(body: dict):
    try:
        return {"message": await phone.connect(str(body.get("address", "")).strip())}
    except phone.PhoneError as e:
        raise _phone_err(e)


@app.post("/api/phone/pair")
async def phone_pair(body: dict):
    try:
        return {"message": await phone.pair(str(body.get("address", "")).strip(), str(body.get("code", "")).strip())}
    except phone.PhoneError as e:
        raise _phone_err(e)


@app.post("/api/phone/select")
async def phone_select(body: dict):
    db.set_setting("phone_serial", str(body.get("serial", "")))
    return {"ok": True}


@app.get("/api/phone/screenshot")
async def phone_screenshot():
    try:
        await phone.ensure_device()
        return Response(await phone.screenshot_png(), media_type="image/png", headers={"Cache-Control": "no-store"})
    except phone.PhoneError as e:
        raise _phone_err(e)


@app.post("/api/phone/run")
async def phone_run(body: dict, request: Request):
    goal = str(body.get("goal", "")).strip()
    if not goal:
        raise HTTPException(400, "Tell me what to do on the phone")
    run = await phone.start(goal[:1000], user_keys(request))
    return run.public()


def _get_run(rid):
    run = phone.RUNS.get(rid)
    if not run:
        raise HTTPException(404, "Task not found")
    return run


@app.get("/api/phone/runs/{rid}")
async def phone_run_status(rid: str):
    return _get_run(rid).public()


@app.post("/api/phone/runs/{rid}/reply")
async def phone_run_reply(rid: str, body: dict):
    """Approve/deny a risky step ({"approve": true}) or answer a question ({"answer": "..."})."""
    run = _get_run(rid)
    if run.status == "confirm":
        run.reply = "yes" if body.get("approve") else "no"
    elif run.status == "question":
        run.reply = str(body.get("answer", "")).strip() or "(no answer)"
    else:
        raise HTTPException(400, "This task isn't waiting for you")
    run.event.set()
    return {"ok": True}


@app.post("/api/phone/runs/{rid}/stop")
async def phone_run_stop(rid: str):
    run = _get_run(rid)
    run.stop_requested = True
    run.reply = None
    run.event.set()
    return {"ok": True}


# ======================= web app =======================
app.mount("/", StaticFiles(directory=WEB_DIR, html=True), name="web")
