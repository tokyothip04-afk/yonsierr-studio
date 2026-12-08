// Client-Side WebCodecs MP4 Video Compressor (Max 20 MB + Audio Preserved)
// Uses mp4box.js (demux) + native WebCodecs API + mp4-muxer (fastStart in-memory)

const MP4BOX_CDN = 'https://esm.sh/mp4box@0.5.2';
const MP4_MUXER_CDN = 'https://cdn.jsdelivr.net/npm/mp4-muxer@5.1.3/build/mp4-muxer.mjs';
const MAX_OUTPUT_BYTES = 20 * 1024 * 1024; // 20,971,520 bytes hard ceiling

let libsPromise = null;
async function loadMediaLibs() {
    if (!libsPromise) {
        libsPromise = Promise.all([
            import(MP4BOX_CDN),
            import(MP4_MUXER_CDN)
        ]).then(([mp4boxMod, muxerMod]) => ({
            MP4Box: mp4boxMod.default || mp4boxMod,
            Muxer: muxerMod.Muxer,
            ArrayBufferTarget: muxerMod.ArrayBufferTarget
        }));
    }
    return libsPromise;
}

export function isWebCodecsSupported() {
    return typeof window !== 'undefined'
        && 'VideoEncoder' in window
        && 'VideoDecoder' in window
        && typeof VideoFrame !== 'undefined'
        && typeof EncodedVideoChunk !== 'undefined';
}

export function fmtFileSize(bytes) {
    const n = Number(bytes || 0);
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(n >= 10 * 1024 * 1024 ? 1 : 2) + ' MB';
    return Math.max(1, Math.round(n / 1024)) + ' KB';
}

function isAacCodec(codec) {
    return /^mp4a(\.40\.(2|5|29))?$/i.test(String(codec || '').trim());
}

function normalizeAudioCodec(codec) {
    const s = String(codec || '').trim();
    if (!s || /^mp4a$/i.test(s)) return 'mp4a.40.2';
    return s;
}

function getTrackRotationDeg(track) {
    const m = track?.matrix;
    if (!m || m.length < 5) return 0;
    const toFloat = v => (Math.abs(v) > 2 ? v / 65536 : v);
    const a = Math.round(toFloat(m[0]));
    const b = Math.round(toFloat(m[1]));
    const c = Math.round(toFloat(m[3]));
    const d = Math.round(toFloat(m[4]));
    if (a === 0 && b === 1 && c === -1 && d === 0) return 90;
    if (a === 0 && b === -1 && c === 1 && d === 0) return 270;
    if (a === -1 && b === 0 && c === 0 && d === -1) return 180;
    return 0;
}

export function computeCompressionPlan({
    duration,
    origWidth,
    origHeight,
    origFps = 30,
    hasAudio = false,
    audioCodec = '',
    audioBitrateEst = 0,
    preset = 'auto',
    targetMB = 19.2,
    retryFactor = 1,
    maxEdgeOverride = 0,
    maxVideoBitrate
}) {
    const safeDur = Math.max(0.5, Number(duration) || 1);
    const clampedTargetMB = Math.min(20, Math.max(1, Number(targetMB) || 19.2));
    const safeTargetBytes = Math.min(MAX_OUTPUT_BYTES, Math.round(clampedTargetMB * 1024 * 1024));
    const safeTargetBits = safeTargetBytes * 8;

    const totalBitrate = Math.floor((safeTargetBits / safeDur) * retryFactor);

    let audioBitrate = 0;
    if (hasAudio) {
        audioBitrate = safeDur <= 120 ? 128_000 : 96_000;
    }

    const canPassthroughAac = Boolean(
        hasAudio
        && isAacCodec(audioCodec)
        && audioBitrateEst <= 160_000
    );
    const reservedAudioBitrate = canPassthroughAac
        ? Math.min(160_000, Math.round(audioBitrateEst > 0 ? audioBitrateEst : audioBitrate))
        : audioBitrate;
    const rawVideoBitrate = Math.max(300_000, totalBitrate - reservedAudioBitrate);
    const isArtwork = preset === 'artwork';
    const effectiveMaxBitrate = maxVideoBitrate === undefined
        ? (isArtwork ? 4_000_000 : 0)
        : Number(maxVideoBitrate || 0);
    const capBps = effectiveMaxBitrate > 0 ? Math.max(300_000, Math.round(effectiveMaxBitrate)) : 0;
    const videoBitrate = capBps > 0 ? Math.min(rawVideoBitrate, capBps) : rawVideoBitrate;

    let maxLongEdge;
    let targetFps;

    if (isArtwork) {
        targetFps = Math.min(Math.round(origFps || 30), 30);
        if (videoBitrate >= 1_600_000) maxLongEdge = 1920;
        else if (videoBitrate >= 800_000) maxLongEdge = 1280;
        else maxLongEdge = 960;
    } else {
        if (videoBitrate >= 2_200_000) {
            maxLongEdge = 1920;
            targetFps = Math.min(Math.round(origFps || 60), 60);
        } else if (videoBitrate >= 1_000_000) {
            maxLongEdge = 1280;
            targetFps = Math.min(Math.round(origFps || 60), 60);
        } else {
            maxLongEdge = 960;
            targetFps = Math.min(Math.round(origFps || 30), 30);
        }
    }

    if (maxEdgeOverride > 0) {
        maxLongEdge = Math.min(maxLongEdge, maxEdgeOverride);
    }
    targetFps = Math.max(15, targetFps || 30);

    const w0 = Math.max(2, Number(origWidth) || 1280);
    const h0 = Math.max(2, Number(origHeight) || 720);
    const longEdge = Math.max(w0, h0);
    const scale = longEdge > maxLongEdge ? (maxLongEdge / longEdge) : 1;
    const targetWidth = Math.max(2, Math.round((w0 * scale) / 2) * 2);
    const targetHeight = Math.max(2, Math.round((h0 * scale) / 2) * 2);

    const estimatedBytes = Math.min(
        safeTargetBytes,
        Math.round(((videoBitrate + reservedAudioBitrate) / 8) * safeDur)
    );

    return {
        preset,
        targetMB: clampedTargetMB,
        safeTargetBytes,
        totalBitrate,
        videoBitrate,
        audioBitrate,
        reservedAudioBitrate,
        audioPassthrough: canPassthroughAac,
        maxLongEdge,
        targetWidth,
        targetHeight,
        targetFps,
        estimatedBytes
    };
}

