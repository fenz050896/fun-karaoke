import re
import tempfile
import time
import uuid
import shutil
import asyncio
import json
import threading
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
import soundfile as sf

import config
from config import DOWNLOADS_DIR, PROCESSED_DIR, DEMUCS_MODEL, WHISPER_MODEL, jobs, processing_queue, play_queue, save_jobs, save_play_queue
from errors import error_payload
from youtube import search_youtube_with_status, download_audio, DownloadError
from stems import PlaybackEncodeError, StemSeparationError, encode_playback_stems, separate_stems, split_backing_vocals
from media import ranged_file_response
from process_runner import ProcessCancelled, start_processes, stop_processes
from lyrics_sync import (
    LyricsNotFound,
    LyricsProviderUnavailable,
    resolve_lrclib_lyrics,
    resolve_lyrics,
)

TEMP_IDLE_SECONDS = 3600
TEMP_ID = re.compile(r"temp-[0-9a-f]{32}")
VIDEO_ID = r"^[A-Za-z0-9_-]+$"
temporary_root: Optional[Path] = None


def _track_directory(video_id: str) -> Path:
    if not TEMP_ID.fullmatch(video_id):
        return PROCESSED_DIR / video_id
    with config.processing_lock:
        job = next((item for item in jobs.values() if item.get("playbackId") == video_id), None)
        if not job or job.get("saved") is not False or temporary_root is None:
            raise HTTPException(404, "Temporary track expired")
        if job["status"] == "ready":
            job["lastAccess"] = time.monotonic()
        return temporary_root / video_id


def _expire_tracks():
    with config.processing_lock:
        for jid, job in list(jobs.items()):
            if job.get("saved") is not False or job["status"] not in ("ready", "error"):
                continue
            playback_id = job["playbackId"]
            if time.monotonic() - job["lastAccess"] < TEMP_IDLE_SECONDS:
                continue
            if _lyrics_refresh_lock(playback_id).locked():
                continue
            shutil.rmtree(temporary_root / playback_id, ignore_errors=True)
            lyrics_refresh_locks.pop(playback_id, None)
            del jobs[jid]


async def _cleanup_loop():
    while True:
        await asyncio.sleep(60)
        _expire_tracks()


@asynccontextmanager
async def lifespan(app: FastAPI):
    global temporary_root
    temp = tempfile.TemporaryDirectory(prefix="karaoke-")
    temporary_root = Path(temp.name)
    cleanup = asyncio.create_task(_cleanup_loop())
    start_processes()
    with config.processing_lock:
        config.processing_stopping = False
    _recover_processing_jobs()
    try:
        yield
    finally:
        with config.processing_lock:
            config.processing_stopping = True
            worker = config.processing_worker
        stop_processes()
        if worker is not None:
            await asyncio.to_thread(worker.join)
        cleanup.cancel()
        with suppress(asyncio.CancelledError):
            await cleanup
        temp.cleanup()
        temporary_root = None
        with config.processing_lock:
            for jid in list(jobs):
                if jobs[jid].get("saved") is False:
                    del jobs[jid]


app = FastAPI(title="Fun Karaoke API", lifespan=lifespan)

LYRIC_METADATA_KEYS = (
    "lyrics",
    "lyricsSource",
    "lyricsStatus",
    "lyricsMatch",
    "lyricsWarning",
)
lyrics_refresh_locks = {}


def _audio_duration(audio_path: Path) -> float:
    return float(sf.info(str(audio_path)).duration)


def _merge_lyrics_metadata(meta: dict, lyrics_result: dict) -> dict:
    merged = dict(meta)
    for key in LYRIC_METADATA_KEYS:
        merged.pop(key, None)
    for key in LYRIC_METADATA_KEYS:
        if key in lyrics_result:
            merged[key] = lyrics_result[key]
    return merged


def _write_json_atomic(path: Path, payload: dict | list):
    temp_path = path.with_suffix(f"{path.suffix}.tmp")
    try:
        with open(temp_path, "w", encoding="utf-8") as file:
            json.dump(payload, file, ensure_ascii=False, indent=2)
        temp_path.replace(path)
    finally:
        if temp_path.exists():
            temp_path.unlink()


