/* ===========================================================
   幸运抽奖 · 前端交互
   点击「开始新一轮」：按当前奖项设定人数生成奖号卡片，工号+姓名持续刷新；
   点击「停止」：服务端正式抽取并写入中奖名单，卡片逐个锁定后揭晓。
   =========================================================== */

const $ = (id) => document.getElementById(id);
const API_BASE = new URLSearchParams(location.search).get('api') || '';

let winners = [];
let awards = [];
let currentAward = null;
let awardProgress = {};
let awardRoundProgress = {};
let eligibleLeft = 0;
let totalCount = 0;

let pool = [];            // 候选池：未中奖、未参与过的人
let cards = [];           // 当前屏幕上的滚动卡片
let cursors = [];
let currentCount = 0;
let rolling = false;
let locking = false;
let rafId = 0;
let lastTickAt = 0;
let baseNameSize = 22;
let baseNumSize = 15;

let toastTimer = null;
let revealTimer = null;
let confirmResolver = null;

/* ---------- API ---------- */
async function api(path, options = {}) {
  const opts = { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } };
  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, opts);
  } catch (e) {
    throw new Error(`无法连接后端（${API_BASE}），请先启动 Python 服务`);
  }
  let data;
  try { data = await res.json(); } catch (e) { throw new Error('后端返回格式错误'); }
  if (!data.ok) throw new Error(data.error || '请求失败');
  return data;
}
const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) });

async function loadState() {
  const [state, win] = await Promise.all([api('/api/state'), api('/api/winners')]);
  winners = win.winners;
  totalCount = state.total;
  eligibleLeft = state.remaining != null ? state.remaining : state.left;
  awards = state.awards || [];
  currentAward = state.currentAward || null;
  awardProgress = state.awardProgress || {};
  awardRoundProgress = state.awardRoundProgress || {};
  $('statTotal').textContent = totalCount;
  $('statWon').textContent = state.won;
  $('statLeft').textContent = eligibleLeft;
  $('demoBanner').hidden = !state.demo;
  renderAwardBar();
  renderPrizeShowcase();
  renderWinners();
  if (!cards.length) {
    $('rollGrid').innerHTML = '';
    $('rollIdle').hidden = false;
    $('stageCount').textContent = `0 / ${currentAward ? currentAward.count : 0}`;
  }
}

/* ---------- 工具 ---------- */
function escapeHtml(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}
function fmtTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function setStatus(text, cls = '') {
  const el = $('rollStatus');
  el.textContent = text;
  el.className = 'roll-status' + (cls ? ' is-' + cls : '');
}
// 固定每轮人数：所有轮次相同，总人数 = 每轮人数 × 轮数
function distributePlan(perRound, rounds) {
  const per = Math.max(1, Math.min(60, Number(perRound) || 1));
  const n = Math.max(1, Math.min(60, Math.floor(60 / per), Number(rounds) || 1));
  return Array(n).fill(per);
}
function getAwardPlan(award, perRound, rounds) {
  const raw = award && Array.isArray(award.roundCounts) && award.roundCounts.length
    ? award.roundCounts : null;
  let per = Number(perRound);
  if (!per || per < 1) {
    per = raw ? Number(raw[0]) : Math.ceil((Number(award && award.count) || 1) / (Number(award && award.rounds) || 1));
  }
  let n = Number(rounds);
  if (!n || n < 1) n = Number(award && award.rounds) || 1;
  return distributePlan(per, n);
}
// 根据中奖记录判断当前轮次：上一轮未抽满则继续，抽满则进入下一轮
function awardRoundStatus(name, plan) {
  const byRound = {};
  winners.forEach((w) => {
    if (!w || w.award !== name || !w.round) return;
    const r = Number(w.round);
    byRound[r] = (byRound[r] || 0) + 1;
  });
  const used = Object.keys(byRound).map(Number).sort((a, b) => a - b);
  if (!used.length) return { roundIndex: 0, doneInRound: 0, doneRounds: 0 };
  const ordinal = used.length;
  const last = used[used.length - 1];
  if (ordinal - 1 < plan.length && byRound[last] < plan[ordinal - 1]) {
    return { roundIndex: ordinal - 1, doneInRound: byRound[last], doneRounds: ordinal - 1 };
  }
  return { roundIndex: ordinal, doneInRound: 0, doneRounds: ordinal };
}
function currentAwardDone() {
  const name = currentAward && currentAward.name;
  if (!name) return false;
  const done = Number(awardProgress[name] || 0);
  const plan = getAwardPlan(currentAward);
  const status = awardRoundStatus(name, plan);
  return done >= plan.reduce((s, v) => s + v, 0) || status.roundIndex >= plan.length;
}
function awardRoundInfo() {
  const name = currentAward && currentAward.name;
  const plan = getAwardPlan(currentAward);
  const target = plan.reduce((s, v) => s + v, 0);
  const done = name ? Number(awardProgress[name] || 0) : 0;
  const status = awardRoundStatus(name, plan);
  const allDone = status.roundIndex >= plan.length;
  const perRound = allDone ? 0 : Math.max(0, plan[status.roundIndex] - status.doneInRound);
  return {
    target, rounds: plan.length, done,
    roundIndex: status.roundIndex, doneInRound: status.doneInRound,
    perRound, plan,
  };
}
function resetStage() {
  cards = [];
  $('rollGrid').innerHTML = '';
  $('rollIdle').hidden = false;
  $('btnStopBig').hidden = true;
  $('rollBoard').classList.remove('is-rolling');
  setStatus('准备就绪');
}