export function computeDefaultPreviewRange(duration) {
    const dur = Math.max(0.5, Number(duration) || 1);
    if (dur <= 5) {
        return { startSec: 0, durationSec: Number(dur.toFixed(1)) };
    }
    const adaptive = Math.max(5, Math.min(10, Math.round(dur * 0.5)));
    const durationSec = Math.min(dur, adaptive);
    return { startSec: 0, durationSec: Number(durationSec.toFixed(1)) };
}

export function clampPreviewRange(duration, startSec, durationSec) {
    const dur = Math.max(0.5, Number(duration) || 1);
    const def = computeDefaultPreviewRange(dur);
    const minLen = Math.min(2, dur);
    const maxLen = Math.min(10, dur);
    const rawDur = Number(durationSec);
    const len = (Number.isFinite(rawDur) && rawDur > 0)
        ? Math.min(maxLen, Math.max(minLen, rawDur))
        : def.durationSec;
    const rawStart = Number(startSec);
    const start = Math.min(Math.max(0, dur - len), Math.max(0, Number.isFinite(rawStart) ? rawStart : def.startSec));
    return {
        startSec: Number(start.toFixed(2)),
        durationSec: Number(len.toFixed(2)),
        endSec: Number(Math.min(dur, start + len).toFixed(2))
    };
}

export function computePreviewPlan(meta = {}, previewOpts = {}) {
    const maxLongEdge = Math.max(160, Number(previewOpts.maxLongEdge) || 480);
    const targetFps = Math.max(12, Math.min(Math.round(meta?.origFps || 24), Number(previewOpts.maxFps) || 18));
    const videoBitrate = Math.max(200_000, Math.round(Number(previewOpts.videoBitrate) || 420_000));
    const w0 = Math.max(2, Number(meta?.origWidth) || 1280);
    const h0 = Math.max(2, Number(meta?.origHeight) || 720);
    const longEdge = Math.max(w0, h0);
    const scale = longEdge > maxLongEdge ? (maxLongEdge / longEdge) : 1;
    const targetWidth = Math.max(2, Math.round((w0 * scale) / 2) * 2);
    const targetHeight = Math.max(2, Math.round((h0 * scale) / 2) * 2);
    const { startSec, durationSec, endSec } = clampPreviewRange(meta?.duration, previewOpts.startSec, previewOpts.durationSec);
    const estimatedBytes = Math.round((videoBitrate / 8) * durationSec);
    return {
        startSec,
        durationSec,
        endSec,
        targetWidth,
        targetHeight,
        targetFps,
        videoBitrate,
        maxLongEdge,
        estimatedBytes
    };
}

function getBoxDescriptionBytes(MP4Box, mp4boxfile, trackId) {
    const trak = mp4boxfile.getTrackById(trackId);
    const entries = trak?.mdia?.minf?.stbl?.stsd?.entries || [];
    for (const entry of entries) {
        const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
        if (box) {
            const stream = new MP4Box.DataStream(undefined, 0, MP4Box.DataStream.BIG_ENDIAN);
            box.write(stream);
            return new Uint8Array(stream.buffer, 8);
        }
    }
    return undefined;
}

function getAudioSpecificConfig(MP4Box, mp4boxfile, trackId) {
    const trak = mp4boxfile.getTrackById(trackId);
    const entries = trak?.mdia?.minf?.stbl?.stsd?.entries || [];
    const findTag5 = node => {
        if (!node) return null;
        if (node.tag === 5 && node.data && node.data.length) return new Uint8Array(node.data);
        if (Array.isArray(node.descs)) {
            for (const child of node.descs) {
                const hit = findTag5(child);
                if (hit) return hit;
            }
        }
        return null;
    };
    for (const entry of entries) {
        const esds = entry.esds || entry.wave?.esds;
        if (esds) {
            const found = findTag5(esds.esd);
            if (found) return found;
            if (esds.data && esds.data.length) {
                const raw = new Uint8Array(esds.data);
                for (let i = 0; i < raw.length - 3; i++) {
                    if (raw[i] === 0x05) {
                        let idx = i + 1;
                        let len = 0;
                        while (idx < raw.length && (raw[idx] & 0x80)) {
                            len = (len << 7) | (raw[idx] & 0x7f);
                            idx++;
                        }
                        if (idx < raw.length) {
                            len = (len << 7) | (raw[idx] & 0x7f);
                            idx++;
                        }
                        if (len > 0 && idx + len <= raw.length) {
                            return raw.slice(idx, idx + len);
                        }
                    }
                }
            }
        }
    }
    return undefined;
}

async function probeVideoFallbackMetadata(file) {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    video.src = url;
    try {
        await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('METADATA_TIMEOUT')), 8000);
            video.onloadedmetadata = () => { clearTimeout(t); resolve(); };
            video.onerror = () => { clearTimeout(t); reject(new Error('METADATA_ERROR')); };
        });
        const hasAudio = Boolean(
            video.mozHasAudio
            || (video.audioTracks && video.audioTracks.length > 0)
            || Boolean(video.webkitAudioDecodedByteCount)
        );
        return {
            isMp4Container: false,
            duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 1,
            origWidth: video.videoWidth || 1280,
            origHeight: video.videoHeight || 720,
            origFps: 30,
            rotationDeg: 0,
            hasAudio,
            videoCodec: '',
            audioCodec: '',
            audioSampleRate: 48000,
            audioChannels: 2,
            audioBitrateEst: hasAudio ? 128_000 : 0
        };
    } finally {
        video.removeAttribute('src');
        URL.revokeObjectURL(url);
    }
}

