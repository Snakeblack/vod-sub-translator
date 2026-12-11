"""Persistence, schema-compatibility, corruption recovery, TTL, and LRU tests for disk cache."""

from __future__ import annotations

import json
import os
import stat
from pathlib import Path

import pytest

from vod_sub_service.api.schemas import SubtitleCue, WindowRequest
from vod_sub_service.cache.subtitle_cache import (
    CACHE_SCHEMA_VERSION,
    CacheConfig,
    CacheKey,
    DiskSubtitleCache,
    default_cache_dir,
)


def _sample_request(
    *,
    vod_id: str = "2345678901",
    window_start_sec: float = 30.0,
    window_end_sec: float = 60.0,
    source_lang: str = "en",
    target_lang: str = "es",
    source_only: bool = True,
) -> WindowRequest:
    return WindowRequest(
        vod_id=vod_id,
        window_start_sec=window_start_sec,
        window_end_sec=window_end_sec,
        source_lang=source_lang,
        target_lang=target_lang,
        source_only=source_only,
    )


def _sample_cues(label: str = "Hola") -> list[SubtitleCue]:
    return [
        SubtitleCue(start_sec=31.0, end_sec=35.0, text=label, detected_lang="en"),
    ]


def test_cache_key_normalizes_window_bounds_and_isolates_dimensions_and_pipelines() -> None:
    key_int = CacheKey.from_request(_sample_request(window_start_sec=30, window_end_sec=60), "p2")
    key_float = CacheKey.from_request(
        _sample_request(window_start_sec=30.0, window_end_sec=60.0),
        "p2",
    )
    assert key_int == key_float
    assert key_int.digest == key_float.digest
    assert len(key_int.digest) == 64

    # Changing pipeline_id isolates Phase 2 probe cache from Phase 3 real STT/translation cache.
    key_phase3 = CacheKey.from_request(_sample_request(), "whisper-opus-v1")
    assert key_phase3.digest != key_int.digest

    # Changing mode, languages, vod_id, or window bounds produces distinct keys.
    assert (
        CacheKey.from_request(_sample_request(source_only=False), "p2").digest != key_int.digest
    )
    assert (
        CacheKey.from_request(_sample_request(target_lang="fr"), "p2").digest != key_int.digest
    )
    assert (
        CacheKey.from_request(_sample_request(vod_id="9999999999"), "p2").digest != key_int.digest
    )
    assert (
        CacheKey.from_request(
            _sample_request(window_start_sec=60.0, window_end_sec=90.0),
            "p2",
        ).digest
        != key_int.digest
    )


def test_disk_cache_persists_across_restarts_with_private_permissions(tmp_path: Path) -> None:
    cache_dir = tmp_path / "subtitle-cache"
    now = 1_796_900_000.0
    key = CacheKey.from_request(_sample_request(), "audio-probe-v1")
    cues = _sample_cues("Window cue persisted")

    writer_cache = DiskSubtitleCache(CacheConfig(cache_dir=cache_dir), clock=lambda: now)
    assert writer_cache.put(key, cues) is True

    # Simulate service restart with a brand-new cache instance pointed at the same directory.
    reader_cache = DiskSubtitleCache(CacheConfig(cache_dir=cache_dir), clock=lambda: now + 10.0)
    loaded = reader_cache.get(key)
    assert loaded == cues

    files = list(cache_dir.iterdir())
    assert len(files) == 1
    entry_file = files[0]
    assert entry_file.name == f"{key.digest}.json"
    assert stat.S_IMODE(cache_dir.stat().st_mode) == 0o700
    assert stat.S_IMODE(entry_file.stat().st_mode) == 0o600

    raw = json.loads(entry_file.read_text(encoding="utf-8"))
    assert raw["schema_version"] == CACHE_SCHEMA_VERSION
    assert raw["key"] == key.canonical