/* ---------- 顶部信息 ---------- */
function renderAwardBar() {
  const name = currentAward && currentAward.name;
  const info = awardRoundInfo();
  const { target, rounds, done, roundIndex, perRound } = info;
  $('awardName').textContent = name || '未设置奖项';
  $('awardPrize').textContent = currentAward && currentAward.prize ? '奖品：' + currentAward.prize : '奖品：未填写';
  const progress = $('awardProgress');
  const roundText = rounds > 1 ? ` · 第 ${Math.min(roundIndex + 1, rounds)}/${rounds} 轮` : '';
  const roundPeopleText = rounds > 1 && perRound > 0 ? `（本轮 ${perRound} 人）` : '';
  progress.textContent = target ? `已完成 ${done}/${target}${roundText}${roundPeopleText}` : '';
  progress.classList.toggle('done', target > 0 && done >= target);
  currentCount = Math.max(1, Math.min(60, perRound || 1));
  $('drawCount').textContent = currentCount;
  updateButtons();
  closeAwardSwitch();
}
function renderPrizeShowcase() {
  const box = $('prizeShowcase');
  if (!box) return;
  const a = currentAward;
  const url = a && a.image ? a.image : '';
  box.hidden = !url;
  if (!url) return;
  const img = $('prizeShowcaseImg');
  if (img.getAttribute('src') !== url) img.src = url;
  $('prizeShowcaseTitle').textContent = a.name || '';
  $('prizeShowcasePrize').textContent = a.prize || '';
}
function closeAwardSwitch() {
  $('awardSwitchMenu').hidden = true;
  $('btnAwardSwitch').setAttribute('aria-expanded', 'false');
}
function toggleAwardSwitch() {
  const menu = $('awardSwitchMenu');
  if (!menu.hidden) { closeAwardSwitch(); return; }
  menu.innerHTML = awards.map((a) => {
    const done = Number(awardProgress[a.name] || 0);
    const target = Number(a.count) || 1;
    const active = currentAward && a.name === currentAward.name;
    return `<button type="button" class="award-switch-item${active ? ' active' : ''}" data-award="${escapeHtml(a.name)}">` +
      `<span>${active ? '✓ ' : ''}${escapeHtml(a.name)}</span><small>${done}/${target}</small></button>`;
  }).join('');
  menu.hidden = false;
  $('btnAwardSwitch').setAttribute('aria-expanded', 'true');
}
async function switchCurrentAward(name) {
  closeAwardSwitch();
  if (!name || (currentAward && name === currentAward.name)) return;
  if (rolling || locking) {
    const ok = await askConfirm('切换奖项', '当前正在滚动抽奖，切换奖项会停止并重置本轮。确定继续吗？');
    if (!ok) return;
  }
  try {
    const payload = awards.map((a) => ({
      name: a.name, prize: a.prize || '', image: a.image || '',
      count: a.count, rounds: a.rounds, roundCounts: a.roundCounts,
    }));
    await post('/api/awards/save', { awards: payload, current: name });
    resetStage();
    clearTimeout(revealTimer);
    hideReveal();
    await loadState();
    toast(`已切换到「${name}」，点击「开始新一轮」开始抽奖`);
  } catch (err) {
    toast('切换失败：' + err.message);
  }
}
function updateButtons() {
  const start = $('btnStart');
  const stop = $('btnStopBig');
  const busy = rolling || locking;
  const done = currentAwardDone();
  const noAward = !currentAward || !currentAward.name;
  start.disabled = busy || done || noAward || eligibleLeft < 1;
  start.innerHTML = busy
    ? '<span class="btn-icon">■</span> 停 止'
    : '<span class="btn-icon">✦</span> 开始新一轮';
  start.classList.toggle('btn-stop-top', busy);
  start.title = done ? `「${currentAward.name}」已完成 ${currentAward.count} 人`
    : noAward ? '请先在奖项设置中添加奖项'
      : eligibleLeft < 1 ? '待抽取人数为 0，请清空记录或导入新名单' : '';
  stop.hidden = !busy;
  stop.disabled = locking;
}

/* ---------- 中奖记录 ---------- */
const AWARD_COLOR_CLASSES = ['wa-red', 'wa-gold', 'wa-teal', 'wa-blue', 'wa-purple', 'wa-pink', 'wa-orange', 'wa-lime', 'wa-cyan', 'wa-magenta'];
function awardColorClass(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return AWARD_COLOR_CLASSES[h % AWARD_COLOR_CLASSES.length];
}
function renderWinners() {
  const list = $('winnerList');
  list.innerHTML = '';
  $('winnerCount').textContent = winners.length;
  $('winnerEmpty').hidden = winners.length > 0;
  const present = [...new Set(winners.map((w) => w.award).filter(Boolean))];
  const usedColors = new Set();
  const colorMap = new Map();
  present.forEach((name) => {
    const cls = AWARD_COLOR_CLASSES.find((c) => !usedColors.has(c)) || awardColorClass(name);
    colorMap.set(name, cls); usedColors.add(cls);
  });
  winners.forEach((w) => {
    const li = document.createElement('li');
    li.className = 'winner-item';
    li.innerHTML = `
      <div class="winner-avatar">${escapeHtml((w.name || '?').charAt(0))}</div>
      <div class="winner-info">
        <div class="winner-name">${escapeHtml(w.name)}</div>
        <div class="winner-meta">${w.award ? `<span class="winner-award ${colorMap.get(w.award) || awardColorClass(w.award)}">${escapeHtml(w.award)}</span>` : ''}${w.workNo ? escapeHtml(w.workNo) + ' · ' : ''}${escapeHtml(w.dept || '未分组')} · 第 ${w.round} 轮</div>
      </div>
      <div class="winner-time">${fmtTime(w.wonAt)}</div>`;
    list.appendChild(li);
  });
}

/* ---------- 音效（Web Audio 实时合成） ---------- */
let audioCtx = null;
function getAudioCtx() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}
function playTick() {
  try {
    const ctx = getAudioCtx();
    const now = ctx.currentTime;
    const o = ctx.createOscillator();
    o.type = 'square';
    o.frequency.value = 880 + Math.random() * 320;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.018, now);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.035);
    o.connect(g).connect(ctx.destination);
    o.start(now); o.stop(now + 0.04);
  } catch (e) { /* 浏览器未解锁音频时忽略 */ }
}
function playStartSound() {
  try {
    const ctx = getAudioCtx();
    const now = ctx.currentTime;
    [392, 523.25, 659.25].forEach((f, i) => {
      const t = now + i * 0.09;
      const o = ctx.createOscillator();
      o.type = 'triangle';
      o.frequency.value = f;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.09, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.32);
      o.connect(g).connect(ctx.destination);
      o.start(t); o.stop(t + 0.34);
    });
  } catch (e) { /* 忽略 */ }
}
function playLockSound() {
  try {
    const ctx = getAudioCtx();
    const now = ctx.currentTime;
    [784, 1046.5].forEach((f, i) => {
      const t = now + i * 0.045;
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.value = f;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.12, t + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.42);
      o.connect(g).connect(ctx.destination);
      o.start(t); o.stop(t + 0.44);
    });
  } catch (e) { /* 忽略 */ }
}

