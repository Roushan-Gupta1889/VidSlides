"""
VidSlides + Downloader Unified API for Hugging Face Spaces (Free Gradio SDK)

Serves all VidSlides REST + SSE endpoints, static /frames, PDF/PPTX export,
and YouTube MP4 downloader endpoints via FastAPI, with a Gradio UI mounted at /.
"""

from __future__ import annotations

import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import threading
import time
from typing import Any
from urllib.parse import quote
import uuid

try:
    import spaces  # type: ignore[import-not-found]
except ImportError:
    class _SpacesStub:
        @staticmethod
        def GPU(fn=None, **_kwargs):
            return (lambda f: f) if fn is None else fn

    spaces = _SpacesStub()

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
import gradio as gr
from PIL import Image
import uvicorn
import yt_dlp

START_TIME = time.monotonic()

STORAGE_ROOT = Path(os.environ.get("VIDSLIDES_TMP_DIR") or (Path(tempfile.gettempdir()) / "vidslides"))
VIDEOS_DIR = STORAGE_ROOT / "videos"
FRAMES_DIR = STORAGE_ROOT / "frames"
EXPORTS_DIR = STORAGE_ROOT / "exports"
DOWNLOADS_DIR = STORAGE_ROOT / "downloads"
COOKIES_DIR = STORAGE_ROOT / "cookies"
ENV_COOKIES_FILE = STORAGE_ROOT / "cookies_env.txt"

for _d in (VIDEOS_DIR, FRAMES_DIR, EXPORTS_DIR, DOWNLOADS_DIR, COOKIES_DIR):
    _d.mkdir(parents=True, exist_ok=True)

CPU_COUNT = os.cpu_count() or 2
FFMPEG_CONCURRENCY = max(1, min(8, int(os.environ.get("FFMPEG_CONCURRENCY") or (2 if CPU_COUNT <= 2 else min(6, CPU_COUNT)))))
SLIDE_MAX_HEIGHT = int(os.environ.get("SLIDE_MAX_HEIGHT") or 720)
CONCURRENT_FRAGMENTS = max(1, min(16, int(os.environ.get("YTDLP_CONCURRENT_FRAGMENTS") or 8)))
JOB_TTL_SECONDS = 3600
DOWNLOAD_TTL_SECONDS = 1800

SUPPORTED_BROWSERS = ["brave", "chrome", "chromium", "edge", "firefox", "opera", "safari", "vivaldi"]

YOUTUBE_PATTERNS = [
    re.compile(r"(?:youtube\.com/watch\?v=)([a-zA-Z0-9_-]{11})"),
    re.compile(r"(?:youtu\.be/)([a-zA-Z0-9_-]{11})"),
    re.compile(r"(?:youtube\.com/embed/)([a-zA-Z0-9_-]{11})"),
    re.compile(r"(?:youtube\.com/shorts/)([a-zA-Z0-9_-]{11})"),
    re.compile(r"(?:youtube\.com/live/)([a-zA-Z0-9_-]{11})"),
    re.compile(r"[?&]v=([a-zA-Z0-9_-]{11})"),
]


# ── Helpers: URLs, Formatting, Binaries, Auth ─────────────────────────────────

def extract_video_id(url: str | None) -> str | None:
    if not url or not isinstance(url, str):
        return None
    trimmed = url.strip()
    for pat in YOUTUBE_PATTERNS:
        m = pat.search(trimmed)
        if m:
            return m.group(1)
    return None


def build_canonical_url(video_id: str) -> str:
    return f"https://www.youtube.com/watch?v={video_id}"


def format_timestamp(seconds: float) -> str:
    s = max(0, int(seconds))
    h, rem = divmod(s, 3600)
    m, sec = divmod(rem, 60)
    return f"{h}:{m:02d}:{sec:02d}" if h > 0 else f"{m}:{sec:02d}"


def format_duration(seconds: float | None) -> str:
    if not seconds:
        return "—"
    return format_timestamp(seconds)


def format_bytes(num_bytes: int | None) -> str:
    if not num_bytes:
        return "—"
    units = ["B", "KB", "MB", "GB"]
    idx = 0
    val = float(num_bytes)
    while val >= 1024 and idx < len(units) - 1:
        val /= 1024.0
        idx += 1
    return f"{val:.0f} {units[idx]}" if (val >= 10 or idx == 0) else f"{val:.1f} {units[idx]}"


def sanitize_filename(name: str | None, max_len: int = 120) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|]', "", name or "video")
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return (cleaned[:max_len] or "video")


def get_ffmpeg_bin() -> str | None:
    found = shutil.which("ffmpeg")
    if found:
        return found
    # Local fallback if running inside VidSlides repo on Windows
    local_static = Path(__file__).resolve().parent.parent / "server" / "node_modules" / "ffmpeg-static" / ("ffmpeg.exe" if os.name == "nt" else "ffmpeg")
    if local_static.is_file():
        return str(local_static)
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return None


def get_env_cookies_path() -> str | None:
    direct = os.environ.get("YTDLP_COOKIES_PATH", "").strip()
    if direct and Path(direct).is_file():
        return direct
    b64 = os.environ.get("YTDLP_COOKIES_B64", "").strip()
    if b64:
        if not ENV_COOKIES_FILE.is_file():
            decoded = base64.b64decode(b64).decode("utf-8", errors="replace")
            if decoded.strip():
                ENV_COOKIES_FILE.write_text(decoded, encoding="utf-8")
        if ENV_COOKIES_FILE.is_file():
            return str(ENV_COOKIES_FILE)
    return None


def write_temp_cookies(cookies_content: str | None) -> str | None:
    if not cookies_content or not isinstance(cookies_content, str) or not cookies_content.strip():
        return None
    p = COOKIES_DIR / f"req_{int(time.time() * 1000)}_{uuid.uuid4().hex[:6]}.txt"
    p.write_text(cookies_content, encoding="utf-8")
    return str(p)


def cleanup_file(file_path: str | Path | None) -> None:
    if not file_path:
        return
    try:
        p = Path(file_path)
        if p.is_file():
            p.unlink()
    except Exception:
        pass


def resolve_request_auth(auth_raw: Any) -> tuple[dict[str, Any], str | None]:
    if isinstance(auth_raw, str):
        try:
            auth_raw = json.loads(auth_raw)
        except Exception:
            auth_raw = {}
    auth = dict(auth_raw) if isinstance(auth_raw, dict) else {}
    temp_cookies = None
    if auth.get("cookiesContent"):
        temp_cookies = write_temp_cookies(auth.pop("cookiesContent"))
        if temp_cookies:
            auth["cookiesFile"] = temp_cookies
    return auth, temp_cookies


# ── yt-dlp Cookieless-First Client Waterfall ──────────────────────────────────

