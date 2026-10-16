/* 관찰 화면의 GIS 명칭 검색. CCTV 시점·배치 객체·원본 좌표는 변경하지 않는다. */
import { normalizePlaceQuery, searchPlaces } from './place-search.js';

const overlaps = (a, b) => a.left < b.right + 4 && a.right + 4 > b.left
  && a.top < b.bottom + 4 && a.bottom + 4 > b.top;

export function bindPlaceSearch({form, toggle, labelRoot, index, view, onNavigate = () => {}, onFailure}) {
  const input = form.querySelector('#place-search');
  const submit = form.querySelector('#place-search-submit');
  const status = form.querySelector('#place-search-status');
  const nodes = new Map(), sizes = new Map(), listeners = [];
  let measuredWidth = null;
  let lastQuery = '', cursor = -1, selected = null, composing = false, disposed = false;
  let labelsVisible = true;
  const say = (message, error = false) => {
    status.textContent = message; status.title = message;
    status.dataset.state = error ? 'error' : 'ready';
  };
  const listen = (target, event, handler) => {
    const guarded = (e) => {
      if (disposed) return;
      try { handler(e); } catch (error) { if (onFailure) onFailure(error); else throw error; }
    };
    target.addEventListener(event, guarded);
    listeners.push(() => target.removeEventListener(event, guarded));
  };
  listen(input, 'compositionstart', () => { composing = true; });
  listen(input, 'compositionend', () => { composing = false; });
  listen(form, 'submit', (event) => {
    event.preventDefault();
    if (composing || event.isComposing) return;
    const query = normalizePlaceQuery(input.value);
    const matches = searchPlaces(index, query);
    if (!matches.length) {
      lastQuery = ''; cursor = -1;
      say(query ? '일치하는 GIS 명칭·주소가 없습니다. 이름 일부로 다시 검색하세요.' : '건물명 또는 장소명을 입력하세요.', true);
      return;
    }
    cursor = query === lastQuery ? (cursor + 1) % matches.length : 0;
    lastQuery = query; selected = matches[cursor];
    onNavigate();
    // 작은 건물/POI도 주변 도로와 함께 확인할 수 있게 최소 24m 폭을 확보한다.
    // 이 여백은 화면 맞춤에만 쓰며 검색점·건물 외곽에는 적용하지 않는다.
    const points = [...selected.points, selected.point];
    const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
    const center = [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
    view.fitPoints([...points, [center[0] - 12, center[1] - 12], [center[0] + 12, center[1] + 12]],
      {maxHeight: selected.height_m, padding: 1.45});
    const note = selected.location_status === 'OUTSIDE_SITE_BOUNDS' ? ' · 장면 범위 밖 원본 위치'
      : selected.kind === 'poi' && selected.building_status !== 'IN_SITE' ? ' · 원본 장소 위치(연결 건물 없음)' : '';
    say(`${selected.label}${matches.length > 1 ? ` · ${cursor + 1}/${matches.length} · 다시 Enter: 다음 위치` : ''}${note}${selected.address ? ` · ${selected.address}` : ''}`);
    view.render();
  });
  listen(toggle, 'click', () => {
    labelsVisible = !labelsVisible;
    toggle.setAttribute('aria-pressed', String(labelsVisible));
    view.render();
  });
  [input, submit, toggle].forEach((element) => { element.disabled = false; });
  say('이름 입력 후 Enter · 같은 검색어로 다시 Enter: 다음 위치');

  return {
    render({occupied = [], blocked = []} = {}) {
      if (disposed) return;
      const canvas = view.domElement.getBoundingClientRect();
      // 글자 폭은 같은 화면 크기에서 재사용한다. 숨긴 후보를 매 프레임 생성·측정하지 않는다.
      if (measuredWidth !== canvas.width) { sizes.clear(); measuredWidth = canvas.width; }
      const target = view.controls.target;
      const radius = Math.min(650, Math.max(45, view.camera.position.distanceTo(target) * 1.4));
      const candidates = index.filter((entry) => entry.id === selected?.id || (labelsVisible
        && Math.hypot(entry.point[0] - target.x, entry.point[1] + target.z) <= radius))
        .map((entry) => ({entry, selected: entry.id === selected?.id,
          distance: Math.hypot(entry.point[0] - target.x, entry.point[1] + target.z)}))
        .sort((a, b) => Number(b.selected) - Number(a.selected)
          || Number(a.entry.kind === 'poi') - Number(b.entry.kind === 'poi') || a.distance - b.distance);
      const used = new Set(), taken = [...occupied, ...blocked];
      // DOM/투영 비용을 제한한다. 확대·이동하면 가까운 명칭을 다시 선정한다.
      for (const {entry, selected: active} of candidates.slice(0, 180)) {
        if (used.size >= 35) break;
        const p = view.project(entry.point, entry.height_m + 0.7);
        if (!p.visible || p.x < 0 || p.y < 0 || p.x > canvas.width || p.y > canvas.height) continue;
        const sizeKey = `${entry.id}:${active}`, className = `place-label${active ? ' is-search-target' : ''}`;
        let el = nodes.get(entry.id), size = sizes.get(sizeKey);
        const ensureNode = () => {
          if (!el) {
            el = labelRoot.ownerDocument.createElement('span');
            el.textContent = entry.label; el.dataset.placeId = entry.id;
            el.title = `${entry.label}${entry.address ? ` · ${entry.address}` : ''} · 원본 GIS 위치`;
            labelRoot.append(el); nodes.set(entry.id, el);
          }
          el.hidden = false; el.className = className;
          el.style.left = `${p.x}px`; el.style.top = `${p.y}px`;
        };
        if (!size) {
          ensureNode();
          const measured = el.getBoundingClientRect();
          size = {width: measured.width, height: measured.height}; sizes.set(sizeKey, size);
        }
        // CSS transform translate(-50%, -100%)와 같은 기준의 화면 좌표다.
        const rect = {left: canvas.left + p.x - size.width / 2, right: canvas.left + p.x + size.width / 2,
          top: canvas.top + p.y - size.height, bottom: canvas.top + p.y};
        if (rect.left < canvas.left || rect.right > canvas.right || rect.top < canvas.top
          || rect.bottom > canvas.bottom || taken.some((other) => overlaps(rect, other))) {
          if (el) el.hidden = true;
          continue;
        }
        ensureNode();
        used.add(entry.id); taken.push(rect);
      }
      for (const [id, node] of nodes) {
        if (!used.has(id)) { node.remove(); nodes.delete(id); }
      }
    },
    dispose() {
      disposed = true; listeners.splice(0).forEach((remove) => remove());
      nodes.forEach((node) => node.remove()); nodes.clear(); sizes.clear();
      [input, submit, toggle].forEach((element) => { element.disabled = true; });
    },
  };
}
