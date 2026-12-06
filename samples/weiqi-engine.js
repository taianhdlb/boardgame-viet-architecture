// Authoritative Weiqi (Go / Cờ Vây) Rule Engine — zero DOM/framework dependencies.
// Shared identically between client (practice/UI) and server (tien-len-backend/src/engines/weiqi/engine.js).
// Implements full rules per "Nhập Môn Cờ Vây":
//  - 9x9, 13x13, and 19x19 intersections (default 19x19 = 361 intersections, 9 Hoshi star points)
//  - Handicap stones (2..9 stones on standard star points; White plays first, Komi 0.5)
//  - Liberties (Khí), connected chains, immediate enemy capture (Ăn quân), no suicide (Cấm tự sát)
//  - Simple Ko & Positional Superko (Luật Cướp — không ăn lại ngay lập tức)
//  - Double-pass Scoring phase with interactive dead-stone agreement & Japanese/Chinese scoring + Komi

export const BOARD_SIZES = Object.freeze([9, 13, 19]);
export const DEFAULT_BOARD_SIZE = 19;
export const DEFAULT_KOMI = 6.5;
export const GTP_COLS = 'ABCDEFGHJKLMNOPQRST'; // Standard Go notation skips 'I'
export const MAX_MOVES = 600;

export function otherSide(side) {
  return side === 'b' ? 'w' : 'b';
}

export function normalizeBoardSize(size) {
  const n = Number(size);
  return BOARD_SIZES.includes(n) ? n : DEFAULT_BOARD_SIZE;
}

export function normalizeHandicap(handicap, size = DEFAULT_BOARD_SIZE) {
  const n = Math.floor(Number(handicap) || 0);
  if (n < 2) return 0;
  const max = size === 9 ? 5 : 9;
  return Math.min(max, n);
}

export function defaultKomiFor(handicap, scoringRule = 'japanese') {
  if (handicap >= 2) return 0.5;
  return scoringRule === 'chinese' ? 7.5 : DEFAULT_KOMI;
}

export function posToRowCol(pos, size) {
  return [Math.floor(pos / size), pos % size];
}

export function rowColToPos(row, col, size) {
  if (row < 0 || row >= size || col < 0 || col >= size) return -1;
  return row * size + col;
}

export function posToCoord(pos, size) {
  if (!Number.isInteger(pos) || pos < 0 || pos >= size * size) return 'pass';
  const r = Math.floor(pos / size);
  const c = pos % size;
  return `${GTP_COLS[c]}${size - r}`;
}

export function coordToPos(coord, size) {
  if (typeof coord !== 'string') return -1;
  const clean = coord.trim().toUpperCase();
  if (!clean || clean === 'PASS' || clean === 'RESIGN') return -1;
  const m = /^([A-HJ-T])(\d{1,2})$/.exec(clean);
  if (!m) return -1;
  const col = GTP_COLS.indexOf(m[1]);
  const rank = Number(m[2]);
  if (col < 0 || col >= size || rank < 1 || rank > size) return -1;
  const row = size - rank;
  return row * size + col;
}

export function starPoints(size) {
  if (size === 19) {
    const pts = [];
    for (const r of [3, 9, 15]) {
      for (const c of [3, 9, 15]) pts.push(r * 19 + c);
    }
    return pts;
  }
  if (size === 13) {
    return [3 * 13 + 3, 3 * 13 + 9, 6 * 13 + 6, 9 * 13 + 3, 9 * 13 + 9];
  }
  return [2 * 9 + 2, 2 * 9 + 6, 4 * 9 + 4, 6 * 9 + 2, 6 * 9 + 6];
}

