/**
 * Adedonha — Jogo da Família (backend do modo online)
 * ---------------------------------------------------
 * Sincroniza os celulares dos jogadores (sala online de até 8) por
 * polling, no mesmo padrão já usado
 * no Controle de Chegada da SECOSE: planilha Google privada + Apps Script.
 *
 * Como ligar (uma vez só):
 *   1. Crie uma planilha Google privada (ex.: "Adedonha — salas online").
 *   2. Nela, abra Extensões > Apps Script, apague o conteúdo e cole
 *      este arquivo inteiro. (Alternativa: script avulso e preencher
 *      SPREADSHEET_ID abaixo com o ID da planilha.)
 *   3. Implantar > Nova implantação > App da Web:
 *        Executar como: Eu
 *        Quem pode acessar: Qualquer pessoa
 *      Autorize o acesso à planilha quando o Google pedir.
 *   4. Copie a URL terminada em /exec e cole em SYNC_URL no HTML
 *      publicado do jogo. Pronto: criar/entrar na sala destrava.
 *
 * A aba "Salas" guarda uma linha por sala: código, JSON da partida e
 * data da última atualização. Salas paradas há mais de 7 dias são
 * apagadas quando uma sala nova é criada.
 *
 * Contrato (o mesmo comentado no HTML do jogo):
 *   POST {action:"create", name, settings}      -> {ok, code, playerId, state}
 *   POST {action:"join", code, name}            -> {ok, playerId, state}
 *   GET  ?action=state&code=XXXX&playerId=ID    -> {ok, state}
 *   POST {action:"start", code, playerId}       (só o anfitrião)
 *   POST {action:"submit", code, playerId, answers, stop}
 *   POST {action:"progress", code, playerId, themeIdx,
 *         kind:"filled"|"skipped"}  -> {ok, applied, deltaMs, state}
 *   POST {action:"veto", code, playerId, themeIdx, targetId, invalid}
 *   POST {action:"next", code, playerId}        (só o anfitrião)
 *   POST {action:"rematch", code, playerId}     (só o anfitrião, fase final)
 *   POST {action:"leave", code, playerId}       (sai da sala/partida)
 *   GET  (sem action)                           -> ping {ok, app, versao}
 *
 * Regras espelhadas do modo local:
 *   - resposta única válida = 10, repetida = 5, em branco ou letra
 *     errada (ou vetada) = 0;
 *   - bônus STOP +5 para quem apertou STOP com todos os temas
 *     preenchidos e ainda dentro do seu tempo (só o primeiro STOP);
 *   - regra opcional settings.timeBonusRule (liga/desliga na
 *     criação da sala; ausente/desligada = comportamento clássico,
 *     deadline único da sala e progress sem efeito). Ligada:
 *     relógio individual, campo preenchido com a letra sorteada
 *     ganha +1s uma vez por campo; campo pulado perde 2s uma vez
 *     por campo e não pode ganhar +1s depois (o primeiro progress
 *     de cada campo é o que vale). O state expõe
 *     players[].deadline (e players[].progress/finished); o
 *     deadline geral continua existindo e é o maior prazo ativo,
 *     para clientes antigos não encerrarem a rodada cedo demais.
 *     Quando o tempo de um jogador acaba, ele fica encerrado/
 *     enviado com o que tiver (janela curta de tolerância para o
 *     envio automático das respostas chegar), sem travar os demais;
 *   - sala online de até 8 jogadores: join no lobby até lotar
 *     (9º recebe erro de sala cheia), start exige pelo menos 2 e
 *     a pontuação compara todos (única entre todos = 10,
 *     repetida por 2 ou mais = 5);
 *   - maxPossible soma (temas x 10 + 5) a cada rodada iniciada;
 *   - respostas e bônus só aparecem no state em reveal/final.
 */

var SPREADSHEET_ID = ''; // vazio = planilha à qual o script está ligado
var SHEET_NAME = 'Salas';
var HEADERS = ['code', 'json', 'updated_at'];
var APP_NAME = 'adedonha-jogo-da-familia';
var APP_VERSION = 4;

var CLOSING_MS = 8000;      // janela curta após o STOP para os demais enviarem
var SUBMIT_GRACE_MS = 15000; // tolerância após o deadline p/ envio chegar
var FILLED_BONUS_MS = 1000;  // +1s por campo preenchido com a letra
var SKIPPED_PENALTY_MS = 2000; // -2s por campo pulado
var ROOM_TTL_MS = 7 * 24 * 60 * 60 * 1000;
var MAX_PLAYERS = 8;

var PAPER_THEMES = ['Nome', 'Objeto', 'Animal', 'Comida', 'CEP',
  'Minha sogra é', 'FSD', 'Cor', 'Parte do corpo humano'];