@pytest.mark.parametrize(
    "corrupt_content",
    [
        "{not valid json",
        "[]",
        json.dumps({"schema_version": 99, "cues": []}),
        json.dumps({"schema_version": True, "cues": []}),
        json.dumps({"schema_version": "1", "cues": []}),
        json.dumps(
            {
                "schema_version": 1,
                "key": "wrong-key",
                "pipeline_id": "audio-probe-v1",
                "vod_id": "2345678901",
                "source_lang": "en",
                "target_lang": "es",
                "source_only": True,
                "window_start_ms": 30000,
                "window_end_ms": 60000,
                "created_at": 1_796_900_000.0,
                "cues": [],
            }
        ),
        json.dumps(
            {
                "schema_version": 1,
                "key": "v1:audio-probe-v1:2345678901:en->es:source-only:30000-60000",
                "pipeline_id": "audio-probe-v1",
                "vod_id": "2345678901",
                "source_lang": "en",
                "target_lang": "es",
                "source_only": True,
                "window_start_ms": 30000,
                "window_end_ms": 60000,
                "created_at": 1_796_900_000.0,
                "cues": [
                    {
                        "start_sec": 40.0,
                        "end_sec": 35.0,
                        "text": "Bad bounds",
                        "detected_lang": "en",
                    }
                ],
            }
        ),
        json.dumps(
            {
                "schema_version": 1,
                "key": "v1:audio-probe-v1:2345678901:en->es:source-only:30000-60000",
                "pipeline_id": "audio-probe-v1",
                "vod_id": "2345678901",
                "source_lang": "en",
                "target_lang": "es",
                "source_only": True,
                "window_start_ms": 30000,
                "window_end_ms": 60000,
                "created_at": 1_796_900_000.0,
                "cues": [
                    {
                        "start_sec": 31.0,
                        "end_sec": 35.0,
                        "text": "Bad lang",
                        "detected_lang": "ENGLISH",
                    }
                ],
            }
        ),
    ],
)
def test_corrupt_or_incompatible_schema_entry_misses_and_self_heals(
    tmp_path: Path,
    corrupt_content: str,
) -> None:
    cache_dir = tmp_path / "subtitle-cache"
    cache_dir.mkdir(parents=True)
    key = CacheKey.from_request(_sample_request(), "audio-probe-v1")
    entry_path = cache_dir / f"{key.digest}.json"
    entry_path.write_text(corrupt_content, encoding="utf-8")

    cache = DiskSubtitleCache(CacheConfig(cache_dir=cache_dir), clock=lambda: 1_796_900_050.0)
    assert cache.get(key) is None
    assert not entry_path.exists()

    # Recovery: writing fresh valid cues succeeds cleanly after unlinking corrupt file.
    fresh_cues = _sample_cues("Recovered cue")
    assert cache.put(key, fresh_cues) is True
    assert cache.get(key) == fresh_cues


def test_symlink_cache_entry_is_rejected_and_removed(tmp_path: Path) -> None:
    cache_dir = tmp_path / "subtitle-cache"
    cache_dir.mkdir(parents=True)
    secret_file = tmp_path / "outside.txt"
    secret_file.write_text("do not read", encoding="utf-8")

    key = CacheKey.from_request(_sample_request(), "audio-probe-v1")
    symlink_path = cache_dir / f"{key.digest}.json"
    os.symlink(secret_file, symlink_path)

    cache = DiskSubtitleCache(CacheConfig(cache_dir=cache_dir))
    assert cache.get(key) is None
    assert not symlink_path.exists()
    assert secret_file.exists()


def test_ttl_expiration_evicts_expired_entry(tmp_path: Path) -> None:
    cache_dir = tmp_path / "subtitle-cache"
    now = [1_000_000.0]
    cache = DiskSubtitleCache(
        CacheConfig(cache_dir=cache_dir, ttl_sec=3600),
        clock=lambda: now[0],
    )
    key = CacheKey.from_request(_sample_request(), "audio-probe-v1")
    cues = _sample_cues("Fresh")

    assert cache.put(key, cues) is True
    now[0] += 3599.0
    assert cache.get(key) == cues

    now[0] += 2.0
    assert cache.get(key) is None
    assert list(cache_dir.iterdir()) == []


