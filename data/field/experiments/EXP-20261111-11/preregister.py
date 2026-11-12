import csv
import hashlib
import io
import json
import shutil
import subprocess
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
EXP = Path(__file__).resolve().parent


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    previous = json.loads((EXP.parent / 'EXP-20261111-10/product-before.json').read_text(encoding='utf8'))
    sources = {name: sha(ROOT / name) for name in previous['source_sha256']}
    assert sources == previous['source_sha256'], 'Source changed since EXP10; inspect before registration'
    state = {
        'created_at': datetime.now(UTC).isoformat(),
        'head': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip(),
        'origin_dev': subprocess.check_output(['git', 'rev-parse', 'origin/dev'], cwd=ROOT, text=True).strip(),
        'branch': subprocess.check_output(['git', 'branch', '--show-current'], cwd=ROOT, text=True).strip(),
        'source_sha256': sources,
        'remote_not_merged_to_keep_experiment_fixed': True,
        'remote_writes': False,
        'scope': 'Local synthetic-input preprocessing comparison only; fixed weights, scene, source and truth.'
    }
    (EXP / 'product-before.json').write_text(json.dumps(state, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    for name in sources:
        target = EXP / 'source-code' / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / name, target)
    for name in ('config.json', 'preprocessor_config.json'):
        target = EXP / 'model-config' / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(Path(r'C:\Users\aica_\AppData\Local\FireLane\models\segformer-b2-cityscapes') / name, target)
    index = ROOT / 'data/field/experiments/index.csv'
    raw = index.read_bytes()
    rows = list(csv.DictReader(io.StringIO(raw.decode('utf8'))))
    assert all(row['실험ID'] != EXP.name for row in rows)
    assert raw.endswith(b'\n')
    expected = ('180개 계획: 5카메라×2그림자×3입력영역×6전처리. 기존512 기준30개는 이전 예측과 변경픽셀0 기대; '
                '전체 결과·실패·미실행 보존. 동일 GT 영역에서 IoU/P/R/FP/FN과 추론시간 비교. 품질 합격선 없음; '
                '동일입력영역의 평균 IoU 상승 및 P/R 비하락 후보 탐색, 개별 시점 악화도 공개.')
    values = [EXP.name, '2026-11-11', 'Codex (사용자 요청)',
              '여러 입력 해상도와 비율이 3D 도로 영역 분할에 미치는 영향 비교', '진단', '튜닝용', '없음',
              '기존5시점×그림자ON/OFF; 벽/맨홀OFF 고정; full1080/crop810/crop540; square/native × width512/768/1024',
              '기하계산 (기존 3D 보이는 도로 GT; AI 입력에는 RGB만 사용)', expected, '', '',
              'EXP09의 실제 합성 촬영 재사용. 독립 현장 검증/폭/통행/KPI 아님. 모델 고정, 추가학습 없음. '
              '해상도별 모델 재사용·순차실행; 시간은 모델 준비 후 단계시간이며 전체 응답시간 아님. '
              '동일 가로폭의 square/native는 총 픽셀 수도 달라 순수 비율 효과로 단정하지 않음. '
              'FIRE_LANE_DATA 미지정; 보관 입력 직접사용. 제품소스와 원격은 변경하지 않음.',
              'data/field/experiments/' + EXP.name, '']
    buf = io.StringIO(newline='')
    csv.writer(buf, lineterminator='\n').writerow(values)
    with index.open('ab') as handle:
        handle.write(buf.getvalue().encode('utf8'))
    (EXP / 'index-before.sha256').write_text(hashlib.sha256(raw).hexdigest() + '\n', encoding='ascii')
    (EXP / 'inputs.md').write_text('''# EXP-20261111-11 사전 등록

등록 시점: ''' + state['created_at'] + '''

사용자 요청: 같은 3D 환경에서 여러 픽셀 크기와 비율로 도로 인식 방식을 비교한다.
종류: 진단 / 튜닝용 / KPI 없음. 실제 CCTV의 성능으로 확대 해석하지 않는다.

## 고정한 자료

- GCTV3-1, GCTV2-1, GCTV100-2, GCTV59-2, GCTV93-2의 기존 촬영 사진.
- 그림자 ON/OFF 두 조건. 벽과 맨홀은 OFF. 기존 5시점을 재사용하며 독립 사진 180장이 아니다.
- 각 원본 1920×1080에서 전체, 아래 810행, 아래 540행을 사용한다.
- 기존 보이는 도로 정답(GT)은 변경하지 않는다. RGB만 모델에 넣는다.
- 고정 SegFormer B2 모델·CPU·라벨 argmax·출력 보간·채점 방법을 유지한다.
- 제품 도구는 고정하고 실험에서 기존 추론 경로의 입력 크기만 조절한다. 모델을 한 번 로드해 재사용한다.

## 6가지 입력 설정과 실제 크기 (가로×세로)

| 설정 | 전체 1080 | 아래 810 | 아래 540 |
|---|---|---|---|
| square-512 | 512×512 | 512×512 | 512×512 |
| square-768 | 768×768 | 768×768 | 768×768 |
| square-1024 | 1024×1024 | 1024×1024 | 1024×1024 |
| native-512 | 512×288 | 512×216 | 512×144 |
| native-768 | 768×432 | 768×324 | 768×216 |
| native-1024 | 1024×576 | 1024×432 | 1024×288 |

총 5카메라×2그림자×3입력영역×6설정 = 180개 실제 추론을 계획한다.
비율은 1:1, 16:9, 64:27, 32:9다. square와 native는 같은 가로폭에서도 총 픽셀 수가 다르다.
따라서 그 차이는 입력 구성의 효과이며, 픽셀 수를 통제한 순수 종횡비 효과라고 주장하지 않는다.
전체 사진에 한해 square-768(768×768)과 native-1024(1024×576)는 둘 다 589,824픽셀이므로 같은 총 픽셀 수의 보조 비교를 함께 제공한다.
입력 영역을 고정한 채 크기를 비교하며, 영역을 바꾼 결과는 공통 아래810/540으로 맞춰 별도 비교한다.

## 실행 전 기대와 비교 방법

- 기존 square-512의 30개 결과를 먼저 새로 추론한다. 이전 19종 라벨과 변경 픽셀 0개면 나머지 150개를 진행한다.
- 30개 기준 중 하나라도 다르면 원인을 확인하고 나머지를 미실행으로 기록한다. 실패 슬롯을 대체하거나 지우지 않는다.
- 성공·실패·미실행의 합은 180으로 고정한다. 추가 warm-up 등이 있으면 별도 기록한다.
- 출력은 기존 최대 가로1024의 원본 비율로 복원하고 같은 GT를 사용한다. GT는 최근접 보간한다.
- 주비교는 같은 입력 영역 안의 6설정이며, 10사진을 같은 비중으로 평균한다. 그림자별 5사진과 개별 사진 결과도 공개한다.
- 보조비교는 원본의 동일 하단810·540 영역이다. 먼 도로를 평가에서 제외한 효과와 인식 변화를 구분한다.
- IoU, 정밀도, 재현율, TP/FP/FN/TN, 모델 단계시간과 전처리 포함 시간을 기록한다.
- 후보 조건은 같은 입력 영역의 평균 IoU가 기준보다 높고 정밀도·재현율이 모두 낮아지지 않는지 살핀다. 개별 시점 악화도 공개한다.
- 품질 합격선은 정하지 않았다. 실행·무결성 통과와 인식 개선 여부를 별도로 보고한다.
- CPU에서 순차 실행하며 초기 로딩 시간을 따로 기록한다. 한 번씩의 단계시간은 정식 전체 응답시간 KPI가 아니다.
- 실제 전처리 사진, 첫 기준·후보·악화 사례 사진, 회차별 예측과 기계 로그를 보관한다.

## 기준과 경계

검증계획서 §1.2·§5, PRD FL07·§5.5, experiment-recorder, MASTER §8·§12·§17을 확인했다.
사진 분석 담당과 3D 담당의 제품 코드를 바꾸는 대신, 요청한 실험 결과를 검토 가능한 자료로 남긴다.
원격 dev를 갱신해 관련 분할 도구의 차이 없음으로 확인했다. 기존 미커밋 작업과 실험을 유지하며 병합하지 않았다.
이슈 #350은 실험 기록 근거로 조회했으며, 원격 등록·댓글·커밋·푸시·배포는 하지 않는다.

## 실행 후 기록

- 관찰값:\x20
- 판정:\x20
''', encoding='utf8', newline='\n')
    print(json.dumps({'status': 'PREREGISTERED', 'experiment': EXP.name, 'planned': 180, 'source_files': len(sources)}))


if __name__ == '__main__':
    main()
