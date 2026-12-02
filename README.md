# Auto Video Re-Editor

Upload one video (MP4/MOV/MKV) -> automatic edit -> preview + download an H.264/AAC MP4.
Only process footage you own or have the rights to edit.

## Structure
```
video-reeditor/
├── server.js        Express API: upload, job status, preview, download, cleanup
├── pipeline.js      ffprobe + silence detection + edit planning + one ffmpeg render
├── index.html       Mobile-friendly UI (progress steps, preview, download)
├── package.json
└── Dockerfile
```

## What the edit does
1. Detects silences (< -35 dB for 0.6s+) and removes them, leaving ~0.2s of pause each side.
2. Crossfades (0.1s, audio + video) between the kept blocks.
3. Pacing cuts: continuous stretches over 7.5s are split every ~5s with alternating 2-8% punch-in framing (centred, tiny drift).
4. Speed 1.03-1.07x (random per run) with pitch preserved (atempo).
5. Gentle contrast/saturation lift, high-pass filter, loudness normalised to -16 LUFS.
6. Export: H.264 CRF 21 + AAC 160k, +faststart, short side capped at 1080p.

## Run locally (Node 18+)
```
npm install
npm start
```
Open http://localhost:3000. From your phone on the same Wi-Fi: http://<computer-LAN-IP>:3000.
`ffmpeg-static` / `ffprobe-static` bundle the binaries, so nothing else to install.

## Replit
1. Create a new **Node.js** Repl and upload these files (keep the folder layout).
2. Press **Run** (it runs `npm start`; dependencies install automatically).
3. Open the webview URL in a browser or on your phone.
4. Set Secret `ACCESS_KEY` so strangers can't use your Repl. Use Deployments -> Autoscale/Reserved VM for longer videos (rendering is CPU heavy).

## Docker / cloud (Render, Railway, Fly.io, VPS)
```
docker build -t video-reeditor .
docker run -p 3000:3000 -e ACCESS_KEY=choose-a-secret video-reeditor
```
Platform tips: give it >= 1 vCPU / 1 GB RAM, raise any reverse-proxy upload limit/timeouts (nginx: `client_max_body_size 2g; proxy_read_timeout 3600;`), and serve over HTTPS.

## Settings (environment variables)
| Variable | Default | Meaning |
|---|---|---|
| PORT | 3000 | HTTP port |
| ACCESS_KEY | (none) | If set, the app asks for it once (stored in the browser) |
| MAX_UPLOAD_MB | 2048 | Upload size limit |
| MAX_DURATION_MIN | 45 | Longest accepted video |
| SILENCE_DB | -35 | Silence threshold; raise to -30 for noisy rooms |
| MIN_SILENCE | 0.6 | Shortest pause (s) that gets trimmed |
| CRF / PRESET | 21 / veryfast | Quality / speed trade-off (lower CRF = bigger, sharper) |
| MAX_SHORT_SIDE | 1080 | Output short-side cap |
| JOB_TTL_MIN | 60 | Minutes before results are deleted |
| FFMPEG_PATH / FFPROBE_PATH | bundled | Use your own binaries |

## Error handling
- Wrong type, oversize, unreadable/corrupt file, too long, no video stream -> clear message in the UI.
- One job at a time (single user): a second upload gets "still processing".
- Network drops while polling are retried; render failures show the last ffmpeg error line (full log in server console).
- Uploads are deleted after processing; outputs expire after `JOB_TTL_MIN`.

## Known limits
- Results live on local disk and in memory; a server restart clears them.
- Silence detection is volume-based (not speech recognition); music/background noise may need `SILENCE_DB` tuning.
- Edits are centre-based; there is no face/subject tracking, so zoom is kept small (max 8%).