/* ---------- 彩纸 ---------- */
function burstConfetti(el, amount = 18) {
  const rect = el.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const colors = ['#ffd166', '#ff6b6b', '#6be3a5', '#8ecae6', '#fff0ad', '#ff9f68'];
  const layer = $('confettiLayer');
  for (let i = 0; i < amount; i++) {
    const c = document.createElement('span');
    c.className = 'confetti';
    c.style.left = x + 'px';
    c.style.top = y + 'px';
    c.style.background = colors[i % colors.length];
    c.style.setProperty('--cx', `${(Math.random() - 0.5) * 240}px`);
    c.style.setProperty('--cy', `${50 + Math.random() * 220}px`);
    c.style.setProperty('--cr', `${(Math.random() - 0.5) * 720}deg`);
    layer.appendChild(c);
    setTimeout(() => c.remove(), 1300);
  }
}

/* ---------- 滚动核心：与揭晓层一致的完整矩阵排布 ---------- */
const ROLL_TIERS = {
  5:  { name: 38, num: 22, itemPy: 14, padX: 26, noPr: 14, personPl: 14 },
  6:  { name: 34, num: 20, itemPy: 12, padX: 22, noPr: 12, personPl: 12 },
  7:  { name: 30, num: 18, itemPy: 11, padX: 18, noPr: 10, personPl: 10 },
  8:  { name: 26, num: 15, itemPy: 9,  padX: 14, noPr: 8,  personPl: 8 },
  9:  { name: 23, num: 14, itemPy: 8,  padX: 11, noPr: 7,  personPl: 7 },
  10: { name: 21, num: 13, itemPy: 7,  padX: 9,  noPr: 6,  personPl: 6 },
};
const ROLL_ROW_H = { 2: 108, 3: 90, 4: 76, 5: 64 };
const ROLL_ROW_GAP = { 2: 22, 3: 18, 4: 15, 5: 13 };
function rollCellWidth(c, bw) { return (bw - (c - 1) * 12) / c; }
function chooseRollGrid(n, bw) {
  if (n <= 6) return null;
  const minCell = 150 * Math.min(1, bw / 1712);
  const cands = [];
  for (let r = 2; r <= 5; r++) {
    for (let c = 5; c <= 10; c++) {
      if (r * c !== n || r > c) continue;
      if (rollCellWidth(c, bw) < minCell) continue;
      cands.push({ rows: r, cols: c, score: Math.abs(c / r - 1.6) + r * 0.08 });
    }
  }
  if (!cands.length) return null;
  cands.sort((a, b) => a.score - b.score);
  return cands[0];
}
function computeCardSizes(n) {
  const grid = $('rollGrid');
  // 按内部细框内的安全区计算，卡片不越过装饰边框
  const bw = Math.max(360, (grid.clientWidth || 900) - 16);
  const bh = Math.max(200, (grid.clientHeight || 460) - 12);
  let g = chooseRollGrid(n, bw);
  let cols = g ? g.cols : (n <= 6 ? 1 : 5);
  let rows = g ? g.rows : (n <= 6 ? n : Math.ceil(n / 5));
  let tier = { ...(g ? ROLL_TIERS[g.cols] : ROLL_TIERS[5]) };
  let rowH = g ? ROLL_ROW_H[g.rows] : (n > 6 ? Math.max(50, Math.min(64, Math.round(600 / rows))) : 92);
  let rowGap = g ? ROLL_ROW_GAP[g.rows] : (n > 6 ? 10 : 14);
  const vertical = n <= 6;
  // 卡片实际高度由字号+内边距撑住，仅压 --row-h 不会真正缩小卡片
  const minCardH = () => Math.max(22, Math.ceil(tier.name * 1.15 + tier.itemPy * 2 + 2));
  const totalH = () => rows * Math.max(rowH, minCardH()) + (rows - 1) * rowGap;

  // 一级兜底：同步压缩行高、间距、字号与内边距
  for (let i = 0; i < 10 && totalH() > bh; i++) {
    const k = Math.max(0.5, Math.min(0.9, (bh - 2) / totalH()));
    rowGap = Math.max(2, Math.floor(rowGap * k));
    rowH = Math.max(20, Math.floor(rowH * k));
    tier = {
      name: Math.max(12, Math.floor(tier.name * k)),
      num: Math.max(9, Math.floor(tier.num * k)),
      itemPy: Math.max(2, Math.floor(tier.itemPy * k)),
      padX: Math.max(4, Math.floor(tier.padX * k)),
      noPr: Math.max(3, Math.floor(tier.noPr * k)),
      personPl: Math.max(3, Math.floor(tier.personPl * k)),
    };
  }

  // 二级兜底：极端矮屏 + 超多人数，字号已到下限仍超高 → 自动增列减少行数
  if (!vertical && totalH() > bh) {
    const minH = minCardH();
    const maxRows = Math.max(1, Math.floor((bh + 2) / (minH + 2)));
    cols = Math.min(14, Math.max(cols, Math.ceil(n / maxRows)));
    rows = Math.ceil(n / cols);
    g = null;
    rowGap = 2;
    rowH = minH;
  }

  baseNameSize = tier.name;
  baseNumSize = tier.num;
  grid.className = 'roll-grid';
  if (vertical) {
    grid.classList.add('is-vertical');
    // 竖排栏宽随可用宽度收敛，窄屏不横向溢出
    tier.padX = Math.min(tier.padX, 12);
    tier.noPr = Math.min(tier.noPr, 16);
    tier.personPl = Math.min(tier.personPl, 16);
    grid.style.setProperty('--v-col', Math.max(60, Math.min(180, Math.floor((bw - tier.padX * 2 - 20) / 2))) + 'px');
  } else {
    grid.style.removeProperty('--v-col');
  }
  if (g) {
    grid.classList.add('is-grid', 'cols-' + g.cols);
    grid.style.setProperty('--roll-cols', g.cols);
  } else if (!vertical) {
    grid.classList.add('is-grid');
    grid.style.setProperty('--roll-cols', cols);
  } else {
    grid.style.removeProperty('--roll-cols');
  }
  grid.style.setProperty('--row-h', Math.round(rowH) + 'px');
  grid.style.setProperty('--row-gap', Math.round(rowGap) + 'px');
  grid.style.setProperty('--gap', '12px');
  grid.style.setProperty('--card-name', Math.round(tier.name) + 'px');
  grid.style.setProperty('--card-num', Math.round(tier.num) + 'px');
  grid.style.setProperty('--item-py', Math.round(tier.itemPy) + 'px');
  grid.style.setProperty('--pad-x', Math.round(tier.padX) + 'px');
  grid.style.setProperty('--no-pr', Math.round(tier.noPr) + 'px');
  grid.style.setProperty('--person-pl', Math.round(tier.personPl) + 'px');
}
function buildCards(n) {
  const grid = $('rollGrid');
  grid.innerHTML = '';
  cards = [];
  cursors = [];
  computeCardSizes(n);
  for (let i = 0; i < n; i++) {
    const el = document.createElement('div');
    el.className = 'prize-card is-rolling';
    el.style.setProperty('--i', i);
    el.innerHTML = `
      <div class="prize-id">-------</div>
      <span class="prize-sep"></span>
      <div class="prize-name">？</div>`;
    grid.appendChild(el);
    cards.push({
      el,
      work: el.querySelector('.prize-id'),
      name: el.querySelector('.prize-name'),
      current: null,
      nextAt: 0,
    });
    cursors.push(Math.floor(Math.random() * pool.length));
  }
  cards.forEach(measureCardWidths);
}
// 只在布局时测量一次可用宽度，滚动时复用缓存，避免每帧强制同步布局导致卡顿/闪退
function measureCardWidths(card) {
  const cs = getComputedStyle(card.el);
  const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  const inner = Math.max(100, card.el.clientWidth - padX - 2);
  const noPr = parseFloat(getComputedStyle(card.work).paddingRight) || 0;
  const namePl = parseFloat(getComputedStyle(card.name).paddingLeft) || 0;
  if (card.el.parentElement.classList.contains('is-vertical')) {
    // 竖排固定两栏居中：按固定栏宽测算，竖线不随文字宽度晃动
    const vCol = parseFloat(cs.getPropertyValue('--v-col')) || 180;
    card.workAvail = Math.max(30, vCol - noPr - 4);
    card.nameAvail = Math.max(40, vCol - namePl - 4);
  } else {
    const half = (inner - 1) / 2;
    card.workAvail = Math.max(30, half - noPr - 4);
    card.nameAvail = Math.max(40, half - namePl - 4);
  }
}
function fitCardText(el, avail, text, base) {
  if (!el || !text) return;
  let units = 0;
  for (const ch of String(text)) units += /[\u4e00-\u9fff]/.test(ch) ? 1.06 : 0.62;
  const size = units > 0 ? Math.min(base, avail / units) : base;
  el.style.fontSize = Math.max(9, Math.floor(size)) + 'px';
}
const TICK_FRAMES = [
  { transform: 'translateY(45%)', opacity: .25 },
  { transform: 'translateY(-6%)', opacity: 1, offset: .55 },
  { transform: 'translateY(0)', opacity: 1 },
];
function setCardPerson(card, person, animate = true) {
  if (!person) return;
  card.current = person;
  card.work.textContent = person.workNo || '-------';
  card.name.textContent = person.name || '？';
  fitCardText(card.work, card.workAvail, card.work.textContent, baseNumSize);
  fitCardText(card.name, card.nameAvail, card.name.textContent, baseNameSize);
  if (animate && card.el.animate) {
    const opt = { duration: 140, easing: 'ease-out' };
    if (card.work.animate) card.work.animate(TICK_FRAMES, opt);
    if (card.name.animate) card.name.animate(TICK_FRAMES, opt);
  }
}
function pickCandidate(i) {
  const shown = new Set(cards.map((c) => c.current && c.current.workNo).filter(Boolean));
  const jumpMax = Math.min(17, Math.max(1, Math.floor(pool.length / 12)));
  for (let k = 0; k < 10; k++) {
    cursors[i] = (cursors[i] + 1 + Math.floor(Math.random() * jumpMax)) % pool.length;
    const p = pool[cursors[i]];
    if (!shown.has(p.workNo) || pool.length <= currentCount) return p;
  }
  return pool[cursors[i]];
}
function rollLoop(now) {
  if (!rolling) return;
  try {
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      if (now < card.nextAt) continue;
      setCardPerson(card, pickCandidate(i));
      card.nextAt = now + 42 + Math.random() * 58;
    }
    if (now - lastTickAt > 100) {
      playTick();
      lastTickAt = now;
    }
  } catch (e) {
    console.error('滚动异常，已自动停止：', e);
    toast('滚动异常，已自动停止，请重试');
    stopRoll();
    return;
  }
  rafId = requestAnimationFrame(rollLoop);
}
async function startRoll() {
  if (rolling || locking) return stopRoll();
  if (!currentAward || !currentAward.name) { toast('请先在奖项设置中添加奖项'); return; }
  if (currentAwardDone()) { toast(`「${currentAward.name}」已完成 ${currentAward.count} 人，请切换奖项`); return; }
  if (eligibleLeft < 1) { toast('待抽取人数为 0，请清空记录或导入新名单'); return; }

  setStatus('正在从名单池里取号…', 'active');
  try {
    const data = await api('/api/roll/pool');
    pool = data.pool || [];
    const need = Math.min(currentCount, eligibleLeft);
    if (pool.length < need) {
      toast(`候选池只剩 ${pool.length} 人，不足以抽出 ${need} 人`);
      setStatus('准备就绪');
      return;
    }
    rolling = true;
    locking = false;
    hideReveal();
    $('btnStopBig').hidden = false;
    $('rollIdle').hidden = true;
    $('rollBoard').classList.add('is-rolling');
    buildCards(need);
    cards.forEach((card, i) => {
      setCardPerson(card, pickCandidate(i), false);
      card.nextAt = performance.now() + i * 20;
    });
    $('stageCount').textContent = `0 / ${need}`;
    setStatus(`滚动中… 共 ${need} 位，点击「停止」揭晓`, 'active');
    updateButtons();
    playStartSound();
    lastTickAt = 0;
    rafId = requestAnimationFrame(rollLoop);
  } catch (e) {
    console.error(e);
    toast('启动失败：' + e.message);
    setStatus('准备就绪');
  }
}
async function stopRoll() {
  if (!rolling) return;
  rolling = false;
  cancelAnimationFrame(rafId);
  locking = true;
  $('rollBoard').classList.remove('is-rolling');
  cards.forEach((c) => c.el.classList.remove('tick', 'is-rolling'));
  setStatus('正在锁定名单…', 'active');
  updateButtons();

  const need = cards.length;
  const awardName = currentAward ? currentAward.name : '';
  try {
    const draw = await post('/api/draw', { count: need, award: awardName });
    const people = draw.winners || [];

    // 一次性揭晓：所有横条同时定格，避免逐个等待耗时太长
    people.forEach((p, i) => {
      const card = cards[i];
      if (!card) return;
      setCardPerson(card, p, false);
      card.el.classList.add('is-locked');
    });
    playLockSound();
    burstConfetti($('rollBoard'), 26);
    $('stageCount').textContent = `${people.length} / ${people.length}`;

    const finishAt = 320;
    setTimeout(async () => {
      locking = false;
      $('btnStopBig').hidden = true;
      $('btnStopBig').disabled = false;
      setStatus(`已揭晓 ${people.length} 位幸运儿`, 'done');
      eligibleLeft = draw.remaining != null ? draw.remaining : Math.max(0, eligibleLeft - people.length);
      $('statLeft').textContent = eligibleLeft;
      $('statWon').textContent = Number($('statWon').textContent || 0) + people.length;
      awardProgress = {};
      awardRoundProgress = {};
      try {
        winners = (await api('/api/winners')).winners;
        const roundsByAward = {};
        winners.forEach((w) => {
          if (!w.award) return;
          awardProgress[w.award] = Number(awardProgress[w.award] || 0) + 1;
          (roundsByAward[w.award] = roundsByAward[w.award] || new Set()).add(w.round);
        });
        Object.keys(roundsByAward).forEach((k) => { awardRoundProgress[k] = roundsByAward[k].size; });
        renderWinners();
      } catch (e) { console.warn(e); }
      renderAwardBar();
      showReveal(people);
      updateButtons();
    }, finishAt);
  } catch (e) {
    console.error(e);
    locking = false;
    resetStage();
    toast('停止失败：' + e.message);
    updateButtons();
    loadState().catch(() => {});
  }
}

