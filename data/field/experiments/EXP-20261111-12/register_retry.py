"""Preserve failed EXP11 and pre-register the same matrix with resilient log replacement."""
import csv
import hashlib
import importlib.util
import io
import json
import shutil
from pathlib import Path

EXP = Path(__file__).resolve().parent
OLD = EXP.parent / 'EXP-20261111-11'
REPO = EXP.parents[3]


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    failed = json.loads((OLD / 'attempt-01/results.json').read_text(encoding='utf8'))
    assert failed['status'] == 'FAILED' and failed['successful_runs'] == 29
    assert failed['failed_runs'] == 1 and failed['not_run_runs'] == 150
    assert failed['attempted_runs'] == 29 and failed['integrity_unchanged']
    bad = [r for r in failed['results'] if r['status'] == 'FAILED']
    assert len(bad) == 1 and bad[0]['run_index'] == 26 and not bad[0]['inference_started']
    assert bad[0]['error_type'] == 'PermissionError'
    assert all(r['different_label_pixels_vs_baseline'] == 0 for r in failed['results'] if r['status'] == 'EVALUATED')
    index = REPO / 'data/field/experiments/index.csv'
    raw = index.read_bytes()
    rows = list(csv.DictReader(io.StringIO(raw.decode('utf8'))))
    row = next(r for r in rows if r['실험ID'] == OLD.name)
    assert not row['관찰값'] and not any(r['실험ID'] == EXP.name for r in rows)
    observed = '실제 추론 29회 성공·기존 19라벨 변경0. 26번은 추론 전 results.json 원자교체 중 Windows PermissionError 1건. baseline gate 중단으로 나머지150개 미실행. 실패·원자료 보존.'
    judgment = '실패: 결과 기록 파일 교체 충돌로 180개 행렬 미완료; 모델 결과 불일치는 관측하지 않음'
    row['관찰값'], row['판정'] = observed, judgment
    row['특이사항'] += ' 진행 조회와 파일 교체의 공유잠금 충돌. 기록 교체만 제한 재시도하도록 보완한 EXP-20261111-12로 같은 계획 재등록. 29개를 새 비교 성공분모에 섞지 않음.'
    buf = io.StringIO(newline='')
    csv.DictWriter(buf, fieldnames=list(row), lineterminator='\n').writerow(row)
    index.write_bytes(b''.join(buf.getvalue().encode('utf8') if line.startswith((OLD.name + ',').encode()) else line
                              for line in raw.splitlines(keepends=True)))
    note = OLD / 'inputs.md'
    text = note.read_text(encoding='utf8')
    assert '- 관찰값: \n' in text
    note.write_text(text.replace('- 관찰값: \n', '- 관찰값: ' + observed + '\n')
                   .replace('- 판정: \n', '- 판정: ' + judgment + '\n'), encoding='utf8', newline='\n')
    (OLD / 'report.md').write_text('# EXP-20261111-11 중단 기록\n\n' + observed + '\n\n' + judgment +
        '\n\n모델·사진·전처리 변경 때문에 중단된 것이 아닙니다. 진행 기록을 읽는 시점에 Windows 파일 교체가 충돌했습니다. '
        '실제 추론에 들어가지 못한 1건은 실패로 남기고, 150개 후속 비교를 미실행으로 보존했습니다. '
        '기록 교체 재시도만 보완한 EXP-20261111-12는 별도 사전 등록·실행입니다.\n\n'
        '- [실행 결과와 전체 180개 상태](attempt-01/results.json)\n'
        '- [진행 로그](attempt-01/progress.log)\n- [사건 로그](attempt-01/events.log)\n'
        '- [사전 등록과 실패 기록](inputs.md)\n- [당시 러너](runner.py)\n', encoding='utf8', newline='\n')
    spec = importlib.util.spec_from_file_location('previous_preregister', OLD / 'preregister.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.EXP = EXP
    module.main()
    shutil.copytree(OLD / 'inputs', EXP / 'inputs')
    for source in (OLD / 'inputs').rglob('*'):
        if source.is_file():
            assert sha(source) == sha(EXP / 'inputs' / source.relative_to(OLD / 'inputs'))
    catalog = json.loads((OLD / 'catalog.json').read_text(encoding='utf8'))

    def rebase(value):
        if isinstance(value, dict):
            return {k: rebase(v) for k, v in value.items()}
        if isinstance(value, list):
            return [rebase(v) for v in value]
        if isinstance(value, str):
            return value.replace(str(OLD), str(EXP))
        return value

    catalog = rebase(catalog)
    catalog['experiment_id'] = EXP.name
    catalog['retry_provenance'] = {'previous_experiment': OLD.name, 'previous_catalog_sha256': sha(OLD / 'catalog.json'),
                                  'previous_results_sha256': sha(OLD / 'attempt-01/results.json'),
                                  'input_copy_policy': 'Exact bytes from EXP11; source paths and hashes preserved',
                                  'method_change': 'None; only atomic JSON replacement tolerates transient PermissionError'}
    (EXP / 'catalog.json').write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + '\n', encoding='utf8', newline='\n')
    note = EXP / 'inputs.md'
    text = note.read_text(encoding='utf8').replace('# EXP-20261111-11 사전 등록', '# EXP-20261111-12 사전 등록')
    text += '\n## 이전 중단 실험과 구분\n\nEXP-20261111-11은 기준 29개 성공, 파일 교체 오류로 추론 전 실패 1개, 미실행 150개로 종료했다. '
    text += '기록 파일 교체의 일시적인 PermissionError만 제한 재시도하며 추론 실패를 자동 재실행하지 않는다. '
    text += '같은 180개 계획을 새로 실행하고 이전 29개 성공을 새 분모에 포함하지 않는다. 입력·모델·채점·선정 기준은 같다. '
    text += '진행 조회는 최종 results.json을 열지 않고 프로세스 출력으로 확인한다. 이전 실패 자료도 함께 보관한다.\n'
    note.write_text(text, encoding='utf8', newline='\n')
    print(json.dumps({'status': 'RETRY_PREREGISTERED', 'previous': OLD.name, 'new': EXP.name,
                      'planned_new': 180, 'previous_actual_forwards': 29, 'catalog_sha256': sha(EXP / 'catalog.json')}))


if __name__ == '__main__':
    main()
