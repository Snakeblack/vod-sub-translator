"""Versioned persistent disk cache for aligned VOD subtitle windows."""

from __future__ import annotations

import errno
import hashlib
import json
import logging
import math
import os
import re
import stat as stat_module
import tempfile
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

from pydantic import ValidationError

from vod_sub_service.api.schemas import (
    LANG_CODE_PATTERN,
    VOD_ID_PATTERN,
    SubtitleCue,
    WindowRequest,
)

logger = logging.getLogger("vod_sub_service.cache")

CACHE_SCHEMA_VERSION = 1
DEFAULT_CACHE_TTL_SEC = 7 * 24 * 3600
DEFAULT_CACHE_MAX_BYTES = 100 * 1024 * 1024
DEFAULT_CACHE_MAX_ENTRIES = 5000
MAX_CACHE_ENTRY_BYTES = 2 * 1024 * 1024

PIPELINE_ID_PATTERN = re.compile(r"^[A-Za-z0-9._-]{1,64}$")


def default_cache_dir() -> Path:
    """Resolve default user cache directory honoring XDG_CACHE_HOME."""
    xdg_cache_home = os.environ.get("XDG_CACHE_HOME", "").strip()
    base = Path(xdg_cache_home).expanduser() if xdg_cache_home else Path.home() / ".cache"
    return base / "vod-sub-translator" / "windows"