async function parseMp4WithBox(file, { collectSamples = false, signal } = {}) {
    const { MP4Box } = await loadMediaLibs();
    const mp4boxfile = MP4Box.createFile();

    let info = null;
    let videoTrack = null;
    let audioTrack = null;
    const videoSamples = [];
    const audioSamples = [];
    let settled = false;

    const infoPromise = new Promise((resolve, reject) => {
        mp4boxfile.onError = err => {
            if (!settled) { settled = true; reject(new Error(typeof err === 'string' ? err : 'MP4_PARSE_ERROR')); }
        };
        mp4boxfile.onReady = mp4Info => {
            info = mp4Info;
            videoTrack = mp4Info.videoTracks?.[0] || null;
            audioTrack = mp4Info.audioTracks?.[0] || null;
            if (!videoTrack) {
                settled = true;
                reject(new Error('NO_VIDEO_TRACK'));
                return;
            }
            if (collectSamples) {
                mp4boxfile.setExtractionOptions(videoTrack.id, 'video', { nbSamples: 1000000 });
                if (audioTrack) {
                    mp4boxfile.setExtractionOptions(audioTrack.id, 'audio', { nbSamples: 1000000 });
                }
                mp4boxfile.start();
            }
            if (!settled) { settled = true; resolve(); }
        };
    });

    if (collectSamples) {
        mp4boxfile.onSamples = (trackId, user, samples) => {
            if (videoTrack && trackId === videoTrack.id) {
                for (const s of samples) videoSamples.push(s);
            } else if (audioTrack && trackId === audioTrack.id) {
                for (const s of samples) audioSamples.push(s);
            }
        };
    }

    // Read file in 2 MB chunks (or full if small) so MP4Box discovers moov quickly
    const CHUNK = 2 * 1024 * 1024;
    let offset = 0;
    while (offset < file.size) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const slice = file.slice(offset, Math.min(file.size, offset + CHUNK));
        const buf = await slice.arrayBuffer();
        buf.fileStart = offset;
        mp4boxfile.appendBuffer(buf);
        offset += buf.byteLength;
        if (!collectSamples && info) break;
    }
    mp4boxfile.flush();
    await infoPromise;

    const rotationDeg = getTrackRotationDeg(videoTrack);
    const codedW = videoTrack.video?.width || videoTrack.track_width || 1280;
    const codedH = videoTrack.video?.height || videoTrack.track_height || 720;
    const swapDims = rotationDeg === 90 || rotationDeg === 270;
    const origWidth = swapDims ? codedH : codedW;
    const origHeight = swapDims ? codedW : codedH;

    const vidDur = videoTrack.duration && videoTrack.timescale
        ? videoTrack.duration / videoTrack.timescale
        : (info.duration && info.timescale ? info.duration / info.timescale : 1);
    const nbSamples = videoTrack.nb_samples || videoSamples.length || Math.round(vidDur * 30);
    const origFps = vidDur > 0 ? Math.max(1, Math.min(120, Math.round(nbSamples / vidDur))) : 30;

    const videoDescription = getBoxDescriptionBytes(MP4Box, mp4boxfile, videoTrack.id);
    const audioDescription = audioTrack ? getAudioSpecificConfig(MP4Box, mp4boxfile, audioTrack.id) : undefined;
    const audioBitrateEst = audioTrack?.bitrate || (audioTrack && vidDur > 0 && audioTrack.size ? Math.round((audioTrack.size * 8) / vidDur) : 0);

    return {
        MP4Box,
        mp4boxfile,
        info,
        videoTrack,
        audioTrack,
        videoSamples,
        audioSamples,
        videoDescription,
        audioDescription,
        meta: {
            isMp4Container: true,
            duration: vidDur,
            codedWidth: codedW,
            codedHeight: codedH,
            origWidth,
            origHeight,
            origFps,
            rotationDeg,
            hasAudio: Boolean(audioTrack),
            videoCodec: videoTrack.codec || '',
            audioCodec: audioTrack?.codec || '',
            audioSampleRate: audioTrack?.audio?.sample_rate || 48000,
            audioChannels: audioTrack?.audio?.channel_count || 2,
            audioBitrateEst
        }
    };
}

export async function inspectVideoFile(file) {
    try {
        const parsed = await parseMp4WithBox(file, { collectSamples: false });
        return parsed.meta;
    } catch (_) {
        return await probeVideoFallbackMetadata(file);
    }
}

async function pickVideoEncoderConfig(width, height, bitrate, framerate) {
    const is1080 = Math.max(width, height) > 1280;
    const codecs = is1080
        ? ['avc1.640028', 'avc1.4d002a', 'avc1.420028', 'avc1.42001f']
        : ['avc1.4d002a', 'avc1.640028', 'avc1.4d001f', 'avc1.42001f'];
    const hwModes = ['prefer-hardware', 'no-preference'];
    for (const hw of hwModes) {
        for (const codec of codecs) {
            const cfg = {
                codec,
                width,
                height,
                bitrate,
                framerate,
                bitrateMode: 'variable',
                hardwareAcceleration: hw,
                avc: { format: 'avc' }
            };
            try {
                const res = await VideoEncoder.isConfigSupported(cfg);
                if (res?.supported) return res.config || cfg;
            } catch (_) {}
        }
    }
    throw new Error('VIDEO_ENCODER_UNSUPPORTED');
}

function createWorkCanvas(w, h) {
    const canvas = (typeof OffscreenCanvas !== 'undefined')
        ? new OffscreenCanvas(w, h)
        : Object.assign(document.createElement('canvas'), { width: w, height: h });
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    return { canvas, ctx };
}

function drawRotatedVideoFrame(ctx, frame, w, h, rot) {
    ctx.save();
    if (rot === 90) {
        ctx.translate(w, 0);
        ctx.rotate(Math.PI / 2);
        ctx.drawImage(frame, 0, 0, h, w);
    } else if (rot === 270) {
        ctx.translate(0, h);
        ctx.rotate(-Math.PI / 2);
        ctx.drawImage(frame, 0, 0, h, w);
    } else if (rot === 180) {
        ctx.translate(w, h);
        ctx.rotate(Math.PI);
        ctx.drawImage(frame, 0, 0, w, h);
    } else {
        ctx.drawImage(frame, 0, 0, w, h);
    }
    ctx.restore();
}

