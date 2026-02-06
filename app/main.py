from __future__ import annotations

import inspect
import json
import mimetypes
import re
import shutil
import subprocess
import uuid
from pathlib import Path
from statistics import median
from threading import Lock, Thread
from time import time
from typing import Any, Callable, Literal

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field


ROOT_DIR = Path(__file__).resolve().parent
STATIC_DIR = ROOT_DIR / "static"
TMP_DIR = ROOT_DIR / "tmp"
UPLOADS_DIR = TMP_DIR / "uploads"
OUTPUTS_DIR = TMP_DIR / "outputs"
RETENTION_SECONDS = 60 * 60  # 1 hour
JOB_RETENTION_SECONDS = 60 * 60  # 1 hour
MAX_ADAPTIVE_WINDOWS = 24
CROP_REGEX = re.compile(r"crop=(\d+):(\d+):(\d+):(\d+)")
DEFAULT_OUTPUTS = {"video": "mp4", "image": "png", "audio": "mp3"}
VIDEO_OUTPUTS = {
    "mp4": {
        "ext": "mp4",
        "vcodec": "libx264",
        "vparams": ["-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p"],
        "acodec": "aac",
        "aparams": ["-b:a", "192k"],
        "movflags": "+faststart",
    },
    "webm": {
        "ext": "webm",
        "vcodec": "libvpx-vp9",
        "vparams": ["-crf", "32", "-b:v", "0"],
        "acodec": "libopus",
        "aparams": ["-b:a", "128k"],
    },
}
IMAGE_OUTPUTS = {
    "png": {"ext": "png", "vcodec": "png", "vparams": ["-compression_level", "6"]},
    "jpg": {"ext": "jpg", "vcodec": "mjpeg", "vparams": ["-q:v", "2"]},
    "webp": {"ext": "webp", "vcodec": "libwebp", "vparams": ["-quality", "82"]},
}
AUDIO_OUTPUTS = {
    "mp3": {"ext": "mp3", "acodec": "libmp3lame", "aparams": ["-b:a", "192k"]},
    "wav": {"ext": "wav", "acodec": "pcm_s16le", "aparams": []},
    "m4a": {"ext": "m4a", "acodec": "aac", "aparams": ["-b:a", "192k"], "movflags": "+faststart"},
    "flac": {"ext": "flac", "acodec": "flac", "aparams": []},
}
JOBS: dict[str, dict[str, Any]] = {}
JOBS_LOCK = Lock()


class CropRect(BaseModel):
    x: int = Field(ge=0)
    y: int = Field(ge=0)
    width: int = Field(gt=0)
    height: int = Field(gt=0)


class Segment(BaseModel):
    start: float = Field(ge=0)
    end: float = Field(gt=0)


class AdaptiveWindow(BaseModel):
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    x: int = Field(ge=0)
    y: int = Field(ge=0)


class AdaptivePlan(BaseModel):
    width: int = Field(gt=0)
    height: int = Field(gt=0)
    windows: list[AdaptiveWindow] = Field(default_factory=list)


class AutoCropRequest(BaseModel):
    mode: Literal[
        "black_static",
        "black_adaptive",
        "subject_static",
        "subject_adaptive",
    ] = "black_static"
    window_seconds: float = Field(default=8.0, ge=2.0, le=120.0)
    aspect_ratio: str = "free"


class ProcessRequest(BaseModel):
    media_id: str
    trim_start: float = Field(default=0.0, ge=0.0)
    trim_end: float | None = Field(default=None, ge=0.0)
    segments: list[Segment] = Field(default_factory=list)
    crop: CropRect | None = None
    adaptive_plan: AdaptivePlan | None = None
    output_format: str | None = None


app = FastAPI(title="VidCrop", version="1.0.0")


def ensure_dirs() -> None:
    UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
    OUTPUTS_DIR.mkdir(parents=True, exist_ok=True)


def cleanup_expired() -> None:
    cutoff = time() - RETENTION_SECONDS
    for base in (UPLOADS_DIR, OUTPUTS_DIR):
        if not base.exists():
            continue
        for child in base.iterdir():
            try:
                mtime = child.stat().st_mtime
            except FileNotFoundError:
                continue
            if mtime < cutoff:
                if child.is_dir():
                    shutil.rmtree(child, ignore_errors=True)
                else:
                    child.unlink(missing_ok=True)

    job_cutoff = time() - JOB_RETENTION_SECONDS
    with JOBS_LOCK:
        stale = [job_id for job_id, item in JOBS.items() if item.get("updated_at", 0) < job_cutoff]
        for job_id in stale:
            JOBS.pop(job_id, None)


def create_job(job_id: str) -> None:
    now = time()
    with JOBS_LOCK:
        JOBS[job_id] = {
            "job_id": job_id,
            "status": "queued",
            "progress": 0.0,
            "stage": "Queued",
            "error": None,
            "result": None,
            "updated_at": now,
        }


def update_job(job_id: str, **fields: Any) -> None:
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job:
            return
        job.update(fields)
        job["updated_at"] = time()


def get_job(job_id: str) -> dict[str, Any] | None:
    with JOBS_LOCK:
        item = JOBS.get(job_id)
        if not item:
            return None
        return dict(item)


def touch(path: Path) -> None:
    path.touch(exist_ok=True)
    try:
        path.parent.touch(exist_ok=True)
    except OSError:
        pass


def run_cmd(command: list[str], check: bool = True) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(command, capture_output=True, text=True)
    if check and proc.returncode != 0:
        stderr = proc.stderr.strip() or proc.stdout.strip() or "Unknown ffmpeg/ffprobe error"
        raise HTTPException(status_code=400, detail=stderr[-4000:])
    return proc