def _lyrics_refresh_lock(video_id: str) -> asyncio.Lock:
    lock = lyrics_refresh_locks.get(video_id)
    if lock is None:
        lock = asyncio.Lock()
        lyrics_refresh_locks[video_id] = lock
    return lock


@app.get("/health")
async def health():
    return {"status": "ok"}

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class ProcessRequest(BaseModel):
    videoId: str = Field(pattern=VIDEO_ID)
    keepBacking: bool = False
    title: Optional[str] = None
    artist: Optional[str] = None
    mode: Optional[str] = "karaoke"
    save: Optional[bool] = True


@app.get("/search")
def search(q: str, max_results: int = 10, search_type: str = "all"):
    return search_youtube_with_status(q, max_results, search_type)


@app.get("/track/{video_id}/exists")
async def track_exists(video_id: str):
    meta_path = PROCESSED_DIR / video_id / "meta.json"
    if meta_path.exists():
        with open(meta_path, "r", encoding="utf-8") as f:
            meta = json.load(f)
        return {"exists": True, "status": meta.get("status", "ready")}
    with config.processing_lock:
        for job in jobs.values():
            if job.get("videoId") == video_id and job.get("status") in ("queued", "downloading", "separating", "encoding", "fetching_lyrics"):
                return {"exists": True, "status": "processing"}
    return {"exists": False, "status": "not_found"}


@app.get("/audio/{video_id}/full")
async def audio_full(video_id: str):
    if TEMP_ID.fullmatch(video_id):
        path = _track_directory(video_id) / "source.wav"
    else:
        path = DOWNLOADS_DIR / f"{video_id}.wav"
    if not path.exists():
        raise HTTPException(status_code=404, detail="Full audio not found")
    return FileResponse(path, media_type="audio/wav")


@app.post("/process")
async def process(req: ProcessRequest):
    video_id = req.videoId
    mode = req.mode or "karaoke"
    save = req.save if req.save is not None else True

    if TEMP_ID.fullmatch(video_id):
        raise HTTPException(400, "Expected a YouTube video ID")
    # If save=True and track already ready, return existing job-like response
    if save:
        meta_path = PROCESSED_DIR / video_id / "meta.json"
        if meta_path.exists():
            with open(meta_path, "r", encoding="utf-8") as f:
                meta = json.load(f)
            if meta.get("status") == "ready":
                return {
                    "jobId": meta.get("videoId", video_id),
                    "status": "ready",
                    "videoId": video_id,
                    "mode": meta.get("mode", mode),
                    "saved": meta.get("saved", True),
                }

    job_id = uuid.uuid4().hex
    playback_id = video_id if save else f"temp-{job_id}"
    with config.processing_lock:
        for job in jobs.values():
            if job.get("videoId") == video_id and job["status"] not in ("ready", "error"):
                raise HTTPException(409, "Track is already processing")
        jobs[job_id] = {
            "jobId": job_id,
            "videoId": video_id,
            "playbackId": playback_id,
            "keepBacking": req.keepBacking,
            "title": req.title or "",
            "artist": req.artist or "",
            "status": "queued",
            "error": None,
            "mode": mode,
            "saved": save,
        }
        config.processing_queue.append(job_id)
        save_jobs()
        _start_next_queue_job()

    return {"jobId": job_id, "status": "queued", "mode": mode, "saved": save, "playbackId": playback_id}


@app.get("/processing-queue")
async def get_processing_queue():
    """Get all jobs that are not yet ready (processing queue)"""
    processing = []
    seen = set()

    with config.processing_lock:
        active_job_ids = []
        if config.processing_job_id:
            active_job_ids.append(config.processing_job_id)
        active_job_ids.extend(config.processing_queue)

        for jid in active_job_ids:
            job = jobs.get(jid)
            if job and job.get("status") != "ready" and jid not in seen:
                processing.append(dict(job, jobId=jid))
                seen.add(jid)

        for jid, job in jobs.items():
            if job.get("status") != "ready" and jid not in seen:
                processing.append(dict(job, jobId=jid))

        ready_count = len(jobs) - len(processing)
        temporary = [
            {"videoId": job["playbackId"], "title": job.get("title"), "artist": job.get("artist")}
            for job in jobs.values()
            if job.get("saved") is False and job["status"] == "ready" and "playbackId" in job
        ]
    return {"processing": processing, "readyCount": ready_count, "temporary": temporary}


