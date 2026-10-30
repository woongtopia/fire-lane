// 두 사진 판단 화면이 같은 선택 사유를 사용한다. 상세 사유 입력은 경로 검토 카드에만 두고
// CCTV 사진창은 2026-10-28 사용자 요청으로 선택 버튼만 쓴다.
export function reviewReasonHTML({detail=true}={}){
  // 상세 입력이 없는 화면은 선택한 사유를 버튼의 눌림 상태로 보여 준다.
  const pressed = detail ? "" : ' aria-pressed="false"';
  return `<fieldset class="cctv-photo-review-reason" disabled>
  <legend class="cctv-photo-sr-only">사유 (선택)</legend>
  <div class="cctv-photo-reason-choices">
    <button type="button" data-review-reason="주차 차량"${pressed}>주차 차량</button>
    <button type="button" data-review-reason="공사"${pressed}>공사</button>
    <button type="button" data-review-reason="기타"${pressed}>기타</button>
  </div>${detail ? `
  <label>상세 사유 <input class="cctv-photo-reason-text" name="reason" type="text" placeholder="비우면 관제자 확인"></label>
  <small>상세 사유를 바꾼 뒤 가능/불가를 누르면 저장합니다.</small>` : ""}
</fieldset>`;
}
export const REVIEW_REASON_HTML = reviewReasonHTML();
