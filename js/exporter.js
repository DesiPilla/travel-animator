// Offline, frame-exact video export. Renders every frame deterministically and
// encodes it to H.264 MP4 with WebCodecs + mp4-muxer (all local, no server).

import { Muxer, ArrayBufferTarget } from '../vendor/mp4-muxer.mjs';

const CODECS = ['avc1.640033', 'avc1.640028', 'avc1.4d0033', 'avc1.42003e', 'avc1.42001f'];

export function canExportMp4() {
  return typeof window.VideoEncoder === 'function';
}

async function pickCodec(width, height, fps, bitrate) {
  for (const codec of CODECS) {
    const cfg = { codec, width, height, bitrate, framerate: fps, avc: { format: 'avc' } };
    try {
      const { supported } = await VideoEncoder.isConfigSupported(cfg);
      if (supported) return cfg;
    } catch { /* try next */ }
  }
  throw new Error('This browser cannot encode H.264 video. Please use Chrome or Edge.');
}

/**
 * @param animator TripAnimator (already sized + trip set)
 * @param opts { fps, onProgress(frac), signal: {cancelled} }
 * @returns Blob (video/mp4)
 */
export async function exportMp4(animator, { fps = 30, onProgress, signal } = {}) {
  const width = animator.width;
  const height = animator.height;
  const bitrate = Math.round(Math.min(40e6, 14e6 * (width * height) / (1920 * 1080)) + 4e6);
  const config = await pickCodec(width, height, fps, bitrate);

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width, height, frameRate: fps },
    fastStart: 'in-memory',
  });

  let encodeError = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (e) => { encodeError = e; },
  });
  encoder.configure(config);

  const totalFrames = Math.ceil(animator.duration * fps) + 1;
  const frameDur = 1e6 / fps;
  for (let f = 0; f < totalFrames; f++) {
    if (signal?.cancelled) { encoder.close(); throw new Error('cancelled'); }
    if (encodeError) throw encodeError;
    animator.renderFrame(f / fps);
    const frame = new VideoFrame(animator.out, { timestamp: Math.round(f * frameDur), duration: Math.round(frameDur) });
    encoder.encode(frame, { keyFrame: f % (fps * 2) === 0 });
    frame.close();
    while (encoder.encodeQueueSize > 6) await new Promise((r) => setTimeout(r, 1));
    if (f % 3 === 0) {
      onProgress?.(f / totalFrames);
      await new Promise((r) => setTimeout(r, 0)); // keep the UI responsive
    }
  }
  await encoder.flush();
  encoder.close();
  if (encodeError) throw encodeError;
  muxer.finalize();
  onProgress?.(1);
  return new Blob([muxer.target.buffer], { type: 'video/mp4' });
}

/** Fallback for browsers without WebCodecs: real-time capture to WebM. */
export async function exportWebmRealtime(animator, { fps = 30, onProgress, signal } = {}) {
  const stream = animator.out.captureStream(fps);
  const rec = new MediaRecorder(stream, { mimeType: 'video/webm', videoBitsPerSecond: 12e6 });
  const chunks = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const done = new Promise((r) => { rec.onstop = r; });
  rec.start();
  const t0 = performance.now();
  await new Promise((resolve) => {
    const tick = () => {
      const t = (performance.now() - t0) / 1000;
      animator.renderFrame(t);
      onProgress?.(Math.min(1, t / animator.duration));
      if (t >= animator.duration || signal?.cancelled) return resolve();
      requestAnimationFrame(tick);
    };
    tick();
  });
  rec.stop();
  await done;
  return new Blob(chunks, { type: 'video/webm' });
}
