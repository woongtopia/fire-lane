# EXP-20261109-01 — #416 경로 방향 필터 브라우저 진단

실행 전 기대: 실제 GCTV4의 네 방향 중 지정된 두 도로를 향하는 원래 2·4번만 촬영·등록. 다른 도로 지정 시 촬영 없이 `no_requested_road` 실패 보고. JavaScript 예외 없음.

Cloud Linux Chromium/SwiftShader, 실제 1920×1080 PNG + 합성 공통 API. 실제 GIS 경로 선정·서버 DB·AI·KPI는 검증하지 않음. 원본 사진·화면·실행 스크립트는 `/workspace/firelane-evidence/route-filter-20261109/`에 보존.

```json
{
  "camera": {
    "id": "gis-cctv-site-56",
    "camera_id": "CCTV-3e3901698cac531b95efc23c717fac6a",
    "number": 4
  },
  "directions": [
    {
      "number": 1,
      "id": "gis-cctv-site-56:DM-193314-283654-JFYG:north",
      "road": "DM-193314-283654-JFYG",
      "heading": 330.0056628633866
    },
    {
      "number": 2,
      "id": "gis-cctv-site-56:DM-193333-283645-JFYG:east",
      "road": "DM-193333-283645-JFYG",
      "heading": 76.47678594640615
    },
    {
      "number": 3,
      "id": "gis-cctv-site-56:DM-193325-283628-1GLE:south",
      "road": "DM-193325-283628-1GLE",
      "heading": 181.31508143258267
    },
    {
      "number": 4,
      "id": "gis-cctv-site-56:DM-193304-283639-JFYG:west",
      "road": "DM-193304-283639-JFYG",
      "heading": 260.7785769236707
    }
  ],
  "requested_roads": [
    "DM-193333-283645-JFYG",
    "DM-193304-283639-JFYG"
  ],
  "expected_directions": [
    {
      "number": 2,
      "id": "gis-cctv-site-56:DM-193333-283645-JFYG:east",
      "road": "DM-193333-283645-JFYG",
      "heading": 76.47678594640615
    },
    {
      "number": 4,
      "id": "gis-cctv-site-56:DM-193304-283639-JFYG:west",
      "road": "DM-193304-283639-JFYG",
      "heading": 260.7785769236707
    }
  ],
  "unmatched_road": "DM-193315-283468-1GLE"
}
```
