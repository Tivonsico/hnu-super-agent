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

  function entryNotes(entry) {
    var notes = node('ul', 'wb-records');
    entry.note_ids.forEach(function (id) {
      var item = node('li', '');
      entry.sources.filter(function (source) { return source.note_id === id; }).forEach(function (source) {
        item.append(quote(source));
      });
      item.append(workbench.noteEvidence(id, '查看笔记原文 ' + id));
      notes.append(item);
    });
    return notes;
  }

  function entryReference(ref) {
    return ref.scope === 'global' ? '全局 · ' + ref.entry_id : '能力 · ' + ref.ability_id + '/' + ref.entry_id;
  }

  function entryDetails(entry) {
    var body = node('div', 'wb-evidence-body');
    body.append(node('p', 'wb-meta', '条目 ID · ' + entryReference(entry)));
    if (entry.exception) {
      body.append(
        node('p', 'wb-meta', '状态 · ' + (entry.active ? '生效' : '已停用')),
        node('p', 'wb-meta wb-node-copy', '适用场景 · ' + entry.exception.applies_when),
        node('p', 'wb-meta', '覆盖规则 · ' + entryReference(entry.exception.rule))
      );
    }
    if (entry.note_ids.length) body.append(entryNotes(entry));
    return body;
  }

  function entryView(entry, ability) {
    var entryPanel = node('details', 'wb-evidence');
    var heading = node('summary', '');
    var text = node('span', 'wb-node-copy', entry.text);
    var maintenance = node('span', 'wb-meta wb-memory-maintenance', '人工维护');
    var details = entryDetails(entry);
    heading.append(text);
    if (entry.corrected_by_user) heading.append(maintenance);
    entryPanel.append(heading, details);
    if (ability) {
      entryPanel.append(entryEditor(ability, entry, function (updated) {
        var updatedDetails = entryDetails(updated);
        details.replaceWith(updatedDetails);
        details = updatedDetails;
        text.textContent = updated.text;
        if (updated.corrected_by_user) heading.append(maintenance);
        else maintenance.remove();
      }));
    }
    return entryPanel;
  }

  function abilityPath(ability) {
    return '/api/memory/abilities/' + encodeURIComponent(ability.ability_id);
  }

  function abilityEntries(ability, data) {
    if (!data || data.code !== 'OK' || data.ability_id !== ability.ability_id || !Array.isArray(data.entries)) {
      throw new Error('未收到对应的能力偏好。');
    }
    return data.entries;
  }

  function editButton(label, className) {
    var button = node('button', className, label);
    button.type = 'button';
    return button;
  }

  function entryEditor(ability, entry, updateView) {
    var container = node('div', 'wb-evidence-body');
    var edit = editButton('纠正结论', 'btn');
    var editor = node('form', 'wb-fields wb-memory-editor');
    var draftLabel = node('label', '', '结论正文');
    var draftText = node('textarea', '');
    draftText.rows = 3;
    draftLabel.append(draftText);
    var latestLabel = node('label', '', '已保存结论');
    var latestText = node('textarea', '');
    latestText.rows = 3;
    latestText.readOnly = true;
    latestLabel.append(latestText);
    var error = node('p', '');
    error.setAttribute('role', 'alert');
    var actions = node('div', 'wb-actions');
    var reload = editButton('读取最新结论', 'btn');
    var cancel = editButton('取消修改', 'btn');
    var save = node('button', 'btn primary', '保存结论');
    save.type = 'submit';
    actions.append(reload, cancel, save);
    editor.append(draftLabel, latestLabel, error, actions);
    editor.hidden = true;
    container.append(edit, editor);

    var path = abilityPath(ability);
    var entryPath = path + '/entries/' + encodeURIComponent(entry.entry_id);
    var needsReload = false;

    function setBusy(busy) {
      editor.setAttribute('aria-busy', String(busy));
      draftText.readOnly = busy;
      reload.hidden = !needsReload;
      reload.disabled = cancel.disabled = busy;
      save.disabled = busy || needsReload || !draftText.value.trim();
      updateDialogButtons();
    }

    function closeEditor() {
      editor.hidden = true;
      edit.hidden = false;
      edit.focus();
    }

    edit.onclick = function () {
      edit.hidden = true;
      editor.hidden = false;
      latestLabel.hidden = true;
      draftText.value = entry.text;
      error.textContent = '';
      needsReload = false;
      setBusy(false);
      draftText.focus();
    };
    cancel.onclick = closeEditor;
    draftText.oninput = function () { setBusy(false); };

    reload.onclick = function () {
      setBusy(true);
      error.textContent = '';
      api(path).then(function (data) {
        var updated = abilityEntries(ability, data).find(function (item) { return item.entry_id === entry.entry_id; });
        if (!updated) throw new Error('找不到这条能力结论。');
        updateView(updated);
        entry = updated;
        latestText.value = entry.text;
        latestLabel.hidden = false;
        needsReload = false;
      }).catch(function (failure) {
        error.textContent = failure.message;
      }).finally(function () { setBusy(false); });
    };

    editor.onsubmit = function (event) {
      event.preventDefault();
      if (save.disabled) return;
      var text = editedText(draftText.value, entry.text);
      error.textContent = '';
      setBusy(true);
      api(entryPath, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({expected_text: entry.text, text: text})
      }).then(function (data) {
        var updated = data && data.entry;
        if (!updated || !['OK', 'REPLAYED'].includes(data.code) || updated.ability_id !== ability.ability_id ||
            updated.entry_id !== entry.entry_id || updated.text !== text || updated.corrected_by_user !== true) {
          throw new Error('未收到结论保存回执，请重试。');
        }
        updateView(updated);
        entry = updated;
        closeEditor();
      }).catch(function (failure) {
        if (failure.code === 'CONFLICT') {
          needsReload = true;
          latestLabel.hidden = true;
          error.textContent = '结论已更新，草稿已保留。读取最新结论后合并修改。';
        } else {
          error.textContent = failure.message;
        }
      }).finally(function () { setBusy(false); });
    };
    return container;
  }

  function abilityView(ability) {
    return workbench.evidenceDisclosure(ability.title, abilityPath(ability), function (output, data) {
      abilityEntries(ability, data).forEach(function (entry) { output.append(entryView(entry, ability)); });
    });
  }

  preferences.addEventListener('toggle', function () {
    if (!preferences.open || readingPreferences || preferenceBody.querySelector('.wb-memory-editor:not([hidden])')) return;
    readingPreferences = true;
    preferenceBody.textContent = '正在读取偏好…';
    Promise.all([api('/api/memory/entries'), api('/api/memory/abilities')]).then(function (views) {
      var globalEntries = views[0];
      var abilities = views[1];
      if (views.some(function (view) { return !view || view.code !== 'OK' || !Array.isArray(view.items); })) {
        throw new Error('未收到偏好列表。');
      }
      preferenceBody.replaceChildren(node('h3', '', '全局偏好'));
      if (globalEntries.items.length) globalEntries.items.forEach(function (entry) { preferenceBody.append(entryView(entry)); });
      else preferenceBody.append(node('p', 'wb-meta', '暂无全局偏好。'));
      preferenceBody.append(node('h3', '', '能力偏好'));
      if (abilities.items.length) preferenceBody.append.apply(preferenceBody, abilities.items.map(abilityView));
      else preferenceBody.append(node('p', 'wb-meta', '暂无能力偏好。'));
    }).catch(function (error) {
      preferenceBody.textContent = error.message + ' 关闭后重新展开可重试。';
    }).finally(function () { readingPreferences = false; });
  });

  function updateDialogButtons() {
    var busy = dialog.getAttribute('aria-busy') === 'true' ||
      Boolean(preferenceBody.querySelector('.wb-memory-editor[aria-busy="true"]'));
    close.disabled = busy;
    save.disabled = busy || expectedMarkdown === null || needsReload;
  }

  function setBusy(busy) {
    dialog.setAttribute('aria-busy', String(busy));
    draft.disabled = expectedMarkdown === null;
    draft.readOnly = busy;
    reload.hidden = !needsReload;
    reload.disabled = busy;
    updateDialogButtons();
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
    preferenceBody.replaceChildren();
    dialog.showModal();
    readMemory();
  };
  reload.onclick = readMemory;
  close.onclick = function () { dialog.close(); };
  dialog.addEventListener('cancel', function (event) {
    if (close.disabled) event.preventDefault();
  });

  function editedText(value, original) {
    // textarea 会把换行统一为 LF，未编辑时沿用原文。
    return value === original.replace(/\r\n?/g, '\n') ? original : value;
  }

  form.onsubmit = function (event) {
    event.preventDefault();
    if (save.disabled) return;
    var markdown = editedText(draft.value, expectedMarkdown);
    errorLine.textContent = '';
    preferences.inert = true;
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
    }).finally(function () {
      preferences.inert = false;
      setBusy(false);
    });
  };
})();