def _reset_job(job: dict, status: str):
    job["status"] = status
    job["error"] = None
    for field in ("errorCode", "errorMessage", "errorDetail", "lyricsWarning"):
        job.pop(field, None)


@app.post("/processing-queue/{job_id}/retry")
async def retry_processing_job(job_id: str):
    with config.processing_lock:
        job = jobs.get(job_id)
        if not job:
            raise HTTPException(404, "Job no longer exists")
        if job.get("status") != "error":
            raise HTTPException(409, "Only failed jobs can be retried")
        if any(
            other.get("videoId") == job["videoId"] and other.get("status") not in ("ready", "error")
            for other in jobs.values()
        ):
            raise HTTPException(409, "Track is already processing")

        previous = dict(job)
        _reset_job(job, "queued")
        try:
            save_jobs()
        except OSError:
            jobs[job_id] = previous
            raise
        config.processing_queue.append(job_id)
        _start_next_queue_job()
        return {"jobId": job_id, "status": "queued"}


@app.delete("/processing-queue/errors")
async def clear_failed_processing_jobs():
    """Remove failed jobs from persisted processing state."""
    with config.processing_lock:
        failed_job_ids = [
            job_id
            for job_id, job in jobs.items()
            if job.get("status") == "error"
        ]

        for job_id in failed_job_ids:
            jobs.pop(job_id, None)

        config.processing_queue[:] = [
            job_id
            for job_id in config.processing_queue
            if job_id not in failed_job_ids
        ]

        if failed_job_ids:
            save_jobs()

    return {"success": True, "removed": len(failed_job_ids)}


@app.get("/queue")
async def get_play_queue():
    """Get play queue - songs ready to play (from processed files)"""
    queue_items = []
    for video_id in config.play_queue:
        meta_path = PROCESSED_DIR / video_id / "meta.json"
        if meta_path.exists():
            with open(meta_path, "r", encoding="utf-8") as f:
                meta = json.load(f)
                if meta.get("status") == "ready":
                    queue_items.append(meta)
    return {"queue": queue_items}


@app.post("/queue")
async def add_to_play_queue(req: ProcessRequest):
    """Add a song to play queue"""
    video_id = req.videoId
    
    # Check if already in play queue (prevent duplicates)
    if video_id in config.play_queue:
        return {"success": False, "error": "Already in queue"}
    
    # Check if track is already processed
    meta_path = PROCESSED_DIR / video_id / "meta.json"
    if not meta_path.exists():
        return {"success": False, "error": "Track not downloaded yet"}
    
    with open(meta_path, "r", encoding="utf-8") as f:
        meta = json.load(f)
        if meta.get("status") != "ready":
            return {"success": False, "error": "Track not ready"}
    
    config.play_queue.append(video_id)
    save_play_queue()
    return {"success": True, "videoId": video_id}


@app.delete("/queue/{video_id}")
async def remove_from_queue(video_id: str):
    """Remove from play queue"""
    if video_id in config.play_queue:
        config.play_queue.remove(video_id)
        save_play_queue()
        return {"success": True}
    return {"success": False, "code": "not_queued", "error": "Item not found in queue"}


@app.post("/queue/{video_id}/move")
async def move_queue_item(video_id: str, direction: int = 1, target: Optional[str] = None):
    if target is not None:
        queue = config.play_queue.copy()
        if video_id not in queue or target not in queue:
            return {"success": False, "error": "Queue changed. Try again."}
        destination = queue.index(target)
        queue.remove(video_id)
        queue.insert(destination, video_id)
        _write_json_atomic(config.PLAY_QUEUE_FILE, queue)
        config.play_queue[:] = queue
        return {"success": True}

    current_index = -1
    for i, vid in enumerate(config.play_queue):
        if vid == video_id:
            current_index = i
            break
    
    if current_index < 0:
        return {"success": False, "code": "not_queued", "error": "Item not found in queue"}
    
    new_index = current_index + direction
    if new_index < 0 or new_index >= len(config.play_queue):
        return {"success": False, "error": "Cannot move in that direction"}
    
    config.play_queue[current_index], config.play_queue[new_index] = config.play_queue[new_index], config.play_queue[current_index]
    save_play_queue()
    return {"success": True}


