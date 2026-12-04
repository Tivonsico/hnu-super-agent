(function () {
  'use strict';
  const panel = document.getElementById('settings-memory');
  const form = document.getElementById('memory-settings-form');
  const fields = form.querySelector('fieldset');
  const status = document.getElementById('memory-settings-status');
  const retry = document.getElementById('memory-settings-retry');
  const inputs = form.elements;
  const disclosure = window.superdotWorkbench.evidenceDisclosure;
  const path = '/api/memory/settings';
  let loaded = false;

  function showPolicy(policy) {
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

  async function load() {
    fields.disabled = true;
    retry.hidden = true;
    status.textContent = '正在读取记忆设置…';
    try {
      const result = await api(path);
      if (result.code !== 'OK' || !result.policy) throw new Error();
      showPolicy(result.policy);
      loaded = true;
      fields.disabled = false;
      status.textContent = '';
    } catch {
      status.textContent = '暂时无法读取记忆设置。请确认执行服务已启动。';
      retry.hidden = false;
    }
  }

  panel.addEventListener('toggle', function (event) {
    if (event.target === panel.querySelector('.settings-card') && event.target.open && !loaded && retry.hidden) {
      void load();
    }
  }, true);
  retry.onclick = load;
  inputs.review_strategy.onchange = updateThresholds;

  form.onsubmit = async function (event) {
    event.preventDefault();
    if (fields.disabled) return;
    const policy = {
      note_delay_minutes: inputs.note_delay_minutes.valueAsNumber,
      review_strategy: inputs.review_strategy.value,
      review_days: inputs.review_days.valueAsNumber,
      review_count: inputs.review_count.valueAsNumber,
      habits: inputs.habits.value
    };
    fields.disabled = true;
    status.textContent = '正在保存…';
    try {
      const result = await api(path, {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(policy)
      });
      if (result.code !== 'OK' || !result.policy) throw new Error();
      showPolicy(result.policy);
      status.textContent = '记忆设置已保存。';
    } catch {
      status.textContent = '保存失败，当前填写内容已保留。';
    } finally {
      fields.disabled = false;
    }
  };

  document.getElementById('memory-habits-insert').onclick = function () {
    const answers = Array.from(panel.querySelectorAll('[data-habit]')).filter(input => input.value.trim());
    if (!answers.length) return;
    const added = answers.map(input => input.dataset.habit + '：' + input.value.trim()).join('\n');
    const combined = [inputs.habits.value.trim(), added].filter(Boolean).join('\n\n');
    if (combined.length > inputs.habits.maxLength) {
      status.textContent = '工作习惯最多可填写 4000 字，请缩短后再加入。';
      return;
    }
    inputs.habits.value = combined;
    answers.forEach(input => { input.value = ''; });
    inputs.habits.focus();
    status.textContent = '已加入正文。保存后，新工单将使用这些习惯。';
  };

  function renderEntries(output, entries) {
    if (!entries.length) {
      output.textContent = '暂无已整理条目。';
      return;
    }
    const list = document.createElement('ul');
    list.className = 'wb-records';
    entries.forEach(function (entry) {
      const item = document.createElement('li');
      const text = document.createElement('p');
      text.className = 'wb-node-copy';
      text.textContent = entry.text;
      item.append(text);
      (entry.note_ids || []).forEach(function (id, index) {
        item.append(window.superdotWorkbench.noteEvidence(id, '查看来源笔记 ' + (index + 1)));
      });
      list.append(item);
    });
    output.append(list);
  }

  const directory = disclosure('已整理的用户记忆', '/api/memory/abilities', function (output, data) {
    output.append(disclosure('全局偏好', '/api/memory/entries', function (body, view) {
      renderEntries(body, view.items || []);
    }));
    (data.items || []).forEach(function (ability) {
      output.append(disclosure(ability.title, '/api/memory/abilities/' + encodeURIComponent(ability.ability_id), function (body, view) {
        renderEntries(body, (view.entries || []).filter(entry => entry.active));
      }));
    });
    output.append(disclosure('用户记忆正文', '/api/memory', function (body, view) {
      const text = document.createElement('p');
      text.className = 'wb-node-copy';
      text.textContent = view.markdown || '暂无记忆正文。';
      body.append(text);
    }));
  });
  document.getElementById('memory-settings-directory').append(directory);
}());
