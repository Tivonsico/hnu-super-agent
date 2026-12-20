# -*- coding: utf-8 -*-
"""设置页「记忆管理」与文件夹悬浮动效的前端行为与静态约束测试。"""
from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB_STATIC = ROOT / "noticehub" / "web" / "web_static"


NODE_HARNESS = r"""
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

class FakeClassList {
  constructor(el) {
    this.el = el;
    this.set = new Set();
  }
  add(...names) { names.forEach(n => { if (n) this.set.add(n); }); }
  remove(...names) { names.forEach(n => this.set.delete(n)); }
  toggle(name, force) {
    if (force === undefined) {
      if (this.set.has(name)) { this.set.delete(name); return false; }
      this.set.add(name); return true;
    }
    if (force) this.set.add(name);
    else this.set.delete(name);
    return Boolean(force);
  }
  contains(name) { return this.set.has(name); }
}

class FakeElement {
  constructor(tag, id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.children = [];
    this.parentElement = null;
    this.attributes = new Map();
    this.dataset = {};
    this.listeners = new Map();
    this.classList = new FakeClassList(this);
    this._textContent = '';
    this.value = '';
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.type = '';
    this.name = '';
    this.rows = 0;
    this.focused = false;
  }
  get className() { return [...this.classList.set].join(' '); }
  set className(val) {
    this.classList.set = new Set(String(val || '').split(/\s+/).filter(Boolean));
  }
  get childElementCount() { return this.children.length; }
  get textContent() {
    if (this.children.length) {
      return this._textContent + this.children.map(c => c.textContent).join('');
    }
    return this._textContent;
  }
  set textContent(val) {
    this._textContent = String(val ?? '');
    this.children = [];
  }
  get valueAsNumber() { return Number(this.value); }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
    if (k === 'id') this.id = String(v);
    if (k === 'name') this.name = String(v);
    if (k === 'type') this.type = String(v);
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      this.dataset[camel] = String(v);
    }
  }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  append(...nodes) {
    for (const node of nodes) {
      if (node instanceof FakeElement) {
        node.parentElement = this;
        this.children.push(node);
      }
    }
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(event) {
    event.target = event.target || this;
    const bubble = (node) => {
      if (!node) return;
      const list = node.listeners.get(event.type) || [];
      for (const fn of list) fn.call(node, event);
      if (event.bubbles !== false) bubble(node.parentElement);
    };
    bubble(this);
  }
  click() {
    if (this.disabled) return;
    if (typeof this.onclick === 'function') this.onclick({ preventDefault() {}, target: this });
    this.dispatchEvent({ type: 'click', preventDefault() {} });
  }
  submit() {
    if (typeof this.onsubmit === 'function') {
      return this.onsubmit({ preventDefault() {}, target: this });
    }
  }
  focus() { this.focused = true; }
  allDescendants() {
    const out = [];
    const walk = (n) => {
      for (const c of n.children) {
        out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  matches(selector) {
    if (selector === '.settings-card') return this.classList.contains('settings-card');
    if (selector === 'fieldset') return this.tagName === 'FIELDSET';
    if (selector === 'textarea') return this.tagName === 'TEXTAREA';
    if (selector === 'button[type=submit]') return this.tagName === 'BUTTON' && this.type === 'submit';
    if (selector === '[data-memory-threshold]') return 'memoryThreshold' in this.dataset;
    if (selector === '.memory-ability-count') return this.classList.contains('memory-ability-count');
    if (selector === '.memory-ability-body') return this.classList.contains('memory-ability-body');
    const abilityMatch = /^\[data-ability-id="(.+)"\]$/.exec(selector);
    if (abilityMatch) return this.dataset.abilityId === abilityMatch[1];
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (/^[a-z]+$/i.test(selector)) return this.tagName === selector.toUpperCase();
    return false;
  }
  querySelector(selector) {
    return this.allDescendants().find(n => n.matches(selector)) || null;
  }
  querySelectorAll(selector) {
    return this.allDescendants().filter(n => n.matches(selector));
  }
}

function makeFixture() {
  const byId = new Map();
  const make = (tag, id = '', cls = '') => {
    const el = new FakeElement(tag, id);
    if (cls) el.className = cls;
    if (id) byId.set(id, el);
    return el;
  };

  const panel = make('section', 'settings-memory');
  const card = make('details', '', 'settings-card');
  panel.append(card);

  const tabOverview = make('button', 'memory-tab-overview');
  tabOverview.setAttribute('aria-selected', 'true');
  const tabRules = make('button', 'memory-tab-rules');
  tabRules.setAttribute('aria-selected', 'false');
  const refreshButton = make('button', 'memory-refresh');
  const panelOverview = make('div', 'memory-panel-overview');
  const panelRules = make('div', 'memory-panel-rules');
  panelRules.hidden = true;
  const overviewStatus = make('p', 'memory-overview-status');

  const rawToggle = make('button', 'memory-raw-toggle');
  rawToggle.textContent = '编辑原文';
  const globalView = make('div', 'memory-global-view');
  const globalList = make('div', 'memory-global-list');
  const globalInactiveBox = make('details', 'memory-global-inactive');
  globalInactiveBox.hidden = true;
  const globalInactiveSummary = make('summary', 'memory-global-inactive-summary');
  const globalInactiveList = make('div', 'memory-global-inactive-list');
  globalInactiveBox.append(globalInactiveSummary, globalInactiveList);
  globalView.append(globalList, globalInactiveBox);

  const rawEditor = make('form', 'memory-raw-editor');
  rawEditor.hidden = true;
  const rawTextarea = make('textarea', 'memory-raw-textarea');
  const rawSave = make('button', 'memory-raw-save');
  rawSave.type = 'submit';
  const rawCancel = make('button', 'memory-raw-cancel');
  const rawReload = make('button', 'memory-raw-reload');
  rawReload.hidden = true;
  const rawStatus = make('p', 'memory-raw-status');
  rawEditor.append(rawTextarea, rawSave, rawCancel, rawReload, rawStatus);

  const abilitiesList = make('div', 'memory-abilities-list');
  panelOverview.append(overviewStatus, rawToggle, globalView, rawEditor, abilitiesList);

  const form = make('form', 'memory-settings-form');
  const fieldset = make('fieldset');
  fieldset.disabled = true;
  const delayInput = make('input'); delayInput.name = 'note_delay_minutes';
  const strategySelect = make('select'); strategySelect.name = 'review_strategy';
  const daysLabel = make('label'); daysLabel.dataset.memoryThreshold = 'time';
  const daysInput = make('input'); daysInput.name = 'review_days';
  daysLabel.append(daysInput);
  const countLabel = make('label'); countLabel.dataset.memoryThreshold = 'count';
  const countInput = make('input'); countInput.name = 'review_count';
  countLabel.append(countInput);
  fieldset.append(delayInput, strategySelect, daysLabel, countLabel);
  const policySave = make('button'); policySave.type = 'submit'; policySave.disabled = true;
  const policyRetry = make('button', 'memory-settings-retry'); policyRetry.hidden = true;
  const policyStatus = make('p', 'memory-settings-status');
  form.append(fieldset, policySave, policyRetry, policyStatus);
  const named = {
    note_delay_minutes: delayInput,
    review_strategy: strategySelect,
    review_days: daysInput,
    review_count: countInput,
  };
  form.elements = Object.assign({ namedItem: (k) => named[k] || null }, named);
  panelRules.append(form);

  card.append(tabOverview, tabRules, refreshButton, panelOverview, panelRules);

  return {
    byId, panel, card, tabOverview, tabRules, refreshButton, panelOverview, panelRules,
    overviewStatus, rawToggle, globalView, globalList, globalInactiveBox, globalInactiveSummary,
    globalInactiveList, rawEditor, rawTextarea, rawSave, rawCancel, rawReload, rawStatus,
    abilitiesList, form, policySave, policyRetry, policyStatus, daysLabel, countLabel, named
  };
}

async function flushMicrotasks() {
  for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
}

async function runTests() {
  const scriptPath = process.argv[1];
  const code = fs.readFileSync(scriptPath, 'utf8');

  const dom = makeFixture();
  const calls = [];
  const state = {
    markdown: [
      '<!-- memory-entry:tone -->',
      '- 回复尽量简明扼要',
      '<!-- /memory-entry:tone -->',
      '<!-- memory-entry:exam-exc exception={"applies_when":"期末复习","rule":"global:tone"} -->',
      '- 期末复习：展开写详细推导',
      '<!-- /memory-entry:exam-exc -->',
      '<!-- memory-entry:old-exc inactive -->',
      '<!-- /memory-entry:old-exc -->',
      '- 总结优先用表格呈现',
      '- [课堂汇报](abilities/slides.md) — 优先给三页结构化提纲',
      ''
    ].join('\n'),
    globalEntries: [
      {
        scope: 'global', entry_id: 'tone', text: '回复尽量简明扼要', active: true,
        corrected_by_user: true, note_ids: ['n1'],
        sources: [{ note_id: 'n1', kind: 'message', id: 'm1', text: '<script>alert(1)</script> 以后简短回复', occurred_at: '2026-12-10T09:30:00+08:00' }]
      },
      {
        scope: 'global', entry_id: 'exam-exc', text: '展开写详细推导', active: true,
        corrected_by_user: false, note_ids: ['n2'],
        exception: { applies_when: '期末复习', rule: { scope: 'global', entry_id: 'tone' } },
        sources: [{ note_id: 'n2', kind: 'operation', id: 'op2', text: '期末复习时写详细些', occurred_at: '2026-12-11T10:00:00+08:00' }]
      }
    ],
    globalInactive: [
      {
        scope: 'global', entry_id: 'old-exc', text: '周末用英文回复', active: false,
        corrected_by_user: true, note_ids: ['n0'],
        exception: { applies_when: '周末', rule: { scope: 'global', entry_id: 'tone' } },
        sources: []
      }
    ],
    abilities: [{ ability_id: 'slides', title: '课堂汇报' }],
    abilityEntries: {
      slides: [
        {
          scope: 'ability', ability_id: 'slides', ability_title: '课堂汇报', entry_id: 'outline',
          text: '优先给三页结构化提纲', active: true, corrected_by_user: true, note_ids: ['n3'],
          sources: [{ note_id: 'n3', kind: 'message', id: 'm3', text: 'PPT 先给三页提纲', occurred_at: '2026-12-12T08:00:00+08:00' }]
        },
        {
          scope: 'ability', ability_id: 'slides', ability_title: '课堂汇报', entry_id: 'defense',
          text: '答辩时只留关键词', active: false, corrected_by_user: true, note_ids: ['n4'],
          exception: { applies_when: '答辩', rule: { scope: 'ability', ability_id: 'slides', entry_id: 'outline' } },
          sources: []
        }
      ]
    },
    policy: { note_delay_minutes: 0, review_strategy: 'either', review_days: 7, review_count: 3, habits: 'keep-me' },
    failNextExceptionTransient: false,
    failNextRawWith: null,
    failNextAbilityEditWith: null,
  };

  async function api(path, options) {
    const method = (options && options.method) || 'GET';
    const body = options && options.body ? JSON.parse(options.body) : undefined;
    calls.push({ method, path, body });

    if (method === 'GET' && path === '/api/memory/settings') {
      return { code: 'OK', policy: { ...state.policy } };
    }
    if (method === 'POST' && path === '/api/memory/settings') {
      state.policy = { ...body };
      return { code: 'OK', policy: { ...state.policy } };
    }
    if (method === 'GET' && path === '/api/memory') {
      return {
        code: 'OK',
        markdown: state.markdown,
        exceptions: [...state.globalEntries.filter(e => e.exception), ...state.globalInactive]
      };
    }
    if (method === 'GET' && path === '/api/memory/entries') {
      return {
        code: 'OK',
        items: state.globalEntries.map(e => ({ ...e })),
        inactive_exceptions: state.globalInactive.map(e => ({ ...e }))
      };
    }
    if (method === 'POST' && path === '/api/memory') {
      if (Object.prototype.hasOwnProperty.call(body, 'action')) {
        assert.deepEqual(Object.keys(body).sort(), ['action', 'entry_id', 'expected_text', 'operation_id']);
        assert.match(body.operation_id, /^[A-Za-z0-9][A-Za-z0-9_-]*$/);
        if (state.failNextExceptionTransient) {
          state.failNextExceptionTransient = false;
          const err = new Error('暂时无法读写存储');
          err.code = 'STORE_UNAVAILABLE';
          throw err;
        }
        if (body.action === 'deactivate') {
          const idx = state.globalEntries.findIndex(e => e.entry_id === body.entry_id);
          const [moved] = state.globalEntries.splice(idx, 1);
          moved.active = false;
          state.globalInactive.push(moved);
          return { code: 'OK', entry: { ...moved } };
        }
        const idx = state.globalInactive.findIndex(e => e.entry_id === body.entry_id);
        const [moved] = state.globalInactive.splice(idx, 1);
        moved.active = true;
        state.globalEntries.push(moved);
        return { code: 'OK', entry: { ...moved } };
      }
      assert.deepEqual(Object.keys(body).sort(), ['expected_markdown', 'markdown']);
      if (state.failNextRawWith) {
        const code = state.failNextRawWith;
        state.failNextRawWith = null;
        const err = new Error(code);
        err.code = code;
        throw err;
      }
      state.markdown = body.markdown;
      return { code: 'OK', markdown: state.markdown };
    }
    if (method === 'GET' && path === '/api/memory/abilities') {
      return { code: 'OK', items: state.abilities.map(a => ({ ...a })) };
    }
    if (method === 'GET' && path === '/api/memory/abilities/slides') {
      return { code: 'OK', ability_id: 'slides', title: '课堂汇报', entries: state.abilityEntries.slides.map(e => ({ ...e })) };
    }
    if (method === 'POST' && path.startsWith('/api/memory/abilities/slides/entries/')) {
      const entryId = path.split('/').pop();
      const target = state.abilityEntries.slides.find(e => e.entry_id === entryId);
      if (Object.prototype.hasOwnProperty.call(body, 'action')) {
        assert.deepEqual(Object.keys(body).sort(), ['action', 'expected_text', 'operation_id']);
        assert.match(body.operation_id, /^[A-Za-z0-9][A-Za-z0-9_-]*$/);
        target.active = body.action === 'reactivate';
        return { code: 'OK', entry: { ...target } };
      }
      assert.deepEqual(Object.keys(body).sort(), ['expected_text', 'text']);
      if (state.failNextAbilityEditWith) {
        const code = state.failNextAbilityEditWith;
        state.failNextAbilityEditWith = null;
        const err = new Error(code);
        err.code = code;
        throw err;
      }
      target.text = body.text;
      return { code: 'OK', entry: { ...target } };
    }
    throw new Error('Unexpected API call: ' + method + ' ' + path);
  }

  let uuidSeq = 0;
  const sandbox = {
    document: {
      getElementById: (id) => dom.byId.get(id) || null,
      createElement: (tag) => new FakeElement(tag),
    },
    window: {
      crypto: { randomUUID: () => `00000000-0000-4000-8000-00000000000${++uuidSeq}` },
    },
    CSS: { escape: (s) => String(s) },
    Blob,
    api,
    console,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Map,
    Set,
    Promise,
    Error,
    Number,
    String,
    Boolean,
  };
  vm.runInNewContext(code, sandbox);

  // 1. Expanding .settings-card loads overview + policy, does NOT eagerly load ability detail
  dom.card.open = true;
  dom.card.dispatchEvent({ type: 'toggle' });
  await flushMicrotasks();

  assert.equal(dom.panelOverview.hidden, false);
  assert.equal(dom.panelRules.hidden, true);
  assert.equal(calls.some(c => c.path === '/api/memory/abilities/slides'), false, 'ability detail should lazy-load');

  // 2. Global memory renders managed + unmanaged equally without HTML comments, ability index lines, or "已手改" badges
  const globalCards = dom.globalList.children;
  assert.equal(globalCards.length, 3, '2 active managed + 1 unmanaged handwritten item');
  const combinedGlobalText = dom.globalList.textContent;
  assert.match(combinedGlobalText, /回复尽量简明扼要/);
  assert.match(combinedGlobalText, /展开写详细推导/);
  assert.match(combinedGlobalText, /总结优先用表格呈现/);
  assert.doesNotMatch(combinedGlobalText, /memory-entry:/);
  assert.doesNotMatch(combinedGlobalText, /abilities\/slides\.md/);
  assert.doesNotMatch(combinedGlobalText, /已手改|手写补充/);
  // Provenance renders safely via textContent
  const sources = globalCards[0].querySelector('.memory-sources');
  assert.ok(sources, 'sources disclosure rendered');
  assert.match(sources.textContent, /查看来源（1 条依据）/);
  assert.match(sources.textContent, /<script>alert\(1\)<\/script>/);

  // 3. Inactive global exception is collapsed in bottom section
  assert.equal(dom.globalInactiveBox.hidden, false);
  assert.equal(dom.globalInactiveBox.open, false);
  assert.equal(dom.globalInactiveSummary.textContent, '已停用的例外（1 条）');

  // 4. Global exception toggle: transient error retains operation_id for idempotent replay
  state.failNextExceptionTransient = true;
  const deactivateBtn = globalCards[1].querySelectorAll('button').find(b => b.textContent === '停用');
  deactivateBtn.click();
  await flushMicrotasks();
  const firstOp = calls.filter(c => c.method === 'POST' && c.path === '/api/memory').at(-1).body.operation_id;
  assert.equal(deactivateBtn.disabled, false);

  deactivateBtn.click();
  await flushMicrotasks();
  const replayOp = calls.filter(c => c.method === 'POST' && c.path === '/api/memory').at(-1).body.operation_id;
  assert.equal(replayOp, firstOp, 'transient failure must reuse same operation_id on retry');
  assert.equal(dom.globalInactiveSummary.textContent, '已停用的例外（2 条）');

  // 5. Raw editor draft preservation across tab switch, toggle back, CONFLICT, and size check
  dom.rawToggle.click();
  assert.equal(dom.rawEditor.hidden, false);
  assert.equal(dom.globalView.hidden, true);
  dom.rawTextarea.value = state.markdown + '\n- 新手写草稿';
  dom.rawTextarea.dispatchEvent({ type: 'input' });

  // Switch to rules tab and back — draft stays intact
  dom.tabRules.click();
  assert.equal(dom.panelRules.hidden, false);
  dom.tabOverview.click();
  assert.equal(dom.rawTextarea.value.includes('新手写草稿'), true);

  // Toggle back to list and return to raw editor — draft stays intact
  dom.rawToggle.click();
  dom.rawToggle.click();
  assert.equal(dom.rawTextarea.value.includes('新手写草稿'), true);

  // Save CONFLICT preserves draft and reveals reload button
  state.failNextRawWith = 'CONFLICT';
  await dom.rawEditor.submit();
  await flushMicrotasks();
  assert.equal(dom.rawEditor.hidden, false);
  assert.equal(dom.rawReload.hidden, false);
  assert.equal(dom.rawTextarea.value.includes('新手写草稿'), true);
  assert.match(dom.rawStatus.textContent, /草稿已保留/);

  // Oversized text blocked pre-flight without POST
  const postCountBefore = calls.length;
  dom.rawTextarea.value = 'a'.repeat(8 * 1024 * 1024);
  dom.rawTextarea.dispatchEvent({ type: 'input' });
  await dom.rawEditor.submit();
  assert.equal(calls.length, postCountBefore, 'oversized payload must be rejected before POST');
  assert.match(dom.rawStatus.textContent, /超过保存上限/);

  // Normal raw save succeeds and closes editor
  dom.rawTextarea.value = state.markdown + '\n- 永远用中文回复';
  dom.rawTextarea.dispatchEvent({ type: 'input' });
  await dom.rawEditor.submit();
  await flushMicrotasks();
  assert.equal(dom.rawEditor.hidden, true);
  assert.match(dom.globalList.textContent, /永远用中文回复/);

  // 6. Ability accordion lazy-loads on expand, edits active entry with strict 2-field payload, and disables edit on inactive exception
  const abilityCard = dom.abilitiesList.children[0];
  assert.equal(abilityCard.open, false);
  abilityCard.open = true;
  abilityCard.dispatchEvent({ type: 'toggle' });
  await flushMicrotasks();

  assert.equal(calls.some(c => c.path === '/api/memory/abilities/slides'), true);
  const abilityBody = abilityCard.querySelector('.memory-ability-body');
  const activeAbilityCard = abilityBody.children[0].children[0];
  const inactiveAbilityGroup = abilityBody.children[1];
  assert.equal(inactiveAbilityGroup.tagName, 'DETAILS');
  assert.equal(inactiveAbilityGroup.open, false);

  // Inactive ability exception has ONLY 恢复 button, NO 编辑 button
  const inactiveButtons = inactiveAbilityGroup.querySelectorAll('button').map(b => b.textContent);
  assert.deepEqual(inactiveButtons, ['恢复']);

  // Edit active ability entry: CONFLICT preserves draft, then valid save updates text
  const editBtn = activeAbilityCard.querySelectorAll('button').find(b => b.textContent === '编辑');
  editBtn.click();
  const inlineForm = activeAbilityCard.querySelector('.memory-inline-editor');
  const inlineTextarea = inlineForm.querySelector('textarea');
  inlineTextarea.value = '优先给三页结构化提纲并附结论';

  state.failNextAbilityEditWith = 'CONFLICT';
  await inlineForm.submit();
  await flushMicrotasks();
  assert.equal(inlineForm.hidden, false);
  assert.equal(inlineTextarea.value, '优先给三页结构化提纲并附结论');

  await inlineForm.submit();
  await flushMicrotasks();
  assert.match(abilityCard.textContent, /优先给三页结构化提纲并附结论/);

  // Reactivate inactive ability exception uses strict 3-field payload
  const reactivateAbilityBtn = abilityCard.querySelector('.memory-inactive-group').querySelectorAll('button')[0];
  reactivateAbilityBtn.click();
  await flushMicrotasks();
  const reactivateCall = calls.filter(c => c.method === 'POST' && c.path === '/api/memory/abilities/slides/entries/defense').at(-1);
  assert.deepEqual(Object.keys(reactivateCall.body).sort(), ['action', 'expected_text', 'operation_id']);
  assert.equal(reactivateCall.body.action, 'reactivate');

  // 7. Rules tab preserves habits and toggles thresholds, plus ArrowLeft/ArrowRight keyboard switching
  dom.tabOverview.dispatchEvent({ type: 'keydown', key: 'ArrowRight', preventDefault() {} });
  assert.equal(dom.panelRules.hidden, false);
  dom.named.review_strategy.value = 'count';
  dom.named.review_strategy.onchange();
  assert.equal(dom.daysLabel.hidden, true);
  assert.equal(dom.countLabel.hidden, false);
  dom.named.review_count.value = '5';
  await dom.form.submit();
  await flushMicrotasks();
  const savedRule = calls.filter(c => c.method === 'POST' && c.path === '/api/memory/settings').at(-1).body;
  assert.equal(savedRule.review_count, 5);
  assert.equal(savedRule.habits, 'keep-me');

  // 8. Refresh button while raw draft is dirty protects draft; explicit reload syncs latest
  dom.tabRules.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', preventDefault() {} });
  assert.equal(dom.panelOverview.hidden, false);
  dom.rawToggle.click();
  dom.rawTextarea.value = '未保存内容 <hnu-context>';
  dom.rawTextarea.dispatchEvent({ type: 'input' });
  state.failNextRawWith = 'INVALID_INPUT';
  await dom.rawEditor.submit();
  await flushMicrotasks();
  assert.equal(dom.rawTextarea.value, '未保存内容 <hnu-context>');
  assert.match(dom.rawStatus.textContent, /受限的系统控制标签/);

  dom.refreshButton.click();
  await flushMicrotasks();
  assert.equal(dom.rawTextarea.value, '未保存内容 <hnu-context>', 'refresh must not overwrite dirty raw draft');
  assert.equal(dom.rawReload.hidden, false);

  dom.rawReload.click();
  await flushMicrotasks();
  assert.equal(dom.rawTextarea.value, state.markdown, 'explicit reload replaces draft with latest markdown');
  dom.rawCancel.click();

  // 9. Empty global state renders empty guidance + quick write button
  state.markdown = '';
  state.globalEntries = [];
  state.globalInactive = [];
  dom.refreshButton.click();
  await flushMicrotasks();
  const writeFirstBtn = dom.globalList.querySelectorAll('button').find(b => b.textContent === '写下第一条记忆');
  assert.ok(writeFirstBtn, 'empty global state shows quick write button');
  writeFirstBtn.click();
  assert.equal(dom.rawEditor.hidden, false);

  console.log('ALL_MEMORY_UI_CHECKS_PASSED');
}

runTests().catch(err => {
  console.error(err);
  process.exit(1);
});
"""