@app.get("/status/{job_id}")
async def status(job_id: str):
    with config.processing_lock:
        job = jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Job not found")
        return dict(job)


@app.get("/track/{video_id}")
async def track(video_id: str):
    meta_path = _track_directory(video_id) / "meta.json"
    if not meta_path.exists():
        raise HTTPException(status_code=404, detail="Track not found")
    with open(meta_path, "r", encoding="utf-8") as f:
        meta = json.load(f)
    return meta


@app.delete("/track/{video_id}")
async def delete_track(video_id: str):
    if not re.fullmatch(VIDEO_ID, video_id) or TEMP_ID.fullmatch(video_id):
        raise HTTPException(400, "Invalid library track ID")
    async with _lyrics_refresh_lock(video_id):
        directory = PROCESSED_DIR / video_id
        if directory.is_symlink() or not (directory / "meta.json").is_file():
            raise HTTPException(404, "Track not found")
        with config.processing_lock:
            related = {jid: job for jid, job in jobs.items()
                       if job.get("videoId") == video_id and job.get("saved") is not False}
            if any(job["status"] not in ("ready", "error") for job in related.values()):
                raise HTTPException(409, "Track is still processing")

            # Stage files on the same filesystem so failed state writes can be rolled back.
            with tempfile.TemporaryDirectory(dir=PROCESSED_DIR, prefix=".delete-") as tmp:
                staged = Path(tmp)
                moved = []
                old_queue = config.play_queue.copy()
                try:
                    for path in [directory, *DOWNLOADS_DIR.glob(f"{video_id}.*")]:
                        if path != directory and not (path.is_file() or path.is_symlink()):
                            continue
                        destination = staged / path.name
                        path.rename(destination)
                        moved.append((path, destination))
                    config.play_queue[:] = [item for item in old_queue if item != video_id]
                    for jid in related:
                        del jobs[jid]
                    _write_json_atomic(config.PLAY_QUEUE_FILE, config.play_queue)
                    save_jobs()
                except OSError:
                    config.play_queue[:] = old_queue
                    jobs.update(related)
                    for original, destination in reversed(moved):
                        destination.rename(original)
                    _write_json_atomic(config.PLAY_QUEUE_FILE, old_queue)
                    raise
    return {"success": True}


@app.post("/track/{video_id}/lyrics/refresh")
async def refresh_track_lyrics(video_id: str):
    async with _lyrics_refresh_lock(video_id):
        meta_path = _track_directory(video_id) / "meta.json"

        if not meta_path.exists():
            raise HTTPException(
                status_code=404,
                detail=error_payload(
                    "track_not_found",
                    "Track metadata was not found.",
                ),
            )

        with open(meta_path, "r", encoding="utf-8") as file:
            meta = json.load(file)

        configured_audio_path = meta.get("full_audio_path")
        audio_path = (
            Path(configured_audio_path)
            if configured_audio_path
            else DOWNLOADS_DIR / f"{video_id}.wav"
        )
        if not audio_path.exists():
            raise HTTPException(
                status_code=404,
                detail=error_payload(
                    "full_audio_not_found",
                    "Full audio was not found for this track.",
                ),
            )

        if meta.get("status") != "ready":
            raise HTTPException(
                status_code=409,
                detail=error_payload(
                    "track_not_ready",
                    "Track is not ready for lyric refresh.",
                ),
            )

        try:
            lyrics_result = await resolve_lrclib_lyrics(
                meta.get("title", ""),
                meta.get("artist", ""),
                _audio_duration(audio_path),
            )
        except LyricsNotFound as error:
            raise HTTPException(
                status_code=404,
                detail=error_payload(
                    "lyrics_not_found",
                    "No matching synced lyrics were found on LRCLIB.",
                    str(error),
                ),
            ) from error
        except LyricsProviderUnavailable as error:
            raise HTTPException(
                status_code=503,
                detail=error_payload(
                    "lyrics_provider_unavailable",
                    "LRCLIB is temporarily unavailable. Try again later.",
                    str(error),
                ),
            ) from error

        updated_meta = _merge_lyrics_metadata(meta, lyrics_result)
        _write_json_atomic(meta_path, updated_meta)
        return {"success": True, "track": updated_meta}


