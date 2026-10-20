// Synthetic binder tests with a minimal DOM; not browser layout or rendering tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import {bindCameraPicker} from './camera-picker.js';

class FakeEventTarget {
  listeners = new Map();
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
  }
  removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); }
  emit(type, event) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
  listenerCount(type) { return this.listeners.get(type)?.size ?? 0; }
}

class FakeElement extends FakeEventTarget {
  constructor(tagName, ownerDocument) {
    super();
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.parentElement = this.parentNode = null;
    this.id = this.textContent = this.value = '';
    this.disabled = this.hidden = this.open = false;
    this.scrollTop = 0;
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) {
    if (name === 'id') return this.id || null;
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      return Object.hasOwn(this.dataset, key) ? String(this.dataset[key]) : null;
    }
    return this.attributes.get(name) ?? null;
  }
  append(...elements) {
    for (const element of elements) {
      element.parentElement = element.parentNode = this;
      this.children.push(element);
    }
  }
  replaceChildren(...elements) {
    for (const child of this.children) child.parentElement = child.parentNode = null;
    this.children = [];
    this.append(...elements);
  }
  contains(element) {
    return this === element || this.children.some((child) => child.contains(element));
  }
  matches(selector) {
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    const match = /^([a-z]+)?(?:\[([\w-]+)(?:="([^"]*)")?\])?$/.exec(selector);
    assert.ok(match, `Unsupported fake-DOM selector: ${selector}`);
    if (match[1] && this.tagName !== match[1].toUpperCase()) return false;
    if (!match[2]) return true;
    const value = this.getAttribute(match[2]);
    return match[3] === undefined ? value !== null : value === match[3];
  }
  querySelectorAll(selector) {
    const selectors = selector.split(',').map((part) => part.trim());
    const found = [];
    const visit = (parent) => {
      for (const child of parent.children) {
        if (selectors.some((part) => child.matches(part))) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector) {
    for (let element = this; element; element = element.parentElement) {
      if (element.matches(selector)) return element;
    }
    return null;
  }
  focus() { this.ownerDocument.activeElement = this; }
}

function event(target, overrides = {}) {
  return {
    target, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    ...overrides,
  };
}

function bubble(target, type, overrides = {}) {
  const value = event(target, overrides);
  for (let element = target; element; element = element.parentElement) element.emit(type, value);
  return value;
}

function fixture(t, directionCounts = [4, 2, 0], cameraCount = 3) {
  const doc = {activeElement: null, createElement(tag) { return new FakeElement(tag, this); }};
  const make = (tag, id, parent) => {
    const element = doc.createElement(tag);
    element.id = id;
    parent?.append(element);
    return element;
  };
  const body = make('body', 'body');
  const root = make('aside', 'camera-picker', body);
  const elements = {};
  elements['camera-search-form'] = make('form', 'camera-search-form', root);
  elements['camera-results-disclosure'] = make('details', 'camera-results-disclosure', root);
  make('summary', '', elements['camera-results-disclosure']);
  for (const [tag, id] of [
    ['input', 'camera-search'], ['button', 'camera-search-submit'], ['button', 'camera-clear'], ['ul', 'camera-results'],
    ['p', 'camera-result-count'], ['p', 'camera-no-results'], ['div', 'camera-pagination'],
    ['span', 'camera-page'], ['button', 'camera-previous'], ['button', 'camera-next'],
    ['p', 'camera-outside-results'],
  ]) {
    const parent = ['camera-search', 'camera-search-submit', 'camera-clear'].includes(id)
      ? elements['camera-search-form']
      : ['camera-results', 'camera-pagination'].includes(id) ? elements['camera-results-disclosure']
      : ['camera-page', 'camera-previous', 'camera-next'].includes(id) ? elements['camera-pagination'] : root;
    elements[id] = make(tag, id, parent);
  }
  elements['camera-search'].disabled = true;
  elements['camera-search-submit'].disabled = true;
  const card = make('article', 'preview-card', body);
  const directionRoot = make('div', 'camera-directions', card);
  const collapse = make('button', 'collapse-preview', card);
  const vehicle = make('button', 'add-vehicle', body);
  const keyTarget = new FakeEventTarget();
  const cameras = [
    {id: 'site-alpha', label: '시험시 첫길 10'},
    {id: 'site-beta', label: '시험시 둘길 20'},
    {id: 'site-empty', label: '시험시 빈길 30'},
    ...Array.from({length: cameraCount - 3}, (_, i) => ({id: `site-extra-${i + 4}`, label: `시험시 추가길 ${i + 4}`})),
  ];
  const roadSites = new Map(cameras.map((camera, siteIndex) => [camera.id, {
    evidence: { mode: siteIndex === 0 ? 'GIS_POSITION_CARDINAL_FALLBACK' : 'GIS_POSITION_ROAD_DIRECTIONS' },
    directions: Array.from({length: directionCounts[siteIndex] ?? 2}, (_, i) => {
      const heading = 360 * i / (directionCounts[siteIndex] ?? 2);
      const name = ['북쪽', '동쪽', '남쪽', '서쪽'][Math.round(heading / 90) % 4];
      return {id: `${camera.id}:direction-${i + 1}`, label: `${name} · 합성 도로`, heading_deg: heading};
    }),
  }]));
  const selections = [];
  const picker = bindCameraPicker({root, directionRoot, cameras, roadSites, keyTarget,
    onSelect(selection, options) { selections.push({selection, ...options}); }});
  t.after(() => picker.dispose());
  return {
    doc, body, root, directionRoot, card, collapse, vehicle, keyTarget, elements, picker, selections, cameras, roadSites,
    siteButton(id) {
      return elements['camera-results'].querySelectorAll('button').find((button) => button.dataset.cameraId === id);
    },
    direction(index) { return directionRoot.querySelectorAll('button')[index]; },
    chosen() { return directionRoot.querySelector('[aria-pressed="true"]'); },
    search(query) {
      const input = elements['camera-search'];
      input.focus(); input.value = query; bubble(input, 'input');
    },
    submit(overrides) { return bubble(elements['camera-search-form'], 'submit', overrides); },
    key(code, target = doc.activeElement ?? body, overrides = {}) {
      const value = event(target, {code, shiftKey: true, ctrlKey: false, altKey: false, metaKey: false,
        repeat: false, isComposing: false, ...overrides});
      keyTarget.emit('keydown', value);
      return value;
    },
  };
}

test('separate preview container renders numbered compass buttons and handles nested clicks', (t) => {
  const f = fixture(t);
  assert.equal(f.root.contains(f.directionRoot), false);
  assert.equal(f.root.querySelector('#camera-selected'), null, 'removed selection block is not required');
  assert.equal(f.root.querySelector('#camera-directions'), null);
  assert.equal(f.elements['camera-search'].disabled, false);
  assert.equal(f.directionRoot.children.length, 0);
  assert.equal(f.siteButton('site-empty').disabled, true);
  assert.equal(f.siteButton('site-alpha').querySelector('strong').textContent, 'GCTV 1 · 4방향');
  bubble(f.siteButton('site-empty').querySelector('strong'), 'click');
  assert.equal(f.selections.length, 0);

  bubble(f.siteButton('site-alpha').querySelector('strong'), 'click');
  assert.equal(f.directionRoot.children.length, 4);
  assert.equal(f.direction(0).querySelector('strong').textContent, 'GCTV 1-1');
  assert.equal(f.direction(0).querySelector('small').textContent, '북쪽 · 0.0°');
  assert.equal(f.direction(3).getAttribute('aria-keyshortcuts'), 'Shift+4');
  assert.equal(f.direction(0).getAttribute('aria-label'), 'GCTV 1-1 · 북쪽 · 합성 도로 · 0.0°');
  assert.equal(f.doc.activeElement, f.chosen());
  assert.equal(f.selections.at(-1).focusSite, true);

  bubble(f.direction(1).querySelector('small'), 'click');
  assert.equal(f.selections.at(-1).selection.direction.id, 'site-alpha:direction-2');
  assert.equal(f.selections.at(-1).focusSite, false);
  assert.equal(f.chosen(), f.direction(1));
  assert.equal(f.doc.activeElement, f.chosen(), 'focus follows the recreated selected direction');
});

test('a unique search opens only its result and waits for an explicit click before navigation', (t) => {
  const f = fixture(t), disclosure = f.elements['camera-results-disclosure'];
  assert.equal(disclosure.open, false);
  f.search('GCTV 1');
  assert.equal(disclosure.open, true);
  assert.equal(f.elements['camera-results'].children.length, 1);
  assert.equal(f.selections.length, 0);
  assert.equal(f.submit().defaultPrevented, true);
  assert.equal(f.selections.length, 0, 'submit shows results before moving the camera');
  assert.equal(disclosure.open, true);
  bubble(f.siteButton('site-alpha'), 'click');
  assert.equal(f.selections.at(-1).selection.siteId, 'site-alpha');
  assert.equal(f.selections.at(-1).focusSite, true);
  assert.equal(disclosure.open, false);
  bubble(f.direction(3), 'click');
  f.search('GCTV 2-2'); f.submit(); bubble(f.siteButton('site-beta'), 'click');
  assert.equal(f.selections.at(-1).selection.directionIndex, 0, 'query does not change remembered direction');
  f.search('GCTV 1'); f.submit(); bubble(f.siteButton('site-alpha'), 'click');
  assert.equal(f.selections.at(-1).selection.directionIndex, 3);
});

test('ambiguous or empty submission opens the list without selecting and a chosen result closes it', (t) => {
  const f = fixture(t), disclosure = f.elements['camera-results-disclosure'];
  f.search('GCTV');
  f.submit();
  assert.equal(disclosure.open, true);
  assert.equal(f.selections.length, 0);
  assert.match(f.elements['camera-result-count'].textContent, /3곳.*목록/);
  assert.equal(f.doc.activeElement, f.elements['camera-search']);
  f.search('GCTV 1');
  assert.equal(disclosure.open, true, 'typing preserves the user-opened list');
  assert.equal(f.selections.length, 0);
  bubble(f.siteButton('site-alpha').querySelector('strong'), 'click');
  assert.equal(disclosure.open, false);
  assert.equal(f.doc.activeElement, f.chosen(), 'focus leaves the list before it closes');
  const chosen = f.selections.at(-1), count = f.selections.length;
  f.search('');
  f.submit();
  assert.equal(disclosure.open, true);
  assert.equal(f.selections.length, count);
  assert.deepEqual(f.selections.at(-1), chosen);
});

test('zero results and a directionless unique result explain the failure without replacing selection', (t) => {
  const f = fixture(t), disclosure = f.elements['camera-results-disclosure'];
  f.picker.selectSite('site-alpha');
  const chosen = f.selections.at(-1), count = f.selections.length;
  disclosure.open = true;
  f.search('없는 주소');
  f.submit();
  assert.equal(disclosure.open, false);
  assert.equal(f.elements['camera-no-results'].hidden, false);
  assert.match(f.elements['camera-result-count'].textContent, /0곳.*확인/);
  for (const id of ['camera-result-count', 'camera-no-results', 'camera-outside-results']) {
    assert.equal(disclosure.contains(f.elements[id]), false, `${id} must remain readable with a closed list`);
  }
  disclosure.open = true;
  f.search('GCTV 3');
  f.submit();
  assert.equal(disclosure.open, true, 'a failed selection does not pretend the result was chosen');
  assert.match(f.elements['camera-result-count'].textContent, /선택할 방향이 없습니다/);
  assert.equal(f.selections.length, count);
  assert.deepEqual(f.selections.at(-1), chosen);
});

test('IME confirmation Enter cannot submit, including the Safari keyCode 229 order', (t) => {
  const f = fixture(t), input = f.elements['camera-search'];
  f.search('GCTV 1');
  bubble(input, 'compositionstart');
  assert.equal(bubble(input, 'keydown', {key: 'Enter', isComposing: true}).defaultPrevented, true);
  assert.equal(f.submit().defaultPrevented, true);
  assert.equal(f.selections.length, 0);
  bubble(input, 'compositionend');
  assert.equal(bubble(input, 'keydown', {key: 'Enter', keyCode: 229}).defaultPrevented, true);
  assert.equal(f.submit({isComposing: true}).defaultPrevented, true);
  assert.equal(f.selections.length, 0);
  assert.equal(bubble(input, 'keydown', {key: 'Enter', keyCode: 13}).defaultPrevented, false);
  f.submit();
  assert.equal(f.selections.length, 0, 'a later confirmed search still waits for a result click');
  bubble(f.siteButton('site-alpha'), 'click');
  assert.equal(f.selections.length, 1);
});

test('submitting synchronizes the current input and clearing returns to a closed list', (t) => {
  const f = fixture(t), disclosure = f.elements['camera-results-disclosure'];
  f.elements['camera-search'].value = 'GCTV 2';
  f.submit();
  assert.equal(f.elements['camera-results'].children.length, 1);
  assert.ok(f.siteButton('site-beta'), 'submit reads the input even without an input event');
  assert.equal(f.selections.length, 0);
  const count = f.selections.length;
  disclosure.open = true;
  bubble(f.elements['camera-clear'], 'click');
  assert.equal(disclosure.open, false);
  assert.equal(f.elements['camera-search'].value, '');
  assert.equal(f.doc.activeElement, f.elements['camera-search']);
  assert.equal(f.selections.length, count);
  assert.equal(f.elements['camera-results'].children.length, 3);
});

test('six and twelve directions keep every branch selectable with only existing numeric shortcuts', (t) => {
  const f = fixture(t, [6, 12, 0]);
  for (const [siteId, number, count] of [['site-alpha', 1, 6], ['site-beta', 2, 12]]) {
    assert.equal(f.siteButton(siteId).querySelector('strong').textContent, `GCTV ${number} · ${count}방향`);
    f.picker.selectSite(siteId);
    assert.equal(f.directionRoot.children.length, count);
    for (let index = 0; index < count; index++) {
      const button = f.direction(index);
      assert.equal(button.querySelector('strong').textContent, `GCTV ${number}-${index + 1}`);
      assert.equal(button.disabled, false);
      assert.equal(button.getAttribute('aria-keyshortcuts'), index < 9 ? `Shift+${index + 1}` : null);
      assert.equal(button.title.includes('Shift+'), index < 9);
      bubble(button.querySelector('small'), 'click');
      assert.equal(f.selections.at(-1).selection.direction.id, `${siteId}:direction-${index + 1}`);
      assert.equal(f.chosen(), f.direction(index));
    }
    if (count === 6) {
      assert.equal(f.key('Digit6', f.body).defaultPrevented, true);
      assert.equal(f.selections.at(-1).selection.directionIndex, 5);
      assert.equal(f.key('Digit7', f.body).defaultPrevented, false);
      assert.equal(f.key('Digit9', f.body).defaultPrevented, false);
    }
  }

  assert.equal(f.direction(0).querySelector('small').textContent, '북쪽 · 0.0°');
  assert.equal(f.direction(1).querySelector('small').textContent, '북쪽 · 30.0°');
  assert.equal(f.key('Digit9', f.body).defaultPrevented, true);
  assert.equal(f.selections.at(-1).selection.directionIndex, 8);
  const chosen = f.chosen(), selections = f.selections.length;
  for (const code of ['Digit0', 'Digit10', 'Numpad0']) {
    assert.equal(f.key(code, f.body).defaultPrevented, false);
  }
  f.search('GCTV 1');
  assert.equal(f.key('Digit9').defaultPrevented, false, 'Shift+9 must not interrupt search typing');
  assert.equal(f.chosen(), chosen);
  assert.equal(f.selections.length, selections);
  assert.equal(f.directionRoot.children.length, 12);
  bubble(f.direction(11).querySelector('small'), 'click');
  assert.equal(f.selections.at(-1).selection.directionIndex, 11, 'directions beyond shortcuts remain clickable');
});

test('Shift uses the selected site and remains bound when the preview is hidden', (t) => {
  const f = fixture(t);
  assert.equal(f.key('Digit1', f.body).defaultPrevented, false, 'no site is selected yet');
  f.picker.selectSite('site-alpha');
  assert.equal(f.key('Digit4').defaultPrevented, true);
  assert.equal(f.selections.at(-1).selection.directionIndex, 3);
  assert.equal(f.selections.at(-1).focusSite, false);
  assert.equal(f.doc.activeElement, f.chosen());
  const count = f.selections.length;
  assert.equal(f.key('Digit1', f.body, {shiftKey: false}).defaultPrevented, false);
  assert.equal(f.selections.length, count);

  f.card.hidden = true;
  assert.equal(f.key('Digit2', f.body).defaultPrevented, true);
  assert.equal(f.selections.at(-1).selection.directionIndex, 1);
  f.picker.selectSite('site-beta');
  const afterSwitch = f.selections.length;
  assert.equal(f.key('Digit4', f.body).defaultPrevented, false, 'the new site has only two directions');
  assert.equal(f.selections.length, afterSwitch);
});

test('suspending registered-camera shortcuts keeps a user-installed CCTV active until shortcuts are enabled again', (t) => {
  const f = fixture(t);
  f.picker.selectSite('site-alpha');
  assert.equal(f.key('Digit4', f.body).defaultPrevented, true);
  const remembered = f.chosen(), selectedCount = f.selections.length;
  f.picker.setDirectionShortcutsEnabled(false);
  for (const code of ['Digit1', 'Digit2', 'Digit4', 'Numpad3']) {
    assert.equal(f.key(code, f.body).defaultPrevented, false);
  }
  assert.equal(f.selections.length, selectedCount, 'no callback may switch away from the installed CCTV');
  assert.equal(f.chosen(), remembered, 'registered direction memory stays intact while inactive');
  f.picker.setDirectionShortcutsEnabled(true);
  assert.equal(f.key('Digit2', f.body).defaultPrevented, true);
  assert.equal(f.selections.length, selectedCount + 1);
  assert.equal(f.selections.at(-1).selection.siteId, 'site-alpha');
  assert.equal(f.selections.at(-1).selection.directionIndex, 1);
});

test('typing a search preserves direction nodes and selection while blocking shortcuts in the input', (t) => {
  const f = fixture(t);
  f.picker.selectSite('site-alpha');
  bubble(f.direction(2), 'click');
  const buttons = [...f.directionRoot.children];
  const count = f.selections.length;
  f.elements['camera-results'].scrollTop = 75;
  f.search('GCTV 2');
  assert.deepEqual(f.directionRoot.children, buttons, 'filtering does not recreate direction buttons');
  assert.equal(f.doc.activeElement, f.elements['camera-search']);
  assert.equal(f.chosen(), buttons[2]);
  assert.equal(f.elements['camera-outside-results'].hidden, false);
  assert.equal(f.elements['camera-results'].scrollTop, 0);
  assert.equal(f.elements['camera-results'].querySelectorAll('button').length, 1);
  assert.equal(f.siteButton('site-beta').querySelector('strong').textContent, 'GCTV 2 · 2방향');
  assert.equal(f.key('Digit1').defaultPrevented, false);
  assert.equal(f.selections.length, count);
  assert.equal(f.chosen(), buttons[2]);

  f.search('없는 합성 주소');
  assert.equal(f.elements['camera-no-results'].hidden, false);
  assert.equal(f.direction(2), buttons[2]);
  bubble(f.elements['camera-clear'], 'click');
  assert.equal(f.elements['camera-search'].value, '');
  assert.equal(f.doc.activeElement, f.elements['camera-search']);
  assert.equal(f.elements['camera-outside-results'].hidden, true);
  assert.equal(f.siteButton('site-alpha').getAttribute('aria-pressed'), 'true');
  assert.equal(f.chosen(), buttons[2]);
  assert.equal(f.selections.length, count, 'search and clear are not selection callbacks');
});

test('site changes restore each direction remembered before filtering', (t) => {
  const f = fixture(t);
  f.picker.selectSite('site-alpha');
  bubble(f.direction(3), 'click');
  f.search('GCTV 2');
  bubble(f.siteButton('site-beta').querySelector('strong'), 'click');
  assert.equal(f.selections.at(-1).selection.directionIndex, 0);
  bubble(f.direction(1), 'click');
  f.search('GCTV 1');
  bubble(f.siteButton('site-alpha').querySelector('strong'), 'click');
  assert.equal(f.selections.at(-1).selection.directionIndex, 3);
  assert.equal(f.chosen().querySelector('strong').textContent, 'GCTV 1-4');
  assert.equal(f.picker.selectSite('site-beta'), true);
  assert.equal(f.selections.at(-1).selection.directionIndex, 1);
  assert.equal(f.chosen().querySelector('strong').textContent, 'GCTV 2-2');
  const count = f.selections.length;
  assert.equal(f.picker.selectSite('missing-site'), false);
  assert.equal(f.selections.length, count);
});

test('cleanup disables only picker and direction controls and removes only its listeners', (t) => {
  const f = fixture(t);
  f.picker.selectSite('site-alpha');
  let unrelatedKeys = 0, unrelatedInputs = 0, vehicleClicks = 0;
  f.keyTarget.addEventListener('keydown', () => { unrelatedKeys += 1; });
  f.elements['camera-search'].addEventListener('input', () => { unrelatedInputs += 1; });
  f.vehicle.addEventListener('click', () => { vehicleClicks += 1; });
  assert.equal(f.keyTarget.listenerCount('keydown'), 2);
  const count = f.selections.length;
  const firstResult = f.elements['camera-results'].children[0];
  f.picker.dispose();
  f.picker.dispose();
  assert.ok(f.root.querySelectorAll('input, button').every((element) => element.disabled));
  assert.ok(f.directionRoot.querySelectorAll('button').every((element) => element.disabled));
  assert.equal(f.collapse.disabled, false, 'unrelated controls in the preview card are untouched');
  assert.equal(f.vehicle.disabled, false, 'vehicle controls outside the picker remain usable');
  assert.equal(f.keyTarget.listenerCount('keydown'), 1);
  assert.equal(f.elements['camera-search'].listenerCount('input'), 1);
  for (const type of ['compositionstart', 'compositionend', 'keydown']) {
    assert.equal(f.elements['camera-search'].listenerCount(type), 0);
  }
  assert.equal(f.elements['camera-search-form'].listenerCount('submit'), 0);
  assert.equal(f.elements['camera-results'].listenerCount('click'), 0);
  assert.equal(f.directionRoot.listenerCount('click'), 0);

  assert.equal(f.key('Digit2', f.body).defaultPrevented, false);
  f.search('GCTV 2');
  f.submit();
  bubble(f.direction(1), 'click');
  bubble(f.vehicle, 'click');
  assert.equal(f.picker.selectSite('site-beta'), false);
  assert.equal(f.elements['camera-results'].children[0], firstResult, 'disposed input no longer renders');
  assert.equal(f.selections.length, count);
  assert.equal(unrelatedKeys, 1);
  assert.equal(unrelatedInputs, 1);
  assert.equal(vehicleClicks, 1);
});

const fault = (siteId, directionNumber, mode, reason = '합성 CCTV 장애 사유') => ({
  site_id: siteId, direction_id: `${siteId}:direction-${directionNumber}`,
  mode, warning: mode !== 'normal', is_mock: true, reason,
});
const setFault = (f, siteId, directionNumber, mode, reason) => {
  const status = fault(siteId, directionNumber, mode, reason);
  return f.picker.setDirectionWarning(siteId, status.direction_id, status);
};

test('one direction warning preserves selection, focus, scroll and disclosure without affecting sibling views', (t) => {
  const f = fixture(t);
  f.picker.selectSite('site-alpha');
  bubble(f.direction(2), 'click');
  f.direction(1).focus();
  f.elements['camera-results-disclosure'].open = true;
  f.elements['camera-results'].scrollTop = 91;
  const selections = f.selections.length;
  const reason = '<img src=x onerror="throw 1"> & 원문 사유';
  const input = fault('site-alpha', 3, 'camera_offline', reason);
  assert.equal(f.picker.setDirectionWarning('site-alpha', input.direction_id, input), true);
  input.reason = '외부 변경';
  assert.equal(f.selections.length, selections);
  assert.equal(f.chosen(), f.direction(2));
  assert.equal(f.doc.activeElement, f.direction(1), 'warning refresh preserves the focused direction');
  assert.equal(f.elements['camera-results-disclosure'].open, true);
  assert.equal(f.elements['camera-results'].scrollTop, 91);
  const site = f.siteButton('site-alpha');
  assert.match(site.querySelector('strong').textContent, /! 장애 1화면/);
  assert.equal(site.dataset.faultMode, 'camera_offline');
  assert.equal(site.dataset.faultCount, '1');
  assert.ok(site.title.includes(`GCTV 1-3 고장: ${reason}`));
  assert.equal(site.getAttribute('aria-label'), site.title);
  assert.equal(site.children.length, 2, 'reason strings do not become HTML');
  for (const [i, button] of f.directionRoot.children.entries()) {
    assert.equal(button.querySelector('strong').textContent, `GCTV 1-${i + 1}${i === 2 ? ' · ! 고장' : ''}`);
    assert.equal(button.dataset.faultMode, i === 2 ? 'camera_offline' : undefined);
    assert.equal(button.title.includes(reason), i === 2);
    assert.equal(button.getAttribute('aria-label').includes(reason), i === 2);
    assert.equal(button.children.length, 2);
  }
  f.search('GCTV 1');
  assert.ok(f.siteButton('site-alpha').title.includes(reason), 'warning owns a snapshot of its reason');
  assert.equal(f.selections.length, selections);
});

test('mixed faults on one site aggregate each view and recovery removes only the requested direction', (t) => {
  const f = fixture(t);
  f.picker.selectSite('site-alpha');
  setFault(f, 'site-alpha', 1, 'camera_offline', '북쪽 영상 없음');
  f.siteButton('site-alpha').focus();
  setFault(f, 'site-alpha', 3, 'lens_obscured', '남쪽 렌즈 오염');
  const site = f.siteButton('site-alpha');
  assert.equal(f.doc.activeElement, site, 'result-button focus survives its warning refresh');
  assert.equal(site.dataset.faultMode, 'mixed');
  assert.equal(site.dataset.faultCount, '2');
  assert.match(site.querySelector('strong').textContent, /! 장애 2화면/);
  assert.ok(site.title.includes('GCTV 1-1 고장: 북쪽 영상 없음'));
  assert.ok(site.title.includes('GCTV 1-3 오염: 남쪽 렌즈 오염'));
  assert.equal(f.direction(0).dataset.faultMode, 'camera_offline');
  assert.equal(f.direction(2).dataset.faultMode, 'lens_obscured');
  assert.equal(f.direction(1).dataset.faultMode, undefined);
  assert.equal(f.direction(3).dataset.faultMode, undefined);
  setFault(f, 'site-alpha', 1, 'normal');
  assert.equal(f.siteButton('site-alpha').dataset.faultCount, '1');
  assert.equal(f.siteButton('site-alpha').dataset.faultMode, 'lens_obscured');
  assert.equal(f.siteButton('site-alpha').title.includes('북쪽 영상 없음'), false);
  assert.ok(f.siteButton('site-alpha').title.includes('GCTV 1-3 오염'));
  assert.equal(f.direction(0).dataset.faultMode, undefined);
  assert.equal(f.direction(2).dataset.faultMode, 'lens_obscured');
});

test('direction warnings stay isolated by site across filtering and remembered direction switches', (t) => {
  const f = fixture(t);
  f.picker.selectSite('site-alpha');
  bubble(f.direction(3), 'click');
  setFault(f, 'site-alpha', 1, 'camera_offline');
  const originalDirections = [...f.directionRoot.children];
  f.search('GCTV 2');
  setFault(f, 'site-beta', 2, 'lens_obscured', '합성 렌즈 오염');
  assert.deepEqual(f.directionRoot.children, originalDirections, 'other-site warnings do not recreate directions');
  assert.match(f.siteButton('site-beta').querySelector('strong').textContent, /! 장애 1화면/);
  f.picker.selectSite('site-beta');
  assert.equal(f.direction(0).dataset.faultMode, undefined);
  assert.equal(f.direction(1).dataset.faultMode, 'lens_obscured');
  bubble(f.direction(1), 'click');
  const betaDirections = [...f.directionRoot.children];
  setFault(f, 'site-alpha', 1, 'normal');
  assert.deepEqual(f.directionRoot.children, betaDirections);
  f.search('');
  assert.equal(f.siteButton('site-alpha').dataset.faultMode, undefined);
  assert.equal(f.siteButton('site-beta').dataset.faultMode, 'lens_obscured');
  f.picker.selectSite('site-alpha');
  assert.equal(f.chosen(), f.direction(3));
  for (const button of f.directionRoot.children) assert.equal(button.dataset.faultMode, undefined);
  f.picker.selectSite('site-beta');
  assert.equal(f.chosen(), f.direction(1));
  assert.equal(f.chosen().dataset.faultMode, 'lens_obscured');
});

test('an off-page direction warning survives pagination and search without changing selection', (t) => {
  const f = fixture(t, [4, 2, 0], 25);
  f.picker.selectSite('site-alpha');
  const selected = f.chosen(), selections = f.selections.length;
  assert.equal(f.siteButton('site-extra-25'), undefined);
  setFault(f, 'site-extra-25', 2, 'camera_offline');
  assert.equal(f.chosen(), selected);
  bubble(f.elements['camera-next'], 'click');
  assert.equal(f.elements['camera-page'].textContent, '2 / 2페이지');
  assert.equal(f.siteButton('site-extra-25').dataset.faultCount, '1');
  assert.ok(f.siteButton('site-extra-25').title.includes('GCTV 25-2 고장'));
  f.search('GCTV 25');
  assert.equal(f.siteButton('site-extra-25').dataset.faultMode, 'camera_offline');
  bubble(f.elements['camera-clear'], 'click');
  bubble(f.elements['camera-next'], 'click');
  assert.equal(f.siteButton('site-extra-25').dataset.faultMode, 'camera_offline');
  assert.equal(f.chosen(), selected);
  assert.equal(f.selections.length, selections);
});

test('clearing the last warning restores original labels and keeps faulted views selectable', (t) => {
  const f = fixture(t);
  f.picker.selectSite('site-alpha');
  const expectedSite = f.siteButton('site-alpha').title;
  const original = f.directionRoot.children.map((button) => ({
    name: button.querySelector('strong').textContent, title: button.title, aria: button.getAttribute('aria-label'),
  }));
  setFault(f, 'site-alpha', 1, 'camera_offline');
  assert.equal(f.siteButton('site-alpha').disabled, false, 'warnings do not prevent inspecting the affected site');
  assert.equal(f.direction(0).disabled, false);
  bubble(f.direction(2), 'click');
  assert.equal(f.chosen(), f.direction(2));
  const selections = f.selections.length;
  assert.equal(setFault(f, 'site-alpha', 1, 'normal'), true);
  assert.equal(f.siteButton('site-alpha').title, expectedSite);
  assert.equal(f.siteButton('site-alpha').dataset.faultMode, undefined);
  assert.equal(f.siteButton('site-alpha').dataset.faultCount, undefined);
  assert.equal(f.siteButton('site-alpha').getAttribute('aria-label'), null);
  for (const [index, button] of f.directionRoot.children.entries()) {
    assert.equal(button.querySelector('strong').textContent, original[index].name);
    assert.equal(button.title, original[index].title);
    assert.equal(button.getAttribute('aria-label'), original[index].aria);
    assert.equal(button.dataset.faultMode, undefined);
  }
  assert.equal(f.chosen(), f.direction(2));
  assert.equal(f.selections.length, selections);
});

test('invalid states and mismatched IDs preserve warnings and unknown directions never create entries', (t) => {
  const f = fixture(t), siteId = 'site-alpha', directionId = 'site-alpha:direction-1';
  f.picker.selectSite(siteId);
  setFault(f, siteId, 1, 'lens_obscured');
  const directions = [...f.directionRoot.children], result = f.siteButton(siteId);
  const valid = fault(siteId, 1, 'camera_offline');
  for (const invalid of [null, {}, {...valid, mode: 'unknown'}, {...valid, is_mock: false},
    {...valid, warning: false}, {...valid, reason: null}, {...valid, site_id: 'site-beta'},
    {...valid, direction_id: 'site-alpha:direction-2'}, {...valid, direction_id: null}]) {
    assert.throws(() => f.picker.setDirectionWarning(siteId, directionId, invalid), TypeError);
  }
  for (const [site, direction] of [['missing-site', directionId], [siteId, 'missing-direction'],
    [siteId, 'site-beta:direction-1'], ['site-empty', 'site-empty:direction-1'], [siteId, null]]) {
    assert.equal(f.picker.setDirectionWarning(site, direction, valid), false);
  }
  assert.equal(f.siteButton(siteId), result);
  assert.deepEqual(f.directionRoot.children, directions);
  assert.equal(f.chosen().dataset.faultMode, 'lens_obscured');
});

test('direction warning updates after disposal leave DOM and selection untouched', (t) => {
  const f = fixture(t);
  f.picker.selectSite('site-alpha');
  setFault(f, 'site-alpha', 1, 'camera_offline');
  f.picker.dispose();
  const directions = [...f.directionRoot.children], result = f.siteButton('site-alpha'), selections = f.selections.length;
  assert.equal(setFault(f, 'site-alpha', 1, 'normal'), false);
  assert.equal(f.picker.setDirectionWarning('site-alpha', 'site-alpha:direction-1', null), false);
  assert.equal(f.siteButton('site-alpha'), result);
  assert.deepEqual(f.directionRoot.children, directions);
  assert.equal(f.chosen().disabled, true);
  assert.equal(f.chosen().dataset.faultMode, 'camera_offline');
  assert.equal(f.selections.length, selections);
});


test('addresses remain visible but never become integrated search keywords', (t) => {
  const f = fixture(t);
  assert.equal(f.siteButton('site-alpha').querySelector('small').textContent, '시험시 첫길 10');
  for (const query of ['첫길', '시험시', '10']) {
    f.search(query); f.submit();
    assert.equal(f.elements['camera-results'].children.length, 0);
    assert.equal(f.selections.length, 0);
  }
  f.search('1');
  assert.equal(f.elements['camera-results'].children.length, 1);
  assert.equal(f.siteButton('site-alpha').querySelector('small').textContent, '시험시 첫길 10');
});

test('dynamic installed results synchronize selection, removal and warnings without navigation callbacks', (t) => {
  const f = fixture(t);
  f.picker.selectSite('site-alpha');
  bubble(f.direction(3), 'click');
  const calls = f.selections.length;
  const camera = {id: 'virtual-105', display_number: 1, gctv_number: 105,
    position_status: 'USER_PLACED_VIRTUAL', label: '가상 CCTV 1'};
  f.roadSites.set(camera.id, {directions: [{id: 'virtual-105:direction-1', label: '사용자 지정', heading_deg: 30}]});
  f.picker.setCameras([...f.cameras, camera]);
  f.search('1');
  assert.equal(f.elements['camera-results'].children.length, 2);
  assert.equal(f.siteButton(camera.id).querySelector('strong').textContent, '가상 CCTV 1 · 1방향');
  assert.equal(f.siteButton('site-alpha').querySelector('small').textContent, '시험시 첫길 10');
  f.submit(); assert.equal(f.selections.length, calls);
  assert.equal(f.picker.syncSelection(camera.id), true);
  assert.equal(f.siteButton(camera.id).getAttribute('aria-pressed'), 'true');
  assert.equal(f.selections.length, calls);
  assert.equal(setFault(f, camera.id, 1, 'camera_offline'), true);
  assert.ok(f.siteButton(camera.id).title.includes('가상 CCTV 1-1 고장'));
  f.picker.setCameras(f.cameras);
  assert.equal(f.siteButton(camera.id), undefined);
  assert.equal(f.directionRoot.children.length, 0);
  assert.equal(setFault(f, camera.id, 1, 'camera_offline'), false);
  f.picker.setCameras([...f.cameras, camera]);
  assert.equal(f.siteButton(camera.id).dataset.faultMode, undefined);
  f.picker.syncSelection(camera.id);
  f.roadSites.set(camera.id, {directions: [{id: 'virtual-105:direction-1', label: '사용자 지정', heading_deg: 90}]});
  f.picker.setCameras([...f.cameras, camera]);
  assert.equal(f.direction(0).querySelector('small').textContent, '사용자 지정 · 90.0°');
  f.picker.syncSelection(null);
  assert.equal(f.directionRoot.children.length, 0);
  f.picker.selectSite('site-alpha');
  assert.equal(f.selections.at(-1).selection.directionIndex, 3);
  f.search('CCTV 1');
  f.directionRoot.hidden = true;
  bubble(f.siteButton(camera.id), 'click');
  assert.equal(f.doc.activeElement, f.elements['camera-search'], 'a hidden virtual direction panel cannot receive focus');
  assert.equal(f.selections.at(-1).selection.siteId, camera.id);
  assert.equal(f.selections.at(-1).focusSite, true);
});
