"""Contract and security tests for the /v1 local companion HTTP service."""

from __future__ import annotations

import wave
from pathlib import Path

import pytest
import yaml
from fastapi.testclient import TestClient

from vod_sub_service.api.app import StubWindowProvider, create_app
from vod_sub_service.api.schemas import WindowRequest, WindowResponse
from vod_sub_service.api.security import CLIENT_HEADER_NAME, TOKEN_HEADER_NAME, SecuritySettings
from vod_sub_service.audio.extractor import (
    AudioExtractionError,
    AudioExtractionFailedError,
    AudioExtractionTimeoutError,
    ExtractorConfig,
    ExtractorUnavailableError,
    SubprocessAudioExtractor,
    SubprocessOutcome,
    VodNotFoundError,
    VodUnavailableError,
)
from vod_sub_service.cache.subtitle_cache import CacheConfig, DiskSubtitleCache
from vod_sub_service.provider import LocalWindowProvider

SAMPLE_CDN_URL = "https://d2e2de1etea730.cloudfront.net/abc123/audio_only/index-dvr.m3u8"


def _write_pcm_wav(path: Path, *, duration_sec: float = 30.0) -> None:
    frame_count = int(duration_sec * 16000)
    with wave.open(str(path), "wb") as wav_file:
        wav_file.setnchannels(1)
        wav_file.setsampwidth(2)
        wav_file.setframerate(16000)
        wav_file.writeframes(b"\x00\x00" * frame_count)

LOOPBACK_BASE_URL = "http://127.0.0.1:8765"
VALID_EXT_ORIGIN = "chrome-extension://" + ("a" * 32)
OTHER_EXT_ORIGIN = "chrome-extension://" + ("b" * 32)
CONTRACT_PATH = Path(__file__).resolve().parents[2] / "contracts" / "local-service-v1.openapi.yaml"


def _make_client(
    settings: SecuritySettings | None = None,
    window_provider: object | None = None,
) -> TestClient:
    app = create_app(
        settings=settings,
        window_provider=window_provider or StubWindowProvider(),  # type: ignore[arg-type]
    )
    return TestClient(app, base_url=LOOPBACK_BASE_URL, raise_server_exceptions=False)


def _make_local_provider(tmp_path: Path, *, available: bool = True) -> LocalWindowProvider:
    def offline_runner(argv: list[str], _timeout: float) -> SubprocessOutcome:
        if argv[0] == "yt-dlp":
            return SubprocessOutcome(returncode=0, stdout=SAMPLE_CDN_URL, stderr="")
        _write_pcm_wav(Path(argv[-1]), duration_sec=30.0)
        return SubprocessOutcome(returncode=0, stdout="", stderr="")

    return LocalWindowProvider(
        extractor=SubprocessAudioExtractor(
            config=ExtractorConfig(temp_root=tmp_path / "tmp"),
            runner=offline_runner,
            which=(lambda _name: "/usr/bin/tool") if available else (lambda _name: None),
        ),
        cache=DiskSubtitleCache(CacheConfig(cache_dir=tmp_path / "cache")),
    )


def test_openapi_contract_declares_v1_endpoints_and_security_headers() -> None:
    spec = yaml.safe_load(CONTRACT_PATH.read_text(encoding="utf-8"))
    assert spec["openapi"] == "3.1.0"
    assert "/v1/health" in spec["paths"]
    assert "/v1/windows" in spec["paths"]
    assert spec["servers"][0]["url"] == "http://127.0.0.1:8765"

    params = spec["components"]["parameters"]
    assert params["ClientHeader"]["name"] == CLIENT_HEADER_NAME
    assert params["ClientHeader"]["required"] is True
    assert params["OptionalTokenHeader"]["name"] == TOKEN_HEADER_NAME

    health_schema = spec["components"]["schemas"]["HealthResponse"]
    window_schema = spec["components"]["schemas"]["WindowResponse"]
    window_responses = spec["paths"]["/v1/windows"]["post"]["responses"]
    for expected_status in ("200", "401", "403", "404", "422", "500", "502", "503", "504"):
        assert expected_status in window_responses

    client = _make_client()
    health_res = client.get(
        "/v1/health",
        headers={"Origin": VALID_EXT_ORIGIN, CLIENT_HEADER_NAME: "extension/0.1.0"},
    )
    assert health_res.status_code == 200
    assert set(health_schema["required"]).issubset(health_res.json().keys())

    win_res = client.post(
        "/v1/windows",
        headers={"Origin": VALID_EXT_ORIGIN, CLIENT_HEADER_NAME: "extension/0.1.0"},
        json={
            "vod_id": "2345678901",
            "window_start_sec": 0,
            "window_end_sec": 30,
            "source_lang": "en",
            "target_lang": "es",
            "source_only": True,
        },
    )
    assert win_res.status_code == 200
    assert set(window_schema["required"]).issubset(win_res.json().keys())


