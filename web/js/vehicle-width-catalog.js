/**
 * Manufacturer nominal-width samples, checked on 2026-09-22.
 * Groups are project sample groups, not legal vehicle classes or a classifier.
 * Derive the representative width from the sample median; min/max describe only
 * these samples, not class-wide limits, confidence bounds, or safety margins.
 * Manufacturer images and brochure prose are not reproduced here.
 * manufacturer_overall_unspecified means the source says overall width but
 * does not explicitly establish whether mirrors are included. Never interpret
 * it as a verified mirror-to-mirror clearance measurement.
 */
export const VEHICLE_WIDTH_CATALOG = {
  version: '2026-09-22',
  profiles: [
    {
      id: 'compact_sedan',
      label: '준중형 세단 표본',
      samples: [
        {
          model: '현대 더 뉴 아반떼 (2023.03)',
          generation: '2023.03 공개형',
          width_mm: 1825,
          source_url: 'https://www.hyundai.com/kr/ko/brand/brandstory/model/avante-history/2023-the-new-avante',
          source_title: '현대자동차 2023 Avante — 더 뉴 아반떼 제원',
          width_basis: 'manufacturer_overall_unspecified',
          checked_on: '2026-09-22',
        },
        {
          model: '기아 올 뉴 K3 (2018)',
          generation: '2세대, 2018 공개형',
          width_mm: 1800,
          source_url: 'https://worldwide.kia.com/ko/brand/our-brand/heritage/vehicles/all-new-k3',
          source_title: '기아 헤리티지 아카이브 — 올 뉴 K3 제원',
          width_basis: 'manufacturer_overall_unspecified',
          checked_on: '2026-09-22',
        },
      ],
      note: '법적 차급이 아닌 프로젝트 표본 그룹입니다. 대표값은 아래 모델 전폭의 중앙값이며 최솟값·최댓값은 이 표본에만 해당합니다. 미러 포함 여부는 출처에서 확인되지 않았습니다.',
    },
    {
      id: 'midsize_sedan',
      label: '중형 세단 표본',
      samples: [
        {
          model: '현대 쏘나타 디 엣지 (2023.05)',
          generation: '2023.05 공개형',
          width_mm: 1860,
          source_url: 'https://www.hyundai.com/kr/ko/brand/brandstory/model/sonata-history/2023-sonata-the-edge',
          source_title: '현대자동차 2023 Sonata The Edge — 쏘나타 제원',
          width_basis: 'manufacturer_overall_unspecified',
          checked_on: '2026-09-22',
        },
        {
          model: '기아 K5 (2027년형)',
          generation: '공식 제원 페이지의 The 2027 K5',
          width_mm: 1860,
          source_url: 'https://www.kia.com/kr/vehicles/k5/specification',
          source_title: '기아 The 2027 K5 — 모델 제원',
          width_basis: 'manufacturer_overall_unspecified',
          checked_on: '2026-09-22',
        },
      ],
      note: '법적 차급이 아닌 프로젝트 표본 그룹입니다. 두 표본의 전폭이 같아도 모든 중형차의 폭이 같거나 추정 오차가 0이라는 뜻은 아닙니다. 미러 포함 여부는 출처에서 확인되지 않았습니다.',
    },
    {
      id: 'large_sedan',
      label: '준대형·대형 세단 표본',
      samples: [
        {
          model: '현대 디 올 뉴 그랜저 (2022.11)',
          generation: '2022.11 공개형',
          width_mm: 1880,
          source_url: 'https://www.hyundai.com/kr/ko/brand/brandstory/heritage/2022-the-all-new-grandeur',
          source_title: '현대자동차 2022 The all-new GRANDEUR — 그랜저 제원',
          width_basis: 'manufacturer_overall_unspecified',
          checked_on: '2026-09-22',
        },
        {
          model: '기아 K8 (2027년형)',
          generation: '공식 제원 페이지의 The 2027 K8',
          width_mm: 1880,
          source_url: 'https://www.kia.com/kr/vehicles/k8/specification',
          source_title: '기아 The 2027 K8 — 상세 제원',
          width_basis: 'manufacturer_overall_unspecified',
          checked_on: '2026-09-22',
        },
        {
          model: '기아 K9 (2026년형)',
          generation: '공식 제원 페이지의 The 2026 K9',
          width_mm: 1915,
          source_url: 'https://www.kia.com/kr/vehicles/k9/specification',
          source_title: '기아 The 2026 K9 — 모델 제원',
          width_basis: 'manufacturer_overall_unspecified',
          checked_on: '2026-09-22',
        },
      ],
      note: '준대형과 대형 일부 모델을 묶은 프로젝트 표본 그룹이며 법적 차급이 아닙니다. 표본 범위는 전체 차급의 한계나 안전 하한이 아닙니다. 미러 포함 여부는 출처에서 확인되지 않았습니다.',
    },
  ],
};
