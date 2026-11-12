"""Finish the requested report and preserve a portable evidence package; no remote writes."""
import csv
import hashlib
import io
import json
import re
import shutil
from datetime import UTC, datetime
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parent
DEST = Path('C:/Users/aica_/Desktop/파이어레인검증/2026-11-12_이슈440_정밀도_추정폭_검증')
SUMMARY = json.loads((ROOT / 'evaluation-attempt-01/comparison-summary.json').read_text(encoding='utf8'))
REVIEW = json.loads((ROOT / 'independent-review.json').read_text(encoding='utf8'))
assert SUMMARY['status'] == 'EVALUATED' and REVIEW['status'] == 'PASS'
assert SUMMARY['forward_count'] == 4 and REVIEW['total_checks'] == 1906
assert not DEST.exists(), 'Preserve existing packages; choose a fresh destination.'

def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

for reviewed in REVIEW['reviewed_artifacts'].values():
    assert sha(Path(reviewed['path'])) == reviewed['sha256'], 'Reviewed source changed: ' + reviewed['path']

def body(prefix=''):
    def link(label, path):
        return f'[{label}]({prefix}{path})'
    text = '''# 이슈 #440 추가 검증 — 지정 카메라의 정밀도·추정폭

2026-11-12 · EXP-20261112-02 · [GitHub #440](https://github.com/woongtopia/fire-lane/issues/440)

## 결과부터

**벽을 끄면 두 카메라 모두 도로 정밀도는 좋아졌습니다. 하지만 GCTV4-4의 추정폭이 크게 줄어, 전체 개선 완료로 볼 수 없습니다.**

- **GCTV3-1:** 정밀도 39.21→45.04%, 추정폭 4.13→4.61m. 이슈의 정밀도 45% 이상·폭 4.5m 이상을 모두 충족했습니다. 다만 정밀도는 기준보다 **0.0388%p** 높아 여유가 작습니다.
- **GCTV4-4:** 정밀도 76.01→83.08%로 개선됐지만, 추정폭은 11.50→7.38m로 약 4.12m 줄었습니다. **11.5m 수준 유지로 보고하지 않습니다.**
- 지정 코드 검사 18개와 모듈 연결 검사는 통과했습니다. 저장 결과를 다른 계산으로 확인한 독립 검산도 통과했습니다.
- 이 결과는 로컬 실험입니다. 정식 개선안 확정·dev 반영·현장 폭 정확도 검증은 완료하지 않았습니다.

## 이번에 적용한 방법과 조건

이슈의 **1번 ‘6m 미만 도로에 생성되는 경계 벽 끄기’**를 시험했습니다. 원래 벽이 있는 장면과 벽만 끈 장면을 각각 새로 촬영했습니다. 벽을 끄면 벽의 가림과 그림자도 함께 없어집니다. 따라서 순수한 벽 색상만 비교한 실험은 아닙니다.

| 항목 | 조건 |
|---|---|
| 기준 소스 | 실행 시작 때 가져온 origin/dev `0f686e9d7483c8b5ad669637595a43e3e72e4b8d`의 별도 검증 사본 |
| 원래 작업 폴더 | part/3d, 다른 작업과 미커밋 변경을 보존 |
| 비교 | GCTV3-1·GCTV4-4 × 적벽돌 경계 벽 ON/OFF = 총 4장 |
| 고정 조건 | 빈 도로, 낮, 맑음, 기본 카메라 높이 5m·기울기 20°·가로 시야각 60° |
| 그림자·맨홀 | 기본 그림자 설정 ON, 추가 맨홀 없음 |
| 사진 범위 | 1920×1080 전체 사진. 하단 810/540 잘라내기는 사용하지 않음 |
| AI | 기존 SegFormer B2, 입력 512×512, 출력 1024×576, CPU 4스레드 |
| 폭 | 원래 `tools/estimate_photo_width.mjs`, GIS 기준폭 3-1=5.08m / 4-4=12.94m |
| 기대값 기록 | 촬영 전에 실험 대장과 inputs.md에 등록 |

검증 서버가 `main.js`의 `roadsideWalls:integrated,` 한 곳만 `roadsideWalls:false,`로 응답하도록 했습니다. 변경 전후 응답 코드와 SHA-256을 보관했습니다. 고정 사본의 제품 파일·모델·폭 계산식은 변경하지 않았습니다. 앞서 비교한 **896×504는 절충 후보**이며, 이번에는 이슈와 비교할 수 있도록 기존 512×512를 사용했습니다. 이번 4회로 속도를 다시 순위 매기지는 않았습니다.

## 측정 결과

아래 %는 **사진 전체의 도로 픽셀 분류 점수**입니다. 모델이 말하는 확신 확률이 아닙니다. 추정폭은 **0.3m 여유를 차감하기 전** 값입니다.

| 카메라 | 경계 벽 | IoU | 정밀도 | 재현율 | 추정폭 | 판단 |
|---|---|---:|---:|---:|---:|---|
'''
    for camera in ('GCTV3-1', 'GCTV4-4'):
        for phase in ('walls', 'no-walls'):
            row = next(r for r in SUMMARY['results'] if r['camera'] == camera and r['phase'] == phase)
            m, w = row['metrics'], row['width_result']
            decision = ('두 수치 기준 통과' if phase == 'no-walls' else '기준 미달') if camera == 'GCTV3-1' else ('폭 유지 확인 못함' if phase == 'no-walls' else '새 기준 사진')
            text += f"| {camera} | {'ON' if phase == 'walls' else 'OFF'} | {m['iou']*100:.2f}% | {m['precision']*100:.2f}% | {m['recall']*100:.2f}% | {w['width_m']:.3f}m | {decision} |\n"
    text += '''
판정에는 반올림 전 값을 사용했습니다. 4-4의 ‘75%·11.5m 수준 유지’에는 허용 오차가 정의돼 있지 않아 평가기의 공식 상태는 `NOT_DECIDED`입니다. 그렇더라도 11.499→7.380m 감소를 ‘유지 성공’으로 적지는 않습니다.

### IoU·정밀도·재현율을 쉽게 읽는 방법

| 이름 | 짧은 뜻 | 높으면 무엇이 좋은가 |
|---|---|---|
| 정밀도 | **AI가 도로라고 칠한 곳 중 진짜 도로의 비율** | 벽·도로 밖 땅을 도로로 잘못 칠한 부분이 상대적으로 적음 |
| 재현율 | **진짜 도로 중 AI가 찾아낸 비율** | 도로를 놓친 부분이 적음 |
| IoU | **AI 영역과 정답 영역을 합친 전체 중, 둘 다 도로인 부분의 비율** | 너무 넓게 칠한 오류와 놓친 오류가 함께 적음 |

예를 들어 진짜 도로가 100픽셀인데 AI가 150픽셀을 도로로 칠하고, 그중 90픽셀이 진짜 도로라면: 맞춤 90·과검출 60·누락 10입니다. **정밀도 60%(90/150), 재현율 90%(90/100), IoU 56.25%(90/160)**가 됩니다. 같은 사진이라도 세 숫자가 다른 이유입니다.

이번 점수도 사람이 임의로 올린 수치가 아닙니다. 3D 기하에서 만든 각 사진의 ‘보이는 도로’ 정답 마스크를 1024×576으로 최근접 축소한 뒤 AI 결과와 픽셀별로 비교했습니다. AI에는 원본 RGB만 넣고 정답 마스크는 입력하지 않았습니다. 벽에 가려진 도로는 보이는 도로 정답에서 빠지므로 ON/OFF는 각각 자신의 정답 마스크로 채점합니다. ‘정답’은 이 합성 장면의 기하 기준이며 현장 실측값을 뜻하지 않습니다.

| 사진 | 조건 | 맞춤 TP | 과검출 FP | 놓침 FN |
|---|---|---:|---:|---:|
'''
    for row in SUMMARY['results']:
        m = row['metrics']
        text += f"| {row['camera']} | {row['phase']} | {m['true_positive']:,} | {m['false_positive']:,} | {m['false_negative']:,} |\n"
    text += '''
정밀도=TP/(TP+FP), 재현율=TP/(TP+FN), IoU=TP/(TP+FP+FN). 3-1 벽 OFF도 정밀도가 45.04%이므로 **AI가 도로로 칠한 부분의 절반 이상은 여전히 도로 밖**입니다. 기준 통과와 충분한 정확도 확보는 구분해야 합니다.

## 왜 정밀도가 좋아졌는데 4-4 폭은 줄었나

기존 폭 도구는 AI 결과에서 자동으로 측정 영역(ROI)을 잡고, 이어진 통로의 가장 좁은 비율에 GIS 기준폭을 곱합니다. **사진 전체 분류 점수와 특정 측정선의 폭은 서로 다른 측정값**입니다.

4-4에서 기록된 변화는 다음과 같습니다.

| 항목 | 벽 ON | 벽 OFF |
|---|---:|---:|
| 병목 측정선의 세로 위치, 사진 위쪽=0 | 207.19px | 70.31px |
| 측정선에서 남은 폭의 비율 | 88.8642% | 57.0357% |
| GIS 기준폭 × 위 비율 | 11.499m | 7.380m |
| 여러 완주 통로 후보 | 없음 | 있음 |

**벽 OFF에서는 더 먼 사진 상단의 다른 위치가 병목으로 선택됐습니다.** ROI 상단 자체는 양쪽 모두 y=68.44px이며, 그 안에서 선택된 병목선이 달라졌습니다. 같은 단면의 물리적 도로 폭을 전후로 실측한 결과가 아닙니다. 아래 비교 사진의 보라색 측정 영역과 하늘색 측정선에서 위치 차이를 볼 수 있습니다. OFF의 해당 상단 행에서는 AI가 일부 픽셀을 기둥(pole)으로 분류해 도로 구간이 갈라진 것이 확인됐습니다. 이 분류가 실제 물체를 올바르게 반영했는지와 벽 제거가 영향을 준 세부 경로는 별도 검증이 필요합니다. 판정 규칙이나 숫자를 바꿔 이번 결과를 맞추지 않았습니다.

폭 결과는 `human_confirmed=false`, `review_required=true`, `passability=null`인 자동 초안입니다. GIS 폭도 계산의 입력이므로, 다시 정답으로 삼아 독립적인 폭 정확도 KPI를 만들지 않았습니다. ROI 규칙 조정은 이슈 #440 본문에서 후속 범위로 구분한 작업입니다.

## 검증 사진

각 사진은 위=벽 ON, 아래=벽 OFF입니다. 왼쪽부터 원본·정답 마스크·AI 오류·폭 측정선입니다. **초록=맞게 찾은 도로, 빨강=도로 밖을 도로로 판단, 파랑=놓친 도로**입니다. 정답 마스크는 흰색=보이는 도로입니다.

'''
    for camera in ('GCTV3-1', 'GCTV4-4'):
        text += f'![{camera} 벽 전후 비교]({prefix}evaluation-attempt-01/{camera}-comparison.png)\n\n'
    text += '''## 검사 결과와 완료 조건

| 검사 | 실제 결과 |
|---|---|
| 촬영·모델 실행 | 계획 4장 / 촬영 4장 / 실제 추론 4회 / 실패 0 / 미실행 0 |
| 입력 조건 | 카메라·날씨·조명·배치 등 동일, 벽 설정·장면 지문·촬영시각 차이만 허용 |
| 무결성 | 원본/정답/결과 연결, 모델·고정 소스 실행 전후 SHA 일치 |
| 독립 검산 | 저장 RLE를 별도로 풀어 4장 지표 재계산, 원형 폭 도구 4건 재계산 일치. 1,906검사 통과. 모델 재추론 0 |
| `node tools/js_graph_check.mjs scene3d` | 106모듈, import 221, 미해결 0, 순환 0, exit 0 |
| `node --test scene3d/gis/roadside-walls.test.mjs scene3d/gis/roadview-materials.test.mjs` | 18개 통과, 실패 0, 건너뜀 0, exit 0 |
| 실험 보조 코드 검사 | 촬영 검사 4개 + 조건·판정 회귀 검사 2개 통과 |
| 브라우저 | 두 조건 모두 촬영 API 201, 처리되지 않은 JS 예외 0 |

브라우저 경고·리소스 오류를 숨기지 않았습니다. 양쪽 모두 `/favicon.ico`·`/scene3d/deployment.json` 404와 Three.js의 PCFSoftShadowMap→PCFShadowMap 대체 경고가 있었습니다. 촬영은 성공했고 동일 경고 조건으로 비교했습니다. AI 실행 중 기존 processor 설정의 `feature_extractor_type`·`reduce_labels` 인수가 무시된다는 경고도 있었습니다. 기존 모델 경로를 그대로 썼으며 이를 해결했다고 보고하지 않습니다.

이번 검증용 서버 8056·8057만 종료했습니다. 기존 사용자 서버 8050은 유지됐고 종료 후 HTTP 200을 확인했습니다.

| #440 체크 항목 | 현재 판단 |
|---|---|
| 1. 적용 방법 기록 | GitHub에서 이미 체크됨. 이번 추가 실험은 방법 1이며 로컬 검증 서버에만 적용 |
| 2. 지정 카메라 정밀도·폭 기대 결과 | **미완료 유지.** 3-1 수치 충족, 4-4 폭 유지 확인 못함 |
| 3. 촬영·전달·같은 도구 비교·실험 대장 | **로컬 촬영·분석·대장 기록 완료.** PNG/GT/JSON 전달 묶음 준비. 재웅에게 직접 전달하거나 확인받지는 않았으므로 전체 체크 보류 |
| 4. 관련 검사 | GitHub에서 이미 체크됨. 이번 고정 dev에서도 위 검사 재확인 |
| 5. 목표 dev 반영 | 미완료. 코드 커밋·푸시·PR·병합하지 않음 |

체크 상태는 2026-11-12 조회한 이슈 본문 기준입니다. 이번 작업에서는 GitHub 게시·체크 변경을 하지 않았습니다. 새로 전체 완료 체크할 항목은 없습니다.

## 재현 범위와 남은 일

11/10의 원본 PNG·GT·JSON은 다른 PC에 있어 확보하지 못했습니다. 당시 요약값(3-1 정밀도 39.2%·4.13m, 4-4 75.9%·11.53m)은 참고자료이며 이번 사진과 동일하다고 확정하지 않았습니다. **이번 새 벽 ON/OFF 네 장끼리의 비교**가 직접적인 근거입니다. 과거와 현재의 분할·폭 핵심 도구 코드는 같음을 확인했습니다.

현재 자료는 합성 장면 진단·튜닝용입니다. 다른 장소·실제 CCTV·시야각·실차 통행으로 일반화할 수 없고, 동일 4장의 결과만으로 안정성이나 독립 평가 성능을 보장하지 않습니다. 다음 판단은 **4-4의 측정 영역·병목 선택 원인을 확인한 뒤 개선안을 정하는 것**입니다. ROI 조정이 필요하면 #440 장면 수정과 구분하고 담당자 합의를 거쳐야 합니다.

## 원자료와 실행 근거

'''
    for row in SUMMARY['results']:
        cam = row['camera']
        directory = f"{row['phase']}/original/GCTV{cam[4]}"
        pred = f"inference-attempt-01/{row['id']}"
        text += f"- {cam} {row['phase']}: " + ' · '.join([
            link('원본 PNG', f'{directory}/{cam}_0001.png'),
            link('정답 GT', f'{directory}/{cam}_0001_road_mask.png'),
            link('촬영 JSON', f'{directory}/{cam}_0001.json'),
            link('AI 결과', f'{pred}/prediction.json'),
            link('폭·ROI·측정선', f'{pred}/width.json')]) + '\n'
    text += '\n' + ' · '.join(link(label, path) for label, path in [
        ('사전 기대값','inputs.md'),('실험 설정','config.json'),('전체 계산 결과','evaluation-attempt-01/comparison-summary.json'),
        ('독립 검산','independent-review.json'),('코드 검사','checks/js-import-graph.log'),
        ('18개 검사','checks/roadside-walls-and-roadview-materials.log'),('조회한 이슈 본문','issue440-snapshot.json'),
        ('실험 대장 해당 행','index-entry.csv')]) + '\n'
    text += '\n모델: `nvidia/segformer-b2-finetuned-cityscapes-1024-1024`, revision `0c7deb3b8c00f93d13c5e2d69763810e2114df0d`, 가중치 SHA-256 `9da37afadcec53d31c5f5c5c8a4eedd6b9d04f89bd1a31c7794c56599a97a550`. 실제 런타임·모델 파일 지문·원형 명령은 `inference-attempt-01/runner-results.json`에 있습니다.\n'
    return text

