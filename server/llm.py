"""Free LLM providers with automatic fallback.

All four providers speak the OpenAI chat-completions format, so one client serves them all.
When a provider rate-limits (HTTP 429), errors, or has no key, the next one is tried.
Rate-limited keys are put on a short cooldown so we don't keep hammering them.
"""
import hashlib
import json
import time

import httpx

from .config import env

PROVIDERS = [
    {"id": "gemini", "name": "Gemini", "vision": True,
     "base": "https://generativelanguage.googleapis.com/v1beta/openai",
     "key_env": "GEMINI_API_KEY", "model_env": "GEMINI_MODEL", "model": "gemini-flash-latest"},
    {"id": "groq", "name": "Groq", "vision": False,
     "base": "https://api.groq.com/openai/v1",
     "key_env": "GROQ_API_KEY", "model_env": "GROQ_MODEL", "model": "openai/gpt-oss-120b"},
    {"id": "openrouter", "name": "OpenRouter", "vision": False,
     "base": "https://openrouter.ai/api/v1",
     "key_env": "OPENROUTER_API_KEY", "model_env": "OPENROUTER_MODEL",
     "model": "meta-llama/llama-3.3-70b-instruct:free"},
    {"id": "mistral", "name": "Mistral", "vision": False,
     "base": "https://api.mistral.ai/v1",
     "key_env": "MISTRAL_API_KEY", "model_env": "MISTRAL_MODEL", "model": "mistral-small-latest"},
]
PROVIDER_IDS = [p["id"] for p in PROVIDERS]

_client = httpx.AsyncClient(timeout=httpx.Timeout(90, connect=15))
_cooldown: dict[str, float] = {}


class AllProvidersFailed(Exception):
    def __init__(self, errors):
        super().__init__("; ".join(errors))
        self.errors = errors


def model_for(p):
    return env(p["model_env"]) or p["model"]


def status(user_keys=None):
    user_keys = user_keys or {}
    return [{"id": p["id"], "name": p["name"], "model": model_for(p), "vision": p["vision"],
             "server_key": bool(env(p["key_env"])), "user_key": bool(user_keys.get(p["id"]))}
            for p in PROVIDERS]


def server_key(pid):
    p = next(p for p in PROVIDERS if p["id"] == pid)
    return env(p["key_env"])


def candidates(user_keys, prefer=None, vision=False):
    """Providers to try, in order. A user's own key wins over the server's key."""
    order = list(PROVIDERS)
    if prefer and prefer in PROVIDER_IDS:
        order.sort(key=lambda p: p["id"] != prefer)
    out = []
    for p in order:
        if vision and not p["vision"]:
            continue
        key = (user_keys or {}).get(p["id"]) or env(p["key_env"])
        if key:
            out.append((p, key))
    return out


def _ck(p, key):
    return p["id"] + ":" + hashlib.sha256(key.encode()).hexdigest()[:10]


def _retry_after(r):
    try:
        return min(max(float(r.headers.get("retry-after", "60")), 5), 3600)
    except ValueError:
        return 60


def _headers(p, key):
    h = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}
    if p["id"] == "openrouter":
        h["X-Title"] = "KIE AI"
    return h


def _short(text):
    try:
        obj = json.loads(text)
        err = obj[0] if isinstance(obj, list) else obj
        msg = (err.get("error") or {}).get("message") if isinstance(err.get("error"), dict) else err.get("error")
        text = msg or err.get("message") or text
    except Exception:
        pass
    return str(text).strip().replace("\n", " ")[:160]


def _no_keys_error(vision):
    hint = "an image-capable key (Gemini)" if vision else "at least one API key"
    return AllProvidersFailed([f"No provider available. Add {hint} in Settings → API keys or in .env."])


async def stream_chat(messages, user_keys, prefer=None, vision=False, temperature=0.7):
    """Yield {"type": "provider"|"delta"|"error", ...} events, falling back between providers."""
    cands = candidates(user_keys, prefer, vision)
    if not cands:
        raise _no_keys_error(vision)
    errors = []
    for p, key in cands:
        ck = _ck(p, key)
        if _cooldown.get(ck, 0) > time.time():
            errors.append(f"{p['name']}: rate-limited, cooling down")
            continue
        started = False
        body = {"model": model_for(p), "messages": messages, "stream": True, "temperature": temperature}
        try:
            async with _client.stream("POST", p["base"] + "/chat/completions",
                                      headers=_headers(p, key), json=body) as r:
                if r.status_code != 200:
                    text = (await r.aread()).decode("utf-8", "ignore")
                    if r.status_code == 429:
                        _cooldown[ck] = time.time() + _retry_after(r)
                    errors.append(f"{p['name']}: HTTP {r.status_code} {_short(text)}")
                    continue
                async for line in r.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    try:
                        obj = json.loads(data)
                    except json.JSONDecodeError:
                        continue
                    if obj.get("error"):
                        raise RuntimeError(_short(json.dumps(obj)))
                    choices = obj.get("choices") or []
                    delta = (choices[0].get("delta") or {}).get("content") if choices else None
                    if delta:
                        if not started:
                            started = True
                            yield {"type": "provider", "id": p["id"], "name": p["name"], "model": model_for(p)}
                        yield {"type": "delta", "text": delta}
            if started:
                return
            errors.append(f"{p['name']}: empty response")
        except (httpx.HTTPError, RuntimeError) as e:
            if started:
                yield {"type": "error", "text": f"\n\n[{p['name']} connection dropped: {e}]"}
                return
            errors.append(f"{p['name']}: {type(e).__name__} {str(e)[:120]}")
    raise AllProvidersFailed(errors)


async def complete(messages, user_keys, prefer=None, vision=False, temperature=0.2):
    """Non-streaming completion with the same fallback. Returns (text, provider_name)."""
    cands = candidates(user_keys, prefer, vision)
    if not cands:
        raise _no_keys_error(vision)
    errors = []
    for p, key in cands:
        ck = _ck(p, key)
        if _cooldown.get(ck, 0) > time.time():
            errors.append(f"{p['name']}: rate-limited, cooling down")
            continue
        body = {"model": model_for(p), "messages": messages, "temperature": temperature}
        try:
            r = await _client.post(p["base"] + "/chat/completions", headers=_headers(p, key), json=body)
        except httpx.HTTPError as e:
            errors.append(f"{p['name']}: {type(e).__name__}")
            continue
        if r.status_code != 200:
            if r.status_code == 429:
                _cooldown[ck] = time.time() + _retry_after(r)
            errors.append(f"{p['name']}: HTTP {r.status_code} {_short(r.text)}")
            continue
        try:
            text = r.json()["choices"][0]["message"]["content"] or ""
        except (KeyError, IndexError, ValueError):
            errors.append(f"{p['name']}: malformed response")
            continue
        if text.strip():
            return text, p["name"]
        errors.append(f"{p['name']}: empty response")
    raise AllProvidersFailed(errors)