@app.get("/audio/{video_id}/instrumental")
async def audio_instrumental(video_id: str, request: Request):
    path = _track_directory(video_id) / "instrumental.m4a"
    return ranged_file_response(request, path, "audio/mp4")


@app.get("/audio/{video_id}/vocals")
async def audio_vocals(video_id: str, request: Request):
    path = _track_directory(video_id) / "vocals.m4a"
    return ranged_file_response(request, path, "audio/mp4")


@app.get("/local-files")
async def get_local_files():
    # Scan PROCESSED_DIR for completed tracks
    files = []
    unsaved = []
    if PROCESSED_DIR.exists():
        for track_dir in PROCESSED_DIR.iterdir():
            if track_dir.is_dir():
                meta_path = track_dir / "meta.json"
                if meta_path.exists():
                    with open(meta_path, "r", encoding="utf-8") as f:
                        meta = json.load(f)
                        if meta.get("status") == "ready":
                            if meta.get("saved") is False:
                                unsaved.append(meta)
                            else:
                                files.append(meta)
    return {"files": files, "unsaved": unsaved}


def _recover_processing_jobs():
    with config.processing_lock:
        if config.processing_job_id is not None:
            return
        config.processing_queue.clear()
        for job_id, job in list(jobs.items()):
            if job.get("saved") is False and job.get("status") in ("ready", "error"):
                del jobs[job_id]
                continue
            if job.get("status") not in (
                "queued", "downloading", "separating", "encoding", "fetching_lyrics",
            ):
                continue
            if job.get("saved") is False:
                job["playbackId"] = "temp-" + uuid.uuid4().hex
            track_dir = PROCESSED_DIR / job["videoId"]
            try:
                with open(track_dir / "meta.json", "r", encoding="utf-8") as file:
                    meta = json.load(file)
                outputs = (track_dir / "instrumental.m4a", track_dir / "vocals.m4a")
                complete = (
                    job.get("saved") is not False
                    and isinstance(meta, dict)
                    and meta.get("jobId") == job_id
                    and meta.get("status") == "ready"
                    and all(path.is_file() and path.stat().st_size > 0 for path in outputs)
                )
            except (OSError, ValueError):
                complete = False
            _reset_job(job, "ready" if complete else "queued")
            if not complete:
                config.processing_queue.append(job_id)
        save_jobs()
        _start_next_queue_job()


def _start_next_queue_job(completed_job_id: Optional[str] = None):
    with config.processing_lock:
        if completed_job_id is not None:
            if config.processing_job_id != completed_job_id:
                return
            config.processing_job_id = None
            config.processing_worker = None
        elif config.processing_job_id is not None:
            return
        if config.processing_stopping:
            return
        while config.processing_queue:
            next_job_id = config.processing_queue.pop(0)
            job = jobs.get(next_job_id)
            if job and job.get("status") == "queued":
                config.processing_job_id = next_job_id
                config.processing_worker = threading.Thread(
                    target=_process_track,
                    args=(
                        next_job_id,
                        job["videoId"],
                        job.get("title", ""),
                        job.get("artist", ""),
                        job.get("mode", "karaoke"),
                        job.get("saved", True),
                    ),
                    daemon=True,
                )
                config.processing_worker.start()
                break


def _set_job_status(job_id: str, status: str):
    with config.processing_lock:
        jobs[job_id]["status"] = status
        if status == "ready" and jobs[job_id].get("saved") is False:
            jobs[job_id]["lastAccess"] = time.monotonic()
        save_jobs()