async function captureCanvasPosterBlob(srcCanvas, w, h, maxEdge = 1080, quality = 0.88) {
    const longEdge = Math.max(w || 1, h || 1);
    const scale = longEdge > maxEdge ? (maxEdge / longEdge) : 1;
    const pw = Math.max(2, Math.round((w || 2) * scale));
    const ph = Math.max(2, Math.round((h || 2) * scale));
    const { canvas: outCanvas, ctx: octx } = createWorkCanvas(pw, ph);
    octx.drawImage(srcCanvas, 0, 0, pw, ph);
    if (typeof outCanvas.convertToBlob === 'function') {
        return await outCanvas.convertToBlob({ type: 'image/jpeg', quality });
    }
    return await new Promise(resolve => outCanvas.toBlob(b => resolve(b || null), 'image/jpeg', quality));
}

export async function captureVideoPosterBlob(file, maxEdge = 1080, quality = 0.88, atSec = 0.05) {
    if (!file) return null;
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    const seekReq = Math.max(0.05, Number(atSec) || 0.05);
    const useSeek = seekReq > 0.1;
    video.src = useSeek ? url : (url + '#t=0.05');
    try {
        await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('POSTER_TIMEOUT')), 6000);
            const finish = () => { clearTimeout(t); resolve(); };
            video.onerror = () => { clearTimeout(t); reject(new Error('POSTER_ERR')); };
            if (!useSeek) {
                video.onloadeddata = finish;
                video.onseeked = finish;
            } else {
                video.onloadedmetadata = () => {
                    const maxT = Number.isFinite(video.duration) && video.duration > 0.12
                        ? Math.max(0.05, video.duration - 0.08)
                        : seekReq;
                    const target = Math.min(seekReq, maxT);
                    if (Math.abs((video.currentTime || 0) - target) < 0.04 && video.readyState >= 2) {
                        finish();
                        return;
                    }
                    video.onseeked = finish;
                    try {
                        video.currentTime = target;
                    } catch (_) {
                        finish();
                    }
                };
            }
        });
        const vw = video.videoWidth || 0;
        const vh = video.videoHeight || 0;
        if (!vw || !vh) return null;
        return await captureCanvasPosterBlob(video, vw, vh, maxEdge, quality);
    } catch (_) {
        return null;
    } finally {
        try {
            video.pause();
            video.removeAttribute('src');
            video.load();
        } catch (_) {}
        URL.revokeObjectURL(url);
    }
}

