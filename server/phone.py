"""Android phone control over ADB (USB or Wi-Fi), plus an AI agent that drives it.

The agent loop: read the screen (UI hierarchy, optionally a screenshot) → ask the LLM for
one action as JSON → run it → repeat until done. Risky actions pause for your approval.
"""
import asyncio
import base64
import json
import os
import re
import shutil
import subprocess
import time
import uuid
import xml.etree.ElementTree as ET
from pathlib import Path

from . import db, llm
from .config import ROOT, env


class PhoneError(Exception):
    pass


# ======================= ADB plumbing =======================
def adb_path():
    p = env("ADB_PATH")
    if p and Path(p).exists():
        return p
    local = ROOT / "tools" / "platform-tools" / ("adb.exe" if os.name == "nt" else "adb")
    if local.exists():
        return str(local)
    return shutil.which("adb")


_GLOBAL_CMDS = {"devices", "connect", "pair", "disconnect", "start-server", "kill-server", "version"}


def _run(args, timeout=25, binary=False):
    adb = adb_path()
    if not adb:
        raise PhoneError("ADB not found. Run setup.ps1, or install Android platform-tools and set ADB_PATH.")
    cmd = [adb]
    serial = db.get_setting("phone_serial")
    if serial and args[0] not in _GLOBAL_CMDS:
        cmd += ["-s", serial]
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    try:
        r = subprocess.run(cmd + args, capture_output=True, timeout=timeout, creationflags=flags)
    except subprocess.TimeoutExpired:
        raise PhoneError(f"adb {' '.join(args[:2])} timed out")
    if r.returncode != 0:
        msg = (r.stderr or r.stdout).decode("utf-8", "ignore").strip()
        raise PhoneError(msg or "adb command failed")
    return r.stdout if binary else r.stdout.decode("utf-8", "ignore")


async def adb(*args, timeout=25, binary=False):
    return await asyncio.to_thread(_run, list(args), timeout, binary)


async def shell(cmd: str, timeout=25):
    return await adb("shell", cmd, timeout=timeout)


async def devices():
    out = await adb("devices", "-l")
    devs = []
    for line in out.splitlines()[1:]:
        parts = line.split()
        if len(parts) >= 2:
            model = next((p.split(":", 1)[1] for p in parts if p.startswith("model:")), "")
            devs.append({"serial": parts[0], "state": parts[1], "model": model.replace("_", " ")})
    return devs


async def connect(address):
    out = await adb("connect", address, timeout=20)
    if "connected" not in out or "cannot" in out or "failed" in out:
        raise PhoneError(out.strip() or "Could not connect")
    db.set_setting("phone_serial", address)
    return out.strip()


async def pair(address, code):
    out = await adb("pair", address, code, timeout=30)
    if "Successfully" not in out:
        raise PhoneError(out.strip() or "Pairing failed")
    return out.strip()


async def ensure_device():
    devs = [d for d in await devices() if d["state"] == "device"]
    if not devs:
        raise PhoneError("No phone connected. Plug it in with USB debugging on, or connect over Wi-Fi in Settings → Phone.")
    serial = db.get_setting("phone_serial")
    if serial not in [d["serial"] for d in devs]:
        db.set_setting("phone_serial", devs[0]["serial"])
    return db.get_setting("phone_serial")


async def screenshot_png() -> bytes:
    data = await adb("exec-out", "screencap", "-p", binary=True, timeout=20)
    if not data.startswith(b"\x89PNG"):
        raise PhoneError("Screenshot failed (is the screen protected, e.g. a banking app?)")
    return data


async def screen_size():
    out = await shell("wm size")
    sizes = re.findall(r"(\d+)x(\d+)", out)
    if not sizes:
        return 1080, 2400
    w, h = map(int, sizes[-1])  # an override size, if any, is listed last
    return w, h


async def current_app():
    try:
        out = await shell("dumpsys window | grep -E 'mCurrentFocus|mFocusedApp'")
    except PhoneError:
        return "unknown"
    m = re.search(r"\s([A-Za-z0-9_.]+)/[A-Za-z0-9_.$]+", out)
    return m.group(1) if m else "unknown"


BOUNDS = re.compile(r"\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]")