/* ---------- 停止后中央名单（完整矩阵排布，一屏显示） ---------- */
function revealCellWidth(c) { return (1820 - 108 - (c - 1) * 12) / c; }
function chooseRevealGrid(n) {
  if (n <= 6) return null;
  const cands = [];
  for (let r = 2; r <= 5; r++) {
    for (let c = 5; c <= 10; c++) {
      if (r * c !== n || r > c) continue;
      if (revealCellWidth(c) < 155) continue;
      cands.push({ rows: r, cols: c, score: Math.abs(c / r - 1.6) + r * 0.08 });
    }
  }
  if (!cands.length) return null;
  cands.sort((a, b) => a.score - b.score);
  return cands[0];
}
const REVEAL_ROW_H = { 2: 108, 3: 90, 4: 76, 5: 64 };
const REVEAL_ROW_GAP = { 2: 22, 3: 18, 4: 15, 5: 13 };

function fitRevealColumn(el, padCss) {
  el.style.fontSize = '';
  const base = parseFloat(getComputedStyle(el).fontSize);
  const item = el.closest('.roll-reveal-item');
  const cs = getComputedStyle(item);
  const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  const ownPad = parseFloat(getComputedStyle(el)[padCss]) || 0;
  const avail = item.parentElement.classList.contains('is-vertical')
    ? (parseFloat(cs.getPropertyValue('--v-col')) || 180) - ownPad - 4
    : (item.clientWidth - padX) / 2 - ownPad - 4;
  let units = 0;
  for (const ch of el.textContent) units += /[\u4e00-\u9fff]/.test(ch) ? 1.06 : 0.62;
  if (units > 0 && avail > 0) el.style.fontSize = Math.max(12, Math.floor(Math.min(base, avail / units))) + 'px';
}
function fitRevealText() {
  document.querySelectorAll('.roll-reveal-item').forEach((item) => {
    const name = item.querySelector('.roll-reveal-person');
    const no = item.querySelector('.roll-reveal-no');
    if (name) fitRevealColumn(name, 'paddingLeft');
    if (no) fitRevealColumn(no, 'paddingRight');
  });
}
function fitRevealStage() {
  const s = Math.max(0.2, Math.min((window.innerWidth - 24) / 1920, (window.innerHeight - 24) / 1080, 1));
  $('revealStage').style.transform = `scale(${s.toFixed(4)})`;
}
// 一屏兜底：先收紧，再按比例同步压行高/行距/字号/内边距，极端人数自动增列
function fitRevealOneScreen(card, list) {
  const maxH = 956; // 卡片 max-height 960 扣掉上下 2px 边框
  if (card.scrollHeight <= maxH) return;
  card.classList.add('grid-squeeze');
  fitRevealText();
  if (card.scrollHeight <= maxH) return;
  for (let i = 0; i < 8 && card.scrollHeight > maxH; i++) {
    const cs = getComputedStyle(card);
    const k = Math.max(0.62, Math.min(0.92, (maxH - 4) / card.scrollHeight));
    const rowH = parseFloat(cs.getPropertyValue('--row-h')) || 50;
    const rowGap = parseFloat(cs.getPropertyValue('--row-gap')) || 10;
    const nameSize = parseFloat(cs.getPropertyValue('--name-size')) || 36;
    const noSize = parseFloat(cs.getPropertyValue('--no-size')) || 20;
    const itemPy = parseFloat(cs.getPropertyValue('--item-py')) || 14;
    card.style.setProperty('--row-h', Math.max(28, Math.floor(rowH * k)) + 'px');
    card.style.setProperty('--row-gap', Math.max(3, Math.floor(rowGap * k)) + 'px');
    card.style.setProperty('--name-size', Math.max(14, Math.floor(nameSize * k)) + 'px');
    card.style.setProperty('--no-size', Math.max(10, Math.floor(noSize * k)) + 'px');
    card.style.setProperty('--item-py', Math.max(3, Math.floor(itemPy * k)) + 'px');
    fitRevealText();
  }
  if (card.scrollHeight <= maxH) return;
  let cols = parseInt(list.style.getPropertyValue('--cols') || '5', 10);
  while (cols < 12 && card.scrollHeight > maxH) {
    cols++;
    list.style.setProperty('--cols', cols);
    fitRevealText();
  }
}
function showReveal(people) {
  const award = currentAward ? currentAward.name : '';
  const card = $('revealCard');
  const list = $('revealList');
  const grid = chooseRevealGrid(people.length);
  card.className = 'reveal-card roll-reveal-card';
  card.style.removeProperty('--row-h');
  card.style.removeProperty('--row-gap');
  if (grid) card.classList.add('cols-' + grid.cols);

  let rows = 1;
  if (grid) {
    rows = grid.rows;
    card.style.setProperty('--row-h', REVEAL_ROW_H[rows] + 'px');
    card.style.setProperty('--row-gap', REVEAL_ROW_GAP[rows] + 'px');
  } else if (people.length > 6) {
    rows = Math.ceil(people.length / 5);
    card.style.setProperty('--row-h', Math.max(50, Math.min(64, Math.round(600 / rows))) + 'px');
    card.style.setProperty('--row-gap', '10px');
  } else {
    card.style.setProperty('--row-gap', '14px');
  }

  list.className = 'roll-reveal-list';
  if (people.length <= 6) list.classList.add('is-vertical');
  if (grid) { list.classList.add('is-grid'); list.style.setProperty('--cols', grid.cols); }
  else list.style.removeProperty('--cols');

  $('revealAward').textContent = award + (currentAward && currentAward.prize ? ' · ' + currentAward.prize : '');
  list.innerHTML = people.map((p, i) => `
    <div class="roll-reveal-item" style="--i:${i}">
      <div class="roll-reveal-no">${escapeHtml(p.workNo || '-------')}</div>
      <span class="roll-reveal-sep"></span>
      <div class="roll-reveal-person">${escapeHtml(p.name || '？')}</div>
    </div>`).join('');
  $('reveal').hidden = false;
  fitRevealStage();
  fitRevealText();
  fitRevealOneScreen(card, list);
  card.style.animation = 'none';
  void card.offsetWidth;
  card.style.animation = '';
  clearTimeout(revealTimer);
  revealTimer = setTimeout(hideReveal, Math.max(7000, people.length * 450));
  captureRevealShot(award, award && awardRoundProgress[award] ? awardRoundProgress[award] : 1);
}
function hideReveal() {
  $('reveal').hidden = true;
}