def test_lru_eviction_enforces_max_entries_and_max_bytes(tmp_path: Path) -> None:
    cache_dir = tmp_path / "lru-entries"
    now = [10_000.0]
    cache = DiskSubtitleCache(
        CacheConfig(cache_dir=cache_dir, max_entries=2, max_bytes=1024 * 1024),
        clock=lambda: now[0],
    )

    key_a = CacheKey.from_request(
        _sample_request(window_start_sec=0.0, window_end_sec=30.0),
        "audio-probe-v1",
    )
    key_b = CacheKey.from_request(
        _sample_request(window_start_sec=30.0, window_end_sec=60.0),
        "audio-probe-v1",
    )
    key_c = CacheKey.from_request(
        _sample_request(window_start_sec=60.0, window_end_sec=90.0),
        "audio-probe-v1",
    )

    cache.put(key_a, [SubtitleCue(start_sec=1.0, end_sec=5.0, text="A", detected_lang="en")])
    now[0] += 10.0
    cache.put(key_b, [SubtitleCue(start_sec=31.0, end_sec=35.0, text="B", detected_lang="en")])
    # Touch key_a so key_b becomes the least recently used entry.
    now[0] += 10.0
    assert cache.get(key_a) is not None
    now[0] += 10.0
    cache.put(key_c, [SubtitleCue(start_sec=61.0, end_sec=65.0, text="C", detected_lang="en")])

    assert cache.get(key_b) is None
    assert cache.get(key_a) is not None
    assert cache.get(key_c) is not None

    # Enforce max_bytes quota: keep only the newest entry when two entries exceed max_bytes.
    bytes_dir = tmp_path / "lru-bytes"
    sample_size = (cache_dir / f"{key_a.digest}.json").stat().st_size
    tight_cache = DiskSubtitleCache(
        CacheConfig(cache_dir=bytes_dir, max_entries=100, max_bytes=sample_size + 50),
        clock=lambda: now[0],
    )
    now[0] += 10.0
    tight_cache.put(
        key_a,
        [SubtitleCue(start_sec=1.0, end_sec=5.0, text="A", detected_lang="en")],
    )
    now[0] += 10.0
    tight_cache.put(
        key_b,
        [SubtitleCue(start_sec=31.0, end_sec=35.0, text="B", detected_lang="en")],
    )

    assert tight_cache.get(key_a) is None
    assert tight_cache.get(key_b) is not None


def test_put_degrades_gracefully_when_cache_dir_is_unwritable(tmp_path: Path) -> None:
    blocker_file = tmp_path / "not-a-directory"
    blocker_file.write_text("file blocking dir creation", encoding="utf-8")

    cache = DiskSubtitleCache(CacheConfig(cache_dir=blocker_file))
    key = CacheKey.from_request(_sample_request(), "audio-probe-v1")
    assert cache.put(key, _sample_cues("Should not crash")) is False


def test_cache_config_from_env_and_xdg_default(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.delenv("VST_CACHE_DIR", raising=False)
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path / "xdg"))
    assert default_cache_dir() == tmp_path / "xdg" / "vod-sub-translator" / "windows"

    monkeypatch.setenv("VST_CACHE_DIR", str(tmp_path / "custom-cache"))
    monkeypatch.setenv("VST_CACHE_TTL_SEC", "7200")
    monkeypatch.setenv("VST_CACHE_MAX_BYTES", "2048")
    monkeypatch.setenv("VST_CACHE_MAX_ENTRIES", "50")
    cfg = CacheConfig.from_env()
    assert cfg.cache_dir == tmp_path / "custom-cache"
    assert cfg.ttl_sec == 7200
    assert cfg.max_bytes == 2048
    assert cfg.max_entries == 50

    monkeypatch.setenv("VST_CACHE_TTL_SEC", "0")
    with pytest.raises(ValueError, match="VST_CACHE_TTL_SEC"):
        CacheConfig.from_env()
