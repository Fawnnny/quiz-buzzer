const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  });

const PHASE = {
  IDLE: 'idle',
  COUNTDOWN: 'countdown',
  OPEN: 'open',
  LOCKED: 'locked',
  TIMEOUT: 'timeout',
  VOID: 'void',
  REVEALED: 'revealed'
};

let schemaReady = false;

async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS players (
      id TEXT PRIMARY KEY,
      group_num INTEGER UNIQUE NOT NULL,
      name TEXT NOT NULL,
      token TEXT NOT NULL,
      joined_at INTEGER NOT NULL
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS game (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      phase TEXT DEFAULT 'idle',
      question_number INTEGER DEFAULT 0,
      current_index INTEGER DEFAULT -1,
      question_text TEXT DEFAULT '',
      questions_json TEXT DEFAULT '[]',
      total_questions INTEGER DEFAULT 0,
      quiz_title TEXT DEFAULT '',
      winner_group INTEGER,
      winner_name TEXT,
      winner_time INTEGER,
      countdown_end INTEGER,
      prepare_end INTEGER,
      answer_revealed INTEGER DEFAULT 0,
      scores_json TEXT DEFAULT '{}'
    )`)
  ]);

  const info = await env.DB.prepare('PRAGMA table_info(game)').all();
  const cols = new Set((info.results || []).map(r => r.name));
  const extraCols = [
    ['all_pool_json', "TEXT DEFAULT '[]'"],
    ['used_ids_json', "TEXT DEFAULT '[]'"],
    ['banned_groups_json', "TEXT DEFAULT '[]'"],
    ['rebuzz_count', 'INTEGER DEFAULT 0'],
    ['judged_this_question', 'INTEGER DEFAULT 0'],
    ['tiebreak_active', 'INTEGER DEFAULT 0'],
    ['tiebreak_groups_json', "TEXT DEFAULT '[]'"],
    ['score_history_json', "TEXT DEFAULT '[]'"],
    ['sound_event_json', "TEXT DEFAULT '{}'"]
  ];

  for (const [col, def] of extraCols) {
    if (!cols.has(col)) {
      try {
        await env.DB.prepare(`ALTER TABLE game ADD COLUMN ${col} ${def}`).run();
      } catch {}
    }
  }

  await env.DB.prepare("INSERT OR IGNORE INTO game (id, phase) VALUES (1, 'idle')").run();
  schemaReady = true;
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const path = '/' + (Array.isArray(params.path) ? params.path.join('/') : (params.path || ''));

  try {
    await ensureSchema(env);
    if (path === '/join' && request.method === 'POST') return await join(request, env);
    if (path === '/buzz' && request.method === 'POST') return await buzz(request, env);
    if (path === '/state' && request.method === 'GET') return await getPlayerState(request, env);
    if (path === '/display/state' && request.method === 'GET') return await getDisplayState(request, env);
    if (path === '/admin/state' && request.method === 'GET') return await getAdminState(request, env);
    if (path === '/admin/action' && request.method === 'POST') return await adminAction(request, env);
  } catch (e) {
    return json({ ok: false, error: '服务器错误: ' + e.message }, 500);
  }

  return json({ error: 'not found' }, 404);
}

function safeParse(str, fallback) {
  try {
    const val = JSON.parse(str);
    return val === null || val === undefined ? fallback : val;
  } catch {
    return fallback;
  }
}

function makeSoundEvent(type) {
  return JSON.stringify({ id: Date.now() + Math.floor(Math.random() * 1000), type });
}

function normalizeQuestion(q, idx) {
  const stem = String(q.stem || q.text || '').trim();
  const options = Array.isArray(q.options)
    ? q.options
        .map(o => ({
          key: String(o.key || '').trim().toUpperCase(),
          text: String(o.text || '').trim()
        }))
        .filter(o => o.key && o.text)
    : [];
  const answer = String(q.answer || '').trim().toUpperCase();
  const type = q.type === 'multiple' || (answer.length > 1 && /^[A-F]+$/.test(answer)) ? 'multiple' : 'single';
  return {
    id: q.id !== undefined ? q.id : idx + 1,
    chapter: String(q.chapter || '').trim(),
    type,
    stem,
    options,
    answer,
    explanation: String(q.explanation || '').trim()
  };
}

function formatQuestionSummary(q) {
  if (!q) return '';
  const tag = q.type === 'multiple' ? '【多选】' : '【单选】';
  return `${tag}${q.stem || q.text || ''}`;
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

async function advancePhase(env) {
  const game = await env.DB.prepare('SELECT * FROM game WHERE id = 1').first();
  if (!game) return null;
  const now = Date.now();

  if (game.phase === PHASE.COUNTDOWN && game.prepare_end && now >= game.prepare_end) {
    const ev = makeSoundEvent('open');
    const res = await env.DB.prepare(
      "UPDATE game SET phase = 'open', sound_event_json = ? WHERE id = 1 AND phase = 'countdown'"
    ).bind(ev).run();
    game.phase = PHASE.OPEN;
    if (res.meta.changes > 0) game.sound_event_json = ev;
  }

  if (game.phase === PHASE.OPEN && game.countdown_end && now >= game.countdown_end) {
    const ev = makeSoundEvent('timeout');
    const res = await env.DB.prepare(
      "UPDATE game SET phase = 'timeout', countdown_end = NULL, sound_event_json = ? WHERE id = 1 AND phase = 'open'"
    ).bind(ev).run();
    game.phase = PHASE.TIMEOUT;
    game.countdown_end = null;
    if (res.meta.changes > 0) game.sound_event_json = ev;
  }

  return game;
}

function currentQuestion(game) {
  const pool = safeParse(game.questions_json, []);
  const idx = game.current_index ?? -1;
  if (idx >= 0 && idx < pool.length) return pool[idx];
  return null;
}

async function join(request, env) {
  const body = await request.json();
  const expectedCode = env.JOIN_CODE || '';
  if (expectedCode && String(body.code || '').trim() !== expectedCode) {
    return json({ ok: false, error: '邀请码错误' }, 403);
  }
  const group = Number(body.group);
  if (!(group >= 1 && group <= 10)) return json({ ok: false, error: '组号需在 1-10 之间' }, 400);
  const name = String(body.name || '').trim().slice(0, 20);
  if (!name) return json({ ok: false, error: '请输入队名或昵称' }, 400);

  const existing = await env.DB
    .prepare('SELECT id FROM players WHERE group_num = ?')
    .bind(group).first();
  if (existing) return json({ ok: false, error: `第 ${group} 组已被占用` }, 409);

  const id = crypto.randomUUID();
  const token = crypto.randomUUID();
  try {
    await env.DB
      .prepare('INSERT INTO players (id, group_num, name, token, joined_at) VALUES (?, ?, ?, ?, ?)')
      .bind(id, group, name, token, Date.now()).run();
  } catch {
    return json({ ok: false, error: '加入失败，该组可能已被占用' }, 409);
  }
  return json({ ok: true, playerId: id, token, group, name });
}

async function buzz(request, env) {
  const { playerId, token } = await request.json();
  const player = await env.DB
    .prepare('SELECT group_num, name FROM players WHERE id = ? AND token = ?')
    .bind(playerId, token).first();
  if (!player) return json({ ok: false, error: '身份无效' }, 401);

  const game = await advancePhase(env);
  if (!game) return json({ ok: false, error: '比赛未初始化' }, 500);

  if (game.tiebreak_active) {
    const allowed = safeParse(game.tiebreak_groups_json, []);
    if (!allowed.includes(player.group_num)) {
      return json({ ok: false, error: '当前为附加赛，本组未参与' }, 403);
    }
  }

  const banned = safeParse(game.banned_groups_json, []);
  if (banned.includes(player.group_num)) {
    return json({ ok: false, error: '本题已作答，不可补抢' }, 403);
  }

  if (game.phase !== PHASE.OPEN) {
    return json({ ok: false, error: '当前不可抢答', phase: game.phase });
  }

  const now = Date.now();
  if (game.countdown_end && now > game.countdown_end) {
    return json({ ok: false, error: '时间到' });
  }

  const ev = makeSoundEvent('buzz');
  const result = await env.DB.prepare(
    "UPDATE game SET phase = 'locked', winner_group = ?, winner_name = ?, winner_time = ?, countdown_end = NULL, judged_this_question = 0, sound_event_json = ? WHERE id = 1 AND phase = 'open'"
  ).bind(player.group_num, player.name, now, ev).run();

  if (result.meta.changes === 0) {
    const after = await env.DB.prepare('SELECT winner_group, winner_name FROM game WHERE id = 1').first();
    return json({ ok: false, error: '慢了一步', winner: after });
  }

  return json({
    ok: true,
    serverTime: now,
    winner: { group: player.group_num, name: player.name, time: now }
  });
}

function buildPublicState(game, players, me, countRow) {
  const q = currentQuestion(game);
  const revealed = !!game.answer_revealed;
  const scores = safeParse(game.scores_json, {});
  const bannedGroups = safeParse(game.banned_groups_json, []);
  const tiebreakGroups = safeParse(game.tiebreak_groups_json, []);
  const soundEvent = safeParse(game.sound_event_json, null);

  const publicQuestion = q
    ? {
        id: q.id,
        chapter: q.chapter || '',
        type: q.type || 'single',
        stem: q.stem || q.text || game.question_text || '',
        options: Array.isArray(q.options) ? q.options : []
      }
    : (game.question_text
        ? { id: 0, chapter: '', type: 'single', stem: game.question_text, options: [] }
        : null);

  const base = {
    ok: true,
    serverTime: Date.now(),
    phase: game.phase,
    questionNumber: (game.current_index ?? -1) >= 0 ? game.current_index + 1 : 0,
    totalQuestions: game.total_questions || 0,
    questionText: publicQuestion ? publicQuestion.stem : '',
    question: publicQuestion,
    quizTitle: game.quiz_title || '',
    prepareEnd: game.prepare_end || null,
    countdownEnd: game.countdown_end || null,
    winner: game.winner_group
      ? { group: game.winner_group, name: game.winner_name, time: game.winner_time }
      : null,
    answerRevealed: revealed,
    scores,
    bannedGroups,
    rebuzzCount: game.rebuzz_count || 0,
    tiebreakActive: !!game.tiebreak_active,
    tiebreakGroups,
    soundEvent,
    playerCount: countRow ? countRow.c : (players ? players.length : 0)
  };

  if (revealed && q) {
    base.revealedAnswer = q.answer || '';
    base.revealedExplanation = q.explanation || '';
  }

  if (me !== undefined) base.me = me;
  if (players) base.players = players;

  return base;
}

async function getPlayerState(request, env) {
  const url = new URL(request.url);
  const playerId = url.searchParams.get('playerId');
  const token = url.searchParams.get('token');

  const game = await advancePhase(env);

  let me = null;
  if (playerId && token) {
    const p = await env.DB
      .prepare('SELECT group_num, name FROM players WHERE id = ? AND token = ?')
      .bind(playerId, token).first();
    if (p) me = { group: p.group_num, name: p.name };
  }

  const countRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM players').first();
  return json(buildPublicState(game, null, me, countRow));
}

async function getDisplayState(request, env) {
  const game = await advancePhase(env);
  const playersRes = await env.DB.prepare('SELECT group_num, name FROM players ORDER BY group_num').all();
  const players = (playersRes.results || []).map(p => ({ group: p.group_num, name: p.name }));
  return json(buildPublicState(game, players, undefined, { c: players.length }));
}

async function getAdminState(request, env) {
  const url = new URL(request.url);
  if (url.searchParams.get('password') !== (env.ADMIN_PASSWORD || 'admin123')) {
    return json({ ok: false, error: '密码错误' }, 401);
  }

  const game = await advancePhase(env);
  const playersRes = await env.DB
    .prepare('SELECT id, group_num, name FROM players ORDER BY group_num').all();
  const players = (playersRes.results || []).map(p => ({
    id: p.id,
    group: p.group_num,
    name: p.name
  }));

  const q = currentQuestion(game);
  const scores = safeParse(game.scores_json, {});
  const pool = safeParse(game.questions_json, []);
  const allPool = safeParse(game.all_pool_json, []);
  const usedIds = safeParse(game.used_ids_json, []);
  const bannedGroups = safeParse(game.banned_groups_json, []);
  const tiebreakGroups = safeParse(game.tiebreak_groups_json, []);
  const scoreHistory = safeParse(game.score_history_json, []);
  const usedSet = new Set(usedIds);
  const unusedCount = allPool.filter(item => !usedSet.has(item.id)).length;

  return json({
    ok: true,
    serverTime: Date.now(),
    phase: game.phase,
    questionNumber: (game.current_index ?? -1) >= 0 ? game.current_index + 1 : 0,
    totalQuestions: game.total_questions || 0,
    currentIndex: game.current_index ?? -1,
    questionText: q ? (q.stem || q.text || '') : (game.question_text || ''),
    question: q
      ? {
          id: q.id,
          chapter: q.chapter || '',
          type: q.type || 'single',
          stem: q.stem || q.text || '',
          options: Array.isArray(q.options) ? q.options : []
        }
      : null,
    prepareEnd: game.prepare_end || null,
    countdownEnd: game.countdown_end || null,
    winner: game.winner_group
      ? { group: game.winner_group, name: game.winner_name, time: game.winner_time }
      : null,
    players,
    answerRevealed: !!game.answer_revealed,
    currentAnswer: q ? (q.answer || '') : '',
    currentExplanation: q ? (q.explanation || '') : '',
    scores,
    quizTitle: game.quiz_title || '',
    allPoolCount: allPool.length,
    unusedCount,
    bannedGroups,
    rebuzzCount: game.rebuzz_count || 0,
    judgedThisQuestion: !!game.judged_this_question,
    tiebreakActive: !!game.tiebreak_active,
    tiebreakGroups,
    canUndo: scoreHistory.length > 0,
    lastUndoLabel: scoreHistory.length > 0 ? scoreHistory[scoreHistory.length - 1].label : '',
    poolPreview: pool.map((x, i) => ({
      index: i,
      id: x.id,
      type: x.type || 'single',
      summary: formatQuestionSummary(x)
    }))
  });
}

async function adminAction(request, env) {
  const { password, action, payload = {} } = await request.json();
  if (password !== (env.ADMIN_PASSWORD || 'admin123')) {
    return json({ ok: false, error: '密码错误' }, 401);
  }

  if (action === 'importQuestions') {
    const raw = payload.questions;
    if (!Array.isArray(raw) || raw.length === 0) {
      return json({ ok: false, error: '题库为空或格式错误' });
    }
    const cleaned = [];
    for (let i = 0; i < raw.length; i++) {
      const nq = normalizeQuestion(raw[i] || {}, i);
      if (!nq.stem || !nq.answer) {
        return json({ ok: false, error: `第 ${i + 1} 题缺少题干或答案` });
      }
      cleaned.push(nq);
    }

    const shuffled = shuffleArray(cleaned);
    const pickCount = Number(payload.pickCount) || 0;
    const picked = pickCount > 0 && pickCount < shuffled.length
      ? shuffled.slice(0, pickCount)
      : shuffled;
    const usedIds = picked.map(q => q.id);

    await env.DB.prepare(
      `UPDATE game SET
        all_pool_json = ?,
        questions_json = ?,
        used_ids_json = ?,
        total_questions = ?,
        current_index = -1,
        quiz_title = ?,
        phase = 'idle',
        question_text = '',
        question_number = 0,
        winner_group = NULL,
        winner_name = NULL,
        winner_time = NULL,
        countdown_end = NULL,
        prepare_end = NULL,
        answer_revealed = 0,
        banned_groups_json = '[]',
        rebuzz_count = 0,
        judged_this_question = 0,
        tiebreak_active = 0,
        tiebreak_groups_json = '[]',
        scores_json = '{}',
        score_history_json = '[]',
        sound_event_json = '{}'
      WHERE id = 1`
    ).bind(
      JSON.stringify(cleaned),
      JSON.stringify(picked),
      JSON.stringify(usedIds),
      picked.length,
      String(payload.title || '')
    ).run();

    return json({ ok: true, total: picked.length, allTotal: cleaned.length });
  }

  if (action === 'nextFromPool' || action === 'prevFromPool' || action === 'jumpToQuestion') {
    const game = await env.DB.prepare('SELECT * FROM game WHERE id = 1').first();
    const pool = safeParse(game.questions_json, []);
    if (pool.length === 0) return json({ ok: false, error: '请先导入题库' });

    let targetIdx = game.current_index ?? -1;
    if (action === 'nextFromPool') targetIdx += 1;
    else if (action === 'prevFromPool') targetIdx -= 1;
    else targetIdx = Number(payload.index);

    if (targetIdx < 0 || targetIdx >= pool.length) {
      return json({ ok: false, error: action === 'prevFromPool' ? '已是第一题' : '已到最后一题' });
    }

    const q = pool[targetIdx];
    await env.DB.prepare(
      `UPDATE game SET
        current_index = ?,
        question_number = ?,
        question_text = ?,
        phase = 'idle',
        winner_group = NULL,
        winner_name = NULL,
        winner_time = NULL,
        countdown_end = NULL,
        prepare_end = NULL,
        answer_revealed = 0,
        banned_groups_json = '[]',
        rebuzz_count = 0,
        judged_this_question = 0
      WHERE id = 1`
    ).bind(targetIdx, targetIdx + 1, q.stem || q.text || '').run();

    return json({ ok: true, index: targetIdx });
  }

  if (action === 'open') {
    const game = await env.DB.prepare('SELECT * FROM game WHERE id = 1').first();
    const q = currentQuestion(game);
    if (!q && (!game.question_text || !game.question_text.trim())) {
      return json({ ok: false, error: '请先切换到具体题目' });
    }
    const prepareSeconds = Math.max(0, Number(payload.prepareSeconds) || 0);
    const buzzSeconds = Math.max(1, Number(payload.seconds) || 10);
    const now = Date.now();
    const prepareEnd = now + prepareSeconds * 1000;
    const countdownEnd = prepareEnd + buzzSeconds * 1000;
    const phase = prepareSeconds > 0 ? PHASE.COUNTDOWN : PHASE.OPEN;
    const ev = prepareSeconds === 0 ? makeSoundEvent('open') : makeSoundEvent('countdown');

    await env.DB.prepare(
      `UPDATE game SET
        phase = ?,
        winner_group = NULL,
        winner_name = NULL,
        winner_time = NULL,
        prepare_end = ?,
        countdown_end = ?,
        judged_this_question = 0,
        sound_event_json = ?
      WHERE id = 1`
    ).bind(phase, prepareEnd, countdownEnd, ev).run();

    return json({ ok: true, serverTime: now });
  }

  if (action === 'rebuzz') {
    const game = await env.DB.prepare('SELECT * FROM game WHERE id = 1').first();
    if ((game.rebuzz_count || 0) !== 1) {
      return json({ ok: false, error: '当前不可补抢（仅首次答错后可补抢一次）' });
    }
    const prepareSeconds = Math.max(0, Number(payload.prepareSeconds) || 0);
    const buzzSeconds = Math.max(1, Number(payload.seconds) || 10);
    const now = Date.now();
    const prepareEnd = now + prepareSeconds * 1000;
    const countdownEnd = prepareEnd + buzzSeconds * 1000;
    const phase = prepareSeconds > 0 ? PHASE.COUNTDOWN : PHASE.OPEN;
    const ev = prepareSeconds === 0 ? makeSoundEvent('open') : makeSoundEvent('countdown');

    await env.DB.prepare(
      `UPDATE game SET
        phase = ?,
        winner_group = NULL,
        winner_name = NULL,
        winner_time = NULL,
        prepare_end = ?,
        countdown_end = ?,
        judged_this_question = 0,
        sound_event_json = ?
      WHERE id = 1`
    ).bind(phase, prepareEnd, countdownEnd, ev).run();

    return json({ ok: true, serverTime: now });
  }

  if (action === 'lock') {
    await env.DB.prepare(
      "UPDATE game SET phase = 'locked', countdown_end = NULL WHERE id = 1 AND phase IN ('open', 'countdown')"
    ).run();
    return json({ ok: true });
  }

  if (action === 'reset') {
    await env.DB.prepare(
      `UPDATE game SET
        phase = 'idle',
        winner_group = NULL,
        winner_name = NULL,
        winner_time = NULL,
        countdown_end = NULL,
        prepare_end = NULL,
        answer_revealed = 0,
        banned_groups_json = '[]',
        rebuzz_count = 0,
        judged_this_question = 0
      WHERE id = 1`
    ).run();
    return json({ ok: true });
  }

  if (action === 'judge') {
    const game = await env.DB.prepare('SELECT * FROM game WHERE id = 1').first();
    if (!game.winner_group) {
      return json({ ok: false, error: '当前无抢答获胜组' });
    }
    if (game.judged_this_question) {
      return json({ ok: false, error: '本轮抢答已判分，如需修改请先撤销' });
    }

    const scores = safeParse(game.scores_json, {});
    const history = safeParse(game.score_history_json, []);
    const banned = safeParse(game.banned_groups_json, []);
    const rebuzzCount = game.rebuzz_count || 0;
    const g = String(game.winner_group);
    const points = Number(payload.points ?? 1);
    const penalty = Number(payload.penalty ?? 0);

    const snapshot = {
      scores: { ...scores },
      bannedGroups: [...banned],
      rebuzzCount,
      phase: game.phase,
      judged: !!game.judged_this_question,
      label: payload.correct
        ? `第 ${g} 组答对 +${points}`
        : `第 ${g} 组答错${penalty > 0 ? ` -${penalty}` : ''}`
    };
    history.push(snapshot);
    if (history.length > 30) history.shift();

    let nextPhase = game.phase;
    let nextRebuzzCount = rebuzzCount;
    let soundType = 'correct';

    if (payload.correct) {
      scores[g] = (scores[g] || 0) + points;
      soundType = 'correct';
    } else {
      if (penalty > 0) scores[g] = (scores[g] || 0) - penalty;
      if (!banned.includes(game.winner_group)) banned.push(game.winner_group);
      if (rebuzzCount === 0) {
        nextRebuzzCount = 1;
        soundType = 'wrong';
      } else {
        nextRebuzzCount = 2;
        nextPhase = PHASE.VOID;
        soundType = 'void';
      }
    }

    await env.DB.prepare(
      `UPDATE game SET
        scores_json = ?,
        score_history_json = ?,
        banned_groups_json = ?,
        rebuzz_count = ?,
        phase = ?,
        judged_this_question = 1,
        sound_event_json = ?
      WHERE id = 1`
    ).bind(
      JSON.stringify(scores),
      JSON.stringify(history),
      JSON.stringify(banned),
      nextRebuzzCount,
      nextPhase,
      makeSoundEvent(soundType)
    ).run();

    return json({ ok: true, scores, rebuzzCount: nextRebuzzCount, phase: nextPhase });
  }

  if (action === 'adjustScore') {
    const game = await env.DB.prepare('SELECT * FROM game WHERE id = 1').first();
    const scores = safeParse(game.scores_json, {});
    const history = safeParse(game.score_history_json, []);
    const g = String(payload.group);
    const delta = Number(payload.delta) || 0;

    history.push({
      scores: { ...scores },
      bannedGroups: safeParse(game.banned_groups_json, []),
      rebuzzCount: game.rebuzz_count || 0,
      phase: game.phase,
      judged: !!game.judged_this_question,
      label: `手动调整第 ${g} 组 ${delta >= 0 ? '+' : ''}${delta}`
    });
    if (history.length > 30) history.shift();

    scores[g] = (scores[g] || 0) + delta;
    await env.DB.prepare(
      'UPDATE game SET scores_json = ?, score_history_json = ? WHERE id = 1'
    ).bind(JSON.stringify(scores), JSON.stringify(history)).run();

    return json({ ok: true, scores });
  }

  if (action === 'undoScore') {
    const game = await env.DB.prepare('SELECT * FROM game WHERE id = 1').first();
    const history = safeParse(game.score_history_json, []);
    if (history.length === 0) return json({ ok: false, error: '没有可撤销的记录' });

    const last = history.pop();
    await env.DB.prepare(
      `UPDATE game SET
        scores_json = ?,
        score_history_json = ?,
        banned_groups_json = ?,
        rebuzz_count = ?,
        phase = ?,
        judged_this_question = ?
      WHERE id = 1`
    ).bind(
      JSON.stringify(last.scores || {}),
      JSON.stringify(history),
      JSON.stringify(last.bannedGroups || []),
      last.rebuzzCount || 0,
      last.phase || PHASE.LOCKED,
      last.judged ? 1 : 0
    ).run();

    return json({ ok: true, undone: last.label });
  }

  if (action === 'revealAnswer') {
    await env.DB.prepare(
      "UPDATE game SET answer_revealed = 1, phase = 'revealed', sound_event_json = ? WHERE id = 1"
    ).bind(makeSoundEvent('reveal')).run();
    return json({ ok: true });
  }

  if (action === 'startTiebreak') {
    const game = await env.DB.prepare('SELECT * FROM game WHERE id = 1').first();
    const groups = Array.isArray(payload.groups)
      ? [...new Set(payload.groups.map(Number).filter(n => n >= 1 && n <= 10))].sort((a, b) => a - b)
      : [];
    if (groups.length < 2) {
      return json({ ok: false, error: '附加赛请至少勾选 2 个组' });
    }
    const count = Math.min(10, Math.max(1, Number(payload.count) || 3));
    const allPool = safeParse(game.all_pool_json, []);
    const usedIds = safeParse(game.used_ids_json, []);
    const usedSet = new Set(usedIds);
    const remaining = allPool.filter(q => !usedSet.has(q.id));

    if (remaining.length < count) {
      return json({
        ok: false,
        error: `未抽取的剩余题目仅剩 ${remaining.length} 题，不足 ${count} 题`
      });
    }

    const picked = shuffleArray(remaining).slice(0, count);
    const nextUsedIds = [...usedIds, ...picked.map(q => q.id)];
    const firstQ = picked[0];

    await env.DB.prepare(
      `UPDATE game SET
        questions_json = ?,
        used_ids_json = ?,
        total_questions = ?,
        current_index = 0,
        question_number = 1,
        question_text = ?,
        phase = 'idle',
        winner_group = NULL,
        winner_name = NULL,
        winner_time = NULL,
        countdown_end = NULL,
        prepare_end = NULL,
        answer_revealed = 0,
        banned_groups_json = '[]',
        rebuzz_count = 0,
        judged_this_question = 0,
        tiebreak_active = 1,
        tiebreak_groups_json = ?
      WHERE id = 1`
    ).bind(
      JSON.stringify(picked),
      JSON.stringify(nextUsedIds),
      picked.length,
      firstQ.stem || firstQ.text || '',
      JSON.stringify(groups)
    ).run();

    return json({ ok: true, total: picked.length, groups });
  }

  if (action === 'endTiebreak') {
    await env.DB.prepare(
      `UPDATE game SET
        tiebreak_active = 0,
        tiebreak_groups_json = '[]',
        phase = 'idle',
        winner_group = NULL,
        winner_name = NULL,
        winner_time = NULL,
        countdown_end = NULL,
        prepare_end = NULL,
        banned_groups_json = '[]',
        rebuzz_count = 0,
        judged_this_question = 0
      WHERE id = 1`
    ).run();
    return json({ ok: true });
  }

  if (action === 'kick') {
    await env.DB.prepare('DELETE FROM players WHERE id = ?').bind(payload.playerId).run();
    return json({ ok: true });
  }

  if (action === 'clearPlayers') {
    await env.DB.prepare('DELETE FROM players').run();
    return json({ ok: true });
  }

  if (action === 'resetScores') {
    await env.DB.prepare("UPDATE game SET scores_json = '{}', score_history_json = '[]' WHERE id = 1").run();
    return json({ ok: true });
  }

  if (action === 'resetAll') {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM players'),
      env.DB.prepare(
        `UPDATE game SET
          phase = 'idle',
          question_number = 0,
          current_index = -1,
          question_text = '',
          questions_json = '[]',
          all_pool_json = '[]',
          used_ids_json = '[]',
          total_questions = 0,
          quiz_title = '',
          winner_group = NULL,
          winner_name = NULL,
          winner_time = NULL,
          countdown_end = NULL,
          prepare_end = NULL,
          answer_revealed = 0,
          banned_groups_json = '[]',
          rebuzz_count = 0,
          judged_this_question = 0,
          tiebreak_active = 0,
          tiebreak_groups_json = '[]',
          scores_json = '{}',
          score_history_json = '[]',
          sound_event_json = '{}'
        WHERE id = 1`
      )
    ]);
    return json({ ok: true });
  }

  return json({ ok: false, error: '未知操作' }, 400);
}