/* ---------- 揭晓名单自动截图备份 ---------- */
// 揭晓动画（0.55s）结束后静默截取整个揭晓画面并保存到服务端「截图备份」目录。
// html2canvas 会重新解析样式，需冻结动画与渐变文字，避免截出半帧或透明字。
let shotTimer = null;
function captureRevealShot(award, roundNo) {
  clearTimeout(shotTimer);
  shotTimer = setTimeout(() => {
    const rev = $('reveal');
    if (!rev || rev.hidden || typeof html2canvas !== 'function') return;
    html2canvas(rev, {
      backgroundColor: '#4d0710',
      scale: Math.min(2, window.devicePixelRatio || 1),
      useCORS: true,
      logging: false,
      width: window.innerWidth,
      height: window.innerHeight,
      onclone: (doc) => {
        const st = doc.createElement('style');
        st.textContent = `
          #reveal, #reveal * { animation: none !important; transition: none !important; }
          #reveal .reveal-card, #reveal .roll-reveal-item { opacity: 1 !important; transform: none !important; }
          #reveal .prize-name { background: none !important; -webkit-text-fill-color: #ffe4a0 !important; }
        `;
        doc.head.appendChild(st);
      },
    }).then((cv) => post('/api/screenshot/save', {
      image: cv.toDataURL('image/png'),
      award: award || '中奖',
      round: roundNo || 1,
    })).then((d) => {
      console.info('[截图备份] 已保存：' + (d.file || '?'));
    }).catch((e) => {
      console.warn('[截图备份] 保存失败：' + (e && e.message));
    });
  }, 800);
}