def run_ffmpeg_with_progress(
    command: list[str],
    duration_seconds: float,
    progress_callback: Callable[[float], None] | None = None,
) -> None:
    ffmpeg_command = command[:-1] + ["-progress", "pipe:1", "-nostats", command[-1]]
    proc = subprocess.Popen(
        ffmpeg_command,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )

    assert proc.stdout is not None
    for raw_line in proc.stdout:
        line = raw_line.strip()
        if line.startswith("out_time_ms=") and progress_callback and duration_seconds > 0:
            value = line.split("=", 1)[1].strip()
            try:
                out_seconds = float(value) / 1_000_000.0
            except ValueError:
                continue
            ratio = clamp(out_seconds / duration_seconds, 0.0, 1.0)
            progress_callback(ratio)
        elif line == "progress=end" and progress_callback:
            progress_callback(1.0)

    stderr = ""
    if proc.stderr is not None:
        stderr = proc.stderr.read()

    return_code = proc.wait()
    if return_code != 0:
        message = stderr.strip() or "ffmpeg process failed"
        raise HTTPException(status_code=400, detail=message[-4000:])


def parse_fraction(raw: str | None) -> float | None:
    if not raw or raw in {"0/0", "N/A"}:
        return None
    if "/" in raw:
        num, den = raw.split("/", 1)
        try:
            den_v = float(den)
            if den_v == 0:
                return None
            return float(num) / den_v
        except ValueError:
            return None
    try:
        return float(raw)
    except ValueError:
        return None


def ffprobe_payload(path: Path) -> dict[str, Any]:
    command = [
        "ffprobe",
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_streams",
        "-show_format",
        str(path),
    ]
    proc = run_cmd(command)
    return json.loads(proc.stdout)


def parse_duration_candidates(values: list[Any]) -> float:
    for raw in values:
        if raw in (None, "N/A"):
            continue
        try:
            return float(raw)
        except (TypeError, ValueError):
            continue
    return 0.0


def find_stream(streams: list[dict[str, Any]], codec_type: str) -> dict[str, Any] | None:
    return next((stream for stream in streams if stream.get("codec_type") == codec_type), None)


def guess_media_type(path: Path, streams: list[dict[str, Any]], format_info: dict[str, Any]) -> str:
    mime = mimetypes.guess_type(path.name)[0] or ""
    if mime.startswith("image/"):
        return "image"
    if mime.startswith("audio/"):
        return "audio"
    if mime.startswith("video/"):
        return "video"

    has_video = find_stream(streams, "video") is not None
    has_audio = find_stream(streams, "audio") is not None
    duration = parse_duration_candidates([format_info.get("duration")])

    if has_video and has_audio:
        return "video"
    if has_video:
        return "video" if duration > 0.05 else "image"
    if has_audio:
        return "audio"

    raise HTTPException(status_code=400, detail="Unsupported media type")


def build_video_metadata(streams: list[dict[str, Any]], format_info: dict[str, Any]) -> dict[str, Any]:
    video_stream = find_stream(streams, "video")
    if not video_stream:
        raise HTTPException(status_code=400, detail="No video stream found in file")

    width = int(video_stream.get("width") or 0)
    height = int(video_stream.get("height") or 0)
    if width <= 0 or height <= 0:
        raise HTTPException(status_code=400, detail="Invalid video dimensions")

    duration = parse_duration_candidates([video_stream.get("duration"), format_info.get("duration")])
    has_audio = find_stream(streams, "audio") is not None
    frame_rate = parse_fraction(video_stream.get("avg_frame_rate"))

    return {
        "width": width,
        "height": height,
        "duration": duration,
        "frame_rate": frame_rate,
        "has_audio": has_audio,
        "codec": video_stream.get("codec_name"),
    }


def build_image_metadata(streams: list[dict[str, Any]], _format_info: dict[str, Any]) -> dict[str, Any]:
    video_stream = find_stream(streams, "video")
    if not video_stream:
        raise HTTPException(status_code=400, detail="No image stream found in file")

    width = int(video_stream.get("width") or 0)
    height = int(video_stream.get("height") or 0)
    if width <= 0 or height <= 0:
        raise HTTPException(status_code=400, detail="Invalid image dimensions")

    return {
        "width": width,
        "height": height,
        "duration": 0.0,
        "codec": video_stream.get("codec_name"),
    }


def build_audio_metadata(streams: list[dict[str, Any]], format_info: dict[str, Any]) -> dict[str, Any]:
    audio_stream = find_stream(streams, "audio")
    if not audio_stream:
        raise HTTPException(status_code=400, detail="No audio stream found in file")

    duration = parse_duration_candidates([audio_stream.get("duration"), format_info.get("duration")])
    channels = int(audio_stream.get("channels") or 0)
    sample_rate = int(audio_stream.get("sample_rate") or 0)
    bit_rate = int(audio_stream.get("bit_rate") or format_info.get("bit_rate") or 0)

    return {
        "duration": duration,
        "channels": channels,
        "sample_rate": sample_rate,
        "bit_rate": bit_rate,
        "codec": audio_stream.get("codec_name"),
    }


def probe_media(path: Path) -> dict[str, Any]:
    payload = ffprobe_payload(path)
    streams = payload.get("streams", [])
    format_info = payload.get("format", {})
    media_type = guess_media_type(path, streams, format_info)

    if media_type == "video":
        metadata = build_video_metadata(streams, format_info)
    elif media_type == "image":
        metadata = build_image_metadata(streams, format_info)
    elif media_type == "audio":
        metadata = build_audio_metadata(streams, format_info)
    else:
        raise HTTPException(status_code=400, detail="Unsupported media type")

    return {"media_type": media_type, "metadata": metadata}


def clamp(value: float, low: float, high: float) -> float:
    return max(low, min(value, high))


