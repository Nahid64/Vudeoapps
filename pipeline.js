'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

function tryRequire(name) { try { return require(name); } catch { return null; } }
const FFMPEG = process.env.FFMPEG_PATH || tryRequire('ffmpeg-static') || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || (tryRequire('ffprobe-static') || {}).path || 'ffprobe';

const CFG = {
  silenceDb: Number(process.env.SILENCE_DB || -35),      // below this level = silence
  minSilence: Number(process.env.MIN_SILENCE || 0.6),    // seconds; shorter pauses are kept
  pad: 0.2,                                              // seconds of pause kept on each side of a cut
  fade: 0.1,                                             // crossfade length between blocks
  maxBlocks: Number(process.env.MAX_BLOCKS || 80),
  maxShortSide: Number(process.env.MAX_SHORT_SIDE || 1080),
  maxDurationMin: Number(process.env.MAX_DURATION_MIN || 45),
  crf: String(process.env.CRF || 21),
  preset: process.env.PRESET || 'veryfast',
  zooms: [1.03, 1.07, 1.04, 1.08, 1.02, 1.06],           // gentle punch-ins, never above 8%
  speedMin: 1.03,
  speedMax: 1.07,
};

class UserError extends Error {}

const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const evenZ = (n) => Math.max(0, Math.round(n / 2) * 2);
const f5 = (n) => Number(n).toFixed(5);

function run(cmd, args, { onStdoutLine, onStderrLine } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', tail = '', ob = '', eb = '';
    p.stdout.on('data', (d) => {
      if (!onStdoutLine) { stdout += d; return; }
      ob += d; const parts = ob.split(/\r?\n/); ob = parts.pop();
      parts.forEach(onStdoutLine);
    });
    p.stderr.on('data', (d) => {
      tail = (tail + d).slice(-6000);
      if (!onStderrLine) return;
      eb += d; const parts = eb.split(/\r?\n|\r/); eb = parts.pop();
      parts.forEach(onStderrLine);
    });
    p.on('error', (e) => reject(new Error(e.code === 'ENOENT' ? `Executable not found: ${cmd}` : e.message)));
    p.on('close', (code) => {
      if (code === 0) return resolve({ stdout, stderr: tail });
      reject(new Error(`${path.basename(String(cmd))} exited with code ${code}\n${tail}`));
    });
  });
}

async function probe(file) {
  let j;
  try {
    const { stdout } = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
    j = JSON.parse(stdout);
  } catch {
    throw new UserError('This file could not be read as a video. It may be corrupted or in an unsupported format.');
  }
  const v = (j.streams || []).find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  if (!v) throw new UserError('No video stream found in this file.');
  const a = (j.streams || []).find((s) => s.codec_type === 'audio');

  let rot = 0;
  if (v.tags && v.tags.rotate) rot = parseInt(v.tags.rotate, 10) || 0;
  for (const sd of v.side_data_list || []) if (sd.rotation !== undefined) rot = parseInt(sd.rotation, 10) || 0;
  rot = ((rot % 360) + 360) % 360;
  let w = v.width, h = v.height;
  if (rot === 90 || rot === 270) [w, h] = [h, w];

  const duration = parseFloat((j.format && j.format.duration) || v.duration);
  if (!w || !h || !duration || !isFinite(duration)) throw new UserError('Could not determine the video size or duration.');
  if (duration < 1) throw new UserError('The video is too short to edit (under 1 second).');
  if (duration > CFG.maxDurationMin * 60) throw new UserError(`Video is longer than the ${CFG.maxDurationMin}-minute limit.`);

  let fps = 30;
  const m = String(v.avg_frame_rate || '').split('/');
  if (m.length === 2 && Number(m[1])) fps = Number(m[0]) / Number(m[1]);
  fps = Math.round(Math.min(30, Math.max(24, fps || 30)));

  const scale = Math.min(1, CFG.maxShortSide / Math.min(w, h));
  return { w, h, W: even(w * scale), H: even(h * scale), fps, duration, hasAudio: !!a };
}

async function detectSilences(file, duration) {
  const out = [];
  let start = null;
  await run(FFMPEG, ['-hide_banner', '-nostats', '-i', file, '-vn', '-af',
    `silencedetect=noise=${CFG.silenceDb}dB:d=${CFG.minSilence}`, '-f', 'null', '-'], {
    onStderrLine(l) {
      let m;
      if ((m = l.match(/silence_start:\s*(-?[\d.]+)/))) start = Math.max(0, parseFloat(m[1]));
      else if ((m = l.match(/silence_end:\s*(-?[\d.]+)/)) && start !== null) { out.push({ start, end: parseFloat(m[1]) }); start = null; }
    },
  });
  if (start !== null) out.push({ start, end: duration });
  return out;
}

// Turn "silences to remove" into "blocks to keep", snapped to the frame grid.
function buildBlocks(info, silences) {
  const { duration, fps } = info;
  let thr = CFG.minSilence, blocks;
  for (;;) {
    blocks = []; let cur = 0;
    for (const s of silences) {
      if (s.end - s.start < thr) continue;
      const end = Math.min(duration, s.start + CFG.pad);
      if (end > cur) blocks.push([cur, end]);
      cur = Math.max(cur, s.end - CFG.pad);
    }
    if (duration - cur > 0.05) blocks.push([cur, duration]);
    blocks = blocks.filter((b) => b[1] - b[0] >= 0.5);
    if (blocks.length <= CFG.maxBlocks || thr > 10) break;
    thr += 0.3; // too many cuts: only remove the longer pauses
  }
  if (!blocks.length) blocks = [[0, duration]];
  const q = (t) => Math.round(t * fps) / fps;
  return blocks.map(([s, e]) => {
    const start = q(s), end = Math.min(q(e), q(duration));
    const frames = Math.max(1, Math.round((end - start) * fps));
    return { start, frames, len: frames / fps };
  });
}

