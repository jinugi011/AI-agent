// @ts-check
(function () {
  // @ts-ignore
  const vscode = acquireVsCodeApi();
  const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const log = $('log');
  const input = /** @type {HTMLTextAreaElement} */ ($('input'));
  const sendBtn = $('send');
  const stopBtn = $('stop');
  const setup = $('setup');
  const statusText = $('status-text');
  const statusDot = /** @type {HTMLElement} */ (document.querySelector('#status .dot'));
  const assistants = new Map();
  const tools = new Map();
  let busy = false;
  const workMode = document.createElement('select');
  workMode.setAttribute('aria-label', '작업 방식');
  for (const [value, label] of [['', '일반 코딩'], ['/ask ', '코드·프로젝트 질문'], ['/harness ', '자연어 하네스'], ['/langchain ', 'LangChain 구현'], ['/langchain 하네스 ', 'LangChain 하네스'], ['[오류 수정 요청]\n오류 메시지:\n', '오류 메시지 수정']]) {
    const option = document.createElement('option'); option.value = value; option.textContent = label; workMode.appendChild(option);
  }
  sendBtn.parentElement?.insertBefore(workMode, sendBtn);
  const projectTypes = [
    ['React 웹', ['TypeScript', 'JavaScript']], ['Node.js 서버', ['TypeScript', 'JavaScript']],
    ['FastAPI 서버', ['Python']], ['Spring Boot 서버', ['Java', 'Kotlin']],
    ['Flutter 앱', ['Dart']], ['Go 서버', ['Go']], ['Rust 앱', ['Rust']],
  ];
  const wizard = document.createElement('details');
  wizard.className = 'project-wizard';
  wizard.innerHTML = `<summary>새 프로젝트 만들기 · 기획과 언어 선택</summary>
    <form class="project-wizard-form">
      <label>프로젝트 이름<input name="name" required pattern="[a-zA-Z][a-zA-Z0-9_-]{0,63}" placeholder="my-project" maxlength="64"></label>
      <label>프로젝트 유형<select name="projectType"></select></label>
      <label>사용 언어<select name="language"></select></label>
      <label>생성 위치<select name="destination"><option value="root">현재 열린 빈 폴더</option><option value="child">프로젝트 이름으로 새 하위 폴더</option></select></label>
      <label>기획·필요한 기능<textarea name="plan" required maxlength="12000" rows="4" placeholder="누가 사용하는 프로젝트인지, 화면과 핵심 기능, 데이터와 완료 조건을 적어주세요."></textarea></label>
      <small>기존 파일을 먼저 확인합니다. 필요한 설치는 명령과 함께 승인 요청이 표시됩니다.</small>
      <button type="submit">이 기획으로 생성 요청</button>
    </form>`;
  $('composer').before(wizard);
  const wizardForm = /** @type {HTMLFormElement} */ (wizard.querySelector('form'));
  const typeSelect = /** @type {HTMLSelectElement} */ (wizardForm.elements.namedItem('projectType'));
  const languageSelect = /** @type {HTMLSelectElement} */ (wizardForm.elements.namedItem('language'));
  projectTypes.forEach(([title], index) => { const option = document.createElement('option'); option.value = String(index); option.textContent = String(title); typeSelect.appendChild(option); });
  function syncLanguage() {
    languageSelect.replaceChildren();
    const languages = /** @type {string[]} */ (projectTypes[Number(typeSelect.value)][1]);
    languages.forEach((language) => { const option = document.createElement('option'); option.value = language; option.textContent = language; languageSelect.appendChild(option); });
  }
  typeSelect.addEventListener('change', syncLanguage);
  syncLanguage();
  wizardForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy || !wizardForm.reportValidity()) return;
    const data = new FormData(wizardForm);
    const name = String(data.get('name')).trim();
    const plan = String(data.get('plan')).trim();
    if (!plan) return;
    vscode.postMessage({ type: 'send', text: `[새 프로젝트 생성]\n프로젝트 이름: ${name}\n프로젝트 유형: ${projectTypes[Number(typeSelect.value)][0]}\n사용 언어: ${languageSelect.value}\n대상: ${data.get('destination') === 'child' ? `현재 작업 폴더 아래 ${name}/` : '현재 열린 작업 폴더 자체'}\n\n기획:\n${plan}\n\nLIST로 대상 폴더가 비었는지 먼저 확인하고 기존 코드는 덮어쓰지 마세요. 선택한 유형과 언어로 실행 가능한 프로젝트·요구 기능·README를 실제 생성하세요. 필요한 설치는 이유와 명령을 설명하고 승인받으세요. 구현 후 테스트/빌드로 검증하고 실행 방법과 남은 항목을 알려주세요.`, attachments: [] });
    wizard.open = false;
  });
  // Keep the JCEF menu inside the webview so adjacent IDE tool windows cannot cover it.
  if (document.body.dataset.host === 'intellij') {
    workMode.hidden = true;
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'work-mode-trigger secondary';
    trigger.setAttribute('aria-label', '작업 방식');
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', 'work-mode-menu');
    const menu = document.createElement('div');
    menu.id = 'work-mode-menu';
    menu.className = 'work-mode-menu';
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', '작업 방식');
    menu.hidden = true;
    const options = Array.from(workMode.options, (option, index) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.setAttribute('role', 'option');
      item.tabIndex = -1;
      item.textContent = option.textContent;
      item.addEventListener('click', () => {
        workMode.selectedIndex = index;
        sync();
        close(true);
      });
      menu.appendChild(item);
      return item;
    });
    function sync() {
      trigger.textContent = workMode.options[workMode.selectedIndex].textContent + ' ▴';
      options.forEach((item, index) => item.setAttribute('aria-selected', String(index === workMode.selectedIndex)));
    }
    function close(restoreFocus = false) {
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus) trigger.focus();
    }
    function open(index = workMode.selectedIndex) {
      const rect = trigger.getBoundingClientRect();
      const gap = 6;
      const width = Math.min(Math.max(rect.width, 190), window.innerWidth - gap * 2);
      menu.style.width = `${width}px`;
      menu.style.left = `${Math.max(gap, Math.min(rect.left, window.innerWidth - width - gap))}px`;
      menu.style.bottom = `${window.innerHeight - rect.top + gap}px`;
      menu.style.maxHeight = `${Math.max(0, rect.top - gap * 2)}px`;
      menu.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      options[index].focus();
    }
    trigger.addEventListener('click', () => menu.hidden ? open() : close());
    trigger.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        open();
      }
    });
    menu.addEventListener('keydown', (event) => {
      const index = options.indexOf(/** @type {HTMLButtonElement} */ (document.activeElement));
      let next = index;
      if (event.key === 'ArrowDown') next = (index + 1) % options.length;
      else if (event.key === 'ArrowUp') next = (index - 1 + options.length) % options.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = options.length - 1;
      else if (event.key === 'Escape') { event.preventDefault(); close(true); return; }
      else if (event.key === 'Tab') { close(true); return; }
      else return;
      event.preventDefault();
      options[next].focus();
    });
    document.addEventListener('pointerdown', (event) => {
      if (!menu.contains(/** @type {Node} */ (event.target)) && !trigger.contains(/** @type {Node} */ (event.target))) close();
    });
    document.addEventListener('focusin', (event) => {
      if (!menu.contains(/** @type {Node} */ (event.target)) && event.target !== trigger) close();
    });
    window.addEventListener('resize', () => close());
    window.addEventListener('blur', () => close());
    workMode.after(trigger);
    document.body.appendChild(menu);
    sync();
  }

  // ---- 예시 프롬프트 · 요청 다듬기 ---------------------------------------------------
  // 자연어로 쓰면 되지만, 에이전트가 잘 알아듣는 형태를 고를 수 있게 예시를 넣어 주고(「」는 직접 채울 칸),
  // ✨ 다듬기는 지금 쓴 요청을 목표·대상·지킬 것·영향 확인·완료 조건으로 정리해 입력창에 다시 넣는다.
  const TEMPLATES = [
    ['기능 추가', '「화면·메뉴 이름」에 「추가할 기능」을 넣어줘.\n- 사용하는 사람·상황: 「누가 언제」\n- 동작: 「버튼을 누르면 …」\n기존 화면과 다른 기능은 그대로 두고, 연결된 곳(API·DTO·매퍼·프론트 타입·화면)을 모두 함께 맞춰줘.'],
    ['버그 수정', '「화면·기능」에서 「어떤 문제」가 생겨.\n- 재현 방법: 「무엇을 하면」\n- 기대 동작: 「원래 이래야 함」\n원인을 찾아 최소한으로 고치고, 같은 코드를 쓰는 다른 곳이 깨지지 않는지 확인해줘.'],
    ['오류 로그 수정', '아래 오류를 고쳐줘. (발생 상황: 「언제 났는지」)\n오류:\n「오류 메시지 붙여넣기」'],
    ['필드·컬럼 추가 (DB→화면)', '「테이블/DTO 이름」에 「필드명 (타입, 의미)」을 추가해서 조회·저장·화면 표시까지 연결해줘.\nMapper XML, DTO, Service, Controller, 프론트 API 타입과 「화면 이름」을 모두 맞춰주고, 기존 데이터·다른 화면은 영향 없게 해줘.'],
    ['화면·UI 수정', '「화면 이름」의 「영역·컴포넌트」를 「어떻게」 바꿔줘.\n다른 화면에서 같이 쓰는 공용 컴포넌트면 그 화면들도 깨지지 않게 확인해줘.'],
    ['API 추가·변경', '「기능」용 API 를 「추가 / 변경」해줘.\n- 경로·방식: 「GET /api/… 」\n- 요청·응답: 「필드」\n이 API 를 부르는 프론트 코드와 권한·예외 처리도 함께 맞춰줘.'],
    ['리팩터링', '「대상 파일·클래스」를 「목표: 중복 제거 / 이름 정리 / 분리」 하도록 정리해줘.\n동작은 그대로 유지하고, 이름·시그니처를 바꾸면 모든 사용처를 함께 고쳐줘.'],
    ['영향 범위만 확인', '/ask 「함수·필드·API 경로」를 「어떻게」 바꾸면 어디에 영향이 있는지 사용처(경로:줄)와 함께 정리해줘. 아직 수정하지 마.'],
    ['코드 질문', '/ask 「기능·화면」은 어떤 흐름으로 동작해? 관련 파일과 호출 순서를 알려줘.'],
  ];
  let prefs = { refine: 'button', thorough: true };
  let refinedReady = false; // '보낼 때마다 다듬기'에서 정리안을 한 번 보여줬는지
  const tplBtn = document.createElement('button');
  tplBtn.type = 'button'; tplBtn.className = 'secondary'; tplBtn.id = 'templates'; tplBtn.textContent = '예시';
  tplBtn.title = '잘 알아듣는 요청 예시를 입력창에 넣습니다 (「」 부분을 채우세요)';
  const refineBtn = document.createElement('button');
  refineBtn.type = 'button'; refineBtn.className = 'secondary'; refineBtn.id = 'refine'; refineBtn.textContent = '✨ 다듬기';
  refineBtn.title = '쓴 요청을 목표·대상·지킬 것·영향 확인·완료 조건으로 정리해 입력창에 다시 넣습니다 (보내기 전에 고칠 수 있음)';
  sendBtn.parentElement?.insertBefore(tplBtn, sendBtn);
  sendBtn.parentElement?.insertBefore(refineBtn, sendBtn);
  const tplMenu = document.createElement('div');
  tplMenu.className = 'work-mode-menu'; tplMenu.id = 'template-menu'; tplMenu.setAttribute('role', 'menu'); tplMenu.hidden = true;
  for (const [label, text] of TEMPLATES) {
    const item = document.createElement('button');
    item.type = 'button'; item.setAttribute('role', 'menuitem'); item.textContent = label; item.title = text;
    item.addEventListener('click', () => { tplMenu.hidden = true; insertTemplate(text); });
    tplMenu.appendChild(item);
  }
  document.body.appendChild(tplMenu);
  tplBtn.addEventListener('click', () => {
    if (!tplMenu.hidden) { tplMenu.hidden = true; return; }
    const rect = tplBtn.getBoundingClientRect();
    const width = Math.min(240, window.innerWidth - 12);
    tplMenu.style.width = `${width}px`;
    tplMenu.style.left = `${Math.max(6, Math.min(rect.left, window.innerWidth - width - 6))}px`;
    tplMenu.style.bottom = `${window.innerHeight - rect.top + 6}px`;
    tplMenu.style.maxHeight = `${Math.max(0, rect.top - 12)}px`;
    tplMenu.hidden = false;
    /** @type {HTMLElement} */ (tplMenu.firstElementChild)?.focus();
  });
  document.addEventListener('pointerdown', (e) => {
    if (!tplMenu.contains(/** @type {Node} */ (e.target)) && e.target !== tplBtn) tplMenu.hidden = true;
  });
  tplMenu.addEventListener('keydown', (e) => {
    const items = /** @type {HTMLElement[]} */ (Array.from(tplMenu.children));
    const i = items.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    if (e.key === 'Escape') { tplMenu.hidden = true; tplBtn.focus(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
  });

  /** 예시를 넣고 첫 번째 「」 칸을 선택해 바로 덮어쓸 수 있게 */
  function insertTemplate(text) {
    const cur = input.value.trim();
    input.value = cur ? `${cur}\n\n${text}` : text;
    autosize();
    input.focus();
    selectNextBlank(cur ? cur.length : 0);
    $('hint').textContent = '「」 칸을 채우세요 · Tab = 다음 칸 · ✨ 다듬기로 정리 가능';
  }
  function selectNextBlank(from = input.selectionEnd) {
    const v = input.value;
    let a = v.indexOf('「', from);
    if (a < 0) a = v.indexOf('「');
    if (a < 0) return false;
    const b = v.indexOf('」', a);
    if (b < 0) return false;
    input.setSelectionRange(a, b + 1);
    return true;
  }
  input.addEventListener('keydown', (e) => {
    // 「」 빈칸이 남아 있으면 Tab 으로 다음 칸으로 이동
    if (e.key === 'Tab' && !e.shiftKey && input.value.includes('「')) {
      if (selectNextBlank(input.selectionEnd)) e.preventDefault();
    }
  });

  function refine() {
    const text = input.value.trim();
    if (busy || refineBtn.hasAttribute('disabled')) return;
    if (!text || text.startsWith('/')) { $('hint').textContent = '먼저 하고 싶은 일을 자연어로 적은 뒤 ✨ 다듬기를 누르세요'; return; }
    refineBtn.setAttribute('disabled', '');
    refineBtn.textContent = '정리 중…';
    $('hint').textContent = '요청을 정리하는 중… (프로젝트 자료를 찾아 5~20초)';
    vscode.postMessage({ type: 'refine', text });
  }
  refineBtn.addEventListener('click', refine);
  function onRefined(m) {
    refineBtn.removeAttribute('disabled');
    refineBtn.textContent = '✨ 다듬기';
    if (m.error) { $('hint').textContent = m.error; return; }
    if (m.text) {
      input.value = m.text;
      autosize();
      input.focus();
      refinedReady = true;
      if (!selectNextBlank(0)) input.setSelectionRange(input.value.length, input.value.length);
      $('hint').textContent = input.value.includes('「')
        ? '정리했습니다 · 「」 칸을 채우고(Tab = 다음 칸) 틀린 곳을 고친 뒤 보내세요'
        : '정리했습니다 · 틀린 곳을 고친 뒤 보내세요 (Enter)';
    }
  }
  vscode.postMessage({ type: 'hello' });

  // ---- 렌더링 유틸 ------------------------------------------------------------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function markdown(src) {
    const parts = String(src).split(/```([\w+-]*)\n?([\s\S]*?)(?:```|$)/g);
    let html = '';
    for (let i = 0; i < parts.length; i += 3) {
      html += inline(parts[i]);
      if (i + 2 < parts.length) html += `<pre><code data-lang="${esc(parts[i + 1])}">${esc(parts[i + 2])}</code></pre>`;
    }
    return html;
  }

  function inline(text) {
    return esc(text)
      .split('\n')
      .map((line) => {
        let l = line
          .replace(/`([^`]+)`/g, '<code>$1</code>')
          .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
        if (/^#{1,4} /.test(line)) return `<p class="h">${l.replace(/^#{1,4} /, '')}</p>`;
        if (/^\s*[-*] /.test(line)) return `<p class="li">• ${l.replace(/^\s*[-*] /, '')}</p>`;
        return l ? `<p>${l}</p>` : '';
      })
      .join('');
  }

  function add(el) {
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    log.appendChild(el);
    if (nearBottom) log.scrollTop = log.scrollHeight;
    return el;
  }

  function div(cls, html) {
    const el = document.createElement('div');
    el.className = cls;
    if (html !== undefined) el.innerHTML = html;
    return el;
  }

  function setBusy(b) {
    busy = b;
    wizardForm.querySelectorAll('input, textarea, select, button').forEach((field) => { /** @type {HTMLInputElement} */ (field).disabled = b; });
    stopBtn.hidden = !b;
    // 작업 중에도 입력 가능: 보내면 '끼어들기' — 지금 단계를 끊고 최우선 지시로 반영 (멈춘 RUN 도 풀림)
    sendBtn.textContent = b ? '⚡ 끼어들기' : '보내기';
    sendBtn.title = b ? '지금 하던 일(모델 응답·실행 중인 명령)을 끊고 이 지시를 최우선으로 반영한 뒤 이어서 진행합니다' : '';
    $('hint').textContent = b ? '작업 중… 입력 후 Enter = ⚡ 끼어들기(최우선 지시) · 중단 = 작업 멈춤' : '';
  }

  // ---- 상태 / 설정 카드 ---------------------------------------------------------
  function renderStatus(s) {
    if (s.remote) {
      const host = (s.server || '').replace(/^https?:\/\//, '');
      if (!s.backend) {
        statusDot.className = 'dot off';
        statusText.textContent = `원격 연결 실패 · ${host || '주소 없음'}`;
        setup.hidden = false;
        setup.innerHTML = `<p>원격 서버에 연결할 수 없습니다.<br><small>${esc(s.error || '')}</small></p><button data-act="configureRemote">🔑 토큰 다시 입력</button>`;
        return;
      }
      setup.hidden = true;
      if (s.engine) {
        statusDot.className = 'dot on';
        statusText.textContent = `🌐 ${s.engine.name} @ ${host}${s.repo ? ' · ' + s.repo : ''}`;
      } else {
        statusDot.className = 'dot warn';
        statusText.textContent = `🌐 서버 엔진 꺼짐 @ ${host}`;
      }
      return;
    }
    if (!s.backend) {
      statusDot.className = 'dot off';
      statusText.textContent = '백엔드 꺼짐';
      setup.hidden = false;
      setup.innerHTML = s.defaultServer
        ? `<p>Yang Coding 서버에 접속하려면 <b>접속 토큰</b>만 입력하세요.<br><small>서버: ${esc(s.defaultServer.replace(/^https?:\/\//, ''))}</small></p><button data-act="configureRemote">🔑 토큰 입력하고 접속</button> <button data-act="backend">이 PC에서 백엔드 시작</button>`
        : `<p>로컬 에이전트 백엔드가 실행되고 있지 않습니다.</p><button data-act="backend">백엔드 시작</button>`;
      return;
    }
    const repo = s.repo ? ` · ${s.repo}` : s.workspace ? ` · ${s.workspace}` : '';
    if (s.engine) {
      statusDot.className = 'dot on';
      statusText.textContent = `${s.engine.name} (ctx ${s.engine.ctx})${repo}`;
    } else {
      statusDot.className = 'dot warn';
      statusText.textContent = `엔진 꺼짐${repo}`;
    }
    const downloading = s.models.filter((m) => m.downloading && !m.downloaded);
    if (s.engine && downloading.length === 0) {
      setup.hidden = true;
      return;
    }
    setup.hidden = false;
    const rows = s.models
      .map((m) => {
        let action;
        if (m.downloaded) action = s.engine ? '<span class="ok">설치됨</span>' : `<button data-act="start" data-model="${esc(m.key)}">엔진 시작</button>`;
        else if (m.downloading) action = `<div class="bar"><span style="width:${(m.progress * 100).toFixed(1)}%"></span></div><small>${(m.progress * 100).toFixed(0)}%</small>`;
        else action = `<button class="secondary" data-act="download" data-model="${esc(m.key)}">다운로드 ${m.size_gb}GB</button>`;
        return `<li><div><strong>${esc(m.label)}</strong><small>${esc(m.note)}</small></div><div class="act">${action}</div></li>`;
      })
      .join('');
    setup.innerHTML = `<p>${s.engine ? '모델 다운로드 진행 중' : '코딩 모델을 선택해 엔진을 시작하세요. 채팅으로 "30B 모델 받아줘"라고 해도 됩니다.'}</p><ul>${rows}</ul>`;
  }

  setup.addEventListener('click', (e) => {
    const btn = /** @type {HTMLElement} */ (e.target).closest('button');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'backend') vscode.postMessage({ type: 'startBackend' });
    else if (act === 'configureRemote') vscode.postMessage({ type: 'configureRemote' });
    else {
      btn.setAttribute('disabled', '');
      btn.textContent = act === 'start' ? '로딩 중…' : '시작 중…';
      vscode.postMessage({ type: 'setup', action: act, model: btn.dataset.model });
    }
  });

  // ---- 도구 카드 ----------------------------------------------------------------
  const ICON = { running: '◌', done: '✓', error: '✕', denied: '⊘' };

  function renderTool(ev) {
    let card = tools.get(ev.id);
    if (!card) {
      card = add(div('tool'));
      tools.set(ev.id, card);
    }
    card.className = `tool ${ev.status}`;
    let extra = '';
    if (ev.diff) {
      extra = ` <span class="diffstat"><span class="add">+${ev.diff.added}</span> <span class="del">−${ev.diff.removed}</span></span>
        <a href="#" data-diff="${esc(ev.detail)}" data-path="${esc(ev.diff.path)}">diff</a>
        <a href="#" data-open="${esc(ev.diff.path)}">열기</a>`;
    }
    const detail = ev.detail && !ev.diff ? `<details${ev.status === 'error' ? ' open' : ''}><summary></summary><pre>${esc(ev.detail)}</pre></details>` : '';
    // 생성한 이미지 미리보기 (data: URL 만 허용)
    const imgs = (ev.images || []).filter((u) => /^data:image\/(png|webp|jpeg);base64,/.test(u))
      .map((u) => `<img class="tool-img" src="${u}" alt="">`).join('');
    card.innerHTML = `<div class="tool-head"><span class="icon">${ICON[ev.status] || '•'}</span><span class="title">${esc(ev.title)}</span>${extra}</div>${imgs ? `<div class="tool-imgs">${imgs}</div>` : ''}${detail}`;
  }

  log.addEventListener('click', (e) => {
    const a = /** @type {HTMLElement} */ (e.target).closest('a,button');
    if (!a) return;
    if (a.dataset.diff !== undefined) { e.preventDefault(); vscode.postMessage({ type: 'openDiff', id: a.dataset.diff, path: a.dataset.path }); }
    else if (a.dataset.open !== undefined) { e.preventDefault(); vscode.postMessage({ type: 'openFile', path: a.dataset.open }); }
    else if (a.dataset.undo !== undefined) { vscode.postMessage({ type: 'undo' }); a.setAttribute('disabled', ''); }
    else if (a.dataset.answer) {
      const card = a.closest('.approval');
      vscode.postMessage({ type: 'approval', reqId: card.dataset.req, answer: a.dataset.answer });
      card.querySelector('.buttons').innerHTML = `<small>${{ allow: '허용함', always: '이 대화에서 항상 허용', deny: '거부함' }[a.dataset.answer]}</small>`;
    }
  });

  // ---- 확장 → 웹뷰 메시지 -----------------------------------------------------------
  window.addEventListener('message', ({ data: m }) => {
    switch (m.type) {
      case 'status': return renderStatus(m);
      case 'user': {
        const files = (m.attachments || []).map((n) => `<span class="att-tag">📎 ${esc(n)}</span>`).join('');
        add(div(m.interject ? 'msg user interject' : 'msg user', markdown(m.text) + (files ? `<div class="att-tags">${files}</div>` : '')));
        log.scrollTop = log.scrollHeight;
        return;
      }
      case 'attachment': return renderAttachment(m);
      case 'assistant-start': {
        const el = add(div('msg assistant streaming', '<span class="typing">생각 중…</span>'));
        assistants.set(m.id, el);
        return;
      }
      case 'assistant-delta': {
        const el = assistants.get(m.id);
        if (el) {
          const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
          const pg = el.querySelector(':scope > .progress');
          el.innerHTML = markdown(m.text) || (pg ? '' : '<span class="typing">작업 준비 중…</span>');
          if (pg) el.appendChild(pg); // 진행 상황 줄은 답 아래에 유지
          if (nearBottom) log.scrollTop = log.scrollHeight;
        }
        return;
      }
      case 'assistant-progress': {
        // 진행 상황 한 줄: 프롬프트 읽기 · 생각 중(토큰·마지막 생각) · 답 쓰는 중(쓰는 파일) · 경과 시간
        const el = assistants.get(m.id);
        if (!el) return;
        const typing = el.querySelector(':scope > .typing');
        if (typing) typing.remove();
        let pg = el.querySelector(':scope > .progress');
        if (!pg) { pg = div('progress', ''); el.appendChild(pg); }
        pg.textContent = m.text;
        return;
      }
      case 'assistant-end': {
        const el = assistants.get(m.id);
        if (el) {
          const pg = el.querySelector(':scope > .progress');
          if (pg) pg.remove();
          el.classList.remove('streaming');
          if (!el.textContent.trim() || el.querySelector('.typing')) el.remove();
          else if (m.stats) el.appendChild(div('stats', esc(m.stats)));
        }
        return;
      }
      case 'tool': return renderTool(m);
      case 'approval': {
        const card = add(div('approval'));
        card.dataset.req = m.reqId;
        card.innerHTML = `<div><strong>${m.kind === 'danger' ? '⚠️ 되돌릴 수 없는 명령 — 정말 실행할까요?' : m.kind === 'target' ? '🎯 수정 대상 확인 — 요청과 관련된 파일이 맞나요?' : m.kind === 'install' ? '패키지·프로그램 설치 승인 (이 PC 전체)' : m.kind === 'deps' ? '📦 프로젝트 의존성 받기 승인 (이 프로젝트 안에만)' : m.kind === 'run' ? '명령 실행 승인' : m.kind === 'files' ? '파일·폴더 삭제/이동 승인' : m.kind === 'index' ? '프로젝트 분석·임베딩 승인' : '파일 수정 승인'}</strong></div>
          <pre>${esc(m.kind === 'run' || m.kind === 'target' || m.kind === 'danger' ? m.detail : `${m.title}  ${m.detail}`)}</pre>
          <div class="buttons"><button data-answer="allow">허용</button>${m.kind === 'install' || m.kind === 'danger' ? '' : `<button class="secondary" data-answer="always">${m.kind === 'target' || m.kind === 'deps' ? '이번 요청에선 묻지 않기' : '항상 허용'}</button>`}<button class="${m.kind === 'danger' ? '' : 'secondary'}" data-answer="deny">거부</button></div>`;
        log.scrollTop = log.scrollHeight;
        return;
      }
      case 'turn-end':
        if (m.changedFiles > 0) add(div('turn-end', `${m.changedFiles}개 파일 변경됨 <button class="link" data-undo>되돌리기</button>`));
        return;
      case 'notice': add(div(`notice ${m.level}`, markdown(m.text))); log.scrollTop = log.scrollHeight; return;
      case 'busy': return setBusy(m.busy);
      case 'prefs': prefs = { ...prefs, ...m }; refineBtn.hidden = m.refine === 'off'; return;
      case 'refining': refineBtn.setAttribute('disabled', ''); refineBtn.textContent = '정리 중…'; $('hint').textContent = '요청을 정리하는 중…'; return;
      case 'refined': return onRefined(m);
      case 'directionData': return renderDirectionModal(m.data);
      case 'cleared':
        log.innerHTML = '';
        assistants.clear();
        tools.clear();
        welcome();
        return;
    }
  });

  // ---- 하네스 · 현재 코딩 방향성 확인 모달 ---------------------------------------------
  const dirBtn = document.createElement('button');
  dirBtn.type = 'button';
  dirBtn.id = 'direction-btn';
  dirBtn.className = 'dir-btn secondary';
  dirBtn.title = '현재 적용 중인 하네스 · 코딩 방향성 · 규칙 확인';
  dirBtn.textContent = '하네스·방향성';
  $('status')?.appendChild(dirBtn);

  const dirModal = document.createElement('div');
  dirModal.id = 'direction-modal';
  dirModal.className = 'dir-modal-backdrop';
  dirModal.setAttribute('role', 'dialog');
  dirModal.setAttribute('aria-modal', 'true');
  dirModal.setAttribute('aria-label', '현재 하네스 및 코딩 방향성');
  dirModal.hidden = true;
  dirModal.innerHTML = `<div class="dir-modal">
    <div class="dir-modal-head">
      <strong>현재 하네스 · 코딩 방향성</strong>
      <div class="dir-modal-acts">
        <button type="button" class="secondary dir-refresh" title="최신 상태 다시 불러오기">새로고침</button>
        <button type="button" class="secondary dir-close" aria-label="닫기">✕</button>
      </div>
    </div>
    <div class="dir-modal-body"><p class="dir-muted">불러오는 중…</p></div>
  </div>`;
  document.body.appendChild(dirModal);
  const dirBody = /** @type {HTMLElement} */ (dirModal.querySelector('.dir-modal-body'));

  function openDirectionModal() {
    dirModal.hidden = false;
    dirBody.innerHTML = '<p class="dir-muted">현재 코딩 방향성과 하네스 상태를 불러오는 중…</p>';
    vscode.postMessage({ type: 'getDirection' });
  }
  function closeDirectionModal() { dirModal.hidden = true; }

  dirBtn.addEventListener('click', openDirectionModal);
  dirModal.querySelector('.dir-close')?.addEventListener('click', closeDirectionModal);
  dirModal.querySelector('.dir-refresh')?.addEventListener('click', openDirectionModal);
  dirModal.addEventListener('click', (e) => { if (e.target === dirModal) closeDirectionModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !dirModal.hidden) closeDirectionModal(); });

  dirBody.addEventListener('click', (e) => {
    const t = /** @type {HTMLElement} */ (e.target);
    const openPath = t.getAttribute('data-dir-open');
    if (openPath) {
      vscode.postMessage({ type: 'openFile', path: openPath });
      return;
    }
    const resumePath = t.getAttribute('data-dir-resume');
    if (resumePath) {
      if (busy) {
        add(div('notice warn', '<p>현재 작업이 끝난 뒤 하네스를 이어서 실행하세요.</p>'));
        return;
      }
      closeDirectionModal();
      vscode.postMessage({ type: 'send', text: `/harness ${resumePath}`, attachments: [] });
    }
  });

  function renderDirectionModal(d) {
    if (!d) { dirBody.innerHTML = '<p class="dir-muted">상태 정보를 가져오지 못했습니다.</p>'; return; }
    const badges = [
      `<span class="dir-badge primary">${esc(d.mode || '일반 프롬프트 코딩')}</span>`,
      d.running
        ? `<span class="dir-badge warn">실행 중 · ${esc(String(d.step || 1))}/${esc(String(d.maxSteps || 16))}단계</span>`
        : '<span class="dir-badge">대기 중</span>',
      `<span class="dir-badge ${d.thorough ? 'ok' : ''}">정밀 모드 ${d.thorough ? 'ON' : 'OFF'}</span>`,
      `<span class="dir-badge ${d.autoCheck ? 'ok' : ''}">자동 검사 ${d.autoCheck ? 'ON' : 'OFF'}</span>`,
      d.gateErrors > 0 ? `<span class="dir-badge err">남은 오류 ${esc(String(d.gateErrors))}개</span>` : '',
    ].filter(Boolean).join('');

    const flowSteps = d.isHarness
      ? ['문서·요구사항', '체크리스트(R1..)', '테스트 먼저(Red)', '최소 구현', '자동 검사·통과', '[x] 갱신']
      : ['코드 확인(READ)', '최소 수정(EDIT)', '영향 범위 추적', '자동 검사(CHECK)', '동작 검증(RUN)'];
    const flowHtml = `<div class="dir-flow">${flowSteps.map((s) => `<span>${esc(s)}</span>`).join('<em>→</em>')}</div>`;

    const filesRead = (d.filesRead || []).slice(0, 12);
    const filesEdited = (d.filesEdited || []).slice(0, 12);
    const pendingImpact = (d.pendingImpact || []).slice(0, 10);
    const recentReqs = (d.recentRequests || []).slice(-3);

    const harnesses = d.harnesses || [];
    const harnessHtml = harnesses.length
      ? harnesses.map((h) => {
          const pct = Number(h.percent || 0);
          const items = (h.items || []).slice(0, 30);
          return `<div class="dir-hcard">
            <div class="dir-hcard-top">
              <div>
                <strong>${esc(h.title || h.path)}</strong>
                <small class="dir-path">${esc(h.path || '')}</small>
              </div>
              <span class="dir-badge ${pct === 100 && h.total > 0 ? 'ok' : ''}">${esc(String(h.done || 0))}/${esc(String(h.total || 0))} (${pct}%)</span>
            </div>
            <div class="dir-bar"><span style="width:${pct}%"></span></div>
            ${h.testCmd ? `<div class="dir-meta">테스트 명령: <code>${esc(h.testCmd)}</code></div>` : ''}
            ${h.source ? `<div class="dir-meta">참고 문서: <code>${esc(h.source)}</code></div>` : ''}
            ${items.length ? `<details class="dir-details"${items.length <= 8 ? ' open' : ''}><summary>요구사항 항목 (${items.length}개)</summary>
              <ul class="dir-check-list">${items.map((it) => `<li class="${it.done ? 'done' : ''}"><span>${it.done ? '✓' : '○'}</span><span>${esc(it.text)}</span></li>`).join('')}</ul>
            </details>` : ''}
            <div class="dir-hcard-acts">
              ${h.path ? `<button type="button" class="secondary dir-mini" data-dir-open="${esc(h.path)}">문서 열기</button>` : ''}
              ${h.canResume && h.path ? `<button type="button" class="dir-mini" data-dir-resume="${esc(h.path)}">이어서 실행</button>` : ''}
            </div>
          </div>`;
        }).join('')
      : `<div class="dir-empty-box">
          <p>활성화된 하네스 체크리스트(<code>.yang/harness/*.md</code>)가 없습니다.</p>
          <small>일반 프롬프트 코딩에서는 아래 기본 코딩 방향성(확인 → 최소 수정 → 영향 추적 → 자동 검사)과 프로젝트 아키텍처·제약 규칙을 따라 작업합니다. 하네스를 쓰려면 <code>/harness 문서.md</code> 또는 상단 작업 방식에서 <strong>자연어 하네스</strong>를 선택하세요.</small>
        </div>`;

    dirBody.innerHTML = `
      <section class="dir-sec">
        <div class="dir-badges">${badges}</div>
        ${d.repoInfo ? `<div class="dir-meta">프로젝트: <code>${esc(d.repoInfo)}</code></div>` : ''}
        ${d.gitBranch ? `<div class="dir-meta">Git 브랜치: <code>${esc(d.gitBranch)}</code></div>` : ''}
        ${flowHtml}
      </section>

      <section class="dir-sec">
        <h4>현재 목표 · 진행 방향</h4>
        ${d.goal ? `<pre class="dir-goal">${esc(d.goal)}</pre>` : '<p class="dir-muted">아직 이번 세션에서 실행한 요청이 없습니다. 질문을 보내면 현재 코딩 목표와 수정 흐름이 여기 표시됩니다.</p>'}
        ${recentReqs.length > 1 ? `<details class="dir-details"><summary>최근 요청 흐름 (${recentReqs.length}건)</summary><ol class="dir-simple-list">${recentReqs.map((r) => `<li>${esc(r)}</li>`).join('')}</ol></details>` : ''}
        ${(filesRead.length || filesEdited.length || pendingImpact.length) ? `<div class="dir-file-grid">
          ${filesEdited.length ? `<div><small>수정한 파일 (${filesEdited.length})</small><div class="dir-chips">${filesEdited.map((f) => `<button type="button" class="dir-chip edited" data-dir-open="${esc(f)}">${esc(f)}</button>`).join('')}</div></div>` : ''}
          ${pendingImpact.length ? `<div><small>영향 확인 대상 (${pendingImpact.length})</small><div class="dir-chips">${pendingImpact.map((f) => `<button type="button" class="dir-chip warn" data-dir-open="${esc(f)}">${esc(f)}</button>`).join('')}</div></div>` : ''}
          ${filesRead.length ? `<div><small>참고(READ)한 파일 (${filesRead.length})</small><div class="dir-chips">${filesRead.map((f) => `<button type="button" class="dir-chip" data-dir-open="${esc(f)}">${esc(f)}</button>`).join('')}</div></div>` : ''}
        </div>` : ''}
      </section>

      <section class="dir-sec">
        <h4>프로젝트 하네스 현황 (${harnesses.length}개)</h4>
        ${harnessHtml}
      </section>

      <section class="dir-sec">
        <h4>적용 중인 아키텍처 · 코딩 규칙 · 제약</h4>
        <details class="dir-details"${d.architecture ? ' open' : ''}>
          <summary>아키텍처 · 코딩 규칙 ${d.architecture ? '(적용 중)' : '(없음)'}</summary>
          ${d.architecture ? `<pre class="dir-pre">${esc(d.architecture)}</pre>` : '<p class="dir-muted">분석된 아키텍처 문서가 없습니다. <code>/arch 분석</code>으로 생성할 수 있습니다.</p>'}
        </details>
        <details class="dir-details">
          <summary>사용자 선호 · 스타일 · 제약</summary>
          ${d.preferences ? `<pre class="dir-pre">${esc(d.preferences)}</pre>` : '<p class="dir-muted">등록된 선호/제약이 없습니다.</p>'}
        </details>
        <details class="dir-details">
          <summary>자동 추출 코딩 방법</summary>
          ${d.methods ? `<pre class="dir-pre">${esc(d.methods)}</pre>` : '<p class="dir-muted">색인 후 자동 추출됩니다.</p>'}
        </details>
      </section>
    `;
  }

  // ---- 첨부 파일 (이미지 · PDF · MD) ------------------------------------------------
  // 📎 버튼 → IDE 의 파일 선택 창 / 붙여넣기(이미지) / 끌어다 놓기 → IDE 가 서버로 올려 분석 → 칩으로 표시
  /** @type {Map<string, {key:string,name:string,status:string,id?:string,kind?:string,detail?:string}>} */
  const atts = new Map();
  const attBar = document.createElement('div');
  attBar.id = 'attachments';
  attBar.hidden = true;
  $('composer').insertBefore(attBar, input);
  const attachBtn = document.createElement('button');
  attachBtn.type = 'button';
  attachBtn.id = 'attach';
  attachBtn.className = 'secondary';
  attachBtn.title = '파일 첨부 (이미지 · PDF · MD) — 붙여넣기·끌어다 놓기도 가능';
  attachBtn.textContent = '📎';
  $('composer').querySelector('.row')?.insertBefore(attachBtn, $('hint'));
  attachBtn.addEventListener('click', () => vscode.postMessage({ type: 'pickFiles' }));

  const KIND = { image: '이미지', pdf: 'PDF', text: '문서' };
  function renderAttachments() {
    attBar.hidden = atts.size === 0;
    attBar.innerHTML = [...atts.values()].map((a) => {
      const state = a.status === 'uploading' ? '<span class="spin"></span> 분석 중…'
        : a.status === 'error' ? '⚠ 실패' : `${KIND[a.kind] || a.kind || ''} ✓`;
      return `<span class="att ${a.status}" title="${esc(a.detail || '')}">📎 ${esc(a.name)} <small>${state}</small>` +
        `<button type="button" class="link" data-att-remove="${esc(a.key)}" title="첨부 취소">✕</button></span>`;
    }).join('');
    const pending = [...atts.values()].some((a) => a.status === 'uploading');
    if (!busy) $('hint').textContent = pending ? '첨부 분석 중… 끝나면 보낼 수 있습니다' : '';
  }
  function renderAttachment(m) {
    atts.set(m.key, { ...(atts.get(m.key) || {}), ...m });
    renderAttachments();
  }
  attBar.addEventListener('click', (e) => {
    const t = /** @type {HTMLElement} */ (e.target);
    const key = t.getAttribute('data-att-remove');
    if (key) { atts.delete(key); renderAttachments(); }
  });

  let seq = 0;
  /** 브라우저 쪽에서 받은 파일(붙여넣기·끌어다 놓기) → base64 로 IDE 에 넘김 */
  function attachFile(file) {
    if (file.size > 25 * 1024 * 1024) {
      add(div('notice warn', `<p>${esc(file.name)}: 25MB 를 넘는 파일은 첨부할 수 없습니다.</p>`));
      return;
    }
    const key = `w${Date.now()}-${seq++}`;
    const name = file.name && file.name !== 'image.png' ? file.name : `붙여넣은-이미지-${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}.png`;
    renderAttachment({ key, name, status: 'uploading' });
    const reader = new FileReader();
    reader.onload = () => {
      const data = String(reader.result).replace(/^data:[^,]*,/, '');
      vscode.postMessage({ type: 'attachData', key, name, data });
    };
    reader.onerror = () => renderAttachment({ key, name, status: 'error', detail: '파일을 읽을 수 없습니다' });
    reader.readAsDataURL(file);
  }
  input.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); files.forEach(attachFile); }
  });
  document.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dragging'); });
  document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    document.body.classList.remove('dragging');
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length) files.forEach(attachFile);
    else {
      // VS Code 탐색기에서 끌어온 경우: 파일 경로(uri 목록)만 넘어온다 → IDE 가 직접 읽음
      const uris = (e.dataTransfer?.getData('text/uri-list') || e.dataTransfer?.getData('text/plain') || '')
        .split(/\r?\n/).map((x) => x.trim()).filter((x) => /^(file|vscode-[\w-]+):/.test(x) || x.startsWith('/'));
      if (uris.length) vscode.postMessage({ type: 'attachUris', uris });
    }
  });

  // ---- 입력 ---------------------------------------------------------------------
  function send() {
    const text = input.value.trim();
    if (busy) {
      if (!text) return;
      vscode.postMessage({ type: 'interject', text });
      input.value = '';
      autosize();
      return;
    }
    const ready = [...atts.values()].filter((a) => a.status === 'ready' && a.id);
    if (!text && !ready.length) return;
    if ([...atts.values()].some((a) => a.status === 'uploading')) {
      $('hint').textContent = '첨부 분석이 끝나면 보낼 수 있습니다';
      return;
    }
    // '보낼 때마다 다듬기': 처음 Enter 는 정리안을 보여 주고, 확인·수정 후 한 번 더 Enter 로 보낸다
    if (prefs.refine === 'always' && !refinedReady && text && !text.startsWith('/') && !workMode.value && text.length >= 6) { refine(); return; }
    refinedReady = false;
    vscode.postMessage({
      type: 'send',
      text: (text.startsWith('/') ? '' : workMode.value) + (text || '첨부한 파일을 분석해서 무엇을 만들 수 있는지 정리해 주세요.'),
      attachments: ready.map((a) => a.id),
    });
    atts.clear();
    renderAttachments();
    input.value = '';
    autosize();
  }

  function autosize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 240) + 'px';
  }

  $('composer').addEventListener('submit', (e) => { e.preventDefault(); send(); });
  input.addEventListener('keydown', (e) => {
    // 한글 IME 조합 중 Enter 는 글자 확정이므로 전송하지 않는다
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      send();
    }
  });
  input.addEventListener('input', autosize);
  stopBtn.addEventListener('click', () => vscode.postMessage({ type: 'stop' }));

  function welcome() {
    add(div('welcome', `<p><strong>Yang Coding</strong></p>
      <p>현재 워크스페이스에서 자연어로 코딩합니다. 처음 요청 시 레포가 자동으로 연결·벡터화됩니다.</p>
      <p class="li">• "회원가입 API 만들고 테스트 돌려줘"</p>
      <p class="li">• "앞으로 커밋 메시지는 한국어로 해줘" (선호 저장)</p>
      <p class="li">• 📎 화면 캡처·디자인 시안·PDF·MD 를 첨부하고 "이대로 만들어줘" (붙여넣기·끌어다 놓기 가능)</p>
      <p class="li">• <code>/help</code> 명령 보기</p>`));
  }
  welcome();
  input.focus();
})();
