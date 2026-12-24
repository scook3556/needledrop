const CLIP_DURATION = 30;
const FETCH_TIMEOUT_MS = 8000;
const PREFETCH_GAP_MS = 350;
const MAX_INITIAL_PREFETCH = 7;

const JUNK_KEYWORDS = [
  'karaoke',
  'lullaby',
  'lullabies',
  'rockabye',
  'tribute',
  'made famous',
  'in the style of',
  'instrumental',
  '8-bit',
  'ringtone',
  'music box',
  'kidz bop',
  'acoustic cover',
  'piano version',
  'cover version'
];

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Pick the best matching original track from iTunes Search results,
 * strongly penalizing karaoke, lullaby, tribute, cover, and unrelated live/remix versions.
 */
export function selectBestItunesResult(results, song) {
  if (!Array.isArray(results)) return null;
  const candidates = results.filter((r) => r && r.previewUrl);
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  const targetTitle = normalizeText(song?.title);
  const targetArtistFull = normalizeText(song?.artist);
  const primaryArtistRaw = String(song?.artist || '').split(/\bfeat\.?\b|\bft\.?\b|&|,/i)[0];
  const primaryArtist = normalizeText(primaryArtistRaw);
  const targetCombined = `${targetTitle} ${targetArtistFull}`;

  let best = candidates[0];
  let bestScore = -Infinity;

  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i];
    const trackRaw = String(item.trackName || '').toLowerCase();
    const artistRaw = String(item.artistName || '').toLowerCase();
    const collectionRaw = String(item.collectionName || '').toLowerCase();
    const combinedRaw = `${trackRaw} ${artistRaw} ${collectionRaw}`;

    const trackNorm = normalizeText(item.trackName);
    const artistNorm = normalizeText(item.artistName);

    let score = 0;

    // Heavily penalize junk/cover/lullaby/karaoke keywords unless present in the real song metadata
    for (const kw of JUNK_KEYWORDS) {
      if (combinedRaw.includes(kw) && !targetCombined.includes(kw)) {
        score -= 100;
        break;
      }
    }

    // Penalize live/remix versions when the song title itself doesn't ask for them
    if ((trackRaw.includes('(live') || trackRaw.includes('- live') || trackRaw.includes('live at')) && !targetTitle.includes('live')) {
      score -= 25;
    }
    if (trackRaw.includes('remix') && !targetTitle.includes('remix')) {
      score -= 25;
    }

    // Reward artist match
    if (primaryArtist && (artistNorm === primaryArtist || artistNorm.includes(primaryArtist) || primaryArtist.includes(artistNorm))) {
      score += 50;
    } else if (targetArtistFull && artistNorm.includes(targetArtistFull)) {
      score += 50;
    }

    // Reward title match
    if (targetTitle && (trackNorm === targetTitle || trackNorm.startsWith(targetTitle))) {
      score += 30;
    } else if (targetTitle && trackNorm.includes(targetTitle)) {
      score += 15;
    }

    // Strict > preserves Apple's relevance ordering on ties
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }

  return best;
}

export class AudioEngine {
  constructor(audioElement, callbacks = {}) {
    this.audio = audioElement;
    this.callbacks = callbacks;

    /** @type {Map<string, { song: object, previewUrl: string, artworkUrl: string | null }>} */
    this.buffer = new Map();
    /** @type {Set<string>} */
    this.reservedSongIds = new Set();
    /** @type {Array<{ bucketKey: string, pickSongFn: Function }>} */
    this.prefetchQueue = [];
    /** @type {Set<string>} */
    this.queuedBuckets = new Set();

    this.isProcessingQueue = false;
    this.prefetchRunId = 0;
    this.isPlaying = false;
    this.isReady = false;
    this.currentPreviewUrl = null;
    this.rafId = null;
    this.chimeCtx = null;

    this._bindAudioEvents();
  }