export function handicapPositions(size, count) {
  const n = normalizeHandicap(count, size);
  if (n < 2) return [];
  const lo = size === 9 ? 2 : 3;
  const hi = size - 1 - lo;
  const mid = (size - 1) / 2;
  const tr = lo * size + hi;
  const bl = hi * size + lo;
  const br = hi * size + hi;
  const tl = lo * size + lo;
  const ct = mid * size + mid;
  const ml = mid * size + lo;
  const mr = mid * size + hi;
  const mt = lo * size + mid;
  const mb = hi * size + mid;

  const map = {
    2: [tr, bl],
    3: [tr, bl, br],
    4: [tr, bl, br, tl],
    5: [tr, bl, br, tl, ct],
    6: [tr, bl, br, tl, ml, mr],
    7: [tr, bl, br, tl, ml, mr, ct],
    8: [tr, bl, br, tl, ml, mr, mt, mb],
    9: [tr, bl, br, tl, ml, mr, mt, mb, ct]
  };
  return map[n] || [];
}

export function neighbors(pos, size) {
  const r = Math.floor(pos / size);
  const c = pos % size;
  const out = [];
  if (r > 0) out.push(pos - size);
  if (r < size - 1) out.push(pos + size);
  if (c > 0) out.push(pos - 1);
  if (c < size - 1) out.push(pos + 1);
  return out;
}

export function boardKey(board) {
  let out = '';
  for (let i = 0; i < board.length; i++) {
    out += board[i] === 'b' ? 'b' : board[i] === 'w' ? 'w' : '.';
  }
  return out;
}

export function parseBoardText(rows) {
  const lines = Array.isArray(rows) ? rows : String(rows).trim().split(/\s+/);
  const size = lines.length;
  const board = new Array(size * size).fill(null);
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const ch = lines[r][c];
      if (ch === 'B' || ch === 'b' || ch === 'X' || ch === 'x') board[r * size + c] = 'b';
      else if (ch === 'W' || ch === 'w' || ch === 'O' || ch === 'o') board[r * size + c] = 'w';
    }
  }
  return { board, size };
}

export function getGroup(board, size, startPos) {
  const color = board[startPos];
  if (!color) return { color: null, stones: [], liberties: new Set() };
  const visited = new Set([startPos]);
  const stones = [];
  const liberties = new Set();
  const queue = [startPos];
  while (queue.length) {
    const cur = queue.pop();
    stones.push(cur);
    for (const nb of neighbors(cur, size)) {
      const cell = board[nb];
      if (cell === null) liberties.add(nb);
      else if (cell === color && !visited.has(nb)) {
        visited.add(nb);
        queue.push(nb);
      }
    }
  }
  return { color, stones, liberties };
}

export function findAtariStones(board, size) {
  const seen = new Uint8Array(board.length);
  const atari = [];
  for (let i = 0; i < board.length; i++) {
    if (!board[i] || seen[i]) continue;
    const g = getGroup(board, size, i);
    for (const s of g.stones) seen[s] = 1;
    if (g.liberties.size === 1) {
      for (const s of g.stones) atari.push(s);
    }
  }
  return atari;
}

export function simulateMove(board, size, pos, color, { koPoint = null, historySet = null } = {}) {
  if (!Number.isInteger(pos) || pos < 0 || pos >= size * size) {
    return { ok: false, error: 'Tọa độ không hợp lệ.' };
  }
  if (board[pos] !== null) {
    return { ok: false, error: 'Giao điểm này đã có quân.' };
  }
  if (koPoint !== null && pos === koPoint) {
    return { ok: false, error: 'Phạm luật Cướp (Ko): không được ăn lại ngay, hãy đi nước khác trước.' };
  }

  const next = board.slice();
  next[pos] = color;
  const opp = otherSide(color);
  const captured = [];
  const checkedEnemy = new Set();

  for (const nb of neighbors(pos, size)) {
    if (next[nb] !== opp || checkedEnemy.has(nb)) continue;
    const group = getGroup(next, size, nb);
    for (const s of group.stones) checkedEnemy.add(s);
    if (group.liberties.size === 0) {
      for (const s of group.stones) {
        next[s] = null;
        captured.push(s);
      }
    }
  }

  const ownGroup = getGroup(next, size, pos);
  if (ownGroup.liberties.size === 0) {
    return { ok: false, error: 'Nước tự sát (không còn khí) bị cấm.' };
  }

  const key = boardKey(next);
  if (historySet && historySet.has(key)) {
    return { ok: false, error: 'Phạm luật Cướp / lặp thế cờ (Superko).' };
  }

  // Detect simple Ko: captured exactly 1 stone, and placed stone is alone with 1 liberty at that spot.
  let nextKo = null;
  if (captured.length === 1 && ownGroup.stones.length === 1 && ownGroup.liberties.size === 1) {
    const onlyLib = ownGroup.liberties.values().next().value;
    if (onlyLib === captured[0]) nextKo = captured[0];
  }

  return { ok: true, board: next, captured, koPoint: nextKo, key };
}