var EASY_LETTERS = 'ABCDEFGHIJLMNOPQRSTUV'.split('');
var ALL_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
var CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/* ---------------- utilidades ---------------- */

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
function ok_(extra) {
  var r = { ok: true };
  if (extra) for (var k in extra) r[k] = extra[k];
  return out_(r);
}
function err_(msg) { return out_({ ok: false, error: msg }); }

function clean_(s, max) {
  return String(s == null ? '' : s)
    .replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max || 160);
}
function clampInt_(v, min, max, fallback) {
  var n = parseInt(v, 10);
  if (isNaN(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}
function normalize_(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().trim().replace(/\s+/g, ' ');
}
function startsWithLetter_(value, letter) {
  var n = normalize_(value);
  return n.length > 0 && n.charAt(0).toUpperCase() === letter;
}
function cleanThemeList_(list, maxItems) {
  var seen = {}, out = [];
  if (!list || typeof list.length !== 'number') return out;
  for (var i = 0; i < list.length && out.length < (maxItems || 30); i++) {
    var t = clean_(list[i], 60);
    var key = normalize_(t);
    if (t && !seen[key]) { seen[key] = true; out.push(t); }
  }
  return out;
}
function shufflePick_(pool, count) {
  var bag = pool.slice(), picked = [];
  while (picked.length < count && bag.length) {
    picked.push(bag.splice(Math.floor(Math.random() * bag.length), 1)[0]);
  }
  return picked;
}

function hasFilled_(answers) {
  return (answers || []).some(function (a) { return !!clean_(a, 40); });
}
/** Campo vazio do envio novo nunca apaga resposta já recebida. */
function mergeAnswers_(oldAnswers, newAnswers) {
  return (newAnswers || []).map(function (a, ti) {
    return a || (oldAnswers || [])[ti] || '';
  });
}
/** Índices pulados (progress) + flags booleanas p/ cliente atual. */
function skippedIndices_(room, p) {
  var out = [];
  var n = (room.themes || []).length;
  for (var ti = 0; ti < n; ti++) {
    if (p.progress && p.progress[ti] === 'skipped') out.push(ti);
  }
  return out;
}
/** Aceita skipped como flags booleanas (cliente) ou índices. */
function applySkippedPayload_(room, p, skipped) {
  if (!skipped || typeof skipped.length !== 'number') return;
  ensurePlayerClock_(room, p);
  var n = (room.themes || []).length;
  for (var i = 0; i < skipped.length; i++) {
    var ti = null;
    if (skipped[i] === true) ti = i;
    else if (typeof skipped[i] === 'number') ti = skipped[i];
    if (ti !== null && ti >= 0 && ti < n && !p.progress[ti]) {
      p.progress[ti] = 'skipped';
    }
  }
}

/* ---------------- planilha ---------------- */

function sheet_() {
  var ss = SPREADSHEET_ID
    ? SpreadsheetApp.openById(SPREADSHEET_ID)
    : SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET_NAME) || ss.insertSheet(SHEET_NAME);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
  }
  return sh;
}

/** Lê todas as salas: [{row, code, room, updatedAt}] (room pode ser null se JSON quebrado). */
function readRooms_(sh) {
  var last = sh.getLastRow();
  if (last < 2) return [];
  var vals = sh.getRange(2, 1, last - 1, HEADERS.length).getValues();
  var rooms = [];
  for (var i = 0; i < vals.length; i++) {
    var code = clean_(vals[i][0], 16).toUpperCase();
    if (!code) continue;
    var room = null;
    try { room = JSON.parse(String(vals[i][1] || '')); } catch (e) { room = null; }
    rooms.push({
      row: i + 2, code: code, room: room,
      updatedAt: vals[i][2] instanceof Date ? vals[i][2].getTime()
        : (Date.parse(String(vals[i][2] || '')) || 0)
    });
  }
  return rooms;
}

function writeRoom_(sh, entry) {
  entry.room.updatedAt = Date.now();
  var row = entry.row;
  if (!row) { // sala nova: próxima linha livre
    row = sh.getLastRow() + 1;
    entry.row = row;
  }
  var rng = sh.getRange(row, 1, 1, HEADERS.length);
  sh.getRange(row, 1, 1, HEADERS.length).setNumberFormat('@');
  rng.setValues([[entry.room.code, JSON.stringify(entry.room),
    new Date(entry.room.updatedAt).toISOString()]]);
}

function cleanupOldRooms_(sh, rooms) {
  var cutoff = Date.now() - ROOM_TTL_MS;
  // de baixo para cima para não deslocar as linhas ainda não vistas
  for (var i = rooms.length - 1; i >= 0; i--) {
    if (rooms[i].updatedAt && rooms[i].updatedAt < cutoff) {
      sh.deleteRow(rooms[i].row);
    }
  }
}

function findRoom_(rooms, code) {
  code = clean_(code, 16).toUpperCase();
  for (var i = 0; i < rooms.length; i++) {
    if (rooms[i].code === code && rooms[i].room) return rooms[i];
  }
  return null;
}

