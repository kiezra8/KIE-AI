"""Paths, environment loading and small helpers shared by the server."""
import os
import secrets
import socket
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
ENV_PATH = ROOT / ".env"
load_dotenv(ENV_PATH)

DATA_DIR = ROOT / "data"
DATA_DIR.mkdir(exist_ok=True)
MODELS_DIR = ROOT / "models"
WEB_DIR = ROOT / "web"


def env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


def ensure_token() -> str:
    """Return APP_TOKEN, generating one (and saving it to .env) on first run."""
    tok = env("APP_TOKEN")
    if not tok:
        tok = secrets.token_urlsafe(18)
        with open(ENV_PATH, "a", encoding="utf-8") as f:
            f.write(f"\nAPP_TOKEN={tok}\n")
        os.environ["APP_TOKEN"] = tok
    return tok


def lan_ip() -> str:
    """Best guess at this PC's address on the local network."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))  # no packet is sent
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()
