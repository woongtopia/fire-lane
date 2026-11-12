"""Preregister #440 paired captures without changing the shared product checkout."""
import csv
import hashlib
import io
import json
import subprocess
from datetime import UTC, datetime
from pathlib import Path

EXP = Path(__file__).resolve().parent
REPO = EXP.parents[3]
SNAPSHOT = Path(r'C:\Users\aica_\AppData\Local\Temp\firelane-issue440-20261112-dev')
COMMIT = '0f686e9d7483c8b5ad669637595a43e3e72e4b8d'


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def write(name, value):
    with (EXP / name).open('x', encoding='utf8', newline='\n') as stream:
        stream.write(json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def main():
    assert subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=SNAPSHOT).decode().strip() == COMMIT
    assert not subprocess.check_output(['git', 'status', '--porcelain', '--untracked-files=no'], cwd=SNAPSHOT).strip()
    index = REPO / 'data/field/experiments/index.csv'
    raw = index.read_bytes()
    records = list(csv.DictReader(io.StringIO(raw.decode('utf8'))))
    assert not any(row['실험ID'] == EXP.name for row in records)
    assert not (EXP / 'inputs.md').exists()
    sources = ['tools/serve.py', 'tools/segment_photo.py', 'tools/compare_scene3d_captures.py',
        'tools/estimate_photo_width.mjs', 'tools/prepare_scene3d.py', 'web/js/segmentation-preview.js',
        'web/js/road-minimum.js', 'web/js/road-roi.js', 'web/js/segmentation-line.js',
        'scene3d/vehicles/playground/main.js', 'scene3d/vehicles/playground/view.js',
        'scene3d/gis/roadside-walls.js', 'scene3d/gis/roadview-materials.js',
        'scene3d/gis/surface-materials.js', 'scene3d/lighting/time-of-day.js',
        'scene3d/lighting/capture-contract.js', 'scene3d/cctv/capture-frame.js']
    fingerprints = {p: sha(SNAPSHOT / p) for p in sources}
    for p in sources:
        dest = EXP / 'source-code' / p
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes((SNAPSHOT / p).read_bytes())
    for name in ('index.csv', 'results-summary.csv'):
        data = subprocess.check_output(['git', 'show', f'{COMMIT}:data/field/experiments/{name}'], cwd=REPO)
        (EXP / ('historical-' + name)).write_bytes(data)
    config = {'experiment_id': EXP.name, 'snapshot_repo': str(SNAPSHOT), 'snapshot_commit': COMMIT,
        'registered_at': datetime.now(UTC).isoformat(), 'original_repo': str(REPO),
        'python': r'C:\Users\aica_\AppData\Local\FireLane\photo-ai-venv\Scripts\python.exe',
        'server_python': str(REPO / '.venv/Scripts/python.exe'),
        'model_dir': r'C:\Users\aica_\AppData\Local\FireLane\models\segformer-b2-cityscapes',
        'phases': [{'id': 'walls', 'port': 8056, 'walls': True}, {'id': 'no-walls', 'port': 8057, 'walls': False}],
        'cases': [{'gctv': 3, 'direction': 1, 'camera': 'GCTV3-1'}, {'gctv': 4, 'direction': 4, 'camera': 'GCTV4-4'}],
        'planned_captures': 4, 'planned_inferences': 4, 'input_size': [512,512],
        'output_size': [1024,576], 'threads': 4, 'crop': False, 'extra_training': False,
        'capture_root': r'C:\Users\aica_\AppData\Local\Temp\firelane-issue440-20261112-captures',
        'source_sha256': fingerprints,
        'expectation': {'GCTV3-1': {'precision_min': .45, 'unadjusted_width_min_m': 4.5},
            'GCTV4-4': {'historical_precision': .759, 'historical_width_m': 11.53,
                         'issue_reference_precision': .75, 'issue_reference_width_m': 11.5,
                         'numeric_tolerance': None}},
        'historical_original_photos_available': False,
        'historical_geometry_equivalence_verified': False,
        'primary_scope': 'Fresh same-commit paired wall ON/OFF comparison; separate from historical replication or KPI.',
        'allowed_scene_difference': 'metadata.scene.roadside_walls; associated scene fingerprint only',
        'primary_width_metric': 'width_m before any 0.3m deduction; use exact GIS source reference width',
        'remote_writes': False}
    write('config.json', config)
    note = f'''# {EXP.name} — #440 정밀도·추정폭 추가 검증 사전등록

등록시각: {config['registered_at']} (실행일 한국시간 2026-11-12)

## 목적과 입력

사용자 요청에 따라 남은 검증 결과를 먼저 보고하고 댓글 요약·상세 MD·검증 사진을 보관한다.
원래 part/3d 작업에는 다른 개발과 미커밋 변경이 있어 그대로 보존한다.
최신 origin/dev 확인 커밋 `{COMMIT}`을 별도 worktree에 고정한다.
같은 GCTV3-1·GCTV4-4의 빈 도로, 기본 낮·맑음·기본 카메라로 벽 ON/OFF 두 조건씩 총4촬영한다.
맨홀 추가 없음, 기본 투영그림자 유지. 기존 적벽돌 벽을 기준으로 하며 흰 벽 실험과 다르다.
벽 OFF는 검증 서버가 main.js의 `roadsideWalls:integrated,` 한 곳을 `roadsideWalls:false,`로 응답하도록 한다.
응답 원본/변경본 바이트와 해시를 보존하고, 제품 작업 폴더와 고정 worktree 소스는 수정하지 않는다.

## 실행 전 기대값과 평가

- GCTV3-1 벽 OFF: 정밀도 45% 이상, 0.3m 차감 전 추정폭 4.5m 이상인지 확인.
- GCTV4-4: 벽 ON/OFF의 정밀도·폭 변화와 과거 75.9%/11.53m 대비 차이를 기록.
  이슈의 '75%·11.5m 수준 유지' 허용폭은 미정이므로 임의 허용오차를 만들어 합격 처리하지 않는다.
- 두 조건의 카메라·조명·날씨·객체·도로 입력을 대조하고 벽 설정과 이에 따른 장면 지문만 차이를 허용.
- 원본 RGB만 B2에 입력. 각 사진에 연결된 visible-road GT로 IoU/P/R 및 TP/FP/FN을 계산.
- 기존 segment_photo와 estimate_photo_width를 직접 사용. B2 고정 가중치·512×512 입력·CPU4스레드.
- 전체1920×1080 입력, 출력1024×576, crop·896후보·추가학습·폭판정상수 변경 없음.
- GIS 기준폭은 원자료의 정확한 값을 환산 입력으로 사용하며, 이 값을 독립 정답으로 재사용한 폭 KPI는 만들지 않음.
- 4촬영·4추론의 성공/실패/미실행을 모두 남기고 실패를 지우거나 유리한 사진만 선택하지 않음.
- 당시 e563b26d와 현재 고정 커밋의 분할/폭 핵심 코드는 동일함을 확인함.
- 과거 11/10 원본 PNG·GT·JSON은 다른 PC 보관으로 미확보. 새 ON/OFF 통제쌍과 과거 요약 비교를 구분함.

종류: 진단 / 튜닝용 / KPI 없음. 다른 장소·실제 CCTV·통행 가능 여부·현장 검증·dev 병합 완료가 아님.
원격 게시·팀원에게 메시지 전송·커밋·푸시·병합·배포는 실행하지 않는다. 전달 가능한 증거 묶음만 준비한다.

## 결과

- 관찰값:\x20
- 판정:\x20
'''
    (EXP / 'inputs.md').write_text(note, encoding='utf8', newline='\n')
    row = dict.fromkeys(records[0], '')
    row.update({'실험ID': EXP.name, '날짜': '2026-11-12', '담당': 'Codex (사용자 요청 로컬 검증)',
        '목적': '#440 지정 GCTV3-1·4-4의 벽ON/OFF 정밀도·추정폭 비교와 전달 자료 준비',
        '종류': '진단', '평가용/튜닝용': '튜닝용', 'KPI': '없음',
        '입력': '고정dev0f686e9;2카메라×벽ON/OFF;기본낮맑음빈도로;B2 512 CPU4;4촬영4추론',
        '정답출처': '기하계산 (각 사진의 보이는 도로 GT; GIS 폭은 환산 입력만)',
        '기대값': '3-1 벽OFF 정밀도>=45%·차감전폭>=4.5m;4-4 변화량과과거75.9%/11.53m비교(허용폭미정). 조건·모델·소스고정검증;실패보존.',
        '특이사항': '과거PNG/GT/JSON미확보로과거완전재현미확인.새벽ON/OFF만통제쌍.현재제품소스보존;원격게시/병합전사용자보고.범위및실패원자료보존.',
        '원자료폴더': f'data/field/experiments/{EXP.name}'})
    stream = io.StringIO(newline='')
    csv.DictWriter(stream, fieldnames=list(row), lineterminator='\n').writerow(row)
    assert index.read_bytes() == raw, 'Index changed during preregistration; preserve other work'
    with index.open('ab') as out:
        out.write(stream.getvalue().encode('utf8'))
    assert index.read_bytes() == raw + stream.getvalue().encode('utf8')
    write('registration.json', {'index_before_sha256': hashlib.sha256(raw).hexdigest(), 'row': row,
        'source_commit': COMMIT, 'source_files': len(sources), 'registered_before_capture': True})
    print(json.dumps({'status': 'REGISTERED', 'experiment_id': EXP.name, 'planned_captures': 4, 'planned_inferences': 4}))


if __name__ == '__main__':
    main()