/* ---------- 奖项设置 ---------- */
function awardImageCellHtml(url) {
  return `<div class="award-image-cell${url ? ' has-image' : ''}" title="点击上传奖品图（需 1:1 正方形）">
    ${url ? `<img src="${escapeHtml(url)}" alt="奖品图" /><button class="award-image-clear" type="button" title="移除奖品图">×</button>` : '<span>＋</span>'}
    <input class="award-image-input" type="file" accept="image/png,image/jpeg,image/webp,image/gif" />
    <input class="award-image-url" value="${escapeHtml(url)}" />
  </div>`;
}
function awardRowHtml(a) {
  const checked = currentAward && a.name === currentAward.name ? ' checked' : '';
  const done = Number(awardProgress[a.name] || 0);
  const plan = getAwardPlan(a);
  const perRound = plan[0] || 1;
  const rounds = plan.length;
  const total = perRound * rounds;
  return `<div class="award-row">
    <input type="radio" name="currentAward" class="award-current-radio" title="设为当前奖项"${checked} />
    <input class="award-name-input" value="${escapeHtml(a.name)}" placeholder="如：特等奖" />
    <input class="award-prize-input" value="${escapeHtml(a.prize || '')}" placeholder="如：iPhone 16 Pro" />
    ${awardImageCellHtml(a.image || '')}
    <input class="award-per-round-input" type="number" min="1" max="60" value="${perRound}" title="每轮抽取人数" />
    <input class="award-rounds-input" type="number" min="1" max="${Math.floor(60 / perRound)}" value="${rounds}" title="抽取轮数" />
    <span class="award-progress-cell${done >= total ? ' done' : ''}">${done}/${total}</span>
    <button class="award-del" type="button" title="删除该奖项">×</button>
  </div>`;
}
async function uploadAwardImageFile(file, cell) {
  cell.dataset.uploading = '1';
  cell.innerHTML = '<span>…</span>';
  try {
    const fd = new FormData();
    fd.append('file', file);
    const res = await fetch(`${API_BASE}/api/awards/image`, { method: 'POST', body: fd });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || '上传失败');
    cell.outerHTML = awardImageCellHtml(data.url);
    toast('奖品图已上传，点「保存设置」生效');
  } catch (err) {
    cell.outerHTML = awardImageCellHtml('');
    toast('图片上传失败：' + err.message);
  }
}
function syncAwardRowTotal(row) {
  if (!row) return;
  const perRound = Math.max(1, Math.min(60, parseInt(row.querySelector('.award-per-round-input').value, 10) || 1));
  const maxRounds = Math.max(1, Math.floor(60 / perRound));
  const roundsInput = row.querySelector('.award-rounds-input');
  roundsInput.max = maxRounds;
  const rounds = Math.max(1, Math.min(maxRounds, parseInt(roundsInput.value, 10) || 1));
  roundsInput.value = rounds;
  const total = perRound * rounds;
  const name = row.querySelector('.award-name-input').value.trim();
  const done = Number(awardProgress[name] || 0);
  const cell = row.querySelector('.award-progress-cell');
  cell.textContent = `${done}/${total}`;
  cell.classList.toggle('done', done >= total);
}
function renderAwardRows() {
  $('awardsRows').innerHTML = awards.map(awardRowHtml).join('');
}
async function openAwards() {
  const data = await api('/api/awards');
  awards = data.awards || [];
  currentAward = data.current || null;
  renderAwardRows();
  $('awardsModal').hidden = false;
}
function collectAwards() {
  const rows = Array.from($('awardsRows').children);
  const list = [];
  rows.forEach((row) => {
    const name = row.querySelector('.award-name-input').value.trim();
    if (!name) return;
    const perRound = Math.max(1, Math.min(60, parseInt(row.querySelector('.award-per-round-input').value, 10) || 1));
    const maxRounds = Math.max(1, Math.floor(60 / perRound));
    const rounds = Math.max(1, Math.min(maxRounds, parseInt(row.querySelector('.award-rounds-input').value, 10) || 1));
    const count = perRound * rounds;
    const imageEl = row.querySelector('.award-image-url');
    list.push({
      name,
      prize: row.querySelector('.award-prize-input').value.trim(),
      image: imageEl ? imageEl.value.trim() : '',
      count,
      rounds,
      roundCounts: Array(rounds).fill(perRound),
    });
  });
  const checkedRow = rows.find((row) => row.querySelector('.award-current-radio').checked);
  const checkedName = checkedRow ? checkedRow.querySelector('.award-name-input').value.trim() : '';
  return {
    awards: list,
    current: checkedName && list.some((a) => a.name === checkedName) ? checkedName : (list[0] || {}).name || '',
  };
}