export function getLegalMoves(state, color = state.turnColor) {
  const size = state.boardSize || DEFAULT_BOARD_SIZE;
  const historySet = Array.isArray(state.positionHistory) ? new Set(state.positionHistory) : null;
  const moves = [];
  for (let pos = 0; pos < size * size; pos++) {
    if (state.board[pos] !== null) continue;
    const res = simulateMove(state.board, size, pos, color, { koPoint: state.koPoint, historySet });
    if (res.ok) moves.push(pos);
  }
  return moves;
}

// Heuristic dead-stone suggestion when double-pass enters SCORING (players can always toggle any group).
export function estimateDeadStones(board, size) {
  const seen = new Uint8Array(board.length);
  const dead = new Set();
  for (let i = 0; i < board.length; i++) {
    if (!board[i] || seen[i]) continue;
    const g = getGroup(board, size, i);
    for (const s of g.stones) seen[s] = 1;
    // A single isolated stone or tiny 2-stone group with <= 1 liberty completely enclosed by enemy stones
    if (g.stones.length <= 2 && g.liberties.size <= 1) {
      let friendlyAround = 0;
      let enemyAround = 0;
      for (const lib of g.liberties) {
        for (const nb of neighbors(lib, size)) {
          if (board[nb] === g.color && !g.stones.includes(nb)) friendlyAround++;
          else if (board[nb] === otherSide(g.color)) enemyAround++;
        }
      }
      if (friendlyAround === 0 && enemyAround >= 2) {
        for (const s of g.stones) dead.add(s);
      }
    }
  }
  return [...dead].sort((a, b) => a - b);
}

export function computeScore(board, size, {
  captures = { b: 0, w: 0 },
  deadStones = [],
  komi = DEFAULT_KOMI,
  scoringRule = 'japanese'
} = {}) {
  const deadSet = new Set(deadStones || []);
  const effective = board.slice();
  const deadBySide = { b: 0, w: 0 };

  for (const pos of deadSet) {
    if (effective[pos] === 'b') { deadBySide.b++; effective[pos] = null; }
    else if (effective[pos] === 'w') { deadBySide.w++; effective[pos] = null; }
  }

  const stones = { b: 0, w: 0 };
  for (let i = 0; i < effective.length; i++) {
    if (effective[i] === 'b') stones.b++;
    else if (effective[i] === 'w') stones.w++;
  }

  const territory = { b: 0, w: 0 };
  const territoryMap = new Array(effective.length).fill(null);
  const visited = new Uint8Array(effective.length);

  for (let i = 0; i < effective.length; i++) {
    if (effective[i] !== null || visited[i]) continue;
    const region = [];
    const queue = [i];
    visited[i] = 1;
    let touchesB = false;
    let touchesW = false;
    while (queue.length) {
      const cur = queue.pop();
      region.push(cur);
      for (const nb of neighbors(cur, size)) {
        const cell = effective[nb];
        if (cell === 'b') touchesB = true;
        else if (cell === 'w') touchesW = true;
        else if (!visited[nb]) {
          visited[nb] = 1;
          queue.push(nb);
        }
      }
    }
    if (touchesB && !touchesW) {
      territory.b += region.length;
      for (const p of region) territoryMap[p] = 'b';
    } else if (touchesW && !touchesB) {
      territory.w += region.length;
      for (const p of region) territoryMap[p] = 'w';
    }
  }

  const rule = scoringRule === 'chinese' ? 'chinese' : 'japanese';
  const blackTotal = rule === 'chinese'
    ? stones.b + territory.b
    : territory.b + (captures.b || 0) + deadBySide.w;
  const whiteTotal = rule === 'chinese'
    ? stones.w + territory.w + komi
    : territory.w + (captures.w || 0) + deadBySide.b + komi;

  const diff = Math.round((blackTotal - whiteTotal) * 10) / 10;
  const winnerSide = diff > 0 ? 'b' : diff < 0 ? 'w' : null;

  return {
    rule,
    komi,
    territory,
    stones,
    captures: { b: captures.b || 0, w: captures.w || 0 },
    dead: deadBySide,
    total: {
      b: Math.round(blackTotal * 10) / 10,
      w: Math.round(whiteTotal * 10) / 10
    },
    margin: Math.abs(diff),
    winnerSide,
    territoryMap
  };
}

