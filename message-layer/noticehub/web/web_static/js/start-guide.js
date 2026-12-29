function initOnboarding() {
  const modal = document.getElementById('onboarding');
  const node = (id) => document.getElementById(id);
  const accept = node('onboarding-accept');
  const close = node('onboarding-close');
  const framework = document.body.dataset.qqMode === 'framework';
  const guideKey = 'superdot:start-guide-dismissed';
  const channels = ['wechat', 'dingtalk', 'chaoxing'];
  const changes = Object.fromEntries(channels.map((key) => [key, {}]));
  const settingsFields = [...modal.querySelectorAll('[data-guide-setting]')];
  const toggles = [...modal.querySelectorAll('[data-guide-panel]')];
  const ruleFields = node('guide-rule-fields');
  const ruleNumbers = [...ruleFields.querySelectorAll('input[type=number]')];
  const qqGroups = node('guide-qq-list');
  let settings;
  let qqDraft;
  let ruleDraft;
  let qqDirty = false;
  let ruleDirty = false;
  let saved = false;
  let dismissed = false;
  let saving = false;
  let running = 0;
  let panelGeneration = 0;
  try { dismissed = sessionStorage.getItem(guideKey) === '1'; } catch (error) {}

  async function request(path, body, timeoutMs) {
    const options = body === undefined ? {cache: 'no-store'} : {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
    };
    const result = await setupApi(path, {...options, timeoutMs});
    if (result.ok === false) {
      const error = Error(result.error || result.next_step || '请求未完成，请重试。');
      error.category = result.category;
      error.restartAvailable = result.restart_available === true;
      throw error;
    }
    return result;
  }

  function note(id, message) {
    const element = node(id);
    element.textContent = message;
    element.hidden = !message;
  }

  function updateActions() {
    accept.disabled = saving || running > 0;
    close.disabled = saving || running > 0;
    accept.firstElementChild.textContent = saving ? '正在保存…' : '保存并继续';
  }

  async function runAction(button, noteId, busyText, action) {
    if (saving || button.disabled) return;
    button.disabled = true;
    running++;
    updateActions();
    note(noteId, busyText);
    try {
      await action();
    } catch (error) {
      note(noteId, error.message);
    } finally {
      button.disabled = false;
      running--;
      updateActions();
    }
  }

  function currentValue(input) {
    return input.type === 'checkbox' ? input.checked : input.value.trim();
  }

  function settingsKey(input) {
    return input.dataset.guideSetting;
  }

  function loadSettings() {
    if (!settings) settings = request('/api/settings').then((data) => {
      settingsFields.forEach((input) => {
        const key = settingsKey(input);
        if (input.type === 'checkbox') input.checked = !!data[key];
        if (key === 'wechat_dir') input.value = data[key] || '';
        input.disabled = false;
      });
      return data;
    }).catch((error) => {
      settings = null;
      throw error;
    });
    return settings;
  }

  settingsFields.forEach((input) => input.addEventListener('input', () => {
    const key = settingsKey(input);
    const draft = changes[key.split('_')[0]];
    const value = currentValue(input);
    if (typeof value === 'string' && !value && key !== 'wechat_dir') delete draft[key];
    else draft[key] = value;
  }));

  function selected(list) {
    return [...(list._guideSelection || [])];
  }

  function choices(list, rows, ids, emptyText) {
    const checked = new Set(ids);
    list._guideSelection = checked;
    list.replaceChildren();
    // 列表为空时「全选」没有可操作对象，一并藏起来，别让一个点了没反应的按钮悬在空列表上。
    const selectAll = list.id ? document.querySelector('[data-select-list="#' + list.id + '"]') : null;
    if (selectAll) selectAll.hidden = rows.length === 0;
    if (!rows.length) {
      const message = document.createElement('p');
      message.textContent = emptyText;
      list.append(message);
      return;
    }
    // 会话可能上万条：一次渲染 100 条，点「向下查看」再追加；勾选状态单独保存。
    const PAGE = 100;
    let shown = 0;
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'btn';
    more.addEventListener('click', renderBatch);
    function renderBatch() {
      rows.slice(shown, shown + PAGE).forEach(({id, name, private: direct}) => {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.value = id;
        input.dataset.direct = String(!!direct);
        input.checked = checked.has(id);
        input.addEventListener('change', () => {
          if (input.checked) checked.add(id);
          else checked.delete(id);
        });
        label.append(input, document.createTextNode(name));
        list.append(label);
      });
      shown = Math.min(shown + PAGE, rows.length);
      const left = rows.length - shown;
      more.hidden = left <= 0;
      more.textContent = '向下查看（还有 ' + left + ' 条）';
      if (left > 0) list.append(more);
    }
    renderBatch();
  }

  function withSavedChoices(rows, ids) {
    // 分批渲染下已勾的会话必须落在第一段：已保存但没读到的 ID 放最前，其余已勾的排在新读到的前面。
    const byId = new Map(rows.map((row) => [row.id, row]));
    const missing = [];
    ids.forEach((id) => {
      if (!byId.has(id)) missing.push({id, name: id});
    });
    const saved = new Set(ids);
    const rest = [...byId.values()].sort((a, b) => Number(saved.has(b.id)) - Number(saved.has(a.id)));
    return [...missing, ...rest];
  }

  async function saveChannel(channel, keys) {
    const draft = changes[channel];
    const payload = Object.fromEntries(Object.entries(draft).filter(([key]) => !keys || keys.includes(key)));
    if (!Object.keys(payload).length) return;
    const verifyChaoxing = 'chaoxing_cookie' in payload;
    const data = await request('/api/settings', verifyChaoxing
      ? {...payload, chaoxing_verify_cookie: true} : payload, verifyChaoxing ? 120000 : undefined);
    Object.keys(payload).forEach((key) => {
      if (draft[key] !== payload[key]) return;
      delete draft[key];
      if (key.endsWith('_key') || key.endsWith('_cookie')) {
        modal.querySelector('[data-guide-setting="' + key + '"]').value = '';
      }
    });
    Object.assign(await loadSettings(), data);
    return data;
  }

  const pickers = {
    wechat: {path: '/api/wechat/groups?setup=1', items: 'groups', prepare: ['wechat_dir', 'wechat_key'], empty: '未读取到会话。'},
    dingtalk: {path: '/api/dingtalk/groups', items: 'groups', empty: '未读取到群聊。'},
    chaoxing: {path: '/api/chaoxing/courses', items: 'courses', empty: '当前账号没有可订阅的课程。'},
  };

  async function loadPicker(channel, supplied) {
    const picker = pickers[channel];
    const data = await loadSettings();
    if (picker.prepare) await saveChannel(channel, picker.prepare);
    const result = supplied || await request(picker.path, undefined, channel === 'wechat' ? 600000 : 120000);
    const isWechat = channel === 'wechat';
    if (isWechat && !result.groups.length && result.error) {
      const error = Error(result.error);
      error.category = result.error_category;
      throw error;
    }
    const whitelist = channel + '_group_whitelist';
    const ids = (changes[channel][whitelist] || data[whitelist] || []).map(String);
    const rows = (result[picker.items] || []).map((row) => {
      const id = String(row.id ?? row.group_id ?? row.course_id ?? '');
      return {id, name: row.alias || row.name || row.group_name || row.course_name || id};
    }).filter((row) => row.id);
    choices(node('guide-' + channel + '-list'), withSavedChoices(rows, ids), ids, picker.empty);
    if (isWechat) {
      node('guide-wechat-switch').hidden = !rows.length;
      note('guide-wechat-status', rows.length ? '已连接' : '暂无会话');
      note('guide-wechat-note', rows.length ? (result.notice || '勾选要接入的会话。') : picker.empty);
    } else if (channel === 'chaoxing') {
      node('guide-chaoxing-switch').hidden = !rows.length && !data.chaoxing_enabled;
      node('guide-chaoxing-select-all').hidden = !rows.length;
      note('guide-chaoxing-status', '已连接');
      note('guide-chaoxing-note', '');
    } else {
      node('guide-dingtalk-switch').hidden = !rows.length && !data.dingtalk_enabled;
      note('guide-dingtalk-status', rows.length ? '已连接' : '暂无群聊');
      note('guide-dingtalk-note', result.error || '');
    }
  }

  channels.forEach((channel) => {
    const list = node('guide-' + channel + '-list');
    const button = node(channel === 'chaoxing' ? 'guide-chaoxing-detect' : 'guide-' + channel + '-load');
    if (channel === 'dingtalk') button.onclick = () => runAction(button, 'guide-dingtalk-note', '正在读取群聊…', () => loadPicker(channel));
    list.addEventListener('change', () => {
      const ids = selected(list);
      const draft = changes[channel];
      draft[channel + '_group_whitelist'] = ids;
      if (channel === 'wechat' && !wechatEnableEdited && ids.length) {
        node('guide-wechat-enabled').checked = true;
        draft.wechat_enabled = true;
      }
    });
  });

  let wechatEnableEdited = false;
  const wechatButton = node('guide-wechat-load');
  const wechatConnection = node('guide-wechat-connection');
  node('guide-wechat-enabled').addEventListener('change', () => { wechatEnableEdited = true; });
  wechatButton.onclick = () => runAction(wechatButton, 'guide-wechat-note', '正在读取微信会话。如系统请求授权，请在系统窗口确认。', async () => {
    try {
      await loadPicker('wechat');
      wechatButton.textContent = '重新连接微信';
    } catch (error) {
      const unsupported = error.category === 'unsupported_platform';
      const needsAdmin = error.category === 'needs_admin';
      const needsKey = ['missing_key', 'bad_manual_key', 'protected_process'].includes(error.category);
      note('guide-wechat-status', unsupported ? '暂不支持' : (needsAdmin ? '待授权' : (needsKey ? '待填密钥' : '待接入')));
      wechatConnection.hidden = unsupported;
      // 授权没走通（点了取消、超时）不用引导去填密钥：再点一次检测就会重新弹授权框。
      // 只有真的缺密钥，才展开「本机连接设置」并定位到密钥输入框。
      if (needsKey) {
        wechatConnection.open = true;
        requestAnimationFrame(() => {
          if (node('guide-wechat-panel').hidden) return;
          const scroller = modal.querySelector('.start-guide-scroll');
          const input = wechatConnection.querySelector('[data-guide-setting="wechat_key"]');
          const overflow = input.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom;
          if (overflow > 0) scroller.scrollTop += Math.ceil(overflow) + 8;
        });
      }
      wechatButton.hidden = unsupported;
      wechatButton.textContent = '重新连接微信';
      throw error;
    }
  });

  const chaoxingImport = node('guide-chaoxing-import');
  const chaoxingApply = node('guide-chaoxing-import-apply');

  function showChaoxingConnection(data) {
    const status = data.chaoxing_status || {};
    const hasCookie = !!(status.has_cookie || data.chaoxing_cookie?.has_cookie);
    const ready = hasCookie && status.validation === '有效' && !status.expired;
    note('guide-chaoxing-status', status.expired ? '登录已过期' : ready ? '已连接' : hasCookie ? '待验证' : '未连接');
    note('guide-chaoxing-note', status.expired ? '请点击「检测并连接学习通」。' : '');
  }

  const detectChaoxing = node('guide-chaoxing-detect');
  detectChaoxing.onclick = () => runAction(detectChaoxing, 'guide-chaoxing-note', '正在检测连接…', async () => {
    const current = await loadSettings();
    const data = await connectChaoxing((path, payload, timeoutMs) => setupApi(path, payload === undefined
      ? {timeoutMs, cache: 'no-store'} : {timeoutMs, method: 'POST',
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload)}),
      current.chaoxing_status?.official_login_supported, () => {
        note('guide-chaoxing-note', '请在 SuperDot 打开的学习通登录窗口中完成登录。');
      });
    if (data.authorized) {
      current.chaoxing_cookie = {has_cookie: true};
      current.chaoxing_status = data.status;
      current.chaoxing_enabled = true;
      if (!Object.hasOwn(changes.chaoxing, 'chaoxing_enabled')) node('guide-chaoxing-enabled').checked = true;
    }
    await loadPicker('chaoxing', {courses: data.courses});
    chaoxingImport.open = false;
  });
  chaoxingApply.onclick = () => runAction(chaoxingApply, 'guide-chaoxing-note', '正在验证…', async () => {
    if (!changes.chaoxing.chaoxing_cookie) throw Error('请填入已有的学习通登录凭证。');
    const existing = await loadSettings();
    const hadCookie = !!existing.chaoxing_cookie?.has_cookie;
    const input = chaoxingImport.querySelector('textarea');
    input.disabled = true;
    const result = await saveChannel('chaoxing', ['chaoxing_cookie']).finally(() => { input.disabled = false; });
    if (!hadCookie && result.course_items?.length && !Object.hasOwn(changes.chaoxing, 'chaoxing_enabled')) {
      node('guide-chaoxing-enabled').checked = true;
      changes.chaoxing.chaoxing_enabled = true;
    }
    await loadPicker('chaoxing', {courses: result.course_items || []});
    chaoxingImport.open = false;
  });

  async function readRule() {
    const data = await request('/api/settings/screening');
    ruleDraft = data.screening;
    const mode = ruleFields.elements.keyword_mode;
    const words = ruleFields.elements.keywords;
    mode.value = ruleDraft.mode || 'keywords';
    words.value = ruleDraft.keywords.join('，');
    mode.onchange = () => { words.closest('label').hidden = mode.value === 'no_keywords'; };
    mode.onchange();
    ruleNumbers.forEach(input => { input.value = ruleDraft.windows[input.name]; });
    ruleFields.disabled = false;
  }

  ruleFields.addEventListener('input', () => { ruleDirty = true; });
  qqGroups.addEventListener('change', () => {
    qqDirty = true;
  });

  async function readQQ() {
    const [persisted, subscription, data] = await Promise.all([
      request('/api/napcat/groups'),
      request('/api/settings/package-rule'),
      framework ? request('/api/qq/conversations') : {},
    ]);
    const groups = persisted.groups.map((row) => ({
      id: String(row.group_id), name: row.name || row.group_name || String(row.group_id),
      selected: !!row.selected,
    }));
    const byId = new Map((data.conversations || []).map((row) => [String(row.id), row]));
    groups.forEach((row) => byId.set(row.id, {...byId.get(row.id), ...row}));
    const retained = qqDirty ? (qqGroups._guideSelection || new Set()) : null;
    if (retained) (qqDraft || []).forEach(row => {
      if (!byId.has(row.id) && retained.has(row.id)) byId.set(row.id, row);
    });
    subscription.groups.forEach((row) => {
      if (!byId.has(row.id)) byId.set(row.id, {...row, selected: true});
    });
    const previousIds = new Set((qqDraft || []).map(row => row.id));
    qqDraft = [...byId.values()];
    const ids = qqDraft.filter((row) => retained && previousIds.has(row.id) ? retained.has(row.id) : row.selected).map((row) => row.id);
    choices(qqGroups, qqDraft, ids, '未读取到 QQ 会话。');
  }

  const qq = node('guide-qq');
  const qqConnect = node('guide-qq-connect');
  const qqLaunch = node('guide-qq-launch');
  const qrImage = node('guide-qq-qr');
  const accounts = node('guide-qq-accounts');
  node('guide-qq-manual').hidden = !framework;
  node('guide-qq-shell').hidden = framework;

  function showQQCode(status) {
    qrImage.hidden = !status.qr_stamp;
    if (status.qr_stamp) {
      const query = new URLSearchParams({token: setupToken, t: status.qr_stamp});
      qrImage.src = '/api/napcat/qrcode?' + query;
    }
  }

  function detectQQ(selection, button = qq) {
    return runAction(button, 'guide-qq-note', '正在检测本机 QQ…', async () => {
      try {
        let result;
        if (framework) {
          try {
            result = await request('/api/napcat/connect', selection || {}, 60000);
          } catch (error) {
            if (!selection && error.restartAvailable) {
              note('guide-qq-note', '正在自动启动带接入的桌面 QQ，请稍候…');
              const launched = await request('/api/napcat/framework/restart', {}, 120000);
              note('guide-qq-note', launched.message || '正在等待 QQ 登录并连接…');
              const deadline = Date.now() + 45000;
              let lastError = error;
              while (Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 2500));
                try {
                  result = await request('/api/napcat/connect', {}, 15000);
                  lastError = null;
                  break;
                } catch (pollError) {
                  lastError = pollError;
                }
              }
              if (lastError) throw lastError;
            } else {
              throw error;
            }
          }
        } else {
          result = await request('/api/napcat/status');
        }
        accounts.replaceChildren();
        if (result.accounts?.length) {
          note('guide-qq-note', '选择要连接的 QQ 账号。');
          result.accounts.forEach((account) => {
            const choice = document.createElement('button');
            choice.type = 'button';
            choice.className = 'btn';
            choice.textContent = account.nickname || account.user_id;
            choice.onclick = () => detectQQ({user_id: account.user_id}, choice);
            accounts.append(choice);
          });
          return;
        }
        if (!framework && !result.online) {
          showQQCode(result);
          throw Error('请登录桌面 QQ，或扫描二维码后重新检测。');
        }
        qrImage.hidden = true;
      } catch (error) {
        note('guide-qq-status', '当前离线');
        throw error;
      }
      node('guide-qq-token').value = '';
      note('guide-qq-status', '已连接');
      note('guide-qq-note', '正在读取 QQ 会话…');
      await readQQ();
      note('guide-qq-note', '');
    });
  }

  qq.onclick = () => detectQQ();
  qqConnect.onclick = () => {
    const input = node('guide-qq-port');
    if (!input.value || !input.reportValidity()) {
      note('guide-qq-note', '请输入 1 到 65535 之间的本机端口。');
      return;
    }
    detectQQ({port: Number(input.value), token: node('guide-qq-token').value}, qqConnect);
  };
  qqLaunch.onclick = () => runAction(qqLaunch, 'guide-qq-note', '正在启动 QQ 接入…', async () => {
    await request('/api/napcat/launch', {}, 120000);
    const status = await request('/api/napcat/status');
    showQQCode(status);
    note('guide-qq-note', '请在桌面 QQ 登录或扫码，然后重新检测。');
  });

  modal.addEventListener('click', (event) => {
    const button = event.target.closest('[data-guide-panel]');
    if (!button || saving) return;
    const section = button.dataset.guidePanel;
    const expands = button.getAttribute('aria-expanded') === 'false';
    const generation = ++panelGeneration;
    toggles.forEach((toggle) => {
      const open = toggle === button ? expands : section === 'rule' || toggle.dataset.guidePanel === 'rule'
        ? toggle.getAttribute('aria-expanded') === 'true' : false;
      toggle.setAttribute('aria-expanded', String(open));
      node(toggle.getAttribute('aria-controls')).hidden = !open;
    });
    if (!expands) return;
    if (channels.includes(section)) {
      loadSettings().then((data) => {
        if (section === 'chaoxing') showChaoxingConnection(data);
        if (section === 'dingtalk' && data.dingtalk_enabled) node('guide-dingtalk-switch').hidden = false;
      }).catch((error) => note('guide-' + section + '-status', error.message));
    }
    if (section === 'rule' && !ruleDraft) {
      runAction(button, 'guide-rule-status', '正在读取规则…', async () => {
        await readRule();
        note('guide-rule-status', '');
      });
    }
    requestAnimationFrame(() => {
      if (generation === panelGeneration) node(button.getAttribute('aria-controls')).scrollIntoView({block: 'nearest'});
    });
  });

  async function persistDismissal() {
    if (saved) return;
    await request('/api/onboarding/accept', {});
    saved = true;
  }

  function closeGuide() {
    dismissed = true;
    try { sessionStorage.setItem(guideKey, '1'); } catch (error) {}
    modal.close();
  }

  function dismissGuide() {
    if (saving || running) return;
    [node('guide-api-key'), node('guide-qq-token'), ...settingsFields].forEach((input) => {
      if (!input.hasAttribute('data-secret') && input.tagName !== 'TEXTAREA') return;
      input.value = '';
      if (input.dataset.guideSetting) delete changes[input.dataset.guideSetting.split('_')[0]][input.dataset.guideSetting];
    });
    closeGuide();
    persistDismissal().catch(() => {
      if (typeof showFeedback === 'function') showFeedback('新手指南已收起，关闭状态暂未同步。', 'error');
    });
  }

  async function saveQQ() {
    const ids = selected(qqGroups);
    const groups = qqDraft.filter((row) => !row.private && ids.includes(row.id));
    const payload = {groups: groups.map((row) => row.id)};
    if (framework) payload.private_ids = ids.filter((id) => id.startsWith('private:')).map((id) => id.slice(8));
    await request('/api/subscriptions', payload);
    qqDirty = false;
  }

  async function saveRule() {
    const latest = await request('/api/settings/screening');
    const keywords = [...new Set(ruleFields.elements.keywords.value.split(/[,，\n]+/).map(word => word.trim()).filter(Boolean))];
    const windows = Object.fromEntries(ruleNumbers.map(input => [input.name, Number(input.value)]));
    const rule = {...latest.screening, mode:ruleFields.elements.keyword_mode.value, keywords, windows};
    await request('/api/settings/screening', rule);
    ruleDraft = rule;
    ruleDirty = false;
  }

  accept.onclick = async () => {
    if (saving || running) return;
    const keyInput = node('guide-api-key');
    saving = true;
    updateActions();
    note('guide-save-status', '');
    const content = modal.querySelector('.start-guide-scroll');
    content.inert = true;
    let step = 'API Key';
    try {
      if (keyInput.value.trim()) {
        await request('/api/settings', {llm_provider: 'deepseek', llm_api_key: keyInput.value.trim(), llm_model: 'deepseek-flash'});
        keyInput.value = '';
        node('guide-model-status').hidden = false;
      }
      step = 'QQ 订阅';
      if (qqDirty) await saveQQ();
      for (const [channel, name] of [['wechat', '微信'], ['dingtalk', '钉钉'], ['chaoxing', '学习通']]) {
        step = name;
        await saveChannel(channel);
      }
      step = '消息筛选';
      if (ruleDirty) {
        const invalid = ruleNumbers.find((input) => !input.validity.valid);
        if (invalid) throw Error(invalid.parentElement.textContent.trim() + '需要填写 ' + invalid.min + '–' + invalid.max + ' 之间的整数。');
        await saveRule();
      }
      step = '指南完成状态';
      await persistDismissal();
      closeGuide();
      if (typeof checkSetup === 'function') checkSetup();
    } catch (error) {
      note('guide-save-status', step + '保存失败。' + error.message);
    } finally {
      content.inert = false;
      saving = false;
      updateActions();
    }
  };

  function openGuide() {
    if (modal.open) return;
    modal.showModal();
    request('/api/setup/status').then(({platforms = {}}) => {
      node('guide-model-status').hidden = !platforms.llm?.configured;
      ['qq', ...channels].forEach((channel) => {
        const state = platforms[channel];
        if (state) note('guide-' + channel + '-status', state.connection_label || (state.configured ? '已接入' : '未接入'));
      });
    }).catch(() => ['qq', ...channels].forEach(channel => note('guide-' + channel + '-status', '状态暂不可用')));
  }

  node('onboarding-open').onclick = openGuide;
  window.openSuperDotStartGuide = openGuide;
  close.onclick = dismissGuide;
  node('onboarding-preview').onclick = dismissGuide;
  modal.addEventListener('cancel', (event) => {
    event.preventDefault();
    dismissGuide();
  });
  const query = new URLSearchParams(location.search);
  if (query.get('guide') === '1') openGuide();
  if (query.get('nowiz') !== '1') {
    request('/api/onboarding').then((state) => {
      saved ||= !state.required;
      if (state.required && !dismissed) openGuide();
      if (state.required && dismissed) return persistDismissal();
    }).catch(() => {});
  }
}