def test_health_succeeds_for_allowed_extension_origin_and_sets_strict_headers() -> None:
    client = _make_client()
    response = client.get(
        "/v1/health",
        headers={"Origin": VALID_EXT_ORIGIN, CLIENT_HEADER_NAME: "extension/0.1.0"},
    )

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert body["api_version"] == "1"
    assert body["default_window_sec"] == 30
    assert body["device"] in {"cpu", "cuda"}
    assert response.headers["access-control-allow-origin"] == VALID_EXT_ORIGIN
    assert response.headers["vary"] == "Origin"
    assert response.headers["x-content-type-options"] == "nosniff"


def test_health_allows_loopback_request_without_origin_header() -> None:
    client = _make_client()
    response = client.get("/v1/health", headers={CLIENT_HEADER_NAME: "cli/0.1.0"})

    assert response.status_code == 200
    assert "access-control-allow-origin" not in response.headers


@pytest.mark.parametrize(
    "bad_origin",
    [
        "https://evil.example",
        "http://localhost:3000",
        "http://127.0.0.1:8765",
        "null",
        "*",
        "",
        "chrome-extension://short",
        "chrome-extension://" + ("z" * 32),
    ],
)
def test_disallowed_origin_returns_403_without_cors_header(bad_origin: str) -> None:
    client = _make_client()
    response = client.get(
        "/v1/health",
        headers={"Origin": bad_origin, CLIENT_HEADER_NAME: "extension/0.1.0"},
    )

    assert response.status_code == 403
    assert response.json()["error"]["code"] == "forbidden_origin"
    assert "access-control-allow-origin" not in response.headers


def test_explicit_allowed_origins_blocks_other_extensions() -> None:
    client = _make_client(SecuritySettings(allowed_origins=(VALID_EXT_ORIGIN,)))

    allowed = client.get(
        "/v1/health",
        headers={"Origin": VALID_EXT_ORIGIN, CLIENT_HEADER_NAME: "extension/0.1.0"},
    )
    assert allowed.status_code == 200

    blocked = client.get(
        "/v1/health",
        headers={"Origin": OTHER_EXT_ORIGIN, CLIENT_HEADER_NAME: "extension/0.1.0"},
    )
    assert blocked.status_code == 403
    assert blocked.json()["error"]["code"] == "forbidden_origin"


def test_preflight_options_validates_origin_strictly() -> None:
    client = _make_client()

    valid = client.options("/v1/windows", headers={"Origin": VALID_EXT_ORIGIN})
    assert valid.status_code == 204
    assert valid.headers["access-control-allow-origin"] == VALID_EXT_ORIGIN
    assert CLIENT_HEADER_NAME in valid.headers["access-control-allow-headers"]
    assert TOKEN_HEADER_NAME in valid.headers["access-control-allow-headers"]

    missing_origin = client.options("/v1/windows")
    assert missing_origin.status_code == 403

    bad_origin = client.options("/v1/windows", headers={"Origin": "https://twitch.tv"})
    assert bad_origin.status_code == 403
    assert "access-control-allow-origin" not in bad_origin.headers


@pytest.mark.parametrize("bad_host", ["evil.example:8765", "localhost:8765", "0.0.0.0:8765"])
def test_non_loopback_host_header_rejected_to_block_dns_rebinding(bad_host: str) -> None:
    client = _make_client()
    response = client.get(
        "/v1/health",
        headers={"Host": bad_host, CLIENT_HEADER_NAME: "extension/0.1.0"},
    )

    assert response.status_code == 403
    assert response.json()["error"]["code"] == "forbidden_host"


def test_security_settings_refuses_non_loopback_bind_address() -> None:
    with pytest.raises(ValueError, match="127.0.0.1"):
        SecuritySettings(host="0.0.0.0")  # noqa: S104