class MemoryManagementUiTests(unittest.TestCase):
    def test_memory_settings_markup_and_folder_subtitle(self) -> None:
        html = (WEB_STATIC / "page.html").read_text(encoding="utf-8")
        self.assertIn('id="memory-tab-overview"', html)
        self.assertIn('id="memory-tab-rules"', html)
        self.assertIn('id="memory-raw-editor"', html)
        self.assertIn('id="memory-abilities-list"', html)
        self.assertIn("确认成果后多久提炼笔记（分钟）", html)
        self.assertIn("自动整理策略", html)

        magnet = (WEB_STATIC / "js" / "magnet-pages.js").read_text(encoding="utf-8")
        self.assertIn("memory: ['记忆管理','查看长期记忆与整理规则']", magnet)

    def test_settings_folder_hover_float_respects_collapsed_and_reduced_motion(self) -> None:
        css = (WEB_STATIC / "studio" / "studio.css").read_text(encoding="utf-8")
        collapsed_selector = (
            "html[data-studio=magnets]:not([data-motion=paused]) "
            "#tab-settings:not(.mag-searching)>.settings-group:has(.mag-folder-button):not(.mag-expanded)"
        )
        note_selector = "html[data-studio=magnets]:not([data-motion=paused]) .mag-note:not(.mag-expanded-ticket)"
        inbox_selector = (
            "html[data-studio=magnets]:not([data-motion=paused]) "
            "#tab-inbox .inbox-item:not(:has(.inbox-content[open]))"
        )
        self.assertIn(collapsed_selector + ":hover", css)
        self.assertIn(collapsed_selector + ":active", css)
        self.assertIn(note_selector + ":hover", css)
        self.assertIn(note_selector + ":active", css)
        self.assertIn(inbox_selector + ":hover", css)
        self.assertIn("transform: translateY(-4px);", css)
        self.assertIn("transform: translateY(-2.5px);", css)
        self.assertIn("@media (hover:hover) and (pointer:fine) and (prefers-reduced-motion:no-preference)", css)

    def test_memory_settings_client_interactions(self) -> None:
        node = shutil.which("node")
        if not node:
            self.skipTest("node 不在 PATH，跳过前端脚本交互测试")
        script = WEB_STATIC / "js" / "memory-settings.js"
        proc = subprocess.run(
            [node, "-e", NODE_HARNESS, str(script)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        self.assertEqual(
            proc.returncode,
            0,
            f"memory-settings.js 交互测试失败：\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}",
        )
        self.assertIn("ALL_MEMORY_UI_CHECKS_PASSED", proc.stdout)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