/** Roda fn(sh, rooms) com a trava do script, para os celulares não se atropelarem. */
function withLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = sheet_();
    return fn(sh, readRooms_(sh));
  } finally {
    lock.releaseLock();
  }
}

/* ---------------- regras da partida ---------------- */

function sanitizeSettings_(s) {
  s = s || {};
  var themeMode = (s.themeMode === 'sorteado' || s.themeMode === 'escolho')
    ? s.themeMode : 'papel';
  var paperThemes = cleanThemeList_(s.paperThemes, 30);
  if (!paperThemes.length) paperThemes = PAPER_THEMES.slice();
  var themes = cleanThemeList_(s.themes, 30);
  if (themeMode !== 'sorteado' && !themes.length) themes = paperThemes.slice();
  var randomBank = cleanThemeList_(s.randomBank, 120);
  if (!randomBank.length) randomBank = paperThemes.slice();
  return {
    rounds: clampInt_(s.rounds, 1, 20, 5),
    timeLimit: clampInt_(s.timeLimit, 15, 600, 90),
    themeMode: themeMode,
    themesPerRound: clampInt_(s.themesPerRound, 1, 20, 8),
    hardLetters: !!s.hardLetters,
    timeBonusRule: !!s.timeBonusRule,
    themes: themes,
    paperThemes: paperThemes,
    randomBank: randomBank
  };
}

function newCode_(rooms) {
  for (var attempt = 0; attempt < 50; attempt++) {
    var code = '';
    for (var i = 0; i < 6; i++) {
      code += CODE_CHARS.charAt(Math.floor(Math.random() * CODE_CHARS.length));
    }
    if (!findRoom_(rooms, code)) return code;
  }
  return null;
}

function pickLetter_(room) {
  var base = room.settings.hardLetters ? ALL_LETTERS : EASY_LETTERS;
  var available = base.filter(function (l) {
    return room.usedLetters.indexOf(l) === -1;
  });
  if (!available.length) { room.usedLetters = []; available = base.slice(); }
  var letter = available[Math.floor(Math.random() * available.length)];
  room.usedLetters.push(letter);
  return letter;
}

function pickThemes_(room) {
  var s = room.settings;
  if (s.themeMode !== 'sorteado') return s.themes.slice();
  var available = s.randomBank.filter(function (t) {
    return room.usedThemes.indexOf(t) === -1;
  });
  if (available.length < s.themesPerRound) {
    room.usedThemes = [];
    available = s.randomBank.slice();
  }
  var picked = shufflePick_(available, s.themesPerRound);
  room.usedThemes = room.usedThemes.concat(picked);
  return picked;
}

/** Garante os campos do relógio individual (salas antigas inclusive). */
function ensurePlayerClock_(room, p) {
  if (!p.progress || typeof p.progress !== 'object') p.progress = {};
  if (typeof p.finished !== 'boolean') p.finished = !!p.submitted;
  if (typeof p.autoSubmitted !== 'boolean') p.autoSubmitted = false;
  if (typeof p.answersReceived !== 'boolean') {
    p.answersReceived = !!p.submitted && !p.autoSubmitted;
  }
  if (!p.deadline) p.deadline = room.deadline || 0;
  if (typeof p.left !== 'boolean') p.left = false;
  if (typeof p.skippedOut !== 'boolean') p.skippedOut = false;
}

/**
 * Deadline geral compatível: maior prazo entre os jogadores ainda
 * em jogo (ou entre todos, se ninguém estiver em jogo). Assim um
 * cliente antigo, que só lê state.deadline, não encerra a rodada
 * enquanto algum jogador ainda tem tempo individual.
 */
function timeBonusOn_(room) {
  return !!(room.settings && room.settings.timeBonusRule);
}

function syncRoomDeadline_(room) {
  if (!timeBonusOn_(room)) return room.deadline || 0; // clássico: prazo único
  var active = room.players.filter(function (p) { return !p.submitted; });
  var pool = active.length ? active : room.players;
  var max = 0;
  pool.forEach(function (p) {
    ensurePlayerClock_(room, p);
    if (p.deadline > max) max = p.deadline;
  });
  if (max) room.deadline = max;
  return room.deadline || 0;
}

/** Teto do relógio individual: tempo base + no máximo +1s por tema. */
function deadlineCap_(room) {
  return (room.startAt || 0) +
    (room.settings.timeLimit + (room.themes || []).length) * 1000;
}

/**
 * Encerra um jogador pelo relógio: fica enviado com o que tiver.
 * autoSubmitted guarda uma janela curta (SUBMIT_GRACE_MS) para o
 * envio automático das respostas ainda chegar e preencher os
 * campos, sem reabrir o jogo para ele.
 */
function finishPlayerByClock_(room, p, now) {
  ensurePlayerClock_(room, p);
  if (p.submitted) return false;
  p.finished = true;
  p.submitted = true;
  p.autoSubmitted = true;
  if (!p.answers || p.answers.length !== (room.themes || []).length) {
    var old = p.answers || [];
    p.answers = (room.themes || []).map(function (_, ti) { return old[ti] || ''; });
  }
  syncRoomDeadline_(room);
  return true;
}

