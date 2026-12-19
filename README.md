# vod-sub-translator

Local, zero-cost translated subtitles for public Twitch VODs (`/videos/<vod_id>`) in Brave and Chrome.
A Chromium MV3 extension synchronizes a subtitle overlay to the Twitch player and schedules look-ahead windows against a local Linux companion service (`127.0.0.1`) that extracts bounded `Audio_Only` segments, transcribes in multilingual mode, filters to the chosen source language, and translates locally on GPU (or CPU fallback). When the service is unreachable, the extension falls back to an engine that runs inside the browser on WebGPU.

## Prerequisites

- Linux with Brave or Chrome (Manifest V3)
- `yt-dlp` and `ffmpeg` on `PATH`
- `uv` (Python 3.12 managed automatically) and `pnpm` (Node.js)
- Optional: NVIDIA GPU with CUDA 12 runtime for accelerated inference (`auto` falls back to CPU)

## Quickstart

### 1. Start the local companion service

1. Install Python dependencies for NVIDIA GPU + Hugging Face OPUS-MT weights (or drop `--extra cuda` on CPU-only hosts):

   ```bash
   uv sync --project service --extra cuda --extra hf-translator
   ```

   For optional audio separation (`VST_SEPARATION`, see `deploy/systemd/service.env.example`), add `--extra separation` to the same command. `uv sync` removes any extra it is not given, so always list them together.

2. Run the service on loopback (`127.0.0.1:8765`):

   ```bash
   uv run --project service vod-sub-service
   ```

3. Verify the `/v1/health` endpoint responds with `api_version: "1"`:

   ```bash
   curl -sS -H 'X-VST-Client: cli/0.1.0' http://127.0.0.1:8765/v1/health
   ```

   You should see JSON with `"status":"ok"` (or `"degraded"` if `yt-dlp`, `ffmpeg`, or the ML runtime is missing), `"api_version":"1"`, and `"device":"cuda"` or `"cpu"`.

### 2. Build and load the browser extension

1. Install extension dependencies and build the MV3 bundle:

   ```bash
   pnpm --dir extension install
   pnpm --dir extension build
   ```

2. Open `brave://extensions` or `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `extension/dist`.
3. Click the **VOD Sub Translator** toolbar icon and confirm **Connection** shows **Connected**, with your compute device (`CUDA GPU` or `CPU`) and capabilities (`Audio_Only`, `Lang filter`, `Disk cache`).
4. Open a public Twitch VOD (`https://www.twitch.tv/videos/<vod_id>`), pick **Source language** and **Target language** (default `en -> es`), keep **Source language only** checked, and play the video.

## Optional: Run in the background with `systemd --user`

1. Expose the `vod-sub-service` executable under `~/.local/bin` (from the repository root):

   ```bash
   mkdir -p ~/.local/bin ~/.config/vod-sub-translator ~/.config/systemd/user
   ln -sf "$(pwd)/service/.venv/bin/vod-sub-service" ~/.local/bin/vod-sub-service
   ```

2. Create a local environment file (optional, set `VST_ALLOWED_ORIGINS` to your unpacked extension ID and optionally `VST_AUTH_TOKEN`):

   ```bash
   cp deploy/systemd/service.env.example ~/.config/vod-sub-translator/service.env
   chmod 600 ~/.config/vod-sub-translator/service.env
   ```

3. Install and start the user unit:

   ```bash
   cp deploy/systemd/vod-sub-service.service ~/.config/systemd/user/vod-sub-service.service
   systemctl --user daemon-reload
   systemctl --user enable --now vod-sub-service.service
   ```

4. Check service status and structured JSON logs:

   ```bash
   systemctl --user status vod-sub-service.service
   journalctl --user -u vod-sub-service.service -f
   ```

## Browser engine (no local service)

The extension carries a second engine that needs no companion service. It runs Whisper `base` on WebGPU and an OPUS-MT translation model inside an offscreen document of the extension, and reads the public `Audio_Only` rendition of the VOD directly from Twitch.

- **Subtitle engine** under **Playback & connection** chooses it: `Auto` (default) uses the local service and switches to the browser only while the service is unreachable, `Local service only` never switches, and `Browser only (WebGPU)` never calls the service.
- The **Engine** row of the popup shows which one answered: `Local service` or `Browser (WebGPU)`.
- The first window downloads about 315 MB of model weights from `huggingface.co` and may time out; the download goes on and the browser keeps the weights for later sessions.
- Finished windows are cached in the browser for 7 days (up to 5000 windows), so rewinding does not run the models again.
- It needs a browser with WebGPU. Without a WebGPU adapter the popup keeps showing the local service as disconnected.
- Accuracy is lower than the local service: a smaller speech model, a simpler language filter and no audio separation.

## Security notes

- The service binds exclusively to `127.0.0.1` and rejects non-loopback `Host` headers and non-extension `Origin` headers.
- Content scripts never call `127.0.0.1` or read stored secrets; all HTTP calls run inside the background service worker.
- Set `VST_ALLOWED_ORIGINS=chrome-extension://<your-32-char-id>` and `VST_AUTH_TOKEN` in `~/.config/vod-sub-translator/service.env` (and enter the same token under **Playback & connection** in the popup) to lock the local API down to your extension instance.
- The browser engine requests Twitch (`gql.twitch.tv`, `usher.ttvnw.net`) and its VOD CDN (`*.cloudfront.net`) without cookies or credentials, from a numeric VOD id only, and never downloads video. Model weights come from `huggingface.co`, each repository at a pinned commit; no code is loaded from a remote host.
- All supported environment variables are documented in [deploy/systemd/service.env.example](deploy/systemd/service.env.example).

## Development checks

```bash
pnpm --dir extension test && pnpm --dir extension lint && pnpm --dir extension typecheck
uv run --project service pytest && uv run --project service ruff check .
```

## Documentation

- [MVP manual verification guide](docs/mvp-verification.md) — end-to-end checklist on a real multilingual Twitch VOD
- [HTTP contract (`v1`)](contracts/local-service-v1.openapi.yaml)
- [Technical baseline](docs/architecture/technical-baseline.md) and [ADRs](docs/architecture/decisions/)
- [Product roadmap](docs/roadmap.md)