SHORT = '''#440의 남은 지정 카메라 검증을 진행했습니다(최신 dev 고정본, 벽 ON/OFF, 기본 B2 입력).

- **3-1:** 정밀도 39.21→45.04%, 추정폭 4.13→4.61m로 수치 기준 통과.
- **4-4:** 정밀도 76.01→83.08%로 개선됐지만 추정폭 11.50→7.38m로 감소했습니다. 자동 측정선 위치도 달라져 **전체 완료 판정은 보류**합니다.
- 4장 촬영·추론 및 독립 검산 완료, 지정 코드 검사 18/18·모듈 검사 통과.

상세 설명·비교 사진·원자료를 첨부합니다. **정식 개선안 확정과 dev 반영은 아직 하지 않았습니다.**
'''

observation = '4촬영·4추론 성공/실패0/미실행0. 벽ON→OFF: 3-1 P39.2139→45.0388%·폭4.128713→4.610458m;4-4 P76.0082→83.0786%·폭11.499032→7.380424m. 독립검산1906통과;코드18/18·JS연결통과.'
decision = '실행·무결성·검산 통과.3-1 두수치충족(정밀도여유0.0388%p).4-4 폭유지미확인;이슈전체완료보류.전달묶음준비;dev미반영.'
inputs = ROOT / 'inputs.md'
original = inputs.read_text(encoding='utf8')
assert original.count('- 관찰값: \n') == 1 and original.count('- 판정: \n') == 1
inputs.write_text(original.replace('- 관찰값: \n', f'- 관찰값: {observation}\n').replace('- 판정: \n', f'- 판정: {decision}\n'), encoding='utf8')

