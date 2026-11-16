/* DOM 헬퍼.
   ★ 없는 요소를 참조하면 거기서 죽고 그 뒤 코드가 전부 안 돈다.
     더미를 돌려주고 콘솔에 남긴다. 화면 일부가 비는 건 봐도 알지만
     지도 절반이 안 뜨는 건 원인 찾기가 어렵다. (원본 app.js 주석 그대로) */
export const $ = sel => document.querySelector(sel) || (
  console.warn("DOM 없음:", sel), {style:{}, classList:{toggle(){},add(){},remove(){}},
                                   set textContent(v){}, set innerHTML(v){}});

/* div·줄로 만든 누름 요소를 키보드로 쓸 수 있게 한다(2026-11-16, DECISIONS §437).
   Tab 으로 초점을 받고 Enter·Space 가 클릭과 같은 동작을 한다. 초점 테두리는 style.css 가 그린다. */
export function makePressable(el){
  el.tabIndex = 0;
  if(!el.getAttribute?.("role")) el.setAttribute?.("role","button");
  el.onkeydown = event => {
    if(event.target !== el || (event.key !== "Enter" && event.key !== " ")) return;
    event.preventDefault();
    el.click();
  };
}
