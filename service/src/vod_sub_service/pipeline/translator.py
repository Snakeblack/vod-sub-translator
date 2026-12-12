"""Local OPUS-MT neural translation port supporting CTranslate2 and Hugging Face MarianMT."""

from __future__ import annotations

import importlib.util
import json
import logging
import threading
from collections import OrderedDict
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any, Protocol

from vod_sub_service.pipeline.config import PipelineConfig
from vod_sub_service.pipeline.transcriber import (
    _is_cuda_runtime_error,
    probe_cuda_available,
    resolve_compute_device,
)
from vod_sub_service.pipeline.types import (
    ComputeDevice,
    PipelineError,
    PipelineExecutionError,
    PipelineUnavailableError,
    UnsupportedLanguagePairError,
)

logger = logging.getLogger("vod_sub_service.pipeline.translator")


class TextTranslator(Protocol):
    """Outbound port translating batches of subtitle strings for a language pair."""

    def supports_pair(self, source_lang: str, target_lang: str) -> bool: ...

    def is_available(self) -> bool: ...

    def translate_batch(
        self,
        texts: Sequence[str],
        *,
        source_lang: str,
        target_lang: str,
    ) -> list[str]: ...


class PairTranslatorBackend(Protocol):
    """Loaded single-pair translation model backend."""

    def translate_batch(self, texts: Sequence[str]) -> list[str]: ...

    def close(self) -> None: ...


BackendLoader = Callable[[str, str, ComputeDevice], PairTranslatorBackend]


def _emit_warning(event: str, **fields: object) -> None:
    logger.warning(json.dumps({"event": event, **fields}, separators=(",", ":")))


def is_ctranslate2_model_dir(model_spec: str) -> bool:
    """Return True when model_spec points to a local CTranslate2 directory with model.bin."""
    if not model_spec.startswith("/"):
        return False
    candidate = Path(model_spec)
    return candidate.is_dir() and (candidate / "model.bin").is_file()


def _ct2_runtime_available() -> bool:
    return (
        importlib.util.find_spec("ctranslate2") is not None
        and importlib.util.find_spec("sentencepiece") is not None
    )


def _transformers_runtime_available() -> bool:
    return (
        importlib.util.find_spec("transformers") is not None
        and importlib.util.find_spec("sentencepiece") is not None
        and importlib.util.find_spec("torch") is not None
    )


def _clear_cuda_cache_quietly() -> None:
    if importlib.util.find_spec("torch") is None:
        return
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except (ImportError, RuntimeError):
        logger.debug("Skipping torch CUDA cache release during translator eviction")


class _CTranslate2OpusBackend:
    """Fast CTranslate2 + SentencePiece backend for pre-converted local OPUS-MT dirs."""

    def __init__(
        self,
        model_dir: Path,
        *,
        device: ComputeDevice,
        beam_size: int,
        max_new_tokens: int,
    ) -> None:
        try:
            import ctranslate2
            import sentencepiece as spm
        except ImportError as exc:
            raise PipelineUnavailableError(
                "ctranslate2 and sentencepiece are required for local CTranslate2 translation"
            ) from exc

        source_spm = model_dir / "source.spm"
        target_spm = model_dir / "target.spm"
        shared_spm = model_dir / "sentencepiece.bpe.model"
        if not source_spm.is_file() and shared_spm.is_file():
            source_spm = shared_spm
        if not target_spm.is_file() and shared_spm.is_file():
            target_spm = shared_spm
        if not source_spm.is_file() or not target_spm.is_file():
            raise PipelineUnavailableError(
                "Local CTranslate2 OPUS-MT directory is missing SentencePiece tokenizer files"
            )

        compute_type = "float16" if device == "cuda" else "int8"
        self._beam_size = beam_size
        self._max_new_tokens = max_new_tokens
        self._translator: Any = ctranslate2.Translator(
            str(model_dir),
            device=device,
            compute_type=compute_type,
        )
        self._sp_src: Any = spm.SentencePieceProcessor(model_file=str(source_spm))
        self._sp_tgt: Any = spm.SentencePieceProcessor(model_file=str(target_spm))

    def translate_batch(self, texts: Sequence[str]) -> list[str]:
        tokenized = [
            list(self._sp_src.encode(text, out_type=str)) + ["</s>"]
            for text in texts
        ]
        results = self._translator.translate_batch(
            tokenized,
            beam_size=self._beam_size,
            max_decoding_length=self._max_new_tokens,
        )
        decoded: list[str] = []
        for item in results:
            tokens = list(item.hypotheses[0]) if item.hypotheses else []
            if "</s>" in tokens:
                tokens = tokens[: tokens.index("</s>")]
            tokens = [tok for tok in tokens if tok != "<pad>"]
            decoded.append(str(self._sp_tgt.decode(tokens)))
        return decoded

    def close(self) -> None:
        self._translator = None
        self._sp_src = None
        self._sp_tgt = None


