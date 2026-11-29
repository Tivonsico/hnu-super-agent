(function () {
  'use strict';
  var dialog = document.getElementById('wb-memory-dialog');
  var form = dialog.querySelector('form');
  var draft = document.getElementById('wb-memory-draft');
  var latest = document.getElementById('wb-memory-latest');
  var reload = form.querySelector('[data-reload]');
  var close = form.querySelector('[data-close]');
  var save = form.querySelector('[type="submit"]');
  var errorLine = form.querySelector('[role="alert"]');
  var preferences = document.getElementById('wb-memory-preferences');
  var preferenceBody = preferences.querySelector('.wb-evidence-body');
  var workbench = window.superdotWorkbench;
  var expectedMarkdown = null;
  var needsReload = false;
  var readingPreferences = false;

  function node(tag, className, text) {
    var element = document.createElement(tag);
    if (className) element.className = className;
    if (text) element.textContent = text;
    return element;
  }

  function quote(source) {
    var label = source.kind === 'operation' ? '工作台提交' : '消息';
    var metadata = node('p', 'wb-meta', [label, source.sender].filter(Boolean).join(' · '));
    if (source.occurred_at) {
      var stamp = node('time', '', source.occurred_at);
      stamp.dateTime = source.occurred_at;
      metadata.append(' · ', stamp);
    } else {
      metadata.append(' · 时间未记录');
    }
    var view = node('div', 'wb-memory-quote');
    view.append(metadata, node('blockquote', 'wb-node-copy', source.text));
    return view;
  }

  function entryView(entry) {
    if (!entry.note_ids.length) return node('p', 'wb-node-copy', entry.text);
    var entryPanel = node('details', 'wb-evidence');
    var notes = node('ul', 'wb-records');
    entry.note_ids.forEach(function (id) {
      var item = node('li', '');
      entry.sources.filter(function (source) { return source.note_id === id; }).forEach(function (source) {
        item.append(quote(source));
      });
      item.append(workbench.noteEvidence(id, '查看笔记原文 ' + id));
      notes.append(item);
    });
    entryPanel.append(node('summary', '', entry.text), notes);
    return entryPanel;
  }

  function abilityView(ability) {
    return workbench.evidenceDisclosure(ability.title, '/api/memory/abilities/' + encodeURIComponent(ability.ability_id),
      function (output, data) {
        if (data.ability_id !== ability.ability_id || !Array.isArray(data.entries)) {
          throw new Error('未收到对应的能力偏好。');
        }
        output.append.apply(output, data.entries.map(entryView));
      });
  }

  preferences.addEventListener('toggle', function () {
    if (!preferences.open || readingPreferences) return;
    readingPreferences = true;
    preferenceBody.textContent = '正在读取偏好…';
    Promise.all([api('/api/memory/entries'), api('/api/memory/abilities')]).then(function (views) {
      var globalEntries = views[0];
      var abilities = views[1];
      if (views.some(function (view) { return !view || view.code !== 'OK' || !Array.isArray(view.items); })) {
        throw new Error('未收到偏好列表。');
      }
      preferenceBody.replaceChildren(node('h3', '', '全局偏好'));
      if (globalEntries.items.length) preferenceBody.append.apply(preferenceBody, globalEntries.items.map(entryView));
      else preferenceBody.append(node('p', 'wb-meta', '暂无全局偏好。'));
      preferenceBody.append(node('h3', '', '能力偏好'));
      if (abilities.items.length) preferenceBody.append.apply(preferenceBody, abilities.items.map(abilityView));
      else preferenceBody.append(node('p', 'wb-meta', '暂无能力偏好。'));
    }).catch(function (error) {
      preferenceBody.textContent = error.message + ' 关闭后重新展开可重试。';
    }).finally(function () { readingPreferences = false; });
  });

  function setBusy(busy) {
    dialog.setAttribute('aria-busy', String(busy));
    draft.disabled = expectedMarkdown === null;
    draft.readOnly = busy;
    reload.hidden = !needsReload;
    reload.disabled = close.disabled = busy;
    save.disabled = busy || expectedMarkdown === null || needsReload;
  }

  function readMemory() {
    var hasDraft = expectedMarkdown !== null;
    errorLine.textContent = '';
    setBusy(true);
    api('/api/memory').then(function (data) {
      if (!data || data.code !== 'OK' || typeof data.markdown !== 'string') {
        throw new Error('没有读到记忆正文，请重试。');
      }
      expectedMarkdown = data.markdown;
      if (hasDraft) {
        latest.value = expectedMarkdown;
        latest.parentElement.hidden = false;
      } else {
        draft.value = expectedMarkdown;
      }
      needsReload = false;
    }).catch(function (error) {
      needsReload = true;
      errorLine.textContent = error.message;
    }).finally(function () {
      setBusy(false);
      if (!hasDraft && !needsReload) draft.focus();
    });
  }

  document.getElementById('wb-memory').onclick = function () {
    expectedMarkdown = null;
    needsReload = false;
    draft.value = latest.value = '';
    latest.parentElement.hidden = true;
    preferences.open = false;
    dialog.showModal();
    readMemory();
  };
  reload.onclick = readMemory;
  close.onclick = function () { dialog.close(); };
  dialog.addEventListener('cancel', function (event) {
    if (close.disabled) event.preventDefault();
  });

  form.onsubmit = function (event) {
    event.preventDefault();
    if (save.disabled) return;
    // textarea 会把换行统一为 LF，未编辑时沿用原文。
    var markdown = draft.value === expectedMarkdown.replace(/\r\n?/g, '\n') ? expectedMarkdown : draft.value;
    errorLine.textContent = '';
    setBusy(true);
    api('/api/memory', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({expected_markdown: expectedMarkdown, markdown: markdown})
    }).then(function (data) {
      if (!data || !['OK', 'REPLAYED'].includes(data.code) || data.markdown !== markdown) {
        throw new Error('未收到记忆保存回执，请重试。');
      }
      document.querySelector('#workbench .wb-status').textContent = '用户记忆已保存。';
      dialog.close();
    }).catch(function (error) {
      if (error.code === 'CONFLICT') {
        needsReload = true;
        latest.parentElement.hidden = true;
        errorLine.textContent = '记忆正文已更新，草稿已保留。读取最新正文后合并修改。';
      } else {
        errorLine.textContent = error.message;
      }
    }).finally(function () { setBusy(false); });
  };
})();
