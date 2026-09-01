/** @typedef {Array<number>} CellRow */
/** @typedef {Array<CellRow>} Board */

const canvas = document.querySelector('#game');
const ctx = canvas.getContext('2d');
const nextCanvas = document.querySelector('#next');
const nextCtx = nextCanvas.getContext('2d');

const scoreEl = document.querySelector('#score');
const levelEl = document.querySelector('#level');
const linesEl = document.querySelector('#lines');
const messageEl = document.querySelector('#message');
const startButton = document.querySelector('#start-btn');

const BOARD_W = 10;
const BOARD_H = 20;
const CELL = 30;
const BOARD_WIDTH_PX = BOARD_W * CELL;
const BOARD_HEIGHT_PX = BOARD_H * CELL;
const HARD_DROP_SCORE_PER_CELL = 2;
const DROP_INTERVAL_BASE_MS = 750;
const DROP_INTERVAL_STEP_MS = 60;
const DROP_INTERVAL_MIN_MS = 120;

const SHAPES = [
  [[1, 1, 1, 1]],
  [[1, 1], [1, 1]],
  [[0, 1, 0], [1, 1, 1]],
  [[1, 0, 0], [1, 1, 1]],
  [[0, 0, 1], [1, 1, 1]],
  [[0, 1, 1], [1, 1, 0]],
  [[1, 1, 0], [0, 1, 1]],
];

const COLORS = ['#22d3ee', '#facc15', '#a78bfa', '#60a5fa', '#fb923c', '#4ade80', '#f472b6'];

/** @type {{x:number,y:number,shape:number[][],color:string,id:number}|null} */
let activePiece = null;
/** @type {{x:number,y:number,shape:number[][],color:string,id:number}|null} */
let nextPiece = null;
/** @type {Board} */
let board = [];
let score = 0;
let lines = 0;
let level = 1;
/** @type {'ready'|'playing'|'over'} */
let mode = 'ready';
let dropCarry = 0;
let rafId = 0;

let rngIndex = 0;

function createBoard() {
  board = Array.from({ length: BOARD_H }, () => Array(BOARD_W).fill(0));
}

function randomPieceIndex() {
  const value = (rngIndex * 13 + 7) % SHAPES.length;
  rngIndex = (rngIndex + 1) % 9999;
  return value;
}

function cloneShape(shape) {
  return shape.map((row) => [...row]);
}

function makePiece() {
  const index = randomPieceIndex();
  return {
    x: 3,
    y: 0,
    id: index,
    color: COLORS[index],
    shape: cloneShape(SHAPES[index]),
  };
}

function reset() {
  createBoard();
  score = 0;
  lines = 0;
  level = 1;
  dropCarry = 0;
  rngIndex = 0;
  activePiece = makePiece();
  nextPiece = makePiece();
  mode = 'ready';
  messageEl.textContent = 'Enter 또는 게임 시작 버튼으로 시작하세요.';
  startButton.textContent = '게임 시작';
  draw();
}

function spawn() {
  if (!nextPiece) {
    nextPiece = makePiece();
  }
  activePiece = { ...nextPiece, x: 3, y: 0, shape: cloneShape(nextPiece.shape) };
  nextPiece = makePiece();

  if (collides(activePiece)) {
    mode = 'over';
    messageEl.textContent = '게임오버: Enter 또는 R, 시작 버튼으로 재시작';
    return false;
  }
  return true;
}

function start() {
  cancelAnimationFrame(rafId);
  reset();
  if (!spawn()) {
    return;
  }
  mode = 'playing';
  startButton.textContent = '재시작';
  messageEl.textContent = '블록을 내려놓고 줄을 지우세요.';
  loop(performance.now());
}

function startFrame(tick) {
  let lastTick = tick;

  const step = (now) => {
    const delta = now - lastTick;
    lastTick = now;
    tickGame(delta);
    draw();
    if (mode === 'playing') {
      rafId = requestAnimationFrame(step);
    }
  };

  step(tick);
}

function loop(ts) {
  startFrame(ts);
}

function gameDropInterval(currentLevel = level) {
  const normalizedLevel = Math.max(1, currentLevel);
  return Math.max(DROP_INTERVAL_MIN_MS, DROP_INTERVAL_BASE_MS - (normalizedLevel - 1) * DROP_INTERVAL_STEP_MS);
}