  _bindAudioEvents() {
    if (!this.audio) return;

    this.audio.addEventListener('play', () => {
      this.isPlaying = true;
      this._emitState();
      this._startTimerLoop();
    });

    this.audio.addEventListener('pause', () => {
      this.isPlaying = false;
      this._stopTimerLoop();
      this._emitState();
      this._emitTime();
    });

    this.audio.addEventListener('ended', () => {
      this.isPlaying = false;
      this._stopTimerLoop();
      this.audio.currentTime = 0;
      this._emitState();
      this._emitTime(0);
      this.callbacks.onClipEnded?.();
    });

    this.audio.addEventListener('error', () => {
      this.isPlaying = false;
      this._stopTimerLoop();
      this._emitState();
      if (this.currentPreviewUrl) {
        this.callbacks.onError?.('Audio preview failed to play. Try Skip / Bad Link.');
      }
    });
  }

  _emitState() {
    this.callbacks.onStateChange?.({
      isPlaying: this.isPlaying,
      isReady: this.isReady,
      previewUrl: this.currentPreviewUrl
    });
  }

  _emitTime(forceRemaining = null) {
    let elapsed = 0;
    if (forceRemaining !== null) {
      elapsed = CLIP_DURATION - forceRemaining;
    } else if (this.audio) {
      elapsed = Math.min(CLIP_DURATION, Math.max(0, this.audio.currentTime || 0));
    }
    const remaining = Math.max(0, CLIP_DURATION - elapsed);
    const progress = Math.min(1, Math.max(0, elapsed / CLIP_DURATION));
    this.callbacks.onTimeUpdate?.({
      elapsed,
      remaining,
      progress,
      isPlaying: this.isPlaying
    });
  }

