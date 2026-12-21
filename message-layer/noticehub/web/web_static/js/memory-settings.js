(function () {
  'use strict';

  const panel = document.getElementById('settings-memory');
  const form = document.getElementById('memory-settings-form');
  if (!panel || !form) return;

  const fields = form.querySelector('fieldset');
  const policyStatus = document.getElementById('memory-settings-status');
  const policyRetry = document.getElementById('memory-settings-retry');
  const inputs = form.elements;
  const policySave = form.querySelector('button[type=submit]');

  const tabOverview = document.getElementById('memory-tab-overview');
  const tabRules = document.getElementById('memory-tab-rules');
  const panelOverview = document.getElementById('memory-panel-overview');
  const panelRules = document.getElementById('memory-panel-rules');
  const refreshButton = document.getElementById('memory-refresh');
  const overviewStatus = document.getElementById('memory-overview-status');

  const rawToggle = document.getElementById('memory-raw-toggle');
  const globalView = document.getElementById('memory-global-view');
  const globalList = document.getElementById('memory-global-list');
  const globalInactiveBox = document.getElementById('memory-global-inactive');
  const globalInactiveSummary = document.getElementById('memory-global-inactive-summary');
  const globalInactiveList = document.getElementById('memory-global-inactive-list');

  const rawEditor = document.getElementById('memory-raw-editor');
  const rawTextarea = document.getElementById('memory-raw-textarea');
  const rawSave = document.getElementById('memory-raw-save');
  const rawCancel = document.getElementById('memory-raw-cancel');
  const rawReload = document.getElementById('memory-raw-reload');
  const rawStatus = document.getElementById('memory-raw-status');
  const abilitiesList = document.getElementById('memory-abilities-list');

  const POLICY_PATH = '/api/memory/settings';
  const MEMORY_PATH = '/api/memory';
  const ENTRIES_PATH = '/api/memory/entries';
  const ABILITIES_PATH = '/api/memory/abilities';
  const MAX_MEMORY_TEXT_BYTES = 8 * 1024 * 1024 - 1024;

  let activeTab = 'overview';
  let initialized = false;
  let policyLoaded = false;
  let overviewLoaded = false;
  let savedPolicy = null;

  let globalMarkdown = '';
  let globalEntries = [];
  let globalInactiveExceptions = [];
  let rawEditing = false;
  let rawDirty = false;
  let rawSaving = false;

  let abilities = [];
  const abilityDetails = new Map();
  const openAbilities = new Set();
  const pendingOperations = new Map();

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function setStatus(node, text, isError) {
    if (!node) return;
    node.textContent = text || '';
    node.classList.toggle('is-error', Boolean(isError && text));
  }

  function jsonByteSize(text) {
    return new Blob([JSON.stringify(text)]).size;
  }

  function makeOperationId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return 'mem-' + window.crypto.randomUUID();
    }
    return 'mem-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function formatTimestamp(value) {
    if (typeof value !== 'string' || !value.trim()) return '';
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return '';
    const pad = function (n) { return String(n).padStart(2, '0'); };
    return parsed.getFullYear() + '-' + pad(parsed.getMonth() + 1) + '-' + pad(parsed.getDate()) +
      ' ' + pad(parsed.getHours()) + ':' + pad(parsed.getMinutes());
  }

  function parseUnmanagedMarkdownItems(markdown) {
    if (typeof markdown !== 'string' || !markdown.trim()) return [];
    const normalized = markdown.replace(/\r\n/g, '\n');
    let stripped = normalized.replace(
      /^<!-- memory-entry:([\w:-]+)(?: inactive| exception=[^\n]*)? -->\n[\s\S]*?^<!-- \/memory-entry:\1 -->(?=$|\n)/gm,
      ''
    );
    stripped = stripped.replace(
      /^[^\n]*\]\(abilities\/[A-Za-z0-9][A-Za-z0-9_-]*\.md\)[^\n]*$/gm,
      ''
    );
    const lines = stripped.split('\n');
    const items = [];
    let current = null;
    let currentIsBullet = false;

    function flush() {
      if (current !== null) {
        const trimmed = current.trim();
        if (trimmed) items.push(trimmed);
        current = null;
        currentIsBullet = false;
      }
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) {
        flush();
        continue;
      }
      const bulletMatch = /^\s*[-*+]\s+(.*)$/.exec(line);
      if (bulletMatch) {
        flush();
        current = bulletMatch[1];
        currentIsBullet = true;
        continue;
      }
      if (current !== null && currentIsBullet && /^\s{2,}/.test(line)) {
        current += '\n' + line.replace(/^\s{2}/, '');
        continue;
      }
      if (current !== null && !currentIsBullet) {
        current += '\n' + line;
      } else {
        flush();
        current = line;
        currentIsBullet = false;
      }
    }
    flush();
    return items;
  }

  function hasUnsavedRawDraft() {
    return rawDirty && rawTextarea.value !== globalMarkdown;
  }

  function setRawEditorOpen(open, resetDraft) {
    rawEditing = Boolean(open);
    globalView.hidden = rawEditing;
    rawEditor.hidden = !rawEditing;
    rawToggle.textContent = rawEditing ? '返回清单' : '编辑原文';
    if (resetDraft) {
      rawTextarea.value = globalMarkdown;
      rawDirty = false;
    }
    if (rawEditing) {
      rawReload.hidden = !hasUnsavedRawDraft();
      setStatus(rawStatus, '', false);
      rawTextarea.focus();
    } else {
      rawReload.hidden = true;
      setStatus(rawStatus, '', false);
    }
  }

  function switchTab(nextTab) {
    activeTab = nextTab === 'rules' ? 'rules' : 'overview';
    const isOverview = activeTab === 'overview';
    tabOverview.setAttribute('aria-selected', String(isOverview));
    tabRules.setAttribute('aria-selected', String(!isOverview));
    panelOverview.hidden = !isOverview;
    panelRules.hidden = isOverview;
    if (isOverview && !overviewLoaded) void loadOverview();
    if (!isOverview && !policyLoaded) void loadPolicy();
  }

  function showPolicy(policy) {
    savedPolicy = { ...policy };
    Object.keys(policy).forEach(function (key) {
      if (inputs.namedItem(key)) inputs.namedItem(key).value = policy[key];
    });
    updateThresholds();
  }

  function updateThresholds() {
    const strategy = inputs.review_strategy.value;
    panel.querySelectorAll('[data-memory-threshold]').forEach(function (label) {
      label.hidden = strategy !== 'either' && strategy !== label.dataset.memoryThreshold;
    });
  }

  async function loadPolicy() {
    fields.disabled = policySave.disabled = true;
    policyRetry.hidden = true;
    setStatus(policyStatus, '正在读取整理规则…', false);
    try {
      const result = await api(POLICY_PATH);
      if (result.code !== 'OK' || !result.policy) {
        throw new Error(result.error || result.code || '未收到整理规则');
      }
      showPolicy(result.policy);
      policyLoaded = true;
      fields.disabled = policySave.disabled = false;
      setStatus(policyStatus, '', false);
    } catch {
      setStatus(policyStatus, '暂时无法读取整理规则，请确认执行服务已启动。', true);
      policyRetry.hidden = false;
    }
  }

  function renderSources(sources) {
    if (!Array.isArray(sources) || !sources.length) return null;
    const details = el('details', 'memory-sources');
    const summary = el('summary', '', '查看来源（' + sources.length + ' 条依据）');
    const list = el('ul', 'memory-sources-list');
    sources.forEach(function (source) {
      const item = el('li');
      const kindLabel = source.kind === 'operation' ? '工作台补充或反馈' : '本人发言';
      const timeLabel = formatTimestamp(source.occurred_at);
      const meta = el('div', 'memory-source-meta', timeLabel ? kindLabel + ' · ' + timeLabel : kindLabel);
      const quote = el('p', 'memory-source-quote', typeof source.text === 'string' ? source.text : '');
      item.append(meta, quote);
      list.append(item);
    });
    details.append(summary, list);
    return details;
  }

  function exceptionErrorMessage(error) {
    const code = error && error.code;
    if (code === 'CONFLICT') return '这条记忆内容已变化，请点击「重新读取」核对后再试。';
    if (code === 'REF_NOT_FOUND') return '找不到这条记忆，请点击「重新读取」刷新列表。';
    if (code === 'MEMORY_TOO_LARGE') return '记忆正文超过保存上限，请精简后再试。';
    if (code === 'INVALID_INPUT') return '当前操作无效，请重新读取后再试。';
    return '操作失败：' + (error && error.message ? error.message : '请稍后重试。');
  }

  function isTransientError(error) {
    const code = error && error.code;
    return !code || code === 'STORE_UNAVAILABLE';
  }

  async function toggleExceptionState(scope, abilityId, entry, button, statusNode) {
    const action = entry.active ? 'deactivate' : 'reactivate';
    const key = [scope, abilityId || '', entry.entry_id, action, entry.text].join('\n');
    let opId = pendingOperations.get(key);
    if (!opId) {
      opId = makeOperationId();
      pendingOperations.set(key, opId);
    }
    const previousLabel = button.textContent;
    button.disabled = true;
    button.textContent = action === 'deactivate' ? '停用中…' : '恢复中…';
    setStatus(statusNode, '', false);

    try {
      let path;
      let payload;
      if (scope === 'global') {
        path = MEMORY_PATH;
        payload = {
          entry_id: entry.entry_id,
          action: action,
          operation_id: opId,
          expected_text: entry.text
        };
      } else {
        path = ABILITIES_PATH + '/' + encodeURIComponent(abilityId) + '/entries/' + encodeURIComponent(entry.entry_id);
        payload = {
          action: action,
          operation_id: opId,
          expected_text: entry.text
        };
      }
      const result = await api(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if ((result.code !== 'OK' && result.code !== 'REPLAYED') || !result.entry) {
        throw new Error(result.error || result.code || '状态更新失败');
      }
      pendingOperations.delete(key);
      if (scope === 'global') {
        await refreshGlobalData(false);
        if (hasUnsavedRawDraft()) {
          setStatus(rawStatus, '全局例外状态已更新；当前草稿尚未保存，如需同步最新原文请点击「读取最新原文」。', false);
          rawReload.hidden = false;
        } else {
          setStatus(overviewStatus, action === 'deactivate' ? '已停用该例外规则。' : '已恢复该例外规则。', false);
        }
      } else {
        updateAbilityEntryInCache(abilityId, result.entry);
        renderAbilityCardBody(abilityId);
        if (!hasUnsavedRawDraft()) {
          void syncGlobalBenchmarkQuietly();
        }
        setStatus(overviewStatus, action === 'deactivate' ? '已停用该例外规则。' : '已恢复该例外规则。', false);
      }
    } catch (error) {
      if (!isTransientError(error)) pendingOperations.delete(key);
      button.disabled = false;
      button.textContent = previousLabel;
      setStatus(statusNode, exceptionErrorMessage(error), true);
    }
  }

  function buildGlobalCard(entry, isManaged) {
    const isInactive = isManaged && !entry.active;
    const card = el('article', 'memory-entry-card' + (isInactive ? ' is-inactive' : ''));
    const main = el('div', 'memory-entry-main');
    const body = el('div', 'memory-entry-body');

    if (isManaged && (entry.exception || isInactive)) {
      const badges = el('div', 'memory-entry-badges');
      if (entry.exception && entry.exception.applies_when) {
        badges.append(el('span', 'memory-badge', '例外 · ' + entry.exception.applies_when));
      }
      if (isInactive) {
        badges.append(el('span', 'memory-badge is-muted', '已停用'));
      }
      body.append(badges);
    }

    body.append(el('p', 'memory-entry-text', isManaged ? entry.text : entry));
    main.append(body);

    const statusNode = el('p', 'memory-entry-status');
    statusNode.setAttribute('role', 'status');

    if (isManaged && entry.exception) {
      const actions = el('div', 'memory-entry-actions');
      const toggleBtn = el('button', 'btn', entry.active ? '停用' : '恢复');
      toggleBtn.type = 'button';
      toggleBtn.onclick = function () {
        void toggleExceptionState('global', '', entry, toggleBtn, statusNode);
      };
      actions.append(toggleBtn);
      main.append(actions);
    }

    card.append(main);
    if (isManaged && entry.exception) card.append(statusNode);

    if (isManaged) {
      const sourcesNode = renderSources(entry.sources);
      if (sourcesNode) card.append(sourcesNode);
    }
    return card;
  }

  function renderGlobalMemory() {
    globalList.textContent = '';
    globalInactiveList.textContent = '';

    const activeManaged = globalEntries.filter(function (entry) { return entry.active !== false; });
    const unmanagedItems = parseUnmanagedMarkdownItems(globalMarkdown);

    activeManaged.forEach(function (entry) {
      globalList.append(buildGlobalCard(entry, true));
    });
    unmanagedItems.forEach(function (text) {
      globalList.append(buildGlobalCard(text, false));
    });

    if (!activeManaged.length && !unmanagedItems.length) {
      const empty = el('div', 'memory-empty');
      if (globalInactiveExceptions.length) {
        empty.append(el('p', '', '当前没有生效的全局记忆，下方有已停用的例外规则可恢复。'));
      } else {
        empty.append(el('p', '', '还没有全局记忆。工单确认并完成自动整理后会出现在这里，你也可以直接写下常用偏好。'));
        const writeBtn = el('button', 'btn primary', '写下第一条记忆');
        writeBtn.type = 'button';
        writeBtn.onclick = function () { setRawEditorOpen(true, true); };
        empty.append(writeBtn);
      }
      globalList.append(empty);
    }

    if (globalInactiveExceptions.length) {
      globalInactiveBox.hidden = false;
      globalInactiveSummary.textContent = '已停用的例外（' + globalInactiveExceptions.length + ' 条）';
      globalInactiveExceptions.forEach(function (entry) {
        globalInactiveList.append(buildGlobalCard(entry, true));
      });
    } else {
      globalInactiveBox.hidden = true;
      globalInactiveBox.open = false;
    }
  }

  function abilityEditErrorMessage(error) {
    const code = error && error.code;
    if (code === 'CONFLICT') return '这条记忆已被更新或停用，请点击「重新读取」后再试（草稿已保留）。';
    if (code === 'INVALID_INPUT') return '内容为空或包含受限标记，请修改后再保存。';
    if (code === 'MEMORY_TOO_LARGE') return '正文超过保存上限，请精简后再保存。';
    if (code === 'REF_NOT_FOUND') return '找不到这条记忆，请点击「重新读取」刷新列表。';
    return '保存失败：' + (error && error.message ? error.message : '请稍后重试。');
  }

  function updateAbilityEntryInCache(abilityId, nextEntry) {
    const detail = abilityDetails.get(abilityId);
    if (!detail || !Array.isArray(detail.entries)) return;
    const index = detail.entries.findIndex(function (item) { return item.entry_id === nextEntry.entry_id; });
    if (index >= 0) detail.entries[index] = nextEntry;
    else detail.entries.push(nextEntry);
  }

  function buildAbilityEntryCard(abilityId, entry) {
    const isInactive = !entry.active;
    const card = el('article', 'memory-entry-card' + (isInactive ? ' is-inactive' : ''));
    const main = el('div', 'memory-entry-main');
    const body = el('div', 'memory-entry-body');

    if (entry.exception || isInactive) {
      const badges = el('div', 'memory-entry-badges');
      if (entry.exception && entry.exception.applies_when) {
        badges.append(el('span', 'memory-badge', '例外 · ' + entry.exception.applies_when));
      }
      if (isInactive) {
        badges.append(el('span', 'memory-badge is-muted', '已停用'));
      }
      body.append(badges);
    }

    const textNode = el('p', 'memory-entry-text', entry.text);
    body.append(textNode);
    main.append(body);

    const actions = el('div', 'memory-entry-actions');
    const statusNode = el('p', 'memory-entry-status');
    statusNode.setAttribute('role', 'status');

    let inlineForm = null;

    if (entry.active) {
      const editBtn = el('button', 'btn', '编辑');
      editBtn.type = 'button';
      editBtn.onclick = function () {
        if (inlineForm && !inlineForm.hidden) return;
        if (!inlineForm) {
          inlineForm = el('form', 'memory-inline-editor');
          const textarea = el('textarea');
          textarea.rows = 3;
          textarea.value = entry.text;
          textarea.setAttribute('aria-label', '修改能力记忆正文');

          const row = el('div', 'memory-setting-actions');
          const saveBtn = el('button', 'btn primary', '保存');
          saveBtn.type = 'submit';
          const cancelBtn = el('button', 'btn', '取消');
          cancelBtn.type = 'button';
          cancelBtn.onclick = function () {
            textarea.value = entry.text;
            inlineForm.hidden = true;
            textNode.hidden = false;
            editBtn.hidden = false;
            setStatus(statusNode, '', false);
          };

          inlineForm.onsubmit = async function (event) {
            event.preventDefault();
            const nextText = textarea.value;
            if (!nextText.trim()) {
              setStatus(statusNode, '内容不能为空，请填写后再保存。', true);
              return;
            }
            if (jsonByteSize(nextText) > MAX_MEMORY_TEXT_BYTES) {
              setStatus(statusNode, '正文超过保存上限，请精简后再保存。', true);
              return;
            }
            saveBtn.disabled = cancelBtn.disabled = textarea.disabled = true;
            setStatus(statusNode, '正在保存…', false);
            try {
              const path = ABILITIES_PATH + '/' + encodeURIComponent(abilityId) + '/entries/' + encodeURIComponent(entry.entry_id);
              const result = await api(path, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  expected_text: entry.text,
                  text: nextText
                })
              });
              if ((result.code !== 'OK' && result.code !== 'REPLAYED') || !result.entry) {
                throw new Error(result.error || result.code || '保存失败');
              }
              updateAbilityEntryInCache(abilityId, result.entry);
              renderAbilityCardBody(abilityId);
              if (!hasUnsavedRawDraft()) {
                void syncGlobalBenchmarkQuietly();
              }
              setStatus(overviewStatus, '专项能力记忆已保存。', false);
            } catch (error) {
              saveBtn.disabled = cancelBtn.disabled = textarea.disabled = false;
              setStatus(statusNode, abilityEditErrorMessage(error), true);
            }
          };

          row.append(saveBtn, cancelBtn);
          inlineForm.append(textarea, row);
          body.append(inlineForm);
        }
        inlineForm.hidden = false;
        textNode.hidden = true;
        editBtn.hidden = true;
        const input = inlineForm.querySelector('textarea');
        if (input) input.focus();
      };
      actions.append(editBtn);
    }

    if (entry.exception) {
      const toggleBtn = el('button', 'btn', entry.active ? '停用' : '恢复');
      toggleBtn.type = 'button';
      toggleBtn.onclick = function () {
        void toggleExceptionState('ability', abilityId, entry, toggleBtn, statusNode);
      };
      actions.append(toggleBtn);
    }

    if (actions.childElementCount) main.append(actions);
    card.append(main, statusNode);

    const sourcesNode = renderSources(entry.sources);
    if (sourcesNode) card.append(sourcesNode);
    return card;
  }

  function renderAbilityCardBody(abilityId) {
    const card = abilitiesList.querySelector('[data-ability-id="' + CSS.escape(abilityId) + '"]');
    if (!card) return;
    const countNode = card.querySelector('.memory-ability-count');
    const body = card.querySelector('.memory-ability-body');
    const detail = abilityDetails.get(abilityId);
    body.textContent = '';

    if (!detail || detail.state === 'loading') {
      if (countNode) countNode.textContent = '读取中…';
      body.append(el('p', 'connect-hint', '正在读取该能力的记忆条目…'));
      return;
    }

    if (detail.state === 'error') {
      if (countNode) countNode.textContent = '读取失败';
      const errWrap = el('div', 'memory-empty');
      errWrap.append(el('p', '', detail.error || '暂时无法读取该能力详情。'));
      const retryBtn = el('button', 'btn', '重试');
      retryBtn.type = 'button';
      retryBtn.onclick = function () { void loadAbilityDetail(abilityId, true); };
      errWrap.append(retryBtn);
      body.append(errWrap);
      return;
    }

    const entries = Array.isArray(detail.entries) ? detail.entries : [];
    const activeEntries = entries.filter(function (entry) { return entry.active; });
    const inactiveExceptions = entries.filter(function (entry) { return !entry.active && entry.exception; });

    if (countNode) {
      countNode.textContent = activeEntries.length + ' 条生效';
    }

    const activeList = el('div', 'memory-entry-list');
    if (activeEntries.length) {
      activeEntries.forEach(function (entry) {
        activeList.append(buildAbilityEntryCard(abilityId, entry));
      });
    } else {
      const empty = el('div', 'memory-empty');
      empty.append(el('p', '', inactiveExceptions.length ? '当前没有生效条目，下方有已停用的例外规则可恢复。' : '该能力下暂无生效记忆。'));
      activeList.append(empty);
    }
    body.append(activeList);

    if (inactiveExceptions.length) {
      const inactiveGroup = el('details', 'memory-inactive-group');
      inactiveGroup.append(el('summary', '', '已停用的例外（' + inactiveExceptions.length + ' 条）'));
      const inactiveList = el('div', 'memory-entry-list');
      inactiveExceptions.forEach(function (entry) {
        inactiveList.append(buildAbilityEntryCard(abilityId, entry));
      });
      inactiveGroup.append(inactiveList);
      body.append(inactiveGroup);
    }
  }

  async function loadAbilityDetail(abilityId, force) {
    const existing = abilityDetails.get(abilityId);
    if (!force && existing && (existing.state === 'loaded' || existing.state === 'loading')) return;
    abilityDetails.set(abilityId, { state: 'loading', entries: [] });
    renderAbilityCardBody(abilityId);
    try {
      const result = await api(ABILITIES_PATH + '/' + encodeURIComponent(abilityId));
      if (result.code !== 'OK' || !Array.isArray(result.entries)) {
        throw new Error(result.error || result.code || '未收到能力记忆条目');
      }
      abilityDetails.set(abilityId, {
        state: 'loaded',
        title: result.title || abilityId,
        entries: result.entries
      });
      renderAbilityCardBody(abilityId);
    } catch (error) {
      const message = error && error.code === 'REF_NOT_FOUND'
        ? '该专项能力已不存在，请点击「重新读取」刷新列表。'
        : '暂时无法读取该能力详情，请稍后重试。';
      abilityDetails.set(abilityId, { state: 'error', error: message, entries: [] });
      renderAbilityCardBody(abilityId);
    }
  }

  function renderAbilitiesList() {
    abilitiesList.textContent = '';
    if (!abilities.length) {
      const empty = el('div', 'memory-empty');
      empty.append(el('p', '', '还没有专项能力记忆。不同场景的规则会在后续整理中自动归类到这里。'));
      abilitiesList.append(empty);
      return;
    }

    abilities.forEach(function (ability) {
      const details = el('details', 'memory-ability-card');
      details.dataset.abilityId = ability.ability_id;
      const isOpen = openAbilities.has(ability.ability_id);
      details.open = isOpen;

      const summary = el('summary');
      const titleNode = el('span', 'memory-ability-title', ability.title || ability.ability_id);
      const cached = abilityDetails.get(ability.ability_id);
      let countLabel = '点击展开';
      if (cached && cached.state === 'loaded') {
        const activeCount = cached.entries.filter(function (entry) { return entry.active; }).length;
        countLabel = activeCount + ' 条生效';
      }
      const countNode = el('span', 'memory-ability-count', countLabel);
      summary.append(titleNode, countNode);

      const body = el('div', 'memory-ability-body');
      details.append(summary, body);
      details.addEventListener('toggle', function () {
        if (details.open) {
          openAbilities.add(ability.ability_id);
          void loadAbilityDetail(ability.ability_id, false);
        } else {
          openAbilities.delete(ability.ability_id);
        }
      });

      abilitiesList.append(details);
      if (isOpen) {
        if (cached && cached.state === 'loaded') renderAbilityCardBody(ability.ability_id);
        else void loadAbilityDetail(ability.ability_id, false);
      }
    });
  }

  async function syncGlobalBenchmarkQuietly() {
    try {
      const memoryRes = await api(MEMORY_PATH);
      if (memoryRes.code === 'OK' && typeof memoryRes.markdown === 'string' && !hasUnsavedRawDraft()) {
        globalMarkdown = memoryRes.markdown;
        if (rawEditing) rawTextarea.value = globalMarkdown;
      }
    } catch {
      // 忽略静默基准同步异常，避免打断当前已完成的操作提示。
    }
  }

  async function refreshGlobalData(forceRawSync) {
    const results = await Promise.all([api(MEMORY_PATH), api(ENTRIES_PATH)]);
    const memoryRes = results[0];
    const entriesRes = results[1];
    if (memoryRes.code !== 'OK' || typeof memoryRes.markdown !== 'string') {
      throw new Error(memoryRes.error || memoryRes.code || '未收到全局记忆内容');
    }
    if (entriesRes.code !== 'OK' || !Array.isArray(entriesRes.items)) {
      throw new Error(entriesRes.error || entriesRes.code || '未收到全局记忆条目');
    }

    globalMarkdown = memoryRes.markdown;
    globalEntries = entriesRes.items;
    globalInactiveExceptions = Array.isArray(entriesRes.inactive_exceptions)
      ? entriesRes.inactive_exceptions
      : (Array.isArray(memoryRes.exceptions) ? memoryRes.exceptions.filter(function (entry) { return !entry.active; }) : []);

    if (forceRawSync || !hasUnsavedRawDraft()) {
      rawTextarea.value = globalMarkdown;
      rawDirty = false;
      rawReload.hidden = true;
    }
    renderGlobalMemory();
  }

  async function loadOverview(options) {
    const forceRawSync = Boolean(options && options.forceRawSync);
    if (!forceRawSync && hasUnsavedRawDraft()) {
      setStatus(rawStatus, '原文有未保存改动，请先保存或取消；如需丢弃草稿请点击「读取最新原文」。', true);
      rawReload.hidden = false;
      return;
    }
    refreshButton.disabled = true;
    setStatus(overviewStatus, '正在读取记忆内容…', false);
    try {
      const results = await Promise.all([
        api(MEMORY_PATH),
        api(ENTRIES_PATH),
        api(ABILITIES_PATH)
      ]);
      const memoryRes = results[0];
      const entriesRes = results[1];
      const abilitiesRes = results[2];

      if (memoryRes.code !== 'OK' || typeof memoryRes.markdown !== 'string') {
        throw new Error(memoryRes.error || memoryRes.code || '未收到全局记忆内容');
      }
      if (entriesRes.code !== 'OK' || !Array.isArray(entriesRes.items)) {
        throw new Error(entriesRes.error || entriesRes.code || '未收到全局记忆条目');
      }
      if (abilitiesRes.code !== 'OK' || !Array.isArray(abilitiesRes.items)) {
        throw new Error(abilitiesRes.error || abilitiesRes.code || '未收到专项能力列表');
      }

      globalMarkdown = memoryRes.markdown;
      globalEntries = entriesRes.items;
      globalInactiveExceptions = Array.isArray(entriesRes.inactive_exceptions)
        ? entriesRes.inactive_exceptions
        : (Array.isArray(memoryRes.exceptions) ? memoryRes.exceptions.filter(function (entry) { return !entry.active; }) : []);

      if (forceRawSync || !hasUnsavedRawDraft()) {
        rawTextarea.value = globalMarkdown;
        rawDirty = false;
        rawReload.hidden = true;
      }

      abilities = abilitiesRes.items;
      const validIds = new Set(abilities.map(function (item) { return item.ability_id; }));
      Array.from(openAbilities).forEach(function (id) {
        if (!validIds.has(id)) openAbilities.delete(id);
      });
      Array.from(abilityDetails.keys()).forEach(function (id) {
        if (!validIds.has(id)) abilityDetails.delete(id);
      });

      renderGlobalMemory();
      renderAbilitiesList();

      const reloadOpen = Array.from(openAbilities).map(function (id) {
        return loadAbilityDetail(id, true);
      });
      await Promise.all(reloadOpen);

      overviewLoaded = true;
      setStatus(overviewStatus, '', false);
    } catch {
      setStatus(overviewStatus, '暂时无法读取记忆内容，请确认执行服务已启动后重试。', true);
    } finally {
      refreshButton.disabled = false;
    }
  }

  function rawSaveErrorMessage(error) {
    const code = error && error.code;
    if (code === 'CONFLICT') return '内容已在其他地方更新，请点击「读取最新原文」核对后再保存（你的草稿已保留）。';
    if (code === 'MEMORY_TOO_LARGE') return '记忆正文超过保存上限，请精简后再保存。';
    if (code === 'INVALID_INPUT') return '正文包含受限的系统控制标签，请移除后再保存。';
    return '保存失败：' + (error && error.message ? error.message : '服务暂不可用，请稍后重试。');
  }

  rawTextarea.addEventListener('input', function () {
    rawDirty = rawTextarea.value !== globalMarkdown;
  });

  rawToggle.onclick = function () {
    if (rawEditing) {
      setRawEditorOpen(false, false);
    } else {
      setRawEditorOpen(true, !hasUnsavedRawDraft());
    }
  };

  rawCancel.onclick = function () {
    setRawEditorOpen(false, true);
  };

  rawReload.onclick = function () {
    void loadOverview({ forceRawSync: true }).then(function () {
      if (rawEditing) {
        rawReload.hidden = true;
        setStatus(rawStatus, '已读取最新原文。', false);
      }
    });
  };

  rawEditor.onsubmit = async function (event) {
    event.preventDefault();
    if (rawSaving) return;
    const nextMarkdown = rawTextarea.value;
    if (jsonByteSize(nextMarkdown) > MAX_MEMORY_TEXT_BYTES) {
      setStatus(rawStatus, '记忆正文超过保存上限，请精简后再保存。', true);
      return;
    }
    rawSaving = true;
    rawSave.disabled = rawCancel.disabled = rawReload.disabled = rawTextarea.disabled = true;
    setStatus(rawStatus, '正在保存…', false);
    try {
      const result = await api(MEMORY_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expected_markdown: globalMarkdown,
          markdown: nextMarkdown
        })
      });
      if (result.code !== 'OK' && result.code !== 'REPLAYED') {
        throw new Error(result.error || result.code || '未收到保存结果');
      }
      globalMarkdown = typeof result.markdown === 'string' ? result.markdown : nextMarkdown;
      rawTextarea.value = globalMarkdown;
      setRawEditorOpen(false, true);
      await loadOverview({ forceRawSync: true });
      setStatus(overviewStatus, '全局记忆已保存。', false);
    } catch (error) {
      if (error && error.code === 'CONFLICT') rawReload.hidden = false;
      setStatus(rawStatus, rawSaveErrorMessage(error), true);
    } finally {
      rawSaving = false;
      rawSave.disabled = rawCancel.disabled = rawReload.disabled = rawTextarea.disabled = false;
    }
  };

  function handleTabKeydown(event) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next = activeTab === 'overview' ? 'rules' : 'overview';
    switchTab(next);
    (next === 'overview' ? tabOverview : tabRules).focus();
  }

  tabOverview.onclick = function () { switchTab('overview'); };
  tabRules.onclick = function () { switchTab('rules'); };
  tabOverview.addEventListener('keydown', handleTabKeydown);
  tabRules.addEventListener('keydown', handleTabKeydown);

  refreshButton.onclick = function () {
    // 三个记忆区现在同时展示，重新读取时一起同步全局记忆和整理规则。
    void loadOverview();
    void loadPolicy();
  };

  policyRetry.onclick = function () { void loadPolicy(); };
  inputs.review_strategy.onchange = updateThresholds;

  form.onsubmit = async function (event) {
    event.preventDefault();
    if (fields.disabled) return;
    const policy = {
      note_delay_minutes: inputs.note_delay_minutes.valueAsNumber,
      review_strategy: inputs.review_strategy.value,
      review_days: inputs.review_days.valueAsNumber,
      review_count: inputs.review_count.valueAsNumber,
      habits: savedPolicy?.habits || ''
    };
    fields.disabled = policySave.disabled = true;
    setStatus(policyStatus, '正在保存…', false);
    try {
      const result = await api(POLICY_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(policy)
      });
      if (result.code !== 'OK' || !result.policy) {
        throw new Error(result.error || result.code || '未收到保存结果');
      }
      showPolicy(result.policy);
      setStatus(policyStatus, '整理规则已保存。', false);
    } catch (error) {
      if (savedPolicy) showPolicy(savedPolicy);
      setStatus(policyStatus, '保存失败：' + error.message, true);
    } finally {
      fields.disabled = policySave.disabled = false;
    }
  };

  function loadInitialIfNeeded() {
    if (initialized) return;
    initialized = true;
    void loadOverview();
    void loadPolicy();
  }

  panel.addEventListener('toggle', function (event) {
    if (event.target === panel.querySelector('.settings-card') && event.target.open) {
      loadInitialIfNeeded();
    }
  }, true);

  const initialCard = panel.querySelector('.settings-card');
  if (initialCard && initialCard.open) {
    loadInitialIfNeeded();
  }
}());