/* ---------- 名单管理 ---------- */
function parseRoster(text) {
  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const seen = new Set();
  const list = [];
  lines.forEach((line) => {
    const parts = line.split(/[,，\t]+|\s{2,}/).map((s) => s.trim()).filter(Boolean);
    let workNo = '';
    let name = '';
    let dept = '未分组';
    if (parts.length >= 3) {
      workNo = parts[0]; name = parts[1]; dept = parts[2] || '未分组';
    } else {
      name = parts[0] || ''; dept = parts[1] || '未分组';
    }
    if (/^(工号|员工工号|编号|no\.?|id|employee\s*id)$/i.test(workNo)) return;
    if (/^(姓名|名字|name|员工姓名)$/i.test(name)) return;
    if (!name && !workNo) return;
    if (!name) name = workNo;
    const key = workNo || ('N:' + name + '|' + dept);
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ workNo, name, dept });
  });
  return list;
}
function updateRosterPreview() {
  const list = parseRoster($('rosterText').value);
  $('rosterPreview').textContent = list.length
    ? `已解析 ${list.length} 人，例如：${list.slice(0, 3).map((p) => `${p.workNo ? p.workNo + ' ' : ''}${p.name}（${p.dept}）`).join('、')}${list.length > 3 ? ' …' : ''}`
    : '';
}
async function openRoster() {
  const state = await api('/api/state');
  $('rosterCount').textContent = state.total;
  $('rosterPreview').textContent = '';
  $('rosterModal').hidden = false;
  try {
    const files = await api('/api/local-files');
    $('localFileInfo').textContent = `中奖 ${files.winners} 人 · 日志 ${files.logLines} 条`;
  } catch (e) {
    $('localFileInfo').textContent = '';
  }
}
function askConfirm(title, text) {
  $('confirmTitle').textContent = title;
  $('confirmText').textContent = text;
  $('confirmModal').hidden = false;
  return new Promise((resolve) => { confirmResolver = resolve; });
}
function resolveConfirm(value) {
  $('confirmModal').hidden = true;
  const r = confirmResolver;
  confirmResolver = null;
  if (r) r(value);
}

