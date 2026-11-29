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
  var expectedMarkdown = null;
  var needsReload = false;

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