/** true se ainda falta chegar resposta de quem o relógio encerrou. */
function autoAnswerPending_(room, now) {
  return room.players.some(function (p) {
    ensurePlayerClock_(room, p);
    // quem zerou pulando não segura o reveal: o envio dele ainda
    // é aceito na tolerância, já na conferência
    return p.autoSubmitted && !p.answersReceived && !p.skippedOut && !p.left &&
      now <= p.deadline + SUBMIT_GRACE_MS;
  });
}

/**
 * Reveal quando todos enviaram/encerraram e não há resposta
 * automática ainda a caminho dentro da tolerância.
 */
function maybeReveal_(room, now) {
  if (room.phase !== 'playing' && room.phase !== 'closing') return false;
  var everyone = room.players.every(function (p) { return p.submitted; });
  if (!everyone || autoAnswerPending_(room, now)) return false;
  if (room.phase === 'closing' && room.closingUntil) {
    room.graceUntil = Math.max(room.graceUntil || 0,
      room.closingUntil + SUBMIT_GRACE_MS);
  }
  room.phase = 'reveal';
  room.closingUntil = 0;
  return true;
}

/** Começa a rodada atual do room: sorteia letra/temas e zera respostas. */
function startRound_(room) {
  var now = Date.now();
  room.phase = 'playing';
  room.letter = pickLetter_(room);
  room.themes = pickThemes_(room);
  room.startAt = now;
  room.deadline = now + room.settings.timeLimit * 1000;
  room.closingUntil = 0;
  room.graceUntil = 0;
  room.stopBy = '';
  room.stopByName = '';
  room.invalid = {};
  room.maxPossible += room.themes.length * 10 + 5;
  room.players.forEach(function (p) {
    p.submitted = false;
    p.answers = room.themes.map(function () { return ''; });
    p.bonus = 0;
    p.deadline = room.deadline; // cada um parte do mesmo tempo base
    p.progress = {};
    p.finished = false;
    p.autoSubmitted = false;
    p.answersReceived = false;
    p.skippedOut = false;
    if (p.left) { // saiu: não trava a rodada seguinte
      p.submitted = true;
      p.finished = true;
      p.answersReceived = true;
    }
  });
}

/**
 * Avança fases pelo relógio individual: quem passou do próprio
 * deadline fica encerrado/enviado sem travar os demais; closing
 * vencido vira reveal; playing vira reveal quando todos
 * enviaram/encerraram (respeitada a tolerância do envio
 * automático de quem o relógio encerrou).
 * Retorna true se mexeu na sala (precisa salvar).
 */
function tick_(room) {
  var now = Date.now();
  var changed = false;
  room.players.forEach(function (p) { ensurePlayerClock_(room, p); });

  if (room.phase === 'playing' && !timeBonusOn_(room)) {
    // clássico: deadline único da sala + tolerância de envio
    if (now > room.deadline + SUBMIT_GRACE_MS) {
      room.graceUntil = room.deadline + SUBMIT_GRACE_MS;
      room.phase = 'reveal';
      changed = true;
    }
  } else if (room.phase === 'playing') {
    room.players.forEach(function (p) {
      if (!p.submitted && p.deadline && now >= p.deadline) {
        if (finishPlayerByClock_(room, p, now)) changed = true;
      }
    });
    if (maybeReveal_(room, now)) changed = true;
  } else if (room.phase === 'closing') {
    if (now > room.closingUntil) {
      room.graceUntil = Math.max(room.graceUntil || 0,
        room.closingUntil + SUBMIT_GRACE_MS);
      room.phase = 'reveal';
      room.closingUntil = 0;
      changed = true;
    } else if (maybeReveal_(room, now)) {
      changed = true;
    }
  }
  var before = room.deadline;
  syncRoomDeadline_(room);
  if (room.deadline !== before) changed = true;
  return changed;
}

/** Pontos da rodada, igual ao computeScores do cliente. */
function computeRoundScores_(room) {
  var totals = room.players.map(function () { return 0; });
  room.themes.forEach(function (_, ti) {
    var counts = {};
    room.players.forEach(function (p, pi) {
      var raw = (p.answers || [])[ti] || '';
      if (raw && startsWithLetter_(raw, room.letter) && !room.invalid[ti + '-' + pi]) {
        var key = normalize_(raw);
        counts[key] = (counts[key] || 0) + 1;
      }
    });
    room.players.forEach(function (p, pi) {
      var raw = (p.answers || [])[ti] || '';
      var pts = 0;
      if (raw && startsWithLetter_(raw, room.letter) && !room.invalid[ti + '-' + pi]) {
        pts = counts[normalize_(raw)] > 1 ? 5 : 10;
      }
      totals[pi] += pts;
    });
  });
  return totals.map(function (t, pi) { return t + (room.players[pi].bonus || 0); });
}