# Preserve all other rows byte-for-byte, including another active chat's EXP01.
index = ROOT.parent / 'index.csv'
before = index.read_bytes()
lines = before.splitlines(keepends=True)
matches = [n for n, line in enumerate(lines) if line.startswith(b'EXP-20261112-02,')]
assert len(matches) == 1
n = matches[0]
row = next(csv.reader([lines[n].decode('utf8').rstrip('\r\n')]))
assert len(row) == 15 and row[10] == '' and row[11] == ''
row[10], row[11] = observation, decision
buffer = io.StringIO(newline='')
ending = '\r\n' if lines[n].endswith(b'\r\n') else '\n'
csv.writer(buffer, lineterminator=ending).writerow(row)
lines[n] = buffer.getvalue().encode('utf8')
assert index.read_bytes() == before, 'Concurrent index update; retry against latest.'
index.write_bytes(b''.join(lines))
(ROOT / 'index-entry.csv').write_bytes(lines[0] + lines[n])
(ROOT / 'index-update.json').write_text(json.dumps({'only_row_changed':'EXP-20261112-02', 'other_rows_byte_identical':True,
    'before_sha256':hashlib.sha256(before).hexdigest(), 'after_sha256':sha(index)}, indent=2), encoding='utf8')
(ROOT / 'issue-comment-body.md').write_text(body(), encoding='utf8')
(ROOT / 'issue-comment-short.md').write_text(SHORT, encoding='utf8')

