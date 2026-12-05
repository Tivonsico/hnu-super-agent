// DSH_PET_PACKAGE points to the dsh-pet package directory.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const helper = path.join(process.env.DSH_PET_PACKAGE, 'runtime/electron-helper');
const {decideWindowIgnore} = require(path.join(helper, 'pointer-target.js'));

test('paging controls still receive a stationary click after the margin timeout', () => {
  class PetSprite {}
  vm.runInNewContext(readFileSync(path.join(helper, 'sprite/input.js'), 'utf8'), {PetSprite});
  const pet = Object.assign(new PetSprite(), {
    dragState: {active:false}, superdotStack: {hidden:false},
    balanceClickable:()=>false, workClickable:()=>false, whisperClickable:()=>false,
  });
  const bounds = {x:0,y:0,width:350,height:300};
  const margins = {l:55,t:140,r:55};
  const input = {dragging:false,rects:[{x:10,y:5,width:320,height:80}]};
  const ignores = (x,y) => decideWindowIgnore(bounds, {x,y}, true, pet.inputBusy(), 1200, input, margins);
  assert.equal(ignores(300,60), false);
  assert.equal(ignores(5,100), true);
  pet.superdotStack.hidden = true;
  assert.equal(ignores(300,60), true);
});

test('fast drag and rapid re-grab both keep the last position on release', () => {
  class PetSprite {}
  const debug = {};
  let now = 500;
  const shared = {
    DRAG_THRESHOLD: 4,
    SLINGSHOT_DOUBLE_MS: 300,
    trimTrail: (trail) => trail,
    estimateReleaseVelocity: () => ({vx: 900, vy: 0}),
    slingshotPower: () => 1,
    pullAngle: () => 0,
    slingshotVelocity: () => ({vx: -900, vy: 0}),
  };
  vm.runInNewContext(readFileSync(path.join(helper, 'sprite/input.js'), 'utf8'), {
    PetSprite, S: shared, VIEW: {w: 1000, h: 600},
    performance: {now: () => now}, toLocal: (value) => value,
    window: {__dshPetDebug: debug}, setTimeout: () => {}, console: {log: () => {}},
  });
  const noop = () => {};
  const pet = Object.assign(new PetSprite(), {
    pos: {x: 400, y: 150}, halfW: 50, halfH: 50,
    pet: {id: 'main'}, hit: {classList: {add: noop, remove: noop}, setPointerCapture: noop},
    animations: {drag: [], idle: []}, dragState: {}, lastPressAt: 0, physics: {},
    stopThrow: noop, stopMove: noop, stopDragFollow: noop, setTip: noop, syncInputBusy: noop,
    resumeWorkStatusAnim: () => false, position: noop,
    startDragFollow() { this.pos = this.dragTarget; },
    startThrow() { assert.fail('drag release started a throw'); },
  });
  for (const releaseX of [490, 580]) {
    pet.onPointerDown({button: 0, pointerId: 1, screenX: releaseX - 90, screenY: 150});
    now += 15;
    pet.onPointerMove({screenX: releaseX, screenY: 150});
    pet.onPointerUp({screenX: releaseX, screenY: 150});
    assert.equal(debug.lastDragRelease.x, releaseX);
    assert.equal(debug.lastDragRelease.y, 150);
    assert.equal(pet.customPos.rx, (releaseX + 50) / 1000);
    assert.equal(pet.dragState.active, false);
  }
});

test('work-order polling renders only changed visible state and stays quiet when folded', () => {
  class PetSprite {}
  vm.runInNewContext(readFileSync(path.join(helper, 'superdot.js'), 'utf8'), {PetSprite});
  let renders = 0;
  const pet = Object.assign(new PetSprite(), {
    superdotSpoken: new Set(),
    renderBubble() {},
    renderSuperdot() { renders += 1; },
  });
  const state = (text, pendingCount = 1) => ({
    ok: true, active: true, pendingCount, bubbles: [{id: 'task', kind: 'action', text}],
  });
  pet.applySuperdotSnapshot(state('第一条'));
  pet.applySuperdotSnapshot(state('第一条', 2));
  assert.equal(renders, 1);
  assert.equal(pet.superdotState.pendingCount, 2);
  pet.applySuperdotSnapshot(state('更新'));
  assert.equal(renders, 2);
  pet.superdotDock = 'right';
  pet.applySuperdotSnapshot(state('收起后的更新'));
  assert.equal(renders, 2);
  assert.equal(pet.superdotState.bubbles[0].text, '收起后的更新');
  pet.superdotDock = null;
  pet.applySuperdotSnapshot(state('收起后的更新'));
  assert.equal(renders, 3);
});

