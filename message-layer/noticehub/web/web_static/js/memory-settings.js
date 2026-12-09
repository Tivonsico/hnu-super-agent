(function () {
  'use strict';
  const panel = document.getElementById('settings-memory');
  const form = document.getElementById('memory-settings-form');
  const fields = form.querySelector('fieldset');
  const status = document.getElementById('memory-settings-status');
  const retry = document.getElementById('memory-settings-retry');
  const inputs = form.elements;
  const save = form.querySelector('button[type=submit]');
  const path = '/api/memory/settings';
  let loaded = false;
  let savedPolicy = null;

  function showPolicy(policy) {
    savedPolicy = {...policy};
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
    fields.disabled = save.disabled = true;
    retry.hidden = true;
    status.textContent = '正在读取记忆设置…';
    try {
      const result = await api(path);
      if (result.code !== 'OK' || !result.policy) throw new Error(result.error || result.code || '未收到整理规则');
      showPolicy(result.policy);
      loaded = true;
      fields.disabled = save.disabled = false;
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
      habits: savedPolicy?.habits || ''
    };
    fields.disabled = save.disabled = true;
    status.textContent = '正在保存…';
    try {
      const result = await api(path, {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(policy)
      });
      if (result.code !== 'OK' || !result.policy) throw new Error(result.error || result.code || '未收到保存结果');
      showPolicy(result.policy);
      status.textContent = '记忆设置已保存。';
    } catch (error) {
      if (savedPolicy) showPolicy(savedPolicy);
      status.textContent = '保存失败：' + error.message;
    } finally {
      fields.disabled = save.disabled = false;
    }
  };

}());