def even(value: int) -> int:
    return value if value % 2 == 0 else value - 1


def normalize_crop(
    crop: dict[str, int],
    frame_w: int,
    frame_h: int,
    evenize: bool = True,
    min_size: int = 2,
) -> dict[str, int]:
    min_size = max(1, int(min_size))
    width = max(min_size, min(int(crop["width"]), frame_w))
    height = max(min_size, min(int(crop["height"]), frame_h))
    if evenize:
        width = even(max(2, width))
        height = even(max(2, height))

    max_x = max(0, frame_w - width)
    max_y = max(0, frame_h - height)
    x = int(clamp(int(crop["x"]), 0, max_x))
    y = int(clamp(int(crop["y"]), 0, max_y))

    return {"x": x, "y": y, "width": width, "height": height}


def parse_aspect_ratio(value: str) -> float | None:
    if not value or value == "free":
        return None
    presets = {
        "16:9": 16 / 9,
        "9:16": 9 / 16,
        "1:1": 1.0,
        "4:5": 4 / 5,
        "21:9": 21 / 9,
    }
    if value in presets:
        return presets[value]

    if ":" in value:
        left, right = value.split(":", 1)
        try:
            right_f = float(right)
            if right_f <= 0:
                return None
            return float(left) / right_f
        except ValueError:
            return None

    try:
        ratio = float(value)
        return ratio if ratio > 0 else None
    except ValueError:
        return None


def resolve_output_profile(media_type: str, requested: str | None) -> dict[str, Any]:
    options = {"video": VIDEO_OUTPUTS, "image": IMAGE_OUTPUTS, "audio": AUDIO_OUTPUTS}.get(media_type)
    if not options:
        raise HTTPException(status_code=400, detail="Unsupported media type")
    default = DEFAULT_OUTPUTS.get(media_type)
    key = (requested or default or "").lower().lstrip(".")
    if key not in options:
        raise HTTPException(status_code=400, detail="Unsupported output format")
    profile = dict(options[key])
    profile["key"] = key
    return profile


def build_video_encode_args(profile: dict[str, Any], has_audio: bool) -> list[str]:
    args = ["-c:v", profile["vcodec"], *profile.get("vparams", [])]
    if has_audio:
        args += ["-c:a", profile["acodec"], *profile.get("aparams", [])]
    else:
        args.append("-an")
    if profile.get("movflags"):
        args += ["-movflags", profile["movflags"]]
    return args


def build_audio_encode_args(profile: dict[str, Any]) -> list[str]:
    args = ["-c:a", profile["acodec"], *profile.get("aparams", [])]
    if profile.get("movflags"):
        args += ["-movflags", profile["movflags"]]
    return args


def build_image_encode_args(profile: dict[str, Any]) -> list[str]:
    args = ["-frames:v", "1"]
    if profile.get("vcodec"):
        args += ["-c:v", profile["vcodec"]]
    args += profile.get("vparams", [])
    return args


def fit_crop_to_aspect(
    crop: dict[str, int],
    ratio: float | None,
    frame_w: int,
    frame_h: int,
    *,
    evenize: bool = True,
    min_size: int = 2,
) -> dict[str, int]:
    if ratio is None:
        return normalize_crop(crop, frame_w, frame_h, evenize=evenize, min_size=min_size)

    crop = normalize_crop(crop, frame_w, frame_h, evenize=evenize, min_size=min_size)
    center_x = crop["x"] + (crop["width"] / 2)
    center_y = crop["y"] + (crop["height"] / 2)

    width = crop["width"]
    height = crop["height"]
    current_ratio = width / height

    if current_ratio > ratio:
        width = int(height * ratio)
    else:
        height = int(width / ratio)

    width = max(min_size, min(width, frame_w))
    height = max(min_size, min(height, frame_h))
    if evenize:
        width = even(max(2, width))
        height = even(max(2, height))

    x = int(round(center_x - width / 2))
    y = int(round(center_y - height / 2))

    x = int(clamp(x, 0, max(0, frame_w - width)))
    y = int(clamp(y, 0, max(0, frame_h - height)))

    return {"x": x, "y": y, "width": width, "height": height}


def parse_crop_lines(log_text: str) -> list[dict[str, int]]:
    crops: list[dict[str, int]] = []
    for match in CROP_REGEX.finditer(log_text):
        width, height, x, y = (int(match.group(i)) for i in range(1, 5))
        if width > 0 and height > 0:
            crops.append({"x": x, "y": y, "width": width, "height": height})
    return crops


def detect_crop_window(
    video_path: Path, start: float, duration: float, detector: Literal["black", "subject"]
) -> dict[str, int] | None:
    if duration <= 0:
        return None

    filter_chain = (
        "fps=2,cropdetect=mode=black:round=2:reset=0"
        if detector == "black"
        else "fps=2,mestimate,cropdetect=mode=mvedges:round=2:reset=0"
    )

    command = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "info",
        "-ss",
        f"{start:.3f}",
        "-t",
        f"{duration:.3f}",
        "-i",
        str(video_path),
        "-an",
        "-sn",
        "-dn",
        "-vf",
        filter_chain,
        "-frames:v",
        "120",
        "-f",
        "null",
        "-",
    ]
    proc = run_cmd(command, check=False)
    if proc.returncode != 0:
        return None

    crops = parse_crop_lines(proc.stderr)
    if not crops and detector == "subject":
        return detect_crop_window(video_path, start, duration, "black")
    if not crops:
        return None

    return {
        "x": int(median([crop["x"] for crop in crops])),
        "y": int(median([crop["y"] for crop in crops])),
        "width": int(median([crop["width"] for crop in crops])),
        "height": int(median([crop["height"] for crop in crops])),
    }