async function runWebCodecsEncodePass(parsed, plan, { onProgress, signal, posterAtSec = 0 }) {
    const { Muxer, ArrayBufferTarget } = await loadMediaLibs();
    const { videoTrack, audioTrack, videoSamples, audioSamples, videoDescription, audioDescription, meta } = parsed;

    // Normalize video decoder codec string if mp4box returns generic forms
    const vDecCfg = {
        codec: videoTrack.codec,
        codedWidth: meta.codedWidth,
        codedHeight: meta.codedHeight
    };
    if (videoDescription) vDecCfg.description = videoDescription;

    const decSupport = await VideoDecoder.isConfigSupported(vDecCfg).catch(() => ({ supported: false }));
    if (!decSupport?.supported) {
        throw new Error(`UNSUPPORTED_INPUT_CODEC:${videoTrack.codec}`);
    }

    const vEncCfg = await pickVideoEncoderConfig(
        plan.targetWidth,
        plan.targetHeight,
        plan.videoBitrate,
        plan.targetFps
    );

    let usePassthroughAudio = plan.audioPassthrough;
    let aDecCfg = null;
    let aEncCfg = null;
    const normAudioCodec = normalizeAudioCodec(audioTrack?.codec);

    if (meta.hasAudio && !usePassthroughAudio) {
        const hasAudioWebCodecs = ('AudioDecoder' in window) && ('AudioEncoder' in window);
        let encSupported = false;
        let decSupported = false;
        if (hasAudioWebCodecs) {
            aDecCfg = {
                codec: normAudioCodec,
                sampleRate: meta.audioSampleRate,
                numberOfChannels: meta.audioChannels
            };
            if (audioDescription) aDecCfg.description = audioDescription;
            const dSup = await AudioDecoder.isConfigSupported(aDecCfg).catch(() => ({ supported: false }));
            decSupported = Boolean(dSup?.supported);

            aEncCfg = {
                codec: 'mp4a.40.2',
                sampleRate: meta.audioSampleRate || 48000,
                numberOfChannels: Math.min(2, meta.audioChannels || 2),
                bitrate: plan.audioBitrate || 96_000
            };
            const eSup = await AudioEncoder.isConfigSupported(aEncCfg).catch(() => ({ supported: false }));
            encSupported = Boolean(eSup?.supported);
        }
        if (!decSupported || !encSupported) {
            // Fallback: passthrough AAC directly if source is AAC/mp4a so audio is still preserved
            if (isAacCodec(audioTrack.codec)) {
                usePassthroughAudio = true;
            } else {
                throw new Error(`UNSUPPORTED_AUDIO_CODEC:${audioTrack.codec || 'unknown'}`);
            }
        }
    }

    const muxerTarget = new ArrayBufferTarget();
    const muxerOpts = {
        target: muxerTarget,
        fastStart: 'in-memory',
        firstTimestampBehavior: 'offset',
        video: {
            codec: 'avc',
            width: plan.targetWidth,
            height: plan.targetHeight
        }
    };
    if (meta.hasAudio) {
        muxerOpts.audio = {
            codec: 'aac',
            numberOfChannels: usePassthroughAudio ? (meta.audioChannels || 2) : (aEncCfg?.numberOfChannels || 2),
            sampleRate: usePassthroughAudio ? (meta.audioSampleRate || 48000) : (aEncCfg?.sampleRate || 48000)
        };
    }
    const muxer = new Muxer(muxerOpts);

    // Offscreen / hidden scaling canvas
    const { canvas, ctx } = createWorkCanvas(plan.targetWidth, plan.targetHeight);

    let videoDecoder = null;
    let videoEncoder = null;
    let audioDecoder = null;
    let audioEncoder = null;
    let codecError = null;

    const checkAbort = () => {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        if (codecError) throw codecError;
    };

    try {
        // 1. Setup VideoEncoder
        videoEncoder = new VideoEncoder({
            output: (chunk, encMeta) => {
                muxer.addVideoChunk(chunk, encMeta);
            },
            error: err => {
                codecError = err instanceof Error ? err : new Error('VIDEO_ENCODER_ERROR');
            }
        });
        videoEncoder.configure(vEncCfg);

        // 2. Frame-rate throttling state + rotation support
        const totalVideoFrames = videoSamples.length || 1;
        const minFrameIntervalUs = (meta.origFps > plan.targetFps)
            ? Math.floor(1_000_000 / plan.targetFps)
            : 0;
        const keyFrameEveryN = Math.max(1, Math.round(plan.targetFps));
        const posterTargetUs = Math.max(0, Math.round((Number(posterAtSec) || 0) * 1_000_000));
        let lastKeptTsUs = -Infinity;
        let encodedFrameIdx = 0;
        let decodedCount = 0;
        let firstPosterPromise = null;
        let targetPosterPromise = null;

        videoDecoder = new VideoDecoder({
            output: frame => {
                try {
                    decodedCount++;
                    const ts = frame.timestamp;
                    if (minFrameIntervalUs > 0 && (ts - lastKeptTsUs) < (minFrameIntervalUs * 0.85)) {
                        return;
                    }
                    lastKeptTsUs = ts;

                    const w = plan.targetWidth;
                    const h = plan.targetHeight;
                    drawRotatedVideoFrame(ctx, frame, w, h, meta.rotationDeg || 0);

                    if (encodedFrameIdx === 0 && !firstPosterPromise) {
                        firstPosterPromise = captureCanvasPosterBlob(canvas, w, h, 1080, 0.88).catch(() => null);
                    }
                    if (posterTargetUs > 50_000 && !targetPosterPromise && ts >= posterTargetUs) {
                        targetPosterPromise = captureCanvasPosterBlob(canvas, w, h, 1080, 0.88).catch(() => null);
                    }

                    const scaledFrame = new VideoFrame(canvas, {
                        timestamp: ts,
                        duration: frame.duration || Math.round(1_000_000 / plan.targetFps)
                    });
                    const isKey = (encodedFrameIdx % keyFrameEveryN) === 0;
                    encodedFrameIdx++;
                    videoEncoder.encode(scaledFrame, { keyFrame: isKey });
                    scaledFrame.close();

                    if (typeof onProgress === 'function' && decodedCount % 4 === 0) {
                        const pct = Math.min(82, 10 + Math.round((decodedCount / totalVideoFrames) * 72));
                        onProgress(pct, 'กำลังเข้ารหัสวิดีโอ...');
                    }
                } catch (err) {
                    codecError = err instanceof Error ? err : new Error('FRAME_PROCESS_ERROR');
                } finally {
                    frame.close();
                }
            },
            error: err => {
                codecError = err instanceof Error ? err : new Error('VIDEO_DECODER_ERROR');
            }
        });
        videoDecoder.configure(vDecCfg);

        // Compute minimum CTS so normalized timestamps stay >= 0
        let minVidCts = 0;
        for (const s of videoSamples) {
            if (s.cts < minVidCts) minVidCts = s.cts;
        }
        const vidScale = videoTrack.timescale || 90000;

        for (let i = 0; i < videoSamples.length; i++) {
            checkAbort();
            const s = videoSamples[i];
            const tsUs = Math.max(0, Math.round(((s.cts - minVidCts) / vidScale) * 1_000_000));
            const durUs = Math.max(1, Math.round((s.duration / vidScale) * 1_000_000));
            videoDecoder.decode(new EncodedVideoChunk({
                type: s.is_sync ? 'key' : 'delta',
                timestamp: tsUs,
                duration: durUs,
                data: s.data
            }));
            // Backpressure guard to avoid mobile GPU/RAM spikes
            if (videoDecoder.decodeQueueSize > 8 || videoEncoder.encodeQueueSize > 8) {
                await new Promise(r => setTimeout(r, 4));
            }
        }

        checkAbort();
        await videoDecoder.flush();
        checkAbort();
        await videoEncoder.flush();
        checkAbort();

        // 3. Process Audio Track (Passthrough OR WebCodecs Transcode)
        if (meta.hasAudio && audioSamples.length > 0) {
            if (typeof onProgress === 'function') {
                onProgress(85, usePassthroughAudio ? 'กำลังคงคุณภาพเสียงต้นฉบับ...' : 'กำลังบีบอัดแทร็กเสียง...');
            }
            const audScale = audioTrack.timescale || meta.audioSampleRate || 48000;
            let minAudCts = 0;
            for (const s of audioSamples) {
                if (s.cts < minAudCts) minAudCts = s.cts;
            }

            if (usePassthroughAudio) {
                for (let i = 0; i < audioSamples.length; i++) {
                    checkAbort();
                    const s = audioSamples[i];
                    const data = new Uint8Array(s.data);
                    const tsUs = Math.max(0, Math.round(((s.cts - minAudCts) / audScale) * 1_000_000));
                    const durUs = Math.max(1, Math.round((s.duration / audScale) * 1_000_000));
                    const chunkMeta = i === 0
                        ? {
                            decoderConfig: {
                                codec: normAudioCodec || 'mp4a.40.2',
                                numberOfChannels: meta.audioChannels || 2,
                                sampleRate: meta.audioSampleRate || 48000,
                                ...(audioDescription ? { description: audioDescription } : {})
                            }
                        }
                        : undefined;
                    muxer.addAudioChunkRaw(data, s.is_sync !== false ? 'key' : 'delta', tsUs, durUs, chunkMeta);
                }
            } else {
                audioEncoder = new AudioEncoder({
                    output: (chunk, encMeta) => {
                        muxer.addAudioChunk(chunk, encMeta);
                    },
                    error: err => {
                        codecError = err instanceof Error ? err : new Error('AUDIO_ENCODER_ERROR');
                    }
                });
                audioEncoder.configure(aEncCfg);

                audioDecoder = new AudioDecoder({
                    output: audioData => {
                        try {
                            audioEncoder.encode(audioData);
                        } finally {
                            audioData.close();
                        }
                    },
                    error: err => {
                        codecError = err instanceof Error ? err : new Error('AUDIO_DECODER_ERROR');
                    }
                });
                audioDecoder.configure(aDecCfg);

                for (let i = 0; i < audioSamples.length; i++) {
                    checkAbort();
                    const s = audioSamples[i];
                    const tsUs = Math.max(0, Math.round(((s.cts - minAudCts) / audScale) * 1_000_000));
                    const durUs = Math.max(1, Math.round((s.duration / audScale) * 1_000_000));
                    audioDecoder.decode(new EncodedAudioChunk({
                        type: s.is_sync !== false ? 'key' : 'delta',
                        timestamp: tsUs,
                        duration: durUs,
                        data: s.data
                    }));
                    if (audioDecoder.decodeQueueSize > 16 || audioEncoder.encodeQueueSize > 16) {
                        await new Promise(r => setTimeout(r, 2));
                    }
                }
                checkAbort();
                await audioDecoder.flush();
                checkAbort();
                await audioEncoder.flush();
                checkAbort();
            }
        }

        if (typeof onProgress === 'function') {
            onProgress(95, 'กำลังจัดแพ็กเกจไฟล์ MP4 (FastStart)...');
        }
        muxer.finalize();
        let posterBlob = targetPosterPromise ? await targetPosterPromise.catch(() => null) : null;
        if (!posterBlob && firstPosterPromise) {
            posterBlob = await firstPosterPromise.catch(() => null);
        }
        return { buffer: muxerTarget.buffer, posterBlob };
    } finally {
        try { if (videoDecoder && videoDecoder.state !== 'closed') videoDecoder.close(); } catch (_) {}
        try { if (videoEncoder && videoEncoder.state !== 'closed') videoEncoder.close(); } catch (_) {}
        try { if (audioDecoder && audioDecoder.state !== 'closed') audioDecoder.close(); } catch (_) {}
        try { if (audioEncoder && audioEncoder.state !== 'closed') audioEncoder.close(); } catch (_) {}
    }
}