/** State público: respostas/bônus/vetos só em reveal/final. */
function publicState_(room) {
  var reveal = room.phase === 'reveal' || room.phase === 'final';
  return {
    code: room.code,
    phase: room.phase,
    round: room.round,
    roundsTotal: room.roundsTotal,
    letter: room.letter || '',
    themes: room.themes || [],
    startAt: room.startAt || 0,
    // deadline geral compatível: no closing conta a janela curta do
    // STOP; fora dele, é o maior prazo individual ainda ativo. O
    // relógio de cada jogador vai em players[].deadline.
    deadline: room.phase === 'closing'
      ? room.closingUntil : syncRoomDeadline_(room),
    closingUntil: room.closingUntil || 0,
    serverNow: Date.now(),
    hostId: room.hostId,
    timeBonusRule: timeBonusOn_(room),
    stopById: room.stopBy || '',
    stopByName: room.stopByName || (function () {
      var sp = room.players.filter(function (x) {
        return x.id === room.stopBy;
      })[0];
      return sp ? sp.name : '';
    })(),
    maxPlayers: MAX_PLAYERS,
    maxPossible: room.maxPossible || 0,
    invalid: reveal ? (room.invalid || {}) : {},
    players: room.players.map(function (p) {
      ensurePlayerClock_(room, p);
      var progress = {};
      for (var k in p.progress) progress[k] = p.progress[k];
      return {
        id: p.id,
        name: p.name,
        score: p.score,
        submitted: !!p.submitted,
        finished: !!p.finished,
        deadline: p.deadline || 0,
        left: !!p.left,
        skipped: skippedIndices_(room, p),
        skippedFlags: (room.themes || []).map(function (_, ti) {
          return !!(p.progress && p.progress[ti] === 'skipped');
        }),
        progress: progress,
        answers: reveal ? (p.answers || []).slice() : [],
        bonus: reveal ? (p.bonus || 0) : 0
      };
    }),
    history: room.history || []
  };
}

function playerIndex_(room, playerId) {
  for (var i = 0; i < room.players.length; i++) {
    if (room.players[i].id === playerId) return i;
  }
  return -1;
}

/* ---------------- ações ---------------- */

function actionCreate_(body) {
  return withLock_(function (sh, rooms) {
    cleanupOldRooms_(sh, rooms);
    rooms = readRooms_(sh); // relê após a limpeza (linhas podem ter mudado)
    var code = newCode_(rooms);
    if (!code) return err_('Não consegui gerar um código de sala. Tente de novo.');
    var settings = sanitizeSettings_(body.settings);
    var hostId = Utilities.getUuid();
    var room = {
      code: code,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      hostId: hostId,
      settings: settings,
      phase: 'lobby',
      round: 1,
      roundsTotal: settings.rounds,
      letter: '',
      themes: [],
      startAt: 0,
      deadline: 0,
      closingUntil: 0,
      graceUntil: 0,
      stopBy: '',
      stopByName: '',
      maxPossible: 0,
      invalid: {},
      usedLetters: [],
      usedThemes: [],
      history: [],
      players: [{
        id: hostId,
        name: clean_(body.name, 40) || 'Jogador 1',
        score: 0, submitted: false, answers: [], bonus: 0,
        deadline: 0, progress: {}, finished: false,
        autoSubmitted: false, answersReceived: false,
        left: false, skippedOut: false
      }]
    };
    var entry = { row: 0, code: code, room: room };
    writeRoom_(sh, entry);
    return ok_({ code: code, playerId: hostId, state: publicState_(room) });
  });
}

function actionJoin_(body) {
  return withLock_(function (sh, rooms) {
    var entry = findRoom_(rooms, body.code);
    if (!entry) return err_('Sala não encontrada. Confira o código.');
    var room = entry.room;
    if (tick_(room)) writeRoom_(sh, entry);
    if (room.phase !== 'lobby') {
      return err_('Essa partida já começou. Peça um código de sala nova.');
    }
    if (room.players.length >= MAX_PLAYERS) {
      return err_('Sala cheia: já tem ' + MAX_PLAYERS + ' jogadores.');
    }
    var playerId = Utilities.getUuid();
    if (!room.players.length || playerIndex_(room, room.hostId) === -1) {
      room.hostId = playerId;
    }
    room.players.push({
      id: playerId,
      name: clean_(body.name, 40) || ('Jogador ' + (room.players.length + 1)),
      score: 0, submitted: false, answers: [], bonus: 0,
      deadline: 0, progress: {}, finished: false,
      autoSubmitted: false, answersReceived: false,
      left: false, skippedOut: false
    });
    writeRoom_(sh, entry);
    return ok_({ code: room.code, playerId: playerId, state: publicState_(room) });
  });
}