def detect_crop_still(image_path: Path, detector: Literal["black", "subject"]) -> dict[str, int] | None:
    filter_chain = (
        "cropdetect=mode=black:round=2:reset=0"
        if detector == "black"
        else "mestimate,cropdetect=mode=mvedges:round=2:reset=0"
    )

    command = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "info",
        "-i",
        str(image_path),
        "-vf",
        filter_chain,
        "-frames:v",
        "1",
        "-f",
        "null",
        "-",
    ]
    proc = run_cmd(command, check=False)
    if proc.returncode != 0:
        return None

    crops = parse_crop_lines(proc.stderr)
    if not crops and detector == "subject":
        return detect_crop_still(image_path, "black")
    if not crops:
        return None

    return {
        "x": int(median([crop["x"] for crop in crops])),
        "y": int(median([crop["y"] for crop in crops])),
        "width": int(median([crop["width"] for crop in crops])),
        "height": int(median([crop["height"] for crop in crops])),
    }


def build_static_samples(duration: float, sample_span: float = 4.0, count: int = 7) -> list[tuple[float, float]]:
    if duration <= 0:
        return [(0.0, sample_span)]

    span = min(sample_span, max(1.0, duration))
    if duration <= span:
        return [(0.0, duration)]

    if count <= 1:
        return [(max(0.0, (duration - span) / 2), span)]

    starts = [i * (duration - span) / (count - 1) for i in range(count)]
    return [(start, span) for start in starts]


def build_adaptive_samples(duration: float, window_seconds: float) -> list[tuple[float, float]]:
    if duration <= 0:
        return [(0.0, window_seconds)]

    windows: list[tuple[float, float]] = []
    cursor = 0.0
    while cursor < duration and len(windows) < MAX_ADAPTIVE_WINDOWS:
        segment_duration = min(window_seconds, duration - cursor)
        windows.append((cursor, max(1.0, segment_duration)))
        cursor += window_seconds

    if not windows:
        windows.append((0.0, min(window_seconds, duration)))
    return windows


def collect_window_crops(
    video_path: Path,
    duration: float,
    detector: Literal["black", "subject"],
    adaptive: bool,
    window_seconds: float,
) -> list[dict[str, Any]]:
    windows = (
        build_adaptive_samples(duration, window_seconds)
        if adaptive
        else build_static_samples(duration)
    )

    detections: list[dict[str, Any]] = []
    for start, length in windows:
        crop = detect_crop_window(video_path, start, length, detector)
        if crop is None:
            continue
        detections.append(
            {
                "start": round(start, 3),
                "end": round(start + length, 3),
                "crop": crop,
            }
        )
    return detections


def static_crop_from_detections(
    detections: list[dict[str, Any]],
    frame_w: int,
    frame_h: int,
    ratio: float | None,
    *,
    evenize: bool = True,
    min_size: int = 2,
) -> dict[str, int]:
    if not detections:
        return fit_crop_to_aspect(
            {"x": 0, "y": 0, "width": frame_w, "height": frame_h},
            ratio,
            frame_w,
            frame_h,
            evenize=evenize,
            min_size=min_size,
        )

    crops = [d["crop"] for d in detections]
    crop = {
        "x": int(median([c["x"] for c in crops])),
        "y": int(median([c["y"] for c in crops])),
        "width": int(median([c["width"] for c in crops])),
        "height": int(median([c["height"] for c in crops])),
    }
    return fit_crop_to_aspect(
        crop, ratio, frame_w, frame_h, evenize=evenize, min_size=min_size
    )


def adaptive_plan_from_detections(
    detections: list[dict[str, Any]], frame_w: int, frame_h: int, ratio: float | None
) -> dict[str, Any]:
    if not detections:
        return {
            "width": even(frame_w),
            "height": even(frame_h),
            "windows": [{"start": 0.0, "end": 999999.0, "x": 0, "y": 0}],
        }

    widths = [d["crop"]["width"] for d in detections]
    heights = [d["crop"]["height"] for d in detections]

    fixed_width = even(max(2, min(widths)))
    fixed_height = even(max(2, min(heights)))

    if ratio is not None:
        if fixed_width / fixed_height > ratio:
            fixed_width = even(max(2, int(fixed_height * ratio)))
        else:
            fixed_height = even(max(2, int(fixed_width / ratio)))

    fixed_width = min(fixed_width, even(frame_w))
    fixed_height = min(fixed_height, even(frame_h))

    windows: list[dict[str, Any]] = []
    for detection in sorted(detections, key=lambda item: item["start"]):
        crop = normalize_crop(detection["crop"], frame_w, frame_h)
        center_x = crop["x"] + crop["width"] / 2
        center_y = crop["y"] + crop["height"] / 2

        x = int(round(center_x - fixed_width / 2))
        y = int(round(center_y - fixed_height / 2))

        x = int(clamp(x, 0, max(0, frame_w - fixed_width)))
        y = int(clamp(y, 0, max(0, frame_h - fixed_height)))

        windows.append(
            {
                "start": detection["start"],
                "end": detection["end"],
                "x": x,
                "y": y,
            }
        )

    return {
        "width": fixed_width,
        "height": fixed_height,
        "windows": windows,
    }


def build_piecewise_expression(windows: list[dict[str, Any]], axis: Literal["x", "y"]) -> str:
    if not windows:
        return "0"

    expression = str(int(windows[-1][axis]))
    for window in reversed(windows[:-1]):
        boundary = float(window["end"])
        value = int(window[axis])
        expression = f"if(lt(t,{boundary:.3f}),{value},{expression})"
    return expression


def build_adaptive_filter(plan: dict[str, Any]) -> str:
    windows = sorted(plan["windows"], key=lambda item: item["end"])
    x_expr = build_piecewise_expression(windows, "x")
    y_expr = build_piecewise_expression(windows, "y")
    return f"crop={plan['width']}:{plan['height']}:'{x_expr}':'{y_expr}'"