/* ---------- 事件绑定 ---------- */
$('btnStart').addEventListener('click', startRoll);
$('btnStopBig').addEventListener('click', stopRoll);
$('reveal').addEventListener('click', hideReveal);
$('btnAwards').addEventListener('click', () => openAwards().catch((e) => toast(e.message)));
$('btnAwardSwitch').addEventListener('click', (e) => { e.stopPropagation(); toggleAwardSwitch(); });
$('awardSwitchMenu').addEventListener('click', (e) => {
  const item = e.target.closest('.award-switch-item');
  if (item) switchCurrentAward(item.dataset.award).catch((err) => toast(err.message));
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.award-switch-wrap')) closeAwardSwitch();
});
$('btnAddAward').addEventListener('click', () => {
  $('awardsRows').insertAdjacentHTML('beforeend', awardRowHtml({ name: '', prize: '', count: 1 }));
  const rows = $('awardsRows').children;
  rows[rows.length - 1].querySelector('.award-name-input').focus();
});
$('awardsRows').addEventListener('click', (e) => {
  if (e.target.classList.contains('award-image-clear')) {
    e.stopPropagation();
    e.target.closest('.award-image-cell').outerHTML = awardImageCellHtml('');
    return;
  }
  const cell = e.target.closest('.award-image-cell');
  if (cell) {
    if (cell.dataset.uploading) return;
    const input = cell.querySelector('.award-image-input');
    if (input) input.click();
    return;
  }
  if (!e.target.classList.contains('award-del')) return;
  e.target.closest('.award-row').remove();
  if (!$('awardsRows').children.length) {
    $('awardsRows').insertAdjacentHTML('beforeend', awardRowHtml({ name: '', prize: '', count: 1 }));
  }
});
$('awardsRows').addEventListener('change', (e) => {
  if (!e.target.classList.contains('award-image-input')) return;
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const cell = e.target.closest('.award-image-cell');
  const objectUrl = URL.createObjectURL(file);
  const probe = new Image();
  probe.onload = () => {
    const w = probe.naturalWidth, h = probe.naturalHeight;
    URL.revokeObjectURL(objectUrl);
    if (w !== h) {
      e.target.value = '';
      toast('奖品图需为 1:1 正方形，当前为 ' + w + '×' + h);
      return;
    }
    uploadAwardImageFile(file, cell);
  };
  probe.onerror = () => {
    URL.revokeObjectURL(objectUrl);
    e.target.value = '';
    toast('无法读取该图片，请重新选择');
  };
  probe.src = objectUrl;
});
$('awardsRows').addEventListener('input', (e) => {
  const row = e.target.closest('.award-row');
  if (!row) return;
  if (e.target.classList.contains('award-per-round-input') || e.target.classList.contains('award-rounds-input')) {
    syncAwardRowTotal(row);
  }
});
$('btnSaveAwards').addEventListener('click', async () => {
  const previous = currentAward && currentAward.name;
  try {
    const payload = collectAwards();
    if (!payload.awards.length) { toast('请至少填写一个奖项名称'); return; }
    const data = await post('/api/awards/save', payload);
    awards = data.awards;
    currentAward = { name: data.current };
    await loadState();
    $('awardsModal').hidden = true;
    if (previous !== data.current) {
      resetStage();
      clearTimeout(revealTimer);
      hideReveal();
      toast(`已切换到「${data.current}」，点击「开始新一轮」开始抽奖`);
    } else {
      toast(`奖项设置已保存，当前奖项：${data.current}`);
    }
  } catch (err) {
    toast('保存失败：' + err.message);
  }
});
$('btnRoster').addEventListener('click', () => openRoster().catch((e) => toast(e.message)));
$('bannerImport').addEventListener('click', () => openRoster().catch((e) => toast(e.message)));
$('rosterText').addEventListener('input', updateRosterPreview);
$('rosterFile').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    $('rosterText').value = await file.text();
    updateRosterPreview();
  } catch (err) {
    toast('读取文件失败：' + err.message);
  }
});
$('btnImportRoster').addEventListener('click', async () => {
  const text = $('rosterText').value.trim();
  if (!text) { toast('请先粘贴名单或上传文件'); return; }
  const list = parseRoster(text);
  if (!list.length) { toast('未解析到有效人员'); return; }
  const ok = await askConfirm('导入名单', '将覆盖数据库中现有名单，并清空全部中奖记录与当前轮次。确定继续吗？');
  if (!ok) return;
  try {
    const data = await post('/api/roster/import', { people: list });
    resetStage();
    hideReveal();
    await loadState();
    $('rosterModal').hidden = true;
    $('rosterText').value = '';
    $('rosterFile').value = '';
    toast(`已导入 ${data.count} 人，可以开始抽奖`);
  } catch (err) {
    toast('导入失败：' + err.message);
  }
});
$('btnDemoRoster').addEventListener('click', async () => {
  const ok = await askConfirm('生成演示名单', '将生成 2000 人演示名单，并覆盖现有名单、中奖记录和当前轮次。确定继续吗？');
  if (!ok) return;
  try {
    await post('/api/roster/demo');
    resetStage();
    hideReveal();
    await loadState();
    $('rosterModal').hidden = true;
    toast('已生成 2000 人演示名单');
  } catch (err) {
    toast('生成失败：' + err.message);
  }
});
$('btnClear').addEventListener('click', async () => {
  if (!winners.length && !cards.length) { toast('当前没有中奖记录'); return; }
  const ok = await askConfirm('清空中奖记录', `将清空 ${winners.length} 条中奖记录与当前轮次，所有人重新进入抽奖池。人员名单保留。确定继续吗？`);
  if (!ok) return;
  try {
    await post('/api/clear');
    resetStage();
    hideReveal();
    await loadState();
    toast('已清空，所有人重新进入抽奖池');
  } catch (err) {
    toast('清空失败：' + err.message);
  }
});

/* 背景音乐 */
const bgm = $('bgm');
bgm.volume = 0.25;
function setMusicUI(playing) {
  $('btnMusic').classList.toggle('playing', playing);
  $('btnMusic').setAttribute('aria-pressed', String(playing));
  const label = playing ? '暂停音乐' : '播放音乐';
  $('btnMusic').setAttribute('aria-label', label);
  $('btnMusic').title = label;
  $('musicIcon').textContent = playing ? '♪' : '♫';
  $('musicText').textContent = label;
}
bgm.addEventListener('play', () => setMusicUI(true));
bgm.addEventListener('pause', () => setMusicUI(false));
bgm.addEventListener('error', () => toast('音乐文件加载失败，请确认 Bingo.mp3 存在'));
$('btnMusic').addEventListener('click', async () => {
  if (!bgm.paused) { bgm.pause(); return; }
  try { await bgm.play(); } catch (e) { toast('音乐播放失败：' + e.message); }
});

$('confirmOk').addEventListener('click', () => resolveConfirm(true));
$('confirmCancel').addEventListener('click', () => resolveConfirm(false));
document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => { $(btn.dataset.close).hidden = true; });
});
document.querySelectorAll('.modal').forEach((modal) => {
  modal.addEventListener('click', (e) => {
    if (e.target === modal && modal.id !== 'confirmModal') modal.hidden = true;
  });
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeAwardSwitch();
    $('rosterModal').hidden = true;
    $('awardsModal').hidden = true;
    if (confirmResolver) resolveConfirm(false);
    return;
  }
  if (e.code !== 'Space') return;
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'button' || tag === 'a') return;
  if (document.querySelector('.modal:not([hidden])')) return;
  e.preventDefault();
  if (rolling) stopRoll();
  else if (!$('btnStart').disabled) startRoll();
});
window.addEventListener('resize', () => {
  if (cards.length) {
    computeCardSizes(cards.length);
    cards.forEach((c) => {
      measureCardWidths(c);
      fitCardText(c.work, c.workAvail, c.work.textContent, baseNumSize);
      fitCardText(c.name, c.nameAvail, c.name.textContent, baseNameSize);
    });
  }
  if (!$('reveal').hidden) { fitRevealStage(); fitRevealText(); }
});

/* ---------- 初始化 ---------- */
async function init() {
  if (API_BASE) {
    $('btnExport').href = `${API_BASE}/api/download/winners`;
    document.querySelectorAll('.db-tool-row a.btn').forEach((a) => {
      a.href = API_BASE + new URL(a.getAttribute('href'), location.origin).pathname;
    });
  }
  try {
    await loadState();
    if (Number($('statTotal').textContent || 0) === 0) {
      await post('/api/roster/demo');
      await loadState();
    }
  } catch (err) {
    console.error(err);
    toast(err.message);
  }
}
init();
