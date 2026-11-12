"""Preserve EXP13 evidence in the requested Desktop folder; no deletion or Git writes."""
import argparse
import csv
import hashlib
import importlib.util
import io
import json
import re
import subprocess
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import quote
from urllib.request import urlopen

EXP = Path(__file__).resolve().parent
REPO = EXP.parents[3]
DESKTOP = Path(r'C:\Users\aica_\Desktop\파이어레인검증')
ARCHIVE = DESKTOP / '2026-11-12_속도_인식품질_비교'
spec = importlib.util.spec_from_file_location('exp13_archive_helpers', EXP.parent / 'EXP-20261111-12/package_archive.py')
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
sha, load, encoded = helper.sha, helper.load, helper.encoded
atomic_write, preserve_file, inventory = helper.atomic_write, helper.preserve_file, helper.inventory
replace_index_row, check_links, copy_evidence = helper.replace_index_row, helper.check_links, helper.copy_evidence


def validate_counts(result):
    assert result['status'] in ('EVALUATED', 'FAILED')
    counts = {}
    for prefix, key, expected in (('', 'results', 150), ('warmup_', 'warmup_results', 5)):
        rows = result[key]
        assert result[prefix + 'planned_runs'] == len(rows) == expected
        assert all(r['status'] in ('EVALUATED', 'FAILED', 'NOT_RUN') for r in rows)
        assert all(type(r['inference_started']) is bool for r in rows)
        group = {'planned': expected, 'attempted': sum(r['inference_started'] for r in rows),
                 'successful': sum(r['status'] == 'EVALUATED' for r in rows),
                 'failed': sum(r['status'] == 'FAILED' for r in rows),
                 'not_run': sum(r['status'] == 'NOT_RUN' for r in rows)}
        assert all(result[prefix + k + '_runs'] == v for k, v in group.items())
        assert all(r['inference_started'] for r in rows if r['status'] == 'EVALUATED')
        counts['warmup' if prefix else 'measured'] = group
    assert result['planned_total_forward_calls'] == 155
    assert result['actual_total_forward_calls'] == sum(v['attempted'] for v in counts.values())
    if result['status'] == 'EVALUATED':
        assert result['exit_code'] == 0
        assert all(v['planned'] == v['attempted'] == v['successful'] for v in counts.values())
        assert result['integrity_unchanged'] is result['runtime_unchanged'] is True
        assert result['fingerprints_before'] == result['fingerprints_after']
        assert result['runtime_before'] == result['runtime_after']
    else:
        assert result['exit_code'] != 0
    return counts


def previous_archives(records):
    found = []
    for folder in sorted(DESKTOP.iterdir()):
        if folder == ARCHIVE or not (folder / '증거파일목록.json').is_file():
            continue
        manifest = load(folder / '증거파일목록.json')
        assert inventory(folder, manifest.get('excluded', ['증거파일목록.json'])) == manifest['files']
        for row in load(folder / '실험색인.json'):
            assert next(r for r in records if r['실험ID'] == row['실험ID']) == row
        found.append({'folder': folder.name, 'files_unchanged': len(manifest['files']) + 1})
    assert len(found) == 8
    return found