def build_segments(
    duration: float,
    trim_start: float,
    trim_end: float | None,
    segments: list[Segment],
) -> list[tuple[float, float]]:
    if segments:
        ordered = sorted(segments, key=lambda item: item.start)
        result: list[tuple[float, float]] = []
        for segment in ordered:
            start = max(0.0, float(segment.start))
            end = float(segment.end)
            if duration > 0:
                end = min(end, duration)
            if end <= start:
                raise HTTPException(status_code=400, detail="Invalid segment range")
            result.append((start, end))
        return result

    if duration <= 0 and trim_end is None:
        raise HTTPException(status_code=400, detail="Unable to infer trim end for this file")

    start = max(0.0, trim_start)
    end = trim_end if trim_end is not None else duration
    if duration > 0:
        end = min(end, duration)

    if end <= start:
        raise HTTPException(status_code=400, detail="Trim end must be greater than trim start")

    return [(start, end)]


def resolve_media(media_id: str) -> tuple[Path, dict[str, Any]]:
    folder = UPLOADS_DIR / media_id
    meta_path = folder / "meta.json"
    if not meta_path.exists():
        raise HTTPException(status_code=404, detail="Media not found or expired")

    meta = json.loads(meta_path.read_text())
    file_path = folder / meta["stored_name"]
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="Uploaded file missing")

    touch(folder)
    return file_path, meta


def ensure_waveform_image(source_path: Path, output_path: Path) -> None:
    if output_path.exists():
        return
    command = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(source_path),
        "-filter_complex",
        "aformat=channel_layouts=mono,showwavespic=s=1200x240:colors=0x3b82f6",
        "-frames:v",
        "1",
        str(output_path),
    ]
    run_cmd(command)


def encode_single_segment(
    source_path: Path,
    target_path: Path,
    start: float,
    end: float,
    crop_filter: str | None,
    has_audio: bool,
    profile: dict[str, Any],
    progress_window: tuple[float, float] | None = None,
    progress_callback: Callable[[float, str], None] | None = None,
) -> None:
    command = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(source_path),
        "-ss",
        f"{start:.3f}",
        "-to",
        f"{end:.3f}",
    ]

    if crop_filter:
        command.extend(["-vf", crop_filter])

    command.extend(build_video_encode_args(profile, has_audio))
    command.append(str(target_path))

    if progress_window and progress_callback:
        segment_duration = max(0.001, end - start)
        from_percent, to_percent = progress_window

        def on_progress(ratio: float) -> None:
            percent = from_percent + ((to_percent - from_percent) * ratio)
            progress_callback(percent, "Encoding output")

        run_ffmpeg_with_progress(command, segment_duration, on_progress)
    else:
        run_cmd(command)


def encode_multi_segments(
    source_path: Path,
    target_path: Path,
    segments: list[tuple[float, float]],
    crop_filter: str | None,
    has_audio: bool,
    profile: dict[str, Any],
    progress_window: tuple[float, float] | None = None,
    progress_callback: Callable[[float, str], None] | None = None,
) -> None:
    filter_parts: list[str] = []

    for idx, (start, end) in enumerate(segments):
        video_chain = f"[0:v]trim=start={start:.3f}:end={end:.3f},setpts=PTS-STARTPTS"
        if crop_filter:
            video_chain = f"{video_chain},{crop_filter}"
        filter_parts.append(f"{video_chain}[v{idx}]")

        if has_audio:
            filter_parts.append(
                f"[0:a]atrim=start={start:.3f}:end={end:.3f},asetpts=PTS-STARTPTS[a{idx}]"
            )

    concat_inputs = []
    for idx in range(len(segments)):
        concat_inputs.append(f"[v{idx}]")
        if has_audio:
            concat_inputs.append(f"[a{idx}]")

    if has_audio:
        filter_parts.append(
            f"{''.join(concat_inputs)}concat=n={len(segments)}:v=1:a=1[vout][aout]"
        )
    else:
        filter_parts.append(f"{''.join(concat_inputs)}concat=n={len(segments)}:v=1:a=0[vout]")

    command = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(source_path),
        "-filter_complex",
        ";".join(filter_parts),
        "-map",
        "[vout]",
    ]

    if has_audio:
        command.extend(["-map", "[aout]"])

    command.extend(build_video_encode_args(profile, has_audio))
    command.append(str(target_path))

    if progress_window and progress_callback:
        total_duration = max(0.001, sum(max(0.001, end - start) for start, end in segments))
        from_percent, to_percent = progress_window

        def on_progress(ratio: float) -> None:
            percent = from_percent + ((to_percent - from_percent) * ratio)
            progress_callback(percent, "Encoding output")

        run_ffmpeg_with_progress(command, total_duration, on_progress)
    else:
        run_cmd(command)


def encode_audio_single_segment(
    source_path: Path,
    target_path: Path,
    start: float,
    end: float,
    profile: dict[str, Any],
    progress_window: tuple[float, float] | None = None,
    progress_callback: Callable[[float, str], None] | None = None,
) -> None:
    command = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(source_path),
        "-ss",
        f"{start:.3f}",
        "-to",
        f"{end:.3f}",
        "-vn",
    ]

    command.extend(build_audio_encode_args(profile))
    command.append(str(target_path))

    if progress_window and progress_callback:
        segment_duration = max(0.001, end - start)
        from_percent, to_percent = progress_window

        def on_progress(ratio: float) -> None:
            percent = from_percent + ((to_percent - from_percent) * ratio)
            progress_callback(percent, "Encoding output")

        run_ffmpeg_with_progress(command, segment_duration, on_progress)
    else:
        run_cmd(command)


