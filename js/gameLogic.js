import {
  createEmptyTurn,
  DIFFICULTY_MODES,
  loadGlobalPlayedIds,
  addGlobalPlayedId,
  removeGlobalPlayedIds
} from './state.js';

export const JEOPARDY_VALUES = [100, 200, 300, 400, 500];

/**
 * Return allowed song difficulty levels (1–5) for a difficultyMode ID.
 */
export function getAllowedDifficulties(difficultyMode = 'normal') {
  const mode = DIFFICULTY_MODES.find((m) => m.id === difficultyMode);
  return mode ? [...mode.levels] : [1, 2, 3, 4];
}

/**
 * Pick a song from a pool, balancing across difficulty tiers for easy/normal/hard.
 */
function pickBalancedFromPool(pool, difficultyMode = 'normal') {
  if (!pool || pool.length === 0) return null;
  if (difficultyMode === 'chaos') {
    return pickRandom(pool);
  }
  const byLevel = new Map();
  for (const song of pool) {
    const lvl = song.difficulty || 1;
    if (!byLevel.has(lvl)) byLevel.set(lvl, []);
    byLevel.get(lvl).push(song);
  }
  const levels = Array.from(byLevel.keys());
  const chosenLevel = pickRandom(levels);
  return pickRandom(byLevel.get(chosenLevel));
}

/**
 * Pick a random element from an array using Web Crypto when available.
 */
function pickRandom(items) {
  if (!items || items.length === 0) return null;
  if (items.length === 1) return items[0];
  let idx;
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    const arr = new Uint32Array(1);
    globalThis.crypto.getRandomValues(arr);
    idx = arr[0] % items.length;
  } else {
    idx = Math.floor(Math.random() * items.length);
  }
  return items[idx];
}

/**
 * Filter songs matching active filters, Jeopardy category/difficulty, and exclusions.
 */
export function getMatchingSongs(
  allSongs,
  {
    decades = null,
    genres = null,
    decade = null,
    genre = null,
    category = null,
    difficulty = null,
    allowedDifficulties = null,
    strictDifficulty = false,
    excludeIds = new Set()
  } = {}
) {
  const excluded = excludeIds instanceof Set ? excludeIds : new Set(excludeIds);

  // First pass: strict match
  const basePool = allSongs.filter((song) => {
    if (excluded.has(song.id)) return false;

    if (category) {
      if (song.category !== category) return false;
      return true;
    }

    if (decade && song.decade !== decade) return false;
    if (genre && song.genre !== genre) return false;

    if (!decade && Array.isArray(decades) && decades.length > 0 && !decades.includes(song.decade)) {
      return false;
    }
    if (!genre && Array.isArray(genres) && genres.length > 0 && !genres.includes(song.genre)) {
      return false;
    }

    return true;
  });

  if (difficulty !== null && difficulty !== undefined) {
    const exact = basePool.filter((s) => s.difficulty === difficulty);
    if (exact.length > 0) return exact;
    if (strictDifficulty) return [];

    // Fallback to nearest available difficulty within the category/pool
    if (basePool.length === 0) return [];
    let minDiff = Infinity;
    for (const s of basePool) {
      const d = Math.abs((s.difficulty || 1) - difficulty);
      if (d < minDiff) minDiff = d;
    }
    return basePool.filter((s) => Math.abs((s.difficulty || 1) - difficulty) === minDiff);
  }

  if (Array.isArray(allowedDifficulties) && allowedDifficulties.length > 0) {
    const allowedSet = new Set(allowedDifficulties);
    const inBand = basePool.filter((s) => allowedSet.has(s.difficulty || 1));
    if (inBand.length > 0) return inBand;
    if (strictDifficulty) return [];

    // Fallback to nearest difficulty to the requested band so games never dead-end
    if (basePool.length === 0) return [];
    let minDiff = Infinity;
    for (const s of basePool) {
      const lvl = s.difficulty || 1;
      const d = Math.min(...allowedDifficulties.map((target) => Math.abs(lvl - target)));
      if (d < minDiff) minDiff = d;
    }
    return basePool.filter((s) => {
      const lvl = s.difficulty || 1;
      const d = Math.min(...allowedDifficulties.map((target) => Math.abs(lvl - target)));
      return d === minDiff;
    });
  }

  return basePool;
}

