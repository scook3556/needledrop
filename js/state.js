export const STORAGE_KEY = 'needledrop_state_v1';
export const GLOBAL_PLAYED_KEY = 'needledrop_global_played_v1';

export const DECADES = ['1960s', '1970s', '1980s', '1990s', '2000s', '2010s', '2020s'];

export const GENRES = ['Rock', 'Pop', 'Alt-Rock', 'Hip-Hop/R&B', 'Country', 'Classics'];

export const JEOPARDY_CATEGORIES = [
  "Ladies of the '80s",
  '90s Alt-Rock Anthems',
  'One-Hit Wonders',
  'Classic 70s Rock',
  '2000s Bangers',
  'Pop Throwbacks',
  'Hip-Hop & R&B Classics',
  'Country Gold',
  '60s Legends',
  '2010s & 2020s Hits',
  '80s Rock & New Wave',
  'Soul, Funk & Disco'
];

export const LOCK_IN_PRESETS = [0, 15, 30, 45, 60];

export const DIFFICULTY_MODES = [
  { id: 'easy', label: 'Easy', short: 'Levels 1–2', levels: [1, 2] },
  { id: 'normal', label: 'Normal / Mixed', short: 'Levels 1–4', levels: [1, 2, 3, 4] },
  { id: 'hard', label: 'Hard', short: 'Levels 3–5', levels: [3, 4, 5] },
  { id: 'chaos', label: 'All / Chaos', short: 'Levels 1–5', levels: [1, 2, 3, 4, 5] }
];

export const DIFFICULTY_TIER_LABELS = {
  1: 'Megahit',
  2: 'Mainstream',
  3: 'Solid Hit',
  4: 'Tough Cut',
  5: 'Deep Cut'
};

export const TEAM_COLORS = [
  '#7c5cff', // Violet
  '#00e5ff', // Cyan
  '#ffb800', // Gold
  '#ff5470', // Coral Red
  '#22c55e', // Emerald
  '#ff7a00'  // Neon Orange
];

function makeTeam(index, name) {
  return {
    id: `t_${index + 1}_${Math.random().toString(36).slice(2, 6)}`,
    name: name || `Team ${index + 1}`,
    color: TEAM_COLORS[index % TEAM_COLORS.length],
    score: 0,
    buckets: {},
    tilesWon: 0
  };
}

export function createEmptyTurn() {
  return {
    bucketKey: null,
    category: null,
    tileCol: null,
    tileRow: null,
    tileValue: null,
    difficulty: null,
    songDifficulty: null,
    songId: null,
    isFinalRound: false,
    revealed: false,
    scoringDraft: {
      artist: false,
      year: false,
      song: false,
      manualPoints: 0,
      useManual: false,
      jeopardyOutcome: null, // 'correct' | 'miss-zero' | 'miss-deduct'
      stealTeamId: null      // teamId or 'none'
    }
  };
}

export function createInitialState() {
  return {
    version: 1,
    screen: 'home',
    mode: null,
    gameActive: false,
    settings: {
      decades: [...DECADES],
      genres: [...GENRES],
      raceTarget: 20,
      sweepTarget: 10,
      sweepBy: 'decades',
      jeopardyCategories: JEOPARDY_CATEGORIES.slice(0, 4),
      jeopardyFinalRound: true,
      yearTolerance: 1,
      difficultyMode: 'normal',
      lockInSeconds: 30
    },
    teams: [makeTeam(0, 'Team 1'), makeTeam(1, 'Team 2')],
    activeTeamIndex: 0,
    playedSongIds: [],
    skippedSongIds: [],
    jeopardyBoard: [],
    currentTurn: createEmptyTurn(),
    finalRound: {
      active: false,
      wagers: {},
      results: {}
    },
    winnerTeamIds: []
  };
}

export function addTeam(state) {
  if (state.teams.length >= 6) return state;
  const idx = state.teams.length;
  state.teams.push(makeTeam(idx, `Team ${idx + 1}`));
  return state;
}

export function removeTeam(state, teamId) {
  if (state.teams.length <= 2) return state;
  const next = state.teams.filter((t) => t.id !== teamId);
  if (next.length === state.teams.length) return state;
  state.teams = next.map((t, idx) => ({
    ...t,
    color: TEAM_COLORS[idx % TEAM_COLORS.length]
  }));
  if (state.activeTeamIndex >= state.teams.length) {
    state.activeTeamIndex = 0;
  }
  return state;
}