def preflight():
    paths = {'runner_results': EXP / 'attempt-01/results.json',
             'comparison_summary': EXP / 'evaluation-attempt-01/comparison-summary.json',
             'catalog': EXP / 'catalog.json', 'runner_script': EXP / 'runner.py',
             'evaluate_script': EXP / 'evaluator.py'}
    result, summary = load(paths['runner_results']), load(paths['comparison_summary'])
    counts = validate_counts(result)
    review = load(EXP / 'independent-review.json')
    assert review['status'] == 'PASS' and review['exit_code'] == 0
    for key, path in paths.items():
        item = review['reviewed_artifacts'][key]
        assert Path(item['path']).resolve() == path.resolve() and item['sha256'] == sha(path), key
    before = load(EXP / 'product-before.json')
    assert all(sha(REPO / p) == value for p, value in before['source_sha256'].items())
    if result['status'] == 'EVALUATED':
        assert all(sha(Path(p)) == value for p, value in result['fingerprints_after'].items())
    index = REPO / 'data/field/experiments/index.csv'
    raw = index.read_bytes()
    records = list(csv.DictReader(io.StringIO(raw.decode('utf8'))))
    assert len({r['실험ID'] for r in records}) == len(records)
    assert all(len(r) == 15 for r in csv.reader(io.StringIO(raw.decode('utf8'))) if r)
    row = dict(next(r for r in records if r['실험ID'] == EXP.name))
    measured, warmup = counts['measured'], counts['warmup']
    observed = (f"본 측정 150개 중 실제 추론 {measured['attempted']}, 성공 {measured['successful']}, 실패 {measured['failed']}, 미실행 {measured['not_run']}. "
                f"별도 예열 5개 중 성공 {warmup['successful']}, 실패 {warmup['failed']}, 미실행 {warmup['not_run']}. "
                '전체 사진 10장·5입력 설정·3회 순환 측정. 전처리+추론 중앙값과 IoU·정밀도·재현률로 절충 후보 비교. '
                '사전등록 2026-11-11; 실제 실행 2026-11-12. 품질 표본은 설정당 사진 10장으로 반복횟수와 구분.')
    judgment = ('통과: 실행·기존 결과 일치·무결성·독립 검산 확인; 제품/KPI 합격 판정과 구분'
                if result['status'] == summary['status'] == 'EVALUATED'
                else '실패: 실행 또는 평가 미통과; 결과와 실패·미실행을 보존')
    assert (not row['관찰값'] and not row['판정']) or (row['관찰값'] == observed and row['판정'] == judgment)
    row.update(관찰값=observed, 판정=judgment)
    updated, preserved = replace_index_row(raw, row, EXP.name)
    assert hashlib.sha256(preserved).hexdigest() == (EXP / 'index-before.sha256').read_text().strip()
    note = (EXP / 'inputs.md').read_text(encoding='utf8')
    if '- 관찰값: \n' in note and '- 판정: \n' in note:
        note = note.replace('- 관찰값: \n', '- 관찰값: ' + observed + '\n').replace('- 판정: \n', '- 판정: ' + judgment + '\n')
    else:
        assert '- 관찰값: ' + observed + '\n' in note and '- 판정: ' + judgment + '\n' in note
    report = (EXP / 'report.md').read_text(encoding='utf8')
    check_links(report, EXP, EXP)
    parent_readme = DESKTOP / 'README.md'
    readme = parent_readme.read_bytes()
    previous = previous_archives(records)
    check = subprocess.run(['git', 'diff', '--check'], cwd=REPO, capture_output=True)
    assert check.returncode == 0, check.stdout.decode('utf8', errors='replace')
    with urlopen('http://127.0.0.1:8050/scene3d/integrated/', timeout=10) as response:
        assert response.status == 200
    identity = {'schema': 'firelane.exp13-archive-identity.v1', 'experiment_ids': [EXP.name],
                'artifacts_sha256': {k: sha(p) for k, p in paths.items()},
                'independent_review_sha256': sha(EXP / 'independent-review.json')}
    if ARCHIVE.exists() and any(ARCHIVE.iterdir()):
        saved = load(ARCHIVE / '보관_식별.json')
        assert {k: v for k, v in saved.items() if k != 'created_at'} == identity
        identity = saved
    else:
        identity['created_at'] = datetime.now(UTC).isoformat()
    return locals()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    p = preflight()
    if args.dry_run:
        print(json.dumps({'status': 'PREFLIGHT_PASSED', 'counts': p['counts']}, ensure_ascii=False))
        return
    ARCHIVE.mkdir(exist_ok=True)
    preserve_file(ARCHIVE / '보관_식별.json', encoded(p['identity']))
    atomic_write(EXP / 'inputs.md', p['note'].encode('utf8'))
    preserve_file(EXP / 'final-diff-check.log', b'git diff --check\nexit_code=0\n' + p['check'].stdout + p['check'].stderr)
    preserve_file(EXP / 'product-unchanged.json', encoded({**p['before'], 'source_hashes_unchanged': True,
        'server_http_status': 200, 'server_left_running': True, 'checked_at': p['identity']['created_at']}))
    preserve_file(EXP / 'evidence-manifest.json', encoded({'experiment_id': EXP.name, 'excluded': ['evidence-manifest.json'],
        'files': inventory(EXP, ['evidence-manifest.json', 'evidence-manifest.json.packaging.tmp'])}))
    copied = copy_evidence(EXP, ARCHIVE / '실험자료' / EXP.name)

    def prefix(match):
        target = match.group(1)
        return match.group(0) if target.startswith('#') or re.match(r'^https?://', target) else '](실험자료/' + EXP.name + '/' + target + ')'

    report = re.sub(r'\]\(([^)]+)\)', prefix, p['report'])
    report += '\n\n[별도 증거 목록](01_증거목록.md) · [전체 파일 SHA-256](증거파일목록.json) · [보관 확인](보관_검증결과.json)\n'
    preserve_file(ARCHIVE / '00_검증결과_설명.md', report.encode('utf8'))
    preserve_file(ARCHIVE / '실험색인.json', encoded([p['row']]))
    lines = ['# 속도와 인식 품질 비교 — 별도 증거 목록', '',
             '전체 사진 10장 × 5설정 × 3회 본 측정 150개와 별도 예열 5개를 보존합니다. 실패와 미실행도 포함하며 원자료를 삭제하지 않습니다.', '',
             '- [결과 설명과 사진](00_검증결과_설명.md)', '- [전체 파일 SHA-256](증거파일목록.json)', '',
             '| 번호 | 파일 | 크기(byte) |', '|---|---|---:|']
    for number, item in enumerate(copied, 1):
        path = '실험자료/' + EXP.name + '/' + item['path']
        lines.append(f"| E{number:04} | [{path}]({quote(path, safe='/')}) | {item['bytes']:,} |")
    preserve_file(ARCHIVE / '01_증거목록.md', ('\n'.join(lines) + '\n').encode('utf8'))
    future = {(ARCHIVE / name).resolve() for name in ('증거파일목록.json', '보관_검증결과.json')}
    for name in ('00_검증결과_설명.md', '01_증거목록.md'):
        check_links((ARCHIVE / name).read_text(encoding='utf8'), ARCHIVE, ARCHIVE, future)
    assert inventory(EXP) == inventory(ARCHIVE / '실험자료' / EXP.name) == copied
    assert all(sha(REPO / f) == v for f, v in p['before']['source_sha256'].items())
    assert p['index'].read_bytes() == p['raw'], 'CSV changed during packaging; preserve newer data'
    atomic_write(p['index'], p['updated'])
    assert p['parent_readme'].read_bytes() == p['readme'], 'Desktop README changed during packaging'
    entry = ('\n## 속도와 인식 품질의 절충 비교\n\n- [150회 측정 결과·사진·설명](' + ARCHIVE.name + '/00_검증결과_설명.md)\n'
             '- [별도 증거 목록](' + ARCHIVE.name + '/01_증거목록.md)\n\n예열 5회는 별도 기록합니다. 전체 서비스 응답시간이 아닌 전처리와 AI 계산 비교입니다.\n').encode('utf8')
    if ARCHIVE.name.encode('utf8') in p['readme']:
        assert entry in p['readme']
    else:
        atomic_write(p['parent_readme'], p['readme'] + entry)
    verification = {'checked_at': p['identity']['created_at'], 'copies_sha256_match': True, 'experiment_files': len(copied),
        'previous_archives_unchanged': p['previous'], 'previous_index_rows_bytes_unchanged': True,
        'runner_status': p['result']['status'], 'summary_status': p['summary']['status'], 'counts': p['counts'],
        'source_code_unchanged': True, 'independent_review_artifact_hashes_match': True, 'remote_writes': False}
    preserve_file(ARCHIVE / '보관_검증결과.json', encoded(verification))
    manifest = {'schema': 'firelane.validation-archive.v1', 'date': '2026-11-12', 'excluded': ['증거파일목록.json'],
        'hash_algorithm': 'SHA-256', 'files': inventory(ARCHIVE, ['증거파일목록.json', '증거파일목록.json.packaging.tmp'])}
    preserve_file(ARCHIVE / '증거파일목록.json', encoded(manifest))
    assert inventory(ARCHIVE, ['증거파일목록.json']) == manifest['files']
    links = sum(check_links(path.read_text(encoding='utf8'), path.parent, DESKTOP)
                for path in (ARCHIVE / '00_검증결과_설명.md', ARCHIVE / '01_증거목록.md', p['parent_readme']))
    assert previous_archives(list(csv.DictReader(io.StringIO(p['index'].read_text(encoding='utf8'))))) == p['previous']
    assert inventory(EXP) == copied
    print(json.dumps({'status': 'VERIFIED', 'archive': str(ARCHIVE), 'files': len(manifest['files']) + 1,
                      'valid_links': links, 'previous_archives': 8}, ensure_ascii=False))


if __name__ == '__main__':
    main()