def get_extraction_strategies(auth: dict[str, Any] | None) -> list[dict[str, Any]]:
    strategies: list[dict[str, Any]] = []
    if auth and (auth.get("browser") in SUPPORTED_BROWSERS or (auth.get("cookiesFile") and Path(str(auth["cookiesFile"])).is_file())):
        strategies.append({"name": "request-auth", "client": None, "use_request_auth": True, "use_env_cookies": False})

    strategies.extend([
        {"name": "default", "client": None, "use_request_auth": False, "use_env_cookies": False},
        {"name": "tv_samsung", "client": "tv_samsung", "use_request_auth": False, "use_env_cookies": False},
        {"name": "android_vr", "client": "android_vr", "use_request_auth": False, "use_env_cookies": False},
        {"name": "web_embedded", "client": "web_embedded", "use_request_auth": False, "use_env_cookies": False},
    ])

    if get_env_cookies_path():
        strategies.append({"name": "default+env-cookies", "client": None, "use_request_auth": False, "use_env_cookies": True})
    return strategies


def is_permanent_yt_error(msg: str) -> bool:
    low = msg.lower()
    return any(tok in low for tok in (
        "private video",
        "this video is unavailable",
        "video unavailable",
        "has been removed by the uploader",
        "invalid youtube url",
    ))


def format_yt_error(raw: str, fallback: str) -> str:
    low = raw.lower()
    if "private video" in low or "video is unavailable" in low or "video unavailable" in low:
        return "This YouTube video is private or unavailable."
    if "sign in to confirm" in low or "not a bot" in low:
        return "YouTube blocked this request with a bot check across all clients. Configure YTDLP_COOKIES_B64 or upload cookies."
    return fallback


def build_ydl_opts(strategy: dict[str, Any], auth: dict[str, Any] | None, extra: dict[str, Any] | None = None) -> dict[str, Any]:
    opts: dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "retries": 3,
        "fragment_retries": 5,
        "socket_timeout": 60,
        "concurrent_fragment_downloads": CONCURRENT_FRAGMENTS,
        "js_runtimes": {"deno": {"path": None}, "node": {"path": None}},
    }

    ffmpeg_bin = get_ffmpeg_bin()
    if ffmpeg_bin:
        opts["ffmpeg_location"] = str(Path(ffmpeg_bin).parent)

    proxy = os.environ.get("YTDLP_PROXY", "").strip()
    if proxy:
        opts["proxy"] = proxy

    if strategy.get("client"):
        opts["extractor_args"] = {"youtube": {"player_client": [strategy["client"]]}}

    if strategy.get("use_request_auth") and auth:
        browser = str(auth.get("browser", "")).lower()
        cookies_file = auth.get("cookiesFile")
        if browser in SUPPORTED_BROWSERS:
            opts["cookiesfrombrowser"] = (browser,)
        elif cookies_file and Path(str(cookies_file)).is_file():
            opts["cookiefile"] = str(cookies_file)
    elif strategy.get("use_env_cookies"):
        env_cookies = get_env_cookies_path()
        if env_cookies:
            opts["cookiefile"] = env_cookies

    if extra:
        opts.update(extra)
    return opts


def run_ytdlp_waterfall(auth: dict[str, Any] | None, fn, label: str = "yt-dlp"):
    last_err: Exception | None = None
    for strat in get_extraction_strategies(auth):
        try:
            return fn(strat)
        except Exception as exc:
            last_err = exc
            print(f"[{label}] strategy={strat['name']} failed: {str(exc)[:180]}")
            if is_permanent_yt_error(str(exc)):
                raise
    raise last_err or RuntimeError("All yt-dlp strategies failed")


# ── Core Services: Meta, Video-Only Download, Frame Extraction, Dedup ─────────

def get_raw_video_info(url: str, auth: dict[str, Any] | None = None) -> dict[str, Any]:
    def _attempt(strat: dict[str, Any]):
        opts = build_ydl_opts(strat, auth, {"skip_download": True})
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
            if not info:
                raise RuntimeError("Empty metadata response")
            return info

    try:
        return run_ytdlp_waterfall(auth, _attempt, "videoService:meta")
    except Exception as exc:
        raise RuntimeError(format_yt_error(str(exc), "Failed to fetch video metadata. Check if the URL is valid.")) from exc


def get_video_meta(url: str, auth: dict[str, Any] | None = None) -> dict[str, Any]:
    info = get_raw_video_info(url, auth)
    return {
        "videoId": info.get("id"),
        "title": info.get("title") or "Untitled Video",
        "duration": info.get("duration") or 0,
        "thumbnail": info.get("thumbnail"),
        "uploader": info.get("uploader") or info.get("channel") or "Unknown",
    }


def get_tier(duration_seconds: float) -> dict[str, Any]:
    if duration_seconds <= 1800:
        return {"level": 1, "label": "Short", "chunks": 1, "estimatedTime": "1-3 min"}
    if duration_seconds <= 7200:
        return {"level": 2, "label": "Medium", "chunks": math.ceil(duration_seconds / 1800), "estimatedTime": "5-15 min"}
    if duration_seconds <= 21600:
        return {"level": 3, "label": "Long", "chunks": math.ceil(duration_seconds / 3600), "estimatedTime": "10-30 min"}
    return {"level": 4, "label": "Ultra Long", "chunks": math.ceil(duration_seconds / 3600), "estimatedTime": "20-60 min"}


def clean_stale_video_files(video_id: str) -> None:
    for entry in VIDEOS_DIR.glob(f"{video_id}*"):
        if entry.name != f"{video_id}.mp4":
            cleanup_file(entry)


def download_video_for_slides(url: str, video_id: str, auth: dict[str, Any] | None = None, on_progress=None) -> Path:
    out_path = VIDEOS_DIR / f"{video_id}.mp4"
    if out_path.is_file() and out_path.stat().st_size > 0:
        if on_progress:
            on_progress({"percent": 100.0, "size": None, "speed": None, "eta": None})
        return out_path

    fmt = (
        f"bestvideo[height<={SLIDE_MAX_HEIGHT}][vcodec^=avc1][ext=mp4]/"
        f"bestvideo[height<={SLIDE_MAX_HEIGHT}][ext=mp4]/"
        f"best[height<={SLIDE_MAX_HEIGHT}][ext=mp4]/"
        f"best[height<={SLIDE_MAX_HEIGHT}]/best"
    )
    out_tmpl = str(VIDEOS_DIR / f"{video_id}.%(ext)s")

    def _attempt(strat: dict[str, Any]) -> Path:
        clean_stale_video_files(video_id)
        if out_path.is_file() and out_path.stat().st_size == 0:
            cleanup_file(out_path)

        last_pct = {"val": -1}

        def hook(d: dict[str, Any]) -> None:
            if d.get("status") == "downloading" and on_progress:
                total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                done = d.get("downloaded_bytes") or 0
                pct = (done / total * 100.0) if total else 0.0
                if int(pct) != last_pct["val"]:
                    last_pct["val"] = int(pct)
                    eta_s = d.get("eta")
                    spd = d.get("speed")
                    on_progress({
                        "percent": pct,
                        "size": format_bytes(total) if total else None,
                        "speed": f"{format_bytes(int(spd))}/s" if spd else None,
                        "eta": format_timestamp(eta_s) if eta_s else None,
                    })

        opts = build_ydl_opts(strat, auth, {
            "format": fmt,
            "outtmpl": out_tmpl,
            "nopart": True,
            "progress_hooks": [hook],
        })
        with yt_dlp.YoutubeDL(opts) as ydl:
            ydl.extract_info(url, download=True)

        if not out_path.is_file():
            for alt_ext in (".mkv", ".webm"):
                alt = VIDEOS_DIR / f"{video_id}{alt_ext}"
                if alt.is_file() and alt.stat().st_size > 0:
                    alt.rename(out_path)
                    break

        if not out_path.is_file() or out_path.stat().st_size == 0:
            raise RuntimeError("Downloaded file missing after yt-dlp finished")
        return out_path

    try:
        return run_ytdlp_waterfall(auth, _attempt, "videoService:dl")
    except Exception as exc:
        clean_stale_video_files(video_id)
        raise RuntimeError(format_yt_error(str(exc), "Failed to download video")) from exc


