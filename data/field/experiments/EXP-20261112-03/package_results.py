"""Publish the completed local experiment and a readable, portable evidence index."""
import csv
import hashlib
import io
import json
import shutil
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import quote

HERE = Path(__file__).resolve().parent
DEST = Path('C:/Users/aica_/Desktop/파이어레인검증/2026-11-12_건물형벽_도로인식_검증')
PHASES = ('brick', 'no-walls', 'facade')
TITLE = {'brick': '기존 적벽돌 벽', 'no-walls': '벽 없음', 'facade': '건물형 벽'}
read = lambda p: json.loads(Path(p).read_text(encoding='utf-8-sig'))
sha = lambda p: hashlib.sha256(Path(p).read_bytes()).hexdigest()
pct = lambda v: f'{100*v:.2f}%'
width = lambda v: '미산출' if v is None else f'{v:.3f}m'
link = lambda p: quote(Path(p).as_posix(), safe='/.-_')

def main():
    s = read(HERE / 'evaluation-attempt-01/comparison-summary.json')
    review = read(HERE / 'independent-review.json')
    config = read(HERE / 'config.json')
    assert s['status'] == 'EVALUATED' and s['forward_count'] == 18
    assert review['status'] == 'PASS', review['status']
    assert not DEST.exists(), 'Never overwrite an earlier delivery'
    means = s['phase_means']
    observed = '; '.join(f"{p} IoU/P/R={pct(means[p]['macro']['iou']['value'])}/{pct(means[p]['macro']['precision']['value'])}/{pct(means[p]['macro']['recall']['value'])}" for p in PHASES)
    verdict = '실패: 평균 IoU·정밀도 개선은 확인했으나 GCTV3-1 폭4.469929m<4.5m; 재현율 저하 및 4-4 유지 허용오차 미정'
    # Update only the already-preregistered experiment's result columns.
    index = HERE.parent / 'index.csv'
    before = index.read_bytes()
    rows = list(csv.reader(io.StringIO(before.decode('utf8'))))
    header = rows[0]
    hits = [row for row in rows[1:] if row[0] == HERE.name]
    assert len(hits) == 1
    row = hits[0]
    row[header.index('관찰값')] = observed
    row[header.index('판정')] = verdict
    row[header.index('특이사항')] += '; 18/18 추론·지표 완료; 원본벽/외벽 GT6장동일; 독립검산PASS; 외형선정·도로평가 모두 튜닝용; dev미반영'
    buf = io.StringIO(newline='')
    writer = csv.writer(buf, lineterminator='\n'); writer.writerows(rows)
    assert index.read_bytes() == before, 'Index changed concurrently; re-read before editing'
    index.write_text(buf.getvalue(), encoding='utf8', newline='')
    after = list(csv.reader(io.StringIO(index.read_text(encoding='utf8'))))
    original = list(csv.reader(io.StringIO(before.decode('utf8'))))
    assert len(after) == len(original)
    assert all(a == b for a, b in zip(after, original, strict=True) if a[0] != HERE.name)
    inp = HERE / 'inputs.md'
    contents = inp.read_text(encoding='utf8')
    assert '- 관찰값: \n' in contents and '- 판정: \n' in contents
    inp.write_text(contents.replace('- 관찰값: \n', '- 관찰값: '+observed+'\n').replace('- 판정: \n', '- 판정: '+verdict+'\n'), encoding='utf8')
    (HERE / 'experiment-index-entry.json').write_text(json.dumps(dict(zip(header,row, strict=True)), ensure_ascii=False, indent=2)+'\n', encoding='utf8')

    DEST.mkdir(parents=True)
    evidence = DEST / 'evidence'
    shutil.copytree(HERE, evidence, ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
    copied_sources = []
    def copy_source(source, target, expected=None):
        source, target = Path(source), Path(target)
        if expected: assert sha(source) == expected
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
        assert sha(source) == sha(target)
        copied_sources.append({'source': str(source), 'local_path': target.relative_to(DEST).as_posix(), 'sha256': sha(target)})
    repo = Path(config['snapshot_repo'])
    for name, expected in config['source_sha256'].items():
        copy_source(repo / name, DEST / 'product-source' / name, expected)
    # GIS reference inputs are needed to audit the exact conversion inputs.
    unique_gis = {v['path']:v for r in s['results'] for v in r['width_reference']['sources']}
    for source, artifact in unique_gis.items():
        copy_source(source, DEST / 'product-source' / Path(source).relative_to(repo), artifact['sha256'])
    helper = s['visual_helper']
    copy_source(helper['path'], DEST / 'reference-inputs/EXP08-visual-helper.py', helper['sha256'])
    selected = read(HERE / 'reference/roi-results.json')
    for camera, sources in selected['sources'].items():
        for key in ('rgb', 'prediction'):
            item = sources[key]
            copy_source(item['path'], DEST / 'reference-inputs' / camera / Path(item['path']).name, item['sha256'])
    for camera in ('GCTV3-1', 'GCTV100-2'):
        copy_source(HERE / f'presentation-representative/{camera}-representative.png', DEST / f'photos/{camera}.png')

    lines = ['# 건물형 벽을 설치한 도로 인식 검증', '',
        '**결론: 기존 적벽돌보다 과검출이 크게 줄었습니다. 다만 실제 도로를 놓치는 사례와 폭 조건 미달이 남아 있어 전체 적용 확정은 보류합니다.**', '',
        '2026-11-12 · EXP-20261112-03 · 최신 dev 고정 사본 `1c20c7f729f8445886e8a31bc1c7029dc57492e1` · 합성 장면 튜닝용 진단', '',
        '## 무엇을 만들었나', '',
        '기존 검증 사진에서 건물 외벽 일부 6곳을 먼저 지정한 뒤 저장된 AI 라벨을 확인했습니다. 밝은 베이지 외벽·짙은 창·십자 창틀의 두 표본은 건물 분류 비율이 100%와 99.54%였고, 도로로 분류한 픽셀은 없었습니다. 이 외형과 비슷한 프로젝트 기존 `cream-render` 재질과 창 패턴을 벽에 재사용했습니다. 실제 건물 ID는 확인하지 않았으며, 적벽돌·회백색 창문 표본도 잘 구분됐으므로 베이지가 유일한 최적색이라는 뜻은 아닙니다.', '',
        '[외벽 표본 6곳과 전체 결과](evidence/reference/report.md) · [선정 이유](evidence/reference/selection.md) · [구현 설명](evidence/facade-design.md) · [동결 설계](evidence/facade-design.json)', '',
        '색·창문·층선·표면 요철을 함께 바꾼 실험입니다. 어느 한 요소만의 효과인지는 분리하지 않았습니다. 벽 위치·높이10m·폭6m미만 도로에 적용하는 조건·도로 형상·그림자는 유지했습니다. 기존벽과 건물형벽의 도로 정답 마스크는 6곳 모두 픽셀 단위로 같았습니다.', '',
        '## 어떻게 비교했나', '',
        '- 카메라 6곳: GCTV3-1, 4-4, 2-1, 100-2, 59-2, 93-2. 기존 문제 도로와 꺾이는 도로를 포함합니다.',
        '- 각 위치에서 기존 적벽돌 / 벽 없음 / 건물형 벽을 새로 촬영했습니다. 총18장·실제 모델 추론18회입니다.',
        '- 빈 도로, 낮, 맑음, 그림자 켜짐, 추가 맨홀 없음, 기본 카메라 설정을 고정했습니다.',
        '- 원본1920×1080 **전체 화면** → 기존 B2모델 입력512×512 → 출력1024×576. 하단810/540 자르기나 모델·폭 계산법 변경은 이번 변수에 포함하지 않았습니다.',
        '- 도로 정답은 촬영된 3D 형상에서 만든 보이는 도로 마스크이며, 최근접 방식으로 출력 크기에 맞춰 비교했습니다. 벽 없음은 가려진 도로가 드러날 수 있어 각 사진의 정답으로 채점했습니다.', '',
        '## 평균 결과', '',
        '| 조건 | 사진 수 | IoU | 정밀도 | 재현율 |', '|---|---:|---:|---:|---:|']
    for phase in PHASES:
        m=means[phase]['macro']; lines.append(f"| {TITLE[phase]} | 6 | {pct(m['iou']['value'])} | {pct(m['precision']['value'])} | {pct(m['recall']['value'])} |")
    delta=s['mean_deltas']['facade_minus_brick']['macro_after_minus_before']
    none_delta=s['mean_deltas']['facade_minus_no_walls']['macro_after_minus_before']
    lines += ['', f"사진별 지표를 같은 비중으로 평균했습니다. 건물형 벽은 적벽돌 대비 IoU **+{100*delta['iou']:.2f}%p**, 정밀도 **+{100*delta['precision']:.2f}%p**, 재현율 **{100*delta['recall']:.2f}%p**입니다. 벽 없음 대비 평균 IoU는 **+{100*none_delta['iou']:.2f}%p**입니다.", '',
        '### 지표를 쉽게 읽는 법', '',
        '| 지표 | 짧은 뜻 | 계산 |', '|---|---|---|',
        '| 정밀도 | AI가 도로라고 칠한 곳 중 진짜 도로인 비율. 높으면 엉뚱한 벽·바닥을 도로로 잡는 일이 적습니다. | 맞은 도로 ÷ (맞은 도로 + 잘못 칠한 곳) |',
        '| 재현율 | 정답 도로 중 AI가 찾아낸 비율. 낮으면 실제 도로를 놓쳤다는 뜻입니다. | 맞은 도로 ÷ (맞은 도로 + 놓친 도로) |',
        '| IoU | AI 도로와 정답 도로를 합쳐서 덮은 전체 영역 중, 둘 다 도로라고 한 부분의 비율. 잘못 칠한 곳과 놓친 곳을 함께 봅니다. | 맞은 도로 ÷ (맞은 도로 + 잘못 칠한 곳 + 놓친 도로) |', '',
        '예: 맞은 도로80칸·잘못 칠한 곳20칸·놓친 도로10칸이라면 정밀도80%, 재현율88.89%, IoU72.73%입니다. 점수는 픽셀을 세어 자동 계산하며, 사람이 임의로 퍼센트를 올리지 않았습니다. 60%→90%는 **30%p 상승**으로 씁니다.', '',
        '## 지점별 결과와 남은 문제', '',
        '| 지점 | 적벽돌 IoU | 벽 없음 IoU | 건물형 IoU | 건물형 정밀도 | 건물형 재현율 |', '|---|---:|---:|---:|---:|---:|']
    for camera in s['camera_order']:
        rr={r['phase']:r for r in s['results'] if r['camera']==camera}
        f=rr['facade']['metrics']; lines.append('| '+camera+' | '+' | '.join(pct(rr[p]['metrics']['iou']) for p in PHASES)+f" | {pct(f['precision'])} | {pct(f['recall'])} |")
    lines += ['',
        '- **GCTV3-1:** IoU39.21→93.49%, 정밀도39.21→96.02%. 벽을 도로로 오인하던 영역이 크게 줄었습니다.',
        '- **곡선 GCTV100-2:** IoU30.17→86.93%, 정밀도30.21→99.02%. 다만 재현율99.60→87.68%로 먼 도로 일부를 놓칩니다.',
        '- **GCTV59-2:** 건물형 IoU87.82%로 적벽돌88.47%·벽 없음89.36%보다 조금 낮습니다.',
        '- **GCTV93-2:** 건물형 IoU49.06%는 적벽돌43.32%보다는 높지만 벽 없음55.01%보다 낮습니다. 재현율은60.51%로 떨어졌습니다. 놓친 도로69,730픽셀 중64,928픽셀은 건물로 분류됐습니다. 외벽 모양을 바꿨다고 도로 누락까지 해결된 것은 아닙니다.',
        '- 건물형의 재현율은 적벽돌 대비 6곳 모두 하락했습니다. 그 원인이 그림자인지, 외벽의 어떤 요소인지 이번 실험만으로 확정하지 않습니다.', '',
        '[악화 사례 GCTV93-2 사진](evidence/evaluation-attempt-01/GCTV93-2-comparison.png) · [GCTV59-2 사진](evidence/evaluation-attempt-01/GCTV59-2-comparison.png) · [놓친 도로의 분류 내역](evidence/evaluation-attempt-01/missed-road-classes.json)', '',
        '### 도로 영역 인식과 폭 계산은 따로 확인해야 합니다', '',
        '| 지점 | 적벽돌 폭 | 벽 없음 폭 | 건물형 폭 |', '|---|---:|---:|---:|']
    for camera in s['camera_order']:
        rr={r['phase']:r for r in s['results'] if r['camera']==camera}
        lines.append('| '+camera+' | '+' | '.join(width(rr[p]['width_result']['width_m']) for p in PHASES)+' |')
    lines += ['',
        '폭은 기존 자동 ROI·병목 계산법의 **0.3m 차감 전 값**입니다. GIS 폭은 환산 입력으로 사용했으므로 이 표를 독립적인 폭 정확도 검증으로 해석하면 안 됩니다. 사진별 ROI·측정선·좌표는 상세 비교에 보관했습니다.', '',
        '- #440의 GCTV3-1 정밀도45% 조건은 통과하지만 폭은 **4.469929m < 4.5m**여서 두 조건을 합친 판정은 **실패**입니다. 반올림해서 통과시키지 않았습니다.',
        '- GCTV4-4는 건물형8.991870m로 기존 적벽돌11.499032m보다 작습니다. 기존 수준 유지의 허용오차가 미정이라 **완료 판정하지 않았습니다**.',
        '- 원본 적벽돌 GCTV100-2·93-2는 폭 미산출입니다. 이 두 장도 18장 계획에서 제외하지 않았고 원형 도구의 결과 그대로 남겼습니다.', '',
        '## 대표 사진 두 장', '',
        '각 그림은 위에서부터 **적벽돌 → 벽 없음 → 건물형 벽**, 왼쪽은 촬영 원본, 오른쪽은 AI 오류입니다. **초록=맞은 도로 / 빨강=도로 아닌데 도로로 표시 / 파랑=놓친 도로**입니다. 대표 지점은 결과를 보기 전에 기존 문제 지점3-1·곡선100-2로 정했습니다.', '',
        '![기존 문제 도로 GCTV3-1](photos/GCTV3-1.png)', '',
        '![곡선 도로 GCTV100-2](photos/GCTV100-2.png)', '',
        '[6곳 전체 18행 수치·정답·측정선 사진](evidence/report.md) · [기계 판독 결과](evidence/evaluation-attempt-01/comparison-summary.json)', '',
        '## 검사·실행 상태', '',
        '- 사진18/18 촬영 및 실제 모델추론18/18 완료. 모델은 기존 고정 가중치를 사용했고 추가 학습은 없습니다.',
        '- 모델·제품 코드·설정 지문 전후 동일. 적벽돌/건물형 정답 마스크6곳 완전 동일.',
        '- 외벽 구현 검사3/3, 원본 재질·벽 검사18/18, 촬영 도구 검사5/5, 위변조 거부 검사7/7 통과.',
        '- 별도 검산에서 18장 지표 및 원형 폭 CLI 재계산 일치. 새 모델추론 없이19,037개 검사 통과.',
        '- JS 연결 검사106모듈·221개 import, 미해결·순환0.',
        '- 실제 브라우저 촬영 성공. 로컬에서 사용하지 않는 `/scene3d/deployment.json` 404 및 연관 콘솔 메시지, Three.js PCFSoftShadowMap 대체 경고는 세 조건 모두 동일하게 기록했습니다. 오류 없음으로 숨기지 않았습니다.',
        '- 모델 로딩 시 기존 processor 설정 인자2개 무시 경고가 있었으며 로그를 보존했습니다. 원형 제품 코드를 수정하지 않았고18개 실제 결과를 검산했습니다.',
        '- 첫 외벽 검사 fixture 비교 문제·최초 평가 보조검사 UTF8누락 오류와 수정 후 검사도 보존했습니다. 제품 추론을 재시도한 것은 아닙니다.',
        '- 이번 실험 서버3개는 종료했습니다. 기존 사용자의 서버·다른 작업은 유지했습니다.', '',
        '[검산 결과](evidence/independent-review.json) · [모듈 검사](evidence/verification/original-module-verification.json) · [추론 실행 기록](evidence/inference-attempt-01/runner-results.json)', '',
        '## 속도와 적용 판단', '']
    times={p:[read(r['prediction']['path'])['inference_seconds'] for r in s['results'] if r['phase']==p] for p in PHASES}
    lines += ['| 조건 | 저장된 모델 추론시간 평균 |', '|---|---:|']
    for p in PHASES: lines.append(f'| {TITLE[p]} | {sum(times[p])/len(times[p]):.3f}초 |')
    lines += ['',
        'CPU4스레드에서 각 조건6장을 한 번씩 실행한 관찰값이며, 모델 로딩·촬영·저장 전체시간이나 반복 성능 벤치마크는 아닙니다. 세 조건의 입력 크기와 모델은 같고, 벽 외형만 바꾸기 위해 별도 AI 단계를 추가하지 않았습니다.', '',
        '**권장: 건물형 벽은 로컬 실험 후보로 유지하고, GCTV93-2·59-2의 도로 누락과 GCTV3-1·4-4의 폭 계산을 다음 검증 대상으로 삼습니다.** 현재 결과만으로 전체 도로에 확정 적용하거나 #440 완료로 처리하지 않습니다.', '',
        '구현은 별도 실험 HTTP 응답에만 적용했습니다. 원래 작업 폴더의 제품 코드, GitHub dev, 이슈·PR·배포에는 반영하지 않았습니다. 이 검증은 해당6곳의 합성 튜닝 결과이며 실제 CCTV 일반화·독립 검증·현장 KPI·통행 가능 판정을 증명하지 않습니다.', '',
        '[사전 계획](evidence/plan.json) · [실험 기록](evidence/inputs.md) · [별도 증거 목록](증거목록.md) · [파일 지문](manifest.json)', '',
        '증거 JSON 안의 절대 경로는 실행 당시의 출처로 보존했습니다. 이 묶음의 `manifest.json`과 `출처파일대응.json`에서 보관 위치와 SHA256을 확인할 수 있습니다. 원본 이미지는 로컬 팀 검토용이며 공개 재배포 허가를 의미하지 않습니다.', '']
    (DEST / '검증결과.md').write_text('\n'.join(lines), encoding='utf8')
    (DEST / '출처파일대응.json').write_text(json.dumps(copied_sources, ensure_ascii=False, indent=2)+'\n', encoding='utf8')
    entries=[{'path':p.relative_to(DEST).as_posix(), 'bytes':p.stat().st_size, 'sha256':sha(p)} for p in sorted(DEST.rglob('*')) if p.is_file()]
    indexlines=['# 검증 증거 목록', '', '원본·정답 마스크·AI 결과·폭 계산·사진·실행 코드·실패 로그를 함께 보관했습니다. 파일 무결성은 manifest.json의 SHA256으로 확인할 수 있습니다.', '',
       '| 분류 | 위치 |', '|---|---|',
       '| 사람이 읽는 결과 | [검증결과.md](검증결과.md) |',
       '| 대표 사진 | photos/ |',
       '| 계획·조건·동결 설계 | evidence/plan.json · config.json · facade-design.json |',
       '| 기존 사진의 건물 표본·원본 입력 | evidence/reference/ · reference-inputs/ |',
       '| 새 촬영 원본·GT·metadata·시나리오 | evidence/brick/ · no-walls/ · facade/ |',
       '| AI RLE·폭·측정좌표 | evidence/inference-attempt-01/ |',
       '| 지표·사진별 비교·평균 | evidence/evaluation-attempt-01/ |',
       '| 원형 코드·GIS 환산 입력 | product-source/ |',
       '| 독립 재계산·검사·실패 이력 | evidence/independent-review.json · verification/ · checks/ · *.log |', '',
       '## 전체 파일', '', '| 파일 | 바이트 | SHA256 앞12자리 |', '|---|---:|---|']
    for e in entries:indexlines.append(f"| [{e['path']}]({link(e['path'])}) | {e['bytes']} | `{e['sha256'][:12]}` |")
    (DEST / '증거목록.md').write_text('\n'.join(indexlines)+'\n', encoding='utf8')
    p=DEST/'증거목록.md'; entries.append({'path':p.name,'bytes':p.stat().st_size,'sha256':sha(p)})
    manifest={'experiment_id':HERE.name,'created_at':datetime.now(UTC).isoformat(),'files':entries,'file_count':len(entries),'total_bytes':sum(x['bytes'] for x in entries),'manifest_excludes_itself':True}
    (DEST/'manifest.json').write_text(json.dumps(manifest,ensure_ascii=False,indent=2)+'\n',encoding='utf8')
    assert all(sha(DEST / e['path'])==e['sha256'] for e in entries)
    print(json.dumps({'status':'PACKAGED_HASH_VERIFIED','destination':str(DEST),'files':len(entries),'bytes':manifest['total_bytes']},ensure_ascii=True))

if __name__=='__main__': main()