def _parse_positive_int_env(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = int(raw.strip())
    except ValueError as exc:
        raise ValueError(f"{name} must be a positive integer") from exc
    if value <= 0:
        raise ValueError(f"{name} must be a positive integer")
    return value


@dataclass(frozen=True)
class CacheConfig:
    """Validated settings for persistent on-disk subtitle window caching."""

    cache_dir: Path = field(default_factory=default_cache_dir)
    ttl_sec: int = DEFAULT_CACHE_TTL_SEC
    max_bytes: int = DEFAULT_CACHE_MAX_BYTES
    max_entries: int = DEFAULT_CACHE_MAX_ENTRIES

    def __post_init__(self) -> None:
        if self.ttl_sec <= 0:
            raise ValueError("ttl_sec must be a positive integer")
        if self.max_bytes <= 0:
            raise ValueError("max_bytes must be a positive integer")
        if self.max_entries <= 0:
            raise ValueError("max_entries must be a positive integer")

    @classmethod
    def from_env(cls) -> CacheConfig:
        raw_dir = os.environ.get("VST_CACHE_DIR", "").strip()
        cache_dir = Path(raw_dir).expanduser() if raw_dir else default_cache_dir()
        return cls(
            cache_dir=cache_dir,
            ttl_sec=_parse_positive_int_env("VST_CACHE_TTL_SEC", DEFAULT_CACHE_TTL_SEC),
            max_bytes=_parse_positive_int_env("VST_CACHE_MAX_BYTES", DEFAULT_CACHE_MAX_BYTES),
            max_entries=_parse_positive_int_env(
                "VST_CACHE_MAX_ENTRIES",
                DEFAULT_CACHE_MAX_ENTRIES,
            ),
        )


@dataclass(frozen=True)
class CacheKey:
    """Canonical normalized cache key for one subtitle window."""

    vod_id: str
    source_lang: str
    target_lang: str
    source_only: bool
    window_start_ms: int
    window_end_ms: int
    pipeline_id: str

    def __post_init__(self) -> None:
        if not VOD_ID_PATTERN.fullmatch(self.vod_id):
            raise ValueError("vod_id must contain 1 to 20 ASCII digits")
        if not LANG_CODE_PATTERN.fullmatch(self.source_lang):
            raise ValueError("source_lang must be 2 or 3 lowercase ASCII letters")
        if not LANG_CODE_PATTERN.fullmatch(self.target_lang):
            raise ValueError("target_lang must be 2 or 3 lowercase ASCII letters")
        if self.window_start_ms < 0 or self.window_end_ms <= self.window_start_ms:
            raise ValueError("window_end_ms must be greater than window_start_ms >= 0")
        if not PIPELINE_ID_PATTERN.fullmatch(self.pipeline_id):
            raise ValueError("pipeline_id must contain 1 to 64 safe identifier characters")

    @property
    def filter_mode(self) -> str:
        return "source-only" if self.source_only else "all"

    @property
    def canonical(self) -> str:
        return (
            f"v{CACHE_SCHEMA_VERSION}:{self.pipeline_id}:{self.vod_id}:"
            f"{self.source_lang}->{self.target_lang}:{self.filter_mode}:"
            f"{self.window_start_ms}-{self.window_end_ms}"
        )

    @property
    def digest(self) -> str:
        return hashlib.sha256(self.canonical.encode("utf-8")).hexdigest()

    @classmethod
    def from_request(cls, request: WindowRequest, pipeline_id: str) -> CacheKey:
        start_ms = round(float(request.window_start_sec) * 1000)
        end_ms = max(start_ms + 1, round(float(request.window_end_sec) * 1000))
        return cls(
            vod_id=request.vod_id,
            source_lang=request.source_lang,
            target_lang=request.target_lang,
            source_only=bool(request.source_only),
            window_start_ms=start_ms,
            window_end_ms=end_ms,
            pipeline_id=pipeline_id,
        )


class SubtitleCache(Protocol):
    """Outbound port for persisting and retrieving cached subtitle windows."""

    def get(self, key: CacheKey) -> list[SubtitleCue] | None: ...

    def put(self, key: CacheKey, cues: list[SubtitleCue]) -> bool: ...


def _log_cache_warning(event: str, digest_prefix: str, reason: str) -> None:
    logger.warning(
        json.dumps(
            {
                "event": event,
                "digest": digest_prefix,
                "reason": reason,
            },
            separators=(",", ":"),
        )
    )


def _validate_cues(raw_cues: object) -> list[SubtitleCue]:
    if not isinstance(raw_cues, list):
        raise ValueError("cues must be a list")
    validated: list[SubtitleCue] = []
    for raw_item in raw_cues:
        if not isinstance(raw_item, dict):
            raise ValueError("cue entry must be an object")
        cue = SubtitleCue.model_validate(raw_item)
        if (
            not math.isfinite(cue.start_sec)
            or not math.isfinite(cue.end_sec)
            or cue.start_sec < 0
            or cue.end_sec <= cue.start_sec
        ):
            raise ValueError("cue timestamps are out of range")
        if not LANG_CODE_PATTERN.fullmatch(cue.detected_lang):
            raise ValueError("cue detected_lang is invalid")
        validated.append(cue)
    return validated


class DiskSubtitleCache:
    """Atomic, versioned, quota- and TTL-bounded JSON file cache on local disk."""

    def __init__(
        self,
        config: CacheConfig | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._config = config or CacheConfig()
        self._clock = clock
        self._lock = threading.Lock()

    @property
    def config(self) -> CacheConfig:
        return self._config

    def _entry_path(self, key: CacheKey) -> Path:
        return self._config.cache_dir / f"{key.digest}.json"

    def _unlink_quietly(self, path: Path) -> None:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass

    def _parse_and_validate_entry(
        self,
        raw_bytes: bytes,
        key: CacheKey,
        now: float,
    ) -> tuple[list[SubtitleCue] | None, str | None]:
        try:
            payload = json.loads(raw_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None, "invalid_json"

        if not isinstance(payload, dict):
            return None, "invalid_payload_type"

        schema_version = payload.get("schema_version")
        if isinstance(schema_version, bool) or schema_version != CACHE_SCHEMA_VERSION:
            return None, "unsupported_schema_version"

        if (
            payload.get("key") != key.canonical
            or payload.get("pipeline_id") != key.pipeline_id
            or payload.get("vod_id") != key.vod_id
            or payload.get("source_lang") != key.source_lang
            or payload.get("target_lang") != key.target_lang
            or payload.get("source_only") is not key.source_only
            or payload.get("window_start_ms") != key.window_start_ms
            or payload.get("window_end_ms") != key.window_end_ms
        ):
            return None, "key_mismatch"

        created_at = payload.get("created_at")
        if isinstance(created_at, bool) or not isinstance(created_at, (int, float)):
            return None, "invalid_created_at"
        created_at_f = float(created_at)
        if not math.isfinite(created_at_f):
            return None, "invalid_created_at"

        if (now - created_at_f) > self._config.ttl_sec:
            return None, "expired"

        try:
            cues = _validate_cues(payload.get("cues"))
        except (ValidationError, ValueError):
            return None, "invalid_cues"

        return cues, None

    def get(self, key: CacheKey) -> list[SubtitleCue] | None:
        """Retrieve cached cues for key; unlink and miss on expiration or corruption."""
        target = self._entry_path(key)
        now = self._clock()
        open_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        with self._lock:
            if self._config.cache_dir.is_symlink():
                _log_cache_warning("cache_corrupt_entry", key.digest[:12], "symlink_dir_rejected")
                return None

            try:
                fd = os.open(target, open_flags)
            except FileNotFoundError:
                return None
            except OSError as exc:
                if exc.errno == errno.ELOOP:
                    _log_cache_warning("cache_corrupt_entry", key.digest[:12], "symlink_rejected")
                    self._unlink_quietly(target)
                return None

            try:
                st = os.fstat(fd)
                if not stat_module.S_ISREG(st.st_mode):
                    return None
                if st.st_size > MAX_CACHE_ENTRY_BYTES:
                    _log_cache_warning("cache_corrupt_entry", key.digest[:12], "oversized_entry")
                    self._unlink_quietly(target)
                    return None
                with os.fdopen(fd, "rb") as handle:
                    fd = -1
                    raw_bytes = handle.read(MAX_CACHE_ENTRY_BYTES + 1)
            except OSError:
                return None
            finally:
                if fd >= 0:
                    os.close(fd)

            if len(raw_bytes) > MAX_CACHE_ENTRY_BYTES:
                _log_cache_warning("cache_corrupt_entry", key.digest[:12], "oversized_entry")
                self._unlink_quietly(target)
                return None

            cues, error_reason = self._parse_and_validate_entry(raw_bytes, key, now)
            if error_reason is not None:
                if error_reason != "expired":
                    _log_cache_warning("cache_corrupt_entry", key.digest[:12], error_reason)
                self._unlink_quietly(target)
                return None

            try:
                os.utime(target, (now, now))
            except OSError:
                pass
            return cues

    def put(self, key: CacheKey, cues: list[SubtitleCue]) -> bool:
        """Persist validated cues atomically and enforce TTL/LRU quota eviction."""
        validated_cues = _validate_cues([cue.model_dump() for cue in cues])
        now = self._clock()
        payload = {
            "schema_version": CACHE_SCHEMA_VERSION,
            "key": key.canonical,
            "pipeline_id": key.pipeline_id,
            "vod_id": key.vod_id,
            "source_lang": key.source_lang,
            "target_lang": key.target_lang,
            "source_only": key.source_only,
            "window_start_ms": key.window_start_ms,
            "window_end_ms": key.window_end_ms,
            "created_at": now,
            "cues": [cue.model_dump() for cue in validated_cues],
        }
        serialized = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        target = self._entry_path(key)

        with self._lock:
            if self._config.cache_dir.is_symlink():
                _log_cache_warning("cache_write_failed", key.digest[:12], "symlink_dir_rejected")
                return False

            tmp_path: Path | None = None
            try:
                self._config.cache_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
                try:
                    os.chmod(self._config.cache_dir, 0o700)
                except OSError:
                    pass

                if target.is_symlink():
                    self._unlink_quietly(target)

                fd, tmp_name = tempfile.mkstemp(
                    prefix=".tmp-",
                    suffix=".json",
                    dir=str(self._config.cache_dir),
                )
                tmp_path = Path(tmp_name)
                with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
                    handle.write(serialized)
                    handle.flush()

                os.replace(tmp_path, target)
                tmp_path = None
                try:
                    os.utime(target, (now, now))
                except OSError:
                    pass
                self._evict_if_needed(now=now, protected_path=target)
                return True
            except OSError as exc:
                if tmp_path is not None:
                    self._unlink_quietly(tmp_path)
                _log_cache_warning("cache_write_failed", key.digest[:12], type(exc).__name__)
                return False

    def _evict_if_needed(self, now: float, protected_path: Path) -> None:
        entries: list[tuple[float, str, Path, int]] = []
        total_bytes = 0

        try:
            with os.scandir(self._config.cache_dir) as iterator:
                for entry in iterator:
                    if not entry.name.endswith(".json") or entry.name.startswith(".tmp-"):
                        continue
                    path = Path(entry.path)
                    if entry.is_symlink():
                        self._unlink_quietly(path)
                        continue
                    try:
                        stat = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if (now - stat.st_mtime) > self._config.ttl_sec and path != protected_path:
                        self._unlink_quietly(path)
                        continue
                    entries.append((stat.st_mtime, entry.name, path, stat.st_size))
                    total_bytes += stat.st_size
        except OSError:
            return

        if len(entries) <= self._config.max_entries and total_bytes <= self._config.max_bytes:
            return

        # Evict oldest-accessed entries first (LRU via mtime), keeping protected_path last.
        entries.sort(key=lambda item: (item[2] == protected_path, item[0], item[1]))
        remaining_count = len(entries)
        for _mtime, _name, path, size_bytes in entries:
            if (
                remaining_count <= self._config.max_entries
                and total_bytes <= self._config.max_bytes
            ):
                break
            if path == protected_path and remaining_count > 1:
                continue
            self._unlink_quietly(path)
            remaining_count -= 1
            total_bytes -= size_bytes
