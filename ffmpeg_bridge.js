(function () {
  let ffmpegInstance = null;
  let loadPromise = null;
  let scriptLoaded = false;
  let isCancelled = false;

  function resolveUrl(relPath) {
    return new URL(relPath, document.baseURI).href;
  }

  function loadScriptOnce(src) {
    if (scriptLoaded && window.FFmpegWASM && window.FFmpegWASM.FFmpeg) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.onload = () => {
        scriptLoaded = true;
        resolve();
      };
      script.onerror = () => reject(new Error('Failed to load FFmpeg script.'));
      document.head.appendChild(script);
    });
  }

  async function ensureLoaded(onStatus) {
    if (ffmpegInstance && ffmpegInstance.loaded) {
      return ffmpegInstance;
    }
    if (loadPromise) {
      return loadPromise;
    }

    loadPromise = (async () => {
      onStatus('loading', 'Loading audio engine (~33 MB, first time only)...', -1);
      await loadScriptOnce(resolveUrl('ffmpeg/ffmpeg.js'));

      const { FFmpeg } = window.FFmpegWASM;
      const ffmpeg = new FFmpeg();

      await ffmpeg.load({
        coreURL: resolveUrl('ffmpeg/ffmpeg-core.js'),
        wasmURL: resolveUrl('ffmpeg/ffmpeg-core.wasm'),
      });

      ffmpegInstance = ffmpeg;
      return ffmpeg;
    })();

    try {
      return await loadPromise;
    } finally {
      loadPromise = null;
    }
  }

  function parseDurationSeconds(line) {
    const match = /Duration:\s*(\d{2}):(\d{2}):(\d{2})\.(\d{2})/.exec(line);
    if (!match) return null;
    const h = parseInt(match[1], 10);
    const m = parseInt(match[2], 10);
    const s = parseInt(match[3], 10);
    const cs = parseInt(match[4], 10);
    const total = h * 3600 + m * 60 + s + cs / 100;
    return total > 0 ? total : null;
  }

  function parseTimeSeconds(line) {
    const match = /time=(\d{2}):(\d{2}):(\d{2})\.(\d{2})/.exec(line);
    if (!match) return null;
    const h = parseInt(match[1], 10);
    const m = parseInt(match[2], 10);
    const s = parseInt(match[3], 10);
    const cs = parseInt(match[4], 10);
    return h * 3600 + m * 60 + s + cs / 100;
  }

  function parseAudioCodec(line) {
    // Example: "Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo"
    const match = /Stream\s+#\d+:\d+[^:]*:\s+Audio:\s+([a-zA-Z0-9_]+)/.exec(line);
    return match ? match[1].toLowerCase() : null;
  }

  function sanitizeExt(fileName) {
    const idx = fileName.lastIndexOf('.');
    if (idx === -1) return 'mp4';
    const ext = fileName.slice(idx + 1).toLowerCase().replace(/[^a-z0-9]/g, '');
    return ext || 'mp4';
  }

  function buildOutputName(fileName, format) {
    const idx = fileName.lastIndexOf('.');
    const base = idx > 0 ? fileName.slice(0, idx) : fileName;
    return `${base}.${format}`;
  }

  function mimeForFormat(format) {
    if (format === 'mp3') return 'audio/mpeg';
    if (format === 'm4a') return 'audio/mp4';
    if (format === 'wav') return 'audio/wav';
    return 'application/octet-stream';
  }

  window.videoToAudioBridge = {
    async convert(file, fileName, format, onStatus) {
      isCancelled = false;
      const ffmpeg = await ensureLoaded(onStatus);
      if (isCancelled) throw new Error('CANCELLED');

      const inputExt = sanitizeExt(fileName);
      const inputName = `input_${Date.now()}.${inputExt}`;
      const outputName = `output_${Date.now()}.${format}`;

      let durationSec = null;
      let audioCodec = null;
      let hasStream = false;
      let probeLogs = [];
      let isProbing = true;

      const logHandler = ({ message }) => {
        if (isProbing) {
          probeLogs.push(message);
          if (durationSec === null) {
            const d = parseDurationSeconds(message);
            if (d !== null) durationSec = d;
          }
          if (/Stream\s+#\d+:\d+/.test(message)) {
            hasStream = true;
          }
          if (audioCodec === null) {
            const codec = parseAudioCodec(message);
            if (codec !== null) audioCodec = codec;
          }
        } else if (durationSec && durationSec > 0) {
          const t = parseTimeSeconds(message);
          if (t !== null) {
            const pct = Math.min(99, Math.max(0, Math.round((t / durationSec) * 100)));
            onStatus('converting', `Extracting audio (estimated ${pct}%)...`, pct);
          }
        }
      };

      const progressHandler = ({ time }) => {
        if (!isProbing && durationSec && durationSec > 0 && typeof time === 'number' && time > 0) {
          const sec = time / 1000000;
          const pct = Math.min(99, Math.max(0, Math.round((sec / durationSec) * 100)));
          onStatus('converting', `Extracting audio (estimated ${pct}%)...`, pct);
        }
      };

      ffmpeg.on('log', logHandler);
      ffmpeg.on('progress', progressHandler);

      try {
        onStatus('reading', 'Reading your video file...', -1);
        const buffer = await file.arrayBuffer();
        if (isCancelled) throw new Error('CANCELLED');

        const inputBytes = new Uint8Array(buffer);
        await ffmpeg.writeFile(inputName, inputBytes);
        if (isCancelled) throw new Error('CANCELLED');

        // Fast header probe to detect audio codec, duration, or missing audio stream.
        onStatus('probing', 'Checking video and audio tracks...', -1);
        await ffmpeg.exec(['-i', inputName]);
        if (isCancelled) throw new Error('CANCELLED');

        if (!hasStream && durationSec === null) {
          throw new Error('UNSUPPORTED_FILE');
        }
        if (audioCodec === null) {
          throw new Error('NO_AUDIO_STREAM');
        }

        isProbing = false;

        let args;
        let streamCopied = false;

        if (format === 'm4a') {
          if (audioCodec === 'aac') {
            streamCopied = true;
            args = ['-y', '-i', inputName, '-vn', '-c:a', 'copy', '-movflags', '+faststart', outputName];
          } else {
            args = ['-y', '-i', inputName, '-vn', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', outputName];
          }
        } else if (format === 'mp3') {
          if (audioCodec === 'mp3') {
            streamCopied = true;
            args = ['-y', '-i', inputName, '-vn', '-c:a', 'copy', outputName];
          } else {
            args = ['-y', '-i', inputName, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', outputName];
          }
        } else if (format === 'wav') {
          args = ['-y', '-i', inputName, '-vn', '-c:a', 'pcm_s16le', outputName];
        } else {
          throw new Error('UNSUPPORTED_FORMAT');
        }

        onStatus(
          'converting',
          streamCopied
            ? 'Copying original audio stream...'
            : 'Extracting audio...',
          -1
        );

        const exitCode = await ffmpeg.exec(args);
        if (isCancelled) throw new Error('CANCELLED');

        if (exitCode !== 0) {
          throw new Error('CONVERSION_FAILED');
        }

        onStatus('preparing', 'Preparing download...', -1);
        const outputData = await ffmpeg.readFile(outputName);
        if (isCancelled) throw new Error('CANCELLED');

        const blob = new Blob([outputData], { type: mimeForFormat(format) });
        const url = URL.createObjectURL(blob);

        return {
          url,
          size: outputData.byteLength,
          fileName: buildOutputName(fileName, format),
          streamCopied,
        };
      } catch (err) {
        console.error('[videoToAudioBridge]', err);
        throw err;
      } finally {
        ffmpeg.off('log', logHandler);
        ffmpeg.off('progress', progressHandler);
        try { await ffmpeg.deleteFile(inputName); } catch (_) {}
        try { await ffmpeg.deleteFile(outputName); } catch (_) {}
      }
    },

    preload() {
      ensureLoaded(() => {}).catch(() => {});
    },

    cancel() {
      isCancelled = true;
      if (ffmpegInstance) {
        try { ffmpegInstance.terminate(); } catch (_) {}
        ffmpegInstance = null;
      }
      loadPromise = null;
    },

    revokeUrl(url) {
      if (url) {
        try { URL.revokeObjectURL(url); } catch (_) {}
      }
    },
  };
})();