def encode_audio_segments(
    source_path: Path,
    target_path: Path,
    segments: list[tuple[float, float]],
    profile: dict[str, Any],
    progress_window: tuple[float, float] | None = None,
    progress_callback: Callable[[float, str], None] | None = None,
) -> None:
    filter_parts: list[str] = []
    for idx, (start, end) in enumerate(segments):
        filter_parts.append(
            f"[0:a]atrim=start={start:.3f}:end={end:.3f},asetpts=PTS-STARTPTS[a{idx}]"
        )

    concat_inputs = "".join([f"[a{idx}]" for idx in range(len(segments))])
    filter_parts.append(f"{concat_inputs}concat=n={len(segments)}:v=0:a=1[aout]")

    command = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(source_path),
        "-filter_complex",
        ";".join(filter_parts),
        "-map",
        "[aout]",
    ]

    command.extend(build_audio_encode_args(profile))
    command.append(str(target_path))

    if progress_window and progress_callback:
        total_duration = max(0.001, sum(max(0.001, end - start) for start, end in segments))
        from_percent, to_percent = progress_window

        def on_progress(ratio: float) -> None:
            percent = from_percent + ((to_percent - from_percent) * ratio)
            progress_callback(percent, "Encoding output")

        run_ffmpeg_with_progress(command, total_duration, on_progress)
    else:
        run_cmd(command)


def process_video(
    source_path: Path,
    payload: ProcessRequest,
    target_path: Path,
    work_dir: Path,
    output_profile: dict[str, Any],
    progress_callback: Callable[[float, str], None] | None = None,
) -> dict[str, Any]:
    source_info = probe_media(source_path)
    if source_info["media_type"] != "video":
        raise HTTPException(status_code=400, detail="Expected a video source")

    source_meta = source_info["metadata"]
    frame_w = source_meta["width"]
    frame_h = source_meta["height"]

    segments = build_segments(source_meta["duration"], payload.trim_start, payload.trim_end, payload.segments)

    active_source = source_path
    has_audio = source_meta["has_audio"]
    if progress_callback:
        progress_callback(2.0, "Preparing")

    if payload.adaptive_plan is not None:
        plan = {
            "width": payload.adaptive_plan.width,
            "height": payload.adaptive_plan.height,
            "windows": [window.model_dump() for window in payload.adaptive_plan.windows],
        }

        if not plan["windows"]:
            raise HTTPException(status_code=400, detail="Adaptive plan requires at least one window")

        plan["width"] = even(max(2, min(plan["width"], frame_w)))
        plan["height"] = even(max(2, min(plan["height"], frame_h)))

        normalized_windows = []
        for window in sorted(plan["windows"], key=lambda item: item["start"]):
            x = int(clamp(window["x"], 0, max(0, frame_w - plan["width"])))
            y = int(clamp(window["y"], 0, max(0, frame_h - plan["height"])))
            start = max(0.0, float(window["start"]))
            end = max(start + 0.001, float(window["end"]))
            normalized_windows.append({"start": start, "end": end, "x": x, "y": y})

        plan["windows"] = normalized_windows
        adaptive_filter = build_adaptive_filter(plan)

        adaptive_profile = VIDEO_OUTPUTS["mp4"]
        adaptive_output = work_dir / f"adaptive_pass.{adaptive_profile['ext']}"
        command = [
            "ffmpeg",
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(source_path),
            "-vf",
            adaptive_filter,
        ]

        command.extend(build_video_encode_args(adaptive_profile, has_audio))
        command.append(str(adaptive_output))
        if progress_callback:
            source_duration = max(0.001, float(source_meta.get("duration") or 0.001))

            def on_adaptive_progress(ratio: float) -> None:
                progress_callback(8.0 + (ratio * 22.0), "Applying adaptive crop")

            run_ffmpeg_with_progress(command, source_duration, on_adaptive_progress)
        else:
            run_cmd(command)

        active_source = adaptive_output
        refreshed = probe_media(active_source)
        if refreshed["media_type"] != "video":
            raise HTTPException(status_code=400, detail="Adaptive output is not a video")
        source_meta = refreshed["metadata"]
        has_audio = source_meta["has_audio"]
        frame_w = source_meta["width"]
        frame_h = source_meta["height"]
    elif progress_callback:
        progress_callback(30.0, "Ready to encode")

    crop_filter = None
    if payload.crop is not None:
        crop_dict = normalize_crop(payload.crop.model_dump(), frame_w, frame_h, evenize=True, min_size=2)
        crop_filter = f"crop={crop_dict['width']}:{crop_dict['height']}:{crop_dict['x']}:{crop_dict['y']}"

    if len(segments) == 1:
        start, end = segments[0]
        encode_single_segment(
            active_source,
            target_path,
            start,
            end,
            crop_filter,
            has_audio,
            output_profile,
            progress_window=(30.0, 98.0),
            progress_callback=progress_callback,
        )
    else:
        encode_multi_segments(
            active_source,
            target_path,
            segments,
            crop_filter,
            has_audio,
            output_profile,
            progress_window=(30.0, 98.0),
            progress_callback=progress_callback,
        )

    if progress_callback:
        progress_callback(99.0, "Finalizing")

    output_info = probe_media(target_path)
    return output_info["metadata"]