def extract_single_frame(ffmpeg_bin: str, video_path: Path, output_file: Path, seconds: float) -> bool:
    cmd = [
        ffmpeg_bin,
        "-threads", "1",
        "-ss", str(seconds),
        "-i", str(video_path),
        "-vframes", "1",
        "-q:v", "3",
        "-y",
        str(output_file),
    ]
    res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=25)
    return res.returncode == 0 and output_file.is_file() and output_file.stat().st_size > 0


def run_scene_detection(ffmpeg_bin: str, video_path: Path, output_dir: Path, video_id: str, threshold: float = 0.15) -> list[dict[str, Any]]:
    prefix = "sc_"
    out_pattern = str(output_dir / f"{prefix}%04d.jpg")
    cmd = [
        ffmpeg_bin,
        "-threads", str(min(4, CPU_COUNT)),
        "-i", str(video_path),
        "-vf", f"fps=2,select='gt(scene\\,{threshold})',showinfo",
        "-vsync", "vfr",
        "-q:v", "3",
        "-y",
        out_pattern,
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, errors="replace", timeout=300)
    timestamps: list[float] = []
    for line in (proc.stderr or "").splitlines():
        m = re.search(r"pts_time:([\d.]+)", line)
        if m:
            timestamps.append(float(m.group(1)))

    files = sorted(f for f in output_dir.iterdir() if f.name.startswith(prefix) and f.suffix == ".jpg")
    slides = []
    for i, file_path in enumerate(files):
        ts = timestamps[i] if i < len(timestamps) else float(i * 30)
        slides.append({
            "image": f"/frames/{video_id}/{file_path.name}",
            "timestamp": format_timestamp(ts),
            "timestampSeconds": ts,
            "filePath": str(file_path),
            "isGapFill": False,
        })
    return slides


def extract_timestamps_parallel(
    ffmpeg_bin: str,
    video_path: Path,
    output_dir: Path,
    video_id: str,
    timestamps: list[float],
    prefix: str,
    is_gap_fill: bool = False,
    on_progress=None,
) -> list[dict[str, Any]]:
    slides: list[dict[str, Any]] = []
    total = len(timestamps)
    if total == 0:
        return slides

    done_count = 0
    with ThreadPoolExecutor(max_workers=FFMPEG_CONCURRENCY) as pool:
        future_map = {}
        for idx, t in enumerate(timestamps):
            fn = f"{prefix}{idx + 1:04d}.jpg"
            out_file = output_dir / fn
            fut = pool.submit(extract_single_frame, ffmpeg_bin, video_path, out_file, t)
            future_map[fut] = (idx, t, fn, out_file)

        for fut in as_completed(future_map):
            _, t, fn, out_file = future_map[fut]
            done_count += 1
            try:
                if fut.result():
                    slides.append({
                        "image": f"/frames/{video_id}/{fn}",
                        "timestamp": format_timestamp(t),
                        "timestampSeconds": t,
                        "filePath": str(out_file),
                        "isGapFill": is_gap_fill,
                    })
            except Exception:
                pass
            if on_progress and (done_count % FFMPEG_CONCURRENCY == 0 or done_count == total):
                on_progress({"percent": round(done_count / total * 100), "message": f"Extracted {len(slides)}/{total} frames"})

    slides.sort(key=lambda s: s["timestampSeconds"])
    return slides


def extract_frames(video_path: Path, video_id: str, duration: float, on_progress=None) -> list[dict[str, Any]]:
    ffmpeg_bin = get_ffmpeg_bin()
    if not ffmpeg_bin:
        raise RuntimeError("ffmpeg binary not found on server")

    out_dir = FRAMES_DIR / video_id
    if out_dir.exists():
        for f in out_dir.iterdir():
            cleanup_file(f)
    else:
        out_dir.mkdir(parents=True, exist_ok=True)

    effective_dur = max(1.0, float(duration or 0))
    if effective_dur <= 600:
        if on_progress:
            on_progress({"percent": 15, "message": "Detecting scene changes..."})
        slides = run_scene_detection(ffmpeg_bin, video_path, out_dir, video_id)
        if on_progress:
            on_progress({"percent": 65, "message": f"Detected {len(slides)} scene frames"})

        expected_min = max(5, int((effective_dur / 60.0) * 1.5))
        if len(slides) < expected_min and effective_dur > 60:
            gap, interval = 45.0, 20.0
            sample_times: list[float] = []
            first_t = slides[0]["timestampSeconds"] if slides else effective_dur
            if first_t > gap:
                t = 10.0
                while t < first_t - 5:
                    sample_times.append(t)
                    t += interval
            for i in range(len(slides) - 1):
                if slides[i + 1]["timestampSeconds"] - slides[i]["timestampSeconds"] > gap:
                    t = slides[i]["timestampSeconds"] + 10.0
                    while t < slides[i + 1]["timestampSeconds"] - 5:
                        sample_times.append(t)
                        t += interval
            last_t = slides[-1]["timestampSeconds"] if slides else 0.0
            if effective_dur - last_t > gap:
                t = last_t + interval
                while t < effective_dur - 5:
                    sample_times.append(t)
                    t += interval

            if sample_times:
                gap_slides = extract_timestamps_parallel(ffmpeg_bin, video_path, out_dir, video_id, sample_times, "gap_", is_gap_fill=True)
                slides = sorted([*slides, *gap_slides], key=lambda s: s["timestampSeconds"])

        if not slides:
            timestamps = [float(t) for t in range(5, max(6, int(effective_dur) - 5), 15)] or [min(1.0, effective_dur / 2)]
            slides = extract_timestamps_parallel(ffmpeg_bin, video_path, out_dir, video_id, timestamps, "f_", on_progress=on_progress)
    else:
        interval = 30 if effective_dur > 3600 else 15
        timestamps = [float(t) for t in range(5, max(6, int(effective_dur) - 5), interval)]
        slides = extract_timestamps_parallel(ffmpeg_bin, video_path, out_dir, video_id, timestamps, "f_", on_progress=on_progress)

    if not slides:
        raise RuntimeError("Could not extract any slides from this video.")
    return slides