DEST.mkdir(parents=True)
evidence = DEST / 'evidence'
shutil.copytree(ROOT, evidence, ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
(DEST / '이슈440_상세내용.md').write_text(body('evidence/'), encoding='utf8')
(DEST / '댓글_요약.md').write_text(SHORT, encoding='utf8')
for camera in ('GCTV3-1','GCTV4-4'):
    shutil.copy2(ROOT / f'evaluation-attempt-01/{camera}-comparison.png', DEST / f'사진_{camera}_벽비교.png')

records = []
for file in sorted(evidence.rglob('*')):
    if file.is_file():
        source = ROOT / file.relative_to(evidence)
        assert sha(file) == sha(source), str(file)
        records.append({'path':file.relative_to(DEST).as_posix(),'bytes':file.stat().st_size,'sha256':sha(file)})

listing = ['# 검증 증거 목록', '', 'EXP-20261112-02의 원본을 복사하고 파일별 SHA-256 일치를 확인했습니다.', '',
           '- 공개용: `댓글_요약.md`, `이슈440_상세내용.md`, `사진_GCTV3-1_벽비교.png`, `사진_GCTV4-4_벽비교.png`.',
           '- 전달용 ZIP에는 원본 RGB 4장·GT 4장·촬영 JSON 4개와 계산 결과·로그·소스 사본이 포함됩니다. 모델 가중치는 포함하지 않습니다.',
           '- 촬영·추론 원자료의 절대 경로는 실행 당시 위치를 보존합니다. 이 문서와 상세 MD의 상대 링크는 이 묶음 안의 복사본을 가리킵니다.',
           '- GitHub에 MD만 첨부하면 상대 이미지 링크는 자동으로 업로드되지 않으므로 대표 사진 두 장도 별도로 첨부하세요.', '', '| 파일 | 바이트 | SHA-256 |', '|---|---:|---|']
listing += [f"| [{r['path']}]({r['path']}) | {r['bytes']} | `{r['sha256']}` |" for r in records]
(DEST / '증거목록.md').write_text('\n'.join(listing)+'\n', encoding='utf8')

# Validate Markdown local links at their actual location; ignore external URLs.
checked_links = 0
for md in DEST.rglob('*.md'):
    for target in re.findall(r'!?\[[^\]]*\]\(([^)]+)\)', md.read_text(encoding='utf8')):
        if target.startswith(('http:', 'https:', '#')):
            continue
        target = target.split('#')[0].split('?')[0]
        # Archived issue text refers to repository docs; JSON only, no unsupported MD links.
        assert (md.parent / target).exists(), f'Broken link: {md}: {target}'
        checked_links += 1

manifest = {'experiment_id':'EXP-20261112-02','created_at':datetime.now(UTC).isoformat(),
            'source_copy_match':True,'evidence_file_count':len(records),'markdown_local_links_checked':checked_links,'files':records}
(DEST / 'manifest.json').write_text(json.dumps(manifest,ensure_ascii=False,indent=2)+'\n', encoding='utf8')
zip_path = DEST / '검증원자료.zip'
with ZipFile(zip_path, 'x', ZIP_DEFLATED, compresslevel=6) as z:
    for file in sorted(DEST.rglob('*')):
        if file.is_file() and file != zip_path:
            z.write(file, file.relative_to(DEST).as_posix())
with ZipFile(zip_path) as z:
    assert z.testzip() is None

print(json.dumps({'status':'PACKAGED','destination':str(DEST),'evidence_files':len(records),
    'links_checked':checked_links,'zip_bytes':zip_path.stat().st_size,'zip_sha256':sha(zip_path)}, ensure_ascii=False))