/**
 * Select one song for a turn or buffer bucket, honoring cross-game globalPlayedIds.
 * Recycles ONLY the specific filtered bucket when 100% of its matching tracks have been played.
 */
export function pickSongForBucket(
  allSongs,
  state,
  bucketKey = null,
  {
    category = null,
    difficulty = null,
    extraExcludeIds = null,
    globalPlayedIds = null,
    onBucketRecycled = null
  } = {}
) {
  const skippedAndExtra = new Set(state.skippedSongIds || []);
  if (extraExcludeIds) {
    for (const id of extraExcludeIds) skippedAndExtra.add(id);
  }

  const inGameExclude = new Set([...(state.playedSongIds || []), ...skippedAndExtra]);
  const globalList = Array.isArray(globalPlayedIds) ? globalPlayedIds : loadGlobalPlayedIds();
  const fullExclude = new Set([...inGameExclude, ...globalList]);

  const difficultyMode = state.settings?.difficultyMode || 'normal';
  const allowedDifficulties = getAllowedDifficulties(difficultyMode);

  const findPool = (exclude) => {
    if (state.mode === 'jeopardy' && category) {
      return {
        pool: getMatchingSongs(allSongs, { category, difficulty, excludeIds: exclude }),
        balanced: false,
        recycleLabel: category
      };
    }

    if (state.mode === 'sweep' && bucketKey) {
      const isDecade = state.settings.sweepBy === 'decades';
      const strictPool = getMatchingSongs(allSongs, {
        decades: state.settings.decades,
        genres: state.settings.genres,
        decade: isDecade ? bucketKey : null,
        genre: isDecade ? null : bucketKey,
        allowedDifficulties,
        excludeIds: exclude
      });
      if (strictPool.length > 0) {
        return { pool: strictPool, balanced: true, recycleLabel: bucketKey };
      }

      // Fallback: relax the secondary filter so a bucket doesn't dead-end early
      const relaxedPool = getMatchingSongs(allSongs, {
        decade: isDecade ? bucketKey : null,
        genre: isDecade ? null : bucketKey,
        allowedDifficulties,
        excludeIds: exclude
      });
      return { pool: relaxedPool, balanced: true, recycleLabel: bucketKey };
    }

    // Race mode (or Jeopardy Final Round)
    if (state.mode === 'race' && bucketKey && state.settings.decades.includes(bucketKey)) {
      const decPool = getMatchingSongs(allSongs, {
        decade: bucketKey,
        genres: state.settings.genres,
        allowedDifficulties,
        excludeIds: exclude
      });
      if (decPool.length > 0) {
        return { pool: decPool, balanced: true, recycleLabel: bucketKey };
      }
    }

    const anyPool = getMatchingSongs(allSongs, {
      decades: state.settings.decades,
      genres: state.settings.genres,
      allowedDifficulties: state.mode === 'jeopardy' ? null : allowedDifficulties,
      excludeIds: exclude
    });
    return {
      pool: anyPool,
      balanced: state.mode !== 'jeopardy',
      recycleLabel: state.mode === 'jeopardy' ? 'Final Round' : 'Race Pool'
    };
  };

  // Pass 1: exclude both current-game AND cross-game played songs
  const first = findPool(fullExclude);
  if (first.pool.length > 0) {
    return first.balanced
      ? pickBalancedFromPool(first.pool, difficultyMode)
      : pickRandom(first.pool);
  }

  // Pass 2: 100% of matching tracks in this bucket have been played across games — recycle this bucket only!
  let recycled = findPool(inGameExclude);
  if (recycled.pool.length === 0) {
    recycled = findPool(skippedAndExtra);
  }
  if (recycled.pool.length === 0) {
    return null;
  }

  const recycledIds = new Set(recycled.pool.map((s) => s.id));
  if (Array.isArray(globalPlayedIds)) {
    const filtered = globalPlayedIds.filter((id) => !recycledIds.has(id));
    globalPlayedIds.splice(0, globalPlayedIds.length, ...filtered);
  }
  removeGlobalPlayedIds(recycledIds);

  const label = category || bucketKey || recycled.recycleLabel || 'this category';
  onBucketRecycled?.(label);

  return recycled.balanced
    ? pickBalancedFromPool(recycled.pool, difficultyMode)
    : pickRandom(recycled.pool);
}

