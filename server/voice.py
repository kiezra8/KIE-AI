"""Speech-to-text (free cloud APIs) and speaker verification (small local model).

Transcription: Groq Whisper first, Gemini as fallback. Nothing runs locally for this.
Voice ID: a 26 MB ONNX speaker-embedding model (WeSpeaker ResNet34) via sherpa-onnx.
It loads on first use and needs roughly 100 MB of RAM.
"""
import base64
import io
import threading
import wave

import httpx
import numpy as np

from . import db
from .config import MODELS_DIR, env

MODEL_PATH = MODELS_DIR / "speaker.onnx"
_client = httpx.AsyncClient(timeout=httpx.Timeout(60, connect=15))
_extractor = None
_ext_lock = threading.Lock()


class VoiceError(Exception):
    pass


# ---------------- audio ----------------
def load_wav(data: bytes):
    try:
        with wave.open(io.BytesIO(data)) as w:
            if w.getsampwidth() != 2:
                raise VoiceError("Expected 16-bit PCM WAV audio")
            sr, ch = w.getframerate(), w.getnchannels()
            pcm = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(np.float32) / 32768.0
    except wave.Error as e:
        raise VoiceError(f"Bad WAV audio: {e}")
    if ch > 1:
        pcm = pcm.reshape(-1, ch).mean(axis=1)
    return pcm, sr


# ---------------- speaker verification ----------------
def available():
    if not MODEL_PATH.exists():
        return False
    try:
        import sherpa_onnx  # noqa: F401
        return True
    except ImportError:
        return False


def _get_extractor():
    global _extractor
    with _ext_lock:
        if _extractor is None:
            if not available():
                raise VoiceError("Voice ID model missing. Run setup.ps1 to download it.")
            import sherpa_onnx
            cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=str(MODEL_PATH), num_threads=1)
            _extractor = sherpa_onnx.SpeakerEmbeddingExtractor(cfg)
        return _extractor


def embed(data: bytes):
    samples, sr = load_wav(data)
    if len(samples) < sr * 0.8:
        raise VoiceError("Recording too short. Speak for at least 1 second.")
    ext = _get_extractor()
    with _ext_lock:
        stream = ext.create_stream()
        stream.accept_waveform(sample_rate=sr, waveform=samples)
        stream.input_finished()
        vec = np.array(ext.compute(stream), dtype=np.float32)
    return vec / (np.linalg.norm(vec) + 1e-9)


def settings():
    s = db.get_setting("voice_settings", {}) or {}
    return {"lock": bool(s.get("lock", False)), "threshold": float(s.get("threshold", 0.5))}


def save_settings(lock=None, threshold=None):
    s = settings()
    if lock is not None:
        s["lock"] = bool(lock)
    if threshold is not None:
        s["threshold"] = max(0.1, min(0.95, float(threshold)))
    db.set_setting("voice_settings", s)
    return s


def samples():
    return db.get_setting("voiceprint", []) or []


def enrolled():
    return len(samples()) > 0


def enroll(data: bytes):
    vecs = samples()
    vecs.append(embed(data).round(5).tolist())
    db.set_setting("voiceprint", vecs[-10:])  # keep the 10 most recent samples
    return len(vecs[-10:])


def reset():
    db.set_setting("voiceprint", [])
    save_settings(lock=False)


def verify(data: bytes) -> float:
    """Cosine similarity between this audio and the enrolled voice (≈1 same person, ≈0 different)."""
    vecs = samples()
    if not vecs:
        raise VoiceError("No voice enrolled yet")
    ref = np.mean(np.array(vecs, dtype=np.float32), axis=0)
    ref /= np.linalg.norm(ref) + 1e-9
    return float(np.dot(embed(data), ref))


# ---------------- transcription ----------------
async def transcribe(data: bytes, user_keys: dict, language: str = ""):
    """Returns (text, provider). Tries Groq Whisper, then Gemini."""
    errors = []
    groq = user_keys.get("groq") or env("GROQ_API_KEY")
    if groq:
        form = {"model": env("GROQ_STT_MODEL") or "whisper-large-v3-turbo",
                "response_format": "json", "temperature": "0"}
        if language:
            form["language"] = language
        try:
            r = await _client.post("https://api.groq.com/openai/v1/audio/transcriptions",
                                   headers={"Authorization": f"Bearer {groq}"},
                                   files={"file": ("speech.wav", data, "audio/wav")}, data=form)
            if r.status_code == 200:
                return r.json().get("text", "").strip(), "Groq Whisper"
            errors.append(f"Groq: HTTP {r.status_code} {r.text[:120]}")
        except httpx.HTTPError as e:
            errors.append(f"Groq: {type(e).__name__}")
    gem = user_keys.get("gemini") or env("GEMINI_API_KEY")
    if gem:
        model = env("GEMINI_MODEL") or "gemini-3.5-flash-lite"
        body = {"contents": [{"parts": [
            {"text": "Transcribe this audio exactly as spoken. Output only the transcript. "
                     "If there is no speech, output nothing."},
            {"inline_data": {"mime_type": "audio/wav", "data": base64.b64encode(data).decode()}}]}]}
        try:
            r = await _client.post(
                f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
                headers={"x-goog-api-key": gem}, json=body)
            if r.status_code == 200:
                parts = r.json()["candidates"][0]["content"].get("parts", [])
                return "".join(p.get("text", "") for p in parts).strip(), "Gemini"
            errors.append(f"Gemini: HTTP {r.status_code} {r.text[:120]}")
        except (httpx.HTTPError, KeyError, IndexError) as e:
            errors.append(f"Gemini: {type(e).__name__}")
    if not errors:
        errors.append("No speech-to-text key. Add a free Groq or Gemini key in Settings → API keys.")
    raise VoiceError("; ".join(errors))
