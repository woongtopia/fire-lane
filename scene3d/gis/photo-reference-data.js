/* 사용자 사진 참고용 표시 목록. 원본 GIS·대장과 확정 대응한 실측 자료가 아니다. */
export const PHOTO_REFERENCE = {
  "reviewed_at": "2026-09-29",
  "origin": [
    193319.86059711163,
    283487.9611762134
  ],
  "church": {
    "source_id": 34488,
    "height_m": 3.3,
    "height_status": "GIS_FLOORS_ESTIMATE",
    "polygons": [
      [
        [
          [
            50.411,
            101.307
          ],
          [
            64.99,
            100.964
          ],
          [
            64.8,
            89.759
          ],
          [
            69.082,
            89.534
          ],
          [
            68.053,
            51.925
          ],
          [
            24.497,
            53.066
          ],
          [
            25.435,
            90.564
          ],
          [
            23.977,
            90.676
          ],
          [
            23.884,
            87.348
          ],
          [
            17.141,
            87.464
          ],
          [
            17.143,
            90.792
          ],
          [
            17.612,
            109.208
          ],
          [
            50.598,
            108.518
          ],
          [
            50.411,
            101.307
          ]
        ]
      ]
    ]
  },
  "sources": [
    {
      "path": "web/data/buildings.geojson",
      "sha256": "87536ec97e1ea76b5bdb4ba8e37b93431b55642d03108d727a0260b9f2cab6e5"
    },
    {
      "path": "scene3d/data/building_ledger.csv",
      "sha256": "8c8ab97ba1779c019bf2ae2d496874debf4ddf966002477686eaebcbe05e8323"
    },
    {
      "file_name": "codex-clipboard-f5d0d3f6-b02f-4594-97ec-c645af775507.png",
      "kind": "user_supplied_reference_image",
      "sha256": "8979bed8483cd452bb8bdaf8818e425939eaf1e63f50706c75bbeb03c5a357ed",
      "capture_date": "unknown; review date is not photo capture date"
    },
    {
      "file_name": "codex-clipboard-36c6e11c-12ee-4f31-b2bb-dfd1f31895bd.png",
      "kind": "user_supplied_reference_image",
      "sha256": "52ab4fab30880740f6ed8a3351fb2253c47beef66405b7beeed14418686275ff",
      "capture_date": "unknown; review date is not photo capture date"
    }
  ],
  "notes": [
    "원본 GIS와 건축물대장을 수정하지 않는 표시용 보완이다.",
    "교회 분할과 A/B동 대응, 주변 건물 이름 대응과 지붕색은 사용자 사진 참고 추정이다.",
    "주변 10동 외곽은 기존 GIS이고 높이는 GIS 층수 × 3.3m다.",
    "사진 촬영일·실측 치수·현장 검증은 미확인이다."
  ],
  "buildings": [
    {
      "id": "building:34488:photo-part-A",
      "source_id": 34488,
      "name": "광주서석교회 A동 형상 후보",
      "polygons": [
        [
          [
            [
              69.082,
              89.534
            ],
            [
              68.053,
              51.925
            ],
            [
              24.497,
              53.066
            ],
            [
              25.435,
              90.564
            ],
            [
              69.082,
              89.534
            ]
          ]
        ]
      ],
      "height_m": 14.93,
      "height_status": "PHOTO_LEDGER_REFERENCE",
      "height_source": {
        "kind": "photo_inferred_ledger_reference",
        "source_field": "높이(m)",
        "source_value": "14.93",
        "floors": 4,
        "height_per_floor_m": null,
        "record_pk": "106513401",
        "row_number_including_header": 321,
        "road_address": "전남광주통합특별시 동구 백서로 232 (동명동)",
        "source_note": "대장 수치 참고. A/B동과 GIS 부분 외곽 대응·분할선은 사진 추정이며 확정 조인이 아님."
      },
      "photoReference": {
        "kind": "photo_partition",
        "partition_status": "PHOTO_INFERRED_NOT_CONFIRMED_BUILDING_LEDGER_JOIN",
        "roofColor": 14737104,
        "wallPalette": 0,
        "replacesSourceId": 34488
      }
    },
    {
      "id": "building:34488:photo-part-B",
      "source_id": 34488,
      "name": "광주서석교회 B동 형상 후보",
      "polygons": [
        [
          [
            [
              64.99,
              100.964
            ],
            [
              64.8,
              89.759
            ],
            [
              69.082,
              89.534
            ],
            [
              25.435,
              90.564
            ],
            [
              23.977,
              90.676
            ],
            [
              23.884,
              87.348
            ],
            [
              17.141,
              87.464
            ],
            [
              17.143,
              90.792
            ],
            [
              17.612,
              109.208
            ],
            [
              50.598,
              108.518
            ],
            [
              50.411,
              101.307
            ],
            [
              64.99,
              100.964
            ]
          ]
        ]
      ],
      "height_m": 6.6,
      "height_status": "PHOTO_LEDGER_REFERENCE",
      "height_source": {
        "kind": "photo_inferred_ledger_reference",
        "source_field": "지상층수",
        "source_value": "2",
        "floors": 2,
        "height_per_floor_m": 3.3,
        "record_pk": "10651100182026",
        "row_number_including_header": 325,
        "road_address": "전남광주통합특별시 동구 백서로 232 (동명동)",
        "source_note": "대장 수치 참고. A/B동과 GIS 부분 외곽 대응·분할선은 사진 추정이며 확정 조인이 아님."
      },
      "photoReference": {
        "kind": "photo_partition",
        "partition_status": "PHOTO_INFERRED_NOT_CONFIRMED_BUILDING_LEDGER_JOIN",
        "roofColor": 4494525,
        "wallPalette": 0,
        "replacesSourceId": 34488
      }
    },
    {
      "id": "photo-context:38735",
      "source_id": 38735,
      "name": "동명동 행정복지센터 위치 후보",
      "source_path": "web/data/buildings.geojson",
      "source_feature_index": 2410,
      "polygons": [
        [
          [
            [
              107.374,
              117.353
            ],
            [
              108.024,
              133.661
            ],
            [
              115.496,
              133.766
            ],
            [
              115.499,
              137.317
            ],
            [
              134.27,
              138.191
            ],
            [
              133.617,
              116.113
            ],
            [
              107.374,
              117.353
            ]
          ]
        ]
      ],
      "height_m": 9.9,
      "height_status": "GIS_FLOORS_ESTIMATE",
      "height_source": {
        "kind": "gis_floors",
        "source_field": "flo",
        "source_value": 3.0,
        "floors": 3.0,
        "height_per_floor_m": 3.3,
        "source_note": "기존GIS층수×3.3m 추정; 원래층수0·결측의1보정여부구분불가,등록높이아님."
      },
      "photoReference": {
        "kind": "gis_context",
        "identity_status": "manual_aerial_visual_correspondence_not_address_join",
        "roofColor": 12437945,
        "source_sha256": "87536ec97e1ea76b5bdb4ba8e37b93431b55642d03108d727a0260b9f2cab6e5"
      }
    },
    {
      "id": "photo-context:34971",
      "source_id": 34971,
      "name": "게이트볼장 위치 후보",
      "source_path": "web/data/buildings.geojson",
      "source_feature_index": 2411,
      "polygons": [
        [
          [
            [
              106.179,
              102.598
            ],
            [
              127.774,
              101.362
            ],
            [
              126.489,
              88.604
            ],
            [
              104.713,
              91.061
            ],
            [
              106.179,
              102.598
            ]
          ]
        ]
      ],
      "height_m": 3.3,
      "height_status": "GIS_FLOORS_ESTIMATE",
      "height_source": {
        "kind": "gis_floors",
        "source_field": "flo",
        "source_value": 1.0,
        "floors": 1.0,
        "height_per_floor_m": 3.3,
        "source_note": "기존GIS층수×3.3m 추정; 원래층수0·결측의1보정여부구분불가,등록높이아님."
      },
      "photoReference": {
        "kind": "gis_context",
        "identity_status": "manual_aerial_visual_correspondence_not_address_join",
        "roofColor": 7902362,
        "source_sha256": "87536ec97e1ea76b5bdb4ba8e37b93431b55642d03108d727a0260b9f2cab6e5"
      }
    },
    {
      "id": "photo-context:25042",
      "source_id": 25042,
      "name": "동구인문학당 표제 주변 후보",
      "source_path": "web/data/buildings.geojson",
      "source_feature_index": 5554,
      "polygons": [
        [
          [
            [
              99.263,
              115.916
            ],
            [
              98.161,
              104.49
            ],
            [
              91.328,
              105.05
            ],
            [
              91.604,
              108.6
            ],
            [
              79.576,
              109.607
            ],
            [
              79.855,
              117.373
            ],
            [
              99.263,
              115.916
            ]
          ]
        ]
      ],
      "height_m": 3.3,
      "height_status": "GIS_FLOORS_ESTIMATE",
      "height_source": {
        "kind": "gis_floors",
        "source_field": "flo",
        "source_value": 1.0,
        "floors": 1.0,
        "height_per_floor_m": 3.3,
        "source_note": "기존GIS층수×3.3m 추정; 원래층수0·결측의1보정여부구분불가,등록높이아님."
      },
      "photoReference": {
        "kind": "gis_context",
        "identity_status": "manual_aerial_visual_correspondence_not_address_join",
        "roofColor": 9809843,
        "source_sha256": "87536ec97e1ea76b5bdb4ba8e37b93431b55642d03108d727a0260b9f2cab6e5"
      }
    },
    {
      "id": "photo-context:13659",
      "source_id": 13659,
      "name": "동북쪽 큰 파란 지붕",
      "source_path": "web/data/buildings.geojson",
      "source_feature_index": 2406,
      "polygons": [
        [
          [
            [
              91.805,
              135.004
            ],
            [
              91.249,
              121.691
            ],
            [
              75.304,
              124.476
            ],
            [
              76.497,
              136.346
            ],
            [
              91.805,
              135.004
            ]
          ]
        ]
      ],
      "height_m": 3.3,
      "height_status": "GIS_FLOORS_ESTIMATE",
      "height_source": {
        "kind": "gis_floors",
        "source_field": "flo",
        "source_value": 1.0,
        "floors": 1.0,
        "height_per_floor_m": 3.3,
        "source_note": "기존GIS층수×3.3m 추정; 원래층수0·결측의1보정여부구분불가,등록높이아님."
      },
      "photoReference": {
        "kind": "gis_context",
        "identity_status": "manual_aerial_visual_correspondence_not_address_join",
        "roofColor": 2653862,
        "source_sha256": "87536ec97e1ea76b5bdb4ba8e37b93431b55642d03108d727a0260b9f2cab6e5"
      }
    },
    {
      "id": "photo-context:13658",
      "source_id": 13658,
      "name": "큰 파란 지붕 남쪽 좁은 별동",
      "source_path": "web/data/buildings.geojson",
      "source_feature_index": 2408,
      "polygons": [
        [
          [
            [
              90.974,
              119.916
            ],
            [
              90.882,
              118.807
            ],
            [
              74.754,
              120.15
            ],
            [
              75.122,
              124.365
            ],
            [
              91.157,
              121.58
            ],
            [
              90.974,
              119.916
            ]
          ]
        ]
      ],
      "height_m": 3.3,
      "height_status": "GIS_FLOORS_ESTIMATE",
      "height_source": {
        "kind": "gis_floors",
        "source_field": "flo",
        "source_value": 1.0,
        "floors": 1.0,
        "height_per_floor_m": 3.3,
        "source_note": "기존GIS층수×3.3m 추정; 원래층수0·결측의1보정여부구분불가,등록높이아님."
      },
      "photoReference": {
        "kind": "gis_context",
        "identity_status": "manual_aerial_visual_correspondence_not_address_join",
        "roofColor": 10399659,
        "source_sha256": "87536ec97e1ea76b5bdb4ba8e37b93431b55642d03108d727a0260b9f2cab6e5"
      }
    },
    {
      "id": "photo-context:13657",
      "source_id": 13657,
      "name": "교회 북동쪽 녹색 지붕군 북편",
      "source_path": "web/data/buildings.geojson",
      "source_feature_index": 2404,
      "polygons": [
        [
          [
            [
              62.923,
              139.574
            ],
            [
              62.646,
              134.803
            ],
            [
              64.559,
              134.691
            ],
            [
              64.374,
              131.03
            ],
            [
              66.652,
              130.806
            ],
            [
              66.191,
              123.817
            ],
            [
              55.439,
              124.158
            ],
            [
              55.176,
              137.471
            ],
            [
              55.176,
              137.582
            ],
            [
              57.362,
              137.359
            ],
            [
              57.364,
              139.911
            ],
            [
              57.821,
              140.687
            ],
            [
              58.367,
              141.019
            ],
            [
              59.279,
              140.908
            ],
            [
              59.916,
              140.352
            ],
            [
              60.189,
              139.797
            ],
            [
              62.923,
              139.574
            ]
          ]
        ]
      ],
      "height_m": 6.6,
      "height_status": "GIS_FLOORS_ESTIMATE",
      "height_source": {
        "kind": "gis_floors",
        "source_field": "flo",
        "source_value": 2.0,
        "floors": 2.0,
        "height_per_floor_m": 3.3,
        "source_note": "기존GIS층수×3.3m 추정; 원래층수0·결측의1보정여부구분불가,등록높이아님."
      },
      "photoReference": {
        "kind": "gis_context",
        "identity_status": "manual_aerial_visual_correspondence_not_address_join",
        "roofColor": 4558200,
        "source_sha256": "87536ec97e1ea76b5bdb4ba8e37b93431b55642d03108d727a0260b9f2cab6e5"
      }
    },
    {
      "id": "photo-context:25038",
      "source_id": 25038,
      "name": "교회 북동쪽 작은 지붕군 중앙북편",
      "source_path": "web/data/buildings.geojson",
      "source_feature_index": 5552,
      "polygons": [
        [
          [
            [
              65.826,
              122.264
            ],
            [
              65.639,
              115.497
            ],
            [
              61.083,
              115.611
            ],
            [
              61.179,
              122.49
            ],
            [
              65.826,
              122.264
            ]
          ]
        ]
      ],
      "height_m": 3.3,
      "height_status": "GIS_FLOORS_ESTIMATE",
      "height_source": {
        "kind": "gis_floors",
        "source_field": "flo",
        "source_value": 1.0,
        "floors": 1.0,
        "height_per_floor_m": 3.3,
        "source_note": "기존GIS층수×3.3m 추정; 원래층수0·결측의1보정여부구분불가,등록높이아님."
      },
      "photoReference": {
        "kind": "gis_context",
        "identity_status": "manual_aerial_visual_correspondence_not_address_join",
        "roofColor": 8628903,
        "source_sha256": "87536ec97e1ea76b5bdb4ba8e37b93431b55642d03108d727a0260b9f2cab6e5"
      }
    },
    {
      "id": "photo-context:25039",
      "source_id": 25039,
      "name": "교회 북동쪽 작은 지붕군 동편",
      "source_path": "web/data/buildings.geojson",
      "source_feature_index": 5553,
      "polygons": [
        [
          [
            [
              69.379,
              121.818
            ],
            [
              69.193,
              115.716
            ],
            [
              66.003,
              115.719
            ],
            [
              66.372,
              121.931
            ],
            [
              69.379,
              121.818
            ]
          ]
        ]
      ],
      "height_m": 3.3,
      "height_status": "GIS_FLOORS_ESTIMATE",
      "height_source": {
        "kind": "gis_floors",
        "source_field": "flo",
        "source_value": 1.0,
        "floors": 1.0,
        "height_per_floor_m": 3.3,
        "source_note": "기존GIS층수×3.3m 추정; 원래층수0·결측의1보정여부구분불가,등록높이아님."
      },
      "photoReference": {
        "kind": "gis_context",
        "identity_status": "manual_aerial_visual_correspondence_not_address_join",
        "roofColor": 8492955,
        "source_sha256": "87536ec97e1ea76b5bdb4ba8e37b93431b55642d03108d727a0260b9f2cab6e5"
      }
    },
    {
      "id": "photo-context:25040",
      "source_id": 25040,
      "name": "교회 북동쪽 작은 지붕군 서편",
      "source_path": "web/data/buildings.geojson",
      "source_feature_index": 5559,
      "polygons": [
        [
          [
            [
              57.437,
              114.837
            ],
            [
              52.516,
              114.73
            ],
            [
              53.069,
              122.828
            ],
            [
              58.172,
              122.492
            ],
            [
              57.711,
              114.837
            ],
            [
              57.437,
              114.837
            ]
          ]
        ]
      ],
      "height_m": 3.3,
      "height_status": "GIS_FLOORS_ESTIMATE",
      "height_source": {
        "kind": "gis_floors",
        "source_field": "flo",
        "source_value": 1.0,
        "floors": 1.0,
        "height_per_floor_m": 3.3,
        "source_note": "기존GIS층수×3.3m 추정; 원래층수0·결측의1보정여부구분불가,등록높이아님."
      },
      "photoReference": {
        "kind": "gis_context",
        "identity_status": "manual_aerial_visual_correspondence_not_address_join",
        "roofColor": 9283242,
        "source_sha256": "87536ec97e1ea76b5bdb4ba8e37b93431b55642d03108d727a0260b9f2cab6e5"
      }
    },
    {
      "id": "photo-context:25041",
      "source_id": 25041,
      "name": "교회 북동쪽 작은 지붕군 중앙남편",
      "source_path": "web/data/buildings.geojson",
      "source_feature_index": 5560,
      "polygons": [
        [
          [
            [
              67.186,
              113.388
            ],
            [
              66.909,
              107.73
            ],
            [
              69.096,
              107.728
            ],
            [
              69.185,
              105.288
            ],
            [
              60.893,
              105.405
            ],
            [
              61.446,
              113.503
            ],
            [
              67.186,
              113.388
            ]
          ]
        ]
      ],
      "height_m": 3.3,
      "height_status": "GIS_FLOORS_ESTIMATE",
      "height_source": {
        "kind": "gis_floors",
        "source_field": "flo",
        "source_value": 1.0,
        "floors": 1.0,
        "height_per_floor_m": 3.3,
        "source_note": "기존GIS층수×3.3m 추정; 원래층수0·결측의1보정여부구분불가,등록높이아님."
      },
      "photoReference": {
        "kind": "gis_context",
        "identity_status": "manual_aerial_visual_correspondence_not_address_join",
        "roofColor": 5545652,
        "source_sha256": "87536ec97e1ea76b5bdb4ba8e37b93431b55642d03108d727a0260b9f2cab6e5"
      }
    }
  ]
};