def _thumb_bytes(file_path: str) -> bytes | None:
    try:
        with Image.open(file_path) as im:
            return im.convert("L").resize((16, 16), Image.Resampling.BILINEAR).tobytes()
    except Exception:
        return None


def _similarity(buf_a: bytes | None, buf_b: bytes | None) -> float:
    if not buf_a or not buf_b or len(buf_a) != len(buf_b):
        return 0.0
    diff = sum(abs(a - b) for a, b in zip(buf_a, buf_b))
    return 1.0 - (diff / (255.0 * len(buf_a)))


def remove_duplicates(slides: list[dict[str, Any]], threshold: float = 0.92, on_progress=None) -> list[dict[str, Any]]:
    if len(slides) <= 1:
        return slides
    kept = [slides[0]]
    last_buf = _thumb_bytes(slides[0]["filePath"])
    total = len(slides) - 1

    for i in range(1, len(slides)):
        cur_buf = _thumb_bytes(slides[i]["filePath"])
        sim = _similarity(last_buf, cur_buf)
        thresh = 0.98 if slides[i].get("isGapFill") else threshold
        if sim < thresh:
            kept.append(slides[i])
            last_buf = cur_buf
        else:
            cleanup_file(slides[i]["filePath"])

        if on_progress and (i % 15 == 0 or i == total):
            on_progress({"percent": round(i / total * 100), "kept": len(kept)})

    return kept


# ── PDF & PPTX Exports ────────────────────────────────────────────────────────

def generate_pdf(slides: list[dict[str, Any]], title: str, export_id: str) -> Path:
    from fpdf import FPDF

    out_path = EXPORTS_DIR / f"{export_id}.pdf"
    pdf = FPDF(orientation="L", unit="pt", format="A4")
    pdf.set_auto_page_break(False)

    # Title page
    pdf.add_page()
    pdf.set_font("Helvetica", "B", 24)
    pdf.set_text_color(51, 51, 51)
    safe_title = title.encode("latin-1", "replace").decode("latin-1")
    pdf.set_xy(20, 200)
    pdf.multi_cell(pdf.w - 40, 32, safe_title, align="C")
    pdf.set_font("Helvetica", "", 13)
    pdf.set_text_color(136, 136, 136)
    pdf.set_xy(20, 270)
    pdf.cell(pdf.w - 40, 20, f"{len(slides)} slides - Generated by VidSlides", align="C")

    page_w = pdf.w - 40
    page_h = pdf.h - 40
    for slide in slides:
        img_path = Path(slide["filePath"])
        if not img_path.is_file():
            continue
        pdf.add_page()
        with Image.open(img_path) as im:
            iw, ih = im.size
        scale = min(page_w / iw, page_h / ih)
        w, h = iw * scale, ih * scale
        x = (pdf.w - w) / 2
        y = (pdf.h - h) / 2
        pdf.image(str(img_path), x=x, y=y, w=w, h=h)

    pdf.output(str(out_path))
    return out_path


def generate_ppt(slides: list[dict[str, Any]], title: str, export_id: str) -> Path:
    from pptx import Presentation
    from pptx.dml.color import RGBColor
    from pptx.util import Inches, Pt

    out_path = EXPORTS_DIR / f"{export_id}.pptx"
    prs = Presentation()
    prs.slide_width = Inches(13.333)
    prs.slide_height = Inches(7.5)
    blank = prs.slide_layouts[6]

    # Title slide
    tslide = prs.slides.add_slide(blank)
    fill = tslide.background.fill
    fill.solid()
    fill.fore_color.rgb = RGBColor(10, 10, 15)
    tb = tslide.shapes.add_textbox(Inches(0.6), Inches(2.2), Inches(12.1), Inches(1.5))
    tf = tb.text_frame
    tf.word_wrap = True
    p = tf.paragraphs[0]
    p.text = title
    p.font.size = Pt(32)
    p.font.color.rgb = RGBColor(241, 245, 249)

    sb = tslide.shapes.add_textbox(Inches(0.6), Inches(3.7), Inches(12.1), Inches(0.8))
    sp = sb.text_frame.paragraphs[0]
    sp.text = f"{len(slides)} slides · Generated by VidSlides"
    sp.font.size = Pt(14)
    sp.font.color.rgb = RGBColor(148, 163, 184)

    for idx, slide in enumerate(slides):
        img_path = Path(slide["filePath"])
        cslide = prs.slides.add_slide(blank)
        if img_path.is_file():
            with Image.open(img_path) as im:
                iw, ih = im.size
            max_w, max_h = 13.333, 7.5
            scale = min(max_w / iw, max_h / ih)
            w_in, h_in = Inches(iw * scale), Inches(ih * scale)
            left = Inches((max_w - iw * scale) / 2)
            top = Inches((max_h - ih * scale) / 2)
            cslide.shapes.add_picture(str(img_path), left, top, width=w_in, height=h_in)

        tag = cslide.shapes.add_textbox(Inches(10.5), Inches(6.8), Inches(2.5), Inches(0.4))
        tp = tag.text_frame.paragraphs[0]
        tp.text = f"⏱ {slide.get('timestamp', '')}"
        tp.font.size = Pt(10)
        tp.font.color.rgb = RGBColor(180, 180, 180)

        num = cslide.shapes.add_textbox(Inches(0.3), Inches(6.8), Inches(1.5), Inches(0.4))
        np = num.text_frame.paragraphs[0]
        np.text = f"{idx + 1} / {len(slides)}"
        np.font.size = Pt(9)
        np.font.color.rgb = RGBColor(136, 136, 136)

    prs.save(str(out_path))
    return out_path


# ── In-Memory Job Registries & Background Cleanup ─────────────────────────────

results_cache: dict[str, dict[str, Any]] = {}
pending_slide_jobs: dict[str, dict[str, Any]] = {}
slide_jobs_by_id: dict[str, dict[str, Any]] = {}
downloader_jobs: dict[str, dict[str, Any]] = {}
jobs_lock = threading.Lock()


def has_cached_frames(result: dict[str, Any] | None) -> bool:
    if not result or not result.get("slides"):
        return False
    first_img = result["slides"][0].get("image")
    if not first_img:
        return False
    return (FRAMES_DIR / result["videoId"] / Path(first_img).name).is_file()


def public_slide_job(job: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": job["id"],
        "videoId": job["videoId"],
        "status": job["status"],
        "cached": job["cached"],
        "meta": job["meta"],
        "tier": job["tier"],
        "progress": job["progress"],
        "result": job["result"],
        "error": job["error"],
    }


def public_dl_job(job: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": job["id"],
        "url": job["url"],
        "quality": job["quality"],
        "titleHint": job["titleHint"],
        "status": job["status"],
        "progress": job["progress"],
        "file": job["file"],
        "error": job["error"],
        "createdAt": job["createdAt"],
    }


