"""CLI entrypoint for running the local companion service on 127.0.0.1."""

from __future__ import annotations

import logging
import sys

import uvicorn

from vod_sub_service.api.app import create_app
from vod_sub_service.api.security import SecuritySettings
from vod_sub_service.audio.extractor import ExtractorConfig
from vod_sub_service.cache.subtitle_cache import CacheConfig
from vod_sub_service.pipeline.config import PipelineConfig


def configure_logging() -> None:
    """Configure structured stdout logging for CLI and journald capture."""
    logging.basicConfig(
        stream=sys.stdout,
        level=logging.INFO,
        format="%(message)s",
    )


def run() -> None:
    """Start the FastAPI service strictly on 127.0.0.1."""
    configure_logging()
    settings = SecuritySettings.from_env()
    extractor_config = ExtractorConfig.from_env()
    cache_config = CacheConfig.from_env()
    pipeline_config = PipelineConfig.from_env()
    app = create_app(
        settings=settings,
        extractor_config=extractor_config,
        cache_config=cache_config,
        pipeline_config=pipeline_config,
    )
    uvicorn.run(
        app,
        host=settings.host,
        port=settings.port,
        log_level="info",
    )


if __name__ == "__main__":
    run()