async def ui_elements(limit=140):
    try:
        await shell("uiautomator dump /sdcard/kie_ui.xml", timeout=30)
        xml = await adb("exec-out", "cat", "/sdcard/kie_ui.xml", timeout=15)
    except PhoneError:
        return []
    start = xml.find("<hierarchy")
    if start == -1:
        return []
    try:
        root = ET.fromstring(xml[start:])
    except ET.ParseError:
        return []
    els = []
    for n in root.iter("node"):
        a = n.attrib
        m = BOUNDS.match(a.get("bounds", ""))
        if not m:
            continue
        x1, y1, x2, y2 = map(int, m.groups())
        if x2 - x1 < 2 or y2 - y1 < 2:
            continue
        text = a.get("text", "").strip()
        desc = a.get("content-desc", "").strip()
        rid = a.get("resource-id", "").split("/")[-1]
        cls = a.get("class", "").split(".")[-1]
        click = a.get("clickable") == "true" or a.get("long-clickable") == "true"
        edit = "EditText" in cls
        scroll = a.get("scrollable") == "true"
        if not (text or desc or edit or scroll or (click and rid)):
            continue
        el = {"text": text[:90], "desc": desc[:90], "id": rid, "cls": cls, "click": click,
              "edit": edit, "scroll": scroll, "x": (x1 + x2) // 2, "y": (y1 + y2) // 2}
        if a.get("checkable") == "true":
            el["checked"] = a.get("checked") == "true"
        if a.get("focused") == "true":
            el["focused"] = True
        els.append(el)
        if len(els) >= limit:
            break
    return els


def describe_elements(els):
    lines = []
    for i, e in enumerate(els):
        bits = [f"[{i}] {e['cls']}"]
        if e["text"]:
            bits.append(f'"{e["text"]}"')
        if e["desc"] and e["desc"] != e["text"]:
            bits.append(f'(desc: "{e["desc"]}")')
        if e["id"]:
            bits.append(f"id={e['id']}")
        flags = [f for f, on in (("clickable", e["click"]), ("editable", e["edit"]),
                                 ("scrollable", e["scroll"]), ("focused", e.get("focused"))) if on]
        if "checked" in e:
            flags.append("checked" if e["checked"] else "unchecked")
        if flags:
            bits.append(",".join(flags))
        bits.append(f"@({e['x']},{e['y']})")
        lines.append(" ".join(bits))
    return "\n".join(lines) or "(no readable elements: the app may be a game, video or web view)"


# ======================= actions =======================
KEYS = {"back": 4, "home": 3, "recents": 187, "enter": 66, "delete": 67, "volume_up": 24,
        "volume_down": 25, "mute": 164, "power": 26, "play_pause": 85, "next": 87,
        "previous": 88, "search": 84, "wakeup": 224, "camera": 27}

KNOWN_APPS = {
    "whatsapp": "com.whatsapp", "youtube": "com.google.android.youtube", "chrome": "com.android.chrome",
    "settings": "com.android.settings", "gmail": "com.google.android.gm", "maps": "com.google.android.apps.maps",
    "google maps": "com.google.android.apps.maps", "play store": "com.android.vending",
    "spotify": "com.spotify.music", "instagram": "com.instagram.android", "facebook": "com.facebook.katana",
    "messenger": "com.facebook.orca", "telegram": "org.telegram.messenger", "tiktok": "com.zhiliaoapp.musically",
    "x": "com.twitter.android", "twitter": "com.twitter.android", "snapchat": "com.snapchat.android",
    "photos": "com.google.android.apps.photos", "google photos": "com.google.android.apps.photos",
    "calendar": "com.google.android.calendar", "clock": "com.google.android.deskclock",
    "calculator": "com.google.android.calculator", "contacts": "com.google.android.contacts",
    "files": "com.google.android.apps.nbu.files", "drive": "com.google.android.apps.docs",
    "google": "com.google.android.googlequicksearchbox", "netflix": "com.netflix.mediaclient",
    "zoom": "us.zoom.videomeetings", "teams": "com.microsoft.teams", "outlook": "com.microsoft.office.outlook",
}
INTENT_APPS = {
    "camera": "-a android.media.action.STILL_IMAGE_CAMERA",
    "phone": "-a android.intent.action.DIAL", "dialer": "-a android.intent.action.DIAL",
    "messages": "-a android.intent.action.MAIN -c android.intent.category.APP_MESSAGING",
    "sms": "-a android.intent.action.MAIN -c android.intent.category.APP_MESSAGING",
    "browser": "-a android.intent.action.VIEW -d https://www.google.com",
    "music": "-a android.intent.action.MAIN -c android.intent.category.APP_MUSIC",
    "email": "-a android.intent.action.MAIN -c android.intent.category.APP_EMAIL",
    "gallery": "-a android.intent.action.MAIN -c android.intent.category.APP_GALLERY",
}

_packages_cache = {"t": 0, "list": []}


async def packages():
    if time.time() - _packages_cache["t"] > 600:
        out = await shell("pm list packages")
        _packages_cache["list"] = [l.split(":", 1)[1].strip() for l in out.splitlines() if l.startswith("package:")]
        _packages_cache["t"] = time.time()
    return _packages_cache["list"]


def _q(s: str) -> str:
    """Single-quote a string for the Android shell."""
    return "'" + str(s).replace("'", "'\\''") + "'"


async def open_app(name: str):
    key = name.lower().strip()
    if key in INTENT_APPS:
        await shell(f"am start {INTENT_APPS[key]}")
        return f"opened {name}"
    pkgs = await packages()
    pkg = KNOWN_APPS.get(key)
    if pkg not in pkgs:
        pkg = None
        if "." in key and key in pkgs:
            pkg = key
        else:
            squashed = re.sub(r"[^a-z0-9]", "", key)
            matches = [p for p in pkgs if len(squashed) >= 3 and squashed in p.lower().replace(".", "")]
            matches.sort(key=len)
            pkg = matches[0] if matches else None
    if not pkg:
        raise PhoneError(f"Couldn't find an app called '{name}'. Try opening it from the home screen instead.")
    out = await shell(f"monkey -p {pkg} -c android.intent.category.LAUNCHER 1")
    if "No activities found" in out:
        raise PhoneError(f"{pkg} has no launchable screen")
    return f"opened {pkg}"


_SPECIAL = set("()<>|;&*\\~\"'`$!?#[]{}^")


async def type_text(text: str):
    if not text:
        return "nothing to type"
    if any(ord(c) > 127 for c in text):
        text = "".join(c for c in text if ord(c) < 128)
        note = " (emoji/non-English characters were skipped: adb can't type them)"
    else:
        note = ""
    for i in range(0, len(text), 80):
        part = text[i:i + 80]
        esc = "".join("\\" + c if c in _SPECIAL else c for c in part).replace(" ", "%s")
        await shell(f"input text {esc}")
    return "typed text" + note


async def swipe(direction: str):
    w, h = await screen_size()
    cx, cy = w // 2, h // 2
    paths = {"up": (cx, int(h * .75), cx, int(h * .3)), "down": (cx, int(h * .3), cx, int(h * .75)),
             "left": (int(w * .85), cy, int(w * .15), cy), "right": (int(w * .15), cy, int(w * .85), cy)}
    if direction not in paths:
        raise PhoneError("direction must be up/down/left/right")
    x1, y1, x2, y2 = paths[direction]
    await shell(f"input swipe {x1} {y1} {x2} {y2} 350")
    return f"swiped {direction}"


def _target(action, els):
    if "element" in action and action["element"] is not None:
        i = int(action["element"])
        if not 0 <= i < len(els):
            raise PhoneError(f"element [{i}] doesn't exist")
        return els[i]["x"], els[i]["y"]
    if "x" in action and "y" in action:
        return int(action["x"]), int(action["y"])
    raise PhoneError("tap needs an element number or x/y")


async def execute(action, els):
    t = action.get("type")
    if t == "tap":
        x, y = _target(action, els)
        await shell(f"input tap {x} {y}")
        return f"tapped ({x},{y})"
    if t == "long_press":
        x, y = _target(action, els)
        await shell(f"input swipe {x} {y} {x} {y} 900")
        return f"long-pressed ({x},{y})"
    if t == "type":
        if action.get("element") is not None:
            x, y = _target(action, els)
            await shell(f"input tap {x} {y}")
            await asyncio.sleep(0.4)
        res = await type_text(str(action.get("text", "")))
        if action.get("enter"):
            await shell("input keyevent 66")
        return res
    if t == "swipe":
        return await swipe(str(action.get("direction", "up")))
    if t == "key":
        k = str(action.get("key", "")).lower()
        if k not in KEYS:
            raise PhoneError(f"unknown key {k}")
        await shell(f"input keyevent {KEYS[k]}")
        return f"pressed {k}"
    if t == "open_app":
        return await open_app(str(action.get("name", "")))
    if t == "open_url":
        url = str(action.get("url", ""))
        if not re.match(r"^(https?|geo|tel|mailto):", url):
            raise PhoneError("only http(s), geo, tel and mailto links are allowed")
        await shell(f"am start -a android.intent.action.VIEW -d {_q(url)}")
        return "opened link"
    if t == "call":
        num = re.sub(r"[^0-9+*#]", "", str(action.get("number", "")))
        await shell(f"am start -a android.intent.action.CALL -d tel:{num}")
        return f"calling {num}"
    if t == "sms":
        num = re.sub(r"[^0-9+]", "", str(action.get("number", "")))
        await shell(f"am start -a android.intent.action.SENDTO -d sms:{num} --es sms_body {_q(action.get('text', ''))}")
        return "opened SMS compose screen (tap Send to send)"
    if t == "alarm":
        hour, minute = int(action.get("hour", 7)), int(action.get("minute", 0))
        label = _q(action.get("label", "KIE alarm"))
        await shell("am start -a android.intent.action.SET_ALARM "
                    f"--ei android.intent.extra.alarm.HOUR {hour} --ei android.intent.extra.alarm.MINUTES {minute} "
                    f"--es android.intent.extra.alarm.MESSAGE {label} --ez android.intent.extra.alarm.SKIP_UI true")
        return f"alarm set for {hour:02d}:{minute:02d}"
    if t == "wait":
        await asyncio.sleep(min(float(action.get("seconds", 2)), 10))
        return "waited"
    raise PhoneError(f"unknown action type '{t}'")


# ======================= safety =======================
RISKY_WORDS = re.compile(
    r"\b(send|pay|payment|purchase|buy|order|checkout|place order|delete|remove|uninstall|transfer|"
    r"confirm|post|publish|share|reset|erase|format|sign out|log ?out|subscribe|install|accept|allow|"
    r"grant|block|report|submit|withdraw|deposit|donate|call)\b", re.I)


def risk_reason(action, els):
    t = action.get("type")
    if t == "call":
        return "This will place a phone call."
    if action.get("risky"):
        return "The AI flagged this step as hard to undo."
    if t in ("tap", "long_press") and action.get("element") is not None:
        try:
            e = els[int(action["element"])]
        except (ValueError, IndexError):
            return None
        label = f"{e['text']} {e['desc']} {e['id'].replace('_', ' ')}"
        if RISKY_WORDS.search(label):
            return f'This taps "{(e["text"] or e["desc"] or e["id"]).strip()}".'
    if t == "key" and action.get("key") == "power":
        return "This presses the power button."
    return None


def describe_action(a, els):
    t = a.get("type")
    if t in ("tap", "long_press", "type") and a.get("element") is not None:
        try:
            e = els[int(a["element"])]
            target = e["text"] or e["desc"] or e["id"] or e["cls"]
        except (ValueError, IndexError):
            target = f"element {a.get('element')}"
        if t == "type":
            return f'Type "{a.get("text", "")}" into "{target}"'
        return f'{"Tap" if t == "tap" else "Long-press"} "{target}"'
    labels = {
        "tap": lambda: f"Tap at ({a.get('x')},{a.get('y')})",
        "type": lambda: f'Type "{a.get("text", "")}"',
        "swipe": lambda: f"Swipe {a.get('direction')}",
        "key": lambda: f"Press {a.get('key')}",
        "open_app": lambda: f"Open {a.get('name')}",
        "open_url": lambda: f"Open {a.get('url')}",
        "call": lambda: f"Call {a.get('number')}",
        "sms": lambda: f"Write SMS to {a.get('number')}",
        "alarm": lambda: f"Set alarm {a.get('hour')}:{int(a.get('minute', 0)):02d}",
        "wait": lambda: "Wait",
    }
    return labels.get(t, lambda: t or "?")()


# ======================= agent =======================
AGENT_PROMPT = """You are the phone-control agent of KIE, a personal assistant. You operate the user's Android phone one step at a time to accomplish their goal.
Each turn you receive: the goal, your previous steps with their results, the foreground app, and a numbered list of on-screen elements with their center coordinates.

Reply with ONLY one JSON object and nothing else:
{"thought": "<one short sentence>", "action": {...}}

Actions:
{"type":"tap","element":N}                    or {"type":"tap","x":X,"y":Y}
{"type":"long_press","element":N}
{"type":"type","text":"...","element":N,"enter":false}   (element = the text field to focus first; optional)
{"type":"swipe","direction":"up|down|left|right"}        ("up" scrolls to reveal content further down)
{"type":"key","key":"back|home|recents|enter|delete|volume_up|volume_down|mute|play_pause|next|previous"}
{"type":"open_app","name":"WhatsApp"}          (app name or package name)
{"type":"open_url","url":"https://..."}        (also geo:0,0?q=place for maps)
{"type":"call","number":"+1555..."}
{"type":"sms","number":"+1555...","text":"..."}   (opens the compose screen; tap Send afterwards)
{"type":"alarm","hour":7,"minute":30,"label":"..."}
{"type":"wait","seconds":2}
{"type":"ask_user","question":"..."}           (only for info only the user knows)
{"type":"done","summary":"what you did, or the answer to the user's question"}
{"type":"fail","reason":"why it can't be done"}

Rules:
- Prefer shortcuts (open_app, open_url, alarm, sms, call) over navigating menus by hand.
- Add "risky": true to any action that sends, posts, pays, buys, deletes, calls, changes security settings or can't be undone.
- If the screen did not change after an action, try a different approach. Never repeat the same action more than twice in a row.
- Never guess passwords, PINs, codes or payment details: use ask_user.
- If the goal is a question about the screen (e.g. "what's my last message?"), read the elements and answer with done.
- Use done as soon as the goal is achieved. Keep the summary short and natural, since it may be read aloud."""

RUNS: dict[str, "Run"] = {}


class Run:
    def __init__(self, goal, keys):
        self.id = uuid.uuid4().hex[:10]
        self.goal = goal
        self.keys = keys
        self.status = "running"   # running | confirm | question | done | failed | stopped
        self.steps = []
        self.pending = None
        self.result = None
        self.reply = None
        self.event = asyncio.Event()
        self.stop_requested = False
        self.created = time.time()

    def public(self):
        return {"id": self.id, "goal": self.goal, "status": self.status, "steps": self.steps[-30:],
                "pending": self.pending, "result": self.result}

    def log(self, text, kind="step"):
        self.steps.append({"t": round(time.time() - self.created, 1), "kind": kind, "text": text})

    async def wait_for_user(self, timeout=300):
        self.event.clear()
        if self.stop_requested:
            return None
        try:
            await asyncio.wait_for(self.event.wait(), timeout)
        except asyncio.TimeoutError:
            return None
        return self.reply


def parse_json(text):
    text = re.sub(r"^```(?:json)?|```$", "", text.strip(), flags=re.M).strip()
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        m = re.search(r"\{.*\}", text, re.S)
        if m:
            try:
                return json.loads(m.group(0))
            except json.JSONDecodeError:
                pass
    return None


async def start(goal, keys):
    # drop old finished runs
    for rid in [r.id for r in RUNS.values() if r.status in ("done", "failed", "stopped")
                and time.time() - r.created > 3600]:
        RUNS.pop(rid, None)
    run = Run(goal, keys)
    RUNS[run.id] = run
    asyncio.create_task(_agent(run))
    return run


async def _agent(run: Run):
    try:
        await _agent_loop(run)
    except llm.AllProvidersFailed as e:
        run.status, run.result = "failed", "AI providers unavailable: " + "; ".join(e.errors)
    except PhoneError as e:
        run.status, run.result = "failed", str(e)
    except Exception as e:  # never leave a run hanging
        run.status, run.result = "failed", f"Unexpected error: {type(e).__name__}: {e}"
    if run.status == "failed":
        run.log(run.result, "error")


async def _agent_loop(run: Run):
    await ensure_device()
    await shell("input keyevent 224")  # wake the screen if it's off
    confirm_mode = db.get_setting("phone_confirm", "risky")
    vision = bool(db.get_setting("phone_vision", False))
    history, last_sig, repeats = [], None, 0
    max_steps = int(env("PHONE_MAX_STEPS") or 25)

    for step in range(1, max_steps + 1):
        if run.stop_requested:
            run.status, run.result = "stopped", "Stopped."
            return
        els = await ui_elements()
        app = await current_app()
        user_text = (f"GOAL: {run.goal}\n\nPREVIOUS STEPS:\n" + ("\n".join(history[-15:]) or "(none yet)") +
                     f"\n\nFOREGROUND APP: {app}\n\nSCREEN ELEMENTS:\n{describe_elements(els)}\n\n"
                     f"Step {step} of {max_steps}. Reply with one JSON object.")
        content = user_text
        if vision:
            try:
                img = base64.b64encode(await screenshot_png()).decode()
                content = [{"type": "text", "text": user_text},
                           {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{img}"}}]
            except PhoneError:
                pass
        msgs = [{"role": "system", "content": AGENT_PROMPT}, {"role": "user", "content": content}]
        text, provider = await llm.complete(msgs, run.keys, vision=vision and isinstance(content, list))
        decision = parse_json(text)
        if not decision or not isinstance(decision.get("action"), dict):
            history.append(f"{step}. (your reply was not valid JSON: reply with ONE JSON object)")
            run.log("AI reply wasn't valid JSON, retrying…", "warn")
            continue
        action, thought = decision["action"], str(decision.get("thought", ""))[:200]
        t = action.get("type")

        if t == "done":
            run.status, run.result = "done", str(action.get("summary") or "Done.")
            run.log(run.result, "done")
            return
        if t == "fail":
            run.status, run.result = "failed", str(action.get("reason") or "Couldn't complete the task.")
            return
        if t == "ask_user":
            run.status, run.pending = "question", {"question": str(action.get("question", "?"))}
            run.log("Question: " + run.pending["question"], "ask")
            answer = await run.wait_for_user()
            run.pending = None
            if run.stop_requested or answer is None:
                run.status, run.result = "stopped", "Stopped (no answer)."
                return
            run.status = "running"
            history.append(f"{step}. asked user: {action.get('question')} → user answered: {answer}")
            continue

        label = describe_action(action, els)
        sig = json.dumps(action, sort_keys=True)
        repeats = repeats + 1 if sig == last_sig else 0
        last_sig = sig
        if repeats >= 2:
            history.append(f"{step}. {label} → BLOCKED: you already did this twice; try something else")
            run.log(f"Skipped repeated action: {label}", "warn")
            continue

        reason = risk_reason(action, els)
        if confirm_mode == "always" or (confirm_mode == "risky" and reason):
            run.status = "confirm"
            run.pending = {"action": label, "reason": reason or "You asked to approve every step.", "thought": thought}
            run.log(f"Waiting for approval: {label}", "ask")
            answer = await run.wait_for_user()
            run.pending = None
            if run.stop_requested or answer is None:
                run.status, run.result = "stopped", "Stopped (not approved)."
                return
            run.status = "running"
            if answer != "yes":
                history.append(f"{step}. {label} → user REJECTED this action. Do not retry it; "
                               "find another way or finish with done/fail.")
                run.log(f"Rejected: {label}", "warn")
                continue

        run.log(f"{label}  ·  {thought}" if thought else label)
        try:
            result = await execute(action, els)
        except PhoneError as e:
            result = f"ERROR: {e}"
            run.log(result, "warn")
        history.append(f"{step}. {label} → {result}")
        await asyncio.sleep(1.2)  # let the screen settle

    run.status, run.result = "failed", f"Gave up after {max_steps} steps."
