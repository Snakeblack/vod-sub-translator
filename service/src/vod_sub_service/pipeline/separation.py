"""Optional pre-transcription audio separation: vocal isolation and two-speaker split.

Stages (ADR 0003 amendment, ADR 0006):
- ``vocals``: Demucs ``htdemucs`` keeps the vocal stem and drops music/effects.
- ``speakers``: ClearerVoice ``MossFormer2_SS_16K`` splits the mix into two speaker tracks.

Every stage works on 16 kHz mono float32 arrays. Any failure (missing optional extra,
CUDA OOM, model download/load error) falls back to the unseparated input with one
structured warning per stage, so a window is never lost because of separation.
"""

from __future__ import annotations

import json
import logging
import threading
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any, Protocol

import numpy as np

from vod_sub_service.pipeline.config import ALLOWED_SEPARATION_MODES
from vod_sub_service.pipeline.types import ComputeDevice

logger = logging.getLogger("vod_sub_service.pipeline.separation")


class AudioSeparationStage(Protocol):
    """One separation stage mapping a 16 kHz mono track to one or more 16 kHz mono tracks."""

    name: str

    def separate(self, samples: np.ndarray, sample_rate_hz: int) -> list[np.ndarray]: ...


def _warn_once(seen: set[str], event: str, **fields: object) -> None:
    key = f"{event}:{fields.get('stage')}"
    if key in seen:
        return
    seen.add(key)
    logger.warning(json.dumps({"event": event, **fields}, separators=(",", ":")))


def _fit_length(track: np.ndarray, length: int) -> np.ndarray:
    track = np.asarray(track, dtype=np.float32).reshape(-1)
    if track.shape[0] >= length:
        return track[:length]
    return np.pad(track, (0, length - track.shape[0]))


def _torch_device(device: ComputeDevice) -> Any:
    import torch

    if device == "cuda" and torch.cuda.is_available():
        return torch.device("cuda")
    return torch.device("cpu")


class DemucsVocalStage:
    """Demucs htdemucs vocal stem extraction (MIT), resampled 16 kHz <-> model rate."""

    name = "vocals"

    def __init__(self, device: ComputeDevice, model_name: str = "htdemucs") -> None:
        self._device = device
        self._model_name = model_name
        self._model: Any = None

    def _load(self) -> Any:
        if self._model is None:
            from demucs.pretrained import get_model

            model = get_model(self._model_name)
            model.to(_torch_device(self._device)).eval()
            self._model = model
        return self._model

    def separate(self, samples: np.ndarray, sample_rate_hz: int) -> list[np.ndarray]:
        import julius
        import torch
        from demucs.apply import apply_model

        model = self._load()
        device = _torch_device(self._device)
        with torch.inference_mode():
            wav = torch.from_numpy(np.ascontiguousarray(samples, dtype=np.float32)).to(device)
            upsampled = julius.resample_frac(wav, sample_rate_hz, model.samplerate)
            mix = upsampled.unsqueeze(0).expand(model.audio_channels, -1).unsqueeze(0)
            stems = apply_model(model, mix, device=device, shifts=0, split=True, progress=False)
            vocals = stems[0, model.sources.index("vocals")].mean(0)
            down = julius.resample_frac(vocals, model.samplerate, sample_rate_hz)
            track = down.float().cpu().numpy()
        return [_fit_length(track, samples.shape[0])]


class MossFormer2SpeakerStage:
    """ClearerVoice MossFormer2_SS_16K two-speaker separation (Apache-2.0)."""

    name = "speakers"

    def __init__(self, device: ComputeDevice, checkpoint_root: Path) -> None:
        self._device = device
        self._checkpoint_dir = checkpoint_root / "clearvoice" / "MossFormer2_SS_16K"
        self._model: Any = None
        self._args: Any = None
        self._torch_device: Any = None

    def _load(self) -> tuple[Any, Any, Any]:
        if self._model is None:
            from clearvoice.network_wrapper import network_wrapper
            from clearvoice.networks import CLS_MossFormer2_SS_16K

            wrapper = network_wrapper()
            wrapper.model_name = "MossFormer2_SS_16K"
            wrapper.load_args_ss()
            args = wrapper.args
            # ClearerVoice defaults to a CWD-relative checkpoint dir; pin it to the model cache.
            self._checkpoint_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            args.checkpoint_dir = str(self._checkpoint_dir)
            loaded = CLS_MossFormer2_SS_16K(args)
            device = _torch_device(self._device)
            loaded.model.to(device).eval()
            self._model, self._args, self._torch_device = loaded.model, args, device
        return self._model, self._args, self._torch_device

    def separate(self, samples: np.ndarray, sample_rate_hz: int) -> list[np.ndarray]:
        import torch
        from clearvoice.utils.decode import decode_one_audio

        if sample_rate_hz != 16000:
            raise ValueError("MossFormer2_SS_16K requires 16 kHz audio")
        model, args, device = self._load()
        with torch.inference_mode():
            outputs = decode_one_audio(
                model,
                device,
                np.asarray(samples, dtype=np.float32)[None, :],
                args,
            )
        return [_fit_length(track, samples.shape[0]) for track in outputs]


StageFactory = Callable[[], AudioSeparationStage]


class AudioSeparator:
    """Run the configured separation stages in order, falling back to the input on failure."""

    def __init__(self, stages: Sequence[StageFactory]) -> None:
        self._stage_factories = list(stages)
        self._stages: list[AudioSeparationStage | None] = [None] * len(self._stage_factories)
        self._disabled: list[bool] = [False] * len(self._stage_factories)
        self._lock = threading.Lock()
        self._warned: set[str] = set()

    @property
    def enabled(self) -> bool:
        return bool(self._stage_factories)

    def _stage(self, index: int) -> AudioSeparationStage | None:
        if self._disabled[index]:
            return None
        if self._stages[index] is None:
            try:
                self._stages[index] = self._stage_factories[index]()
            except Exception as exc:
                self._disabled[index] = True
                _warn_once(
                    self._warned,
                    "audio_separation_unavailable",
                    stage=index,
                    error_type=type(exc).__name__,
                )
                return None
        return self._stages[index]

    def separate(self, samples: np.ndarray, sample_rate_hz: int) -> list[np.ndarray]:
        """Return separated 16 kHz mono tracks, or ``[samples]`` when nothing applies."""
        tracks = [samples]
        with self._lock:
            for index in range(len(self._stage_factories)):
                stage = self._stage(index)
                if stage is None:
                    continue
                next_tracks: list[np.ndarray] = []
                for track in tracks:
                    try:
                        produced = stage.separate(track, sample_rate_hz)
                    except Exception as exc:
                        _warn_once(
                            self._warned,
                            "audio_separation_failed_fallback",
                            stage=stage.name,
                            error_type=type(exc).__name__,
                        )
                        produced = [track]
                    next_tracks.extend(produced or [track])
                tracks = next_tracks
        return tracks


def build_audio_separator(
    mode: str,
    *,
    device: ComputeDevice,
    checkpoint_root: Path,
) -> AudioSeparator:
    """Build the separator for a VST_SEPARATION mode (``off`` yields no stages)."""
    if mode not in ALLOWED_SEPARATION_MODES:
        raise ValueError(f"Unsupported separation mode: {mode!r}")
    factories: list[StageFactory] = []
    if mode in {"vocals", "vocals+speakers"}:
        factories.append(lambda: DemucsVocalStage(device))
    if mode in {"speakers", "vocals+speakers"}:
        factories.append(lambda: MossFormer2SpeakerStage(device, checkpoint_root))
    return AudioSeparator(factories)
