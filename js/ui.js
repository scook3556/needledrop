import {
  DECADES,
  GENRES,
  JEOPARDY_CATEGORIES,
  DIFFICULTY_MODES,
  DIFFICULTY_TIER_LABELS,
  LOCK_IN_PRESETS,
  createEmptyTurn,
  addTeam,
  removeTeam,
  resetGameKeepSetup,
  saveState,
  clearSavedState,
  loadGlobalPlayedIds,
  clearGlobalPlayedIds
} from './state.js';
import {
  pickSongForBucket,
  getActiveBuckets,
  countAvailableSongs,
  initJeopardyBoard,
  getRemainingJeopardyTiles,
  markSongSkipped,
  applyRaceScore,
  applySweepScore,
  applyJeopardyScore,
  getMaxFinalWager,
  applyFinalJeopardyScores,
  getYearToleranceRange
} from './gameLogic.js';

const MODE_LABELS = {
  race: 'Race Mode',
  jeopardy: 'Music Jeopardy',
  sweep: 'Decade Sweep'
};

const ARTWORK_FALLBACK =
  "data:image/svg+xml;charset=utf-8," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240">
      <rect width="240" height="240" fill="#181b2a"/>
      <circle cx="120" cy="120" r="82" fill="#0d0f18" stroke="#7c5cff" stroke-width="6"/>
      <circle cx="120" cy="120" r="28" fill="#00e5ff"/>
      <circle cx="120" cy="120" r="7" fill="#0a0b10"/>
    </svg>`
  );

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTimer(seconds) {
  const s = Math.max(0, Math.ceil(seconds));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

export class TriviaUI {
  constructor({ state, allSongs, audioEngine, globalPlayedIds = null }) {
    this.state = state;
    this.allSongs = allSongs;
    this.audio = audioEngine;
    this.globalPlayedIds = Array.isArray(globalPlayedIds) ? globalPlayedIds : loadGlobalPlayedIds();

    this.root = document.getElementById('screen-root');
    this.header = document.getElementById('top-header');
    this.headerModeBadge = document.getElementById('header-mode-badge');
    this.drawer = document.getElementById('scoreboard-drawer');
    this.drawerBackdrop = document.getElementById('scoreboard-backdrop');
    this.drawerBody = document.getElementById('drawer-body');
    this.drawerSubtitle = document.getElementById('drawer-subtitle');
    this.modalBackdrop = document.getElementById('modal-backdrop');
    this.modalTitle = document.getElementById('modal-title');
    this.modalMessage = document.getElementById('modal-message');
    this.modalConfirmBtn = document.getElementById('modal-confirm');
    this.modalCancelBtn = document.getElementById('modal-cancel');
    this.toastContainer = document.getElementById('toast-container');

    this.modalCallback = null;
    // Live in-memory active track (previewUrl/artworkUrl not needed in localStorage)
    this.currentTrack = null;
    this.isFetchingTrack = false;
    this.fetchError = null;
    this.playLoadToken = 0;

    // Two-phase turn timer state (30s clip + adjustable lock-in countdown)
    this.turnPhase = 'clip'; // 'clip' | 'lockin' | 'expired'
    this.lockInRemaining = 30;
    this.lockInRunning = false;
    this.lockInRafId = null;
    this.lockInLastTs = 0;

    this._bindGlobalControls();
    this._bindAudioCallbacks();
  }

  _bindGlobalControls() {
    document.getElementById('btn-header-home')?.addEventListener('click', () => {
      this.openConfirmModal({
        title: 'Return to Home?',
        message: 'Your current game is saved automatically. You can resume anytime from the Home screen.',
        confirmText: 'Go Home',
        confirmClass: 'btn-primary',
        onConfirm: () => {
          this.stopLockInTimer();
          this.audio.stop();
          this.state.screen = 'home';
          this.persistAndRender();
        }
      });
    });

    document.getElementById('btn-scoreboard')?.addEventListener('click', () => this.openDrawer());
    document.getElementById('btn-close-drawer')?.addEventListener('click', () => this.closeDrawer());
    this.drawerBackdrop?.addEventListener('click', () => this.closeDrawer());

    const promptReset = () => {
      this.closeDrawer();
      this.openConfirmModal({
        title: 'Reset / New Game?',
        message: 'This will clear all current scores, board progress, and played song history.',
        confirmText: 'Reset Game',
        confirmClass: 'btn-danger',
        onConfirm: () => this.resetToHome()
      });
    };

    document.getElementById('btn-reset-header')?.addEventListener('click', promptReset);
    document.getElementById('btn-drawer-reset')?.addEventListener('click', promptReset);

    this.modalCancelBtn?.addEventListener('click', () => this.closeModal());
    this.modalBackdrop?.addEventListener('click', (e) => {
      if (e.target === this.modalBackdrop) this.closeModal();
    });
    this.modalConfirmBtn?.addEventListener('click', () => {
      const cb = this.modalCallback;
      this.closeModal();
      cb?.();
    });
  }

  _bindAudioCallbacks() {
    this.audio.callbacks = {
      onBufferChange: () => {
        if (this.state.screen === 'sweep-pick') {
          this._updateSweepBufferDots();
        }
      },
      onTimeUpdate: ({ remaining, progress, isPlaying }) => {
        if (this.turnPhase !== 'clip') return;
        const timerEl = document.getElementById('play-timer');
        const clipFill = document.getElementById('play-countdown-fill');
        const lockFill = document.getElementById('lockin-countdown-fill');
        if (timerEl) timerEl.textContent = formatTimer(remaining);
        if (clipFill) clipFill.style.width = `${(progress * 100).toFixed(2)}%`;
        if (lockFill) lockFill.style.width = '0%';

        const discEl = document.getElementById('vinyl-disc');
        const eqEl = document.getElementById('eq-bars');
        if (discEl) discEl.classList.toggle('spinning', isPlaying);
        if (eqEl) eqEl.classList.toggle('active', isPlaying);
      },
      onClipEnded: () => {
        if (this.state.screen !== 'play') return;
        const lockSec = this._getLockInSeconds();
        if (lockSec > 0) {
          this.startLockInPhase(lockSec);
        } else {
          this.turnPhase = 'expired';
          this.lockInRunning = false;
          this.lockInRemaining = 0;
          this.audio.playChime();
          this.render();
        }
      },
      onStateChange: ({ isPlaying, isReady }) => {
        if (this.turnPhase !== 'clip') return;
        const playBtn = document.getElementById('btn-play-pause');
        const replayBtn = document.getElementById('btn-replay-clip');
        const statusPill = document.getElementById('play-status-pill');

        if (playBtn && !this.isFetchingTrack) {
          playBtn.disabled = !isReady;
          playBtn.innerHTML = isPlaying
            ? '<span>❚❚ PAUSE CLIP</span>'
            : '<span>▶ PLAY 30s CLIP</span>';
        }
        if (replayBtn && !this.isFetchingTrack) {
          replayBtn.disabled = !isReady;
        }
        if (statusPill && !this.isFetchingTrack && !this.fetchError) {
          const lockSec = this._getLockInSeconds();
          const phaseTag = lockSec > 0 ? 'Clip 1/2 • ' : '';
          if (isPlaying) {
            statusPill.className = 'mystery-status-pill playing';
            statusPill.textContent = `${phaseTag}Now Playing`;
          } else if (isReady) {
            statusPill.className = 'mystery-status-pill ready';
            statusPill.textContent = `${phaseTag}Tap Play`;
          }
        }
      },
      onError: (msg) => {
        this.showToast(msg, 'error');
      }
    };
  }

  persistAndRender() {
    saveState(this.state);
    this.render();
  }

  showToast(message, type = 'info') {
    if (!this.toastContainer) return;
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    this.toastContainer.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.2s ease';
      setTimeout(() => el.remove(), 220);
    }, 2800);
  }

  openConfirmModal({ title, message, confirmText = 'Confirm', confirmClass = 'btn-danger', onConfirm }) {
    this.modalTitle.textContent = title;
    this.modalMessage.textContent = message;
    this.modalConfirmBtn.textContent = confirmText;
    this.modalConfirmBtn.className = `btn ${confirmClass}`;
    this.modalCallback = onConfirm;
    this.modalBackdrop.classList.remove('hidden');
  }

  closeModal() {
    this.modalBackdrop.classList.add('hidden');
    this.modalCallback = null;
  }

  openDrawer() {
    this.renderDrawer();
    this.drawer.classList.remove('hidden');
    this.drawerBackdrop.classList.remove('hidden');
  }

  closeDrawer() {
    this.drawer.classList.add('hidden');
    this.drawerBackdrop.classList.add('hidden');
  }

  _getLockInSeconds() {
    const val = this.state.settings.lockInSeconds;
    return typeof val === 'number' && Number.isFinite(val) ? Math.max(0, Math.min(90, Math.round(val))) : 30;
  }

  stopLockInTimer() {
    if (this.lockInRafId !== null) {
      cancelAnimationFrame(this.lockInRafId);
      this.lockInRafId = null;
    }
    this.lockInRunning = false;
  }

  resetTurnTimer() {
    this.stopLockInTimer();
    this.turnPhase = 'clip';
    this.lockInRemaining = this._getLockInSeconds();
  }

  startLockInPhase(seconds = null) {
    const total = seconds !== null ? seconds : this._getLockInSeconds();
    this.stopLockInTimer();
    if (total <= 0) {
      this.turnPhase = 'expired';
      this.lockInRemaining = 0;
      this.audio.playChime();
      this.render();
      return;
    }
    this.turnPhase = 'lockin';
    this.lockInRemaining = total;
    this.lockInRunning = true;
    this.lockInLastTs = performance.now();
    this.render();
    this._tickLockIn();
  }

  resumeLockIn() {
    if (this.turnPhase !== 'lockin' || this.lockInRemaining <= 0) return;
    this.lockInRunning = true;
    this.lockInLastTs = performance.now();
    this.render();
    this._tickLockIn();
  }

  pauseLockIn() {
    this.stopLockInTimer();
    this.render();
  }

  _tickLockIn() {
    if (!this.lockInRunning || this.turnPhase !== 'lockin' || this.state.screen !== 'play') {
      this.stopLockInTimer();
      return;
    }
    const now = performance.now();
    const dt = Math.max(0, (now - this.lockInLastTs) / 1000);
    this.lockInLastTs = now;
    this.lockInRemaining = Math.max(0, this.lockInRemaining - dt);

    const total = Math.max(1, this._getLockInSeconds());
    const progress = Math.min(1, Math.max(0, 1 - this.lockInRemaining / total));
    const urgent = this.lockInRemaining <= 5;

    const timerEl = document.getElementById('play-timer');
    const lockFill = document.getElementById('lockin-countdown-fill');
    const clipFill = document.getElementById('play-countdown-fill');
    const mysteryCard = document.getElementById('mystery-card');
    if (timerEl) {
      timerEl.textContent = formatTimer(this.lockInRemaining);
      timerEl.classList.toggle('urgent', urgent);
    }
    if (clipFill) clipFill.style.width = '100%';
    if (lockFill) {
      lockFill.style.width = `${(progress * 100).toFixed(2)}%`;
      lockFill.classList.toggle('urgent', urgent);
    }
    if (mysteryCard) {
      mysteryCard.classList.toggle('urgent', urgent);
    }

    if (this.lockInRemaining <= 0) {
      this.stopLockInTimer();
      this.turnPhase = 'expired';
      this.audio.playChime();
      this.render();
      return;
    }

    this.lockInRafId = requestAnimationFrame(() => this._tickLockIn());
  }

  resetToHome() {
    this.stopLockInTimer();
    this.audio.resetSource();
    this.audio.clearBuffers();
    this.currentTrack = null;
    this.isFetchingTrack = false;
    this.fetchError = null;
    clearSavedState();
    resetGameKeepSetup(this.state);
    this.state.mode = null;
    this.state.screen = 'home';
    this.persistAndRender();
    this.showToast('Started fresh!', 'success');
  }

  getActiveTeam() {
    return this.state.teams[this.state.activeTeamIndex] || this.state.teams[0];
  }

  getSongById(songId) {
    return this.allSongs.find((s) => s.id === songId) || null;
  }

  _getModeLabel() {
    if (this.state.mode === 'sweep') {
      return this.state.settings.sweepBy === 'genres' ? 'Genre Sweep' : 'Decade Sweep';
    }
    return MODE_LABELS[this.state.mode] || 'Music Trivia';
  }

  _updateSweepBufferDots() {
    const dots = this.root.querySelectorAll('[data-bucket-dot]');
    dots.forEach((dot) => {
      const key = dot.getAttribute('data-bucket-dot');
      dot.classList.toggle('ready', this.audio.hasBuffered(key));
    });
  }

  /**
   * Kick off smart sequential 1-song-per-bucket prefetch (max 7 calls).
   */
  startPrefetching() {
    const buckets = getActiveBuckets(this.state).slice(0, 7);
    const specs = buckets.map((bucketKey) => ({
      bucketKey,
      pickSongFn: (excludeIds) =>
        pickSongForBucket(this.allSongs, this.state, bucketKey, {
          category: this.state.mode === 'jeopardy' ? bucketKey : null,
          extraExcludeIds: excludeIds,
          globalPlayedIds: this.globalPlayedIds,
          onBucketRecycled: (label) => this.showToast(`Deck recycled for ${label}`)
        })
    }));
    this.audio.prefetchBuckets(specs);
  }

  /**
   * Load the song for the current turn (from buffer or on-demand) without ever auto-playing.
   */
  async loadTurnTrack({ bucketKey = null, category = null, difficulty = null, isFinalRound = false, existingSongId = null } = {}) {
    const token = ++this.playLoadToken;
    this.isFetchingTrack = true;
    this.fetchError = null;
    this.currentTrack = null;
    this.resetTurnTimer();
    this.audio.resetSource();

    this.state.currentTurn = {
      ...createEmptyTurn(),
      ...this.state.currentTurn,
      bucketKey,
      category,
      difficulty,
      isFinalRound,
      revealed: false,
      scoringDraft: createEmptyTurn().scoringDraft
    };
    this.state.screen = 'play';
    this.persistAndRender();

    try {
      let result;
      if (existingSongId) {
        const song = this.getSongById(existingSongId);
        if (!song) throw new Error('Saved song not found.');
        const track = await this.audio.fetchTrackData(song);
        result = { fromBuffer: false, track };
      } else {
        result = await this.audio.getTrackForTurn(
          isFinalRound ? null : bucketKey,
          (excludeIds) =>
            pickSongForBucket(this.allSongs, this.state, bucketKey, {
              category: isFinalRound ? null : category,
              difficulty: isFinalRound ? null : difficulty,
              extraExcludeIds: excludeIds,
              globalPlayedIds: this.globalPlayedIds,
              onBucketRecycled: (label) => this.showToast(`Deck recycled for ${label}`)
            }),
          { preferredDifficulty: difficulty }
        );
      }

      if (token !== this.playLoadToken) return;

      if (Array.isArray(result.skippedDuringFetch)) {
        result.skippedDuringFetch.forEach((id) => markSongSkipped(this.state, id));
      }

      this.currentTrack = result.track;
      this.state.currentTurn.songId = result.track.song.id;
      this.state.currentTurn.songDifficulty = result.track.song.difficulty || null;
      if (this.state.mode === 'race' && !this.state.currentTurn.bucketKey) {
        this.state.currentTurn.bucketKey = result.track.song.decade;
      }

      this.isFetchingTrack = false;
      this.audio.loadPreview(result.track.previewUrl);
      saveState(this.state);
      this.render();
    } catch (err) {
      if (token !== this.playLoadToken) return;
      this.isFetchingTrack = false;
      this.fetchError = err?.message || 'Unable to load preview URL from iTunes.';
      this.render();
      this.showToast(this.fetchError, 'error');
    }
  }

  /**
   * Skip / Bad Link handler: blacklists current song ID and swaps in a replacement.
   */
  skipCurrentSong() {
    const currentId = this.state.currentTurn.songId || this.currentTrack?.song?.id;
    if (currentId) {
      markSongSkipped(this.state, currentId);
    }
    saveState(this.state);
    this.showToast('Swapping in a fresh song…');
    this.loadTurnTrack({
      bucketKey: this.state.currentTurn.bucketKey,
      category: this.state.currentTurn.category,
      difficulty: this.state.currentTurn.difficulty,
      isFinalRound: this.state.currentTurn.isFinalRound
    });
  }

  /**
   * Redo handler on Reveal screens: skips an unfair/suspect track (no points scored,
   * tile NOT marked completed, same team stays up) and loads a fresh replacement.
   */
  redoCurrentTurn() {
    this.stopLockInTimer();
    this.audio.stop();
    const turn = this.state.currentTurn;
    const currentId = turn.songId || this.currentTrack?.song?.id;
    if (currentId) {
      markSongSkipped(this.state, currentId);
    }
    turn.songId = null;
    turn.songDifficulty = null;
    turn.revealed = false;
    turn.scoringDraft = createEmptyTurn().scoringDraft;

    if (turn.isFinalRound && this.state.finalRound) {
      const nextResults = {};
      for (const t of this.state.teams) {
        nextResults[t.id] = null;
      }
      this.state.finalRound.results = nextResults;
    }

    saveState(this.state);
    this.showToast('Track skipped — loading a replacement…');
    this.loadTurnTrack({
      bucketKey: turn.bucketKey,
      category: turn.category,
      difficulty: turn.difficulty,
      isFinalRound: turn.isFinalRound
    });
  }

  /**
   * Trigger silent single-bucket background refill after a song is revealed/scored.
   */
  refillConsumedBucket(bucketKey, category = null) {
    if (!bucketKey) return;
    if (this.state.mode === 'sweep') {
      const target = this.state.settings.sweepTarget;
      const anyNeeds = this.state.teams.some((t) => (t.buckets[bucketKey] || 0) < target);
      if (!anyNeeds) return;
    }
    this.audio.refillBucket(bucketKey, (excludeIds) =>
      pickSongForBucket(this.allSongs, this.state, bucketKey, {
        category: this.state.mode === 'jeopardy' ? category || bucketKey : null,
        extraExcludeIds: excludeIds,
        globalPlayedIds: this.globalPlayedIds,
        onBucketRecycled: (label) => this.showToast(`Deck recycled for ${label}`)
      })
    );
  }

  /**
   * Ensure preview track data is ready if host reloaded directly on Reveal screen.
   */
  async hydrateRevealTrackIfNeeded() {
    const songId = this.state.currentTurn.songId;
    if (!songId) return;
    if (this.currentTrack && this.currentTrack.song.id === songId) return;
    const song = this.getSongById(songId);
    if (!song) return;
    try {
      const track = await this.audio.fetchTrackData(song);
      this.currentTrack = track;
      this.audio.loadPreview(track.previewUrl);
      if (this.state.screen === 'reveal' || this.state.screen === 'final-reveal') {
        this.render();
      }
    } catch {
      // Keep reveal screen functional using verified local metadata
    }
  }

  render() {
    const showHeader = this.state.screen !== 'home' && this.state.screen !== 'setup';
    this.header.classList.toggle('hidden', !showHeader);
    if (showHeader) {
      this.headerModeBadge.textContent = this._getModeLabel();
    }

    switch (this.state.screen) {
      case 'home':
        this._renderHome();
        break;
      case 'setup':
        this._renderSetup();
        break;
      case 'sweep-pick':
        this._renderSweepPick();
        break;
      case 'jeopardy-board':
        this._renderJeopardyBoard();
        break;
      case 'play':
        this._renderPlay();
        break;
      case 'reveal':
        this._renderReveal();
        break;
      case 'final-wager':
        this._renderFinalWager();
        break;
      case 'final-reveal':
        this._renderFinalReveal();
        break;
      case 'victory':
        this._renderVictory();
        break;
      default:
        this.state.screen = 'home';
        this._renderHome();
    }
  }

  promptResetPlayedHistory() {
    const playedCount = this.globalPlayedIds.length;
    const totalCount = this.allSongs.length;
    this.openConfirmModal({
      title: 'Reset Played History?',
      message: playedCount > 0
        ? `This puts all ${playedCount.toLocaleString()} played songs back into the ${totalCount.toLocaleString()}-song deck.`
        : 'Your played history is already empty — all songs are fresh!',
      confirmText: playedCount > 0 ? 'Reshuffle Deck' : 'OK',
      confirmClass: playedCount > 0 ? 'btn-danger' : 'btn-primary',
      onConfirm: () => {
        if (playedCount === 0) return;
        clearGlobalPlayedIds();
        this.globalPlayedIds.splice(0, this.globalPlayedIds.length);
        this.audio.clearBuffers();
        this.render();
        this.showToast('Played history reset — full deck reshuffled!', 'success');
      }
    });
  }

  _renderHistoryCardHtml() {
    const playedCount = this.globalPlayedIds.length;
    const totalCount = this.allSongs.length;
    const pct = totalCount > 0 ? Math.min(100, Math.round((playedCount / totalCount) * 100)) : 0;
    return `
      <div class="history-card">
        <div class="history-meta">
          <span>Deck Rotation</span>
          <strong>${playedCount.toLocaleString()} / ${totalCount.toLocaleString()} played (${pct}%)</strong>
        </div>
        <div class="progress-track" style="height:6px;">
          <div class="progress-fill" style="width:${pct}%;"></div>
        </div>
        <button id="btn-reset-history" class="btn btn-secondary btn-full history-reset-btn" type="button">
          ↺ Reset Played History (${playedCount.toLocaleString()} / ${totalCount.toLocaleString()} played)
        </button>
      </div>
    `;
  }

  _renderHome() {
    const hasResume = Boolean(this.state.gameActive && this.state.mode);
    const activeTeam = this.getActiveTeam();

    this.root.innerHTML = `
      <section class="screen">
        <div class="hero">
          <img src="icons/icon.svg" alt="NeedleDrop Logo" class="hero-logo" />
          <h1 class="hero-title">NeedleDrop</h1>
          <p class="hero-subtitle">Single-phone music trivia host • 30s iTunes previews</p>
        </div>

        ${hasResume ? `
          <div class="resume-card">
            <div class="resume-meta">
              <div>
                <p class="resume-title">Resume ${escapeHtml(this._getModeLabel())}</p>
                <p class="resume-sub">${this.state.teams.length} teams • Next up: ${escapeHtml(activeTeam?.name || 'Team 1')} • ${this.state.playedSongIds.length} songs played</p>
              </div>
            </div>
            <div class="resume-actions">
              <button id="btn-resume-game" class="btn btn-accent" type="button">Resume Game</button>
              <button id="btn-discard-game" class="btn btn-secondary" type="button">Discard</button>
            </div>
          </div>
        ` : ''}

        <div class="mode-grid">
          <button class="mode-card" data-select-mode="race" type="button">
            <div class="mode-icon race">🏁</div>
            <div class="mode-info">
              <h3>Race Mode</h3>
              <p>Random hits from active decades &amp; genres. First team to reach the target score takes the crown.</p>
              <span class="mode-tag">Fast Party Mode</span>
            </div>
          </button>

          <button class="mode-card" data-select-mode="jeopardy" type="button">
            <div class="mode-icon jeopardy">🎛️</div>
            <div class="mode-info">
              <h3>Music Jeopardy</h3>
              <p>4×5 board (100–500 pts) with themed categories, deeper cuts at higher values, Steal &amp; Final Round.</p>
              <span class="mode-tag">Classic Quiz Show</span>
            </div>
          </button>

          <button class="mode-card" data-select-mode="sweep" type="button">
            <div class="mode-icon sweep">📀</div>
            <div class="mode-info">
              <h3>Decade / Category Sweep</h3>
              <p>Teams call out their pick and earn target points (3–15) in every active decade or genre to win.</p>
              <span class="mode-tag">Strategic Trivia</span>
            </div>
          </button>
        </div>

        ${this._renderHistoryCardHtml()}
      </section>
    `;

    document.getElementById('btn-reset-history')?.addEventListener('click', () => {
      this.promptResetPlayedHistory();
    });

    this.root.querySelectorAll('[data-select-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-select-mode');
        this.state.mode = mode;
        this.state.screen = 'setup';
        this.persistAndRender();
      });
    });

    document.getElementById('btn-resume-game')?.addEventListener('click', () => {
      this.startPrefetching();
      if (this.state.mode === 'sweep') {
        this.state.screen = 'sweep-pick';
      } else if (this.state.mode === 'jeopardy') {
        if (this.state.finalRound.active) {
          this.state.screen = 'final-wager';
        } else {
          this.state.screen = 'jeopardy-board';
        }
      } else {
        this.loadTurnTrack({ bucketKey: null });
        return;
      }
      this.persistAndRender();
    });

    document.getElementById('btn-discard-game')?.addEventListener('click', () => {
      this.openConfirmModal({
        title: 'Discard Saved Game?',
        message: 'This clears the paused game progress so you can start fresh.',
        confirmText: 'Discard',
        confirmClass: 'btn-danger',
        onConfirm: () => this.resetToHome()
      });
    });
  }

  _renderSetup() {
    const { mode, settings, teams } = this.state;
    const matchCount = countAvailableSongs(this.allSongs, settings, mode);

    const canStart = (() => {
      if (teams.length < 2) return false;
      if (mode === 'jeopardy') return settings.jeopardyCategories.length === 4;
      if (settings.decades.length === 0 || settings.genres.length === 0) return false;
      return matchCount > 0;
    })();

    const warningText = (() => {
      if (mode === 'jeopardy' && settings.jeopardyCategories.length !== 4) {
        return `Select exactly 4 categories for the Jeopardy board (${settings.jeopardyCategories.length}/4 selected).`;
      }
      if (mode !== 'jeopardy' && (settings.decades.length === 0 || settings.genres.length === 0)) {
        return 'Keep at least 1 decade and 1 genre enabled.';
      }
      if (matchCount === 0) {
        return 'No songs match this filter combination. Enable more decades or genres.';
      }
      return '';
    })();

    this.root.innerHTML = `
      <section class="screen">
        <div class="page-title-row">
          <button id="btn-setup-back" class="icon-btn" type="button" aria-label="Back to modes">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>
          </button>
          <div>
            <h1 class="page-title">${escapeHtml(MODE_LABELS[mode] || 'Setup')}</h1>
            <p class="page-sub">${matchCount} matching tracks ready in starter library</p>
          </div>
        </div>

        <!-- Teams -->
        <div class="card">
          <div class="section-header">
            <h2 class="section-title">Teams (${teams.length}/6)</h2>
            <button id="btn-add-team" class="mini-replay-btn" type="button" ${teams.length >= 6 ? 'disabled' : ''}>+ Add Team</button>
          </div>
          <div class="team-list">
            ${teams.map((t) => `
              <div class="team-row">
                <span class="team-swatch" style="background:${t.color};"></span>
                <input class="team-input" type="text" maxlength="22" data-team-name="${escapeHtml(t.id)}" value="${escapeHtml(t.name)}" aria-label="Team name" />
                <button class="team-remove" type="button" data-remove-team="${escapeHtml(t.id)}" ${teams.length <= 2 ? 'disabled' : ''} aria-label="Remove team">✕</button>
              </div>
            `).join('')}
          </div>
        </div>

        <!-- Mode-specific Rules -->
        ${mode === 'race' ? `
          <div class="card">
            <div class="section-header">
              <h2 class="section-title">Target Winning Score</h2>
              <span class="section-meta">${settings.raceTarget} pts</span>
            </div>
            <div class="chip-grid" style="margin-bottom:10px;">
              ${[15, 20, 25, 30, 50].map((val) => `
                <button type="button" class="toggle-chip ${settings.raceTarget === val ? 'active' : ''}" data-race-preset="${val}">${val} pts</button>
              `).join('')}
            </div>
            <div class="stepper">
              <button type="button" class="stepper-btn" id="btn-race-minus">−</button>
              <span class="stepper-val">${settings.raceTarget}</span>
              <button type="button" class="stepper-btn" id="btn-race-plus">+</button>
            </div>
          </div>
        ` : ''}

        ${mode === 'sweep' ? `
          <div class="card">
            <div class="section-header">
              <h2 class="section-title">Sweep Buckets</h2>
            </div>
            <div class="segmented two-col" style="margin-bottom:14px;">
              <button type="button" class="seg-btn ${settings.sweepBy === 'decades' ? 'active' : ''}" data-sweep-by="decades">By Decade</button>
              <button type="button" class="seg-btn ${settings.sweepBy === 'genres' ? 'active' : ''}" data-sweep-by="genres">By Genre</button>
            </div>
            <div class="section-header">
              <h2 class="section-title">Points Per Bucket</h2>
              <span class="section-meta">3–15 pts</span>
            </div>
            <div class="stepper">
              <button type="button" class="stepper-btn" id="btn-sweep-minus" ${settings.sweepTarget <= 3 ? 'disabled' : ''}>−</button>
              <span class="stepper-val">${settings.sweepTarget}</span>
              <button type="button" class="stepper-btn" id="btn-sweep-plus" ${settings.sweepTarget >= 15 ? 'disabled' : ''}>+</button>
            </div>
          </div>
        ` : ''}

        ${mode === 'jeopardy' ? `
          <div class="card">
            <div class="section-header">
              <h2 class="section-title">Choose 4 Categories (${settings.jeopardyCategories.length}/4)</h2>
              <button id="btn-rand-cats" class="mini-replay-btn" type="button">Randomize 4</button>
            </div>
            <div class="chip-grid">
              ${JEOPARDY_CATEGORIES.map((cat) => {
                const active = settings.jeopardyCategories.includes(cat);
                return `<button type="button" class="toggle-chip gold ${active ? 'active' : ''}" data-jeop-cat="${escapeHtml(cat)}">${escapeHtml(cat)}</button>`;
              }).join('')}
            </div>
            <div class="switch-row">
              <div>
                <div class="switch-label">Final Round</div>
                <div class="switch-hint">Wager showdown after the board finishes</div>
              </div>
              <button id="btn-toggle-final" type="button" class="switch-toggle ${settings.jeopardyFinalRound ? 'on' : ''}" aria-pressed="${settings.jeopardyFinalRound}" aria-label="Toggle Final Round"></button>
            </div>
          </div>
        ` : ''}

        <!-- Difficulty Setting (Race & Sweep; Jeopardy maps 100–500 to levels 1–5) -->
        ${mode === 'race' || mode === 'sweep' ? `
          <div class="card">
            <div class="section-header">
              <h2 class="section-title">Difficulty</h2>
              <span class="section-meta">${escapeHtml((DIFFICULTY_MODES.find((m) => m.id === (settings.difficultyMode || 'normal')) || DIFFICULTY_MODES[1]).short)}</span>
            </div>
            <div class="difficulty-grid">
              ${DIFFICULTY_MODES.map((dm) => {
                const active = (settings.difficultyMode || 'normal') === dm.id;
                return `
                  <button type="button" class="diff-option ${active ? 'active' : ''}" data-difficulty-mode="${dm.id}">
                    <span class="diff-option-label">${escapeHtml(dm.label)}</span>
                    <span class="diff-option-sub">${escapeHtml(dm.short)}</span>
                  </button>
                `;
              }).join('')}
            </div>
          </div>
        ` : ''}

        <!-- Decades & Genres -->
        <div class="card">
          <div class="section-header">
            <h2 class="section-title">Active Decades</h2>
            <span class="section-meta">${mode === 'jeopardy' ? 'Final Round Pool' : `${settings.decades.length}/7 on`}</span>
          </div>
          <div class="chip-grid" style="margin-bottom:16px;">
            ${DECADES.map((d) => `
              <button type="button" class="toggle-chip ${settings.decades.includes(d) ? 'active' : ''}" data-toggle-decade="${d}">${d}</button>
            `).join('')}
          </div>

          <div class="section-header">
            <h2 class="section-title">Active Genres</h2>
            <span class="section-meta">${settings.genres.length}/6 on</span>
          </div>
          <div class="chip-grid">
            ${GENRES.map((g) => `
              <button type="button" class="toggle-chip accent ${settings.genres.includes(g) ? 'active' : ''}" data-toggle-genre="${escapeHtml(g)}">${escapeHtml(g)}</button>
            `).join('')}
          </div>
        </div>

        <!-- Answer Lock-In Timer (All Modes) -->
        <div class="card">
          <div class="section-header">
            <h2 class="section-title">Answer Lock-In Timer</h2>
            <span class="section-meta">${settings.lockInSeconds > 0 ? `Total Turn: ${30 + settings.lockInSeconds}s` : '30s Clip Only'}</span>
          </div>
          <div class="chip-grid" style="margin-bottom:10px;">
            ${LOCK_IN_PRESETS.map((sec) => `
              <button type="button" class="toggle-chip accent ${settings.lockInSeconds === sec ? 'active' : ''}" data-lockin-preset="${sec}">
                ${sec === 0 ? 'Off' : `${sec}s`}
              </button>
            `).join('')}
          </div>
          <div class="stepper">
            <button type="button" class="stepper-btn" id="btn-lockin-minus" ${settings.lockInSeconds <= 0 ? 'disabled' : ''}>−</button>
            <span class="stepper-val">${settings.lockInSeconds === 0 ? 'Off' : `${settings.lockInSeconds}s`}</span>
            <button type="button" class="stepper-btn" id="btn-lockin-plus" ${settings.lockInSeconds >= 90 ? 'disabled' : ''}>+</button>
          </div>
        </div>

        <!-- Year Tolerance -->
        <div class="card">
          <div class="section-header">
            <h2 class="section-title">Year Tolerance House Rule</h2>
            <span class="section-meta">Shown on Reveal</span>
          </div>
          <div class="segmented">
            ${[0, 1, 2].map((tol) => `
              <button type="button" class="seg-btn ${settings.yearTolerance === tol ? 'active' : ''}" data-year-tol="${tol}">
                ${tol === 0 ? 'Exact' : `±${tol} Year${tol > 1 ? 's' : ''}`}
              </button>
            `).join('')}
          </div>
        </div>

        ${warningText ? `<div class="helper-warning">${escapeHtml(warningText)}</div>` : ''}

        ${this._renderHistoryCardHtml()}

        <div class="sticky-footer">
          <button id="btn-start-game" class="btn btn-primary btn-lg btn-full" type="button" ${canStart ? '' : 'disabled'}>
            Start ${escapeHtml(MODE_LABELS[mode] || 'Game')}
          </button>
        </div>
      </section>
    `;

    document.getElementById('btn-setup-back')?.addEventListener('click', () => {
      this.state.screen = 'home';
      this.persistAndRender();
    });

    document.getElementById('btn-reset-history')?.addEventListener('click', () => {
      this.promptResetPlayedHistory();
    });

    document.getElementById('btn-add-team')?.addEventListener('click', () => {
      addTeam(this.state);
      this.persistAndRender();
    });

    this.root.querySelectorAll('[data-remove-team]').forEach((btn) => {
      btn.addEventListener('click', () => {
        removeTeam(this.state, btn.getAttribute('data-remove-team'));
        this.persistAndRender();
      });
    });

    this.root.querySelectorAll('[data-team-name]').forEach((input) => {
      input.addEventListener('input', () => {
        const id = input.getAttribute('data-team-name');
        const team = this.state.teams.find((t) => t.id === id);
        if (team) {
          team.name = input.value;
          saveState(this.state);
        }
      });
      input.addEventListener('blur', () => {
        const id = input.getAttribute('data-team-name');
        const team = this.state.teams.find((t) => t.id === id);
        if (team && !team.name.trim()) {
          team.name = `Team ${this.state.teams.indexOf(team) + 1}`;
          input.value = team.name;
          saveState(this.state);
        }
      });
    });

    this.root.querySelectorAll('[data-race-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.state.settings.raceTarget = Number(btn.getAttribute('data-race-preset'));
        this.persistAndRender();
      });
    });
    document.getElementById('btn-race-minus')?.addEventListener('click', () => {
      this.state.settings.raceTarget = Math.max(5, this.state.settings.raceTarget - 1);
      this.persistAndRender();
    });
    document.getElementById('btn-race-plus')?.addEventListener('click', () => {
      this.state.settings.raceTarget = Math.min(100, this.state.settings.raceTarget + 1);
      this.persistAndRender();
    });

    this.root.querySelectorAll('[data-sweep-by]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.state.settings.sweepBy = btn.getAttribute('data-sweep-by');
        this.persistAndRender();
      });
    });
    document.getElementById('btn-sweep-minus')?.addEventListener('click', () => {
      this.state.settings.sweepTarget = Math.max(3, this.state.settings.sweepTarget - 1);
      this.persistAndRender();
    });
    document.getElementById('btn-sweep-plus')?.addEventListener('click', () => {
      this.state.settings.sweepTarget = Math.min(15, this.state.settings.sweepTarget + 1);
      this.persistAndRender();
    });

    this.root.querySelectorAll('[data-jeop-cat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cat = btn.getAttribute('data-jeop-cat');
        const list = this.state.settings.jeopardyCategories;
        if (list.includes(cat)) {
          this.state.settings.jeopardyCategories = list.filter((c) => c !== cat);
        } else if (list.length < 4) {
          this.state.settings.jeopardyCategories = [...list, cat];
        } else {
          this.showToast('Max 4 categories. Tap one to deselect first.');
        }
        this.persistAndRender();
      });
    });

    document.getElementById('btn-rand-cats')?.addEventListener('click', () => {
      const shuffled = [...JEOPARDY_CATEGORIES].sort(() => Math.random() - 0.5);
      this.state.settings.jeopardyCategories = shuffled.slice(0, 4);
      this.persistAndRender();
    });

    document.getElementById('btn-toggle-final')?.addEventListener('click', () => {
      this.state.settings.jeopardyFinalRound = !this.state.settings.jeopardyFinalRound;
      this.persistAndRender();
    });

    this.root.querySelectorAll('[data-difficulty-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.state.settings.difficultyMode = btn.getAttribute('data-difficulty-mode');
        this.persistAndRender();
      });
    });

    this.root.querySelectorAll('[data-toggle-decade]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const d = btn.getAttribute('data-toggle-decade');
        const list = this.state.settings.decades;
        this.state.settings.decades = list.includes(d)
          ? list.filter((x) => x !== d)
          : DECADES.filter((x) => x === d || list.includes(x));
        this.persistAndRender();
      });
    });

    this.root.querySelectorAll('[data-toggle-genre]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const g = btn.getAttribute('data-toggle-genre');
        const list = this.state.settings.genres;
        this.state.settings.genres = list.includes(g)
          ? list.filter((x) => x !== g)
          : GENRES.filter((x) => x === g || list.includes(x));
        this.persistAndRender();
      });
    });

    this.root.querySelectorAll('[data-lockin-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.state.settings.lockInSeconds = Number(btn.getAttribute('data-lockin-preset'));
        this.persistAndRender();
      });
    });
    document.getElementById('btn-lockin-minus')?.addEventListener('click', () => {
      this.state.settings.lockInSeconds = Math.max(0, this._getLockInSeconds() - 5);
      this.persistAndRender();
    });
    document.getElementById('btn-lockin-plus')?.addEventListener('click', () => {
      this.state.settings.lockInSeconds = Math.min(90, this._getLockInSeconds() + 5);
      this.persistAndRender();
    });

    this.root.querySelectorAll('[data-year-tol]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.state.settings.yearTolerance = Number(btn.getAttribute('data-year-tol'));
        this.persistAndRender();
      });
    });

    document.getElementById('btn-start-game')?.addEventListener('click', () => {
      this.startNewGame();
    });
  }

  startNewGame() {
    this.audio.clearBuffers();
    resetGameKeepSetup(this.state);
    this.state.teams = this.state.teams.map((t, idx) => ({
      ...t,
      name: (t.name || '').trim() || `Team ${idx + 1}`
    }));
    this.state.gameActive = true;

    if (this.state.mode === 'jeopardy') {
      this.state.jeopardyBoard = initJeopardyBoard(this.state.settings.jeopardyCategories);
      this.state.screen = 'jeopardy-board';
      this.persistAndRender();
      this.startPrefetching();
    } else if (this.state.mode === 'sweep') {
      this.state.screen = 'sweep-pick';
      this.persistAndRender();
      this.startPrefetching();
    } else {
      this.startPrefetching();
      const firstBucket = this.state.settings.decades[Math.floor(Math.random() * this.state.settings.decades.length)] || null;
      this.loadTurnTrack({ bucketKey: firstBucket });
    }
  }

  _renderTurnBanner(pillText, compact = false) {
    const team = this.getActiveTeam();
    if (compact) {
      return `
        <div class="turn-banner compact">
          <div class="turn-team">
            <span class="turn-dot" style="background:${team.color}; color:${team.color};"></span>
            <div class="turn-name">${escapeHtml(team.name)}</div>
          </div>
          <span class="turn-pill">${escapeHtml(pillText)}</span>
        </div>
      `;
    }
    return `
      <div class="turn-banner">
        <div class="turn-team">
          <span class="turn-dot" style="background:${team.color}; color:${team.color};"></span>
          <div style="min-width:0;">
            <div class="turn-label">Active Team</div>
            <div class="turn-name">${escapeHtml(team.name)}</div>
          </div>
        </div>
        <span class="turn-pill">${escapeHtml(pillText)}</span>
      </div>
    `;
  }

  _renderSweepPick() {
    const team = this.getActiveTeam();
    const buckets = getActiveBuckets(this.state);
    const target = this.state.settings.sweepTarget;
    const completedCount = buckets.filter((b) => (team.buckets[b] || 0) >= target).length;

    this.root.innerHTML = `
      <section class="screen">
        ${this._renderTurnBanner(`${completedCount}/${buckets.length} Complete`)}

        <div style="text-align:center; padding: 2px 6px;">
          <h2 style="margin:0; font-size:1.25rem; font-weight:900;">Pick a ${this.state.settings.sweepBy === 'genres' ? 'Genre' : 'Decade'}</h2>
          <p class="page-sub">Ask ${escapeHtml(team.name)} which bucket they want to play</p>
        </div>

        <div class="bucket-grid">
          ${buckets.map((bucket) => {
            const val = team.buckets[bucket] || 0;
            const isDone = val >= target;
            const pct = Math.min(100, Math.round((val / target) * 100));
            const buffered = this.audio.hasBuffered(bucket);
            return `
              <button type="button" class="bucket-btn ${isDone ? 'complete' : ''}" data-pick-bucket="${escapeHtml(bucket)}" ${isDone ? 'disabled' : ''}>
                <div class="bucket-top">
                  <span class="bucket-name">${escapeHtml(bucket)}</span>
                  ${isDone
                    ? '<span style="color:#22c55e; font-weight:900;">✓</span>'
                    : `<span class="buffer-dot ${buffered ? 'ready' : ''}" data-bucket-dot="${escapeHtml(bucket)}" title="${buffered ? 'Buffered & ready' : 'Loads on tap'}"></span>`
                  }
                </div>
                <div>
                  <div class="bucket-score-text">${escapeHtml(bucket)}: ${val}/${target}</div>
                  <div class="progress-track" style="margin-top:6px;">
                    <div class="progress-fill ${isDone ? 'done' : ''}" style="width:${pct}%;"></div>
                  </div>
                </div>
              </button>
            `;
          }).join('')}
        </div>
      </section>
    `;

    this.root.querySelectorAll('[data-pick-bucket]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const bucketKey = btn.getAttribute('data-pick-bucket');
        this.loadTurnTrack({ bucketKey });
      });
    });
  }

  _renderJeopardyBoard() {
    const board = this.state.jeopardyBoard;
    const remaining = getRemainingJeopardyTiles(board);
    const total = board.length * 5;
    const teamById = new Map(this.state.teams.map((t) => [t.id, t]));

    this.root.innerHTML = `
      <section class="screen">
        ${this._renderTurnBanner(`${remaining}/${total} Left`)}

        <div class="jeopardy-board">
          ${board.map((col, cIdx) => `
            <div class="jeopardy-col">
              <div class="jeopardy-header">${escapeHtml(col.category)}</div>
              ${col.tiles.map((tile, rIdx) => {
                const winner = tile.winnerTeamId ? teamById.get(tile.winnerTeamId) : null;
                return `
                  <button
                    type="button"
                    class="jeopardy-tile ${tile.completed ? 'completed' : ''}"
                    data-jeop-tile="${cIdx}:${rIdx}"
                    ${tile.completed ? 'disabled' : ''}
                    aria-label="${escapeHtml(col.category)} for ${tile.value}"
                  >
                    ${tile.completed
                      ? (winner
                          ? `<span class="tile-winner-dot" style="background:${winner.color};"></span><span style="font-size:0.68rem;">${tile.value}</span>`
                          : '<span>—</span>')
                      : `<span>${tile.value}</span>`
                    }
                  </button>
                `;
              }).join('')}
            </div>
          `).join('')}
        </div>

        <div class="jeopardy-footer">
          <div class="tile-remaining-text">
            ${remaining === 0 ? 'All board tiles completed!' : `Tap any tile called out by ${escapeHtml(this.getActiveTeam().name)}`}
          </div>
          ${this.state.settings.jeopardyFinalRound ? `
            <button id="btn-start-final" type="button" class="btn ${remaining === 0 ? 'btn-gold btn-lg' : 'btn-secondary'} btn-full">
              ${remaining === 0 ? '★ Start Final Round' : 'Jump to Final Round'}
            </button>
          ` : `
            <button id="btn-finish-jeopardy" type="button" class="btn ${remaining === 0 ? 'btn-gold btn-lg' : 'btn-secondary'} btn-full">
              ${remaining === 0 ? 'See Final Standings' : 'End Game Early'}
            </button>
          `}
        </div>
      </section>
    `;

    this.root.querySelectorAll('[data-jeop-tile]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [cIdx, rIdx] = btn.getAttribute('data-jeop-tile').split(':').map(Number);
        const col = this.state.jeopardyBoard[cIdx];
        const tile = col?.tiles[rIdx];
        if (!tile || tile.completed) return;

        this.state.currentTurn = {
          ...createEmptyTurn(),
          bucketKey: col.category,
          category: col.category,
          tileCol: cIdx,
          tileRow: rIdx,
          tileValue: tile.value,
          difficulty: tile.difficulty
        };
        this.loadTurnTrack({
          bucketKey: col.category,
          category: col.category,
          difficulty: tile.difficulty
        });
      });
    });

    document.getElementById('btn-start-final')?.addEventListener('click', () => {
      const goFinal = () => {
        this.state.finalRound.active = true;
        this.state.finalRound.wagers = {};
        this.state.finalRound.results = {};
        for (const t of this.state.teams) {
          this.state.finalRound.wagers[t.id] = 0;
          this.state.finalRound.results[t.id] = null;
        }
        this.state.screen = 'final-wager';
        this.persistAndRender();
      };
      if (remaining > 0) {
        this.openConfirmModal({
          title: 'Start Final Round Early?',
          message: `There are still ${remaining} unplayed tiles left on the board.`,
          confirmText: 'Start Final Round',
          confirmClass: 'btn-gold',
          onConfirm: goFinal
        });
      } else {
        goFinal();
      }
    });

    document.getElementById('btn-finish-jeopardy')?.addEventListener('click', () => {
      const finish = () => {
        const maxScore = Math.max(...this.state.teams.map((t) => t.score));
        this.state.winnerTeamIds = this.state.teams.filter((t) => t.score === maxScore).map((t) => t.id);
        this.state.gameActive = false;
        this.state.screen = 'victory';
        this.persistAndRender();
      };
      if (remaining > 0) {
        this.openConfirmModal({
          title: 'End Game Early?',
          message: 'Declare the highest-scoring team the winner right now?',
          confirmText: 'End Game',
          confirmClass: 'btn-gold',
          onConfirm: finish
        });
      } else {
        finish();
      }
    });
  }

  _renderPlay() {
    const turn = this.state.currentTurn;
    const isPlaying = this.audio.isPlaying;
    const isReady = this.audio.isReady && !this.isFetchingTrack && !this.fetchError;
    const lockSec = this._getLockInSeconds();
    const totalTurnSec = 30 + lockSec;
    const isLockIn = this.turnPhase === 'lockin';
    const isExpired = this.turnPhase === 'expired';
    const isUrgent = isLockIn && this.lockInRemaining <= 5;

    const pillText = turn.isFinalRound
      ? 'Final Round'
      : this.state.mode === 'jeopardy'
        ? `${turn.category} • ${turn.tileValue}`
        : this.state.mode === 'sweep'
          ? `${turn.bucketKey}`
          : `Goal: ${this.state.settings.raceTarget} pts`;

    const phasePrefix = lockSec > 0 ? 'Clip 1/2 • ' : '';
    const statusClass = this.isFetchingTrack
      ? ''
      : this.fetchError
        ? 'error'
        : isExpired
          ? 'expired'
          : isLockIn
            ? (isUrgent ? 'error' : 'lockin')
            : isPlaying
              ? 'playing'
              : isReady
                ? 'ready'
                : '';

    const statusContent = this.isFetchingTrack
      ? `<span class="spinner"></span><span>Fetching 30s preview…</span>`
      : this.fetchError
        ? `<span>Preview unavailable</span>`
        : isExpired
          ? `<span>🔔 Time's Up • Answers Locked</span>`
          : isLockIn
            ? `<span>${this.lockInRunning ? 'Lock-In 2/2 • Writing Answers' : 'Lock-In 2/2 • Paused'}</span>`
            : isPlaying
              ? `<span>${phasePrefix}Now Playing</span>`
              : isReady
                ? `<span>${phasePrefix}Tap Play</span>`
                : `<span class="spinner"></span><span>Preparing audio…</span>`;

    const activeDiff = this.state.mode === 'jeopardy'
      ? (turn.isFinalRound ? (turn.songDifficulty || null) : turn.difficulty)
      : (turn.songDifficulty || this.currentTrack?.song?.difficulty || null);

    const diffModeObj = DIFFICULTY_MODES.find((m) => m.id === (this.state.settings.difficultyMode || 'normal')) || DIFFICULTY_MODES[1];
    const diffBadgeHtml = activeDiff
      ? `<span class="diff-badge lvl-${activeDiff}">Lv ${activeDiff} • ${escapeHtml(DIFFICULTY_TIER_LABELS[activeDiff] || 'Hit')}</span>`
      : (this.state.mode === 'race' || this.state.mode === 'sweep'
          ? `<span class="diff-badge">${escapeHtml(diffModeObj.label)}</span>`
          : '');

    const displayedSeconds = isExpired
      ? 0
      : isLockIn
        ? this.lockInRemaining
        : (30 - (this.audio.audio?.currentTime || 0));

    const clipPct = isLockIn || isExpired
      ? 100
      : Math.min(100, Math.max(0, ((this.audio.audio?.currentTime || 0) / 30) * 100));

    const lockPct = isExpired
      ? 100
      : isLockIn && lockSec > 0
        ? Math.min(100, Math.max(0, (1 - this.lockInRemaining / lockSec) * 100))
        : 0;

    const subTimerText = lockSec > 0
      ? (isExpired
          ? `Total ${totalTurnSec}s turn complete`
          : isLockIn
            ? `Total turn: ${totalTurnSec}s • Lock in now!`
            : `Next: ${formatTimer(lockSec)} lock-in (${totalTurnSec}s total)`)
      : '30s clip only (Lock-In timer off)';

    const primaryBtnHtml = isLockIn
      ? `<button id="btn-lockin-toggle" type="button" class="btn ${isUrgent ? 'btn-danger' : 'btn-gold'} play-primary-btn btn-full">
          ${this.lockInRunning ? '<span>❚❚ PAUSE LOCK-IN</span>' : '<span>▶ RESUME LOCK-IN</span>'}
        </button>`
      : isExpired
        ? `<button id="btn-play-pause" type="button" class="btn btn-secondary play-primary-btn btn-full" ${isReady ? '' : 'disabled'}>
            <span>↺ REPLAY 30s CLIP</span>
          </button>`
        : `<button id="btn-play-pause" type="button" class="btn btn-accent play-primary-btn btn-full" ${isReady ? '' : 'disabled'}>
            ${isPlaying ? '<span>❚❚ PAUSE CLIP</span>' : '<span>▶ PLAY 30s CLIP</span>'}
          </button>`;

    // ZERO song metadata, title, artist, year, or album art is rendered here!
    this.root.innerHTML = `
      <section class="screen screen-play">
        ${this._renderTurnBanner(pillText, true)}

        <div class="play-stage">
          <div id="mystery-card" class="mystery-card compact ${isUrgent ? 'urgent' : ''} ${isExpired ? 'expired' : ''}">
            <div class="play-badge-row">
              <div id="play-status-pill" class="mystery-status-pill ${statusClass}">
                ${statusContent}
              </div>
              ${diffBadgeHtml}
            </div>

            <div class="vinyl-wrap compact">
              <div id="vinyl-disc" class="vinyl-disc compact ${isPlaying ? 'spinning' : ''}">
                <div id="eq-bars" class="eq-bars ${isPlaying ? 'active' : ''}">
                  <span></span><span></span><span></span><span></span><span></span>
                </div>
              </div>
            </div>

            <div class="timer-block">
              <div id="play-timer" class="timer-display ${isUrgent || isExpired ? 'urgent' : ''}">${formatTimer(displayedSeconds)}</div>
              <div class="turn-phase-bars ${lockSec > 0 ? 'two-phase' : ''}">
                <div class="countdown-track">
                  <div id="play-countdown-fill" class="countdown-fill" style="width:${clipPct.toFixed(2)}%;"></div>
                </div>
                ${lockSec > 0 ? `
                  <div class="countdown-track lockin-track">
                    <div id="lockin-countdown-fill" class="countdown-fill lockin-fill ${isUrgent || isExpired ? 'urgent' : ''}" style="width:${lockPct.toFixed(2)}%;"></div>
                  </div>
                ` : ''}
              </div>
              <div class="timer-phase-label">${escapeHtml(subTimerText)}</div>
            </div>

            ${lockSec > 0 && !isLockIn && !isExpired && isReady ? `
              <button id="btn-skip-to-lockin" type="button" class="mini-replay-btn" style="color:var(--gold);">
                Skip to ${lockSec}s Lock-In →
              </button>
            ` : `
              <p class="mystery-hint">
                ${this.fetchError
                  ? escapeHtml(this.fetchError)
                  : 'Metadata & album art stay hidden until reveal.'}
              </p>
            `}
          </div>

          <div class="play-controls">
            ${primaryBtnHtml}

            <div class="play-secondary-row">
              <button id="btn-replay-clip" type="button" class="btn btn-secondary" ${isReady ? '' : 'disabled'}>
                ↺ REPLAY
              </button>
              <button id="btn-skip-song" type="button" class="btn btn-danger-outline" ${this.isFetchingTrack ? 'disabled' : ''}>
                ⇄ SKIP / BAD LINK
              </button>
            </div>

            <button id="btn-reveal-answer" type="button" class="btn ${isExpired ? 'btn-gold' : 'btn-primary'} btn-lg btn-full reveal-save-btn ${isExpired ? 'pulse-cta' : ''}" ${this.state.currentTurn.songId && !this.isFetchingTrack ? '' : 'disabled'}>
              REVEAL ANSWER
            </button>
          </div>
        </div>
      </section>
    `;

    // Strictly synchronous audio.play() inside user click handlers for iOS Safari / Android Chrome!
    document.getElementById('btn-play-pause')?.addEventListener('click', () => {
      if (isExpired) {
        this.resetTurnTimer();
        this.render();
        this.audio.replay();
        return;
      }
      if (this.audio.isPlaying) {
        this.audio.pause();
      } else {
        this.audio.play();
      }
    });

    document.getElementById('btn-lockin-toggle')?.addEventListener('click', () => {
      if (this.lockInRunning) {
        this.pauseLockIn();
      } else {
        this.resumeLockIn();
      }
    });

    document.getElementById('btn-skip-to-lockin')?.addEventListener('click', () => {
      this.audio.unlockChimeContext();
      this.audio.stop();
      this.startLockInPhase(lockSec);
    });

    document.getElementById('btn-replay-clip')?.addEventListener('click', () => {
      this.resetTurnTimer();
      this.render();
      this.audio.replay();
    });

    document.getElementById('btn-skip-song')?.addEventListener('click', () => {
      this.stopLockInTimer();
      this.skipCurrentSong();
    });

    document.getElementById('btn-reveal-answer')?.addEventListener('click', () => {
      this.stopLockInTimer();
      this.audio.stop();
      const card = document.getElementById('mystery-card');
      const goReveal = () => {
        this.state.currentTurn.revealed = true;
        this.state.screen = this.state.currentTurn.isFinalRound ? 'final-reveal' : 'reveal';
        this.persistAndRender();
      };
      if (card) {
        card.classList.add('flipping');
        setTimeout(goReveal, 240);
      } else {
        goReveal();
      }
    });
  }

  _computeDraftPoints(draft) {
    if (draft.useManual) {
      const n = Number(draft.manualPoints);
      return Number.isFinite(n) ? Math.round(n) : 0;
    }
    return (draft.artist ? 1 : 0) + (draft.year ? 1 : 0) + (draft.song ? 1 : 0);
  }

  _renderRevealCardMarkup(song, artworkUrl, compact = false) {
    const tol = getYearToleranceRange(song.year, this.state.settings.yearTolerance);
    return `
      <div class="reveal-card${compact ? ' compact' : ''}">
        <div class="reveal-hero">
          <img
            src="${escapeHtml(artworkUrl || ARTWORK_FALLBACK)}"
            alt="Album art for ${escapeHtml(song.title)}"
            class="reveal-art"
            onerror="this.src='${ARTWORK_FALLBACK}'"
          />
          <div class="reveal-meta">
            <h2 class="reveal-title">${escapeHtml(song.title)}</h2>
            <p class="reveal-artist">${escapeHtml(song.artist)}</p>
            <div class="reveal-badges">
              <span class="year-badge">${song.year}</span>
              <span class="meta-chip">${escapeHtml(song.decade)}</span>
              <span class="meta-chip">${escapeHtml(song.genre)}</span>
              ${song.difficulty ? `<span class="meta-chip diff-chip lvl-${song.difficulty}">Lv ${song.difficulty}</span>` : ''}
            </div>
          </div>
        </div>
        <div class="tolerance-banner">
          <span>Year Rule: ${escapeHtml(tol.label)}</span>
          ${this.audio.isReady ? `<button id="btn-reveal-replay" type="button" class="mini-replay-btn">↺ Replay</button>` : ''}
        </div>
      </div>
    `;
  }

  _renderReveal() {
    const turn = this.state.currentTurn;
    const song = this.currentTrack?.song || this.getSongById(turn.songId);
    if (!song) {
      this.state.screen = this.state.mode === 'jeopardy' ? 'jeopardy-board' : this.state.mode === 'sweep' ? 'sweep-pick' : 'home';
      this.persistAndRender();
      return;
    }

    if (!this.currentTrack || this.currentTrack.song.id !== song.id) {
      this.hydrateRevealTrackIfNeeded();
    }

    const activeTeam = this.getActiveTeam();
    const isJeopardy = this.state.mode === 'jeopardy';
    const pillText = isJeopardy
      ? `${turn.category} • ${turn.tileValue}`
      : this.state.mode === 'sweep'
        ? `${turn.bucketKey}`
        : `Goal: ${this.state.settings.raceTarget} pts`;

    const scoringHtml = isJeopardy
      ? this._renderJeopardyScoringHtml(turn, activeTeam)
      : this._renderStandardScoringHtml(turn, activeTeam);

    this.root.innerHTML = `
      <section class="screen screen-reveal">
        ${this._renderTurnBanner(pillText, true)}
        ${this._renderRevealCardMarkup(song, this.currentTrack?.artworkUrl, true)}
        ${scoringHtml}
      </section>
    `;

    document.getElementById('btn-reveal-replay')?.addEventListener('click', () => {
      if (this.audio.isPlaying) this.audio.pause();
      else this.audio.replay();
    });

    document.getElementById('btn-reveal-redo')?.addEventListener('click', () => {
      this.redoCurrentTurn();
    });

    if (isJeopardy) {
      this._bindJeopardyScoringEvents(turn, activeTeam);
    } else {
      this._bindStandardScoringEvents(turn, activeTeam);
    }
  }

  _renderStandardScoringHtml(turn, activeTeam) {
    const d = turn.scoringDraft;
    const allCorrect = !d.useManual && d.artist && d.year && d.song;
    const points = this._computeDraftPoints(d);
    const sweepPreview = this.state.mode === 'sweep'
      ? `${turn.bucketKey}: ${activeTeam.buckets[turn.bucketKey] || 0}/${this.state.settings.sweepTarget} → ${Math.max(0, (activeTeam.buckets[turn.bucketKey] || 0) + points)}/${this.state.settings.sweepTarget}`
      : `${activeTeam.score} → ${activeTeam.score + points} pts`;
    const ptsLabel = points > 0 ? `+${points}` : String(points);

    return `
      <div class="card scoring-card compact">
        <div class="section-header" style="margin-bottom:6px;">
          <h3 class="section-title">Score • ${escapeHtml(activeTeam.name)}</h3>
          <span class="section-meta">${escapeHtml(sweepPreview)}</span>
        </div>
        <div class="scoring-grid compact">
          <button type="button" class="score-toggle ${!d.useManual && d.artist ? 'active' : ''}" data-score-toggle="artist">+1 Artist</button>
          <button type="button" class="score-toggle ${!d.useManual && d.year ? 'active' : ''}" data-score-toggle="year">+1 Year</button>
          <button type="button" class="score-toggle ${!d.useManual && d.song ? 'active' : ''}" data-score-toggle="song">+1 Song</button>
          <button type="button" class="score-toggle all-correct ${allCorrect ? 'active' : ''}" data-score-all="true">+3 All Correct</button>
        </div>

        <div class="manual-unified-row">
          <div class="manual-quick-group">
            ${[0, 1, 2, 3].map((val) => `
              <button type="button" class="quick-num-btn ${points === val ? 'active' : ''}" data-manual-quick="${val}">${val}</button>
            `).join('')}
          </div>
          <span class="manual-divider" aria-hidden="true"></span>
          <div class="manual-stepper-group">
            <button type="button" class="stepper-btn compact" id="btn-pts-minus" aria-label="Subtract point">−</button>
            <input id="input-manual-pts" class="manual-number compact" type="number" inputmode="numeric" value="${points}" aria-label="Custom points" />
            <button type="button" class="stepper-btn compact" id="btn-pts-plus" aria-label="Add point">+</button>
          </div>
        </div>
      </div>

      <div class="reveal-action-row">
        <button id="btn-reveal-redo" type="button" class="btn btn-danger-outline reveal-redo-btn" title="Skip unfair/bad track and draw a replacement">
          ↺ Redo
        </button>
        <button id="btn-save-next" type="button" class="btn btn-primary btn-lg reveal-save-btn">
          Save ${ptsLabel} &amp; Next Turn
        </button>
      </div>
    `;
  }

  _bindStandardScoringEvents(turn) {
    const d = turn.scoringDraft;

    this.root.querySelectorAll('[data-score-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-score-toggle');
        if (d.useManual) {
          d.useManual = false;
          d.artist = false;
          d.year = false;
          d.song = false;
        }
        d[key] = !d[key];
        this.persistAndRender();
      });
    });

    this.root.querySelector('[data-score-all]')?.addEventListener('click', () => {
      const currentlyAll = !d.useManual && d.artist && d.year && d.song;
      d.useManual = false;
      d.artist = !currentlyAll;
      d.year = !currentlyAll;
      d.song = !currentlyAll;
      this.persistAndRender();
    });

    this.root.querySelectorAll('[data-manual-quick]').forEach((btn) => {
      btn.addEventListener('click', () => {
        d.useManual = true;
        d.manualPoints = Number(btn.getAttribute('data-manual-quick'));
        this.persistAndRender();
      });
    });

    document.getElementById('btn-pts-minus')?.addEventListener('click', () => {
      d.manualPoints = this._computeDraftPoints(d) - 1;
      d.useManual = true;
      this.persistAndRender();
    });

    document.getElementById('btn-pts-plus')?.addEventListener('click', () => {
      d.manualPoints = this._computeDraftPoints(d) + 1;
      d.useManual = true;
      this.persistAndRender();
    });

    document.getElementById('input-manual-pts')?.addEventListener('change', (e) => {
      const val = parseInt(e.target.value, 10);
      d.manualPoints = Number.isFinite(val) ? val : 0;
      d.useManual = true;
      this.persistAndRender();
    });

    document.getElementById('btn-save-next')?.addEventListener('click', () => {
      this.audio.stop();
      const points = this._computeDraftPoints(d);
      const consumedBucket = turn.bucketKey;

      const res = this.state.mode === 'sweep'
        ? applySweepScore(this.state, consumedBucket, points, this.globalPlayedIds)
        : applyRaceScore(this.state, points, this.globalPlayedIds);

      if (res.won) {
        this.state.screen = 'victory';
        this.persistAndRender();
        return;
      }

      // Silently refill only the consumed bucket in background
      this.refillConsumedBucket(consumedBucket);

      if (this.state.mode === 'sweep') {
        this.state.screen = 'sweep-pick';
        this.persistAndRender();
      } else {
        const nextBucket = this.state.settings.decades[Math.floor(Math.random() * this.state.settings.decades.length)] || null;
        this.loadTurnTrack({ bucketKey: nextBucket });
      }
    });
  }

  _computeJeopardyAdjustments(turn, activeTeam) {
    const val = turn.tileValue || 0;
    const d = turn.scoringDraft;
    const adjustments = {};
    let winnerTeamId = null;

    if (d.jeopardyOutcome === 'correct') {
      adjustments[activeTeam.id] = val;
      winnerTeamId = activeTeam.id;
    } else if (d.jeopardyOutcome === 'miss-zero' || d.jeopardyOutcome === 'miss-deduct') {
      if (d.jeopardyOutcome === 'miss-deduct') {
        adjustments[activeTeam.id] = -val;
      }
      if (d.stealTeamId && d.stealTeamId !== 'none') {
        adjustments[d.stealTeamId] = val;
        winnerTeamId = d.stealTeamId;
      }
    }
    return { adjustments, winnerTeamId };
  }

  _renderJeopardyScoringHtml(turn, activeTeam) {
    const d = turn.scoringDraft;
    const val = turn.tileValue || 0;
    const otherTeams = this.state.teams.filter((t) => t.id !== activeTeam.id);
    const showSteal = d.jeopardyOutcome === 'miss-zero' || d.jeopardyOutcome === 'miss-deduct';
    const { adjustments } = this._computeJeopardyAdjustments(turn, activeTeam);
    const readyToSave = d.jeopardyOutcome === 'correct' || (showSteal && Boolean(d.stealTeamId));

    const summaryEntries = Object.entries(adjustments);

    return `
      <div class="card scoring-card compact">
        <div class="section-header" style="margin-bottom:6px;">
          <h3 class="section-title">Award Tile (${val})</h3>
          <span class="section-meta">${escapeHtml(turn.category)}</span>
        </div>

        <div class="jeop-outcome-grid compact">
          <button type="button" class="jeop-btn compact correct ${d.jeopardyOutcome === 'correct' ? 'active' : ''}" data-jeop-outcome="correct">
            <span>✓ ${escapeHtml(activeTeam.name)} Correct</span>
            <span>+${val}</span>
          </button>
          <div class="jeop-miss-row">
            <button type="button" class="jeop-btn compact miss-zero ${d.jeopardyOutcome === 'miss-zero' ? 'active' : ''}" data-jeop-outcome="miss-zero">
              <span>✗ Missed (0)</span>
            </button>
            <button type="button" class="jeop-btn compact miss-deduct ${d.jeopardyOutcome === 'miss-deduct' ? 'active' : ''}" data-jeop-outcome="miss-deduct">
              <span>✗ Missed (−${val})</span>
            </button>
          </div>
        </div>

        ${showSteal ? `
          <div class="steal-panel compact">
            <div class="section-title" style="color:var(--accent); font-size:0.74rem;">Steal?</div>
            <div class="steal-team-grid">
              ${otherTeams.map((t) => `
                <button type="button" class="jeop-btn compact steal ${d.stealTeamId === t.id ? 'active' : ''}" data-jeop-steal="${escapeHtml(t.id)}">
                  <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">⚡ ${escapeHtml(t.name)}</span>
                  <span>+${val}</span>
                </button>
              `).join('')}
            </div>
            <button type="button" class="jeop-btn compact ${d.stealTeamId === 'none' ? 'active miss-zero' : ''}" data-jeop-steal="none">
              <span>No One Got It (Dead Tile)</span>
              <span>0</span>
            </button>
          </div>
        ` : ''}

        ${summaryEntries.length > 0 ? `
          <div class="delta-pills">
            ${summaryEntries.map(([teamId, delta]) => {
              const t = this.state.teams.find((x) => x.id === teamId);
              return `<span class="delta-pill ${delta >= 0 ? 'pos' : 'neg'}">${escapeHtml(t?.name || 'Team')} ${delta >= 0 ? '+' : ''}${delta}</span>`;
            }).join('')}
          </div>
        ` : ''}
      </div>

      <div class="reveal-action-row">
        <button id="btn-reveal-redo" type="button" class="btn btn-danger-outline reveal-redo-btn" title="Skip unfair/bad track and draw a replacement">
          ↺ Redo
        </button>
        <button id="btn-jeop-save" type="button" class="btn btn-gold btn-lg reveal-save-btn" ${readyToSave ? '' : 'disabled'}>
          Save &amp; Back to Board
        </button>
      </div>
    `;
  }

  _bindJeopardyScoringEvents(turn, activeTeam) {
    const d = turn.scoringDraft;

    this.root.querySelectorAll('[data-jeop-outcome]').forEach((btn) => {
      btn.addEventListener('click', () => {
        d.jeopardyOutcome = btn.getAttribute('data-jeop-outcome');
        if (d.jeopardyOutcome === 'correct') {
          d.stealTeamId = null;
        }
        this.persistAndRender();
      });
    });

    this.root.querySelectorAll('[data-jeop-steal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        d.stealTeamId = btn.getAttribute('data-jeop-steal');
        this.persistAndRender();
      });
    });

    document.getElementById('btn-jeop-save')?.addEventListener('click', () => {
      this.audio.stop();
      const { adjustments, winnerTeamId } = this._computeJeopardyAdjustments(turn, activeTeam);
      const consumedCategory = turn.category;

      const { remaining } = applyJeopardyScore(this.state, {
        tileCol: turn.tileCol,
        tileRow: turn.tileRow,
        adjustments,
        winnerTeamId
      }, this.globalPlayedIds);

      // Silently refill consumed category buffer if tiles remain
      if (remaining > 0) {
        this.refillConsumedBucket(consumedCategory, consumedCategory);
      }

      this.state.screen = 'jeopardy-board';
      this.persistAndRender();
    });
  }

  _renderFinalWager() {
    this.root.innerHTML = `
      <section class="screen">
        <div class="victory-hero" style="padding:18px;">
          <div style="font-size:2.2rem;">★</div>
          <h1 class="victory-title" style="font-size:1.6rem;">Final Round Wagers</h1>
          <p class="victory-sub">Collect each team's secret wager before playing the final mystery track.</p>
        </div>

        <div class="card" style="display:flex; flex-direction:column; gap:10px;">
          ${this.state.teams.map((t) => {
            const maxW = getMaxFinalWager(t);
            const cur = this.state.finalRound.wagers[t.id] ?? 0;
            return `
              <div class="wager-row">
                <div class="wager-top">
                  <div style="display:flex; align-items:center; gap:8px;">
                    <span class="team-swatch" style="background:${t.color};"></span>
                    <strong>${escapeHtml(t.name)}</strong>
                  </div>
                  <span class="section-meta">${t.score} pts (Max ${maxW})</span>
                </div>
                <div class="wager-controls">
                  <input type="number" min="0" max="${maxW}" inputmode="numeric" data-wager-input="${escapeHtml(t.id)}" value="${cur}" aria-label="Wager for ${escapeHtml(t.name)}" />
                  <button type="button" class="mini-replay-btn" data-wager-max="${escapeHtml(t.id)}">ALL IN</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>

        <button id="btn-final-play" type="button" class="btn btn-gold btn-lg btn-full">
          Load Final Mystery Song
        </button>
        <button id="btn-final-back" type="button" class="btn btn-ghost btn-full">
          Back to Board
        </button>
      </section>
    `;

    this.root.querySelectorAll('[data-wager-input]').forEach((input) => {
      input.addEventListener('change', () => {
        const id = input.getAttribute('data-wager-input');
        const team = this.state.teams.find((t) => t.id === id);
        const maxW = getMaxFinalWager(team);
        const val = Math.max(0, Math.min(maxW, parseInt(input.value, 10) || 0));
        this.state.finalRound.wagers[id] = val;
        input.value = String(val);
        saveState(this.state);
      });
    });

    this.root.querySelectorAll('[data-wager-max]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-wager-max');
        const team = this.state.teams.find((t) => t.id === id);
        this.state.finalRound.wagers[id] = getMaxFinalWager(team);
        this.persistAndRender();
      });
    });

    document.getElementById('btn-final-back')?.addEventListener('click', () => {
      this.state.finalRound.active = false;
      this.state.screen = 'jeopardy-board';
      this.persistAndRender();
    });

    document.getElementById('btn-final-play')?.addEventListener('click', () => {
      this.loadTurnTrack({ isFinalRound: true });
    });
  }

  _renderFinalReveal() {
    const song = this.currentTrack?.song || this.getSongById(this.state.currentTurn.songId);
    if (!song) {
      this.state.screen = 'final-wager';
      this.persistAndRender();
      return;
    }
    if (!this.currentTrack || this.currentTrack.song.id !== song.id) {
      this.hydrateRevealTrackIfNeeded();
    }

    const allMarked = this.state.teams.every((t) => Boolean(this.state.finalRound.results[t.id]));

    this.root.innerHTML = `
      <section class="screen screen-final-reveal">
        ${this._renderRevealCardMarkup(song, this.currentTrack?.artworkUrl, true)}

        <div class="card final-results-card" style="display:flex; flex-direction:column; gap:8px;">
          <div class="section-header" style="margin-bottom:0;">
            <h3 class="section-title">Final Round Results</h3>
          </div>
          ${this.state.teams.map((t) => {
            const wager = this.state.finalRound.wagers[t.id] || 0;
            const res = this.state.finalRound.results[t.id];
            return `
              <div class="final-result-row" style="padding:8px 10px; gap:6px;">
                <div class="wager-top">
                  <div style="display:flex; align-items:center; gap:8px;">
                    <span class="team-swatch" style="background:${t.color};"></span>
                    <strong>${escapeHtml(t.name)}</strong>
                  </div>
                  <span class="section-meta">Wager: ${wager}</span>
                </div>
                <div class="final-btn-pair">
                  <button type="button" class="jeop-btn compact correct ${res === 'correct' ? 'active' : ''}" data-final-res="${escapeHtml(t.id)}:correct">
                    <span>✓ Correct</span><span>+${wager}</span>
                  </button>
                  <button type="button" class="jeop-btn compact miss-deduct ${res === 'wrong' ? 'active' : ''}" data-final-res="${escapeHtml(t.id)}:wrong">
                    <span>✗ Wrong</span><span>−${wager}</span>
                  </button>
                </div>
              </div>
            `;
          }).join('')}
        </div>

        <div class="reveal-action-row">
          <button id="btn-reveal-redo" type="button" class="btn btn-danger-outline reveal-redo-btn" title="Skip unfair/bad track and draw a replacement">
            ↺ Redo
          </button>
          <button id="btn-final-finish" type="button" class="btn btn-gold btn-lg reveal-save-btn" ${allMarked ? '' : 'disabled'}>
            Crown the Winner
          </button>
        </div>
      </section>
    `;

    document.getElementById('btn-reveal-replay')?.addEventListener('click', () => {
      if (this.audio.isPlaying) this.audio.pause();
      else this.audio.replay();
    });

    document.getElementById('btn-reveal-redo')?.addEventListener('click', () => {
      this.redoCurrentTurn();
    });

    this.root.querySelectorAll('[data-final-res]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [id, outcome] = btn.getAttribute('data-final-res').split(':');
        this.state.finalRound.results[id] = outcome;
        this.persistAndRender();
      });
    });

    document.getElementById('btn-final-finish')?.addEventListener('click', () => {
      this.audio.stop();
      applyFinalJeopardyScores(
        this.state,
        this.state.finalRound.wagers,
        this.state.finalRound.results,
        this.globalPlayedIds
      );
      this.state.screen = 'victory';
      this.persistAndRender();
    });
  }

  _renderVictory() {
    const ranked = [...this.state.teams].sort((a, b) => b.score - a.score);
    const winners = ranked.filter((t) => this.state.winnerTeamIds.includes(t.id));
    const winnerLabel = winners.length > 1
      ? `Tie! ${winners.map((w) => w.name).join(' & ')}`
      : `${winners[0]?.name || ranked[0]?.name || 'Winner'} Wins!`;
    const activeBuckets = getActiveBuckets(this.state);

    this.root.innerHTML = `
      <section class="screen">
        <div class="victory-hero">
          <div class="trophy">🏆</div>
          <h1 class="victory-title">${escapeHtml(winnerLabel)}</h1>
          <p class="victory-sub">${escapeHtml(this._getModeLabel())} • ${this.state.playedSongIds.length} songs played</p>
        </div>

        <div class="rank-list">
          ${ranked.map((team, idx) => `
            <div class="rank-card">
              <div class="rank-top">
                <div class="rank-left">
                  <span class="rank-num ${idx === 0 ? 'first' : ''}">${idx + 1}</span>
                  <span class="team-swatch" style="background:${team.color};"></span>
                  <strong>${escapeHtml(team.name)}</strong>
                </div>
                <span class="rank-score">${team.score} pts</span>
              </div>
              ${this.state.mode === 'sweep' ? `
                <div class="mini-bucket-list">
                  ${activeBuckets.map((b) => {
                    const v = team.buckets[b] || 0;
                    const t = this.state.settings.sweepTarget;
                    return `
                      <div class="mini-bucket">
                        <div class="mini-bucket-head"><span>${escapeHtml(b)}</span><span>${v}/${t}</span></div>
                        <div class="progress-track" style="height:6px;">
                          <div class="progress-fill ${v >= t ? 'done' : ''}" style="width:${Math.min(100, Math.round((v / t) * 100))}%;"></div>
                        </div>
                      </div>
                    `;
                  }).join('')}
                </div>
              ` : ''}
            </div>
          `).join('')}
        </div>

        <div style="display:flex; flex-direction:column; gap:10px; margin-top:auto;">
          <button id="btn-play-again" type="button" class="btn btn-primary btn-lg btn-full">Play Again (Same Setup)</button>
          <button id="btn-new-game" type="button" class="btn btn-secondary btn-full">Choose New Mode</button>
        </div>
      </section>
    `;

    document.getElementById('btn-play-again')?.addEventListener('click', () => {
      this.startNewGame();
    });

    document.getElementById('btn-new-game')?.addEventListener('click', () => {
      this.resetToHome();
    });
  }

  renderDrawer() {
    const ranked = [...this.state.teams].sort((a, b) => b.score - a.score);
    const activeTeam = this.getActiveTeam();
    const activeBuckets = getActiveBuckets(this.state);

    this.drawerSubtitle.textContent = `${this._getModeLabel()} • ${this.state.playedSongIds.length} songs played`;

    this.drawerBody.innerHTML = ranked.map((team, idx) => {
      const isTurn = team.id === activeTeam?.id && this.state.gameActive;
      const racePct = Math.min(100, Math.round((Math.max(0, team.score) / (this.state.settings.raceTarget || 1)) * 100));

      return `
        <div class="rank-card" style="${isTurn ? `border-color:${team.color};` : ''}">
          <div class="rank-top">
            <div class="rank-left">
              <span class="rank-num ${idx === 0 ? 'first' : ''}">${idx + 1}</span>
              <span class="team-swatch" style="background:${team.color};"></span>
              <div>
                <strong>${escapeHtml(team.name)}</strong>
                ${isTurn ? '<div style="font-size:0.7rem; color:var(--accent); font-weight:800;">ACTIVE TURN</div>' : ''}
              </div>
            </div>
            <span class="rank-score">${team.score}</span>
          </div>

          ${this.state.mode === 'race' ? `
            <div class="mini-bucket">
              <div class="mini-bucket-head"><span>Target Progress</span><span>${team.score}/${this.state.settings.raceTarget}</span></div>
              <div class="progress-track" style="height:6px;">
                <div class="progress-fill ${team.score >= this.state.settings.raceTarget ? 'done' : ''}" style="width:${racePct}%;"></div>
              </div>
            </div>
          ` : ''}

          ${this.state.mode === 'sweep' ? `
            <div class="mini-bucket-list">
              ${activeBuckets.map((b) => {
                const v = team.buckets[b] || 0;
                const tgt = this.state.settings.sweepTarget;
                return `
                  <div class="mini-bucket">
                    <div class="mini-bucket-head"><span>${escapeHtml(b)}</span><span>${v}/${tgt}</span></div>
                    <div class="progress-track" style="height:5px;">
                      <div class="progress-fill ${v >= tgt ? 'done' : ''}" style="width:${Math.min(100, Math.round((v / tgt) * 100))}%;"></div>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          ` : ''}

          ${this.state.mode === 'jeopardy' ? `
            <div style="font-size:0.8rem; color:var(--text-muted); font-weight:700;">
              Tiles won: ${team.tilesWon || 0}
            </div>
          ` : ''}
        </div>
      `;
    }).join('');
  }
}