/**
 * Get active bucket keys for buffering and Sweep tracking.
 */
export function getActiveBuckets(state) {
  if (state.mode === 'jeopardy') {
    return state.settings.jeopardyCategories.slice(0, 4);
  }
  if (state.mode === 'sweep') {
    return state.settings.sweepBy === 'genres'
      ? [...state.settings.genres]
      : [...state.settings.decades];
  }
  return [...state.settings.decades];
}

/**
 * Count how many songs match the current setup filters.
 */
export function countAvailableSongs(allSongs, settings, mode) {
  if (mode === 'jeopardy') {
    return allSongs.filter((s) => settings.jeopardyCategories.includes(s.category)).length;
  }
  return getMatchingSongs(allSongs, {
    decades: settings.decades,
    genres: settings.genres,
    allowedDifficulties: getAllowedDifficulties(settings.difficultyMode || 'normal'),
    strictDifficulty: true
  }).length;
}

/**
 * Initialize a 4-column x 5-row Jeopardy board.
 */
export function initJeopardyBoard(categories) {
  return categories.slice(0, 4).map((category) => ({
    category,
    tiles: JEOPARDY_VALUES.map((value, idx) => ({
      value,
      difficulty: idx + 1,
      completed: false,
      winnerTeamId: null,
      songId: null
    }))
  }));
}

/**
 * Count remaining unplayed tiles on the Jeopardy board.
 */
export function getRemainingJeopardyTiles(board) {
  let count = 0;
  for (const col of board || []) {
    for (const tile of col.tiles || []) {
      if (!tile.completed) count++;
    }
  }
  return count;
}

/**
 * Helper to record a song ID as played (in-game + persistent cross-game history).
 */
export function markSongPlayed(state, songId, globalPlayedIds = null) {
  if (!songId) return;
  if (!state.playedSongIds.includes(songId)) {
    state.playedSongIds.push(songId);
  }
  if (Array.isArray(globalPlayedIds) && !globalPlayedIds.includes(songId)) {
    globalPlayedIds.push(songId);
  }
  addGlobalPlayedId(songId);
}

/**
 * Helper to record a skipped/bad-link song ID.
 */
export function markSongSkipped(state, songId) {
  if (!songId) return;
  if (!state.skippedSongIds.includes(songId)) {
    state.skippedSongIds.push(songId);
  }
}

/**
 * Advance active team index round-robin.
 */
export function advanceTurn(state) {
  if (!state.teams.length) return;
  state.activeTeamIndex = (state.activeTeamIndex + 1) % state.teams.length;
}

/**
 * Apply points for Race Mode, mark song played, check victory.
 */
export function applyRaceScore(state, points, globalPlayedIds = null) {
  const team = state.teams[state.activeTeamIndex];
  if (!team) return { won: false, winners: [] };

  const numericPoints = Number.isFinite(Number(points)) ? Math.round(Number(points)) : 0;
  team.score += numericPoints;
  markSongPlayed(state, state.currentTurn.songId, globalPlayedIds);

  const won = team.score >= state.settings.raceTarget;
  if (won) {
    state.winnerTeamIds = [team.id];
    state.gameActive = false;
  } else {
    advanceTurn(state);
  }

  state.currentTurn = createEmptyTurn();
  return { won, winners: state.winnerTeamIds };
}

/**
 * Apply points for Sweep Mode to active team's total and specific bucket, check victory.
 */