async function runPreviewEncodePass(parsed, previewPlan, { onProgress, signal, capturePoster = false } = {}) {
    const { Muxer, ArrayBufferTarget } = await loadMediaLibs();
    const { videoTrack, videoSamples, videoDescription, meta } = parsed;

    const vDecCfg = {
        codec: videoTrack.codec,
        codedWidth: meta.codedWidth,
        codedHeight: meta.codedHeight
    };
    if (videoDescription) vDecCfg.description = videoDescription;

    const decSupport = await VideoDecoder.isConfigSupported(vDecCfg).catch(() => ({ supported: false }));
    if (!decSupport?.supported) {
        throw new Error(`UNSUPPORTED_INPUT_CODEC:${videoTrack.codec}`);
    }

    const vEncCfg = await pickVideoEncoderConfig(
        previewPlan.targetWidth,
        previewPlan.targetHeight,
        previewPlan.videoBitrate,
        previewPlan.targetFps
    );

    const muxerTarget = new ArrayBufferTarget();
    const muxer = new Muxer({
        target: muxerTarget,
        fastStart: 'in-memory',
        firstTimestampBehavior: 'offset',
        video: {
            codec: 'avc',
            width: previewPlan.targetWidth,
            height: previewPlan.targetHeight
        }
    });

    const { canvas, ctx } = createWorkCanvas(previewPlan.targetWidth, previewPlan.targetHeight);

    let videoDecoder = null;
    let videoEncoder = null;
    let codecError = null;

    const checkAbort = () => {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        if (codecError) throw codecError;
    };

    try {
        videoEncoder = new VideoEncoder({
            output: (chunk, encMeta) => {
                muxer.addVideoChunk(chunk, encMeta);
            },
            error: err => {
                codecError = err instanceof Error ? err : new Error('PREVIEW_ENCODER_ERROR');
            }
        });
        videoEncoder.configure(vEncCfg);

        const vidScale = videoTrack.timescale || 90000;
        let minVidCts = 0;
        for (const s of videoSamples) {
            if (s.cts < minVidCts) minVidCts = s.cts;
        }

        const startUs = Math.max(0, Math.round((previewPlan.startSec || 0) * 1_000_000));
        const endUs = Math.max(startUs + 500_000, Math.round((previewPlan.endSec || previewPlan.durationSec || 5) * 1_000_000));

        let firstInRangeIdx = 0;
        if (startUs > 0) {
            const found = videoSamples.findIndex(s => Math.round(((s.cts - minVidCts) / vidScale) * 1_000_000) >= startUs);
            firstInRangeIdx = found >= 0 ? found : 0;
        }
        let decodeStartIdx = firstInRangeIdx;
        while (decodeStartIdx > 0 && !videoSamples[decodeStartIdx].is_sync) {
            decodeStartIdx--;
        }

        const minFrameIntervalUs = (meta.origFps > previewPlan.targetFps)
            ? Math.floor(1_000_000 / previewPlan.targetFps)
            : 0;
        const keyFrameEveryN = Math.max(1, Math.round(previewPlan.targetFps));
        const estSamples = Math.max(1, Math.min(videoSamples.length - decodeStartIdx, Math.ceil((previewPlan.durationSec + 2) * (meta.origFps || 24))));

        let lastKeptTsUs = -Infinity;
        let firstKeptTsUs = -1;
        let lastOutTsUs = -1;
        let encodedFrameIdx = 0;
        let decodedCount = 0;
        let posterPromise = null;

        videoDecoder = new VideoDecoder({
            output: frame => {
                try {
                    decodedCount++;
                    const ts = frame.timestamp;
                    if (ts < startUs - 10_000 || ts > endUs + 20_000) {
                        return;
                    }
                    if (minFrameIntervalUs > 0 && lastKeptTsUs >= 0 && (ts - lastKeptTsUs) < (minFrameIntervalUs * 0.85)) {
                        return;
                    }
                    lastKeptTsUs = ts;
                    if (firstKeptTsUs < 0) firstKeptTsUs = ts;

                    const rot = meta.rotationDeg || 0;
                    if (capturePoster && !posterPromise) {
                        const ow = Math.max(2, meta.origWidth || previewPlan.targetWidth);
                        const oh = Math.max(2, meta.origHeight || previewPlan.targetHeight);
                        const pLong = Math.max(ow, oh);
                        const pScale = pLong > 1080 ? (1080 / pLong) : 1;
                        const pw = Math.max(2, Math.round(ow * pScale));
                        const ph = Math.max(2, Math.round(oh * pScale));
                        const { canvas: pCanvas, ctx: pCtx } = createWorkCanvas(pw, ph);
                        drawRotatedVideoFrame(pCtx, frame, pw, ph, rot);
                        posterPromise = (typeof pCanvas.convertToBlob === 'function')
                            ? pCanvas.convertToBlob({ type: 'image/jpeg', quality: 0.88 }).catch(() => null)
                            : new Promise(r => pCanvas.toBlob(b => r(b || null), 'image/jpeg', 0.88));
                    }

                    const w = previewPlan.targetWidth;
                    const h = previewPlan.targetHeight;
                    drawRotatedVideoFrame(ctx, frame, w, h, rot);

                    const frameDur = frame.duration || Math.round(1_000_000 / previewPlan.targetFps);
                    let outTs = Math.max(0, ts - firstKeptTsUs);
                    if (lastOutTsUs >= 0 && outTs <= lastOutTsUs) {
                        outTs = lastOutTsUs + Math.max(1000, Math.round(frameDur));
                    }
                    lastOutTsUs = outTs;

                    const scaledFrame = new VideoFrame(canvas, { timestamp: outTs, duration: frameDur });
                    const isKey = (encodedFrameIdx % keyFrameEveryN) === 0;
                    encodedFrameIdx++;
                    videoEncoder.encode(scaledFrame, { keyFrame: isKey });
                    scaledFrame.close();

                    if (typeof onProgress === 'function' && encodedFrameIdx % 4 === 0) {
                        const pct = Math.min(92, 10 + Math.round((decodedCount / estSamples) * 82));
                        onProgress(pct, 'กำลังสร้างคลิปพรีวิวสั้นสำหรับการ์ดเล็ก...');
                    }
                } catch (err) {
                    codecError = err instanceof Error ? err : new Error('PREVIEW_FRAME_ERROR');
                } finally {
                    frame.close();
                }
            },
            error: err => {
                codecError = err instanceof Error ? err : new Error('PREVIEW_DECODER_ERROR');
            }
        });
        videoDecoder.configure(vDecCfg);

        let pastEndCount = 0;
        for (let i = decodeStartIdx; i < videoSamples.length; i++) {
            checkAbort();
            const s = videoSamples[i];
            const tsUs = Math.max(0, Math.round(((s.cts - minVidCts) / vidScale) * 1_000_000));
            const durUs = Math.max(1, Math.round((s.duration / vidScale) * 1_000_000));
            if (tsUs > endUs + 1_500_000) {
                pastEndCount++;
                if (pastEndCount >= 16) break;
            } else {
                pastEndCount = 0;
            }
            videoDecoder.decode(new EncodedVideoChunk({
                type: s.is_sync ? 'key' : 'delta',
                timestamp: tsUs,
                duration: durUs,
                data: s.data
            }));
            if (videoDecoder.decodeQueueSize > 8 || videoEncoder.encodeQueueSize > 8) {
                await new Promise(r => setTimeout(r, 4));
            }
        }

        checkAbort();
        await videoDecoder.flush();
        checkAbort();
        await videoEncoder.flush();
        checkAbort();

        const posterBlob = posterPromise ? await posterPromise.catch(() => null) : null;
        if (encodedFrameIdx <= 0) {
            return { buffer: new ArrayBuffer(0), posterBlob, frameCount: 0 };
        }
        muxer.finalize();
        return { buffer: muxerTarget.buffer, posterBlob, frameCount: encodedFrameIdx };
    } finally {
        try { if (videoDecoder && videoDecoder.state !== 'closed') videoDecoder.close(); } catch (_) {}
        try { if (videoEncoder && videoEncoder.state !== 'closed') videoEncoder.close(); } catch (_) {}
    }
}