class _TransformersMarianBackend:
    """Hugging Face MarianMT backend with trust_remote_code=False and CUDA float16 support."""

    def __init__(
        self,
        model_spec: str,
        *,
        device: ComputeDevice,
        cache_dir: Path,
        beam_size: int,
        max_new_tokens: int,
    ) -> None:
        try:
            import torch
            from transformers import MarianMTModel, MarianTokenizer
        except ImportError as exc:
            raise PipelineUnavailableError(
                "transformers, sentencepiece, and torch are required for Hugging Face OPUS-MT"
            ) from exc

        self._torch: Any = torch
        self._beam_size = beam_size
        self._max_new_tokens = max_new_tokens
        use_cuda = device == "cuda" and bool(torch.cuda.is_available())
        self._torch_device = "cuda" if use_cuda else "cpu"

        cache_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self._tokenizer: Any = MarianTokenizer.from_pretrained(
            model_spec,
            cache_dir=str(cache_dir),
            trust_remote_code=False,
        )
        model: Any = MarianMTModel.from_pretrained(
            model_spec,
            cache_dir=str(cache_dir),
            trust_remote_code=False,
        )
        if use_cuda:
            model = model.to(dtype=torch.float16, device="cuda")
        else:
            model = model.to(device="cpu")
        model.eval()
        self._model = model

    def translate_batch(self, texts: Sequence[str]) -> list[str]:
        encoded = self._tokenizer(
            list(texts),
            return_tensors="pt",
            padding=True,
            truncation=True,
            max_length=512,
        )
        encoded = {key: tensor.to(self._torch_device) for key, tensor in encoded.items()}
        with self._torch.inference_mode():
            generated = self._model.generate(
                **encoded,
                num_beams=self._beam_size,
                max_new_tokens=self._max_new_tokens,
            )
        decoded = self._tokenizer.batch_decode(generated, skip_special_tokens=True)
        return [str(item) for item in decoded]

    def close(self) -> None:
        self._model = None
        self._tokenizer = None
        _clear_cuda_cache_quietly()