function canPlace(piece, x, y, shape) {
  const matrix = shape || piece.shape;
  return !matrix.some((row, py) =>
    row.some((filled, px) => {
      if (!filled) {
        return false;
      }
      const bx = x + px;
      const by = y + py;

      if (bx < 0 || bx >= BOARD_W || by >= BOARD_H) {
        return true;
      }

      if (by < 0) {
        return false;
      }

      return board[by][bx] !== 0;
    })
  );
}

function rotateShape(shape) {
  const h = shape.length;
  const w = shape[0].length;
  const out = Array.from({ length: w }, () => Array(h).fill(0));
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      out[x][h - y - 1] = shape[y][x];
    }
  }
  return out;
}

function rotatePiece() {
  if (mode !== 'playing' || !activePiece) {
    return;
  }
  const rotated = rotateShape(activePiece.shape);
  if (canPlace(activePiece, activePiece.x, activePiece.y, rotated)) {
    activePiece.shape = rotated;
  } else if (canPlace(activePiece, activePiece.x - 1, activePiece.y, rotated)) {
    activePiece.x -= 1;
    activePiece.shape = rotated;
  } else if (canPlace(activePiece, activePiece.x + 1, activePiece.y, rotated)) {
    activePiece.x += 1;
    activePiece.shape = rotated;
  }
}

function applyHardDropScore(distance) {
  if (distance > 0) {
    score += distance * HARD_DROP_SCORE_PER_CELL;
  }
}

function applyLineClearScore(removedLines) {
  if (removedLines <= 0) {
    return;
  }

  const base = [0, 100, 300, 500, 800];
  score += base[removedLines] * level;
}

function hardDrop() {
  if (mode !== 'playing' || !activePiece) {
    return;
  }

  let distance = 0;
  while (canPlace(activePiece, activePiece.x, activePiece.y + 1, activePiece.shape)) {
    activePiece.y += 1;
    distance += 1;
  }
  applyHardDropScore(distance);
  lockPiece();
}

function movePiece(dx) {
  if (mode !== 'playing' || !activePiece) {
    return;
  }
  if (canPlace(activePiece, activePiece.x + dx, activePiece.y, activePiece.shape)) {
    activePiece.x += dx;
  }
}

function softDrop() {
  if (mode !== 'playing' || !activePiece) {
    return;
  }
  if (canPlace(activePiece, activePiece.x, activePiece.y + 1, activePiece.shape)) {
    activePiece.y += 1;
    score += 1;
  } else {
    lockPiece();
  }
}

function lockPiece() {
  if (!activePiece) {
    return;
  }

  activePiece.shape.forEach((row, py) => {
    row.forEach((filled, px) => {
      if (!filled) {
        return;
      }
      const bx = activePiece.x + px;
      const by = activePiece.y + py;
      if (by < 0 || by >= BOARD_H || bx < 0 || bx >= BOARD_W) {
        return;
      }
      board[by][bx] = activePiece.id + 1;
    });
  });

  const removed = clearFullLines();
  if (removed > 0) {
    applyLineClearScore(removed);
    lines += removed;
    level = 1 + Math.floor(lines / 10);
  }

  if (!spawn()) {
    return;
  }
}

function clearFullLines() {
  let removed = 0;
  const next = [];

  for (let y = 0; y < BOARD_H; y += 1) {
    const row = board[y];
    if (row.every((cell) => cell !== 0)) {
      removed += 1;
      continue;
    }
    next.push(row);
  }

  while (next.length < BOARD_H) {
    next.unshift(Array(BOARD_W).fill(0));
  }

  board = next.slice(-BOARD_H);
  return removed;
}

function tickGame(delta) {
  if (mode !== 'playing') {
    return;
  }

  dropCarry += Math.max(0, delta);
  const interval = gameDropInterval();

  while (dropCarry >= interval) {
    dropCarry -= interval;
    if (!canPlace(activePiece, activePiece.x, activePiece.y + 1, activePiece.shape)) {
      lockPiece();
      if (mode !== 'playing') {
        return;
      }
    } else {
      activePiece.y += 1;
    }
  }
}