export function createPosition({
  boardSize = DEFAULT_BOARD_SIZE,
  handicap = 0,
  scoringRule = 'japanese',
  komi
} = {}) {
  const size = normalizeBoardSize(boardSize);
  const hcp = normalizeHandicap(handicap, size);
  const rule = scoringRule === 'chinese' ? 'chinese' : 'japanese';
  const finalKomi = Number.isFinite(Number(komi)) ? Number(komi) : defaultKomiFor(hcp, rule);
  const board = new Array(size * size).fill(null);
  const hcpCoords = handicapPositions(size, hcp);
  for (const pos of hcpCoords) board[pos] = 'b';
  const startKey = boardKey(board);

  return {
    boardSize: size,
    handicap: hcp,
    scoringRule: rule,
    komi: finalKomi,
    board,
    turnColor: hcp >= 2 ? 'w' : 'b',
    captures: { b: 0, w: 0 },
    koPoint: null,
    consecutivePasses: 0,
    lastMove: null,
    moveList: [],
    positionHistory: [startKey],
    atariStones: [],
    deadStones: [],
    scoreAccepted: { b: false, w: false },
    score: null
  };
}

export function createRoomState(id, rules = {}) {
  const boardSize = normalizeBoardSize(rules.boardSize);
  const handicap = normalizeHandicap(rules.handicap, boardSize);
  const scoringRule = rules.scoringRule === 'chinese' ? 'chinese' : 'japanese';
  const komi = Number.isFinite(Number(rules.komi)) ? Number(rules.komi) : defaultKomiFor(handicap, scoringRule);
  const pos = createPosition({ boardSize, handicap, scoringRule, komi });
  return {
    id,
    game: 'weiqi',
    status: 'WAITING',
    version: 0,
    players: [],
    rules: { boardSize, handicap, scoringRule, komi },
    ...pos,
    currentTurn: 0,
    turnNumber: 0,
    winnerId: null,
    winReason: null,
    logs: []
  };
}

function addLog(state, text) {
  state.logs = [...(state.logs || []).slice(-79), { id: `${Date.now()}-${state.version}-${Math.random().toString(36).slice(2, 6)}`, text }];
}

function finishByScore(state) {
  const score = computeScore(state.board, state.boardSize, {
    captures: state.captures,
    deadStones: state.deadStones,
    komi: state.komi,
    scoringRule: state.scoringRule
  });
  state.score = score;
  state.status = 'FINISHED';
  state.winReason = score.winnerSide ? 'SCORE' : 'DRAW';
  const winPlayer = score.winnerSide ? state.players.find((p) => p.side === score.winnerSide) : null;
  state.winnerId = winPlayer?.id || null;
  addLog(state, score.winnerSide
    ? [
        `Tính điểm: Đen ${score.total.b} – Trắng ${score.total.w} (Komi ${score.komi}). ${score.winnerSide === 'b' ? 'Đen' : 'Trắng'} thắng ${score.margin} mục!`,
        `Score: Black ${score.total.b} – White ${score.total.w} (Komi ${score.komi}). ${score.winnerSide === 'b' ? 'Black' : 'White'} wins by ${score.margin}!`
      ]
    : ['Ván cờ hòa điểm.', 'Game drawn by score.']);
}