test('identical native window bounds and hit geometry are sent only once', () => {
  class PetSprite {}
  const reports = [];
  vm.runInNewContext(readFileSync(path.join(helper, 'sprite/window-fit.js'), 'utf8'), {
    PetSprite, VIEW: {x: 0, y: 0}, toScreen: (value) => value,
    window: {petBridge: {setBounds: (...bounds) => reports.push(bounds)}},
  });
  const pet = Object.assign(new PetSprite(), {pos: {x: 400, y: 150}, size: 100, bottomPad: 10});
  const fit = {x: 390, y: 130, width: 200, height: 200, offsetX: 10, offsetY: 20};
  pet.reportWindow(fit);
  pet.reportWindow({...fit});
  assert.equal(reports.length, 1);
  pet.reportWindow({...fit, offsetX: 12});
  assert.equal(reports.length, 2);
});

test('folding pauses both videos and unfolding refreshes the current card and resumes playback', () => {
  class PetSprite {}
  const muted = [];
  const document = {body: {classList: {toggle() {}}}};
  vm.runInNewContext(readFileSync(path.join(helper, 'superdot.js'), 'utf8'), {
    PetSprite, document, S: {setVoiceSuspended: (value) => muted.push(value)},
  });
  const calls = [];
  const noop = () => {};
  const pet = Object.assign(new PetSprite(), {
    nearestSuperdotEdge: () => ({side: 'right'}),
    front: 0,
    videoA: {src: 'idle.webm', pause: () => calls.push('pause front'), play: async () => calls.push('play front')},
    videoB: {pause: () => calls.push('pause back')},
    stopThrow: noop, stopMove: noop, closeMenu: noop, closeTodo: noop, setTip: noop,
    stopSquash: noop, syncInputBusy: noop, setInteractive: noop,
    renderBubble: noop, reportSuperdotDock: () => calls.push('dock'),
    renderSuperdot: () => calls.push('refresh'),
  });
  pet.toggleSuperdotDock();
  pet.toggleSuperdotDock();
  assert.deepEqual(calls, ['pause front', 'pause back', 'dock', 'refresh', 'play front']);
  assert.deepEqual(muted, [true, false]);
});

test('automatic idle waits five minutes by default and uses the saved interval', () => {
  class PetSprite {}
  const timers = new Map();
  let id = 0;
  const timeout = (fn, delay) => {
    timers.set(++id, {fn, delay});
    return id;
  };
  vm.runInNewContext(readFileSync(path.join(helper, 'superdot.js'), 'utf8'), {
    PetSprite, window: {setTimeout: timeout, clearTimeout: (id) => timers.delete(id)},
  });
  let played = 0;
  const pet = Object.assign(new PetSprite(), {
    superdotEdge: {}, superdotSpoken: new Set(), dragState: {active: false},
    renderBubble() {}, renderSuperdot() {}, playIdle() { played += 1; },
  });
  pet.scheduleSuperdotIdle();
  assert.equal(timers.get(id).delay, 300000);
  assert.equal(played, 0);
  pet.applySuperdotSnapshot({ok: true, active: false, bubbles: [], idleActionMinutes: 2});
  assert.equal(timers.size, 1);
  assert.equal(timers.get(id).delay, 120000);
  const {fn} = timers.get(id);
  timers.delete(id);
  fn();
  assert.equal(played, 1);
  assert.equal(timers.size, 0);
});

test('finishing an interactive animation schedules a wait instead of chaining into idle', () => {
  class PetSprite {}
  vm.runInNewContext(readFileSync(path.join(helper, 'sprite/playback.js'), 'utf8'), {PetSprite});
  let scheduled = 0;
  const pet = Object.assign(new PetSprite(), {
    superdotEdge: {}, animations: {turn: []}, dragState: {active: false},
    scheduleSuperdotIdle() { scheduled += 1; },
    playIdle() { assert.fail('animation chain continued'); },
  });
  pet.handleEnded();
  assert.equal(scheduled, 1);
});