def test_missing_or_invalid_client_header_returns_401() -> None:
    client = _make_client()

    missing = client.get("/v1/health", headers={"Origin": VALID_EXT_ORIGIN})
    assert missing.status_code == 401
    assert missing.json()["error"]["code"] == "unauthorized_client"
    assert missing.headers["access-control-allow-origin"] == VALID_EXT_ORIGIN

    invalid = client.get(
        "/v1/health",
        headers={"Origin": VALID_EXT_ORIGIN, CLIENT_HEADER_NAME: "bad header; drop"},
    )
    assert invalid.status_code == 401
    assert invalid.json()["error"]["code"] == "unauthorized_client"


def test_optional_auth_token_enforced_when_configured() -> None:
    expected_token = "local-fixture-token"  # noqa: S105
    client = _make_client(SecuritySettings(auth_token=expected_token))

    missing = client.get(
        "/v1/health",
        headers={"Origin": VALID_EXT_ORIGIN, CLIENT_HEADER_NAME: "extension/0.1.0"},
    )
    assert missing.status_code == 401
    assert missing.json()["error"]["code"] == "unauthorized_token"

    wrong = client.get(
        "/v1/health",
        headers={
            "Origin": VALID_EXT_ORIGIN,
            CLIENT_HEADER_NAME: "extension/0.1.0",
            TOKEN_HEADER_NAME: "wrong-token",
        },
    )
    assert wrong.status_code == 401

    ok = client.get(
        "/v1/health",
        headers={
            "Origin": VALID_EXT_ORIGIN,
            CLIENT_HEADER_NAME: "extension/0.1.0",
            TOKEN_HEADER_NAME: expected_token,
        },
    )
    assert ok.status_code == 200


def test_post_windows_returns_aligned_stub_cues() -> None:
    client = _make_client()
    response = client.post(
        "/v1/windows",
        headers={"Origin": VALID_EXT_ORIGIN, CLIENT_HEADER_NAME: "extension/0.1.0"},
        json={
            "vod_id": "2345678901",
            "window_start_sec": 30,
            "window_end_sec": 60,
            "source_lang": "en",
            "target_lang": "es",
            "source_only": True,
        },
    )

    assert response.status_code == 200
    body = response.json()
    assert body["api_version"] == "1"
    assert body["vod_id"] == "2345678901"
    assert body["cached"] is False
    assert len(body["cues"]) == 1
    cue = body["cues"][0]
    assert 30.0 <= cue["start_sec"] < cue["end_sec"] <= 60.0
    assert cue["detected_lang"] == "en"


@pytest.mark.parametrize(
    "bad_vod_id",
    [
        "https://www.twitch.tv/videos/12345",
        "12345;rm -rf /",
        "../12345",
        "abc123",
        "",
        " 12345 ",
        12345,
        "1" * 21,
    ],
)
def test_post_windows_rejects_non_numeric_vod_ids_with_422(bad_vod_id: object) -> None:
    client = _make_client()
    response = client.post(
        "/v1/windows",
        headers={"Origin": VALID_EXT_ORIGIN, CLIENT_HEADER_NAME: "extension/0.1.0"},
        json={
            "vod_id": bad_vod_id,
            "window_start_sec": 0,
            "window_end_sec": 30,
            "source_lang": "en",
            "target_lang": "es",
            "source_only": True,
        },
    )

    assert response.status_code == 422
    payload = response.json()
    assert payload["error"]["code"] == "validation_error"
    assert isinstance(payload["error"]["message"], str)


@pytest.mark.parametrize(
    "window_override",
    [
        {"window_start_sec": -1, "window_end_sec": 30},
        {"window_start_sec": 30, "window_end_sec": 30},
        {"window_start_sec": 60, "window_end_sec": 30},
        {"window_start_sec": 0, "window_end_sec": 300},
        {"window_start_sec": True, "window_end_sec": 30},
        {"source_lang": "ENGLISH"},
        {"target_lang": "es;ls"},
        {"unexpected_field": "nope"},
    ],
)
def test_post_windows_rejects_invalid_bounds_languages_and_extra_fields(
    window_override: dict[str, object],
) -> None:
    client = _make_client()
    payload: dict[str, object] = {
        "vod_id": "2345678901",
        "window_start_sec": 0,
        "window_end_sec": 30,
        "source_lang": "en",
        "target_lang": "es",
        "source_only": True,
    }
    payload.update(window_override)

    response = client.post(
        "/v1/windows",
        headers={"Origin": VALID_EXT_ORIGIN, CLIENT_HEADER_NAME: "extension/0.1.0"},
        json=payload,
    )

    assert response.status_code == 422
    assert response.json()["error"]["code"] == "validation_error"


