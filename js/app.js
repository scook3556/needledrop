import {
  loadState,
  createInitialState,
  saveState,
  loadGlobalPlayedIds,
  saveGlobalPlayedIds
} from './state.js';
import { AudioEngine } from './audioEngine.js';
import { TriviaUI } from './ui.js';

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    await navigator.serviceWorker.register('./sw.js');
  } catch (err) {
    console.warn('Service worker registration skipped:', err);
  }
}

async function loadSongsDatabase() {
  const res = await fetch('./data/songs.json');
  if (!res.ok) {
    throw new Error(`Failed to load songs.json (${res.status})`);
  }
  const songs = await res.json();
  if (!Array.isArray(songs) || songs.length === 0) {
    throw new Error('songs.json is empty or invalid.');
  }
  return songs;
}

async function bootstrap() {
  const root = document.getElementById('screen-root');
  registerServiceWorker();

  let allSongs;
  try {
    allSongs = await loadSongsDatabase();
  } catch (err) {
    console.error(err);
    if (root) {
      root.innerHTML = `
        <section class="screen" style="justify-content:center; text-align:center; gap:12px;">
          <h1 style="margin:0; font-size:1.5rem;">Couldn't Load Song Library</h1>
          <p style="color:var(--text-muted); margin:0;">Please serve this app over HTTP/HTTPS (not file://) and reload the page.</p>
          <button type="button" class="btn btn-primary" onclick="location.reload()">Retry</button>
        </section>
      `;
    }
    return;
  }

  const saved = loadState();
  const state = saved || createInitialState();

  // Load persistent cross-game played history and prune any IDs removed from songs.json
  const validIds = new Set(allSongs.map((s) => s.id));
  const rawGlobal = loadGlobalPlayedIds();
  const globalPlayedIds = rawGlobal.filter((id) => validIds.has(id));
  if (globalPlayedIds.length !== rawGlobal.length) {
    saveGlobalPlayedIds(globalPlayedIds);
  }

  // If restored directly into Play or Reveal, re-hydrate the audio preview cleanly
  const audioEl = document.getElementById('audio-player');
  const audioEngine = new AudioEngine(audioEl);
  const ui = new TriviaUI({ state, allSongs, audioEngine, globalPlayedIds });

  saveState(state);
  ui.render();

  if (state.gameActive) {
    if (state.screen === 'play' && state.currentTurn.songId) {
      ui.loadTurnTrack({
        bucketKey: state.currentTurn.bucketKey,
        category: state.currentTurn.category,
        difficulty: state.currentTurn.difficulty,
        isFinalRound: state.currentTurn.isFinalRound,
        existingSongId: state.currentTurn.songId
      });
    } else if (state.screen === 'reveal' || state.screen === 'final-reveal') {
      ui.hydrateRevealTrackIfNeeded();
      ui.startPrefetching();
    } else if (state.screen === 'sweep-pick' || state.screen === 'jeopardy-board') {
      ui.startPrefetching();
    }
  }
}

bootstrap();