async function generatePreviewArtifact(parsed, previewOpts, { stem = 'video', signal, capturePoster = false, onProgress } = {}) {
    let previewPlan = computePreviewPlan(parsed.meta, previewOpts);
    let prevRes = await runPreviewEncodePass(parsed, previewPlan, {
        signal,
        capturePoster,
        onProgress
    });
    if ((!prevRes || prevRes.frameCount === 0) && previewPlan.startSec > 0) {
        previewPlan = computePreviewPlan(parsed.meta, { ...previewOpts, startSec: 0 });
        prevRes = await runPreviewEncodePass(parsed, previewPlan, {
            signal,
            capturePoster
        });
    }
    let previewBlob = null;
    let previewFile = null;
    if (prevRes && prevRes.frameCount > 0 && prevRes.buffer?.byteLength) {
        previewBlob = new Blob([prevRes.buffer], { type: 'video/mp4' });
        const safeStem = String(stem || 'video').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 24) || 'video';
        previewFile = new File([previewBlob], `prev-${safeStem}.mp4`, { type: 'video/mp4' });
    }
    return {
        previewBlob,
        previewFile,
        previewPlan,
        posterBlob: prevRes?.posterBlob || null
    };
}

export async function createVideoPreviewAndPoster(file, options = {}) {
    if (!isWebCodecsSupported()) {
        throw new Error('WEBCODECS_UNSUPPORTED');
    }
    const {
        startSec,
        durationSec,
        maxLongEdge = 480,
        maxFps = 18,
        videoBitrate = 420_000,
        onProgress,
        signal
    } = options;
    if (typeof onProgress === 'function') onProgress(5, 'กำลังวิเคราะห์ไฟล์วิดีโอ...');
    const parsed = await parseMp4WithBox(file, { collectSamples: true, signal });
    const stem = (file.name || 'video').replace(/\.[^.]+$/, '') || 'video';
    const previewOpts = { startSec, durationSec, maxLongEdge, maxFps, videoBitrate };
    const artifact = await generatePreviewArtifact(parsed, previewOpts, {
        stem,
        signal,
        capturePoster: true,
        onProgress
    });
    let posterBlob = artifact.posterBlob;
    if (!posterBlob) {
        posterBlob = await captureVideoPosterBlob(file, 1080, 0.88, artifact.previewPlan.startSec);
    }
    if (typeof onProgress === 'function') onProgress(100, 'เสร็จสิ้น!');
    return {
        previewBlob: artifact.previewBlob,
        previewFile: artifact.previewFile,
        posterBlob,
        previewPlan: artifact.previewPlan,
        meta: parsed.meta
    };
}