def process_image(
    source_path: Path,
    payload: ProcessRequest,
    target_path: Path,
    output_profile: dict[str, Any],
    progress_callback: Callable[[float, str], None] | None = None,
) -> dict[str, Any]:
    source_info = probe_media(source_path)
    if source_info["media_type"] != "image":
        raise HTTPException(status_code=400, detail="Expected an image source")

    meta = source_info["metadata"]
    frame_w = meta["width"]
    frame_h = meta["height"]

    if progress_callback:
        progress_callback(25.0, "Preparing image")

    crop_filter = None
    if payload.crop is not None:
        crop_dict = normalize_crop(payload.crop.model_dump(), frame_w, frame_h, evenize=False, min_size=1)
        crop_filter = f"crop={crop_dict['width']}:{crop_dict['height']}:{crop_dict['x']}:{crop_dict['y']}"

    command = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(source_path),
    ]
    if crop_filter:
        command.extend(["-vf", crop_filter])
    command.extend(build_image_encode_args(output_profile))
    command.append(str(target_path))

    run_cmd(command)

    output_info = probe_media(target_path)
    return output_info["metadata"]


def process_audio(
    source_path: Path,
    payload: ProcessRequest,
    target_path: Path,
    output_profile: dict[str, Any],
    progress_callback: Callable[[float, str], None] | None = None,
) -> dict[str, Any]:
    source_info = probe_media(source_path)
    if source_info["media_type"] != "audio":
        raise HTTPException(status_code=400, detail="Expected an audio source")

    meta = source_info["metadata"]
    duration = meta["duration"]
    segments = build_segments(duration, payload.trim_start, payload.trim_end, payload.segments)

    if progress_callback:
        progress_callback(5.0, "Preparing audio")

    if len(segments) == 1:
        start, end = segments[0]
        encode_audio_single_segment(
            source_path,
            target_path,
            start,
            end,
            output_profile,
            progress_window=(15.0, 98.0),
            progress_callback=progress_callback,
        )
    else:
        encode_audio_segments(
            source_path,
            target_path,
            segments,
            output_profile,
            progress_window=(15.0, 98.0),
            progress_callback=progress_callback,
        )

    if progress_callback:
        progress_callback(99.0, "Finalizing")

    output_info = probe_media(target_path)
    return output_info["metadata"]


@app.on_event("startup")
def on_startup() -> None:
    ensure_dirs()
    cleanup_expired()


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html", headers={"Cache-Control": "no-store"})


@app.post("/api/upload")
async def upload_media(file: UploadFile = File(...)) -> dict[str, Any]:
    cleanup_expired()

    original_name = file.filename or "media"
    extension = Path(original_name).suffix
    if file.content_type == "image/gif" or original_name.lower().endswith(".gif"):
        raise HTTPException(status_code=400, detail="GIF files are not supported in this build")
    media_id = uuid.uuid4().hex
    upload_folder = UPLOADS_DIR / media_id
    upload_folder.mkdir(parents=True, exist_ok=True)

    stored_name = f"source{extension}" if extension else "source"
    stored_path = upload_folder / stored_name

    with stored_path.open("wb") as out_file:
        while True:
            chunk = await file.read(1024 * 1024)
            if not chunk:
                break
            out_file.write(chunk)

    if stored_path.stat().st_size == 0:
        stored_path.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="Uploaded file is empty")

    probe = probe_media(stored_path)
    media_type = probe["media_type"]
    metadata = probe["metadata"]

    upload_meta = {
        "media_id": media_id,
        "original_name": original_name,
        "stored_name": stored_name,
        "media_type": media_type,
        "metadata": metadata,
    }
    (upload_folder / "meta.json").write_text(json.dumps(upload_meta, indent=2))

    return {
        "media_id": media_id,
        "filename": original_name,
        "media_type": media_type,
        "preview_url": f"/api/media/{media_id}/stream",
        "metadata": metadata,
    }


@app.get("/api/media/{media_id}/stream")
def stream_media(media_id: str) -> FileResponse:
    path, meta = resolve_media(media_id)
    media_type = mimetypes.guess_type(path.name)[0]
    if not media_type:
        kind = meta.get("media_type", "video")
        media_type = {"video": "video/mp4", "image": "image/png", "audio": "audio/mpeg"}.get(
            kind, "application/octet-stream"
        )
    return FileResponse(path, media_type=media_type)


@app.get("/api/videos/{video_id}/stream")
def stream_video(video_id: str) -> FileResponse:
    return stream_media(video_id)


@app.post("/api/media/{media_id}/autocrop")
def autocrop_media(media_id: str, request: AutoCropRequest) -> dict[str, Any]:
    cleanup_expired()

    path, meta = resolve_media(media_id)
    media_type = meta.get("media_type", "video")
    info = meta["metadata"]
    frame_w = int(info.get("width") or 0)
    frame_h = int(info.get("height") or 0)
    duration = float(info.get("duration") or 0.0)

    detector: Literal["black", "subject"] = "black" if request.mode.startswith("black") else "subject"
    ratio = parse_aspect_ratio(request.aspect_ratio)

    if media_type == "image":
        detection = detect_crop_still(path, detector)
        detections = [{"crop": detection}] if detection else []
        crop = static_crop_from_detections(
            detections, frame_w, frame_h, ratio, evenize=False, min_size=1
        )
        return {
            "mode": request.mode,
            "kind": "static",
            "crop": crop,
            "sample_count": len(detections),
        }

    if media_type != "video":
        raise HTTPException(status_code=400, detail="Auto-crop is only available for video or image")

    adaptive = request.mode.endswith("adaptive")
    detections = collect_window_crops(path, duration, detector, adaptive, request.window_seconds)

    if adaptive:
        plan = adaptive_plan_from_detections(detections, frame_w, frame_h, ratio)
        static_preview = static_crop_from_detections(
            [{"crop": {"x": w["x"], "y": w["y"], "width": plan["width"], "height": plan["height"]}} for w in plan["windows"]],
            frame_w,
            frame_h,
            ratio,
        )
        return {
            "mode": request.mode,
            "kind": "adaptive",
            "crop": static_preview,
            "adaptive_plan": plan,
            "sample_count": len(detections),
        }

    crop = static_crop_from_detections(detections, frame_w, frame_h, ratio)
    return {
        "mode": request.mode,
        "kind": "static",
        "crop": crop,
        "sample_count": len(detections),
    }