export function reduce(state, action, actorId) {
  if (!state || !action?.type) return { ok: false, error: 'Thao tác không hợp lệ.' };

  if (action.type === 'JOIN') {
    if (state.status !== 'WAITING') return { ok: false, error: 'Ván cờ đã bắt đầu.' };
    if (state.players.some((p) => p.id === actorId)) return { ok: true, state };
    const active = state.players.filter((p) => !p.left);
    if (active.length >= 2) return { ok: false, error: 'Phòng đã đủ 2 kỳ thủ.' };
    const side = active.some((p) => p.side === 'b') ? 'w' : 'b';
    const next = structuredClone(state);
    next.players.push({
      id: actorId,
      name: String(action.name || 'Kỳ thủ').trim().slice(0, 20) || 'Kỳ thủ',
      side,
      isBot: Boolean(action.isBot),
      botDifficulty: action.botDifficulty || null,
      left: false
    });
    next.version++;
    return { ok: true, state: next };
  }

  if (action.type === 'LEAVE') {
    const idx = state.players.findIndex((p) => p.id === actorId);
    if (idx < 0) return { ok: true, state };
    const next = structuredClone(state);
    if (next.status === 'WAITING') {
      next.players.splice(idx, 1);
      if (next.players[0]) next.players[0].side = 'b';
    } else if (next.status === 'PLAYING' || next.status === 'SCORING') {
      next.players[idx].left = true;
      const other = next.players.find((p) => p.id !== actorId && !p.left);
      next.status = 'FINISHED';
      next.winnerId = other?.id || null;
      next.winReason = 'LAST_STANDING';
      addLog(next, [`${next.players[idx].name} rời bàn.`, `${next.players[idx].name} left the match.`]);
    }
    next.version++;
    return { ok: true, state: next };
  }

  if (action.type === 'SET_RULES') {
    if (state.status !== 'WAITING') return { ok: false, error: 'Chỉ đổi luật khi ở phòng chờ.' };
    const host = state.players.find((p) => !p.left);
    if (host && host.id !== actorId) return { ok: false, error: 'Chỉ chủ phòng mới đổi được luật.' };
    const next = structuredClone(state);
    const boardSize = action.boardSize !== undefined ? normalizeBoardSize(action.boardSize) : next.rules.boardSize;
    const handicap = action.handicap !== undefined ? normalizeHandicap(action.handicap, boardSize) : normalizeHandicap(next.rules.handicap, boardSize);
    const scoringRule = action.scoringRule === 'chinese' ? 'chinese' : action.scoringRule === 'japanese' ? 'japanese' : next.rules.scoringRule;
    const komi = action.komi !== undefined && Number.isFinite(Number(action.komi))
      ? Number(action.komi)
      : defaultKomiFor(handicap, scoringRule);
    next.rules = { boardSize, handicap, scoringRule, komi };
    Object.assign(next, createPosition(next.rules));
    next.version++;
    return { ok: true, state: next };
  }

  if (action.type === 'START') {
    const active = state.players.filter((p) => !p.left);
    if (active.length !== 2) return { ok: false, error: 'Cần đủ 2 kỳ thủ để khai cuộc.' };
    if (state.status !== 'WAITING' && state.status !== 'FINISHED') {
      return { ok: false, error: 'Ván đấu đang diễn ra.' };
    }
    const next = structuredClone(state);
    // Swap colors on rematch
    if (state.status === 'FINISHED') {
      for (const p of next.players) p.side = otherSide(p.side);
    } else {
      next.players[0].side = 'b';
      next.players[1].side = 'w';
    }
    Object.assign(next, createPosition(next.rules));
    next.status = 'PLAYING';
    next.turnNumber = 0;
    next.winnerId = null;
    next.winReason = null;
    next.currentTurn = next.players.findIndex((p) => p.side === next.turnColor);
    next.logs = [];
    const first = next.players[next.currentTurn];
    addLog(next, [
      `Khai cuộc Cờ Vây ${next.boardSize}×${next.boardSize}${next.handicap >= 2 ? ` (chấp ${next.handicap} quân)` : ` (Komi ${next.komi})`}. ${first?.name} đi trước.`,
      `Weiqi ${next.boardSize}×${next.boardSize} started${next.handicap >= 2 ? ` (${next.handicap}-stone handicap)` : ` (Komi ${next.komi})`}. ${first?.name} to play.`
    ]);
    next.version++;
    return { ok: true, state: next };
  }

  if (action.type === 'RESIGN') {
    if (state.status !== 'PLAYING' && state.status !== 'SCORING') return { ok: false, error: 'Ván cờ đã kết thúc.' };
    const me = state.players.find((p) => p.id === actorId);
    if (!me) return { ok: false, error: 'Không thuộc bàn đấu.' };
    const other = state.players.find((p) => p.id !== actorId);
    const next = structuredClone(state);
    next.status = 'FINISHED';
    next.winnerId = other?.id || null;
    next.winReason = 'RESIGN';
    addLog(next, [`${me.name} xin thua.`, `${me.name} resigned.`]);
    next.version++;
    return { ok: true, state: next };
  }

  if (state.status === 'SCORING') {
    const me = state.players.find((p) => p.id === actorId);
    if (!me) return { ok: false, error: 'Không thuộc bàn đấu.' };

    if (action.type === 'TOGGLE_DEAD') {
      const pos = Number(action.pos);
      if (!Number.isInteger(pos) || pos < 0 || pos >= state.board.length || !state.board[pos]) {
        return { ok: false, error: 'Hãy chọn một quân cờ trên bàn để đánh dấu sống/chết.' };
      }
      const next = structuredClone(state);
      const group = getGroup(next.board, next.boardSize, pos);
      const deadSet = new Set(next.deadStones || []);
      const isMarked = deadSet.has(pos);
      for (const s of group.stones) {
        if (isMarked) deadSet.delete(s);
        else deadSet.add(s);
      }
      next.deadStones = [...deadSet].sort((a, b) => a - b);
      next.scoreAccepted = { b: false, w: false };
      next.score = computeScore(next.board, next.boardSize, {
        captures: next.captures,
        deadStones: next.deadStones,
        komi: next.komi,
        scoringRule: next.scoringRule
      });
      next.version++;
      return { ok: true, state: next };
    }

    if (action.type === 'RESUME_PLAY') {
      const next = structuredClone(state);
      next.status = 'PLAYING';
      next.consecutivePasses = 0;
      next.deadStones = [];
      next.scoreAccepted = { b: false, w: false };
      next.score = null;
      addLog(next, [`${me.name} yêu cầu đánh tiếp.`, `${me.name} resumed play.`]);
      next.version++;
      return { ok: true, state: next };
    }

    if (action.type === 'ACCEPT_SCORE') {
      const next = structuredClone(state);
      next.scoreAccepted = { ...(next.scoreAccepted || { b: false, w: false }), [me.side]: true };
      const opponent = next.players.find((p) => p.id !== actorId);
      if (opponent?.isBot) next.scoreAccepted[opponent.side] = true;
      if (next.scoreAccepted.b && next.scoreAccepted.w) {
        finishByScore(next);
      }
      next.version++;
      return { ok: true, state: next };
    }

    return { ok: false, error: 'Thao tác không hợp lệ trong giai đoạn tính điểm.' };
  }

  if (state.status !== 'PLAYING') {
    return { ok: false, error: 'Ván đấu chưa bắt đầu hoặc đã kết thúc.' };
  }

  const active = state.players[state.currentTurn];
  if (!active || active.id !== actorId) {
    return { ok: false, error: 'Chưa tới lượt của bạn.' };
  }

  if (action.type === 'PASS') {
    const next = structuredClone(state);
    next.consecutivePasses = (next.consecutivePasses || 0) + 1;
    next.koPoint = null;
    next.turnNumber++;
    next.lastMove = { type: 'PASS', side: active.side };
    next.moveList = [...(next.moveList || []), { color: active.side, coord: 'pass', pos: -1 }];
    addLog(next, [`${active.name} bỏ lượt (Pass).`, `${active.name} passed.`]);

    if (next.consecutivePasses >= 2 || next.turnNumber >= MAX_MOVES) {
      next.status = 'SCORING';
      next.deadStones = estimateDeadStones(next.board, next.boardSize);
      next.scoreAccepted = { b: false, w: false };
      next.score = computeScore(next.board, next.boardSize, {
        captures: next.captures,
        deadStones: next.deadStones,
        komi: next.komi,
        scoringRule: next.scoringRule
      });
      addLog(next, [
        'Cả hai bên đã bỏ lượt — chạm quân chết nếu có rồi bấm Xác nhận tính điểm.',
        'Both players passed — mark any dead groups, then confirm scoring.'
      ]);
      // If both players are bots, finalize immediately
      if (next.players.every((p) => p.isBot)) {
        next.scoreAccepted = { b: true, w: true };
        finishByScore(next);
      }
    } else {
      next.turnColor = otherSide(active.side);
      next.currentTurn = next.players.findIndex((p) => p.side === next.turnColor);
    }
    next.version++;
    return { ok: true, state: next };
  }

  if (action.type === 'PLAY') {
    const pos = Number(action.pos);
    const historySet = new Set(state.positionHistory || []);
    const res = simulateMove(state.board, state.boardSize, pos, active.side, {
      koPoint: state.koPoint,
      historySet
    });
    if (!res.ok) return res;

    const next = structuredClone(state);
    next.board = res.board;
    next.koPoint = res.koPoint;
    next.consecutivePasses = 0;
    next.turnNumber++;
    if (res.captured.length > 0) {
      next.captures[active.side] = (next.captures[active.side] || 0) + res.captured.length;
    }
    const coord = posToCoord(pos, next.boardSize);
    next.lastMove = { type: 'PLAY', side: active.side, pos, coord, captured: res.captured.length };
    next.moveList = [...(next.moveList || []), { color: active.side, coord, pos }];
    next.positionHistory = [...(next.positionHistory || []), res.key];
    next.atariStones = findAtariStones(next.board, next.boardSize);

    if (res.captured.length > 0) {
      addLog(next, [
        `${active.name} đặt ${coord}, ăn ${res.captured.length} quân!`,
        `${active.name} played ${coord}, capturing ${res.captured.length}!`
      ]);
    }

    if (next.turnNumber >= MAX_MOVES) {
      next.status = 'SCORING';
      next.deadStones = estimateDeadStones(next.board, next.boardSize);
      next.scoreAccepted = { b: false, w: false };
      next.score = computeScore(next.board, next.boardSize, {
        captures: next.captures,
        deadStones: next.deadStones,
        komi: next.komi,
        scoringRule: next.scoringRule
      });
    } else {
      next.turnColor = otherSide(active.side);
      next.currentTurn = next.players.findIndex((p) => p.side === next.turnColor);
    }
    next.version++;
    return { ok: true, state: next };
  }

  return { ok: false, error: 'Thao tác Cờ Vây không được hỗ trợ.' };
}

export function toPublicView(state) {
  if (!state) return null;
  const { positionHistory, ...pub } = state;
  return {
    ...pub,
    historyCount: positionHistory?.length || 0
  };
}
