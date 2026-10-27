// 두 사진 판단 화면이 같은 선택 사유와 기본값 안내를 사용한다.
export const REVIEW_REASON_HTML = `<fieldset class="cctv-photo-review-reason" disabled>
  <legend>사유 (선택)</legend>
  <div class="cctv-photo-reason-choices">
    <button type="button" data-review-reason="주차 차량">주차 차량</button>
    <button type="button" data-review-reason="공사">공사</button>
    <button type="button" data-review-reason="기타">기타</button>
  </div>
  <label>상세 사유 <input class="cctv-photo-reason-text" name="reason" type="text" placeholder="비우면 관제자 확인"></label>
  <small>상세 사유를 바꾼 뒤 가능/불가를 누르면 저장합니다.</small>
</fieldset>`;