@app.post("/api/videos/{video_id}/autocrop")
def autocrop(video_id: str, request: AutoCropRequest) -> dict[str, Any]:
    return autocrop_media(video_id, request)


@app.get("/api/media/{media_id}/waveform")
def waveform(media_id: str) -> FileResponse:
    path, meta = resolve_media(media_id)
    if meta.get("media_type") != "audio":
        raise HTTPException(status_code=400, detail="Waveform is only available for audio")
    output_path = (UPLOADS_DIR / media_id / "waveform.png")
    ensure_waveform_image(path, output_path)
    touch(output_path)
    return FileResponse(output_path, media_type="image/png")


def execute_process_request(
    payload: ProcessRequest,
    progress_callback: Callable[[float, str], None] | None = None,
) -> dict[str, Any]:
    cleanup_expired()

    source_path, source_meta = resolve_media(payload.media_id)
    media_type = source_meta.get("media_type", "video")
    output_profile = resolve_output_profile(media_type, payload.output_format)
    output_id = uuid.uuid4().hex
    output_folder = OUTPUTS_DIR / output_id
    output_folder.mkdir(parents=True, exist_ok=True)

    output_ext = output_profile["ext"]
    stem = Path(source_meta["original_name"]).stem or media_type
    output_name = f"{stem}-cropped.{output_ext}"
    output_path = output_folder / f"output.{output_ext}"

    if media_type == "video":
        output_meta = process_video(
            source_path, payload, output_path, output_folder, output_profile, progress_callback
        )
    elif media_type == "image":
        output_meta = process_image(source_path, payload, output_path, output_profile, progress_callback)
    elif media_type == "audio":
        output_meta = process_audio(source_path, payload, output_path, output_profile, progress_callback)
    else:
        raise HTTPException(status_code=400, detail="Unsupported media type")

    manifest = {
        "output_id": output_id,
        "filename": output_name,
        "path": output_path.name,
        "media_type": media_type,
        "output_format": output_profile["key"],
        "metadata": output_meta,
    }
    (output_folder / "meta.json").write_text(json.dumps(manifest, indent=2))

    return {
        "output_id": output_id,
        "filename": output_name,
        "download_url": f"/api/outputs/{output_id}/download",
        "preview_url": f"/api/outputs/{output_id}/stream",
        "media_type": media_type,
        "metadata": output_meta,
    }


def run_process_job(job_id: str, payload: ProcessRequest) -> None:
    def on_progress(percent: float, stage: str) -> None:
        update_job(job_id, status="running", progress=clamp(percent, 0.0, 100.0), stage=stage)

    try:
        update_job(job_id, status="running", progress=1.0, stage="Starting")
        result = execute_process_request(payload, on_progress)
        update_job(job_id, status="completed", progress=100.0, stage="Completed", result=result)
    except HTTPException as error:
        update_job(
            job_id,
            status="error",
            stage="Failed",
            error=error.detail if isinstance(error.detail, str) else str(error.detail),
        )
    except Exception as error:  # pragma: no cover - defensive fallback
        update_job(job_id, status="error", stage="Failed", error=str(error))


@app.post("/api/process")
def process(payload: ProcessRequest) -> dict[str, Any]:
    return execute_process_request(payload)


@app.post("/api/process/start")
def start_process(payload: ProcessRequest) -> dict[str, str]:
    cleanup_expired()

    # Validate early so the job fails fast for expired/invalid upload IDs.
    resolve_media(payload.media_id)

    job_id = uuid.uuid4().hex
    create_job(job_id)

    worker = Thread(target=run_process_job, args=(job_id, payload.model_copy(deep=True)), daemon=True)
    worker.start()
    return {"job_id": job_id, "status": "queued"}


@app.get("/api/process/jobs/{job_id}")
def get_process_job(job_id: str) -> dict[str, Any]:
    cleanup_expired()
    job = get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Processing job not found or expired")
    return job


@app.get("/api/outputs/{output_id}/stream")
def stream_output(output_id: str) -> FileResponse:
    folder = OUTPUTS_DIR / output_id
    manifest_path = folder / "meta.json"
    if not manifest_path.exists():
        raise HTTPException(status_code=404, detail="Output not found or expired")

    manifest = json.loads(manifest_path.read_text())
    path = folder / manifest["path"]
    if not path.exists():
        raise HTTPException(status_code=404, detail="Output missing")

    touch(folder)
    media_type = mimetypes.guess_type(path.name)[0]
    if not media_type:
        kind = manifest.get("media_type", "video")
        media_type = {"video": "video/mp4", "image": "image/png", "audio": "audio/mpeg"}.get(
            kind, "application/octet-stream"
        )
    return FileResponse(path, media_type=media_type)


@app.get("/api/outputs/{output_id}/download")
def download_output(output_id: str) -> FileResponse:
    folder = OUTPUTS_DIR / output_id
    manifest_path = folder / "meta.json"
    if not manifest_path.exists():
        raise HTTPException(status_code=404, detail="Output not found or expired")

    manifest = json.loads(manifest_path.read_text())
    path = folder / manifest["path"]
    if not path.exists():
        raise HTTPException(status_code=404, detail="Output missing")

    touch(folder)
    media_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    return FileResponse(path, media_type=media_type, filename=manifest["filename"])


static_files_kwargs = {"directory": STATIC_DIR}
# Older Starlette versions do not support max_age on StaticFiles.
if "max_age" in inspect.signature(StaticFiles.__init__).parameters:
    static_files_kwargs["max_age"] = 0
app.mount("/static", StaticFiles(**static_files_kwargs), name="static")