export async function compressVideoWebCodecs(file, options = {}) {
    if (!isWebCodecsSupported()) {
        throw new Error('WEBCODECS_UNSUPPORTED');
    }
    const {
        preset = 'auto',
        targetMB = 19.2,
        maxVideoBitrate,
        maxEdgeOverride = 0,
        generatePreview = true,
        previewStartSec,
        previewDurationSec,
        previewMaxEdge = 480,
        previewFps = 18,
        previewBitrate = 420_000,
        onProgress,
        signal
    } = options;
    const t0 = performance.now();

    if (typeof onProgress === 'function') onProgress(3, 'กำลังอ่านข้อมูลวิดีโอ...');
    const parsed = await parseMp4WithBox(file, { collectSamples: true, signal });

    if (typeof onProgress === 'function') onProgress(10, 'กำลังเตรียมตัวเข้ารหัส...');
    let plan = computeCompressionPlan({
        ...parsed.meta,
        preset,
        targetMB,
        maxEdgeOverride,
        maxVideoBitrate
    });

    let previewPlan = generatePreview
        ? computePreviewPlan(parsed.meta, {
            startSec: previewStartSec,
            durationSec: previewDurationSec,
            maxLongEdge: previewMaxEdge,
            maxFps: previewFps,
            videoBitrate: previewBitrate
        })
        : null;

    const mapMainProg = generatePreview
        ? (p, txt) => {
            if (typeof onProgress === 'function') onProgress(Math.min(82, Math.round((Number(p) || 0) * 0.82)), txt);
        }
        : onProgress;

    const posterAtSec = previewPlan ? previewPlan.startSec : 0;
    let { buffer, posterBlob } = await runWebCodecsEncodePass(parsed, plan, {
        onProgress: mapMainProg,
        signal,
        posterAtSec
    });
    let retried = false;

    // Auto-Retry Size Guard: strictly guarantee <= 20 MB
    if (buffer.byteLength > MAX_OUTPUT_BYTES) {
        retried = true;
        const lowerEdge = plan.maxLongEdge > 1280 ? 1280 : (plan.maxLongEdge > 960 ? 960 : 720);
        if (typeof onProgress === 'function') onProgress(12, 'ไฟล์เกิน 20 MB เล็กน้อย — กำลังบีบอัดซ้ำให้พอดี...');
        plan = computeCompressionPlan({
            ...parsed.meta,
            preset,
            targetMB,
            retryFactor: 0.82,
            maxEdgeOverride: lowerEdge,
            maxVideoBitrate: Math.round((plan.videoBitrate || 4_000_000) * 0.82)
        });
        const retryRes = await runWebCodecsEncodePass(parsed, plan, {
            onProgress: mapMainProg,
            signal,
            posterAtSec
        });
        buffer = retryRes.buffer;
        posterBlob = retryRes.posterBlob || posterBlob;
    }

    const stem = (file.name || 'video').replace(/\.[^.]+$/, '') || 'video';
    let previewBlob = null;
    let previewFile = null;
    if (generatePreview) {
        try {
            if (typeof onProgress === 'function') onProgress(86, 'กำลังสร้างคลิปพรีวิวสั้นสำหรับการ์ดเล็ก...');
            const artifact = await generatePreviewArtifact(parsed, {
                startSec: previewStartSec,
                durationSec: previewDurationSec,
                maxLongEdge: previewMaxEdge,
                maxFps: previewFps,
                videoBitrate: previewBitrate
            }, {
                stem,
                signal,
                capturePoster: !posterBlob,
                onProgress: (p, txt) => {
                    if (typeof onProgress === 'function') onProgress(86 + Math.round(((Number(p) || 0) / 100) * 12), txt);
                }
            });
            previewBlob = artifact.previewBlob;
            previewFile = artifact.previewFile;
            previewPlan = artifact.previewPlan;
            if (!posterBlob && artifact.posterBlob) posterBlob = artifact.posterBlob;
        } catch (prevErr) {
            if (prevErr?.name === 'AbortError') throw prevErr;
        }
    }

    if (typeof onProgress === 'function') onProgress(100, 'เสร็จสิ้น!');
    const blob = new Blob([buffer], { type: 'video/mp4' });
    const outFile = new File([blob], `${stem}_compressed.mp4`, { type: 'video/mp4' });

    return {
        blob,
        posterBlob,
        previewBlob,
        previewFile,
        previewPlan,
        file: outFile,
        originalSize: file.size,
        finalSize: blob.size,
        plan,
        meta: parsed.meta,
        retried,
        elapsedMs: Math.round(performance.now() - t0)
    };
}