function actionState_(code, playerId) {
  return withLock_(function (sh, rooms) {
    var entry = findRoom_(rooms, code);
    if (!entry) return err_('Sala não encontrada. Confira o código.');
    if (tick_(entry.room)) writeRoom_(sh, entry);
    return ok_({ state: publicState_(entry.room) });
  });
}

function actionStart_(body) {
  return withLock_(function (sh, rooms) {
    var entry = findRoom_(rooms, body.code);
    if (!entry) return err_('Sala não encontrada. Confira o código.');
    var room = entry.room;
    if (body.playerId !== room.hostId) {
      return err_('Só o anfitrião começa a rodada.');
    }
    if (room.phase !== 'lobby') { // clique repetido: não sorteia de novo
      if (tick_(room)) writeRoom_(sh, entry);
      return ok_({ state: publicState_(room) });
    }
    if (room.players.length < 2) {
      return err_('Aguardando pelo menos mais um jogador entrar na sala.');
    }
    startRound_(room);
    writeRoom_(sh, entry);
    return ok_({ state: publicState_(room) });
  });
}

/**
 * Progresso de um campo no relógio individual:
 *   filled  -> +1s, uma vez por campo (teto: base + 1s por tema)
 *   skipped -> -2s, uma vez por campo; depois não ganha +1s
 * O primeiro progress de cada campo é o que vale (filled depois de
 * skipped não ganha, skipped depois de filled não perde). Se a
 * penalidade levar o deadline para agora/passado, o jogador fica
 * encerrado/enviado na hora, sem travar os demais.
 * O payload do contrato não traz a palavra; se o cliente mandar
 * "answer" junto, o servidor confere a letra antes de dar o +1s.
 */
function actionProgress_(body) {
  return withLock_(function (sh, rooms) {
    var entry = findRoom_(rooms, body.code);
    if (!entry) return err_('Sala não encontrada. Confira o código.');
    var room = entry.room;
    var pi = playerIndex_(room, body.playerId);
    if (pi === -1) return err_('Você não está nesta sala.');
    var player = room.players[pi];
    ensurePlayerClock_(room, player);

    var changed = tick_(room); // relógio pode encerrar alguém antes
    function done(applied, deltaMs, note) {
      if (changed) writeRoom_(sh, entry);
      var extra = { applied: applied, deltaMs: deltaMs, state: publicState_(room) };
      if (note) extra.note = note;
      return ok_(extra);
    }

    if (!timeBonusOn_(room)) return done(false, 0, 'regra-desligada');
    if (room.phase !== 'playing' || player.submitted || player.finished) {
      return done(false, 0, 'fora-de-jogo');
    }
    var ti = clampInt_(body.themeIdx, -1, 999, -1);
    if (ti < 0 || ti >= (room.themes || []).length) {
      return err_('Tema não encontrado.');
    }
    if (body.kind !== 'filled' && body.kind !== 'skipped') {
      return err_('Progresso desconhecido.');
    }
    if (player.progress[ti]) return done(false, 0, 'ja-contado');
    if (body.kind === 'filled' && body.answer != null &&
        !startsWithLetter_(clean_(body.answer, 40), room.letter)) {
      return done(false, 0, 'letra-errada'); // pode corrigir e ganhar depois
    }

    var now = Date.now();
    var before = player.deadline || room.deadline || now;
    player.progress[ti] = body.kind;
    changed = true;
    if (body.kind === 'filled') {
      player.deadline = Math.min(deadlineCap_(room), before + FILLED_BONUS_MS);
    } else {
      player.deadline = before - SKIPPED_PENALTY_MS;
      if (player.deadline <= now) {
        player.deadline = now; // nunca fica no passado sem encerrar
        player.skippedOut = true;
        finishPlayerByClock_(room, player, now);
      }
    }
    syncRoomDeadline_(room);
    maybeReveal_(room, now);
    return done(true, player.deadline - before);
  });
}

