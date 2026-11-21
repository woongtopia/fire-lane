/* 차량 치수의 화면 표시만 mm로 환산한다. 모델·GIS 좌표는 계속 m를 사용한다. */
const millimeters = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 0 });
export const formatMillimeters = (meters) => millimeters.format(meters * 1000);