function drawBoard(context, width, height, scale, preview = false) {
  context.clearRect(0, 0, width, height);
  context.fillStyle = preview ? '#0e1720' : '#0a0a13';
  context.fillRect(0, 0, width, height);

  for (let y = 0; y < BOARD_H; y += 1) {
    for (let x = 0; x < BOARD_W; x += 1) {
      const cell = board[y][x];
      if (cell) {
        paintCell(context, x, y, COLORS[cell - 1], scale, preview);
      }
      if (!preview) {
        context.strokeStyle = 'rgba(244, 244, 245, 0.04)';
        context.strokeRect(x * scale, y * scale, scale, scale);
      }
    }
  }

  if (!preview && activePiece && mode !== 'over') {
    activePiece.shape.forEach((row, py) => {
      row.forEach((filled, px) => {
        if (filled) {
          paintCell(context, activePiece.x + px, activePiece.y + py, activePiece.color, scale, preview);
        }
      });
    });
  }

  if ((mode === 'ready' || mode === 'over') && activePiece) {
    context.fillStyle = 'rgba(7, 7, 12, 0.66)';
    context.fillRect(0, 0, width, height);
    context.fillStyle = '#f4f4f5';
    context.font = 'bold 24px sans-serif';
    context.textAlign = 'center';
    context.fillText(mode === 'over' ? 'GAME OVER' : 'READY', width / 2, 44);
    context.font = '14px sans-serif';
    context.fillText('Enter 시작 · Space 하드 드롭', width / 2, 72);
  }
}

function draw() {
  canvas.width = BOARD_WIDTH_PX;
  canvas.height = BOARD_HEIGHT_PX;
  ctx.imageSmoothingEnabled = false;
  drawBoard(ctx, BOARD_WIDTH_PX, BOARD_HEIGHT_PX, CELL);

  if (nextPiece) {
    nextCtx.imageSmoothingEnabled = false;
    nextCtx.clearRect(0, 0, nextCanvas.width, nextCanvas.height);
    nextCtx.fillStyle = '#0e1720';
    nextCtx.fillRect(0, 0, nextCanvas.width, nextCanvas.height);

    const offsetX = 2;
    const offsetY = 1;
    nextPiece.shape.forEach((row, y) => {
      row.forEach((filled, x) => {
        if (!filled) return;
        paintCell(nextCtx, x + offsetX, y + offsetY, nextPiece.color, 22, true);
      });
    });
  }

  scoreEl.textContent = String(score);
  levelEl.textContent = String(level);
  linesEl.textContent = String(lines);
}

function paintCell(context, x, y, color, scale, preview = false) {
  const px = x * scale;
  const py = y * scale;
  context.fillStyle = color;
  context.fillRect(px, py, scale, scale);
  context.fillStyle = 'rgba(255,255,255,0.24)';
  context.fillRect(px + 3, py + 3, scale - 6, Math.max(3, scale * 0.25));
  context.strokeStyle = preview ? '#cbd5e1' : '#09090b';
  context.strokeStyle = preview ? 'rgba(148, 163, 184, 0.45)' : '#09090b';
  context.strokeRect(px, py, scale, scale);
}

function collides(piece, x = piece.x, y = piece.y, shape = piece.shape) {
  return !canPlace(piece, x, y, shape);
}

function toRenderText() {
  return JSON.stringify({
    version: '1.0.0',
    boardW: BOARD_W,
    boardH: BOARD_H,
    cell: CELL,
    mode,
    score,
    level,
    lines,
    dropInterval: gameDropInterval(),
    activePiece: {
      x: activePiece?.x ?? 0,
      y: activePiece?.y ?? 0,
      shape: activePiece?.shape ? activePiece.shape.map((row) => [...row]) : [],
      colorId: activePiece?.id ?? null,
    },
    nextPiece: {
      shape: nextPiece?.shape ? nextPiece.shape.map((row) => [...row]) : [],
      colorId: nextPiece?.id ?? null,
    },
    board: board.map((row) => [...row]),
  });
}

function advanceTime(ms) {
  const delta = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  tickGame(delta);
  draw();
}

function onKeyDown(event) {
  const key = event.key;
  if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', ' '].includes(key)) {
    event.preventDefault();
  }

  if (key === 'ArrowLeft') movePiece(-1);
  else if (key === 'ArrowRight') movePiece(1);
  else if (key === 'ArrowUp') rotatePiece();
  else if (key === 'ArrowDown') softDrop();
  else if (key === ' ') hardDrop();
  else if (key === 'Enter' && (mode === 'ready' || mode === 'over')) start();
  else if (key.toLowerCase() === 'r') start();

  draw();
}

window.render_game_to_text = toRenderText;
window.advanceTime = (ms) => {
  if (mode === 'ready' || mode === 'over') {
    return toRenderText();
  }
  advanceTime(ms);
  return toRenderText();
};

startButton.addEventListener('click', start);
document.addEventListener('keydown', onKeyDown);

reset();