function actionSubmit_(body) {
  return withLock_(function (sh, rooms) {
    var entry = findRoom_(rooms, body.code);
    if (!entry) return err_('Sala não encontrada. Confira o código.');
    var room = entry.room;
    var pi = playerIndex_(room, body.playerId);
    if (pi === -1) return err_('Você não está nesta sala.');
    var player = room.players[pi];
    ensurePlayerClock_(room, player);

    // relógio primeiro: quem passou do próprio deadline já fica
    // encerrado/enviado; o envio automático dele ainda pode chegar
    // dentro da tolerância para preencher as respostas.
    var changed = tick_(room);
    var now = Date.now();
    var answers = (room.themes || []).map(function (_, ti) {
      var v = body.answers && body.answers[ti];
      return clean_(v, 40);
    });
    var existingFilled = hasFilled_(player.answers);
    var newFilled = hasFilled_(answers);

    // tolerância: deadline individual + 15s, ou fechamento + 15s
    var graceLimit = Math.max(
      (player.deadline || 0) + SUBMIT_GRACE_MS,
      room.graceUntil || 0,
      room.closingUntil ? room.closingUntil + SUBMIT_GRACE_MS : 0);
    var withinGrace = now <= graceLimit;
    var phaseOk = room.phase === 'playing' || room.phase === 'closing' ||
      (room.phase === 'reveal' && withinGrace);

    function refuse() {
      // envio tardio recusado sem apagar o que já estava; libera o
      // reveal se só faltava a resposta automática dele
      if (player.autoSubmitted && !player.answersReceived && !withinGrace) {
        player.answersReceived = true;
        changed = true;
      }
      if (maybeReveal_(room, now)) changed = true;
      if (changed) writeRoom_(sh, entry);
      return ok_({ state: publicState_(room) });
    }

    if (!phaseOk || player.left) return refuse();
    // respostas já recebidas nunca são sobrescritas (nem por envio
    // vazio posterior, nem por envio preenchido depois do envio)
    if (player.answersReceived && existingFilled) return refuse();
    if (player.submitted && !newFilled && existingFilled) return refuse();
    // encerrado pelo relógio: só aceita dentro da tolerância
    if (player.autoSubmitted && !player.answersReceived && !withinGrace) {
      return refuse();
    }
    // já enviou (vazio) e agora manda preenchido: só na tolerância
    // ou ainda em jogo/fechamento (envio automático que chegou tarde)
    if (player.submitted && player.answersReceived && !existingFilled &&
        newFilled && room.phase === 'reveal' && !withinGrace) {
      return refuse();
    }

    player.answers = mergeAnswers_(player.answers, answers);
    applySkippedPayload_(room, player, body.skipped);
    player.submitted = true;
    player.finished = true;
    player.answersReceived = true;
    player.autoSubmitted = false;

    var allValid = player.answers.length > 0 &&
      player.answers.every(function (a) {
        return !!a && startsWithLetter_(a, room.letter);
      });
    var ownDeadline = timeBonusOn_(room) ? player.deadline : room.deadline;
    var stopInTime = !!ownDeadline && now <= ownDeadline;
    // STOP depois do deadline de quem apertou não abre fechamento:
    // vale só como envio normal. Bônus +5 só com todos os campos
    // preenchidos com palavra válida da letra sorteada.
    if (body.stop && room.phase === 'playing' && !room.stopBy && stopInTime) {
      room.stopBy = player.id;
      room.stopByName = player.name;
      player.bonus = allValid ? 5 : 0;
      room.phase = 'closing';
      room.closingUntil = now + CLOSING_MS;
      room.graceUntil = room.closingUntil + SUBMIT_GRACE_MS;
    }

    if (!maybeReveal_(room, now)) tick_(room);
    syncRoomDeadline_(room);
    writeRoom_(sh, entry);
    return ok_({ state: publicState_(room) });
  });
}

function actionVeto_(body) {
  return withLock_(function (sh, rooms) {
    var entry = findRoom_(rooms, body.code);
    if (!entry) return err_('Sala não encontrada. Confira o código.');
    var room = entry.room;
    if (playerIndex_(room, body.playerId) === -1) {
      return err_('Você não está nesta sala.');
    }
    if (tick_(room)) writeRoom_(sh, entry);
    if (room.phase !== 'reveal') {
      return err_('O veto só vale na hora da conferência.');
    }
    if (body.targetId === body.playerId) {
      return err_('Você não pode vetar a própria resposta.');
    }
    var ti = clampInt_(body.themeIdx, -1, 999, -1);
    var targetIdx = playerIndex_(room, body.targetId);
    if (ti < 0 || ti >= room.themes.length || targetIdx === -1) {
      return err_('Resposta não encontrada para vetar.');
    }
    var key = ti + '-' + targetIdx; // mesmo formato do cliente
    if (body.invalid) room.invalid[key] = true;
    else delete room.invalid[key];
    writeRoom_(sh, entry);
    return ok_({ state: publicState_(room) });
  });
}

function actionNext_(body) {
  return withLock_(function (sh, rooms) {
    var entry = findRoom_(rooms, body.code);
    if (!entry) return err_('Sala não encontrada. Confira o código.');
    var room = entry.room;
    if (body.playerId !== room.hostId) {
      return err_('Só o anfitrião soma o placar e chama a próxima rodada.');
    }
    if (tick_(room)) writeRoom_(sh, entry);
    if (room.phase !== 'reveal') { // clique repetido: não soma duas vezes
      return ok_({ state: publicState_(room) });
    }
    var totals = computeRoundScores_(room);
    room.players.forEach(function (p, pi) { p.score += totals[pi]; });
    var max = Math.max.apply(null, totals);
    var winners = room.players
      .filter(function (_, pi) { return totals[pi] === max; })
      .map(function (p) { return p.name; });
    room.history.push({
      round: room.round,
      letter: room.letter,
      scores: totals.slice(),
      winnerName: winners.join(' e '),
      winnerNames: winners.slice()
    });
    if (room.round < room.roundsTotal) {
      room.round++;
      startRound_(room);
    } else {
      room.phase = 'final';
      room.closingUntil = 0;
    }
    writeRoom_(sh, entry);
    return ok_({ state: publicState_(room) });
  });
}

