"""Pre-register EXP13; prepare real archived photos, references and unchanged sources."""
import csv
import hashlib
import io
import json
import shutil
import subprocess
from datetime import UTC, datetime
from pathlib import Path

EXP = Path(__file__).resolve().parent
OLD = EXP.parent / 'EXP-20261111-12'
ROOT = EXP.parents[3]


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def dump(path, value):
    Path(path).write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + '\n', encoding='utf8', newline='\n')


def main():
    assert not (EXP / 'catalog.json').exists()
    old = json.loads((OLD / 'catalog.json').read_text(encoding='utf8'))
    previous_result = json.loads((OLD / 'attempt-01/results.json').read_text(encoding='utf8'))
    assert previous_result['status'] == 'EVALUATED'
    rows = previous_result['results']
    variants = [dict(id='square-512', mode='square', width=512, height=512),
                dict(id='native-768', mode='native', width=768, height=432),
                dict(id='native-896', mode='native', width=896, height=504),
                dict(id='native-1024', mode='native', width=1024, height=576),
                dict(id='square-1024', mode='square', width=1024, height=1024)]
    copies = []

    def copy(source, relative):
        source = Path(source)
        target = EXP / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        assert not target.exists()
        shutil.copy2(source, target)
        assert sha(source) == sha(target)
        copies.append(dict(source=str(source), saved=relative.as_posix(), sha256=sha(target)))
        return str(target)

    cases = []
    for original in old['cases']:
        if original['crop_height'] != 1080:
            continue
        case = json.loads(json.dumps(original))
        for key, filename in original['input'].items():
            case['input'][key] = copy(filename, Path('inputs') / case['id'] / Path(filename).name)
        case['original_input'] = {k: case['input'][k] for k in ('image', 'ground_truth', 'sidecar')}
        case['variant_input_sizes'] = {v['id']: {'width': v['width'], 'height': v['height']} for v in variants}
        case['references'] = {}
        for variant in variants:
            if variant['id'] == 'native-896':
                continue
            r = next(r for r in rows if r['case_id'] == case['id'] and r['variant_id'] == variant['id'])
            target = copy(r['prediction_path'], Path('inputs') / case['id'] / 'references' / (variant['id'] + '.json'))
            case['references'][variant['id']] = {'prediction': target, 'sha256': sha(target),
                'source': r['prediction_path'], 'previous_labels_sha256': r['labels_sha256'],
                'previous_road_sha256': r['road_sha256'], 'previous_metrics': r['metrics']}
        cases.append(case)
    assert len(cases) == 10 and len(copies) == 80
    catalog = {k: old[k] for k in ('model_dir', 'python', 'expected_model', 'model_identity', 'model_files_sha256')}
    catalog.update(experiment_id=EXP.name, variants=variants, cases=cases, repeats=3,
        warmup_case_id='shadow-on_GCTV100-2_full1080', planned_measured_runs=150, planned_warmup_runs=5,
        order='round 0..2; case 0..9; rotate variants left by (case_index+round_index)%5',
        timing_scope='processor call (includes RGB observation copy) + existing inference_seconds; excludes hashes, GT, file IO and model load',
        reused_engine={'path': str(OLD / 'runner.py'), 'sha256': sha(OLD / 'runner.py')},
        previous_result={'path': str(OLD / 'attempt-01/results.json'), 'sha256': sha(OLD / 'attempt-01/results.json')})
    dump(EXP / 'catalog.json', catalog)
    dump(EXP / 'source-copy-map.json', copies)
    for name in ('runner.py', 'evaluate.py', 'catalog.json', 'evaluation-attempt-01/comparison-summary.json'):
        copy(OLD / name, Path('source-code/data/field/experiments/EXP-20261111-12') / name)
    before = json.loads((OLD / 'product-before.json').read_text(encoding='utf8'))
    assert all(sha(ROOT / k) == v for k, v in before['source_sha256'].items())
    before.update(created_at=datetime.now(UTC).isoformat(),
        head=subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip(),
        origin_dev=subprocess.check_output(['git', 'rev-parse', 'origin/dev'], cwd=ROOT, text=True).strip(),
        scope='Local speed-quality trade-off experiment; no product/model/numeric-setting change')
    dump(EXP / 'product-before.json', before)
    for name in before['source_sha256']:
        copy(ROOT / name, Path('source-code') / name)
    for name in ('config.json', 'preprocessor_config.json'):
        copy(Path(catalog['model_dir']) / name, Path('model-config') / name)
    dump(EXP / 'source-copy-map.json', copies)
    index = ROOT / 'data/field/experiments/index.csv'
    raw = index.read_bytes()
    records = list(csv.DictReader(io.StringIO(raw.decode('utf8'))))
    assert not any(r['실험ID'] == EXP.name for r in records) and raw.endswith(b'\n')
    expected = '측정150(10사진×5설정×3회)+예열5를 분리. 기존4설정 이전19라벨일치·모든설정 반복라벨일치 기대. 속도median/p95/IQR·사진10개 품질·개별악화 비교; 임의가중합/새제품시간문턱 없음.'
    values = [EXP.name, '2026-11-11', 'Codex (사용자 요청)', '도로 인식 품질과 로컬 CPU 속도를 함께 고려한 중간 입력 설정 탐색',
              '진단', '튜닝용', '없음', '전체1920×1080 10사진; square512/native768/native896/native1024/square1024; 3반복·균형순서; 예열5별도',
              '기하계산 (기존 보이는 도로 GT; RGB만 모델 입력)', expected, '', '',
              '기존 합성5시점×그림자ON/OFF 재사용; 벽/맨홀OFF. 품질표본10과속도표본30/설정 구분. 모델1회로드·기존CPU설정유지. 단계시간이며GIS전체5초KPI아님. 이전실험/제품/원격변경없음.',
              'data/field/experiments/' + EXP.name, '']
    buf = io.StringIO(newline='')
    csv.writer(buf, lineterminator='\n').writerow(values)
    with index.open('ab') as handle:
        handle.write(buf.getvalue().encode('utf8'))
    (EXP / 'index-before.sha256').write_text(hashlib.sha256(raw).hexdigest() + '\n', encoding='ascii')
    (EXP / 'inputs.md').write_text('''# EXP-20261111-13 — 속도와 도로 인식 품질 절충 사전 등록

등록 시점: ''' + before['created_at'] + '''

사용자 요청: 속도를 포함해 중간에 있는 입력 방식을 찾는다. 진단·튜닝용이며 제품 설정 변경이나 실제 CCTV 검증은 아니다.

## 입력과 고정 조건

기존 GCTV3-1, GCTV2-1, GCTV100-2, GCTV59-2, GCTV93-2의 그림자 ON/OFF 사진 10장을 사용한다. 벽·맨홀은 OFF다.
사진은 자르지 않은 1920×1080이고, 같은 보이는 도로 GT를 1024×576으로 최근접 축소해 채점한다.
원본/GT/모델 가중치/라벨 argmax/보간/CPU 수치 설정은 고정한다. 기존 EXP12 InferenceEngine.infer를 직접 재사용한다.

| 설정 | 실제 AI 입력 | 역할 |
|---|---|---|
| square-512 | 512×512 | 현재 기준 |
| native-768 | 768×432 | 빠른 절충 후보 |
| native-896 | 896×504 | 새 중간 후보; 품질을 미리 가정하지 않음 |
| native-1024 | 1024×576 | 기존 품질·속도 절충 후보 |
| square-1024 | 1024×1024 | 기존 높은 품질·느린 속도의 비교 기준 |

native512는 앞선 자료에서 품질이 기준보다 낮아 제외했다. square768은 앞선 단회 측정에서 native1024와 시간은 비슷하고 IoU/정밀도는 낮았다.
다만 square768의 재현율이 더 높고 이전 속도는 단회이므로 확정 열위라고 단정하지 않는다. 이번은 유망한 중간 후보 부분집합이며 모든 설정의 최적해 탐색은 아니다.

## 실행 전 고정한 방법

- 모델을 한 번 로드하고 사진을 메모리에 준비한다. 각 설정마다 GCTV100-2 그림자 ON으로 예열 1회, 총 5회를 별도 기록한다.
- 실제 측정은 10사진×5설정×3회 = 150회다. 예열5와 측정150의 성공·실패·미실행·실제 forward 분모를 분리한다.
- 각 회차의 사진 순서는 고정한다. 사진마다 설정 순서는 (사진 인덱스+회차 인덱스)%5만큼 순환한다. 각 설정은 각 순서 위치에 총6회씩 놓인다.
- 추론을 자동 재시도하거나 실패 번호를 대체하지 않는다. 예열 실패 설정의 측정은 미실행으로 남기며 다른 설정은 보존한다.
- 기존4설정은 EXP12의 같은 사진·입력 설정 19라벨과 완전 일치를 기대한다. 새896은 각 사진의 첫 측정과 나머지 두 번을 비교한다.
- 입력/모델/코드 지문이나 라벨이 달라지면 원인을 드러내고 나머지 측정을 중단한다.
- 반복 결과가 같을 때 품질은 사진별 1개, 총10개를 동일 가중치로 평균한다. 반복30회를 독립 사진30장이라고 부르지 않는다.
- 각 설정의 시간30개에서 중앙값·평균·최소·최대·p95(linear)·IQR을 기록한다. 사진별3회 중앙값의 paired 속도비, 회차별 평균도 공개한다.
- 시간은 processor 호출과 기존 forward→logits보간→argmax를 직접 잰 값의 합이다. processor에는 실제 RGB 관찰용 복사가 포함된다.
- 모델 로드·사진 디코딩·해시·GT 채점·PNG/JSON 저장은 위 측정에서 제외하고 준비/전체실험 시간을 별도 기록한다. 합산 단계시간이며 서비스 전체 응답시간이 아니다.
- 학습·정밀도 축소·스레드 조절·GPU 전환·모델 변경은 하지 않는다. CPU 환경과 수치 설정을 관찰해 기록한다.

## 판단 기준

품질(IoU 높음)과 반복 중앙값 시간(낮음)의 비지배 후보를 제시한다. 임의의 가중합 점수나 새 시간 합격선을 만들지 않는다.
정밀도·재현율의 평균 변화와 사진별 악화를 별도로 공개한다. 기존 3지표 비하락 조건은 별도 표시하며, 속도 절충 후보와 혼동하지 않는다.
현재512와 비교해 더 많은 시간을 쓰는 대가, 품질기준1024와 비교해 줄인 시간·잃은 품질을 수치로 설명한다.
기존 EXP12 단회 시간은 참고로만 표시하고 새 반복측정 시간과 섞어 평균하지 않는다.
필수 사진은 GCTV100-2 ON/OFF, GCTV59-2 ON의 원본+5설정이며, 전체 카메라의 개별 수치도 제공한다.

## 근거와 범위

PRD §5.5·검증계획서 §1.2~1.3·실험 기록 지침·MASTER §17을 확인했다. 이번 단계시간으로 GIS 전체5초 KPI를 통과 처리하지 않는다.
예열과 반복 관측을 구분하는 참고: [PyTorch Benchmark](https://docs.pytorch.org/tutorials/recipes/recipes/benchmark.html).
FIRE_LANE_DATA는 미지정이며 보관 원자료를 직접 사용한다. part/3d의 기존 변경을 보존하고 origin/dev의 관련 실행 코드 차이 없음으로 확인했다.
원격 작업·커밋·푸시·배포는 하지 않는다. 사진·MD·증거 목록은 기존 바탕화면 검증 폴더의 새 하위 폴더에 보관한다.

## 실행 후 기록

- 관찰값:\x20
- 판정:\x20
''', encoding='utf8', newline='\n')
    print(json.dumps({'status': 'PREREGISTERED', 'experiment_id': EXP.name, 'cases': len(cases),
                      'measured': 150, 'warmup': 5, 'copied_files': len(copies), 'catalog_sha256': sha(EXP / 'catalog.json')}))


if __name__ == '__main__':
    main()