def _set_job_error(job_id: str, code: str, message: str, detail: Optional[str] = None):
    with config.processing_lock:
        jobs[job_id]["status"] = "error"
        if jobs[job_id].get("saved") is False:
            jobs[job_id]["lastAccess"] = time.monotonic()
            shutil.rmtree(temporary_root / jobs[job_id]["playbackId"], ignore_errors=True)
        jobs[job_id]["error"] = message
        jobs[job_id]["errorCode"] = code
        jobs[job_id]["errorMessage"] = message
        if detail:
            jobs[job_id]["errorDetail"] = detail
        else:
            jobs[job_id].pop("errorDetail", None)
        save_jobs()


def _process_track(job_id: str, video_id: str, title: str, artist: str, mode: str, save: bool):
    try:
        _set_job_status(job_id, "downloading")
        job = jobs[job_id]
        keep_backing = job.get("keepBacking", False)
        playback_id = video_id if save else job["playbackId"]
        track_dir = _track_directory(playback_id)
        audio_path = download_audio(video_id, DOWNLOADS_DIR if save else track_dir)
        if not save:
            audio_path = audio_path.replace(track_dir / "source.wav")

        _set_job_status(job_id, "separating")
        track_dir.mkdir(parents=True, exist_ok=True)
        stems_dir = separate_stems(audio_path, track_dir, model=DEMUCS_MODEL)

        # Move stems to track_dir
        for stem_file in stems_dir.iterdir():
            dest = track_dir / stem_file.name
            if dest.exists():
                dest.unlink()
            shutil.move(str(stem_file), str(dest))
        # Clean up the empty stems_dir (the model directory)
        shutil.rmtree(stems_dir, ignore_errors=True)

        if keep_backing:
            split_backing_vocals(track_dir, config.DATA_DIR / "models")

        # The karaoke mix includes backing vocals only when requested.
        bass_path = track_dir / "bass.wav"
        drums_path = track_dir / "drums.wav"
        other_path = track_dir / "other.wav"
        
        if bass_path.exists() and drums_path.exists() and other_path.exists():
            bass, sr = sf.read(str(bass_path))
            drums, _ = sf.read(str(drums_path))
            other, _ = sf.read(str(other_path))
            
            no_vocals = bass + drums + other
            if keep_backing:
                backing, _ = sf.read(track_dir / "backing.wav")
                no_vocals += backing
            
            # Save as no_vocals.wav
            no_vocals_path = track_dir / "no_vocals.wav"
            sf.write(str(no_vocals_path), no_vocals, sr)

        _set_job_status(job_id, "encoding")
        encode_playback_stems(track_dir)

        _set_job_status(job_id, "fetching_lyrics")
        vocals_path = track_dir / "vocals.wav"
        audio_duration = _audio_duration(audio_path)
        lyrics_result = asyncio.run(resolve_lyrics(
            title,
            artist,
            audio_duration,
            vocals_path,
            model_size=WHISPER_MODEL,
        ))
        if lyrics_result.get("lyricsWarning"):
            with config.processing_lock:
                jobs[job_id]["lyricsWarning"] = lyrics_result["lyricsWarning"]
                save_jobs()

        meta = _merge_lyrics_metadata({
            "jobId": job_id,
            "videoId": playback_id,
            "keepBacking": keep_backing,
            "title": title,
            "artist": artist,
            "status": "ready",
            "mode": mode,
            "saved": save,
            "full_audio_path": str(audio_path),
        }, lyrics_result)
        meta_path = track_dir / "meta.json"
        _write_json_atomic(meta_path, meta)

        if not save:
            for stem in track_dir.glob("*.wav"):
                if stem != audio_path:
                    stem.unlink()
        _set_job_status(job_id, "ready")
    except ProcessCancelled:
        pass
    except (DownloadError, StemSeparationError, PlaybackEncodeError) as e:
        _set_job_error(job_id, e.code, e.message, e.detail)
    except Exception as e:
        current_status = jobs[job_id].get("status")
        if current_status == "separating":
            _set_job_error(
                job_id,
                "stems_failed",
                "Could not separate vocals and instrumental stems for this track.",
                str(e),
            )
        else:
            _set_job_error(
                job_id,
                "processing_failed",
                "Processing failed. Try another video or retry this track.",
                str(e),
            )
    finally:
        _start_next_queue_job(job_id)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)