def _notify_job(job: dict[str, Any], payload: dict[str, Any]) -> None:
    job["updatedAt"] = time.time()
    for loop, q in list(job["subscribers"]):
        try:
            loop.call_soon_threadsafe(q.put_nowait, payload)
        except Exception:
            pass


def _run_slide_job(job: dict[str, Any], canonical_url: str, auth: dict[str, Any], temp_cookies: str | None) -> None:
    video_id = job["videoId"]
    try:
        job["status"] = "preflight"
        job["progress"] = {"step": "Checking video...", "percent": 10, "message": "", "phase": "preflight"}
        _notify_job(job, public_slide_job(job))

        meta = get_video_meta(canonical_url, auth)
        job["meta"] = meta
        job["tier"] = get_tier(meta["duration"])

        job["status"] = "downloading"
        job["progress"] = {"step": "Downloading video...", "percent": 15, "message": f"{job['tier']['label']} video", "phase": "downloading"}
        _notify_job(job, public_slide_job(job))

        def on_dl(dl):
            pct = min(50, max(15, round(15 + (dl.get("percent") or 0) * 0.35)))
            parts = [p for p in (dl.get("size"), dl.get("speed"), f"ETA {dl['eta']}" if dl.get("eta") else None) if p]
            job["progress"] = {
                "step": f"Downloading video... {round(dl.get('percent') or 0)}%",
                "percent": pct,
                "message": " · ".join(parts),
                "phase": "downloading",
            }
            _notify_job(job, public_slide_job(job))

        video_path = download_video_for_slides(canonical_url, video_id, auth, on_progress=on_dl)

        job["status"] = "extracting"
        job["progress"] = {"step": "Extracting key frames...", "percent": 52, "message": "", "phase": "extracting"}
        _notify_job(job, public_slide_job(job))

        def on_ext(ex):
            pct = min(82, max(52, round(52 + (ex.get("percent") or 0) * 0.3)))
            job["progress"] = {
                "step": "Extracting key frames...",
                "percent": pct,
                "message": ex.get("message", ""),
                "phase": "extracting",
            }
            _notify_job(job, public_slide_job(job))

        raw_frames = extract_frames(video_path, video_id, meta["duration"], on_progress=on_ext)

        job["status"] = "deduplicating"
        job["progress"] = {"step": "Removing duplicates...", "percent": 84, "message": f"Comparing {len(raw_frames)} frames...", "phase": "deduplicating"}
        _notify_job(job, public_slide_job(job))

        def on_dd(dd):
            pct = min(97, max(84, round(84 + (dd.get("percent") or 0) * 0.13)))
            job["progress"] = {
                "step": "Removing duplicates...",
                "percent": pct,
                "message": f"{dd.get('kept', 0)} unique slides so far",
                "phase": "deduplicating",
            }
            _notify_job(job, public_slide_job(job))

        slides = remove_duplicates(raw_frames, 0.92, on_progress=on_dd)
        result = {
            "videoId": video_id,
            "meta": {
                "title": meta["title"],
                "duration": meta["duration"],
                "thumbnail": meta["thumbnail"],
                "uploader": meta["uploader"],
            },
            "slides": [
                {"image": s["image"], "timestamp": s["timestamp"], "timestampSeconds": s["timestampSeconds"]}
                for s in slides
            ],
            "totalSlides": len(slides),
            "processedAt": datetime.now(timezone.utc).isoformat(),
        }

        with jobs_lock:
            results_cache[video_id] = result

        cleanup_file(VIDEOS_DIR / f"{video_id}.mp4")

        job["status"] = "finished"
        job["result"] = result
        job["progress"] = {"step": "Complete!", "percent": 100, "message": "", "phase": "finished"}
        _notify_job(job, public_slide_job(job))
    except Exception as exc:
        job["status"] = "error"
        job["error"] = str(exc) or "Failed to process video"
        job["progress"] = {"step": "Failed", "percent": 0, "message": job["error"], "phase": "error"}
        _notify_job(job, public_slide_job(job))
    finally:
        with jobs_lock:
            pending_slide_jobs.pop(video_id, None)
        cleanup_file(temp_cookies)
        job["done_event"].set()


def get_or_start_slide_job(video_id: str, canonical_url: str, auth: dict[str, Any], temp_cookies: str | None) -> dict[str, Any]:
    with jobs_lock:
        if video_id in results_cache:
            cached_res = results_cache[video_id]
            if has_cached_frames(cached_res):
                cleanup_file(temp_cookies)
                jid = uuid.uuid4().hex
                job = {
                    "id": jid,
                    "videoId": video_id,
                    "status": "finished",
                    "cached": True,
                    "meta": cached_res["meta"],
                    "tier": get_tier(cached_res["meta"]["duration"]),
                    "progress": {"step": "Complete!", "percent": 100, "message": "Loaded from cache", "phase": "finished"},
                    "result": cached_res,
                    "error": None,
                    "subscribers": set(),
                    "done_event": threading.Event(),
                    "updatedAt": time.time(),
                }
                job["done_event"].set()
                slide_jobs_by_id[jid] = job
                return job
            results_cache.pop(video_id, None)

        if video_id in pending_slide_jobs:
            cleanup_file(temp_cookies)
            return pending_slide_jobs[video_id]

        jid = uuid.uuid4().hex
        job = {
            "id": jid,
            "videoId": video_id,
            "status": "queued",
            "cached": False,
            "meta": None,
            "tier": None,
            "progress": {"step": "Starting...", "percent": 5, "message": "", "phase": "queued"},
            "result": None,
            "error": None,
            "subscribers": set(),
            "done_event": threading.Event(),
            "updatedAt": time.time(),
        }
        pending_slide_jobs[video_id] = job
        slide_jobs_by_id[jid] = job

    t = threading.Thread(target=_run_slide_job, args=(job, canonical_url, auth, temp_cookies), daemon=True)
    t.start()
    return job


def _run_cleanup_loop() -> None:
    while True:
        time.sleep(1800)
        now = time.time()
        for folder, ttl in ((VIDEOS_DIR, JOB_TTL_SECONDS), (FRAMES_DIR, JOB_TTL_SECONDS), (EXPORTS_DIR, JOB_TTL_SECONDS), (DOWNLOADS_DIR, DOWNLOAD_TTL_SECONDS), (COOKIES_DIR, DOWNLOAD_TTL_SECONDS)):
            if not folder.exists():
                continue
            for entry in folder.iterdir():
                try:
                    if now - entry.stat().st_mtime > ttl:
                        if entry.is_dir():
                            shutil.rmtree(entry, ignore_errors=True)
                        else:
                            entry.unlink(missing_ok=True)
                except Exception:
                    pass
        with jobs_lock:
            for reg in (slide_jobs_by_id, downloader_jobs):
                stale = [k for k, v in reg.items() if v["status"] in ("finished", "error") and now - v.get("updatedAt", now) > JOB_TTL_SECONDS]
                for k in stale:
                    reg.pop(k, None)


threading.Thread(target=_run_cleanup_loop, daemon=True).start()


