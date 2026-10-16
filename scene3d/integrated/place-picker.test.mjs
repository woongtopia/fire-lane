import assert from 'node:assert/strict';
import test from 'node:test';
import {JSDOM} from 'jsdom';
import {bindPlaceSearch} from './place-picker.js';

// 합성 검색 계약과 jsdom 동작 검사다. 실제 GIS·WebGL 투영·브라우저 배치는 별도 검증한다.
const entry = (id, label, point = [0, 0], extra = {}) => ({
  id, label, point, points: [point.slice()], height_m: 9.9, kind: 'building', address: '',
  location_status: 'IN_SITE_BOUNDS', ...extra,
});
const rect = (left, top, width, height) => ({left, top, width, height,
  right: left + width, bottom: top + height, x: left, y: top});

function fixture(t, index, options = {}) {
  const dom = new JSDOM(`<!doctype html><form id="place-search-form">
    <input id="place-search" disabled><button id="place-search-submit" disabled>찾기</button>
    <p id="place-search-status" role="status"></p></form>
    <button id="place-label-toggle" aria-pressed="true" disabled>장소명</button>
    <div id="place-labels"></div><canvas></canvas>
    <section id="cctv"><button aria-pressed="true">GCTV 7-2</button>
    <input value="원본 CCTV 검색"><span>선택한 CCTV 방향</span></section>`);
  const {window} = dom, {document} = window;
  const form = document.querySelector('form'), input = document.querySelector('#place-search');
  const submit = document.querySelector('#place-search-submit');
  const toggle = document.querySelector('#place-label-toggle'), labelRoot = document.querySelector('#place-labels');
  const status = document.querySelector('#place-search-status'), canvas = document.querySelector('canvas');
  const bounds = rect(80, 40, 1000, 800), target = {x: 0, y: 0, z: 0};
  const calls = {fit: [], render: 0, project: [], navigate: 0, failures: [], created: 0, measured: []};
  const createElement = document.createElement.bind(document);
  document.createElement = (...args) => { calls.created += 1; return createElement(...args); };
  canvas.getBoundingClientRect = () => bounds;
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    const {width, height} = options.labelSize?.(this, bounds) ?? {width: 8, height: 8};
    calls.measured.push({id: this.dataset.placeId, active: this.classList.contains('is-search-target'), width, height});
    return rect(bounds.left + Number.parseFloat(this.style.left) - width / 2,
      bounds.top + Number.parseFloat(this.style.top) - height, width, height);
  };
  const view = {
    domElement: canvas, controls: {target},
    camera: {position: {distanceTo: () => options.cameraDistance ?? 100}},
    fitPoints(points, settings) { calls.fit.push(structuredClone({points, settings})); },
    project(point, height) {
      calls.project.push({point: point.slice(), height});
      return options.project?.(point, height)
        ?? {x: 100 + point[0] - target.x, y: 100 + point[1] + target.z, visible: true};
    },
    render() { calls.render += 1; },
  };
  const picker = bindPlaceSearch({form, toggle, labelRoot, index, view,
    onNavigate: () => { calls.navigate += 1; }, onFailure: (error) => { calls.failures.push(error); }});
  t.after(() => { picker.dispose(); dom.window.close(); });
  const emit = (element, type, extra = {}) => {
    const event = new window.Event(type, {bubbles: true, cancelable: true});
    Object.assign(event, extra);
    element.dispatchEvent(event);
    return event;
  };
  return {window, document, form, input, submit, toggle, labelRoot, status, bounds, calls, view, picker,
    emit, search(query, extra) { input.value = query; return emit(form, 'submit', extra); },
    labels: () => [...labelRoot.querySelectorAll('.place-label')],
    active: () => labelRoot.querySelector('.is-search-target'),
  };
}