  _startTimerLoop() {
    this._stopTimerLoop();
    const tick = () => {
      if (!this.isPlaying || !this.audio) return;
      const elapsed = this.audio.currentTime || 0;
      if (elapsed >= CLIP_DURATION) {
        this.audio.pause();
        this.audio.currentTime = 0;
        this._emitTime(0);
        this.isPlaying = false;
        this._emitState();
        this.callbacks.onClipEnded?.();
        return;
      }
      this._emitTime();
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  _stopTimerLoop() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  getBufferStatus() {
    return Array.from(this.buffer.keys());
  }

  hasBuffered(bucketKey) {
    return this.buffer.has(bucketKey);
  }

  getReservedIds() {
    return new Set(this.reservedSongIds);
  }

  /**
   * Fetch preview URL and high-res artwork from iTunes Lookup or Search API.
   */
  async fetchTrackData(song, externalSignal) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timer);
        throw new Error('Request aborted');
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      let result = null;

      if (song.itunesTrackId) {
        const lookupUrl = `https://itunes.apple.com/lookup?id=${encodeURIComponent(song.itunesTrackId)}`;
        const res = await fetch(lookupUrl, { signal: controller.signal });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.results) && data.results.length > 0 && data.results[0].previewUrl) {
            result = data.results[0];
          }
        }
      }

      if (!result) {
        const query = encodeURIComponent(`${song.artist} ${song.title}`);
        const searchUrl = `https://itunes.apple.com/search?term=${query}&media=music&entity=song&limit=5`;
        const res = await fetch(searchUrl, { signal: controller.signal });
        if (!res.ok) {
          throw new Error(`iTunes API responded with ${res.status}`);
        }
        const data = await res.json();
        if (Array.isArray(data.results) && data.results.length > 0) {
          result = selectBestItunesResult(data.results, song);
        }
      }

      if (!result || !result.previewUrl) {
        throw new Error(`No preview URL found for "${song.title}"`);
      }

      const artworkUrl = result.artworkUrl100
        ? result.artworkUrl100.replace('100x100', '600x600')
        : null;

      return {
        song,
        previewUrl: result.previewUrl,
        artworkUrl
      };
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  /**
   * Queue sequential 1-song-per-bucket prefetch (capped to MAX_INITIAL_PREFETCH).
   */
  prefetchBuckets(bucketSpecs) {
    this.cancelPrefetch();
    const limited = bucketSpecs.slice(0, MAX_INITIAL_PREFETCH);
    for (const spec of limited) {
      if (!spec || !spec.bucketKey || this.buffer.has(spec.bucketKey)) continue;
      this.enqueueBucket(spec.bucketKey, spec.pickSongFn);
    }
    this._processQueue(this.prefetchRunId);
  }

  enqueueBucket(bucketKey, pickSongFn) {
    if (!bucketKey || typeof pickSongFn !== 'function') return;
    if (this.buffer.has(bucketKey) || this.queuedBuckets.has(bucketKey)) return;
    this.queuedBuckets.add(bucketKey);
    this.prefetchQueue.push({ bucketKey, pickSongFn });
  }

  /**
   * Silently refill a single category/decade buffer after reveal/scoring.
   */
  refillBucket(bucketKey, pickSongFn) {
    if (!bucketKey || typeof pickSongFn !== 'function') return;
    this.enqueueBucket(bucketKey, pickSongFn);
    if (!this.isProcessingQueue) {
      this._processQueue(this.prefetchRunId);
    }
  }

  async _processQueue(runId) {
    if (this.isProcessingQueue) return;
    this.isProcessingQueue = true;

    try {
      while (this.prefetchQueue.length > 0 && runId === this.prefetchRunId) {
        const { bucketKey, pickSongFn } = this.prefetchQueue.shift();
        this.queuedBuckets.delete(bucketKey);

        if (this.buffer.has(bucketKey)) continue;

        const song = pickSongFn(this.getReservedIds());
        if (!song) continue;

        this.reservedSongIds.add(song.id);
        try {
          const track = await this.fetchTrackData(song);
          if (runId !== this.prefetchRunId) {
            this.reservedSongIds.delete(song.id);
            break;
          }
          this.buffer.set(bucketKey, track);
          this.callbacks.onBufferChange?.(bucketKey, true, this.getBufferStatus());
        } catch (err) {
          this.reservedSongIds.delete(song.id);
          console.warn(`Buffer prefetch failed for [${bucketKey}] ${song.title}:`, err?.message || err);
        }

        if (this.prefetchQueue.length > 0 && runId === this.prefetchRunId) {
          await new Promise((resolve) => setTimeout(resolve, PREFETCH_GAP_MS));
        }
      }
    } finally {
      this.isProcessingQueue = false;
    }
  }

  cancelPrefetch() {
    this.prefetchRunId++;
    this.prefetchQueue = [];
    this.queuedBuckets.clear();
  }

  clearBuffers() {
    this.cancelPrefetch();
    this.buffer.clear();
    this.reservedSongIds.clear();
    this.callbacks.onBufferChange?.(null, false, []);
  }

  /**
   * Retrieve a track for the current turn from buffer (if matching) or on-demand.
   * Automatically retries up to 2 alternate songs if a track lacks a previewUrl.
   */
  async getTrackForTurn(bucketKey, pickSongFn, { preferredDifficulty = null } = {}) {
    const cached = bucketKey ? this.buffer.get(bucketKey) : null;
    if (
      cached &&
      (preferredDifficulty === null || cached.song.difficulty === preferredDifficulty)
    ) {
      this.buffer.delete(bucketKey);
      this.reservedSongIds.delete(cached.song.id);
      this.callbacks.onBufferChange?.(bucketKey, false, this.getBufferStatus());
      return { fromBuffer: true, track: cached };
    }

    const attemptedIds = new Set();
    let lastErr = null;

    for (let attempt = 0; attempt < 3; attempt++) {
      const exclude = new Set([...this.getReservedIds(), ...attemptedIds]);
      const song = pickSongFn(exclude);
      if (!song) {
        throw lastErr || new Error('No more unplayed songs available for this selection.');
      }
      attemptedIds.add(song.id);

      try {
        const track = await this.fetchTrackData(song);
        return { fromBuffer: false, track, skippedDuringFetch: Array.from(attemptedIds).slice(0, -1) };
      } catch (err) {
        lastErr = err;
        console.warn(`Attempt ${attempt + 1} failed for "${song.title}":`, err?.message || err);
      }
    }

    throw lastErr || new Error('Could not load a playable preview. Please try Skip / Bad Link.');
  }

  /**
   * Prepare preview URL on <audio> element without calling play().
   * Playback MUST only start synchronously from a user tap.
   */
  loadPreview(previewUrl) {
    this.stop();
    this.currentPreviewUrl = previewUrl || null;
    this.isReady = Boolean(previewUrl);
    if (this.audio && previewUrl) {
      this.audio.src = previewUrl;
      this.audio.load();
    }
    this._emitTime(CLIP_DURATION);
    this._emitState();
  }

  /**
   * Unlock Web Audio API context synchronously inside a user tap handler
   * so the Lock-In time's-up chime can play cleanly on iOS Safari / Android Chrome.
   */
  unlockChimeContext() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!this.chimeCtx) {
        this.chimeCtx = new AudioCtx();
      }
      if (this.chimeCtx.state === 'suspended') {
        this.chimeCtx.resume().catch(() => {});
      }
    } catch {
      // ignore unsupported Web Audio environments
    }
  }

  /**
   * Play a crisp two-tone game-show bell when the Lock-In timer expires.
   */
  playChime() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!this.chimeCtx) {
        this.chimeCtx = new AudioCtx();
      }
      const ctx = this.chimeCtx;
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      const now = ctx.currentTime;
      const notes = [
        { freq: 880, start: 0, dur: 0.16, gain: 0.2 },
        { freq: 1174.66, start: 0.15, dur: 0.28, gain: 0.24 }
      ];
      for (const n of notes) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(n.freq, now + n.start);
        gain.gain.setValueAtTime(0.0001, now + n.start);
        gain.gain.exponentialRampToValueAtTime(n.gain, now + n.start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + n.start);
        osc.stop(now + n.start + n.dur + 0.02);
      }
    } catch {
      // fail silently if audio context unavailable
    }
  }

  /**
   * MUST be called synchronously inside a user tap/click handler for iOS Safari / Android Chrome.
   */
  play() {
    if (!this.audio || !this.currentPreviewUrl || !this.isReady) return null;
    this.unlockChimeContext();
    if (this.audio.currentTime >= CLIP_DURATION) {
      this.audio.currentTime = 0;
    }
    const promise = this.audio.play();
    if (promise && typeof promise.catch === 'function') {
      promise.catch((err) => {
        this.isPlaying = false;
        this._emitState();
        this.callbacks.onError?.('Tap Play again to start audio playback.');
        console.warn('Audio play blocked/failed:', err);
      });
    }
    return promise;
  }

  pause() {
    if (!this.audio) return;
    this.audio.pause();
  }

  /**
   * MUST be called synchronously inside a user tap/click handler.
   */
  replay() {
    if (!this.audio || !this.currentPreviewUrl || !this.isReady) return null;
    this.audio.currentTime = 0;
    this._emitTime(CLIP_DURATION);
    return this.play();
  }

  stop() {
    this._stopTimerLoop();
    this.isPlaying = false;
    if (this.audio) {
      try {
        this.audio.pause();
        this.audio.currentTime = 0;
      } catch {
        // ignore media reset errors when no source loaded
      }
    }
    this._emitTime(CLIP_DURATION);
    this._emitState();
  }

  resetSource() {
    this.stop();
    this.currentPreviewUrl = null;
    this.isReady = false;
    if (this.audio) {
      this.audio.removeAttribute('src');
      this.audio.load();
    }
    this._emitState();
  }
}
