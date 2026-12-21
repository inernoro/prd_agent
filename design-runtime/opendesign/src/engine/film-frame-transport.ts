// This function runs in the trusted frame host, never in the submitted scene.
// Keep just one frame in flight. A dropped packet must not shift later audio or captions.
export async function createFrameTransport(fps: number) {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') return null;
  const config: VideoEncoderConfig = {
    codec: 'vp8', width: 1920, height: 1080, framerate: fps, bitrate: 24_000_000,
    hardwareAcceleration: 'prefer-software', latencyMode: 'realtime',
  };
  const supported = await VideoEncoder.isConfigSupported(config).catch(() => null);
  if (!supported?.supported) return null;

  let encoder: VideoEncoder | undefined;
  let packet: EncodedVideoChunk | undefined;
  const take = () => { const current = packet; packet = undefined; return current; };
  return async (canvas: HTMLCanvasElement, index: number, independent = false) => {
    const timestamp = Math.round(index * 1_000_000 / fps);
    const frame = new VideoFrame(canvas, { timestamp });
    try {
      // A real-time encoder may drop a frame. Re-encode that same bitmap once as a keyframe.
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!encoder || encoder.state === 'closed') {
          encoder = new VideoEncoder({
            output: chunk => { packet = chunk; },
            error: () => { packet = undefined; },
          });
          encoder.configure({ ...config, width: canvas.width, height: canvas.height });
        }
        packet = undefined;
        try {
          encoder.encode(frame, { keyFrame: independent || index === 0 || attempt > 0 });
          await encoder.flush();
        } catch (error) {
          if (attempt > 0) throw error;
          if (encoder.state !== 'closed') encoder.close();
          continue;
        }
        const chunk = take();
        const needsKey = independent || index === 0 || attempt > 0;
        if (chunk?.timestamp === timestamp && chunk.byteLength > 0 && (!needsKey || chunk.type === 'key')) {
          const bytes = new Uint8Array(chunk.byteLength);
          chunk.copyTo(bytes);
          // FileReader avoids an argument for every byte, even on a large opening frame.
          return new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(',')[1]);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(new Blob([bytes]));
          });
        }
        if (encoder.state !== 'closed') encoder.close();
      }
      throw Error('Missing video frame');
    } finally { frame.close(); }
  };
}

// IVF carries the browser's VP8 packets to the existing FFmpeg process over stdin.
// Its time base is 1/fps. The PTS is the original frame index, independent of wall time.
export function ivfFrame(bytes: Buffer, index: number, width: number, height: number, fps: number, count: number) {
  if (!bytes.length || bytes.length > 8 * 1024 * 1024 || index < 0 || index >= count
      || width <= 0 || height <= 0 || width > 1920 || height > 1920) throw Error('Invalid video frame');
  const header = Buffer.alloc(index === 0 ? 44 : 12);
  if (index === 0) {
    header.write('DKIF');
    header.writeUInt16LE(32, 6);
    header.write('VP80', 8);
    header.writeUInt16LE(width, 12);
    header.writeUInt16LE(height, 14);
    header.writeUInt32LE(fps, 16);
    header.writeUInt32LE(1, 20);
    header.writeUInt32LE(count, 24);
  }
  header.writeUInt32LE(bytes.length, header.length - 12);
  header.writeBigUInt64LE(BigInt(index), header.length - 8);
  return Buffer.concat([header, bytes]);
}