/** Revanche: só anfitrião, na fase final; mesmo código e jogadores. */
function actionRematch_(body) {
  return withLock_(function (sh, rooms) {
    var entry = findRoom_(rooms, body.code);
    if (!entry) return err_('Sala não encontrada. Confira o código.');
    var room = entry.room;
    if (body.playerId !== room.hostId) {
      return err_('Só o anfitrião chama a revanche.');
    }
    if (tick_(room)) writeRoom_(sh, entry);
    if (room.phase !== 'final') {
      return err_('A revanche só vale no fim da partida.');
    }
    room.players = room.players.filter(function (pl) { return !pl.left; });
    if (playerIndex_(room, room.hostId) === -1 && room.players.length) {
      room.hostId = room.players[0].id;
    }
    room.phase = 'lobby';
    room.round = 1;
    room.roundsTotal = room.settings.rounds;
    room.letter = '';
    room.themes = [];
    room.startAt = 0;
    room.deadline = 0;
    room.closingUntil = 0;
    room.graceUntil = 0;
    room.stopBy = '';
    room.stopByName = '';
    room.maxPossible = 0;
    room.invalid = {};
    room.usedLetters = [];
    room.usedThemes = [];
    room.history = [];
    room.players.forEach(function (pl) {
      pl.score = 0;
      pl.submitted = false;
      pl.answers = [];
      pl.bonus = 0;
      pl.deadline = 0;
      pl.progress = {};
      pl.finished = false;
      pl.autoSubmitted = false;
      pl.answersReceived = false;
      pl.skippedOut = false;
    });
    writeRoom_(sh, entry);
    return ok_({ state: publicState_(room) });
  });
}

/**
 * Sair: no lobby remove (anfitrião passa para o próximo); durante
 * a partida marca encerrado/enviado para não travar os demais e
 * transfere o anfitrião se for ele quem saiu.
 */
function actionLeave_(body) {
  return withLock_(function (sh, rooms) {
    var entry = findRoom_(rooms, body.code);
    if (!entry) return err_('Sala não encontrada. Confira o código.');
    var room = entry.room;
    var pi = playerIndex_(room, body.playerId);
    if (pi === -1) return err_('Você não está nesta sala.');
    var player = room.players[pi];
    ensurePlayerClock_(room, player);
    var wasHost = room.hostId === player.id;
    tick_(room);

    if (room.phase === 'lobby') {
      room.players.splice(pi, 1);
      if (wasHost) {
        room.hostId = room.players.length ? room.players[0].id : '';
      }
    } else {
      player.left = true;
      if (room.phase === 'playing' || room.phase === 'closing') {
        player.submitted = true;
        player.finished = true;
        player.answersReceived = true;
        player.autoSubmitted = false;
        if (!player.answers ||
            player.answers.length !== (room.themes || []).length) {
          var old = player.answers || [];
          player.answers = (room.themes || []).map(function (_, ti) {
            return old[ti] || '';
          });
        }
      }
      if (wasHost) {
        var next = room.players.filter(function (pl) {
          return !pl.left;
        })[0];
        if (next) room.hostId = next.id;
      }
      maybeReveal_(room, Date.now());
    }
    syncRoomDeadline_(room);
    writeRoom_(sh, entry);
    return ok_({ state: publicState_(room) });
  });
}

/* ---------------- entradas do Web App ---------------- */

function doGet(e) {
  try {
    var params = (e && e.parameter) || {};
    if (!params.action) {
      return out_({ ok: true, app: APP_NAME, versao: APP_VERSION });
    }
    if (params.action === 'state') {
      return actionState_(params.code, params.playerId);
    }
    return err_('Ação desconhecida.');
  } catch (ex) {
    return err_('Erro no servidor da sala: ' + clean_(ex && ex.message, 200));
  }
}

function doPost(e) {
  try {
    var body = {};
    if (e && e.postData && e.postData.contents) {
      body = JSON.parse(e.postData.contents);
    } else if (e && e.parameter) {
      body = e.parameter;
    }
    switch (body.action) {
      case 'create': return actionCreate_(body);
      case 'join': return actionJoin_(body);
      case 'start': return actionStart_(body);
      case 'submit': return actionSubmit_(body);
      case 'progress': return actionProgress_(body);
      case 'veto': return actionVeto_(body);
      case 'next': return actionNext_(body);
      case 'rematch': return actionRematch_(body);
      case 'leave': return actionLeave_(body);
      case 'state': return actionState_(body.code, body.playerId);
      default: return err_('Ação desconhecida.');
    }
  } catch (ex) {
    return err_('Erro no servidor da sala: ' + clean_(ex && ex.message, 200));
  }
}
