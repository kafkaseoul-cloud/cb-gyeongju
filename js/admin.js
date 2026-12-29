/* ==========================================================================
   관리자 화면 (Firebase 버전 — 게임 진행 로직이 이 브라우저에서 실행된다)
   - 진행: 단계 전환(대기실 → 게임 선택 → 게임 진행), 게임별 진행 패널
   - 참가자·팀: A/B 배정, 랜덤 배정, 강퇴
   - 콘텐츠 관리: 게임별 문제/이미지/시간 (games/<id>/admin.js)
   - 대기실 채팅, QR·설정
   ========================================================================== */
import { createBackend } from './backend.js';
import { boot, GAMES, buildState, chatList, defaultJoinUrl, DEFAULT_PUBLIC } from './common.js';

(async function () {
  'use strict';
  const { h, mount, $, store, keyed } = Kit;

  const B = await boot(createBackend, { role: 'admin' });
  if (!B) return;

  const S = {
    raw: { pub: null, players: null, status: null, admin: null },
    loaded: new Set(),
    state: null,
    page: store.get('pg.admin.page', 'control'),
    navOpen: store.get('pg.admin.navOpen', { games: true }),
    chat: [],
    unread: 0,
    loaded_: {},
    subs: [],
    busy: {},
    inited: false,
  };

  // ───────── 로그인 ─────────
  function showLogin(message) {
    S.subs.forEach((u) => u()); S.subs = [];
    $('#app').hidden = true;
    $('#login').hidden = false;
    if (message) Kit.toast(message, 'error');
    if (B.mode === 'mock' && !$('#login-email').value) { $('#login-email').value = 'admin@test.local'; }
    setTimeout(() => ($('#login-email').value ? $('#login-pw') : $('#login-email')).focus(), 30);
  }
  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await B.signInAdmin($('#login-email').value.trim(), $('#login-pw').value);
      $('#login-pw').value = '';
      start();
    } catch (err) { Kit.toast(err.message, 'error'); }
  });

  async function logout() { await B.signOut(); showLogin(); }

  // ───────── 실시간 구독 ─────────
  function start() {
    $('#login').hidden = true;
    $('#app').hidden = false;
    $('#player-link').href = defaultJoinUrl();
    S.subs.forEach((u) => u());
    const denied = () => { B.signOut(); showLogin('이 계정에는 관리자 권한이 없어요. database.rules.json의 ADMIN_EMAIL을 확인하세요.'); };
    const onData = (key) => (v) => { S.raw[key] = v; S.loaded.add(key); refresh(); };
    S.subs = [
      B.on('admin', onData('admin'), denied),
      B.on('public', onData('pub')),
      B.on('players', onData('players')),
      B.on('status', onData('status')),
      B.on('chat', (v) => {
        const list = chatList(v);
        const prevLen = S.chat.length;
        const cleared = list.length < prevLen;
        const added = cleared ? [] : list.slice(prevLen);
        S.chat = list;
        if (S.page !== 'chat') S.unread += added.length;
        if (S.page === 'chat') { if (cleared) renderPage(true); else added.forEach(appendChat); }
        renderNav();
      }),
      B.on('.info/connected', (v) => $('#conn').classList.toggle('on', !!v)),
    ];
  }

  async function refresh() {
    if (!['admin', 'pub', 'players', 'status'].every((k) => S.loaded.has(k))) return;
    S.state = { ...buildState(S.raw), joinUrl: (S.raw.pub && S.raw.pub.joinUrl) || '' };
    await loadAllGameModules();
    if (!S.inited) { S.inited = true; await initData(); }
    syncPublic();
    render();
  }

  /** 첫 로그인 시 기본값 + 기본 문제(더미) 넣기 */
  async function initData() {
    const map = {};
    if (!S.raw.pub) Object.entries(DEFAULT_PUBLIC).forEach(([k, v]) => { map[`public/${k}`] = v; });
    for (const g of GAMES) {
      const mod = window.AdminGames[g.id];
      if (mod && mod.seed) Object.assign(map, await mod.seed(gameCtx(g.id)));
    }
    if (Object.keys(map).length) await B.update('', map).catch((e) => Kit.toast(`초기화 실패: ${e.message}`, 'error'));
  }

  /** 콘텐츠가 바뀌면 참가자에게 보이는 요약(테마 목록, 문제 수 등)을 맞춘다 */
  let syncing = false;
  async function syncPublic() {
    if (syncing) return;
    const map = {};
    for (const g of GAMES) {
      const mod = window.AdminGames[g.id];
      if (mod && mod.publicSync) Object.assign(map, mod.publicSync(gameCtx(g.id)) || {});
    }
    if (!Object.keys(map).length) return;
    syncing = true;
    await B.update('', map).catch(() => {});
    syncing = false;
  }

  // ───────── 게임 모듈 연결 ─────────
  function loadGameAdmin(id) {
    if (S.loaded_[id]) return S.loaded_[id];
    S.loaded_[id] = new Promise((resolve) => {
      document.head.appendChild(h('link', { rel: 'stylesheet', href: `games/${id}/style.css` }));
      const s = h('script', { src: `games/${id}/admin.js` });
      s.onload = resolve; s.onerror = resolve;
      document.head.appendChild(s);
    });
    return S.loaded_[id];
  }
  const loadAllGameModules = () => Promise.all(GAMES.map((g) => loadGameAdmin(g.id)));

  // ───────── 점수 헬퍼 ─────────
  function teamScoreMap(team, delta) {
    const t = S.state && S.state.teams[team];
    if (!t) return {};
    return { [`public/teams/${team}/score`]: (t.score || 0) + delta };
  }
  /** 개인 +delta, 소속 팀이 있으면 팀도 +delta (팀 점수 = 팀원 활약 합산 + 팀전 점수) */
  function awardMap(playerId, delta) {
    const p = S.state && S.state.players.find((x) => x.id === playerId);
    if (!p) return {};
    return { [`public/pscores/${playerId}`]: (p.score || 0) + delta, ...(p.team ? teamScoreMap(p.team, delta) : {}) };
  }

  /** 여러 명에게 한 번에 (같은 팀 팀원이 여럿이면 팀 점수는 합산) */
  function awardManyMap(playerIds, delta) {
    const map = {};
    const teamDelta = {};
    (playerIds || []).forEach((id) => {
      const p = S.state.players.find((x) => x.id === id);
      if (!p) return;
      map[`public/pscores/${id}`] = (p.score || 0) + delta;
      if (p.team) teamDelta[p.team] = (teamDelta[p.team] || 0) + delta;
    });
    Object.entries(teamDelta).forEach(([t, d]) => Object.assign(map, teamScoreMap(t, d)));
    return map;
  }

  /** 게임 모듈에 넘겨주는 컨텍스트: 현재 데이터 + DB 경로 + 점수 헬퍼 */
  function gameCtx(gid) {
    const adm = S.raw.admin || {};
    const pick = (o) => (o || {})[gid];
    return {
      id: gid,
      state: S.state,
      teams: S.state ? S.state.teams : DEFAULT_PUBLIC.teams,
      teamIds: S.state ? S.state.teamList.map((t) => t.id) : [],
      players: S.state ? S.state.players : [],
      pub: pick((S.raw.pub || {}).games) || null,
      content: pick(adm.content) || null,
      settings: pick(adm.settings) || {},
      priv: pick(adm.rounds) || null,
      played: pick(adm.played) || {}, // 이미 출제된 문제 (테마별) — 라운드·팀이 바뀌어도 유지
      seeded: !!pick(adm.seeded),
      now: B.now(),
      P: {
        pub: `public/games/${gid}`, content: `admin/content/${gid}`, settings: `admin/settings/${gid}`,
        priv: `admin/rounds/${gid}`, seeded: `admin/seeded/${gid}`, played: `admin/played/${gid}`,
      },
      score(team, delta) { return teamScoreMap(team, delta); },
      /** 개인 점수 (+ 소속 팀 점수) */
      award(playerId, delta) { return awardMap(playerId, delta); },
      awardMany(playerIds, delta) { return awardManyMap(playerIds, delta); },
      /** 엔진이 돌려준 score 객체를 DB 기록으로 */
      scoreOf(sc) { return !sc ? {} : sc.playerId ? awardMap(sc.playerId, sc.delta) : teamScoreMap(sc.team, sc.delta); },
    };
  }

  async function runGame(gid, type, payload) {
    const mod = window.AdminGames[gid];
    if (!mod) return false;
    try {
      const map = await mod.action(type, payload || {}, gameCtx(gid));
      if (map && Object.keys(map).length) await B.update('', map);
      return true;
    } catch (err) { Kit.toast(err.message, 'error'); return false; }
  }

  function gameApi(gid) {
    return {
      state: S.state,
      Kit,
      act: (type, payload) => runGame(gid, type, payload),
      upload: async (dataUrl) => dataUrl, // 이미지는 DB에 직접 저장
      rerender: () => renderPage(true),
    };
  }

  // 타이머 종료 감지 (관리자 화면이 열려 있는 동안)
  // 관리자 탭이 뒤로 가면 브라우저가 setInterval을 1초~1분 간격으로 늦춘다.
  // 워커의 타이머는 그 제한을 받지 않으므로, 워커가 0.4초마다 깨워 주게 한다.
  const busyUntil = {};
  function tickGame() {
    if (!S.state || S.state.phase !== 'game') return;
    const gid = S.state.currentGameId;
    const mod = window.AdminGames[gid];
    if (!mod || !mod.tick || Date.now() < (busyUntil[gid] || 0)) return;
    const type = mod.tick(gameCtx(gid));
    if (!type) return;
    busyUntil[gid] = Infinity;
    runGame(gid, type).finally(() => { busyUntil[gid] = Date.now() + 800; });
  }
  (function startTicker() {
    try {
      const src = 'setInterval(function(){postMessage(0)},400)';
      const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      w.onmessage = tickGame;
      w.onerror = () => { w.terminate(); setInterval(tickGame, 400); };
    } catch { setInterval(tickGame, 400); }
  })();

  // ───────── 세션 명령 ─────────
  const exitMap = async () => {
    const gid = S.state.currentGameId;
    const mod = gid && window.AdminGames[gid];
    return mod && mod.onExit ? (await mod.onExit(gameCtx(gid))) || {} : {};
  };

  const actions = {
    async setPhase({ phase }) {
      return { ...(await exitMap()), 'public/phase': phase, 'public/currentGameId': null };
    },
    async startGame({ gameId }) {
      const mod = window.AdminGames[gameId];
      const enter = mod && mod.onEnter ? (await mod.onEnter(gameCtx(gameId))) || {} : {};
      return { ...(await exitMap()), ...enter, 'public/phase': 'game', 'public/currentGameId': gameId };
    },
    setTitle: ({ title }) => ({ 'public/title': String(title || '').trim().slice(0, 30) || 'GAME NIGHT' }),
    setJoinUrl: ({ url }) => ({ 'public/joinUrl': String(url || '').trim().slice(0, 300) || null }),
    setTeamName: ({ team, name }) => ({ [`public/teams/${team}/name`]: String(name || '').trim().slice(0, 12) || `${team}팀` }),
    addScore: ({ team, delta }) => teamScoreMap(team, delta),
    setScore: ({ team, score }) => (S.state.teams[team] ? { [`public/teams/${team}/score`]: Math.trunc(Number(score) || 0) } : {}),
    /** 팀 점수 + 개인 점수 모두 0으로, 진행 중이던 게임(라운드)도 처음 상태로. 출제 기록(중복 방지)은 유지 */
    resetScores() {
      const map = { 'public/pscores': null, 'public/games': null, 'admin/rounds': null };
      S.state.teamList.forEach((t) => { map[`public/teams/${t.id}/score`] = 0; });
      return map;
    },
    /** 팀 추가 (A~H 중 비어 있는 다음 글자) */
    addTeam() {
      const id = Kit.TEAM_IDS.find((x) => !S.state.teams[x]);
      if (!id) throw new Error('팀은 최대 8개까지 만들 수 있어요.');
      return { [`public/teams/${id}`]: { name: `${id}팀`, score: 0 } };
    },
    /** 팀 삭제: 팀원은 미배정으로 (개인 점수는 유지) */
    removeTeam({ team }) {
      const map = { [`public/teams/${team}`]: null };
      S.state.players.filter((p) => p.team === team).forEach((p) => { map[`players/${p.id}/team`] = null; });
      return map;
    },
    assignTeam: ({ playerId, team }) => ({ [`players/${playerId}/team`]: team || null }),
    /** 개인 점수 ± (소속 팀 점수도 함께) */
    playerScore: ({ playerId, delta }) => awardMap(playerId, delta),
    /** 여러 명에게 한 번에 (좀비 게임 생존자 등) */
    awardMany: ({ playerIds, delta }) => awardManyMap(playerIds, delta),
    randomTeams() {
      const ids = S.state.teamList.map((t) => t.id);
      if (!ids.length) throw new Error('먼저 팀을 추가해 주세요.');
      const list = S.state.players.filter((p) => p.online);
      for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
      const map = {};
      list.forEach((p, i) => { map[`players/${p.id}/team`] = ids[i % ids.length]; });
      return map;
    },
    clearTeams() {
      const map = {};
      S.state.players.forEach((p) => { map[`players/${p.id}/team`] = null; });
      return map;
    },
    async kick({ playerId }) {
      const p = S.state.players.find((x) => x.id === playerId);
      if (p) B.push('chat', { uid: B.user().uid, kind: 'system', nickname: '', text: `${p.nickname} 님이 내보내졌어요.`, at: B.TIMESTAMP }).catch(() => {});
      return { [`players/${playerId}`]: null, [`public/pscores/${playerId}`]: null };
    },
    /** 대기실 인원 모두 내보내기 (점수 기록도 함께 삭제, 다시 입장은 가능) */
    async kickAll() {
      const ids = Object.keys(S.raw.players || {});
      if (!ids.length) throw new Error('내보낼 참가자가 없어요.');
      B.push('chat', { uid: B.user().uid, kind: 'system', nickname: '', text: `진행자가 참가자 ${ids.length}명을 모두 내보냈어요.`, at: B.TIMESTAMP }).catch(() => {});
      const map = { 'public/pscores': null };
      ids.forEach((uid) => { map[`players/${uid}`] = null; }); // 보안 규칙상 players 전체를 한 번에 지울 수 없어 한 명씩
      return map;
    },
    removeOffline() {
      const map = {};
      S.state.players.filter((p) => !p.online).forEach((p) => { map[`players/${p.id}`] = null; map[`public/pscores/${p.id}`] = null; });
      return map;
    },
    clearChat: () => ({ chat: null }),
    async adminChat({ text }) {
      const t = String(text || '').trim().slice(0, 200);
      if (t) await B.push('chat', { uid: B.user().uid, kind: 'admin', nickname: '진행자', text: t, at: B.TIMESTAMP });
      return null;
    },
    async resetEvent() {
      // 보안 규칙상 players 전체를 한 번에 지울 수 없어 참가자별로 삭제한다 (한 번에 지우면 초기화 전체가 거부됨)
      const map = { chat: null, 'public/phase': 'lobby', 'public/currentGameId': null, 'public/pscores': null,
        'public/games': null, 'admin/rounds': null, 'admin/played': null };
      S.state.teamList.forEach((t) => { map[`public/teams/${t.id}/score`] = 0; });
      Object.keys(S.raw.players || {}).forEach((uid) => { map[`players/${uid}`] = null; });
      return map;
    },
  };

  async function action(type, payload) {
    try {
      const map = await actions[type](payload || {});
      if (map && Object.keys(map).length) await B.update('', map);
      return true;
    } catch (err) { Kit.toast(err.message, 'error'); return false; }
  }

  const qrSrc = (url) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(QR.toSvg(url, { margin: 2 }))}`;
  const joinUrlOf = (st) => st.joinUrl || defaultJoinUrl();

  // ───────── 공통 렌더 ─────────
  // 메뉴: 행사 당일 쓰는 것(진행)과 미리 준비하는 것(설정)을 나누고, 게임별 설정은 '게임 설정' 아래 한 단계 들여쓴다
  const PAGES = () => [
    { group: '행사 진행' },
    { id: 'control', icon: '🎮', label: '진행' },
    { id: 'players', icon: '👥', label: '참가자 · 팀' },
    { id: 'chat', icon: '💬', label: '대기실 채팅' },
    { group: '준비 · 설정' },
    { id: 'games', icon: '⚙️', label: '게임 설정', parent: true },
    ...S.state.games.map((g) => ({ id: `content:${g.id}`, icon: g.icon, label: g.name, sub: 'games' })),
    { id: 'settings', icon: '🗂️', label: '행사 설정' },
  ];
  const PHASE = { lobby: '① 대기실', select: '② 게임 선택', game: '③ 게임 진행' };
  const SCOREBAR_PAGES = ['control', 'players']; // 점수판은 진행·참가자 화면에서만 보여 준다
  const pageTitle = (id) => {
    const all = PAGES();
    const p = all.find((x) => x.id === id);
    if (!p) return null;
    const parent = p.sub && all.find((x) => x.id === p.sub);
    return parent ? `${parent.icon} ${parent.label}  ›  ${p.icon} ${p.label}` : `${p.icon} ${p.label}`;
  };

  function render() {
    const st = S.state;
    $('#side-title').textContent = st.title;
    const online = st.players.filter((p) => p.online).length;
    $('#online-count').textContent = `접속 ${online}명 / 전체 ${st.players.length}명`;
    const pill = $('#phase-pill');
    const gname = st.currentGameId ? (st.games.find((g) => g.id === st.currentGameId) || {}).name : '';
    pill.textContent = `참가자 화면: ${st.phase === 'game' ? `${PHASE.game} · ${gname}` : PHASE[st.phase]}`;
    pill.title = '지금 참가자 휴대폰에 보이는 단계';
    pill.className = `badge phase-pill ${st.phase === 'game' ? 'is-game' : ''}`;
    keyed($('#scorebar'), [st.teams, S.page === 'players'], renderScoreAdmin);
    $('#scorebar').hidden = !SCOREBAR_PAGES.includes(S.page);
    renderNav();
    renderPage(false);
  }

  function renderNav() {
    if (!S.state) return;
    const cur = PAGES().find((p) => p.id === S.page) || {};
    const openOf = (id) => cur.sub === id || S.page === id || !!S.navOpen[id];
    keyed($('#nav'), [S.page, S.unread, S.state.games, S.navOpen], (el) => mount(el, PAGES().map((p) => {
      if (p.group) return h('div', { class: 'nav-group' }, p.group);
      if (p.sub && !openOf(p.sub)) return null;
      const open = p.parent && openOf(p.id);
      return h('button', {
        class: `nav-row ${S.page === p.id ? 'on' : ''} ${p.sub ? 'nav-sub' : ''} ${p.parent ? 'nav-parent' : ''} ${p.parent && cur.sub === p.id ? 'has-on' : ''}`,
        'aria-expanded': p.parent ? String(open) : null,
        on: { click: () => { if (p.parent) S.navOpen = { ...S.navOpen, [p.id]: true }; go(p.id); } },
      },
      h('span', { class: 'nav-icon' }, p.icon), h('span', { class: 'grow ellipsis' }, p.label),
      p.id === 'chat' && S.unread ? h('span', { class: 'badge' }, S.unread) : null,
      p.parent ? h('span', {
        class: `nav-caret ${open ? 'open' : ''}`, title: open ? '접기' : '펼치기',
        on: { click: (e) => { e.stopPropagation(); S.navOpen = { ...S.navOpen, [p.id]: !open }; store.set('pg.admin.navOpen', S.navOpen); renderNav(); } },
      }, '›') : null);
    })));
  }

  function go(page) {
    S.page = page;
    store.set('pg.admin.page', page);
    $('#scorebar').hidden = !SCOREBAR_PAGES.includes(page);
    if (S.state) keyed($('#scorebar'), [S.state.teams, page === 'players'], renderScoreAdmin);
    if (page === 'chat') S.unread = 0;
    renderNav();
    renderPage(true);
    window.scrollTo(0, 0);
  }

  function renderScoreAdmin(el) {
    const st = S.state;
    const list = st.teamList;
    el.classList.toggle('admin-scorebar-n', list.length !== 2);
    el.classList.toggle('admin-scorebar-empty', !list.length);
    const side = (t) => {
      const name = h('input', { class: 'team-name-input', value: t.name, maxlength: 12, 'aria-label': `${t.id}팀 이름`, title: '눌러서 팀 이름 바꾸기',
        on: { change: () => action('setTeamName', { team: t.id, name: name.value }), keydown: (e) => { if (e.key === 'Enter') name.blur(); } } });
      return h('div', { class: 'admin-team tc', style: { '--tc': t.color } },
        h('div', { class: 'grow stack-sm', style: { gap: '2px' } }, h('span', { class: 'link-sm', style: { opacity: 0.8 } }, `TEAM ${t.id}`), name),
        h('button', { class: 'btn btn-icon btn-dark', title: '-1', 'aria-label': `${t.name} 1점 빼기`, on: { click: () => action('addScore', { team: t.id, delta: -1 }) } }, '−'),
        h('button', { class: 'admin-pts', title: '클릭해서 점수 직접 입력', on: { click: () => {
          const v = prompt(`${t.name} 점수 입력`, t.score);
          if (v !== null && v.trim() !== '' && !Number.isNaN(Number(v))) action('setScore', { team: t.id, score: Number(v) });
        } } }, t.score),
        h('button', { class: 'btn btn-icon btn-dark', title: '+1', 'aria-label': `${t.name} 1점 더하기`, on: { click: () => action('addScore', { team: t.id, delta: 1 }) } }, '+'));
    };
    if (!list.length) {
      mount(el, h('div', { class: 'scorebar-empty row' },
        h('span', { class: 'muted grow' }, '팀이 없어요 · 개인전으로 진행 중 (개인 점수만 기록돼요)'),
        S.page === 'players' ? null : h('button', { class: 'btn btn-sm btn-ghost', on: { click: () => go('players') } }, '팀 만들기 →')));
      return;
    }
    mount(el, list.map(side));
  }

  /** 점수 초기화 (참가자 · 팀 화면) */
  async function confirmResetScores() {
    if (await Kit.confirm('팀 점수·개인 점수를 모두 0점으로 만들고, 진행 중이던 게임도 처음 상태로 되돌릴까요? (이미 낸 문제 기록은 유지돼요)', { ok: '점수 초기화', danger: true })) {
      if (await action('resetScores')) Kit.toast('점수를 초기화했어요.');
    }
  }

  function renderPage(force) {
    if (!S.state) return;
    const page = $('#page');
    const st = S.state;
    if (page._page !== S.page || force) { page._page = S.page; page._key = null; page.replaceChildren(); page._sections = {}; page.classList.remove('is-game'); }
    const title = pageTitle(S.page);
    if (!title) { go('control'); return; }
    $('#page-title').textContent = title;

    if (S.page === 'control') return pageControl(page, st);
    if (S.page === 'players') return keyed(page, [st.players, st.teams], () => pagePlayers(page, st));
    if (S.page === 'chat') return pageChat(page, force);
    if (S.page === 'settings') return keyed(page, [st.title, st.joinUrl], () => pageSettings(page, st));
    if (S.page === 'games') return keyed(page, [st.games.map((g) => [g.id, gameSummary(g.id)]), st.currentGameId, st.phase], () => pageGames(page, st));
    if (S.page.startsWith('content:')) return pageContent(page, st, S.page.slice(8));
  }

  /** 페이지 안의 섹션 (데이터가 바뀐 섹션만 다시 그림) */
  function section(page, id, data, fn) {
    let el = page._sections[id];
    if (!el) { el = page._sections[id] = h('section', { class: `page-section sec-${id}` }); page.appendChild(el); }
    keyed(el, data, fn);
    return el;
  }

  // ───────── 내보내기 (대기실 · 참가자 페이지 공통) ─────────
  async function confirmKick(p) {
    if (await Kit.confirm(`${p.nickname} 님을 내보낼까요? 다시 입장할 수는 있어요.`, { ok: '내보내기', danger: true })) action('kick', { playerId: p.id });
  }
  async function confirmKickAll(st) {
    const n = st.players.length;
    if (!n) { Kit.toast('내보낼 참가자가 없어요.', 'error'); return; }
    if (await Kit.confirm(`참가자 ${n}명을 모두 내보낼까요? 개인 점수도 함께 지워지고, 참가자 화면은 입장 화면으로 돌아가요.`, { ok: `${n}명 모두 내보내기`, danger: true })) {
      if (await action('kickAll')) Kit.toast(`${n}명을 내보냈어요.`);
    }
  }

  // ───────── 진행 페이지 ─────────
  function pageControl(page, st) {
    page.classList.toggle('is-game', st.phase === 'game'); // 게임 중: 진행 패널을 위로, 게임 바꾸기는 아래에 작게
    section(page, 'phase', [st.phase, st.currentGameId, st.players.filter((p) => p.online).length, st.joinUrl], (el) => {
      const step = (key, num, title, desc, onClick) => h('button', {
        class: `step ${st.phase === key ? 'on' : ''}`, disabled: !onClick, on: onClick ? { click: onClick } : null,
      }, h('span', { class: 'step-num' }, num), h('span', { class: 'grow' }, h('strong', null, title), h('span', { class: 'link-sm muted' }, desc)));
      const online = st.players.filter((p) => p.online).length;
      const joinUrl = joinUrlOf(st);
      mount(el, h('div', { class: 'stack-sm' },
        h('div', { class: 'label steps-label' }, '참가자 화면 단계', h('span', { class: 'faint' }, ' · 누르면 참가자 휴대폰 화면이 바로 바뀌어요')),
        h('div', { class: 'steps' },
          step('lobby', '1', '대기실', `입장 · 채팅 (접속 ${online}명)`, st.phase === 'lobby' ? null : async () => {
            if (await Kit.confirm('대기실로 돌아갈까요? 참가자 화면이 대기실로 바뀝니다.')) action('setPhase', { phase: 'lobby' });
          }),
          step('select', '2', '게임 선택', '참가자에게 게임 목록 표시', st.phase === 'select' ? null : () => action('setPhase', { phase: 'select' })),
          step('game', '3', '게임 진행', st.currentGameId ? (st.games.find((g) => g.id === st.currentGameId) || {}).name : '게임을 고르면 자동으로 넘어가요', null)),
        st.phase === 'lobby'
          ? h('div', { class: 'card-blurple lobby-cta' },
            h('div', { class: 'qr-mini', title: joinUrl }, h('img', { src: qrSrc(joinUrl), alt: '입장 QR' })),
            h('div', { class: 'grow stack-sm' },
              h('div', { class: 'heading-lg' }, `${online}명 입장`),
              h('div', { class: 'muted' }, joinUrl),
              h('div', { class: 'row row-wrap' },
                h('button', { class: 'btn btn-white', on: { click: () => showBigQr(joinUrl) } }, 'QR 크게 보기'),
                h('button', { class: 'btn btn-green', on: { click: async () => {
                  if (await Kit.confirm('입장을 마감하고 게임 선택 화면으로 전환할까요?', { ok: '전환' })) action('setPhase', { phase: 'select' });
                } } }, '입장 마감 → 게임 선택 화면'))))
          : null));
    });

    if (st.phase === 'lobby') {
      // 대기실 인원: 한 명씩 / 모두 내보내기
      const people = [...st.players].sort((x, y) => (y.online - x.online) || x.joinedAt - y.joinedAt);
      section(page, 'games', ['lobby', people.map((p) => [p.id, p.nickname, p.online, p.avatar])], (el) => mount(el, h('div', { class: 'card stack lobby-people' },
        h('div', { class: 'row row-wrap' },
          h('h3', { class: 'heading-sm grow' }, `👥 대기실 인원 ${people.length}명`),
          people.some((p) => !p.online) ? h('button', { class: 'btn btn-sm btn-ghost', on: { click: async () => {
            if (await Kit.confirm('접속이 끊긴 참가자를 명단에서 삭제할까요?', { ok: '정리', danger: true })) action('removeOffline');
          } } }, `오프라인 ${people.filter((p) => !p.online).length}명 정리`) : null,
          h('button', { class: 'btn btn-sm btn-danger', disabled: !people.length, on: { click: () => confirmKickAll(st) } }, '모두 내보내기')),
        people.length
          ? h('div', { class: 'lobby-people-grid' }, people.map((p) => h('div', { class: `lobby-person ${p.online ? '' : 'offline'}` },
            h('div', { class: 'avatar-wrap' }, Kit.avatar(p, 'avatar-sm'), h('span', { class: `dot ${p.online ? 'on' : ''}` })),
            h('span', { class: 'grow ellipsis' }, p.nickname),
            h('button', { class: 'btn btn-icon btn-ghost lobby-kick', title: `${p.nickname} 내보내기`, 'aria-label': `${p.nickname} 내보내기`, on: { click: () => confirmKick(p) } }, '✕'))))
          : h('div', { class: 'empty' }, '아직 입장한 참가자가 없어요. QR로 안내해 주세요.'))));
      section(page, 'game', ['lobby'], (el) => mount(el));
      return;
    }

    section(page, 'games', [st.games, st.currentGameId], (el) => mount(el, h('div', { class: 'stack-sm' },
      st.phase === 'game'
        ? h('div', { class: 'label' }, '다른 게임으로 바꾸기')
        : h('div', { class: 'stack-sm' }, h('h3', { class: 'heading-sm' }, '진행할 게임을 고르세요'),
          h('div', { class: 'faint link-sm' }, '누르면 참가자 화면에서 바로 그 게임이 시작돼요. 문제·시간을 바꾸려면 왼쪽 메뉴의 ⚙️ 게임 설정으로 가세요.')),
      h('div', { class: 'admin-games' }, st.games.map((g) => h('button', {
        class: `admin-game c-${g.color || 'primary'} ${st.currentGameId === g.id ? 'on' : ''}`,
        on: { click: async () => {
          if (st.currentGameId === g.id) return;
          if (st.phase === 'game' && !(await Kit.confirm(`"${g.name}"(으)로 전환할까요? 진행 중인 타이머는 일시정지됩니다.`, { ok: '전환' }))) return;
          action('startGame', { gameId: g.id });
        } },
      }, h('span', { class: 'admin-game-icon' }, g.icon), h('span', { class: 'grow' }, h('strong', null, g.name), h('span', { class: 'link-sm muted' }, g.description)),
      st.currentGameId === g.id ? h('span', { class: 'badge badge-ghost' }, '진행 중') : null))))));

    const gid = st.currentGameId;
    if (st.phase !== 'game' || !gid) { section(page, 'game', ['none'], (el) => mount(el)); return; }
    const mod = window.AdminGames[gid];
    const meta = st.games.find((g) => g.id === gid) || {};
    const ctx = gameCtx(gid);
    section(page, 'game', [gid, mod && mod.controlKey ? mod.controlKey(ctx) : [ctx.pub, ctx.priv, ctx.settings], st.teams, st.players], (el) => {
      const body = h('div');
      mount(el, h('div', { class: 'card card-xl stack game-panel' },
        h('div', { class: 'panel-head' },
          h('span', { class: 'panel-head-icon' }, meta.icon),
          h('div', { class: 'grow' }, h('div', { class: 'deck-field-label' }, '지금 진행 중인 게임'), h('h2', { class: 'panel-head-title' }, meta.name)),
          h('button', { class: 'btn btn-ghost deck-btn', title: '이 게임의 문제·제한 시간 편집 (참가자 화면은 그대로)', on: { click: () => go(`content:${gid}`) } }, '⚙️ 문제·시간 설정'),
          h('button', { class: 'btn btn-ghost deck-btn', title: '이 게임을 마치고 참가자 화면을 게임 선택 단계로 돌립니다', on: { click: async () => {
            if (await Kit.confirm(`"${meta.name}"을(를) 마칠까요? 참가자 화면이 게임 선택 단계로 돌아가요. 진행 중인 타이머는 일시정지되고 점수는 그대로예요.`, { ok: '게임 마치기' })) action('setPhase', { phase: 'select' });
          } } }, '이 게임 마치기')),
        body));
      if (mod && mod.control) mod.control(body, ctx, gameApi(gid));
      else mount(body, h('div', { class: 'empty' }, '이 게임은 진행 패널이 없어요.'));
    });
  }

  // ───────── 참가자 · 팀 ─────────
  function pagePlayers(page, st) {
    const teams = st.teamList;
    const teamSelect = (p) => {
      const sel = h('select', { class: 'team-pick', 'aria-label': `${p.nickname} 팀`, on: { change: () => action('assignTeam', { playerId: p.id, team: sel.value || null }) } },
        h('option', { value: '' }, '팀 없음'),
        teams.map((t) => h('option', { value: t.id, selected: p.team === t.id }, t.name)));
      return sel;
    };
    const prow = (p) => h('div', { class: `prow ${p.online ? '' : 'offline'}` },
      h('div', { class: 'avatar-wrap' }, Kit.avatar(p), h('span', { class: `dot ${p.online ? 'on' : ''}` })),
      h('span', { class: 'grow ellipsis prow-name' }, p.nickname),
      h('span', { class: 'pscore', title: '개인 점수 (소속 팀 점수도 함께 바뀌어요)' },
        h('button', { class: 'btn btn-icon btn-ghost btn-xs', on: { click: () => action('playerScore', { playerId: p.id, delta: -1 }) } }, '−'),
        h('b', null, p.score || 0),
        h('button', { class: 'btn btn-icon btn-ghost btn-xs', on: { click: () => action('playerScore', { playerId: p.id, delta: 1 }) } }, '+')),
      teams.length ? teamSelect(p) : null,
      h('button', { class: 'btn btn-icon btn-danger', title: '내보내기', on: { click: () => confirmKick(p) } }, '✕'));
    const col = (t) => {
      const list = st.players.filter((p) => (p.team || null) === (t ? t.id : null));
      return h('div', { class: `team-col ${t ? 'tc' : ''}`, style: t ? { '--tc': t.color } : null },
        h('div', { class: 'team-col-head row' }, h('strong', { class: 'grow' }, t ? t.name : '미배정'),
          t ? h('span', { class: 'badge badge-ghost' }, `${t.score}점`) : null,
          h('span', { class: 'badge badge-ghost' }, `${list.length}명`),
          t ? h('button', { class: 'btn btn-icon btn-ghost team-del', title: `${t.name} 삭제`, 'aria-label': `${t.name} 삭제`, on: { click: async () => {
            if (await Kit.confirm(`${t.name}을(를) 삭제할까요? 팀원은 미배정이 되고 개인 점수는 유지돼요.`, { ok: '삭제', danger: true })) action('removeTeam', { team: t.id });
          } } }, '✕') : null),
        list.length ? list.map(prow) : h('div', { class: 'empty', style: { padding: '20px' } }, '없음'));
    };
    const ranked = Kit.rankPlayers(st.players).filter((p) => p.score);
    const offline = st.players.filter((p) => !p.online).length;
    const tool = (label, ...btns) => h('div', { class: 'tool-group' }, h('span', { class: 'tool-label' }, label), h('div', { class: 'row row-wrap' }, ...btns));
    mount(page, h('div', { class: 'stack' },
      h('div', { class: 'card toolbar-card' },
        tool('팀 구성',
          h('button', { class: 'btn btn-sm btn-primary', disabled: !teams.length || !st.players.length, on: { click: async () => {
            if (await Kit.confirm(`접속 중인 참가자를 ${teams.length}개 팀에 랜덤으로 나눌까요? 기존 배정은 덮어씁니다.`, { ok: '랜덤 배정' })) action('randomTeams');
          } } }, '🎲 랜덤 배정'),
          teams.length < Kit.TEAM_IDS.length ? h('button', { class: 'btn btn-sm btn-ghost', on: { click: () => action('addTeam') } }, '+ 팀 추가') : null,
          h('button', { class: 'btn btn-sm btn-ghost', disabled: !st.players.some((p) => p.team), on: { click: async () => { if (await Kit.confirm('모든 팀 배정을 해제할까요?')) action('clearTeams'); } } }, '배정 해제')),
        tool('점수',
          h('button', { class: 'btn btn-sm btn-ghost', on: { click: confirmResetScores } }, '점수 초기화')),
        tool('인원',
          h('button', { class: 'btn btn-sm btn-ghost', disabled: !offline, on: { click: async () => {
            if (await Kit.confirm('접속이 끊긴 참가자를 명단에서 삭제할까요?', { ok: '정리', danger: true })) action('removeOffline');
          } } }, `오프라인 정리${offline ? ` (${offline})` : ''}`),
          h('button', { class: 'btn btn-sm btn-danger', disabled: !st.players.length, on: { click: () => confirmKickAll(st) } }, '모두 내보내기')),
        h('div', { class: 'faint link-sm toolbar-hint' }, '팀이 없어도 개인전으로 진행할 수 있어요 · 이름 옆 − + 는 개인 점수 (소속 팀 점수에도 반영) · 팀 이름은 위 점수판에서 눌러서 바꿔요')),
      ranked.length ? h('div', { class: 'card stack' },
        h('h3', { class: 'heading-sm' }, '🏆 개인 순위'),
        h('div', { class: 'leader-list' }, ranked.slice(0, 10).map((p) => h('div', { class: 'leader-row' },
          h('span', { class: 'leader-rank' }, p.rank), Kit.avatar(p, 'avatar-sm'),
          h('span', { class: 'grow ellipsis' }, p.nickname), Kit.teamBadge(st, p.team),
          h('span', { class: 'leader-score' }, `${p.score}점`))))) : null,
      h('div', { class: `team-cols ${teams.length + 1 > 3 ? 'team-cols-n' : ''}` }, teams.map(col), col(null))));
  }

  // ───────── 채팅 ─────────
  var chatLog = null; // var: 구독 콜백이 선언보다 먼저 올 수 있음
  function chatRow(m) {
    if (m.kind === 'system' || m.kind === 'join') return h('div', { class: 'chat-sys' }, m.text);
    const p = S.state.players.find((x) => x.id === m.uid) || { nickname: m.nickname };
    const time = new Date(m.at).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
    return h('div', { class: 'achat' },
      m.kind === 'admin' ? h('div', { class: 'avatar avatar-sm', style: { background: 'var(--magenta)' } }, '★') : Kit.avatar(p, 'avatar-sm'),
      h('div', { class: 'grow' }, h('div', { class: 'row', style: { gap: '6px' } }, h('strong', null, m.nickname), m.kind === 'admin' ? h('span', { class: 'badge' }, '진행자') : null, h('span', { class: 'faint link-sm' }, time)),
        h('div', { class: 'achat-text' }, m.text)));
  }
  function pageChat(page, force) {
    if (!force && chatLog && chatLog.isConnected) return;
    const input = h('input', { class: 'input', placeholder: '진행자로 메시지 보내기', maxlength: 200 });
    chatLog = h('div', { class: 'admin-chat-log' }, S.chat.length ? S.chat.map(chatRow) : h('div', { class: 'chat-sys chat-empty' }, '아직 메시지가 없어요'));
    mount(page, h('div', { class: 'card stack' },
      h('div', { class: 'row' }, h('span', { class: 'muted grow' }, '게임이 진행 중일 때(타이머가 도는 동안)만 참가자 채팅이 닫혀요.'),
        h('button', { class: 'btn btn-sm btn-danger', on: { click: async () => { if (await Kit.confirm('채팅 기록을 모두 지울까요?', { danger: true, ok: '지우기' })) action('clearChat'); } } }, '채팅 비우기')),
      chatLog,
      h('form', { class: 'row', on: { submit: async (e) => {
        e.preventDefault();
        const text = input.value.trim();
        if (!text) return;
        if (await action('adminChat', { text })) input.value = '';
      } } }, input, h('button', { class: 'btn btn-primary', type: 'submit' }, '전송'))));
    chatLog.scrollTop = chatLog.scrollHeight;
  }
  function appendChat(m) {
    if (!chatLog || !chatLog.isConnected) return;
    if (chatLog.firstChild && chatLog.firstChild.classList.contains('chat-empty')) chatLog.replaceChildren();
    chatLog.appendChild(chatRow(m));
    chatLog.scrollTop = chatLog.scrollHeight;
  }

  // ───────── QR · 설정 ─────────
  function showBigQr(url) {
    const close = () => bd.remove();
    const bd = h('div', { class: 'qr-full', on: { click: close } },
      h('div', { class: 'qr-full-inner' },
        h('div', { class: 'display-lg' }, S.state.title),
        h('div', { class: 'qr-full-code' }, h('img', { src: qrSrc(url), alt: '입장 QR 코드' })),
        h('div', { class: 'heading-sm' }, '📱 카메라로 QR을 찍어 입장하세요'),
        h('div', { class: 'body-lg muted' }, url),
        h('div', { class: 'faint link-sm' }, '화면을 클릭하면 닫힙니다')));
    document.body.appendChild(bd);
    if (bd.requestFullscreen) bd.requestFullscreen().catch(() => {});
    bd.addEventListener('click', () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); });
  }

  function pageSettings(page, st) {
    const current = joinUrlOf(st);
    const custom = h('input', { class: 'input', value: st.joinUrl || '', placeholder: defaultJoinUrl() });
    const title = h('input', { class: 'input', value: st.title, maxlength: 30 });
    mount(page, h('div', { class: 'settings-grid' },
      h('div', { class: 'card stack qr-card' },
        h('div', { class: 'qr-box' }, h('img', { src: qrSrc(current), alt: '입장 QR 코드' })),
        h('div', { class: 'center muted', style: { wordBreak: 'break-all' } }, current),
        h('div', { class: 'row row-wrap', style: { justifyContent: 'center' } },
          h('button', { class: 'btn btn-primary', on: { click: () => showBigQr(current) } }, 'QR 크게 보기'),
          h('button', { class: 'btn btn-ghost', on: { click: () => navigator.clipboard && navigator.clipboard.writeText(current).then(() => Kit.toast('링크를 복사했어요.')) } }, '링크 복사'),
          h('a', { class: 'btn btn-ghost', href: qrSrc(current), download: 'join-qr.svg' }, 'QR 저장'))),
      h('div', { class: 'stack' },
        h('div', { class: 'card stack' },
          h('h3', { class: 'heading-sm' }, '입장 주소'),
          h('p', { class: 'muted', style: { margin: 0 } }, '참가자가 QR로 접속할 주소예요. 기본값은 이 사이트의 참가자 화면이에요. 짧은 주소(단축 URL 등)를 쓰고 싶을 때만 바꾸세요.'),
          h('form', { class: 'row', on: { submit: (e) => { e.preventDefault(); action('setJoinUrl', { url: custom.value }); } } },
            custom, h('button', { class: 'btn btn-ghost', type: 'submit' }, '저장')),
          st.joinUrl ? h('button', { class: 'btn btn-sm btn-ghost', style: { justifySelf: 'start' }, on: { click: () => action('setJoinUrl', { url: '' }) } }, '기본 주소로 되돌리기') : null),
        h('div', { class: 'card stack' },
          h('h3', { class: 'heading-sm' }, '행사 이름'),
          h('form', { class: 'row', on: { submit: (e) => { e.preventDefault(); action('setTitle', { title: title.value }).then((ok) => ok && Kit.toast('저장했어요.')); } } },
            title, h('button', { class: 'btn btn-primary', type: 'submit' }, '저장'))),
        h('div', { class: 'card stack' },
          h('h3', { class: 'heading-sm' }, '⚠️ 새 행사 시작'),
          h('p', { class: 'muted', style: { margin: 0 } }, '참가자 명단 · 채팅 · 점수 · 진행 상태 · 출제 기록을 비웁니다. 문제와 게임 설정은 그대로 남아요.'),
          h('button', { class: 'btn btn-danger', style: { justifySelf: 'start' }, on: { click: async () => {
            if (await Kit.confirm('정말 새 행사를 시작할까요? 참가자 명단과 점수가 모두 지워집니다.', { ok: '초기화', danger: true })) {
              if (await action('resetEvent')) Kit.toast('초기화했어요.');
            }
          } } }, '행사 초기화')),
        h('div', { class: 'card stack' },
          h('h3', { class: 'heading-sm' }, '로그아웃'),
          h('div', { class: 'faint link-sm' }, `로그인: ${(B.user() || {}).email || ''}`),
          h('button', { class: 'btn btn-ghost', style: { justifySelf: 'start' }, on: { click: logout } }, '관리자 로그아웃')))));
  }

  // ───────── 게임 설정 ─────────
  /** 게임별 요약: 테마 수 · 문제 수 · 이미지 수 · 제한 시간 */
  function gameSummary(gid) {
    const adm = S.raw.admin || {};
    const c = (adm.content || {})[gid] || {};
    const sec = ((adm.settings || {})[gid] || {}).duration;
    const qsOf = (o) => Object.values((o && o.questions) || {});
    const themes = Object.values(c.themes || {});
    const qs = themes.length ? themes.flatMap(qsOf) : qsOf(c);
    const parts = [];
    if (themes.length) parts.push(`테마 ${themes.length}개`);
    if (themes.length || qs.length) parts.push(`문제 ${qs.length}개`);
    if (qs.length) parts.push(`이미지 ${qs.filter((q) => q.image).length}장`);
    if (sec) parts.push(`제한 시간 ${Math.floor(sec / 60)}분${sec % 60 ? ` ${sec % 60}초` : ''}`);
    return parts;
  }

  function pageGames(page, st) {
    mount(page, h('div', { class: 'stack' },
      h('div', { class: 'settings-intro' },
        h('p', { class: 'muted', style: { margin: 0 } }, '게임마다 문제·테마·이미지·제한 시간을 미리 준비하는 곳이에요. 여기서 바꿔도 참가자 화면은 바뀌지 않아요.'),
        h('p', { class: 'faint link-sm', style: { margin: 0 } }, '게임을 시작하려면 🎮 진행 화면에서 고르세요.')),
      h('div', { class: 'game-settings-grid' }, st.games.map((g) => h('button', { class: 'card game-setting-card', on: { click: () => go(`content:${g.id}`) } },
        h('div', { class: 'row' }, h('span', { class: 'game-setting-icon' }, g.icon),
          h('div', { class: 'grow stack-sm', style: { gap: '2px' } }, h('strong', { class: 'heading-sm' }, g.name), h('span', { class: 'faint link-sm' }, g.description)),
          st.phase === 'game' && st.currentGameId === g.id ? h('span', { class: 'badge badge-ghost' }, '지금 진행 중') : null),
        h('div', { class: 'row row-wrap game-setting-meta' }, gameSummary(g.id).map((t) => h('span', { class: 'badge badge-ghost' }, t))),
        h('span', { class: 'game-setting-go' }, '설정 열기 ›'))))));
  }

  function pageContent(page, st, gid) {
    const mod = window.AdminGames[gid];
    const meta = st.games.find((g) => g.id === gid) || {};
    const head = () => h('div', { class: 'content-head' },
      h('button', { class: 'btn btn-sm btn-ghost', on: { click: () => go('games') } }, '‹ 게임 설정'),
      h('div', { class: 'grow' }),
      st.phase === 'game' && st.currentGameId === gid
        ? h('span', { class: 'badge badge-primary' }, '지금 진행 중 · 바꾼 내용은 다음 문제부터 반영')
        : h('span', { class: 'faint link-sm' }, '설정 화면 · 여기서 바꿔도 참가자 화면은 그대로예요'),
      st.phase === 'game' && st.currentGameId === gid ? h('button', { class: 'btn btn-sm btn-ghost', on: { click: () => go('control') } }, '진행 화면으로 ›') : null);
    if (!mod || !mod.content) { mount(page, head(), h('div', { class: 'empty' }, `${meta.name || '이 게임'}은(는) 설정할 내용이 없어요.`)); return; }
    const ctx = gameCtx(gid);
    keyed(page, [gid, ctx.content, ctx.settings, st.phase === 'game' && st.currentGameId === gid], () => {
      const body = h('div', { class: 'stack' });
      mount(page, head(), body);
      mod.content(body, ctx, gameApi(gid));
    });
  }

  // ───────── 시작 ─────────
  const u = await B.ready();
  if (u && !u.isAnonymous) start(); else showLogin();
})();