test('폼 제출은 완전 일치부터 이동하고 원본 외곽·높이와 주변 여백을 화면 맞춤에 전달한다', (t) => {
  const exact = entry('building:2', '중앙도서관', [12, 25], {
    points: [[10, 20], [20, 20], [20, 30], [10, 30]], height_m: 23.1,
  });
  const index = [entry('building:1', '중앙도서관별관', [60, 0]), exact];
  const before = structuredClone(index), f = fixture(t, index);
  assert.equal(f.input.disabled, false);
  assert.equal(f.submit.disabled, false);
  assert.equal(f.toggle.disabled, false);
  assert.equal(f.calls.navigate, 0);
  assert.equal(f.search('  중앙 도서관 ').defaultPrevented, true);
  assert.equal(f.calls.navigate, 1);
  assert.equal(f.calls.render, 1);
  assert.deepEqual(f.calls.fit, [{points: [...exact.points, exact.point, [3, 13], [27, 37]],
    settings: {maxHeight: 23.1, padding: 1.45}}]);
  assert.match(f.status.textContent, /^중앙도서관 · 1\/2 · 다시 Enter: 다음 위치$/);
  assert.equal(f.status.title, f.status.textContent);
  assert.equal(f.status.dataset.state, 'ready');
  f.picker.render();
  assert.equal(f.active().dataset.placeId, exact.id);
  assert.equal(f.calls.project.find(({point}) => point[0] === 12).height, 23.8);
  assert.deepEqual(index, before, '원본 명칭·좌표·높이는 화면 이동 때문에 변경하지 않는다');
  assert.deepEqual(f.calls.failures, []);
});

test('동일 이름은 안정된 순서로 순환하고 정규화된 같은 검색어와 다른 검색어를 구분한다', (t) => {
  const f = fixture(t, [entry('building:b', 'ALCC 센터', [30, 0]),
    entry('building:a', 'ALCC 센터', [0, 0]), entry('building:c', '다른 장소', [60, 0])]);
  const chosen = [];
  for (const query of ['alcc센터', ' ＡＬＣＣ 센터 ', 'ALCC센터']) {
    f.search(query); f.picker.render(); chosen.push(f.active().dataset.placeId);
  }
  assert.deepEqual(chosen, ['building:a', 'building:b', 'building:a']);
  assert.match(f.status.textContent, /1\/2/);
  f.search('다른 장소'); f.picker.render();
  assert.equal(f.active().dataset.placeId, 'building:c');
  assert.doesNotMatch(f.status.textContent, /다음 위치/);
  f.search('alcc센터'); f.picker.render();
  assert.equal(f.active().dataset.placeId, 'building:a', '검색어가 바뀌면 첫 후보로 돌아온다');
  f.search('일치 없음');
  f.search('alcc센터'); f.picker.render();
  assert.equal(f.active().dataset.placeId, 'building:a', '불일치 뒤 재검색도 첫 후보부터 시작한다');
  assert.equal(f.calls.navigate, 6);
});

test('빈 검색·불일치는 한국어 안내만 바꾸고 이전 이동·선택 및 onNavigate를 유지한다', (t) => {
  const f = fixture(t, [entry('building:1', '합성 도서관')]);
  f.search('합성 도서관'); f.picker.render();
  const active = f.active(), fit = structuredClone(f.calls.fit), renders = f.calls.render;
  for (const [query, message] of [['  \t ', /건물명 또는 장소명을 입력/],
    ['없는 이름', /일치하는 GIS 명칭·주소가 없습니다/]]) {
    assert.equal(f.search(query).defaultPrevented, true);
    assert.match(f.status.textContent, message);
    assert.equal(f.status.dataset.state, 'error');
    f.picker.render();
    assert.equal(f.active(), active);
    assert.deepEqual(f.calls.fit, fit);
    assert.equal(f.calls.navigate, 1);
    assert.equal(f.calls.render, renders);
  }
});

test('한글 조합 중 제출과 isComposing 제출은 검색하지 않고 조합 종료 후 한 번 이동한다', (t) => {
  const f = fixture(t, [entry('building:1', '합성 도서관')]);
  const initialStatus = f.status.textContent;
  f.emit(f.input, 'compositionstart');
  assert.equal(f.search('합성 도서관').defaultPrevented, true);
  assert.equal(f.calls.navigate, 0);
  assert.equal(f.status.textContent, initialStatus);
  f.emit(f.input, 'compositionend');
  assert.equal(f.search('합성 도서관', {isComposing: true}).defaultPrevented, true);
  assert.equal(f.calls.navigate, 0);
  assert.equal(f.calls.fit.length, 0);
  f.search('합성 도서관');
  assert.equal(f.calls.navigate, 1);
  assert.equal(f.calls.fit.length, 1);
  assert.equal(f.calls.render, 1);
});

