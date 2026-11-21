// GIS 화면과 GCTV 화면이 같은 재질/자료 색상 의미를 사용한다.
export function bindAppearanceControls({ button, note, legend, getView }) {
  let realistic = true;
  const update = () => {
    button.setAttribute("aria-pressed", String(realistic));
    button.textContent = realistic ? "자료 색상 보기" : "현실감 보기";
    note.textContent = realistic
      ? "사진 참고 외관 · 치수 추정 · 현장 미확인"
      : "자료 색상 · 청록: 대장 높이 / 베이지: 추정 높이";
    if (legend) legend.hidden = realistic;
  };
  const toggle = () => {
    const view = getView();
    if (!view) return;
    realistic = view.getGisAppearance() === "realistic";
    try { view.setGisAppearance(realistic ? "data" : "realistic"); }
    finally {
      // 재질 전환 뒤 GPU 렌더만 실패해도 버튼은 실제 적용된 모드와 일치한다.
      realistic = view.getGisAppearance() === "realistic";
      update();
    }
  };
  button.addEventListener("click", toggle);
  update();
  return () => button.removeEventListener("click", toggle);
}