# ── FastAPI App + Routes ──────────────────────────────────────────────────────

app = FastAPI(title="VidSlides & Downloader API", version="1.1.0")


def _cors_origins() -> list[str]:
    raw = os.environ.get("CORS_ORIGINS", "").strip()
    if raw == "*":
        return ["*"]
    defaults = [
        "http://localhost:5173",
        "http://localhost:3000",
        "http://127.0.0.1:5173",
        "http://127.0.0.1:3000",
    ]
    extra = [o.strip().rstrip("/") for o in raw.split(",") if o.strip()]
    return list(dict.fromkeys(defaults + extra))


_origins = _cors_origins()
app.add_middleware(
    CORSMiddleware,
    allow_origins=_origins,
    allow_credentials=(_origins != ["*"]),
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(HTTPException)
async def http_exception_handler(_req: Request, exc: HTTPException):
    detail = exc.detail if isinstance(exc.detail, str) else "Request failed"
    return JSONResponse(status_code=exc.status_code, content={"success": False, "error": {"message": detail}})


app.mount("/frames", StaticFiles(directory=str(FRAMES_DIR)), name="frames")


@app.get("/api/health")
def health():
    return {
        "status": "ok",
        "service": "VidSlides API",
        "version": "1.1.0",
        "uptime": round(time.monotonic() - START_TIME, 3),
    }


@app.post("/api/preflight")
def preflight(body: dict[str, Any]):
    video_url = body.get("videoUrl")
    video_id = extract_video_id(video_url)
    if not video_id:
        raise HTTPException(status_code=400, detail="Please enter a valid YouTube URL")

    auth, temp_cookies = resolve_request_auth(body.get("auth"))
    try:
        with jobs_lock:
            cached_res = results_cache.get(video_id)
            is_cached = bool(cached_res and has_cached_frames(cached_res))
            if cached_res and not is_cached:
                results_cache.pop(video_id, None)

        meta = get_video_meta(build_canonical_url(video_id), auth)
        return {
            "success": True,
            "videoId": video_id,
            "cached": is_cached,
            "meta": {
                "title": meta["title"],
                "duration": meta["duration"],
                "thumbnail": meta["thumbnail"],
                "uploader": meta["uploader"],
            },
            "tier": get_tier(meta["duration"]),
        }
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    finally:
        cleanup_file(temp_cookies)


@app.post("/api/extract/start")
def extract_start(body: dict[str, Any]):
    video_url = body.get("videoUrl")
    video_id = extract_video_id(video_url)
    if not video_id:
        raise HTTPException(status_code=400, detail="Please enter a valid YouTube URL")

    auth, temp_cookies = resolve_request_auth(body.get("auth"))
    job = get_or_start_slide_job(video_id, build_canonical_url(video_id), auth, temp_cookies)
    resp = {
        "success": True,
        "jobId": job["id"],
        "videoId": video_id,
        "cached": job["cached"],
        "status": job["status"],
    }
    if job["cached"]:
        resp["result"] = job["result"]
    return resp


async def _sse_generator(job: dict[str, Any], serializer):
    loop = asyncio.get_running_loop()
    q: asyncio.Queue = asyncio.Queue()
    sub = (loop, q)
    job["subscribers"].add(sub)
    try:
        yield f"event: status\ndata: {json.dumps(serializer(job))}\n\n"
        if job["status"] in ("finished", "error"):
            return
        while True:
            try:
                payload = await asyncio.wait_for(q.get(), timeout=15.0)
                yield f"event: status\ndata: {json.dumps(payload)}\n\n"
                if payload.get("status") in ("finished", "error"):
                    break
            except asyncio.TimeoutError:
                yield ": ping\n\n"
                if job["status"] in ("finished", "error"):
                    yield f"event: status\ndata: {json.dumps(serializer(job))}\n\n"
                    break
    finally:
        job["subscribers"].discard(sub)


@app.get("/api/extract/{job_id}/status")
async def extract_status(job_id: str):
    job = slide_jobs_by_id.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Extraction job not found")
    return StreamingResponse(
        _sse_generator(job, public_slide_job),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
    )


@app.get("/api/extract/{job_id}/result")
def extract_result(job_id: str):
    job = slide_jobs_by_id.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Extraction job not found")
    return {"success": True, "data": public_slide_job(job)}


@app.post("/api/extract-slides")
def extract_sync(body: dict[str, Any]):
    video_url = body.get("videoUrl")
    video_id = extract_video_id(video_url)
    if not video_id:
        raise HTTPException(status_code=400, detail="Please enter a valid YouTube URL")

    auth, temp_cookies = resolve_request_auth(body.get("auth"))
    job = get_or_start_slide_job(video_id, build_canonical_url(video_id), auth, temp_cookies)
    job["done_event"].wait()
    if job["status"] == "error":
        raise HTTPException(status_code=500, detail=job["error"] or "Extraction failed")
    return {"success": True, "cached": job["cached"], **job["result"]}


def _resolve_export_slides(slides: Any, video_id: str) -> list[dict[str, Any]]:
    if not isinstance(slides, list) or len(slides) == 0:
        raise HTTPException(status_code=400, detail="No slides provided for export")
    safe_vid = Path(str(video_id or "export")).name
    resolved = [
        {**s, "filePath": str(FRAMES_DIR / safe_vid / Path(str(s.get("image", ""))).name)}
        for s in slides
    ]
    if not any(Path(s["filePath"]).is_file() for s in resolved):
        raise HTTPException(status_code=410, detail="Slide images expired from temporary storage. Please re-extract the slides.")
    return resolved


@app.post("/api/export/pdf")
def export_pdf(body: dict[str, Any]):
    safe_vid = Path(str(body.get("videoId") or "export")).name
    title = body.get("title") or "VidSlides Export"
    resolved = _resolve_export_slides(body.get("slides"), safe_vid)
    out_path = generate_pdf(resolved, title, f"{safe_vid}_{uuid.uuid4().hex[:8]}")
    data = out_path.read_bytes()
    cleanup_file(out_path)
    dl_name = f"{sanitize_filename(title, 60)}_slides.pdf"
    return Response(
        content=data,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{dl_name}"'},
    )


@app.post("/api/export/ppt")
def export_ppt(body: dict[str, Any]):
    safe_vid = Path(str(body.get("videoId") or "export")).name
    title = body.get("title") or "VidSlides Export"
    resolved = _resolve_export_slides(body.get("slides"), safe_vid)
    out_path = generate_ppt(resolved, title, f"{safe_vid}_{uuid.uuid4().hex[:8]}")
    data = out_path.read_bytes()
    cleanup_file(out_path)
    dl_name = f"{sanitize_filename(title, 60)}_slides.pptx"
    return Response(
        content=data,
        media_type="application/vnd.openxmlformats-officedocument.presentationml.presentation",
        headers={"Content-Disposition": f'attachment; filename="{dl_name}"'},
    )


# ── Downloader Routes ─────────────────────────────────────────────────────────

@app.get("/api/downloader/browsers")
def downloader_browsers():
    return {"success": True, "data": SUPPORTED_BROWSERS}


@app.post("/api/downloader/info")
def downloader_info(body: dict[str, Any]):
    url = body.get("url")
    video_id = extract_video_id(url)
    if not video_id:
        raise HTTPException(status_code=400, detail="Please provide a valid YouTube URL.")
    auth, temp_cookies = resolve_request_auth(body.get("auth"))
    try:
        info = get_raw_video_info(build_canonical_url(video_id), auth)
        formats = info.get("formats") or []

        def _dedupe(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
            by_h: dict[int, dict[str, Any]] = {}
            for item in items:
                h = item["height"]
                prev = by_h.get(h)
                if not prev or (item.get("filesize") or 0) > (prev.get("filesize") or 0):
                    by_h[h] = item
            return sorted(by_h.values(), key=lambda x: x["height"], reverse=True)

        prog = _dedupe([
            {
                "id": f.get("format_id"),
                "label": f"{f.get('height') or '?'}p MP4",
                "height": f.get("height") or 0,
                "fps": f.get("fps"),
                "ext": f.get("ext"),
                "filesize": f.get("filesize") or f.get("filesize_approx"),
                "tbr": f.get("tbr"),
                "kind": "progressive",
            }
            for f in formats
            if f.get("vcodec") not in (None, "none") and f.get("acodec") not in (None, "none") and f.get("ext") == "mp4"
        ])
        prog_heights = {p["height"] for p in prog}
        vid_only = [
            f for f in _dedupe([
                {
                    "id": f.get("format_id"),
                    "label": f"{f.get('height') or '?'}p MP4 (HD, merges with audio)",
                    "height": f.get("height") or 0,
                    "fps": f.get("fps"),
                    "ext": f.get("ext"),
                    "filesize": f.get("filesize") or f.get("filesize_approx"),
                    "kind": "video-only",
                }
                for f in formats
                if f.get("vcodec") not in (None, "none") and f.get("acodec") in (None, "none") and f.get("ext") == "mp4"
            ])
            if f["height"] not in prog_heights
        ]
        qualities = sorted([*prog, *vid_only], key=lambda x: x["height"], reverse=True)
        audios = sorted(
            [f for f in formats if f.get("acodec") not in (None, "none") and f.get("vcodec") in (None, "none")],
            key=lambda x: x.get("abr") or 0,
            reverse=True,
        )
        best_audio = {"id": audios[0].get("format_id"), "label": f"Audio {round(audios[0].get('abr') or 0)}kbps", "ext": audios[0].get("ext")} if audios else None

        return {
            "success": True,
            "data": {
                "id": info.get("id"),
                "title": info.get("title") or "Untitled Video",
                "uploader": info.get("uploader") or info.get("channel") or "Unknown",
                "duration": info.get("duration") or 0,
                "durationFormatted": format_duration(info.get("duration")),
                "thumbnail": info.get("thumbnail"),
                "webpage_url": info.get("webpage_url") or build_canonical_url(video_id),
                "qualities": qualities,
                "bestAudio": best_audio,
            },
        }
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    finally:
        cleanup_file(temp_cookies)


def _run_download_job(job: dict[str, Any], auth: dict[str, Any], temp_cookies: str | None) -> None:
    jid = job["id"]
    quality = job["quality"]
    disk_path = DOWNLOADS_DIR / f"{jid}.mp4"
    out_tmpl = str(DOWNLOADS_DIR / f"{jid}.%(ext)s")
    dl_name = f"{sanitize_filename(job['titleHint'] or 'video')} [{quality}p].mp4"
    fmt = f"bestvideo[height<={quality}][ext=mp4]+bestaudio[ext=m4a]/best[height<={quality}][ext=mp4]/best[height<={quality}]/best"

    try:
        def _attempt(strat: dict[str, Any]) -> Path:
            for stale in DOWNLOADS_DIR.glob(f"{jid}.*"):
                cleanup_file(stale)

            last_pct = {"val": -1}

            def hook(d: dict[str, Any]) -> None:
                st = d.get("status")
                if st == "downloading":
                    total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                    done = d.get("downloaded_bytes") or 0
                    pct = (done / total * 100.0) if total else 0.0
                    if int(pct) != last_pct["val"]:
                        last_pct["val"] = int(pct)
                        eta_s = d.get("eta")
                        spd = d.get("speed")
                        job["status"] = "downloading"
                        job["progress"] = {
                            "phase": "download",
                            "percent": round(pct, 1),
                            "size": format_bytes(total) if total else None,
                            "speed": f"{format_bytes(int(spd))}/s" if spd else None,
                            "eta": format_timestamp(eta_s) if eta_s else None,
                        }
                        _notify_job(job, public_dl_job(job))
                elif st == "finished":
                    job["status"] = "merging"
                    job["progress"] = {"phase": "merging", "percent": 100, "size": None, "speed": None, "eta": None}
                    _notify_job(job, public_dl_job(job))

            opts = build_ydl_opts(strat, auth, {
                "format": fmt,
                "merge_output_format": "mp4",
                "outtmpl": out_tmpl,
                "nopart": True,
                "progress_hooks": [hook],
            })
            with yt_dlp.YoutubeDL(opts) as ydl:
                ydl.extract_info(job["url"], download=True)

            if not disk_path.is_file():
                for alt_ext in (".mkv", ".webm"):
                    alt = DOWNLOADS_DIR / f"{jid}{alt_ext}"
                    if alt.is_file() and alt.stat().st_size > 0:
                        alt.rename(disk_path)
                        break

            if not disk_path.is_file() or disk_path.stat().st_size == 0:
                raise RuntimeError("Download finished but output file is missing.")
            return disk_path

        final_path = run_ytdlp_waterfall(auth, _attempt, "downloader:dl")
        size_bytes = final_path.stat().st_size
        job["file"] = {"path": str(final_path), "filename": dl_name, "sizeBytes": size_bytes}
        job["status"] = "finished"
        job["progress"] = {"phase": "finished", "percent": 100, "size": format_bytes(size_bytes), "speed": None, "eta": None}
        _notify_job(job, public_dl_job(job))
    except Exception as exc:
        job["status"] = "error"
        job["error"] = format_yt_error(str(exc), str(exc) or "Download failed")
        _notify_job(job, public_dl_job(job))
    finally:
        cleanup_file(temp_cookies)


@app.post("/api/downloader/start")
def downloader_start(body: dict[str, Any]):
    url = body.get("url")
    video_id = extract_video_id(url)
    if not video_id:
        raise HTTPException(status_code=400, detail="Please provide a valid YouTube URL.")
    try:
        quality = int(body.get("quality") or 0)
    except (TypeError, ValueError):
        quality = 0
    if quality < 144 or quality > 4320:
        raise HTTPException(status_code=400, detail="Quality must be a video height (e.g. 360, 720, 1080, 1440, 2160).")

    auth, temp_cookies = resolve_request_auth(body.get("auth"))
    jid = uuid.uuid4().hex
    job = {
        "id": jid,
        "url": build_canonical_url(video_id),
        "quality": quality,
        "titleHint": body.get("title"),
        "status": "starting",
        "progress": {"percent": 0, "phase": "queued", "speed": None, "eta": None, "size": None},
        "file": None,
        "error": None,
        "createdAt": int(time.time() * 1000),
        "updatedAt": time.time(),
        "subscribers": set(),
    }
    with jobs_lock:
        downloader_jobs[jid] = job

    threading.Thread(target=_run_download_job, args=(job, auth, temp_cookies), daemon=True).start()
    return {"success": True, "data": {"jobId": jid}}


@app.get("/api/downloader/{job_id}/status")
async def downloader_status(job_id: str):
    job = downloader_jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Download job not found.")
    return StreamingResponse(
        _sse_generator(job, public_dl_job),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
    )


@app.get("/api/downloader/{job_id}/result")
def downloader_result(job_id: str):
    job = downloader_jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Download job not found.")
    return {"success": True, "data": public_dl_job(job)}


@app.get("/api/downloader/{job_id}/file")
def downloader_file(job_id: str, request: Request):
    job = downloader_jobs.get(job_id)
    if not job or not job.get("file"):
        raise HTTPException(status_code=404, detail="File not ready.")
    fp = Path(job["file"]["path"])
    if not fp.is_file():
        raise HTTPException(status_code=410, detail="File no longer exists on the server.")

    file_size = fp.stat().st_size
    filename = job["file"]["filename"]
    ascii_fb = re.sub(r"[^\x20-\x7E]", "_", filename).replace('"', "")
    base_headers = {
        "Content-Disposition": f'attachment; filename="{ascii_fb}"; filename*=UTF-8\'\'{quote(filename)}',
        "Accept-Ranges": "bytes",
    }

    range_hdr = request.headers.get("range")
    if range_hdr and range_hdr.startswith("bytes="):
        parts = range_hdr.replace("bytes=", "").split("-")
        start = int(parts[0]) if parts[0] else 0
        end = int(parts[1]) if len(parts) > 1 and parts[1] else min(start + 1024 * 1024 - 1, file_size - 1)
        end = min(end, file_size - 1)
        length = max(0, end - start + 1)

        def _iter_range():
            with fp.open("rb") as f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = f.read(min(65536, remaining))
                    if not chunk:
                        break
                    remaining -= len(chunk)
                    yield chunk

        return StreamingResponse(
            _iter_range(),
            status_code=206,
            media_type="video/mp4",
            headers={**base_headers, "Content-Range": f"bytes {start}-{end}/{file_size}", "Content-Length": str(length)},
        )

    def _iter_full():
        with fp.open("rb") as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                yield chunk

    return StreamingResponse(
        _iter_full(),
        media_type="video/mp4",
        headers={**base_headers, "Content-Length": str(file_size)},
    )


# ── Gradio UI Mounted at / (Quick Test Console on Hugging Face) ───────────────

def _gradio_extract(url: str):
    vid = extract_video_id(url)
    if not vid:
        return "Invalid YouTube URL", []
    job = get_or_start_slide_job(vid, build_canonical_url(vid), {}, None)
    job["done_event"].wait()
    if job["status"] == "error":
        return f"Error: {job['error']}", []
    res = job["result"]
    imgs = [
        (str(FRAMES_DIR / vid / Path(s["image"]).name), s["timestamp"])
        for s in res["slides"]
        if (FRAMES_DIR / vid / Path(s["image"]).name).is_file()
    ]
    return f"Extracted {len(imgs)} slides from: {res['meta']['title']}", imgs


def _gradio_download_info(url: str):
    vid = extract_video_id(url)
    if not vid:
        return "Invalid YouTube URL", gr.update(choices=[], value=None)
    try:
        info = get_raw_video_info(build_canonical_url(vid), {})
        heights = sorted({f.get("height") for f in (info.get("formats") or []) if f.get("height") and f.get("ext") == "mp4"}, reverse=True)
        choices = [str(h) for h in heights] or ["720", "360"]
        return f"{info.get('title')} ({format_duration(info.get('duration'))})", gr.update(choices=choices, value=choices[0])
    except Exception as exc:
        return f"Error: {exc}", gr.update(choices=[], value=None)


def _gradio_download_file(url: str, height_str: str):
    vid = extract_video_id(url)
    if not vid or not height_str:
        return "Provide a valid URL and fetch qualities first.", None
    body = {"url": url, "quality": int(height_str)}
    res = downloader_start(body)
    jid = res["data"]["jobId"]
    job = downloader_jobs[jid]
    while job["status"] not in ("finished", "error"):
        time.sleep(0.5)
    if job["status"] == "error":
        return f"Error: {job['error']}", None
    return f"Ready: {job['file']['filename']} ({format_bytes(job['file']['sizeBytes'])})", job["file"]["path"]


@spaces.GPU
def _zerogpu_health_probe() -> str:
    """Satisfy Hugging Face ZeroGPU handler check without using GPU quota on API routes."""
    return "ZeroGPU runtime available (REST/SSE routes run on CPU/FFmpeg)."


with gr.Blocks(title="VidSlides & Downloader API") as demo:
    gr.Markdown("# 🎬 VidSlides & Downloader API\nREST & SSE API live at `/api/health`, `/api/preflight`, `/api/extract/start`, and `/api/downloader/*`.")
    with gr.Tab("Video to Slides"):
        s_url = gr.Textbox(label="YouTube URL", placeholder="https://www.youtube.com/watch?v=...")
        s_btn = gr.Button("Extract Slides", variant="primary")
        s_status = gr.Textbox(label="Status", interactive=False)
        s_gallery = gr.Gallery(label="Extracted Slides", columns=3, height="auto")
        s_btn.click(_gradio_extract, inputs=[s_url], outputs=[s_status, s_gallery])
    with gr.Tab("Download Video"):
        d_url = gr.Textbox(label="YouTube URL", placeholder="https://www.youtube.com/watch?v=...")
        d_fetch = gr.Button("Fetch Qualities")
        d_meta = gr.Textbox(label="Video Info", interactive=False)
        d_quality = gr.Dropdown(label="Quality (Height)", choices=[])
        d_dl = gr.Button("Download MP4", variant="primary")
        d_msg = gr.Textbox(label="Status", interactive=False)
        d_file = gr.File(label="Download File")
        d_fetch.click(_gradio_download_info, inputs=[d_url], outputs=[d_meta, d_quality])
        d_dl.click(_gradio_download_file, inputs=[d_url, d_quality], outputs=[d_msg, d_file])
    with gr.Accordion("Runtime Diagnostics", open=False):
        gpu_btn = gr.Button("Check ZeroGPU Allocation")
        gpu_out = gr.Textbox(label="ZeroGPU Status", interactive=False)
        gpu_btn.click(_zerogpu_health_probe, inputs=[], outputs=[gpu_out])

demo.queue()
app = gr.mount_gradio_app(app, demo, path="/")

if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", 7860)))