test('GIS 이름·주소의 HTML 문자는 상태와 라벨에서 텍스트로만 표시한다', (t) => {
  const name = '<img src=x onerror="alert(1)">합성 이름';
  const address = '<svg onload="alert(2)">합성 주소';
  const f = fixture(t, [entry('building:unsafe', name, [0, 0], {address})]);
  f.search('합성 이름'); f.picker.render();
  assert.equal(f.active().textContent, name);
  assert.equal(f.active().title, `${name} · ${address} · 원본 GIS 위치`);
  assert.equal(f.active().childElementCount, 0);
  assert.equal(f.status.textContent, `${name} · ${address}`);
  assert.equal(f.status.childElementCount, 0);
  assert.equal(f.document.querySelector('img, svg, script'), null);
});

test('명칭 토글은 일반 명칭만 숨기고 검색한 장소의 강조 표시는 유지한다', (t) => {
  const f = fixture(t, [entry('building:a', '첫 장소'), entry('building:b', '둘째 장소', [40, 0])]);
  f.picker.render();
  assert.equal(f.labels().length, 2);
  f.toggle.click(); f.picker.render();
  assert.equal(f.toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(f.labels().length, 0);
  assert.equal(f.calls.navigate, 0);
  f.search('둘째 장소'); f.picker.render();
  assert.equal(f.labels().length, 1);
  assert.equal(f.active().dataset.placeId, 'building:b');
  f.toggle.click(); f.picker.render();
  assert.equal(f.toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(f.labels().length, 2);
  assert.equal(f.active().dataset.placeId, 'building:b');
  assert.equal(f.calls.navigate, 1, '명칭 토글은 카메라 이동 요청이 아니다');
});

test('이름 DOM은 35개 이내이고 관찰 위치가 바뀌면 이전 이름 노드를 제거한다', (t) => {
  const group = (name, east) => Array.from({length: 250}, (_, i) => entry(`${name}:${i}`, `${name} 장소 ${i}`,
    [east + (i % 20) * 20, Math.floor(i / 20) * 20]));
  const f = fixture(t, [...group('near', 0), ...group('far', 2000)], {cameraDistance: 500});
  f.picker.render();
  assert.equal(f.labels().length, 35);
  assert.ok(f.labels().every((node) => node.dataset.placeId.startsWith('near:')));
  const previous = f.labels();
  f.view.controls.target.x = 2000;
  f.picker.render();
  assert.equal(f.labels().length, 35);
  assert.ok(f.labels().every((node) => node.dataset.placeId.startsWith('far:')));
  assert.ok(previous.every((node) => !node.isConnected));
  assert.equal(new Set(f.labels().map((node) => node.dataset.placeId)).size, 35);
});

test('겹친 후보가 많아도 한 프레임에서 180개까지만 투영하고 선택 장소를 우선한다', (t) => {
  const index = Array.from({length: 250}, (_, i) => entry(`building:${i}`, `합성 장소 ${i}`));
  const f = fixture(t, index);
  f.picker.render();
  assert.equal(f.calls.project.length, 180);
  assert.equal(f.labels().length, 1);
  f.search('합성 장소 249');
  f.calls.project.length = 0;
  f.picker.render();
  assert.equal(f.calls.project.length, 180);
  assert.equal(f.labels().length, 1);
  assert.equal(f.active().dataset.placeId, 'building:249');
});

test('같은 화면을 반복해 그리면 가려진 후보의 DOM 생성과 이름 크기 측정을 반복하지 않는다', (t) => {
  const f = fixture(t, Array.from({length: 250}, (_, i) => entry(`building:${i}`, `겹친 장소 ${i}`)));
  f.picker.render();
  assert.equal(f.calls.created, 180);
  assert.equal(f.calls.measured.length, 180);
  const visible = f.labels()[0];
  for (let frame = 0; frame < 5; frame += 1) {
    f.picker.render();
    assert.deepEqual(f.labels(), [visible], '이미 보이는 이름 노드를 그대로 유지한다');
    assert.equal(f.calls.created, 180, '크기를 아는 가려진 후보를 다시 만들지 않는다');
    assert.equal(f.calls.measured.length, 180, '위치만 같은 프레임에 레이아웃을 다시 읽지 않는다');
  }
});

test('화면 너비가 바뀌면 이름 크기를 재측정해 겹침을 갱신하고 새 너비에서 다시 캐시한다', (t) => {
  const f = fixture(t, [entry('building:a', '첫 장소'), entry('building:b', '둘째 장소', [20, 0])], {
    labelSize: (_node, bounds) => ({width: bounds.width < 900 ? 40 : 8, height: 8}),
  });
  f.picker.render();
  assert.equal(f.labels().length, 2);
  assert.equal(f.calls.measured.length, 2);
  Object.assign(f.bounds, rect(f.bounds.left, f.bounds.top, 800, f.bounds.height));
  f.picker.render();
  assert.deepEqual(f.labels().map((node) => node.dataset.placeId), ['building:a']);
  assert.deepEqual(f.calls.measured.slice(2).map(({width}) => width), [40, 40]);
  const created = f.calls.created, measured = f.calls.measured.length;
  f.picker.render();
  assert.equal(f.calls.created, created);
  assert.equal(f.calls.measured.length, measured);
  assert.equal(f.labels().length, 1);
});

test('검색 강조의 다른 크기를 일반 이름과 따로 측정하고 같은 선택 상태에서 재사용한다', (t) => {
  const f = fixture(t, [entry('building:a', '첫 장소'), entry('building:b', '둘째 장소', [20, 0])], {
    labelSize: (node) => ({width: node.classList.contains('is-search-target') ? 40 : 8, height: 8}),
  });
  f.picker.render();
  assert.equal(f.labels().length, 2);
  assert.equal(f.calls.measured.length, 2);
  f.search('첫 장소'); f.picker.render();
  assert.deepEqual(f.labels().map((node) => node.dataset.placeId), ['building:a']);
  assert.deepEqual(f.calls.measured.at(-1), {id: 'building:a', active: true, width: 40, height: 8});
  assert.equal(f.calls.measured.length, 3);
  const created = f.calls.created;
  f.picker.render();
  assert.equal(f.calls.created, created);
  assert.equal(f.calls.measured.length, 3);
  f.search('둘째 장소'); f.picker.render();
  assert.deepEqual(f.labels().map((node) => node.dataset.placeId), ['building:b']);
  assert.deepEqual(f.calls.measured.at(-1), {id: 'building:b', active: true, width: 40, height: 8});
  assert.equal(f.calls.measured.length, 4);
  f.picker.render();
  assert.equal(f.calls.measured.length, 4);
});

test('화면 밖·비가시·패널 가림·기존 라벨과 겹친 명칭을 그리지 않는다', (t) => {
  const positions = new Map([
    [0, {x: 100, y: 100, visible: true}], [1, {x: 200, y: 100, visible: true}],
    [2, {x: 300, y: 100, visible: true}], [3, {x: -10, y: 100, visible: true}],
    [4, {x: 400, y: 100, visible: false}], [5, {x: 2, y: 100, visible: true}],
  ]);
  const f = fixture(t, [...positions.keys()].map((id) => entry(`building:${id}`, `장소 ${id}`, [id, 0])),
    {project: ([id]) => positions.get(id)});
  f.picker.render({occupied: [rect(276, 136, 8, 8)], blocked: [rect(376, 136, 8, 8)]});
  assert.deepEqual(f.labels().map((node) => node.dataset.placeId), ['building:0']);
  positions.get(0).visible = false;
  f.picker.render({occupied: [rect(276, 136, 8, 8)], blocked: [rect(376, 136, 8, 8)]});
  assert.equal(f.labels().length, 0, '이전에 보인 이름도 가려지면 노드를 남기지 않는다');
});

test('장면 밖과 연결 건물 없는 POI는 원본 위치로 이동하고 사유를 표시한다', (t) => {
  const outside = entry('poi:outside', '장면 밖 가게', [900, -800], {
    kind: 'poi', height_m: 0, location_status: 'OUTSIDE_SITE_BOUNDS', building_status: 'NOT_IN_SITE',
  });
  const unmatched = entry('poi:unmatched', '연결 없는 가게', [30, 40], {
    kind: 'poi', height_m: 0, building_status: 'UNMATCHED',
  });
  const f = fixture(t, [outside, unmatched]);
  f.search('장면 밖 가게');
  assert.match(f.status.textContent, /장면 범위 밖 원본 위치/);
  assert.deepEqual(f.calls.fit[0].points.slice(0, 2), [[900, -800], [900, -800]]);
  f.search('연결 없는 가게');
  assert.match(f.status.textContent, /원본 장소 위치\(연결 건물 없음\)/);
  assert.deepEqual(f.calls.fit[1].points.slice(0, 2), [[30, 40], [30, 40]]);
});

test('dispose는 검색 이벤트·소유 명칭만 정리하고 다른 이벤트와 CCTV 컨트롤을 보존한다', (t) => {
  const f = fixture(t, [entry('building:1', '합성 장소')]);
  f.search('합성 장소'); f.picker.render();
  let unrelatedSubmits = 0, unrelatedClicks = 0;
  f.form.addEventListener('submit', () => { unrelatedSubmits += 1; });
  f.toggle.addEventListener('click', () => { unrelatedClicks += 1; });
  const unrelated = f.document.createElement('span');
  unrelated.textContent = '다른 모듈의 표시'; f.labelRoot.append(unrelated);
  const before = {fit: f.calls.fit.length, navigate: f.calls.navigate, render: f.calls.render,
    project: f.calls.project.length, status: f.status.textContent};
  f.picker.dispose(); f.picker.dispose();
  assert.equal(f.labels().length, 0);
  assert.equal(unrelated.isConnected, true);
  for (const control of [f.input, f.submit, f.toggle]) assert.equal(control.disabled, true);
  assert.equal(f.document.querySelector('#cctv button').disabled, false);
  assert.equal(f.search('합성 장소').defaultPrevented, false);
  f.emit(f.toggle, 'click');
  f.emit(f.input, 'compositionstart'); f.emit(f.input, 'compositionend');
  f.picker.render();
  assert.deepEqual({fit: f.calls.fit.length, navigate: f.calls.navigate, render: f.calls.render,
    project: f.calls.project.length, status: f.status.textContent}, before);
  assert.equal(unrelatedSubmits, 1);
  assert.equal(unrelatedClicks, 1);
});

test('장소 검색·명칭 토글·정리는 CCTV 선택과 촬영 설정·배치 상태를 변경하지 않는다', (t) => {
  const f = fixture(t, [entry('building:1', '합성 도서관')]);
  const cctv = {selectedSiteId: 'site:7', selectedDirectionId: 'direction:7-2',
    position: [17, 22], settings: {heading_deg: 35, height_m: 7, fov_deg: 60},
    placements: [{id: 'vehicle:1', point: [4, 6], rotation_deg: 45}]};
  f.view.cctvState = cctv;
  f.view.selectCamera = () => assert.fail('장소 모듈은 CCTV 선택 함수를 호출하면 안 된다');
  f.view.setCameraPose = () => assert.fail('장소 모듈은 CCTV 촬영 자세를 설정하면 안 된다');
  const before = structuredClone(cctv), cctvDom = f.document.querySelector('#cctv');
  const beforeDom = cctvDom.outerHTML;
  f.search('합성 도서관'); f.picker.render();
  f.toggle.click(); f.picker.render();
  f.search('일치 없음'); f.search(''); f.picker.dispose();
  assert.deepEqual(cctv, before);
  assert.equal(cctvDom.outerHTML, beforeDom);
  assert.equal(f.calls.fit.length, 1, '이동은 관찰 뷰의 fitPoints로만 요청한다');
  assert.equal(f.calls.navigate, 1);
  assert.deepEqual(f.calls.failures, []);
});