class OpusMTTranslator:
    """Configurable local OPUS-MT translator with LRU VRAM cap and CUDA->CPU fallback."""

    def __init__(
        self,
        config: PipelineConfig | None = None,
        *,
        backend_loader: BackendLoader | None = None,
        cuda_probe: Callable[[], bool] | None = None,
        availability_probe: Callable[[], bool] | None = None,
    ) -> None:
        self._config = config or PipelineConfig()
        self._backend_loader = backend_loader or self._default_backend_loader
        self._cuda_probe = cuda_probe or probe_cuda_available
        self._availability_probe = availability_probe
        self._lock = threading.Lock()
        self._loaded: OrderedDict[str, PairTranslatorBackend] = OrderedDict()
        self._forced_cpu_fallback = False

    @property
    def device(self) -> ComputeDevice:
        if self._forced_cpu_fallback:
            return "cpu"
        resolved, _ready = resolve_compute_device(
            self._config.device_preference,
            cuda_probe=self._cuda_probe,
        )
        return resolved

    def supports_pair(self, source_lang: str, target_lang: str) -> bool:
        """Return True when source_lang == target_lang or a pair model is configured."""
        src = source_lang.strip().lower()
        tgt = target_lang.strip().lower()
        if src == tgt:
            return True
        return self._config.resolve_translation_model(src, tgt) is not None

    def is_available(self) -> bool:
        """Return True when configured translator runtime and device constraints are satisfied."""
        if self._availability_probe is not None:
            return bool(self._availability_probe())

        if not self._forced_cpu_fallback:
            _resolved, device_ready = resolve_compute_device(
                self._config.device_preference,
                cuda_probe=self._cuda_probe,
            )
            if not device_ready:
                return False

        backend = self._config.translator_backend
        if backend == "ctranslate2":
            return _ct2_runtime_available()
        if backend == "transformers":
            return _transformers_runtime_available()

        # In auto mode, check if at least one configured pair can be served by available runtimes.
        model_specs = [spec for _pair, spec in self._config.translation_models]
        has_ct2_models = any(is_ctranslate2_model_dir(spec) for spec in model_specs)
        has_hf_models = any(not is_ctranslate2_model_dir(spec) for spec in model_specs)
        if has_ct2_models and _ct2_runtime_available():
            return True
        if has_hf_models and _transformers_runtime_available():
            return True
        return False

    def loaded_pairs(self) -> list[str]:
        """Return currently cached translation pairs in LRU order (oldest first)."""
        with self._lock:
            return list(self._loaded.keys())

    def _can_fallback_to_cpu(self, active_device: ComputeDevice) -> bool:
        return (
            active_device == "cuda"
            and self._config.device_preference == "auto"
            and self._config.allow_cpu_fallback
            and not self._forced_cpu_fallback
        )

    def _default_backend_loader(
        self,
        pair_key: str,
        model_spec: str,
        device: ComputeDevice,
    ) -> PairTranslatorBackend:
        _ = pair_key
        backend_pref = self._config.translator_backend
        use_ct2 = backend_pref == "ctranslate2" or (
            backend_pref == "auto" and is_ctranslate2_model_dir(model_spec)
        )
        if use_ct2:
            if not is_ctranslate2_model_dir(model_spec):
                raise PipelineUnavailableError(
                    "CTranslate2 translator backend requires a local directory containing model.bin"
                )
            return _CTranslate2OpusBackend(
                Path(model_spec),
                device=device,
                beam_size=self._config.translator_beam_size,
                max_new_tokens=self._config.translator_max_new_tokens,
            )

        return _TransformersMarianBackend(
            model_spec,
            device=device,
            cache_dir=self._config.model_cache_dir,
            beam_size=self._config.translator_beam_size,
            max_new_tokens=self._config.translator_max_new_tokens,
        )

    def _evict_all_locked(self) -> None:
        while self._loaded:
            _pair, backend = self._loaded.popitem(last=False)
            backend.close()

    def _get_or_load_locked(
        self,
        pair_key: str,
        model_spec: str,
    ) -> tuple[PairTranslatorBackend, ComputeDevice]:
        active_device = self.device
        if self._config.device_preference == "cuda" and not self._cuda_probe():
            raise PipelineUnavailableError(
                "CUDA device was explicitly requested but no usable NVIDIA CUDA runtime was found"
            )

        cached = self._loaded.get(pair_key)
        if cached is not None:
            self._loaded.move_to_end(pair_key)
            return cached, active_device

        while len(self._loaded) >= self._config.max_loaded_translators:
            _evicted_pair, evicted_backend = self._loaded.popitem(last=False)
            evicted_backend.close()

        try:
            loaded = self._backend_loader(pair_key, model_spec, active_device)
        except PipelineError:
            raise
        except Exception as exc:
            if self._can_fallback_to_cpu(active_device) and _is_cuda_runtime_error(exc):
                _emit_warning("translator_cuda_fallback_to_cpu", stage="model_load", pair=pair_key)
                self._forced_cpu_fallback = True
                self._evict_all_locked()
                try:
                    loaded = self._backend_loader(pair_key, model_spec, "cpu")
                except PipelineError:
                    raise
                except Exception as cpu_exc:
                    raise PipelineUnavailableError(
                        "Failed to load OPUS-MT translator model on CUDA or CPU fallback"
                    ) from cpu_exc
                self._loaded[pair_key] = loaded
                return loaded, "cpu"
            raise PipelineUnavailableError("Failed to initialize local OPUS-MT translator") from exc

        self._loaded[pair_key] = loaded
        return loaded, active_device

    def _run_batches(
        self,
        backend: PairTranslatorBackend,
        texts: Sequence[str],
    ) -> list[str]:
        outputs: list[str] = []
        batch_size = self._config.translator_batch_size
        for start_idx in range(0, len(texts), batch_size):
            batch = list(texts[start_idx : start_idx + batch_size])
            translated = list(backend.translate_batch(batch))
            if len(translated) != len(batch):
                raise PipelineExecutionError(
                    "Local translator returned mismatched output count for batch"
                )
            outputs.extend(translated)
        return outputs

    def translate_batch(
        self,
        texts: Sequence[str],
        *,
        source_lang: str,
        target_lang: str,
    ) -> list[str]:
        """Translate texts in bounded batches, preserving 1:1 order and count."""
        if not texts:
            return []

        src = source_lang.strip().lower()
        tgt = target_lang.strip().lower()
        if src == tgt:
            return [str(item) for item in texts]

        model_spec = self._config.resolve_translation_model(src, tgt)
        if model_spec is None:
            raise UnsupportedLanguagePairError(
                f"No translation model is configured for language pair {src}->{tgt}"
            )

        pair_key = f"{src}->{tgt}"
        with self._lock:
            backend, active_device = self._get_or_load_locked(pair_key, model_spec)
            try:
                return self._run_batches(backend, texts)
            except PipelineError:
                raise
            except Exception as exc:
                if self._can_fallback_to_cpu(active_device) and _is_cuda_runtime_error(exc):
                    _emit_warning(
                        "translator_cuda_fallback_to_cpu",
                        stage="translate",
                        pair=pair_key,
                    )
                    self._forced_cpu_fallback = True
                    self._evict_all_locked()
                    cpu_backend, _cpu_dev = self._get_or_load_locked(pair_key, model_spec)
                    try:
                        return self._run_batches(cpu_backend, texts)
                    except PipelineError:
                        raise
                    except Exception as cpu_exc:
                        raise PipelineExecutionError(
                            "Local translation failed on CPU fallback"
                        ) from cpu_exc
                raise PipelineExecutionError("Local neural translation failed") from exc