export function resetGameKeepSetup(state) {
  state.gameActive = false;
  state.activeTeamIndex = 0;
  state.playedSongIds = [];
  state.skippedSongIds = [];
  state.jeopardyBoard = [];
  state.currentTurn = createEmptyTurn();
  state.finalRound = { active: false, wagers: {}, results: {} };
  state.winnerTeamIds = [];
  state.teams = state.teams.map((t, idx) => ({
    ...t,
    color: TEAM_COLORS[idx % TEAM_COLORS.length],
    score: 0,
    buckets: {},
    tilesWon: 0
  }));
  return state;
}

export function saveState(state) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (err) {
    console.warn('Unable to persist state to localStorage:', err);
  }
}

export function loadState() {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const base = createInitialState();
    return {
      ...base,
      ...parsed,
      settings: {
        ...base.settings,
        ...(parsed.settings || {}),
        lockInSeconds: (parsed.settings && typeof parsed.settings.lockInSeconds === 'number' && Number.isFinite(parsed.settings.lockInSeconds))
          ? Math.max(0, Math.min(90, Math.round(parsed.settings.lockInSeconds)))
          : base.settings.lockInSeconds
      },
      currentTurn: {
        ...createEmptyTurn(),
        ...(parsed.currentTurn || {}),
        scoringDraft: {
          ...createEmptyTurn().scoringDraft,
          ...((parsed.currentTurn && parsed.currentTurn.scoringDraft) || {})
        }
      },
      finalRound: {
        ...base.finalRound,
        ...(parsed.finalRound || {})
      },
      teams: Array.isArray(parsed.teams) && parsed.teams.length >= 2
        ? parsed.teams.slice(0, 6)
        : base.teams,
      playedSongIds: Array.isArray(parsed.playedSongIds) ? parsed.playedSongIds : [],
      skippedSongIds: Array.isArray(parsed.skippedSongIds) ? parsed.skippedSongIds : [],
      jeopardyBoard: Array.isArray(parsed.jeopardyBoard) ? parsed.jeopardyBoard : [],
      winnerTeamIds: Array.isArray(parsed.winnerTeamIds) ? parsed.winnerTeamIds : []
    };
  } catch (err) {
    console.warn('Failed to restore state from localStorage:', err);
    return null;
  }
}

export function clearSavedState() {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(STORAGE_KEY);
  } catch (err) {
    console.warn('Unable to clear localStorage:', err);
  }
}

export function loadGlobalPlayedIds() {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(GLOBAL_PLAYED_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return Array.from(new Set(parsed.filter((id) => typeof id === 'string' && id.length > 0)));
  } catch (err) {
    console.warn('Failed to load global played IDs:', err);
    return [];
  }
}

export function saveGlobalPlayedIds(ids) {
  try {
    if (typeof localStorage === 'undefined') return [];
    const deduped = Array.from(new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id.length > 0)));
    localStorage.setItem(GLOBAL_PLAYED_KEY, JSON.stringify(deduped));
    return deduped;
  } catch (err) {
    console.warn('Failed to save global played IDs:', err);
    return [];
  }
}

export function addGlobalPlayedId(songId) {
  if (!songId || typeof songId !== 'string') return loadGlobalPlayedIds();
  const current = loadGlobalPlayedIds();
  if (!current.includes(songId)) {
    current.push(songId);
    saveGlobalPlayedIds(current);
  }
  return current;
}

export function removeGlobalPlayedIds(idsToRemove) {
  const removeSet = idsToRemove instanceof Set ? idsToRemove : new Set(idsToRemove || []);
  const current = loadGlobalPlayedIds();
  const next = current.filter((id) => !removeSet.has(id));
  if (next.length !== current.length) {
    saveGlobalPlayedIds(next);
  }
  return next;
}

export function clearGlobalPlayedIds() {
  try {
    if (typeof localStorage === 'undefined') return [];
    localStorage.removeItem(GLOBAL_PLAYED_KEY);
  } catch (err) {
    console.warn('Failed to clear global played IDs:', err);
  }
  return [];
}