def test_unhandled_provider_error_returns_safe_500_envelope() -> None:
    class ExplodingProvider:
        def get_window(self, request: WindowRequest) -> WindowResponse:
            raise RuntimeError("sensitive internal trace detail")

    client = _make_client(window_provider=ExplodingProvider())
    response = client.post(
        "/v1/windows",
        headers={"Origin": VALID_EXT_ORIGIN, CLIENT_HEADER_NAME: "extension/0.1.0"},
        json={
            "vod_id": "2345678901",
            "window_start_sec": 0,
            "window_end_sec": 30,
            "source_lang": "en",
            "target_lang": "es",
            "source_only": True,
        },
    )

    assert response.status_code == 500
    body = response.json()
    assert body == {
        "error": {
            "code": "internal_error",
            "message": "Internal server error",
        }
    }
    assert "sensitive internal trace detail" not in response.text


def test_local_window_provider_endpoint_extracts_caches_and_reports_local_health(
    tmp_path: Path,
) -> None:
    provider = _make_local_provider(tmp_path, available=True)
    client = _make_client(window_provider=provider)

    health = client.get(
        "/v1/health",
        headers={"Origin": VALID_EXT_ORIGIN, CLIENT_HEADER_NAME: "extension/0.1.0"},
    )
    assert health.status_code == 200
    health_body = health.json()
    assert health_body["status"] == "ok"
    assert health_body["mode"] == "local"
    assert health_body["capabilities"] == {
        "windowed_audio": True,
        "source_lang_filter": False,
        "cache": True,
    }

    payload = {
        "vod_id": "2345678901",
        "window_start_sec": 30,
        "window_end_sec": 60,
        "source_lang": "en",
        "target_lang": "es",
        "source_only": True,
    }
    first = client.post(
        "/v1/windows",
        headers={"Origin": VALID_EXT_ORIGIN, CLIENT_HEADER_NAME: "extension/0.1.0"},
        json=payload,
    )
    assert first.status_code == 200
    assert first.json()["cached"] is False
    assert "Audio_Only extracted" in first.json()["cues"][0]["text"]
    assert list((tmp_path / "tmp").iterdir()) == []

    second = client.post(
        "/v1/windows",
        headers={"Origin": VALID_EXT_ORIGIN, CLIENT_HEADER_NAME: "extension/0.1.0"},
        json=payload,
    )
    assert second.status_code == 200
    assert second.json()["cached"] is True
    assert second.json()["cues"] == first.json()["cues"]


def test_health_reports_degraded_when_extractor_tools_are_unavailable(tmp_path: Path) -> None:
    client = _make_client(window_provider=_make_local_provider(tmp_path, available=False))
    health = client.get(
        "/v1/health",
        headers={"Origin": VALID_EXT_ORIGIN, CLIENT_HEADER_NAME: "extension/0.1.0"},
    )
    assert health.status_code == 200
    body = health.json()
    assert body["status"] == "degraded"
    assert body["mode"] == "local"
    assert body["capabilities"]["windowed_audio"] is False
    assert body["capabilities"]["cache"] is True


@pytest.mark.parametrize(
    ("exc", "expected_status", "expected_code"),
    [
        (VodUnavailableError(), 403, "vod_unavailable"),
        (VodNotFoundError(), 404, "vod_not_found"),
        (AudioExtractionFailedError(), 502, "audio_extraction_failed"),
        (ExtractorUnavailableError(), 503, "extractor_unavailable"),
        (AudioExtractionTimeoutError(), 504, "audio_extraction_timeout"),
    ],
)
def test_typed_audio_extraction_errors_map_to_openapi_status_and_preserve_headers(
    exc: AudioExtractionError,
    expected_status: int,
    expected_code: str,
) -> None:
    class FailingExtractionProvider:
        def get_window(self, request: WindowRequest) -> WindowResponse:
            raise exc

    client = _make_client(window_provider=FailingExtractionProvider())
    response = client.post(
        "/v1/windows",
        headers={"Origin": VALID_EXT_ORIGIN, CLIENT_HEADER_NAME: "extension/0.1.0"},
        json={
            "vod_id": "2345678901",
            "window_start_sec": 0,
            "window_end_sec": 30,
            "source_lang": "en",
            "target_lang": "es",
            "source_only": True,
        },
    )

    assert response.status_code == expected_status
    body = response.json()
    assert body["error"]["code"] == expected_code
    assert isinstance(body["error"]["message"], str)
    assert response.headers["access-control-allow-origin"] == VALID_EXT_ORIGIN
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["cache-control"] == "no-store"