export function applySweepScore(state, bucketKey, points, globalPlayedIds = null) {
  const team = state.teams[state.activeTeamIndex];
  if (!team) return { won: false, winners: [] };

  const numericPoints = Number.isFinite(Number(points)) ? Math.round(Number(points)) : 0;
  const target = state.settings.sweepTarget;
  const prevBucket = team.buckets[bucketKey] || 0;
  const nextBucket = Math.max(0, prevBucket + numericPoints);

  team.buckets[bucketKey] = nextBucket;
  team.score += numericPoints;
  markSongPlayed(state, state.currentTurn.songId, globalPlayedIds);

  const activeBuckets = getActiveBuckets(state);
  const won = activeBuckets.length > 0 && activeBuckets.every((b) => (team.buckets[b] || 0) >= target);

  if (won) {
    state.winnerTeamIds = [team.id];
    state.gameActive = false;
  } else {
    advanceTurn(state);
  }

  state.currentTurn = createEmptyTurn();
  return { won, winners: state.winnerTeamIds };
}

/**
 * Apply Jeopardy tile scoring (supports active team award, miss deduction, and Steal).
 */
export function applyJeopardyScore(state, { tileCol, tileRow, adjustments = {}, winnerTeamId = null }, globalPlayedIds = null) {
  for (const team of state.teams) {
    const delta = Number(adjustments[team.id] || 0);
    if (Number.isFinite(delta) && delta !== 0) {
      team.score += Math.round(delta);
    }
    if (winnerTeamId && team.id === winnerTeamId) {
      team.tilesWon = (team.tilesWon || 0) + 1;
    }
  }

  const col = state.jeopardyBoard[tileCol];
  if (col && col.tiles[tileRow]) {
    col.tiles[tileRow].completed = true;
    col.tiles[tileRow].winnerTeamId = winnerTeamId || null;
    col.tiles[tileRow].songId = state.currentTurn.songId || null;
  }

  markSongPlayed(state, state.currentTurn.songId, globalPlayedIds);

  if (winnerTeamId) {
    const winnerIdx = state.teams.findIndex((t) => t.id === winnerTeamId);
    if (winnerIdx >= 0) {
      state.activeTeamIndex = winnerIdx;
    } else {
      advanceTurn(state);
    }
  } else {
    advanceTurn(state);
  }

  const remaining = getRemainingJeopardyTiles(state.jeopardyBoard);
  state.currentTurn = createEmptyTurn();
  return { remaining };
}

/**
 * Compute max allowed Final Jeopardy wager for a team.
 */
export function getMaxFinalWager(team) {
  return Math.max(team?.score || 0, 500);
}

/**
 * Apply Final Jeopardy wagers and determine winning team(s).
 */
export function applyFinalJeopardyScores(state, wagers = {}, results = {}, globalPlayedIds = null) {
  for (const team of state.teams) {
    const maxWager = getMaxFinalWager(team);
    const raw = Number(wagers[team.id] ?? 0);
    const wager = Math.max(0, Math.min(maxWager, Number.isFinite(raw) ? Math.round(raw) : 0));
    const outcome = results[team.id];
    if (outcome === 'correct') {
      team.score += wager;
    } else if (outcome === 'wrong') {
      team.score -= wager;
    }
  }

  markSongPlayed(state, state.currentTurn.songId, globalPlayedIds);
  const winners = computeTopWinners(state.teams);
  state.winnerTeamIds = winners;
  state.gameActive = false;
  state.finalRound.active = false;
  state.currentTurn = createEmptyTurn();
  return winners;
}

/**
 * Find highest-scoring team ID(s) (handles ties).
 */
export function computeTopWinners(teams) {
  if (!teams || teams.length === 0) return [];
  const maxScore = Math.max(...teams.map((t) => t.score));
  return teams.filter((t) => t.score === maxScore).map((t) => t.id);
}

/**
 * Format the year tolerance range reminder for the Reveal card.
 */
export function getYearToleranceRange(year, tolerance = 1) {
  const tol = Math.max(0, Math.min(2, Number(tolerance) || 0));
  const min = year - tol;
  const max = year + tol;
  if (tol === 0) {
    return { min: year, max: year, label: `Exact year (${year})` };
  }
  return {
    min,
    max,
    label: `±${tol} ${tol === 1 ? 'year' : 'years'} (Accept ${min}–${max})`
  };
}