function framing(info, idx) {
  const z = CFG.zooms[idx % CFG.zooms.length];
  const cw = Math.min(info.w, even(info.w / z)), ch = Math.min(info.h, even(info.h / z));
  const rx = (info.w - cw) / 2, ry = (info.h - ch) / 2;
  const shift = [0, -1, 1][idx % 3];                       // tiny left/right drift, subject stays centred
  const x = Math.min(info.w - cw, evenZ(rx + shift * rx * 0.6));
  const y = Math.min(info.h - ch, evenZ(ry));
  return `crop=${cw}:${ch}:${x}:${y},scale=${info.W}:${info.H}:flags=bicubic,setsar=1,format=yuv420p`;
}

function buildGraph(blocks, info, speed) {
  const F = info.fps;
  const fade = Math.max(2, Math.round(CFG.fade * F)) / F;
  const L = [];
  let zi = 0;

  blocks.forEach((b, i) => {
    const k = b.len > 7.5 ? Math.round(b.len / 5) : 1;     // pacing cuts inside long continuous speech
    if (k === 1) {
      L.push(`[${i}:v:0]fps=${F},${framing(info, zi++)},settb=AVTB[bv${i}]`);
    } else {
      const outs = Array.from({ length: k }, (_, j) => `[v${i}s${j}]`).join('');
      L.push(`[${i}:v:0]fps=${F},split=${k}${outs}`);
      for (let j = 0; j < k; j++) {
        const a = Math.round((b.frames * j) / k) / F, e = Math.round((b.frames * (j + 1)) / k) / F;
        L.push(`[v${i}s${j}]trim=start=${f5(a)}:end=${f5(e)},setpts=PTS-STARTPTS,${framing(info, zi++)}[v${i}p${j}]`);
      }
      L.push(`${Array.from({ length: k }, (_, j) => `[v${i}p${j}]`).join('')}concat=n=${k}:v=1:a=0,settb=AVTB[bv${i}]`);
    }
    if (info.hasAudio) {
      L.push(`[${i}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_dur=${f5(b.len)},atrim=end=${f5(b.len)},asetpts=PTS-STARTPTS[ba${i}]`);
    }
  });

  let v = 'bv0', a = 'ba0', acc = blocks[0].len;
  for (let i = 1; i < blocks.length; i++) {
    L.push(`[${v}][bv${i}]xfade=transition=fade:duration=${f5(fade)}:offset=${f5(acc - fade)}[xv${i}]`);
    if (info.hasAudio) L.push(`[${a}][ba${i}]acrossfade=d=${f5(fade)}[xa${i}]`);
    v = `xv${i}`; a = `xa${i}`; acc += blocks[i].len - fade;
  }
  L.push(`[${v}]setpts=PTS/${speed},fps=${F},eq=contrast=1.04:saturation=1.06:brightness=0.008,format=yuv420p[outv]`);
  if (info.hasAudio) {
    L.push(`[${a}]atempo=${speed},highpass=f=60,loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000[outa]`);
  }
  return { script: L.join(';\n'), totalLen: acc };
}

async function processVideo(inputPath, outputPath, workDir, hooks) {
  hooks.stage('analyzing', 'Reading video…');
  const info = await probe(inputPath);

  let silences = [];
  if (info.hasAudio) {
    hooks.stage('analyzing', 'Detecting silences…');
    silences = await detectSilences(inputPath, info.duration);
  }

  hooks.stage('editing', 'Planning cuts, transitions and tweaks…');
  const blocks = buildBlocks(info, silences);
  const speed = Math.round((CFG.speedMin + Math.random() * (CFG.speedMax - CFG.speedMin)) * 1000) / 1000;
  const { script, totalLen } = buildGraph(blocks, info, speed);
  const scriptPath = path.join(workDir, 'filter.txt');
  fs.writeFileSync(scriptPath, script);
  const expected = totalLen / speed;

  const args = ['-y', '-hide_banner', '-nostats', '-progress', 'pipe:1'];
  for (const b of blocks) args.push('-ss', f5(b.start), '-t', f5(b.len), '-i', inputPath);
  args.push('-filter_complex_script', scriptPath, '-map', '[outv]');
  if (info.hasAudio) args.push('-map', '[outa]');
  args.push('-c:v', 'libx264', '-preset', CFG.preset, '-crf', CFG.crf, '-pix_fmt', 'yuv420p', '-r', String(info.fps));
  if (info.hasAudio) args.push('-c:a', 'aac', '-b:a', '160k', '-ar', '48000'); else args.push('-an');
  args.push('-movflags', '+faststart', outputPath);

  hooks.stage('rendering', 'Rendering final video…');
  await run(FFMPEG, args, {
    onStdoutLine(l) {
      const m = l.match(/^out_time_(?:us|ms)=(\d+)/);
      if (m) hooks.progress(Math.min(99, (Number(m[1]) / 1e6 / expected) * 100));
    },
  });

  if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 1000) {
    throw new Error('Rendering produced no output file.');
  }
  const kept = blocks.reduce((s, b) => s + b.len, 0);
  return {
    originalDuration: Math.round(info.duration * 10) / 10,
    outputDuration: Math.round(expected * 10) / 10,
    silenceRemoved: Math.round(Math.max(0, info.duration - kept) * 10) / 10,
    segments: blocks.length,
    speed,
    resolution: `${info.W}x${info.H}`,
    hasAudio: info.hasAudio,
  };
}

module.exports = { processVideo, UserError };
