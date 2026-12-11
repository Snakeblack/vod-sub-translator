"""Verification tests for the optional Linux systemd --user unit and env example."""

from __future__ import annotations

import configparser
from pathlib import Path

import pytest

from vod_sub_service.api.security import SecuritySettings
from vod_sub_service.audio.extractor import ExtractorConfig
from vod_sub_service.cache.subtitle_cache import CacheConfig
from vod_sub_service.pipeline.config import PipelineConfig

REPO_ROOT = Path(__file__).resolve().parents[2]
UNIT_PATH = REPO_ROOT / "deploy" / "systemd" / "vod-sub-service.service"
ENV_EXAMPLE_PATH = REPO_ROOT / "deploy" / "systemd" / "service.env.example"


def _parse_unit_entries(unit_path: Path) -> tuple[configparser.ConfigParser, list[str]]:
    raw = unit_path.read_text(encoding="utf-8")
    env_lines: list[str] = []
    deduped_lines: list[str] = []
    for line in raw.splitlines():
        if line.startswith("Environment="):
            env_lines.append(line.split("=", 1)[1].strip())
            continue
        deduped_lines.append(line)

    parser = configparser.ConfigParser(interpolation=None)
    parser.optionxform = str  # type: ignore[assignment]
    parser.read_string("\n".join(deduped_lines))
    return parser, env_lines


def test_systemd_user_unit_enforces_loopback_and_hardening() -> None:
    assert UNIT_PATH.is_file(), f"Missing systemd unit template at {UNIT_PATH}"
    raw_text = UNIT_PATH.read_text(encoding="utf-8")
    assert "0.0.0.0" not in raw_text  # noqa: S104 - asserting unit never binds all interfaces
    assert "/home/" not in raw_text

    parser, env_lines = _parse_unit_entries(UNIT_PATH)
    assert parser.has_section("Unit")
    assert parser.has_section("Service")
    assert parser.has_section("Install")

    service = parser["Service"]
    assert service["Type"] == "simple"
    assert service["ExecStart"] == "%h/.local/bin/vod-sub-service"
    assert service["EnvironmentFile"] == "-%h/.config/vod-sub-translator/service.env"
    assert service["Restart"] == "on-failure"
    assert service["NoNewPrivileges"] == "true"
    assert service["PrivateTmp"] == "true"
    assert service["UMask"] == "0077"
    assert service["StandardOutput"] == "journal"
    assert service["StandardError"] == "journal"

    assert "VST_HOST=127.0.0.1" in env_lines
    assert "VST_PORT=8765" in env_lines
    assert parser["Install"]["WantedBy"] == "default.target"


def test_systemd_env_example_parses_cleanly_through_service_configs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert ENV_EXAMPLE_PATH.is_file(), f"Missing env example at {ENV_EXAMPLE_PATH}"

    parsed_active: dict[str, str] = {}
    parsed_all: dict[str, str] = {}
    for raw_line in ENV_EXAMPLE_PATH.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        is_commented = line.startswith("#")
        candidate = line.lstrip("#").strip() if is_commented else line
        if "=" not in candidate:
            continue
        key, value = candidate.split("=", 1)
        key = key.strip()
        if not key.startswith("VST_"):
            continue
        parsed_all[key] = value.strip()
        if not is_commented:
            parsed_active[key] = value.strip()

    assert parsed_active["VST_HOST"] == "127.0.0.1"
    assert "VST_ALLOWED_ORIGINS" in parsed_all
    assert "VST_AUTH_TOKEN" in parsed_all
    assert "VST_TRANSLATION_MODELS" in parsed_all

    for key, value in parsed_all.items():
        monkeypatch.setenv(key, value)

    security = SecuritySettings.from_env()
    extractor = ExtractorConfig.from_env()
    cache = CacheConfig.from_env()
    pipeline = PipelineConfig.from_env()

    assert security.host == "127.0.0.1"
    assert security.port == 8765
    assert security.allowed_origins == ("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",)
    assert security.auth_token == parsed_all["VST_AUTH_TOKEN"]
    assert extractor.ytdlp_timeout_sec > 0
    assert cache.ttl_sec > 0
    assert pipeline.resolve_translation_model("en", "es") == "Helsinki-NLP/opus-mt-en-es"
